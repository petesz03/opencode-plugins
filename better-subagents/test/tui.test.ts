import { expect, test } from "bun:test"
import {
  buildSubagent,
  formatCost,
  formatDuration,
  formatPercent,
  formatTokens,
  meterFilled,
  meterLevel,
  orderTree,
  truncate,
  wrap,
  type MessageWithParts,
  type SubagentInfo,
} from "../src/tui/model.ts"
import { clip, detailHeader, lineWidth, listRow, meter, spread, summary, timelineLines, treeRow, windowStart, type Line } from "../src/tui/render.ts"

// ------------------------------------------------------------------ fixtures

const providers = [
  { id: "acme", name: "Acme", models: { "big-1": { name: "Big One", limit: { context: 200_000, output: 8000 } } } },
] as any

function session(id: string, parentID: string | undefined, title: string, created = 1000): any {
  return { id, parentID, title, time: { created, updated: created } }
}

let counter = 0
function user(text: string, extra: Record<string, unknown> = {}, part: Record<string, unknown> = {}): MessageWithParts {
  const id = `msg${++counter}`
  return {
    info: { id, sessionID: "s", role: "user", agent: "researcher", model: { providerID: "acme", modelID: "big-1" }, time: { created: 1000 }, ...extra },
    parts: [{ id: `p${counter}`, type: "text", text, ...part }],
  } as any
}

function assistant(tokens: [input: number, output: number, cacheRead?: number], parts: any[] = [], extra: Record<string, unknown> = {}): MessageWithParts {
  const id = `msg${++counter}`
  return {
    info: {
      id,
      sessionID: "s",
      role: "assistant",
      agent: "researcher",
      mode: "researcher",
      providerID: "acme",
      modelID: "big-1",
      cost: 0.01,
      time: { created: 2000, completed: 5000 },
      tokens: { input: tokens[0], output: tokens[1], reasoning: 0, cache: { read: tokens[2] ?? 0, write: 0 } },
      ...extra,
    },
    parts: parts.map((part, index) => ({ id: `${id}-${index}`, ...part })),
  } as any
}

const tool = (name: string, input: Record<string, unknown>, status = "completed") => ({
  type: "tool",
  tool: name,
  state: { status, input, title: "", time: status === "completed" ? { start: 100, end: 350 } : { start: 100 } },
})
const text = (value: string) => ({ type: "text", text: value })

function build(messages: MessageWithParts[], options: Partial<Parameters<typeof buildSubagent>[0]> = {}) {
  return buildSubagent({
    session: session("s", "root", "Read the notes (@researcher subagent)"),
    messages,
    providers,
    root: "/work",
    ...options,
  })
}

function info(overrides: Partial<SubagentInfo> = {}): SubagentInfo {
  return {
    ...build([user("Read the notes"), assistant([1000, 50, 3000], [tool("read", { filePath: "/work/notes.txt" }), text("Done.")])]),
    depth: 0,
    last: true,
    ancestorsLast: [],
    spawnedBy: "lead",
    ...overrides,
  }
}

const plain = (line: Line) => line.map((item) => item.text).join("")

// --------------------------------------------------------------------- model

test("derives the agent, model name, variant and title from a subagent session", () => {
  const result = build([user("Read the notes"), assistant([1000, 50, 3000], [], { variant: "high" })])
  expect(result).toMatchObject({
    agent: "researcher",
    title: "Read the notes",
    modelName: "Big One",
    providerName: "Acme",
    variant: "high",
    status: "done",
  })
  // no message names a variant: fall back to the agent's configured one
  expect(build([user("x"), assistant([1, 1])], { configuredVariant: () => "max" }).variant).toBe("max")
  // unknown model: show its id rather than nothing
  expect(build([user("x"), assistant([1, 1], [], { modelID: "mystery" })]).modelName).toBe("mystery")
})

