import {
  formatCost,
  formatDuration,
  formatPercent,
  formatTokens,
  meterFilled,
  meterLevel,
  METER_CELLS,
  plural,
  truncate,
  wrap,
  type AgentStatus,
  type SubagentInfo,
  type TimelineItem,
} from "./model.ts"

/** Semantic colours; the view maps them onto the active opencode theme. */
export type Tone = "text" | "muted" | "faint" | "primary" | "accent" | "success" | "warning" | "hot" | "danger"
export type Seg = {
  text: string
  tone?: Tone
  bold?: boolean
  /** A colour of its own instead of a tone: a hex code or the name of a theme colour. */
  color?: string
  /** Drawn as the cursor: on the selection colour. */
  cursor?: boolean
}
export type Line = Seg[]

export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const METER_GLYPH = "▮"
const LABEL_WIDTH = 10

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold })

export function cells(text: string): number {
  return typeof Bun !== "undefined" ? Bun.stringWidth(text) : text.length
}

export function lineWidth(line: Line): number {
  return line.reduce((sum, item) => sum + cells(item.text), 0)
}

/** Cut a line to `max` cells; the segment that crosses the edge gets the ellipsis. */
export function clip(line: Line, max: number): Line {
  const out: Line = []
  let used = 0
  for (const item of line) {
    const size = cells(item.text)
    if (used + size <= max) {
      out.push(item)
      used += size
      continue
    }
    const text = truncate(item.text, max - used)
    if (text) out.push({ ...item, text })
    break
  }
  return out
}

/** `left` and `right` on one line of exactly `width` cells; `left` gives way when they don't fit. */
export function spread(left: Line, right: Line, width: number): Line {
  const rightWidth = lineWidth(right)
  if (rightWidth >= width) return clip(right, width)
  const room = width - rightWidth - (rightWidth ? 1 : 0)
  const fitted = clip(left, room)
  const gap = width - lineWidth(fitted) - rightWidth
  return [...fitted, seg(" ".repeat(Math.max(0, gap))), ...right]
}

const LEVEL_TONE = { low: "success", medium: "warning", high: "hot", critical: "danger" } as const

/** The context meter: lit cells take the colour of the fill level, the rest stay faint. */
export function meter(fraction: number | undefined): Line {
  const filled = meterFilled(fraction)
  const line: Line = []
  if (filled) line.push(seg(METER_GLYPH.repeat(filled), LEVEL_TONE[meterLevel(fraction)]))
  if (filled < METER_CELLS) line.push(seg(METER_GLYPH.repeat(METER_CELLS - filled), "faint"))
  return line
}

const STATUS: Record<AgentStatus, { icon: string; label: string; tone: Tone }> = {
  running: { icon: "", label: "working", tone: "primary" },
  retry: { icon: "↻", label: "retrying", tone: "warning" },
  done: { icon: "✓", label: "done", tone: "success" },
  error: { icon: "✗", label: "failed", tone: "danger" },
  aborted: { icon: "■", label: "stopped", tone: "muted" },
  idle: { icon: "○", label: "waiting", tone: "muted" },
}

export function statusBadge(status: AgentStatus, frame: number) {
  const badge = STATUS[status]
  return { ...badge, icon: status === "running" ? SPINNER[frame % SPINNER.length]! : badge.icon }
}

/** Time spent working, counting the turn in progress. */
export function workedMs(info: SubagentInfo, now: number): number {
  return info.activeMs + (info.runningSince && info.status === "running" ? Math.max(0, now - info.runningSince) : 0)
}

/** opencode reports "default" when no variant was picked; only a chosen one is worth highlighting. */
function explicitVariant(info: SubagentInfo): boolean {
  return Boolean(info.variant) && info.variant !== "default"
}

function treePrefix(info: SubagentInfo): string {
  if (info.depth === 0) return ""
  // Top-level subagents are drawn flush left, so only deeper ancestors get a rail.
  const rails = info.ancestorsLast
    .slice(1)
    .map((last) => (last ? "   " : "│  "))
    .join("")
  return rails + (info.last ? "└─ " : "├─ ")
}

