import { expect, test } from "bun:test"
import { contextTokens, createCompactionWatcher, type CompactRequest } from "../src/compaction.ts"

function step(overrides: Record<string, unknown> = {}, tokens = { input: 900, output: 50, cache: { read: 100, write: 0 } }) {
  return {
    type: "message.updated",
    properties: {
      info: {
        id: "msg1",
        sessionID: "ses1",
        role: "assistant",
        mode: "researcher",
        providerID: "p",
        modelID: "m",
        finish: "tool-calls",
        tokens: { reasoning: 0, ...tokens },
        ...overrides,
      },
    },
  } as any
}

function setup(limits: Record<string, number>) {
  const calls: CompactRequest[] = []
  let release!: () => void
  const watcher = createCompactionWatcher({
    limit: (agent) => limits[agent],
    compact: (request) => {
      calls.push(request)
      return new Promise<void>((resolve) => (release = resolve))
    },
  })
  return { calls, watcher, release: () => release() }
}

test("context tokens match opencode's overflow formula", () => {
  expect(contextTokens({ input: 1, output: 2, cache: { read: 3, write: 4 } })).toBe(10)
  expect(contextTokens({ total: 99, input: 1, output: 2, cache: { read: 3, write: 4 } })).toBe(99)
})

test("compacts once a tool-call step reaches the limit", async () => {
  const { calls, watcher } = setup({ researcher: 1000 })
  await watcher(step())
  expect(calls).toEqual([{ sessionID: "ses1", agent: "researcher", providerID: "p", modelID: "m", tokens: 1050, limit: 1000 }])
})

test("ignores steps under the limit, final steps, summaries and agents without a limit", async () => {
  const { calls, watcher } = setup({ researcher: 5000 })
  await watcher(step())
  await watcher(step({ mode: "writer" }))
  const big = { input: 9000, output: 0, cache: { read: 0, write: 0 } }
  await watcher(step({ finish: "stop" }, big))
  await watcher(step({ summary: true }, big))
  expect(calls).toEqual([])
  await watcher(step({ agent: "researcher", mode: "build" }, big))
  expect(calls.length).toBe(1)
})

test("does not ask again while a compaction is pending, and re-arms after session.compacted", async () => {
  const { calls, watcher } = setup({ researcher: 1000 })
  await watcher(step())
  await watcher(step({ id: "msg2" }))
  expect(calls.length).toBe(1)
  await watcher({ type: "session.compacted", properties: { sessionID: "ses1" } } as any)
  await watcher(step({ id: "msg2" }))
  expect(calls.length).toBe(2)
})