test("context is the last step's tokens, measured against the window or the compaction limit", () => {
  const messages = [user("go"), assistant([1000, 50, 3000]), assistant([2000, 100, 58_000])]
  const windowed = build(messages).context
  expect(windowed).toMatchObject({ used: 60_100, capacity: 200_000, window: 200_000 })
  expect(windowed.fraction).toBeCloseTo(0.3005)

  const limited = build(messages, { compactLimit: () => 80_000 }).context
  expect(limited).toMatchObject({ used: 60_100, capacity: 80_000, compactAt: 80_000 })
  // a limit above the window never applies, the window fills first
  expect(build(messages, { compactLimit: () => 500_000 }).context.capacity).toBe(200_000)
  // over the limit is clamped, an unknown model has no fraction at all
  expect(build(messages, { compactLimit: () => 1000 }).context.fraction).toBe(1)
  expect(build([user("x"), assistant([5, 5], [], { modelID: "mystery" })]).context.fraction).toBeUndefined()
})

test("after a compaction the context is the summary, and the compaction is counted", () => {
  const result = build([
    user("go"),
    assistant([50_000, 100, 0], [tool("read", { filePath: "/work/a.txt" })]),
    user("", {}, { type: "compaction", auto: true }),
    assistant([50_000, 900, 0], [text("summary of the work")], { summary: true }),
  ])
  expect(result.context.used).toBe(900)
  expect(result.compactions).toBe(1)
  expect(result.steps).toBe(1)
  expect(result.timeline.map((item) => item.kind)).toEqual(["prompt", "tool", "compaction"])
})

test("totals tokens, cost, prompts, steps and tool calls", () => {
  const result = build([
    user("first"),
    assistant([1000, 50, 3000], [tool("read", { filePath: "/work/a.txt" }), tool("read", { filePath: "/work/b.txt" })]),
    assistant([200, 80, 4000], [tool("grep", { pattern: "secret" }), text("Found it.")]),
    user("Continue", {}, { synthetic: true }),
    user("second"),
    assistant([300, 20, 4500], [text("Done.")]),
  ])
  expect(result.tokens).toEqual({ input: 1500, output: 150, reasoning: 0, cacheRead: 11_500, cacheWrite: 0, total: 13_150 })
  expect(result.cost).toBeCloseTo(0.03)
  expect(result).toMatchObject({ prompts: 2, steps: 3, toolCalls: 3, activeMs: 9000 })
  expect(result.tools).toEqual([["read", 2], ["grep", 1]])
  expect(result.timeline).toContainEqual({ kind: "tool", tool: "read", title: "a.txt", status: "completed", ms: 250 })
  expect(result.timeline).toContainEqual({ kind: "prompt", text: "Continue", synthetic: true })
})

test("status and current activity", () => {
  const busy = { type: "busy" } as const
  const thinking = build([user("go"), assistant([0, 0], [], { time: { created: 2000 } })], { status: busy })
  expect(thinking).toMatchObject({ status: "running", activity: "thinking", runningSince: 2000 })

  const reading = build([user("go"), assistant([0, 0], [tool("read", { filePath: "/work/notes.txt" }, "running")])], { status: busy })
  expect(reading.activity).toBe("read notes.txt")
  const delegating = build(
    [user("go"), assistant([0, 0], [tool("task", { subagent_type: "writer", description: "Write a poem" }, "running")])],
    { status: busy },
  )
  expect(delegating.activity).toBe("waiting on @writer: Write a poem")
  expect(build([user("go")], { status: busy }).activity).toBe("starting")

  // finished agents have no activity
  expect(build([user("go"), assistant([1, 1], [text("Done.")])]).activity).toBeUndefined()
  expect(build([]).status).toBe("idle")
  expect(build([user("go"), assistant([1, 1])], { status: { type: "retry", attempt: 2, message: "overloaded", next: 0 } })).toMatchObject({
    status: "retry",
    statusDetail: "overloaded",
  })
  const failed = build([user("go"), assistant([1, 1], [], { error: { name: "APIError", data: { message: "boom" } } })])
  expect(failed).toMatchObject({ status: "error", statusDetail: "boom" })
  expect(build([user("go"), assistant([1, 1], [], { error: { name: "MessageAbortedError", data: {} } })]).status).toBe("aborted")
})

test("orders subagents as a tree: depth first, siblings by creation time", () => {
  const sessions = [
    session("c", "root", "c", 30),
    session("a", "root", "a", 10),
    session("a2", "a", "a2", 25),
    session("a1", "a", "a1", 15),
    session("a1x", "a1", "a1x", 16),
    session("other", "elsewhere", "other", 5),
    session("root", undefined, "root", 1),
  ]
  expect(orderTree("root", sessions).map((node) => `${node.session.id}:${node.depth}:${node.last}`)).toEqual([
    "a:0:false",
    "a1:1:false",
    "a1x:2:true",
    "a2:1:true",
    "c:0:true",
  ])
})

