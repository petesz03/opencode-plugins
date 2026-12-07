import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { Event, Message, Part, Session, SessionStatus } from "@opencode-ai/sdk/v2"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { loadSubagents, resolveSubagentsDir, type SubagentDefinition } from "../config.ts"
import { buildSubagent, orderTree, type MessageWithParts, type SubagentInfo } from "./model.ts"

type EventOf<Type extends string> = Extract<Event, { type: Type }>

/**
 * Live view of every subagent session below the root of `startSessionID`:
 * loaded once from the server, then kept current from the event stream.
 * Must be created inside a Solid owner; it stops listening on cleanup.
 */
export function createSubagentStore(api: TuiPluginApi, startSessionID: string | undefined) {
  const sessions = new Map<string, Session>()
  const messages = new Map<string, MessageWithParts[]>()
  const status = new Map<string, SessionStatus>()
  let definitions: Record<string, SubagentDefinition> = {}

  const [version, setVersion] = createSignal(0)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string>()
  const [rootID, setRootID] = createSignal<string>()

  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  // Events arrive in bursts while agents work; redraw at most ~12 times a second.
  const changed = () => {
    if (timer || disposed) return
    timer = setTimeout(() => {
      timer = undefined
      setVersion((value) => value + 1)
    }, 80)
  }

  const tracked = (sessionID: string) => sessions.has(sessionID)

  async function loadMessages(sessionID: string) {
    const result = await api.client.session.messages({ sessionID })
    if (disposed || !result.data) return
    messages.set(sessionID, result.data as MessageWithParts[])
    changed()
  }

  async function loadChildren(parentID: string): Promise<void> {
    const result = await api.client.session.children({ sessionID: parentID })
    await Promise.all(
      (result.data ?? []).map(async (child) => {
        sessions.set(child.id, child)
        await Promise.all([loadMessages(child.id), loadChildren(child.id)])
      }),
    )
  }

  async function load() {
    if (!startSessionID) return
    // The dialog may be opened from inside a subagent's session: climb to the top.
    let id = startSessionID
    for (let hops = 0; hops < 32; hops++) {
      const session = api.state.session.get(id) ?? (await api.client.session.get({ sessionID: id })).data
      if (!session?.parentID) break
      id = session.parentID
    }
    setRootID(id)
    const [statuses, loaded] = await Promise.all([
      api.client.session.status(),
      loadSubagents(resolveSubagentsDir(api.state.path.directory)).catch(() => undefined),
      loadChildren(id),
    ])
    for (const [sessionID, value] of Object.entries(statuses.data ?? {})) status.set(sessionID, value)
    if (loaded) definitions = loaded.subagents
  }

  load()
    .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
    .finally(() => {
      setLoading(false)
      changed()
    })

  // ------------------------------------------------------------ live updates

  const reloading = new Set<string>()
  const reload = (sessionID: string) => {
    if (reloading.has(sessionID)) return
    reloading.add(sessionID)
    setTimeout(() => {
      reloading.delete(sessionID)
      if (!disposed) void loadMessages(sessionID).catch(() => {})
    }, 150)
  }

  const upsertSession = (info: Session) => {
    const root = rootID()
    if (!tracked(info.id) && !(info.parentID && (info.parentID === root || tracked(info.parentID)))) return
    const isNew = !tracked(info.id)
    sessions.set(info.id, info)
    if (isNew) reload(info.id)
    changed()
  }

  const upsertMessage = (info: Message) => {
    if (!tracked(info.sessionID)) return
    const list = messages.get(info.sessionID) ?? []
    const index = list.findIndex((item) => item.info.id === info.id)
    if (index >= 0) list[index] = { info, parts: list[index]!.parts }
    else list.push({ info, parts: [] })
    messages.set(info.sessionID, list)
    changed()
  }

  const upsertPart = (part: Part) => {
    if (!tracked(part.sessionID)) return
    const message = messages.get(part.sessionID)?.find((item) => item.info.id === part.messageID)
    if (!message) return reload(part.sessionID)
    const index = message.parts.findIndex((item) => item.id === part.id)
    if (index >= 0) message.parts[index] = part
    else message.parts.push(part)
    changed()
  }

  const on = api.event.on as <Type extends string>(type: Type, handler: (event: EventOf<Type>) => void) => () => void
  const off = [
    on("session.created", (event) => upsertSession(event.properties.info)),
    on("session.updated", (event) => upsertSession(event.properties.info)),
    on("session.deleted", (event) => {
      const id = (event.properties as { sessionID?: string; info?: Session }).sessionID ?? event.properties.info?.id
      if (id && sessions.delete(id)) changed()
    }),
    on("message.updated", (event) => upsertMessage(event.properties.info)),
    on("message.removed", (event) => {
      const list = messages.get(event.properties.sessionID)
      if (!list) return
      messages.set(
        event.properties.sessionID,
        list.filter((item) => item.info.id !== event.properties.messageID),
      )
      changed()
    }),
    on("message.part.updated", (event) => upsertPart(event.properties.part)),
    on("message.part.removed", (event) => {
      if (tracked(event.properties.sessionID)) reload(event.properties.sessionID)
    }),
    on("session.status", (event) => {
      status.set(event.properties.sessionID, event.properties.status)
      if (tracked(event.properties.sessionID)) changed()
    }),
    on("session.idle", (event) => {
      status.set(event.properties.sessionID, { type: "idle" })
      if (tracked(event.properties.sessionID)) changed()
    }),
    on("session.compacted", (event) => {
      if (tracked(event.properties.sessionID)) reload(event.properties.sessionID)
    }),
  ]

  onCleanup(() => {
    disposed = true
    if (timer) clearTimeout(timer)
    for (const unsubscribe of off) unsubscribe()
  })

  // ---------------------------------------------------------------- derived

  const subagents = createMemo<SubagentInfo[]>(() => {
    version()
    const root = rootID()
    if (!root) return []
    const rootAgent = api.state.session
      .messages(root)
      .findLast((message) => message.role === "user")?.agent
    const built = new Map<string, SubagentInfo>()
    return orderTree(root, [...sessions.values()]).map((node) => {
      const parent = node.session.parentID ? built.get(node.session.parentID) : undefined
      const info: SubagentInfo = {
        ...buildSubagent({
          session: node.session,
          messages: messages.get(node.session.id) ?? [],
          status: status.get(node.session.id),
          providers: api.state.provider,
          compactLimit: (agent) => (definitions[agent]?.disabled ? undefined : definitions[agent]?.compact_token_limit),
          configuredVariant: (agent) => api.state.config.agent?.[agent]?.variant,
          root: api.state.path.worktree || api.state.path.directory,
        }),
        depth: node.depth,
        last: node.last,
        ancestorsLast: node.ancestorsLast,
        spawnedBy: parent?.agent ?? rootAgent,
      }
      built.set(info.sessionID, info)
      return info
    })
  })

  return { subagents, loading, error, rootID }
}
