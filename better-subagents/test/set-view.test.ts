import { expect, test } from "bun:test"
import type { LoadedConfig } from "../src/configs.ts"
import { hintLine, lineWidth, type Line } from "../src/tui/render.ts"
import { fieldKind, fieldRows } from "../src/tui/set-model.ts"
import {
  chipStrip,
  configLines,
  configState,
  delegateChips,
  delegationTree,
  fieldLine,
  fieldSlots,
  inputPrefix,
  treeLine,
  treeRows,
  type TreeRow,
} from "../src/tui/set-view.ts"

const text = (line: Line) => line.map((item) => item.text).join("")
const tones = (line: Line) => line.filter((item) => item.text.trim()).map((item) => `${item.text.trim()}:${item.tone ?? "text"}`)

const TEAM: LoadedConfig = {
  name: "team",
  raw: {
    $schema: "x",
    lead: { definition: "Lead.", delegate: ["researcher", "writer"], model: "p/m", mode: "all" },
    researcher: { definition: "Research.", delegate: [] },
    writer: { definition: "Write.", delegate: ["researcher", "explore", "ghost"], variant: "high" },
  },
}
const DRAFT: LoadedConfig = { name: "draft", raw: { idea: { definition: "" }, old: { definition: "Old.", disabled: true } } }
const BROKEN: LoadedConfig = { name: "broken", raw: {}, error: "Unexpected token" }
const ALL = [BROKEN, DRAFT, TEAM]

test("the tree lists each config with its subagents, and rows to add more", () => {
  expect(treeRows(ALL).map((row) => row.key)).toEqual([
    "c:broken", // a config that cannot be read has no subagents to show, and none can be added
    "c:draft",
    "a:draft/idea",
    "a:draft/old",
    "+a:draft",
    "c:team",
    "a:team/lead",
    "a:team/researcher",
    "a:team/writer",
    "+a:team",
    "+c",
  ])
  expect(treeRows([]).map((row) => row.key)).toEqual(["+c"])
})

test("a name is typed where the entry is, or will be", () => {
  const keys = (naming: Parameters<typeof treeRows>[1]) => treeRows([DRAFT, TEAM], naming).map((row) => row.key)
  const base = keys(undefined)
  const swap = (key: string) => base.map((item) => (item === key ? "input" : item))
  const after = (key: string) => base.flatMap((item) => (item === key ? [item, "input"] : [item]))

  // a rename and a new entry take the place of the row; a copy follows what it copies
  expect(keys({ what: "rename-config", config: "team" })).toEqual(swap("c:team"))
  expect(keys({ what: "rename-agent", config: "team", agent: "writer" })).toEqual(swap("a:team/writer"))
  expect(keys({ what: "new-agent", config: "draft" })).toEqual(swap("+a:draft"))
  expect(keys({ what: "new-config" })).toEqual(swap("+c"))
  expect(keys({ what: "copy-agent", config: "team", agent: "lead" })).toEqual(after("a:team/lead"))
  expect(keys({ what: "copy-config", config: "draft" })).toEqual(after("+a:draft")) // after the whole config

  const input = (naming: Parameters<typeof treeRows>[1]) =>
    treeRows([DRAFT, TEAM], naming).find((row) => row.kind === "input") as Extract<TreeRow, { kind: "input" }>
  expect(text(inputPrefix(input({ what: "rename-config", config: "team" }), "draft"))).toBe("○ ")
  expect(text(inputPrefix(input({ what: "new-config" }), undefined))).toBe("+ ")
  expect(text(inputPrefix(input({ what: "copy-agent", config: "team", agent: "lead" }), undefined))).toBe("├─ ")
  expect(text(inputPrefix(input({ what: "new-agent", config: "team" }), undefined))).toBe("└─ ")
})

