import { describe, expect, test } from "bun:test"
import {
  answerText,
  buildPrompt,
  createBtw,
  forkPoint,
  INSTRUCTIONS,
  MAX_BLOCKED_CALLS,
  METADATA_KEY,
  readBtw,
  title,
  TOOLS_BLOCKED,
  type BtwClient,
  type BtwState,
  type MessageWithParts,
} from "../src/btw.ts"

const user = (id: string, extra: Partial<MessageWithParts["info"]> = {}): MessageWithParts => ({
  info: { id, role: "user", agent: "build", model: { providerID: "acme", modelID: "big", variant: "high" }, ...extra },
  parts: [{ type: "text", text: "hi" }],
})
const assistant = (id: string, completed = true): MessageWithParts => ({
  info: { id, role: "assistant", time: { created: 1, completed: completed ? 2 : undefined } },
  parts: [{ type: "text", text: "hello" }],
})

/** A client that records calls; `reply` decides what the model "says". */
function fakeClient(options: {
  messages?: MessageWithParts[]
  reply?: () => Promise<MessageWithParts> | MessageWithParts
  fail?: Partial<Record<keyof BtwClient["session"], unknown>>
  forkMetadata?: Record<string, unknown>
}) {
  const calls: { name: string; input: any }[] = []
  const run = <T>(name: keyof BtwClient["session"], input: unknown, data: () => T | Promise<T>) => {
    calls.push({ name, input })
    if (options.fail?.[name] !== undefined) return Promise.resolve({ error: options.fail[name] })
    return Promise.resolve(data()).then((value) => ({ data: value }))
  }
  const client: BtwClient = {
    session: {
      messages: (input) => run("messages", input, () => options.messages ?? [user("m1"), assistant("m2")]),
      fork: (input) => run("fork", input, () => ({ id: "fork1", metadata: options.forkMetadata })),
      update: (input) => run("update", input, () => ({})),
      prompt: (input) => run("prompt", input, options.reply ?? (() => ({ info: { id: "a", role: "assistant" }, parts: [{ type: "text", text: " 42 " }] }))),
      abort: (input) => run("abort", input, () => true),
      delete: (input) => run("delete", input, () => true),
    },
  }
  const named = (name: string) => calls.filter((call) => call.name === name).map((call) => call.input)
  const published = () => named("update").map((input) => input.body.metadata[METADATA_KEY] as BtwState)
  return { client, calls, named, published }
}

describe("forkPoint", () => {
  test("forks the whole history when the session is idle", () => {
    expect(forkPoint([user("m1"), assistant("m2")])).toEqual({
      messageID: undefined,
      agent: "build",
      model: { providerID: "acme", modelID: "big", variant: "high" },
    })
  })

  test("leaves out the step still being generated", () => {
    expect(forkPoint([user("m1"), assistant("m2"), assistant("m3", false)]).messageID).toBe("m3")
  })

  test("uses the agent and model of the latest user message", () => {
    const point = forkPoint([user("m1"), assistant("m2"), user("m3", { agent: "plan", model: { providerID: "x", modelID: "y" } })])
    expect(point).toEqual({ messageID: undefined, agent: "plan", model: { providerID: "x", modelID: "y" } })
  })

  test("an empty session has nothing to pin", () => {
    expect(forkPoint([])).toEqual({ messageID: undefined, agent: undefined, model: undefined })
  })
})

describe("helpers", () => {
  test("answerText joins the visible text parts", () => {
    expect(
      answerText([
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "It is " },
        { type: "text", text: "hidden", synthetic: true },
        { type: "tool" },
        { type: "text", text: "42.\n" },
      ]),
    ).toBe("It is 42.")
  })

  test("buildPrompt puts the instructions before the question", () => {
    expect(buildPrompt("why?")).toBe(`${INSTRUCTIONS}\n\nwhy?`)
  })

  test("title is one short line", () => {
    expect(title("what\n is  this")).toBe("/btw what is this")
    expect(title("x".repeat(200)).length).toBe("/btw ".length + 60)
  })

  test("readBtw accepts only well-formed state", () => {
    const state: BtwState = { parentID: "s", question: "q", status: "pending", created: 1 }
    expect(readBtw({ metadata: { [METADATA_KEY]: state } })).toEqual(state)
    expect(readBtw(undefined)).toBeUndefined()
    expect(readBtw({})).toBeUndefined()
    expect(readBtw({ metadata: { [METADATA_KEY]: "yes" } })).toBeUndefined()
    expect(readBtw({ metadata: { [METADATA_KEY]: { ...state, status: "weird" } } })).toBeUndefined()
    expect(readBtw({ metadata: { [METADATA_KEY]: { question: "q", status: "done" } } })).toBeUndefined()
  })
})