test("formatting", () => {
  expect([0, 999, 1000, 4567, 12_345, 199_999, 1_200_000].map(formatTokens)).toEqual(["0", "999", "1k", "4.6k", "12k", "200k", "1.2M"])
  expect([undefined, 0, 0.004, 0.616, 1].map(formatPercent)).toEqual(["–", "0%", "<1%", "62%", "100%"])
  expect([0, 400, 5000, 75_000, 3_725_000].map(formatDuration)).toEqual(["0s", "<1s", "5s", "1m 15s", "1h 02m"])
  expect([0, 0.004, 1.239].map(formatCost)).toEqual(["$0", "<$0.01", "$1.24"])
  expect(truncate("hello world", 8)).toBe("hello w…")
  expect(truncate("hello", 8)).toBe("hello")
  expect(wrap("one two three four five six", 9, 2)).toEqual(["one two", "three fo…"])
  expect(wrap("short", 20, 3)).toEqual(["short"])
})

// -------------------------------------------------------------------- render

test("the meter lights more cells and changes colour as the context fills", () => {
  expect([undefined, 0, 0.01, 0.5, 0.62, 0.99, 1].map((value) => meterFilled(value))).toEqual([0, 0, 1, 4, 5, 8, 8])
  expect([0.1, 0.49, 0.5, 0.74, 0.75, 0.899, 0.9, 1].map(meterLevel)).toEqual([
    "low", "low", "medium", "medium", "high", "critical", "critical", "critical",
  ])
  expect(meter(0.62)).toEqual([{ text: "▮▮▮▮▮", tone: "warning", bold: undefined }, { text: "▮▮▮", tone: "faint", bold: undefined }])
  expect(meter(0.2)[0]!.tone).toBe("success")
  expect(meter(0.8)[0]!.tone).toBe("hot")
  expect(meter(0.95)[0]!.tone).toBe("danger")
  expect(lineWidth(meter(undefined))).toBe(8)
  for (const value of [0, 0.3, 1]) expect(lineWidth(meter(value))).toBe(8)
})

test("spread and clip keep lines to an exact width", () => {
  const left: Line = [{ text: "researcher" }, { text: "  a long task title that will not fit" }]
  const right: Line = [{ text: "62%" }]
  for (const width of [80, 40, 20, 8]) expect(lineWidth(spread(left, right, width))).toBe(width)
  expect(plain(spread(left, right, 24))).toBe("researcher  a long…  62%")
  expect(plain(clip(left, 12))).toBe("researcher…")
})

test("list rows are one line, exactly as wide as asked at any width", () => {
  const item = info({ variant: "high" })
  for (const width of [84, 60, 46, 30]) expect(lineWidth(listRow(item, width, 10_000, 0))).toBe(width)
  // the context on the right is the meter, how full it is and the size it is measured against
  const row = plain(listRow(item, 84, 10_000, 0))
  expect(row).toMatch(/^✓ researcher  Big One · high · 1 step · 3s\s+▮{8}\s+2% of 200k$/)
  // neither the task nor the tokens in use: both are in the detail view
  expect(row).not.toContain("Read the notes")
  expect(row).not.toContain("4k")
  // context sizes of different lengths leave the meters in the same column
  const small = plain(listRow(info({ context: { used: 3500, capacity: 7000, fraction: 0.5 } }), 84, 10_000, 0))
  expect(small).toMatch(/▮{8}  50% of   7k$/)
  expect(small.indexOf("▮")).toBe(row.indexOf("▮"))
  expect(plain(listRow(info({ context: { used: 3500 } }), 84, 10_000, 0))).toMatch(/▮{8}    – of    \?$/)
  // narrow rows keep the meter and percentage and drop the size
  expect(plain(listRow(item, 40, 10_000, 0))).toMatch(/^✓ researcher  Big One · h… ▮{8}\s+2%$/)
})