test("tree rows say what is in use and what cannot load", () => {
  const line = (key: string, active?: string) => treeLine(treeRows(ALL).find((row) => row.key === key) as never, ALL, active, 24)
  for (const key of ["c:team", "a:team/lead", "+a:team", "+c"]) expect(lineWidth(line(key))).toBe(24)

  // without a choice every config is in use; with one, only that
  expect(text(line("c:team"))).toBe("● team            in use")
  expect(text(line("c:draft"))).toBe("● draft           in use")
  expect(text(line("c:team", "team"))).toBe("● team            in use")
  expect(text(line("c:draft", "team")).trimEnd()).toBe("○ draft")
  expect(tones(line("c:draft", "team"))).toEqual(["○:muted", "draft:muted"])
  expect(text(line("c:broken"))).toBe("● broken      unreadable")

  expect(text(line("a:team/lead")).trimEnd()).toBe("├─ lead")
  expect(tones(line("a:draft/idea"))).toEqual(["├─:faint", "idea:text", "empty:warning"])
  expect(tones(line("a:draft/old"))).toEqual(["├─:faint", "old:muted", "off:muted"])
  expect(tones(line("a:team/lead", "draft"))).toEqual(["├─:faint", "lead:muted"]) // its config is not loaded
  expect(text(line("+a:team")).trimEnd()).toBe("└─ + new subagent")
  expect(text(line("+c")).trimEnd()).toBe("+ new config")
  // a long name gives way to the tag
  const long: LoadedConfig = { name: "a-very-long-config-name-indeed", raw: {} }
  expect(text(treeLine({ key: "c", kind: "config", config: long.name }, [long], undefined, 24))).toBe("● a-very-long-co… in use")
})

test("delegation is drawn as a tree from the entry points", () => {
  const drawn = (raw: Record<string, unknown>) => delegationTree(raw).map((node) => `${node.rails}${node.name}${node.loop ? " ↺" : ""}${node.local ? "" : " (other)"}`)
  expect(drawn(TEAM.raw)).toEqual([
    "lead",
    "├─ researcher",
    "└─ writer",
    "   ├─ researcher",
    "   ├─ explore (other)",
    "   └─ ghost (other)",
  ])
  // nobody delegates to either: both are entry points
  expect(drawn(DRAFT.raw)).toEqual(["idea", "old"])
  // a circle has no entry point: it starts from the first, and stops where it comes round
  expect(drawn({ a: { delegate: ["b"] }, b: { delegate: ["a"] } })).toEqual(["a", "└─ b", "   └─ a ↺"])
  expect(drawn({ a: { delegate: ["a", "b"] }, b: {} })).toEqual(["a", "├─ a ↺", "└─ b"])
  expect(drawn({})).toEqual([])
  expect(delegationTree({ a: { delegate: ["b", "c"] }, b: { delegate: ["c"] }, c: {} }, 3).length).toBe(3)
})

test("a config's side shows its state and its delegation", () => {
  const lines = configLines(TEAM, undefined, 3, [], ["explore"], 40, 20).map(text)
  for (const line of lines.filter(Boolean)) expect(line.length).toBeLessThanOrEqual(40)
  expect(lines.map((line) => line.trimEnd().replace(/\s{2,}/g, " | "))).toEqual([
    "team | ● in use",
    "Loaded along with every other config.",
    "",
    "Delegation",
    "lead | p/m",
    "├─ researcher | session model",
    "└─ writer | session model · high",
    " | ├─ researcher", // described once, where it first appears
    " | ├─ explore", // an agent of opencode's
    " | └─ ghost | not found",
  ])
  expect(configState(TEAM, "team", 3)).toBe("The only config opencode loads.")
  expect(configState(TEAM, "draft", 3)).toBe("Not loaded: opencode uses draft.")
  expect(configState(TEAM, undefined, 1)).toBe("The config opencode loads.")
  expect(text(configLines(TEAM, "draft", 3, [], [], 40, 20)[0]!)).toContain("○ not loaded")

  // what does not fit is counted, and the height is never exceeded
  const short = configLines(TEAM, undefined, 3, [], [], 40, 7).map(text)
  expect(short.length).toBe(7)
  expect(short.at(-1)).toBe("… 4 more")
  expect(configLines(DRAFT, undefined, 3, [], [], 40, 20).map(text).slice(4).map((line) => line.replace(/\s{2,}/g, " | "))).toEqual([
    "idea | needs a definition",
    "old | disabled",
  ])
  expect(configLines({ name: "empty", raw: {} }, undefined, 1, [], [], 40, 20).map(text).at(-1)).toBe("No subagents yet.")
  const broken = configLines(BROKEN, undefined, 3, [], [], 40, 20).map(text)
  expect(broken[0]).toContain("unreadable")
  expect(broken[1]).toBe("Cannot be read: Unexpected token")
})