describe("ask", () => {
  test("forks, asks with the session's agent and model, publishes the answer, deletes the fork", async () => {
    const fake = fakeClient({})
    let clock = 1000
    const btw = createBtw({ client: fake.client, now: () => (clock += 500) })
    const state = await btw.ask("ses1", "what is the answer?")

    expect(state).toMatchObject({ parentID: "ses1", question: "what is the answer?", status: "done", answer: "42" })
    expect(fake.calls.map((call) => call.name)).toEqual(["messages", "fork", "update", "prompt", "update", "delete"])
    expect(fake.named("fork")[0]).toEqual({ path: { id: "ses1" }, body: { messageID: undefined } })
    expect(fake.named("update")[0].body.title).toBe("/btw what is the answer?")
    expect(fake.named("prompt")[0]).toEqual({
      path: { id: "fork1" },
      body: {
        agent: "build",
        model: { providerID: "acme", modelID: "big" },
        variant: "high",
        parts: [{ type: "text", text: buildPrompt("what is the answer?") }],
      },
    })
    expect(fake.published().map((item) => item.status)).toEqual(["pending", "done"])
    expect(fake.published()[1]).toMatchObject({ answer: "42", duration: 500 })
    expect(fake.named("delete")).toEqual([{ path: { id: "fork1" } }])
    expect(btw.active()).toBe(0)
  })

  test("forks before a step that is still running", async () => {
    const fake = fakeClient({ messages: [user("m1"), assistant("m2"), assistant("m3", false)] })
    await createBtw({ client: fake.client }).ask("ses1", "q")
    expect(fake.named("fork")[0].body).toEqual({ messageID: "m3" })
  })

  test("keeps the metadata the fork inherited", async () => {
    const fake = fakeClient({ forkMetadata: { other: 1 } })
    await createBtw({ client: fake.client }).ask("ses1", "q")
    for (const input of fake.named("update")) expect(input.body.metadata.other).toBe(1)
  })

  test("an empty answer is an error that names the model's own error", async () => {
    const fake = fakeClient({
      reply: () => ({ info: { id: "a", role: "assistant", error: { name: "APIError", data: { message: "overloaded" } } }, parts: [] }),
    })
    const state = await createBtw({ client: fake.client }).ask("ses1", "q")
    expect(state).toMatchObject({ status: "error", error: "The model did not answer: overloaded" })
    expect(fake.published().at(-1)).toMatchObject({ status: "error", error: "The model did not answer: overloaded" })
    expect(fake.named("delete")).toHaveLength(1)
  })

  test("a failed request is published and the fork still deleted", async () => {
    const fake = fakeClient({ fail: { prompt: { data: { message: "model not found" } } } })
    const state = await createBtw({ client: fake.client }).ask("ses1", "q")
    expect(state).toMatchObject({ status: "error", error: "asking the model: model not found" })
    expect(fake.published().at(-1)?.status).toBe("error")
    expect(fake.named("delete")).toHaveLength(1)
  })

  test("a failed fork leaves nothing to clean up", async () => {
    const fake = fakeClient({ fail: { fork: { message: "nope" } } })
    const state = await createBtw({ client: fake.client }).ask("ses1", "q")
    expect(state).toMatchObject({ status: "error", error: "forking the session: nope" })
    expect(fake.named("update")).toHaveLength(0)
    expect(fake.named("delete")).toHaveLength(0)
  })

  test("gives up, aborts and cleans up after the timeout", async () => {
    const fake = fakeClient({ reply: () => new Promise(() => {}) })
    const state = await createBtw({ client: fake.client, timeout: 20 }).ask("ses1", "q")
    expect(state).toMatchObject({ status: "error", error: "No answer after 0s" })
    expect(fake.named("abort")).toEqual([{ path: { id: "fork1" } }])
    expect(fake.named("delete")).toHaveLength(1)
  })
})

describe("guard", () => {
  test("lets every other session use its tools", () => {
    const btw = createBtw({ client: fakeClient({}).client })
    expect(() => btw.guard("ses1")).not.toThrow()
  })

  test("refuses tools in a fork while it is answering, and only then", async () => {
    let release!: (value: MessageWithParts) => void
    const fake = fakeClient({ reply: () => new Promise<MessageWithParts>((resolve) => (release = resolve)) })
    const btw = createBtw({ client: fake.client })
    const asking = btw.ask("ses1", "q")
    while (!fake.named("prompt").length) await Bun.sleep(1)

    expect(() => btw.guard("fork1")).toThrow(TOOLS_BLOCKED)
    expect(() => btw.guard("ses1")).not.toThrow()

    release({ info: { id: "a", role: "assistant" }, parts: [{ type: "text", text: "done" }] })
    await asking
    expect(() => btw.guard("fork1")).not.toThrow()
  })

  test("aborts a fork that keeps calling tools", async () => {
    const fake = fakeClient({ reply: () => new Promise(() => {}) })
    const btw = createBtw({ client: fake.client, timeout: 60 })
    const asking = btw.ask("ses1", "q")
    while (!fake.named("prompt").length) await Bun.sleep(1)

    for (let call = 1; call < MAX_BLOCKED_CALLS; call++) {
      expect(() => btw.guard("fork1")).toThrow(TOOLS_BLOCKED)
      expect(fake.named("abort")).toHaveLength(0)
    }
    expect(() => btw.guard("fork1")).toThrow(TOOLS_BLOCKED)
    expect(fake.named("abort")).toEqual([{ path: { id: "fork1" } }])
    await asking
  })
})