export function summary(subagents: ReadonlyArray<SubagentInfo>): string {
  if (subagents.length === 0) return ""
  const running = subagents.filter((item) => item.status === "running" || item.status === "retry").length
  const failed = subagents.filter((item) => item.status === "error").length
  const tokens = subagents.reduce((sum, item) => sum + item.tokens.total, 0)
  return [
    `${subagents.length} spawned`,
    running ? `${running} working` : undefined,
    failed ? `${failed} failed` : undefined,
    tokens ? `${formatTokens(tokens)} tokens` : undefined,
  ]
    .filter(Boolean)
    .join(" · ")
}

/** Below this many cells the row drops the context size and keeps only the meter and percentage. */
const ROOMY_ROW = 48

/**
 * One subagent in the list: a single line of exactly `width` cells, with the
 * context meter, how full it is and the size it is measured against on the
 * right. The task and the tokens in use are in the detail view.
 */
export function listRow(info: SubagentInfo, width: number, now: number, frame: number): Line {
  const badge = statusBadge(info.status, frame)
  const { fraction, capacity } = info.context

  const gauge: Line = [...meter(fraction), seg(formatPercent(fraction).padStart(5), fraction === undefined ? "muted" : "text")]
  // Padded so the meters of agents with different context sizes line up.
  if (width >= ROOMY_ROW) gauge.push(seg(` of ${(capacity ? formatTokens(capacity) : "?").padStart(4)}`, "muted"))
  const head: Line = [seg(treePrefix(info), "faint"), seg(badge.icon + " ", badge.tone), seg(info.agent, "text", true), seg("  ")]
  const tail: Line = [seg(info.modelName ?? "unknown model", "text")]
  if (explicitVariant(info)) tail.push(seg(" · ", "muted"), seg(info.variant!, "accent"))
  tail.push(seg(` · ${plural(info.steps, "step")} · ${formatDuration(workedMs(info, now))}`, "muted"))

  // Agents that are busy say so, and what with, before anything else. What
  // they are doing (or why they are being retried) is free text, so it gets
  // whatever the rest of the line leaves over; the detail view has it in full.
  const busy: Line = []
  if (info.status === "running" || info.status === "retry") {
    const working = info.status === "running"
    const tone: Tone = working ? "primary" : "warning"
    const label = working ? "working" : "retrying"
    const note = working ? (info.activity ?? "thinking") : info.statusDetail
    const room = width - lineWidth(gauge) - 1 - lineWidth(head) - lineWidth(tail) - cells(label) - 6
    busy.push(seg(label, tone, true))
    if (note) busy.push(seg(` · ${truncate(note, Math.max(8, room))}`, tone))
    busy.push(seg(" · ", "muted"))
  }
  return spread([...head, ...busy, ...tail], gauge, width)
}

/**
 * One subagent in the tree drawn beside its details: its place in the tree,
 * status and name, with how full its context is on the right, in the colour of
 * the meter. Everything else about it is in the details next to it.
 */
export function treeRow(info: SubagentInfo, width: number, now: number, frame: number): Line {
  const badge = statusBadge(info.status, frame)
  const { fraction } = info.context
  const left: Line = [seg(treePrefix(info), "faint"), seg(badge.icon + " ", badge.tone), seg(info.agent, "text")]
  const right: Line = [seg(formatPercent(fraction).padStart(4), fraction === undefined ? "faint" : LEVEL_TONE[meterLevel(fraction)])]
  // An agent that is working shows for how long, which is what changes while
  // watching it; its name matters more, so only where that leaves room.
  const worked = formatDuration(workedMs(info, now)) + "  "
  if (info.status === "running" && lineWidth(left) + 2 + cells(worked) + lineWidth(right) <= width) right.unshift(seg(worked, "muted"))
  return spread(left, right, width)
}

function field(label: string, value: Line, width: number): Line {
  return clip([seg(label.padEnd(LABEL_WIDTH), "muted"), ...value], width)
}

/** A piece of a value that is kept on one line, and what separates it from the piece before. */
type Part = { line: Line; join: string }
const part = (line: Line, join = " · "): Part => ({ line, join })

