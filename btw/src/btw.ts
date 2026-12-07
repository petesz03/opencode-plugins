/**
 * The side-question engine, shared by the server half (which runs it) and the
 * TUI half (which reads its results).
 *
 * opencode v2 answers /btw with `session.generate`: one model call over the
 * session's exact request plus the question, nothing written to history. v1
 * has no such call, so the same thing is built from what v1 does have:
 *
 *   1. fork the session (a private copy of its history),
 *   2. prompt the fork with the session's own agent, model and variant, so the
 *      request prefix (tools, system prompt, history) is byte-identical to the
 *      session's and the provider's prompt cache is reused,
 *   3. keep every tool from running in the fork (see `guard`),
 *   4. publish the answer on the fork's metadata, then delete the fork.
 *
 * The fork's `metadata.btw` is also the channel to the TUI: the server emits
 * `session.updated` on every metadata change, and the TUI half listens for it.
 */

/** Key under `session.metadata` that marks a fork as a side question. */
export const METADATA_KEY = "btw"
export const COMMAND = "btw"

/** Command the TUI half registers; asks for the question when /btw is sent without one. */
export const ASK_COMMAND = "btw.ask"

/**
 * Thrown from `command.execute.before` to stop opencode from sending /btw to
 * the session as a prompt. The hook runs before anything is written, so the
 * session's history is untouched.
 */
export class BtwHandled extends Error {
  constructor() {
    super("/btw is answered on the side and is not sent to the session")
    this.name = "BtwHandled"
  }
}

/** Same wording as opencode v2, so answers behave the same. */
export const INSTRUCTIONS = [
  "The user is asking a quick side question about the conversation so far.",
  "Answer directly and concisely in markdown from what you already know.",
  "Do not call any tools and do not take any actions.",
].join(" ")

export const TOOLS_BLOCKED =
  "Tools are unavailable while answering a side question. Do not call any tools; answer now from what you already know."

/** A model that keeps calling tools after this many refusals is stopped. */
export const MAX_BLOCKED_CALLS = 3
export const DEFAULT_TIMEOUT_MS = 180_000

export type BtwState = {
  /** The session the question was asked in. */
  parentID: string
  question: string
  status: "pending" | "done" | "error"
  answer?: string
  error?: string
  created: number
  duration?: number
}

type Model = { providerID: string; modelID: string; variant?: string }
type MessageInfo = {
  id: string
  role: "user" | "assistant"
  agent?: string
  model?: Model
  time?: { created?: number; completed?: number }
  error?: { name?: string; data?: { message?: string } }
}
type Part = { type: string; text?: string; synthetic?: boolean; ignored?: boolean }
export type MessageWithParts = { info: MessageInfo; parts: Part[] }

type Result<T> = Promise<{ data?: T; error?: unknown }>

/**
 * The slice of the opencode SDK (v1 call shape) the engine needs. The plugin's
 * `client` satisfies it at runtime; its published types lag the server
 * (`metadata`, `variant`), hence the hand-written shape.
 */
export type BtwClient = {
  session: {
    messages(input: { path: { id: string } }): Result<MessageWithParts[]>
    fork(input: { path: { id: string }; body: { messageID?: string } }): Result<{
      id: string
      metadata?: Record<string, unknown>
    }>
    update(input: {
      path: { id: string }
      body: { title?: string; metadata?: Record<string, unknown> }
    }): Result<unknown>
    prompt(input: {
      path: { id: string }
      body: {
        agent?: string
        model?: { providerID: string; modelID: string }
        variant?: string
        parts: { type: "text"; text: string }[]
      }
    }): Result<MessageWithParts>
    abort(input: { path: { id: string } }): Result<unknown>
    delete(input: { path: { id: string } }): Result<unknown>
  }
}

/** Reads the side-question state off a session, if it is one. */
export function readBtw(session: { metadata?: Record<string, unknown> } | undefined): BtwState | undefined {
  const value = session?.metadata?.[METADATA_KEY]
  if (!value || typeof value !== "object") return undefined
  const state = value as Partial<BtwState>
  if (typeof state.parentID !== "string" || typeof state.question !== "string") return undefined
  if (state.status !== "pending" && state.status !== "done" && state.status !== "error") return undefined
  return state as BtwState
}

/**
 * Where to fork and what to ask with.
 *
 * A step still being generated is left out of the fork: its half-written
 * reasoning and tool calls cannot be replayed to the model reliably. Everything
 * before it is complete and matches what the session last sent, so it is also
 * exactly the cached prefix.
 */
export function forkPoint(messages: readonly MessageWithParts[]) {
  const last = messages.at(-1)?.info
  const running = last?.role === "assistant" && !last.time?.completed
  const user = messages.findLast((item) => item.info.role === "user")?.info
  return {
    /** Fork copies the messages before this one; undefined copies them all. */
    messageID: running ? last.id : undefined,
    agent: user?.agent,
    model: user?.model,
  }
}

