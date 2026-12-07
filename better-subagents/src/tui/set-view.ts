import { delegatesOf, getSubagent, subagentNames, type LoadedConfig, type RawConfig } from "../configs.ts"
import { truncate, wrap } from "./model.ts"
import { cells, clip, lineWidth, spread, type Line, type Seg, type Tone } from "./render.ts"
import { subagentSummary, type Field, type FieldKind, type FieldRow, type Providers } from "./set-model.ts"

/**
 * The lines `/subagent-set` draws: the tree of configs and their subagents on
 * the left, and what is selected in it on the right. Pure, so the layout can
 * be unit-tested without a terminal.
 */

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold })

/** Whether a config is loaded: the chosen one is, and all of them are when none is chosen. */
export const inUse = (name: string, active: string | undefined) => active === undefined || active === name

// ------------------------------------------------------------------ tree

/** A name being typed in the tree: for a new entry, a copy, or a rename. */
export type Naming =
  | { what: "new-config" }
  | { what: "copy-config"; config: string }
  | { what: "rename-config"; config: string }
  | { what: "new-agent"; config: string }
  | { what: "copy-agent"; config: string; agent: string }
  | { what: "rename-agent"; config: string; agent: string }

export type TreeRow =
  | { key: string; kind: "config"; config: string }
  | { key: string; kind: "agent"; config: string; agent: string }
  | { key: string; kind: "add-agent"; config: string }
  | { key: string; kind: "add-config" }
  /** Where the name is typed. `config` is set when it stands in for that config's own row. */
  | { key: string; kind: "input"; depth: 0 | 1; last: boolean; config?: string }

export const configKey = (config: string) => `c:${config}`
export const agentKey = (config: string, agent: string) => `a:${config}/${agent}`
export const addAgentKey = (config: string) => `+a:${config}`
export const ADD_CONFIG_KEY = "+c"
export const INPUT_KEY = "input"

/**
 * The rows of the tree: every config with its subagents under it, a row to
 * add a subagent to each, and one to add a config. While a name is being
 * typed, the input takes the place of the row it names (a rename, or the
 * "new" row) or follows the entry being copied.
 */
export function treeRows(configs: ReadonlyArray<LoadedConfig>, naming?: Naming): TreeRow[] {
  const rows: TreeRow[] = []
  const input = (depth: 0 | 1, last: boolean, config?: string): TreeRow => ({ key: INPUT_KEY, kind: "input", depth, last, config })
  for (const config of configs) {
    const name = config.name
    if (naming?.what === "rename-config" && naming.config === name) rows.push(input(0, false, name))
    else rows.push({ key: configKey(name), kind: "config", config: name })
    if (!config.error) {
      for (const agent of subagentNames(config.raw)) {
        const mine = naming && "agent" in naming && naming.config === name && naming.agent === agent
        if (mine && naming.what === "rename-agent") rows.push(input(1, false))
        else rows.push({ key: agentKey(name, agent), kind: "agent", config: name, agent })
        if (mine && naming.what === "copy-agent") rows.push(input(1, false))
      }
      if (naming?.what === "new-agent" && naming.config === name) rows.push(input(1, true))
      else rows.push({ key: addAgentKey(name), kind: "add-agent", config: name })
    }
    if (naming?.what === "copy-config" && naming.config === name) rows.push(input(0, false))
  }
  if (naming?.what === "new-config") rows.push(input(0, true))
  else rows.push({ key: ADD_CONFIG_KEY, kind: "add-config" })
  return rows
}

const RAIL = "├─ "
const RAIL_LAST = "└─ "

const configMarker = (name: string, active: string | undefined): Seg => (inUse(name, active) ? seg("● ", "success") : seg("○ ", "muted"))

/** What comes before the name being typed, so the input sits where the name will. */
export function inputPrefix(row: Extract<TreeRow, { kind: "input" }>, active: string | undefined): Line {
  if (row.depth === 1) return [seg(row.last ? RAIL_LAST : RAIL, "faint")]
  return [row.config ? configMarker(row.config, active) : seg("+ ", "muted")]
}

/** One row of the tree, `width` cells wide. */
export function treeLine(
  row: Exclude<TreeRow, { kind: "input" }>,
  configs: ReadonlyArray<LoadedConfig>,
  active: string | undefined,
  width: number,
): Line {
  switch (row.kind) {
    case "config": {
      const config = configs.find((item) => item.name === row.config)
      const used = inUse(row.config, active)
      const tag: Line = config?.error ? [seg("unreadable", "danger")] : used ? [seg("in use", "success")] : []
      return spread([configMarker(row.config, active), seg(row.config, used ? "text" : "muted", true)], tag, width)
    }
    case "agent": {
      const agent = getSubagent(configs.find((item) => item.name === row.config)?.raw ?? {}, row.agent)
      const off = agent.disabled === true
      const empty = typeof agent.definition !== "string" || !agent.definition.trim()
      const tag: Line = off ? [seg("off", "muted")] : empty ? [seg("empty", "warning")] : []
      return spread([seg(RAIL, "faint"), seg(row.agent, off || !inUse(row.config, active) ? "muted" : "text")], tag, width)
    }
    case "add-agent":
      return spread([seg(RAIL_LAST, "faint"), seg("+ new subagent", "muted")], [], width)
    case "add-config":
      return spread([seg("+ new config", "muted")], [], width)
  }
}