/**
 * A labelled value made of parts, on at most `maxLines` lines of `width` cells.
 * A part that does not fit after the others starts the next line, under the
 * value; what the last line cannot hold is cut.
 */
function fieldLines(label: string, parts: Part[], width: number, maxLines: number): Line[] {
  const room = width - LABEL_WIDTH
  const lines: Line[] = [[]]
  for (const item of parts) {
    const line = lines.at(-1)!
    const joined: Line = line.length ? [seg(item.join, "muted"), ...item.line] : item.line
    if (!line.length || lineWidth(line) + lineWidth(joined) <= room || lines.length >= maxLines) line.push(...joined)
    else lines.push([...item.line])
  }
  return lines.map((line, index) => field(index ? "" : label, line, width))
}

/**
 * A subagent's details above its conversation, in at most `maxLines` lines:
 * what it is doing and was asked to do, its model and context, what it has
 * spent, and when. With room to spare (`spacious`) the groups are set apart
 * and a value too long for its line continues on a second one. When rows are
 * scarce the least important lines go first: spacing and second lines, then
 * when it was spawned, activity, the token breakdown and the model. Its status, its task
 * and its context meter always stay.
 */
export function detailHeader(
  info: SubagentInfo,
  width: number,
  now: number,
  frame: number,
  maxLines: number,
  spacious: boolean,
): Line[] {
  const badge = statusBadge(info.status, frame)
  // [line, importance]: lower goes first when there is not enough room.
  const rows: [Line, number][] = []
  const gap = () => spacious && rows.push([[], 0])
  const add = (label: string, parts: Part[], importance: number) =>
    fieldLines(label, parts, width, spacious ? 2 : 1).forEach((line, index) => rows.push([line, index ? 1 : importance]))

  rows.push([
    field("Status", [seg(`${badge.icon} ${badge.label}`, badge.tone, true), seg(info.activity ? ` · ${info.activity}` : "", badge.tone)], width),
    9,
  ])
  if (info.statusDetail) {
    wrap(info.statusDetail, width - LABEL_WIDTH, 2).forEach((text, index) =>
      rows.push([field("", [seg(text, badge.tone)], width), index ? 1 : 5]),
    )
  }
  // What the agent was asked to do: the tree has no room for it, so this is where it lives.
  wrap(info.title, width - LABEL_WIDTH, spacious ? 3 : 1).forEach((text, index) =>
    rows.push([field(index ? "" : "Task", [seg(text, "text")], width), index ? 1 : 7]),
  )

  gap()
  const model: Part[] = [part([seg(info.modelName ?? "unknown", "text")])]
  if (info.providerName) model.push(part([seg(info.providerName, "muted")]))
  model.push(part([seg("variant ", "muted"), seg(info.variant ?? "default", explicitVariant(info) ? "accent" : "muted")]))
  add("Model", model, 6)

  const { context } = info
  const usage: Line = [...meter(context.fraction), seg(formatPercent(context.fraction).padStart(5), "text"), seg("  ")]
  const limited = Boolean(context.compactAt && context.capacity === context.compactAt)
  if (!context.capacity) usage.push(seg(`${formatTokens(context.used)} tokens`, "muted"))
  else usage.push(seg(`${formatTokens(context.used)} of ${formatTokens(context.capacity)}`, "text"))
  const used: Part[] = [part(usage)]
  if (!context.capacity) used.push(part([seg("window unknown", "muted")]))
  else used.push(part([seg(limited ? "compaction limit" : "window", "muted")], " "))
  if (limited && context.window) used.push(part([seg(`${formatTokens(context.window)} window`, "muted")]))
  if (info.compactions) used.push(part([seg(`compacted ${info.compactions}×`, "warning")]))
  add("Context", used, 8)

  const { tokens } = info
  // The headline numbers first, so that they are what a narrow line keeps: all tokens and what they cost.
  const spent: Part[] = [part([seg(formatTokens(tokens.total), "text"), seg(" total", "muted")])]
  if (info.cost > 0) spent.push(part([seg(formatCost(info.cost), "text")]))
  spent.push(part([seg(`in ${formatTokens(tokens.input)}`, "muted")]), part([seg(`out ${formatTokens(tokens.output)}`, "muted")]))
  if (tokens.reasoning) spent.push(part([seg(`reasoning ${formatTokens(tokens.reasoning)}`, "muted")]))
  spent.push(
    part([seg(`cache ${formatTokens(tokens.cacheRead)} read` + (tokens.cacheWrite ? ` / ${formatTokens(tokens.cacheWrite)} write` : ""), "muted")]),
  )
  add("Tokens", spent, 4)

  gap()
  const done: Part[] = [
    part([seg(plural(info.prompts, "prompt"), "text")]),
    part([seg(plural(info.steps, "step"), "text")]),
    part([seg(plural(info.toolCalls, "tool call"), "text")]),
  ]
  const tools = info.tools.map(([name, count]) => `${name} ×${count}`).join(", ")
  if (tools) done.push(part([seg(`(${tools})`, "muted")], " "))
  add("Activity", done, 3)

  const spawned: Line = [seg(`${formatDuration(Math.max(0, now - info.created))} ago`, "muted")]
  if (info.spawnedBy) spawned.push(seg(" by ", "muted"), seg(info.spawnedBy, "text"))
  add("Spawned", [part(spawned), part([seg(`worked ${formatDuration(workedMs(info, now))}`, "muted")])], 2)
  gap()

  while (rows.length > Math.max(3, maxLines)) {
    const lowest = Math.min(...rows.map(([, importance]) => importance))
    rows.splice(rows.findLastIndex(([, importance]) => importance === lowest), 1)
  }
  return rows.map(([line]) => line)
}