test("working and retrying rows say so before anything else", () => {
  const working = info({ status: "running", activity: "read notes.txt", runningSince: 9000 })
  const row = listRow(working, 84, 10_000, 3)
  expect(plain(row)).toMatch(/^⠸ researcher  working · read notes\.txt · Big One · 1 step · 4s/)
  expect(row.find((item) => item.text === "working")).toMatchObject({ tone: "primary", bold: true })

  const retrying = info({ status: "retry", statusDetail: "The inference service is overloaded. Please try again later." })
  // the reason is cut to what the line has left, so the model, steps and meter stay whole
  expect(plain(listRow(retrying, 84, 10_000, 0))).toMatch(/^↻ researcher  retrying · The in[^·]*… · Big One · 1 step · 3s ▮{8}\s+2% of 200k$/)
  expect(plain(listRow(retrying, 140, 10_000, 0))).toContain("The inference service is overloaded. Please try again later. · Big One")
  expect(summary([working, retrying, info()])).toBe("3 spawned · 2 working · 12k tokens")
})

test("nested subagents are drawn as a tree", () => {
  const child = info({ depth: 1, last: false, ancestorsLast: [true] })
  const grandchild = info({ depth: 2, last: true, ancestorsLast: [true, false] })
  expect(plain(listRow(child, 60, 0, 0))).toMatch(/^├─ ✓ researcher  Big One/)
  expect(plain(listRow(grandchild, 60, 0, 0))).toMatch(/^│  └─ ✓ researcher  Big One/)
})

test("beside its details a subagent is one short row: place in the tree, status, name and how full its context is", () => {
  const item = info()
  for (const width of [30, 24, 16]) expect(lineWidth(treeRow(item, width, 10_000, 0))).toBe(width)
  expect(plain(treeRow(item, 24, 10_000, 0))).toBe("✓ researcher          2%")
  // the percentage takes the colour of the meter
  expect(treeRow(info({ context: { used: 190_000, capacity: 200_000, fraction: 0.95 } }), 24, 0, 0).at(-1)).toMatchObject({ text: " 95%", tone: "danger" })
  expect(treeRow(info({ context: { used: 3500 } }), 24, 0, 0).at(-1)).toMatchObject({ text: "   –", tone: "faint" })
  const grandchild = info({ depth: 2, last: true, ancestorsLast: [true, false] })
  expect(plain(treeRow(grandchild, 26, 0, 0))).toBe("│  └─ ✓ researcher      2%")
  // one that is working shows for how long, but only where its name still fits
  const working = info({ status: "running", runningSince: 9000 })
  expect(plain(treeRow(working, 26, 10_000, 3))).toBe("⠸ researcher      4s    2%")
  expect(plain(treeRow(working, 20, 10_000, 3))).toBe("⠸ researcher      2%")
  expect(plain(treeRow({ ...working, agent: "a-very-long-agent-name" }, 20, 10_000, 3))).toBe("⠸ a-very-long-…   2%")
})