// ------------------------------------------------- what a tree row shows

/** How a config stands with opencode, in a sentence. */
export function configState(config: LoadedConfig, active: string | undefined, total: number): string {
  if (config.error) return `Cannot be read: ${config.error}`
  if (active === config.name) return total > 1 ? "The only config opencode loads." : "The config opencode loads."
  if (active === undefined) return total > 1 ? "Loaded along with every other config." : "The config opencode loads."
  return `Not loaded: opencode uses ${active}.`
}

export type DelegationNode = {
  name: string
  /** Rails drawn before the name. */
  rails: string
  /** Whether the config defines it. Others are opencode's own agents, or missing. */
  local: boolean
  /** It is already shown higher up the same branch: delegation goes round in a circle. */
  loop: boolean
}

/**
 * Who delegates to whom, as a tree. It starts from the subagents nobody
 * delegates to (the entry points); a subagent appears under each one that can
 * call it.
 */
export function delegationTree(raw: RawConfig, limit = 200): DelegationNode[] {
  const names = subagentNames(raw)
  const called = new Set(names.flatMap((name) => delegatesOf(getSubagent(raw, name))))
  const out: DelegationNode[] = []
  const seen = new Set<string>()
  const visit = (name: string, prefix: string, rail: string, path: string[]) => {
    if (out.length >= limit) return
    const local = names.includes(name)
    const loop = path.includes(name)
    out.push({ name, rails: prefix + rail, local, loop })
    seen.add(name)
    if (!local || loop) return
    const children = delegatesOf(getSubagent(raw, name))
    const next = prefix + (rail === RAIL ? "│  " : rail === RAIL_LAST ? "   " : "")
    children.forEach((child, index) => visit(child, next, index === children.length - 1 ? RAIL_LAST : RAIL, [...path, name]))
  }
  for (const name of names) if (!called.has(name)) visit(name, "", "", [])
  // What is left only delegates in circles: start from each one not reached yet.
  for (const name of names) if (!seen.has(name)) visit(name, "", "", [])
  return out
}

/** The right-hand side for a config: its state, and who delegates to whom. */
export function configLines(
  config: LoadedConfig,
  active: string | undefined,
  total: number,
  providers: Providers,
  known: ReadonlyArray<string>,
  width: number,
  height: number,
): Line[] {
  const used = inUse(config.name, active)
  const lines: Line[] = [
    spread(
      [seg(config.name, "text", true)],
      config.error ? [seg("unreadable", "danger")] : used ? [seg("● in use", "success")] : [seg("○ not loaded", "muted")],
      width,
    ),
    ...wrap(configState(config, active, total), width, 4).map((text): Line => [seg(text, config.error ? "danger" : "muted")]),
  ]
  if (config.error) return lines.slice(0, height)

  lines.push([])
  const tree = delegationTree(config.raw)
  if (tree.length === 0) {
    lines.push([seg("No subagents yet.", "muted")])
    return lines.slice(0, height)
  }
  lines.push([seg("Delegation", "accent", true)])
  const summarised = new Set<string>()
  const room = Math.max(0, height - lines.length)
  const shown = tree.length > room ? tree.slice(0, Math.max(0, room - 1)) : tree
  for (const node of shown) {
    const left: Line = [seg(node.rails, "faint"), seg(node.name, node.local && !node.loop ? "text" : "muted")]
    if (node.loop) left.push(seg(" ↺", "warning"))
    let right: Line = []
    if (!node.local) right = known.includes(node.name) ? [] : [seg("not found", "warning")]
    else if (!summarised.has(node.name)) {
      // Each subagent is described once, where it first appears.
      summarised.add(node.name)
      const agent = getSubagent(config.raw, node.name)
      const flagged = agent.disabled === true || typeof agent.definition !== "string" || !agent.definition.trim()
      right = [seg(subagentSummary(agent, providers), flagged ? "warning" : "muted")]
    }
    lines.push(spread(left, right, width))
  }
  if (shown.length < tree.length) lines.push([seg(`… ${tree.length - shown.length} more`, "muted")])
  return lines.slice(0, height)
}