const TOOL_MARK = { pending: "…", running: "…", completed: "", error: "✗" } as const

function timelineItem(item: TimelineItem, width: number): Line[] {
  switch (item.kind) {
    case "prompt": {
      const tone: Tone = item.synthetic ? "muted" : "text"
      return wrap(item.text, width - 2, 3).map((text, index) => [seg(index ? "  " : "› ", "primary", true), seg(text, tone)])
    }
    case "reply":
      return wrap(item.text, width - 2, 3).map((text, index) => [seg(index ? "  " : "‹ ", "success", true), seg(text, "text")])
    case "tool": {
      const mark = TOOL_MARK[item.status]
      const right: Line = mark
        ? [seg(mark, item.status === "error" ? "danger" : "primary")]
        : item.ms !== undefined
          ? [seg(formatDuration(item.ms), "faint")]
          : []
      return [spread([seg("  " + item.tool, "accent"), seg(item.title ? "  " + item.title : "", "muted")], right, width)]
    }
    case "compaction":
      return [[seg("◇ ", "warning", true), seg(`context compacted${item.auto ? " automatically" : ""}`, "warning")]]
    case "error":
      return wrap(item.text, width - 2, 2).map((text, index) => [seg(index ? "  " : "✗ ", "danger", true), seg(text, "danger")])
  }
}

/** The conversation as display lines, oldest first. */
export function timelineLines(info: SubagentInfo, width: number): Line[] {
  return info.timeline.flatMap((item) => timelineItem(item, width))
}

/**
 * First visible index of a scrolling window of `size` over `total` items that
 * keeps `selected` in view, moving the previous window as little as possible.
 */
export function windowStart(previous: number, selected: number, size: number, total: number): number {
  let start = Math.min(previous, Math.max(0, total - size))
  if (selected < start) start = selected
  if (selected >= start + size) start = selected - size + 1
  return Math.max(0, start)
}

/**
 * Key hints: `[key, what it does]` pairs on one line. The first ones (moving
 * around) are dropped when the line is too narrow for all of them.
 */
export function hintLine(pairs: ReadonlyArray<readonly [string, string]>, width: number): Line {
  const build = (list: ReadonlyArray<readonly [string, string]>) =>
    list.flatMap(([key, label], index): Line => [...(index ? [seg(" · ", "faint")] : []), seg(key, "text"), seg(" " + label, "muted")])
  let list = [...pairs]
  while (list.length > 1 && lineWidth(build(list)) > width) list = list.slice(1)
  return clip(build(list), width)
}