export function buildPrompt(question: string) {
  return [INSTRUCTIONS, question].join("\n\n")
}

export function answerText(parts: readonly Part[]) {
  return parts
    .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
    .map((part) => part.text ?? "")
    .join("")
    .trim()
}

export function title(question: string) {
  const flat = question.replace(/\s+/g, " ").trim()
  return `/btw ${flat.length > 60 ? flat.slice(0, 59) + "…" : flat}`
}

function failure(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (cause && typeof cause === "object") {
    const data = (cause as { data?: { message?: unknown }; message?: unknown }).data
    if (typeof data?.message === "string") return data.message
    const message = (cause as { message?: unknown }).message
    if (typeof message === "string") return message
    return JSON.stringify(cause)
  }
  return String(cause)
}

async function unwrap<T>(call: Result<T>, what: string): Promise<T> {
  const result = await call
  if (result.error !== undefined && result.error !== null) throw new Error(`${what}: ${failure(result.error)}`)
  return result.data as T
}

export function createBtw(input: {
  client: BtwClient
  timeout?: number
  now?: () => number
  log?: (message: string) => void
}) {
  const { client } = input
  const now = input.now ?? Date.now
  const timeout = input.timeout ?? DEFAULT_TIMEOUT_MS
  /** Forks answering a side question, with how many tool calls each was refused. */
  const forks = new Map<string, number>()

  /**
   * Called before any tool runs. Throws for a side-question fork, which the
   * session reports to the model as a failed tool call. The tools stay in the
   * request (removing them would change the prefix and miss the prompt cache);
   * this is what makes that safe.
   */
  function guard(sessionID: string) {
    const blocked = forks.get(sessionID)
    if (blocked === undefined) return
    forks.set(sessionID, blocked + 1)
    if (blocked + 1 >= MAX_BLOCKED_CALLS) void client.session.abort({ path: { id: sessionID } }).catch(() => {})
    throw new Error(TOOLS_BLOCKED)
  }

  /** Answers `question` from `sessionID`'s context. Never rejects; failures are published like answers. */
  async function ask(sessionID: string, question: string): Promise<BtwState> {
    const created = now()
    let state: BtwState = { parentID: sessionID, question, status: "pending", created }
    let forkID: string | undefined
    let metadata: Record<string, unknown> = {}

    const publish = async (next: Partial<BtwState>) => {
      state = { ...state, ...next }
      if (!forkID) return
      await unwrap(
        client.session.update({ path: { id: forkID }, body: { metadata: { ...metadata, [METADATA_KEY]: state } } }),
        "publishing the answer",
      )
    }

    try {
      const messages = await unwrap(client.session.messages({ path: { id: sessionID } }), "reading the session")
      const point = forkPoint(messages)
      const fork = await unwrap(
        client.session.fork({ path: { id: sessionID }, body: { messageID: point.messageID } }),
        "forking the session",
      )
      forkID = fork.id
      forks.set(fork.id, 0)
      metadata = fork.metadata ?? {}
      // Titled before prompting so opencode does not spend a model call naming the fork.
      await unwrap(
        client.session.update({
          path: { id: fork.id },
          body: { title: title(question), metadata: { ...metadata, [METADATA_KEY]: state } },
        }),
        "marking the fork",
      )

      let timer: ReturnType<typeof setTimeout> | undefined
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void client.session.abort({ path: { id: fork.id } }).catch(() => {})
          reject(new Error(`No answer after ${Math.round(timeout / 1000)}s`))
        }, timeout)
      })
      const reply = await Promise.race([
        unwrap(
          client.session.prompt({
            path: { id: fork.id },
            body: {
              agent: point.agent,
              model: point.model && { providerID: point.model.providerID, modelID: point.model.modelID },
              variant: point.model?.variant,
              parts: [{ type: "text", text: buildPrompt(question) }],
            },
          }),
          "asking the model",
        ),
        expired,
      ]).finally(() => clearTimeout(timer))

      const answer = answerText(reply?.parts ?? [])
      if (!answer) {
        const reason = reply?.info?.error?.data?.message ?? reply?.info?.error?.name
        throw new Error(reason ? `The model did not answer: ${reason}` : "The model returned an empty answer")
      }
      await publish({ status: "done", answer, duration: now() - created })
    } catch (cause) {
      input.log?.(`side question failed: ${failure(cause)}`)
      await publish({ status: "error", error: failure(cause), duration: now() - created }).catch(() => {})
      if (state.status !== "error") state = { ...state, status: "error", error: failure(cause) }
    } finally {
      if (forkID) {
        forks.delete(forkID)
        await client.session.delete({ path: { id: forkID } }).catch(() => {})
      }
    }
    return state
  }

  return { ask, guard, active: () => forks.size }
}