/** The right-hand side for the rows that add something, and while a name is typed. */
export function helpLines(title: string, text: string, width: number, height: number): Line[] {
  return [[seg(title, "text", true)], ...wrap(text, width, Math.max(0, height - 1)).map((line): Line => [seg(line, "muted")])].slice(0, height)
}

// ---------------------------------------------------------- parameters

export const LABEL_WIDTH = 14

/** The agents a subagent can be allowed to delegate to, and whether each is. */
export type Chip = { name: string; on: boolean; missing?: boolean }

/**
 * The config's other subagents first, then the other agents opencode knows,
 * then any name the file lists that is neither (so it can be taken off).
 */
export function delegateChips(raw: RawConfig, name: string, known: ReadonlyArray<string>): Chip[] {
  const allowed = delegatesOf(getSubagent(raw, name))
  const here = subagentNames(raw).filter((other) => other !== name)
  const others = known.filter((other) => other !== name && !here.includes(other))
  const missing = allowed.filter((other) => !here.includes(other) && !others.includes(other))
  return [
    ...[...here, ...others].map((other) => ({ name: other, on: allowed.includes(other) })),
    ...missing.map((other) => ({ name: other, on: true, missing: true })),
  ]
}

const chipText = (chip: Chip) => `${chip.on ? "✓" : "·"} ${chip.name}`
const CHIP_GAP = 2
const MORE = "…"

/**
 * The chips on one line of at most `width` cells, with the one under the
 * cursor always in view; "…" marks chips that are off either edge.
 */
export function chipStrip(chips: ReadonlyArray<Chip>, cursor: number, width: number): Line {
  if (chips.length === 0) return [seg("no other agents yet", "muted")]
  const size = (index: number) => cells(chipText(chips[index]!))
  // Cells used by chips `from`..`to` and the "…" markers they need around them.
  const span = (from: number, to: number) => {
    let used = (from > 0 ? 2 : 0) + (to < chips.length - 1 ? 2 : 0)
    for (let index = from; index <= to; index++) used += size(index) + (index > from ? CHIP_GAP : 0)
    return used
  }
  const at = Math.max(0, Math.min(chips.length - 1, cursor))
  let from = 0
  while (from < at && span(from, at) > width) from++
  let to = at
  while (to < chips.length - 1 && span(from, to + 1) <= width) to++

  const line: Line = []
  if (from > 0) line.push(seg(MORE + " ", "muted"))
  for (let index = from; index <= to; index++) {
    const chip = chips[index]!
    if (index > from) line.push(seg(" ".repeat(CHIP_GAP)))
    line.push({ text: chipText(chip), tone: chip.missing ? "warning" : chip.on ? "success" : "muted", cursor: index === at })
  }
  if (to < chips.length - 1) line.push(seg(" " + MORE, "muted"))
  return clip(line, width)
}

/**
 * A parameter's row: its label, then its value. `active` is the row under the
 * cursor while the parameters are being edited; a choice then shows that it
 * can be stepped, and the delegates turn into chips.
 */
export function fieldLine(row: FieldRow, kind: FieldKind, width: number, active = false, chips?: Line): Line {
  const label = seg(row.title.padEnd(LABEL_WIDTH), active ? "text" : "muted")
  const room = Math.max(0, width - LABEL_WIDTH)
  if (active && chips) return spread([label, ...chips], [], width)

  const tone: Tone = row.problem ? "warning" : row.set ? "text" : "muted"
  const value: Line = []
  if (row.field === "color" && row.set) value.push({ text: "■ ", color: row.value })
  const stepped = active && kind === "choice"
  if (stepped) value.push(seg("‹ ", "primary"))
  // The value gives way to the arrows around it, and the note to the value.
  const fixed = lineWidth(value) + (stepped ? 2 : 0)
  value.push(seg(truncate(row.value, Math.max(1, room - fixed)), tone))
  if (stepped) value.push(seg(" ›", "primary"))
  if (row.note) value.push(seg(" · " + row.note, "muted"))
  return spread([label, ...value], [], width)
}

/** The label alone, for the row whose value is being typed. */
export function fieldLabel(row: FieldRow): Line {
  return [seg(row.title.padEnd(LABEL_WIDTH), "text")]
}

export type FieldSlot = { field: Field } | { gap: true }

/** The parameters in order, with a blank line between groups when there is room for them. */
export function fieldSlots(rows: ReadonlyArray<FieldRow>, height: number): FieldSlot[] {
  const groups = new Set(rows.map((row) => row.category)).size
  const gaps = rows.length + groups - 1 <= height
  const slots: FieldSlot[] = []
  rows.forEach((row, index) => {
    if (gaps && index > 0 && rows[index - 1]!.category !== row.category) slots.push({ gap: true })
    slots.push({ field: row.field })
  })
  return slots
}