test("delegates are chips: the config's own subagents, opencode's agents, then unknown names", () => {
  const chips = delegateChips(TEAM.raw, "writer", ["explore", "general", "writer"])
  expect(chips).toEqual([
    { name: "lead", on: false },
    { name: "researcher", on: true },
    { name: "explore", on: true },
    { name: "general", on: false },
    { name: "ghost", on: true, missing: true }, // in the file, but no such agent: kept so it can be taken off
  ])

  const strip = (cursor: number, width: number) => text(chipStrip(chips, cursor, width))
  expect(strip(0, 80)).toBe("· lead  ✓ researcher  ✓ explore  · general  ✓ ghost")
  expect(chipStrip(chips, 1, 80).filter((item) => item.cursor).map((item) => item.text)).toEqual(["✓ researcher"])
  // too narrow for all: the one under the cursor stays in view, with "…" where chips are cut off
  expect(strip(0, 30)).toBe("· lead  ✓ researcher …")
  expect(strip(2, 30)).toBe("… ✓ researcher  ✓ explore …")
  expect(strip(4, 30)).toBe("… · general  ✓ ghost")
  for (let cursor = 0; cursor < chips.length; cursor++) {
    for (const width of [12, 20, 30, 44]) {
      const line = chipStrip(chips, cursor, width)
      expect(lineWidth(line)).toBeLessThanOrEqual(width)
      if (width >= 20) expect(line.some((item) => item.cursor)).toBe(true)
    }
  }
  expect(text(chipStrip([], 0, 30))).toBe("no other agents yet")
})

test("a parameter row is its label and value, and shows how the selected one is changed", () => {
  const agent = { definition: "", model: "p/m", mode: "all", color: "#ff8800", delegate: ["x"] }
  const rows = fieldRows("lead", agent, [])
  const line = (field: string, active = false, chips?: Line) => {
    const row = rows.find((item) => item.field === field)!
    return fieldLine(row, fieldKind(row.field, agent, []), 40, active, chips)
  }
  for (const row of rows) expect(lineWidth(line(row.field))).toBe(40)

  expect(text(line("name")).trimEnd()).toBe("Name          lead")
  expect(tones(line("name"))).toEqual(["Name:muted", "lead:text"])
  expect(tones(line("temperature"))).toEqual(["Temperature:muted", "default:muted"]) // not set: dimmed
  expect(tones(line("definition"))).toEqual(["Definition:muted", "required:warning"])
  expect(text(line("mode")).trimEnd()).toBe("Mode          all · launched or selecte…")
  // selected, a choice shows it can be stepped; the note gives way first
  expect(text(line("mode", true)).trimEnd()).toBe("Mode          ‹ all › · launched or sel…")
  expect(text(line("name", true)).trimEnd()).toBe("Name          lead") // typed, not stepped
  // a colour is shown in itself
  expect(line("color").find((item) => item.color)).toEqual({ text: "■ ", color: "#ff8800" })
  // the delegates are a list until selected, then chips
  expect(text(line("delegate")).trimEnd()).toBe("Delegates to  x")
  expect(text(line("delegate", true, [{ text: "✓ x", cursor: true }])).trimEnd()).toBe("Delegates to  ✓ x")
})

test("groups of parameters are set apart when there is room", () => {
  const rows = fieldRows("lead", { definition: "x" }, [])
  const roomy = fieldSlots(rows, 17)
  expect(roomy.length).toBe(17)
  expect(roomy.map((slot) => ("gap" in slot ? "" : slot.field)).slice(0, 5)).toEqual(["name", "description", "definition", "", "model"])
  const tight = fieldSlots(rows, 16)
  expect(tight.length).toBe(13)
  expect(tight.every((slot) => "field" in slot)).toBe(true)
})

test("key hints drop the ones for moving around when they do not all fit", () => {
  const pairs = [["↑↓", "move"], ["enter", "edit"], ["r", "rename"], ["x", "delete"]] as const
  expect(text(hintLine(pairs, 60))).toBe("↑↓ move · enter edit · r rename · x delete")
  expect(text(hintLine(pairs, 36))).toBe("enter edit · r rename · x delete")
  expect(text(hintLine(pairs, 20))).toBe("r rename · x delete")
  expect(text(hintLine(pairs, 6))).toBe("x del…")
  expect(tones(hintLine(pairs, 60)).slice(0, 3)).toEqual(["↑↓:text", "move:muted", "·:faint"])
})