test("the details show everything when there is room and shed lines when there is not", () => {
  const item = info({ context: { used: 4600, capacity: 5000, window: 200_000, compactAt: 5000, fraction: 0.92 }, compactions: 2 })
  const full = detailHeader(item, 84, 10_000, 0, 20, true).map(plain)
  expect(full[0]).toBe("Status    ✓ done")
  expect(full[1]).toBe("Task      Read the notes")
  const long = detailHeader({ ...item, title: "Read every note in the folder and report what each one says ".repeat(3).trim() }, 60, 10_000, 0, 20, true)
  expect(long.map(plain).filter((line) => /^Task/.test(line)).length).toBe(1)
  expect(long.map(plain).slice(1, 4).every((line) => /^(Task {6}| {10})\S/.test(line))).toBe(true) // wrapped under its label
  expect(full.find((line) => line.startsWith("Model"))).toBe("Model     Big One · Acme · variant default")
  expect(full.find((line) => line.startsWith("Context"))).toBe(
    "Context   ▮▮▮▮▮▮▮▮  92%  4.6k of 5k compaction limit · 200k window · compacted 2×",
  )
  expect(full.find((line) => line.startsWith("Tokens"))).toBe("Tokens    4k total · $0.01 · in 1k · out 50 · cache 3k read")
  expect(full.find((line) => line.startsWith("Activity"))).toBe("Activity  1 prompt · 1 step · 1 tool call (read ×1)")
  expect(full.find((line) => line.startsWith("Spawned"))).toBe("Spawned   9s ago by lead · worked 3s")
  // the groups are set apart: status and task, model and what it uses, what it did and when
  expect(full.map((line) => line.split(" ")[0])).toEqual(["Status", "Task", "", "Model", "Context", "Tokens", "", "Activity", "Spawned", ""])
  expect(plain(detailHeader(info({ status: "running", activity: "read notes.txt" }), 84, 10_000, 3, 20, true)[0]!)).toBe(
    "Status    ⠸ working · read notes.txt",
  )

  // a value too long for its line continues under itself, broken between its parts
  const narrow = detailHeader(item, 50, 10_000, 0, 20, true)
  for (const line of narrow) expect(lineWidth(line)).toBeLessThanOrEqual(50)
  const at = narrow.map(plain).findIndex((line) => line.startsWith("Context"))
  expect(narrow.map(plain).slice(at, at + 4)).toEqual([
    "Context   ▮▮▮▮▮▮▮▮  92%  4.6k of 5k",
    "          compaction limit · 200k window · compac…",
    "Tokens    4k total · $0.01 · in 1k · out 50",
    "          cache 3k read",
  ])
  // without rows to spare it is cut instead
  const tight = detailHeader(item, 50, 10_000, 0, 20, false).map(plain)
  expect(tight.find((line) => line.startsWith("Context"))).toBe("Context   ▮▮▮▮▮▮▮▮  92%  4.6k of 5k compaction li…")
  expect(tight.length).toBe(7)
  for (const line of detailHeader(item, 30, 10_000, 0, 20, true)) expect(lineWidth(line)).toBeLessThanOrEqual(30)

  const labels = (maxLines: number, spacious = false, width = 84) =>
    detailHeader(item, width, 10_000, 0, maxLines, spacious).map((line) => plain(line).split(/\s{2,}| /)[0])
  expect(labels(7)).toEqual(["Status", "Task", "Model", "Context", "Tokens", "Activity", "Spawned"])
  expect(labels(5)).toEqual(["Status", "Task", "Model", "Context", "Tokens"])
  // the task is shown nowhere else, so it outlasts the model (which the list has too)
  expect(labels(3)).toEqual(["Status", "Task", "Context"])
  expect(labels(1)).toEqual(["Status", "Task", "Context"])
  // spacing and second lines are the first to go
  expect(labels(8, true, 50)).toEqual(["Status", "Task", "Model", "Context", "", "Tokens", "Activity", "Spawned"])
  expect(labels(7, true, 50)).toEqual(["Status", "Task", "Model", "Context", "Tokens", "Activity", "Spawned"])
})

test("the conversation is rendered one entry per line, long text wrapped to three", () => {
  const item = info({
    timeline: [
      { kind: "prompt", text: "word ".repeat(60).trim(), synthetic: false },
      { kind: "tool", tool: "read", title: "notes.txt", status: "completed", ms: 250 },
      { kind: "tool", tool: "bash", title: "sleep 100", status: "running" },
      { kind: "compaction", auto: true },
      { kind: "reply", text: "All done." },
      { kind: "error", text: "boom" },
    ],
  })
  const lines = timelineLines(item, 40)
  for (const line of lines) expect(lineWidth(line)).toBeLessThanOrEqual(40)
  expect(lines.map(plain).map((line) => line.replace(/\s+/g, " "))).toEqual([
    "› word word word word word word word",
    " word word word word word word word",
    " word word word word word word word wo…",
    " read notes.txt <1s",
    " bash sleep 100 …",
    "◇ context compacted automatically",
    "‹ All done.",
    "✗ boom",
  ])
})

test("the list window follows the selection with as little movement as possible", () => {
  expect(windowStart(0, 0, 3, 10)).toBe(0)
  expect(windowStart(0, 2, 3, 10)).toBe(0)
  expect(windowStart(0, 3, 3, 10)).toBe(1)
  expect(windowStart(1, 9, 3, 10)).toBe(7)
  expect(windowStart(7, 8, 3, 10)).toBe(7)
  expect(windowStart(7, 2, 3, 10)).toBe(2)
  // the list shrank below the old window
  expect(windowStart(7, 1, 3, 4)).toBe(1)
  expect(windowStart(5, 0, 8, 2)).toBe(0)
})
