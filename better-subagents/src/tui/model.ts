import type { Message, Part, Provider, Session, SessionStatus } from "@opencode-ai/sdk/v2"
import { contextTokens } from "../compaction.ts"

export type MessageWithParts = { info: Message; parts: Part[] }

export type AgentStatus = "running" | "retry" | "done" | "error" | "aborted" | "idle"

export type TimelineItem =
  | { kind: "prompt"; text: string; synthetic: boolean }
  | { kind: "reply"; text: string }
  | { kind: "tool"; tool: string; title: string; status: "pending" | "running" | "completed" | "error"; ms?: number }
  | { kind: "compaction"; auto: boolean }
  | { kind: "error"; text: string }

export type SubagentInfo = {
  sessionID: string
  /** Agent that spawned it (the main agent or another subagent). */
  spawnedBy?: string
  /** 0 for subagents spawned by the main session, 1 for their subagents, ... */
  depth: number
  /** Whether it is the last child of its parent (for drawing the tree). */
  last: boolean
  /** `last` of every ancestor below the root, outermost first. */
  ancestorsLast: boolean[]
  agent: string
  title: string
  status: AgentStatus
  /** Why it is retrying, or how it failed. */
  statusDetail?: string
  /** What it is doing right now, while it is working: "read notes.txt", "thinking", ... */
  activity?: string
  modelName?: string
  providerName?: string
  variant?: string
  context: {
    /** Tokens currently in the context window. */
    used: number
    /** What the meter is measured against: the compaction limit if lower, else the model's window. */
    capacity?: number
    window?: number
    compactAt?: number
    /** used / capacity, clamped to 0..1. Undefined when the capacity is unknown. */
    fraction?: number
  }
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number }
  cost: number
  /** Messages it was sent (by its parent, or by the user stepping in). */
  prompts: number
  /** Model calls it made. */
  steps: number
  toolCalls: number
  tools: [name: string, count: number][]
  compactions: number
  created: number
  updated: number
  /** Time spent working: sum over its finished model calls. */
  activeMs: number
  /** Start of the model call (or prompt) still in flight, if any. */
  runningSince?: number
  timeline: TimelineItem[]
}

const SUBAGENT_TITLE = / \(@([^\s)]+) subagent\)$/

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

/** Prose for a one-line preview: markdown markers only add noise there. */
function plain(text: string): string {
  return oneLine(
    text
      .replace(/```[a-z]*\n?/g, "")
      .replace(/(\*\*|__|`)/g, "")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*[-*]\s+/gm, "• "),
  )
}

function relative(file: string, root: string | undefined): string {
  if (root && file.startsWith(root + "/")) return file.slice(root.length + 1)
  return file
}

/** A short human label for a tool call, from its title or its most telling input. */
export function toolTitle(part: Extract<Part, { type: "tool" }>, root?: string): string {
  const input = (part.state.input ?? {}) as Record<string, unknown>
  const text = (key: string) => (typeof input[key] === "string" ? (input[key] as string) : undefined)
  if (part.tool === "task") {
    const who = text("subagent_type")
    const what = text("description")
    if (who) return what ? `@${who}: ${oneLine(what)}` : `@${who}`
  }
  const file = text("filePath") ?? text("file_path") ?? text("path")
  if (file) return relative(file, root)
  const direct = text("command") ?? text("pattern") ?? text("url") ?? text("query") ?? text("description")
  if (direct) return oneLine(direct)
  if ("title" in part.state && part.state.title) return oneLine(relative(part.state.title, root))
  const first = Object.values(input).find((value) => typeof value === "string") as string | undefined
  return first ? oneLine(first) : ""
}

function modelLimit(providers: ReadonlyArray<Provider>, providerID?: string, modelID?: string) {
  const provider = providers.find((item) => item.id === providerID)
  const model = provider && modelID ? provider.models[modelID] : undefined
  return { provider, model }
}

/** Everything the UI shows about one subagent session, derived from its messages. */
export function buildSubagent(input: {
  session: Session
  messages: ReadonlyArray<MessageWithParts>
  status?: SessionStatus
  providers: ReadonlyArray<Provider>
  /** compact_token_limit per agent name, from the subagent definitions. */
  compactLimit?: (agent: string) => number | undefined
  /** variant configured for an agent, used when no message says which one ran. */
  configuredVariant?: (agent: string) => string | undefined
  root?: string
}): Omit<SubagentInfo, "depth" | "last" | "ancestorsLast" | "spawnedBy"> {
  const { session, messages } = input
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  const tools = new Map<string, number>()
  const timeline: TimelineItem[] = []
  let cost = 0
  let prompts = 0
  let steps = 0
  let toolCalls = 0
  let compactions = 0
  let activeMs = 0
  let agent = session.agent
  let providerID = session.model?.providerID
  let modelID = session.model?.id
  let variant = session.model?.variant
  let used = 0
  let lastError: { name: string; message: string } | undefined
  let hasAssistant = false
  let runningSince: number | undefined
  let activity: string | undefined

  for (const { info, parts } of messages) {
    if (info.role === "user") {
      runningSince = info.time.created
      agent ??= info.agent
      providerID ??= info.model.providerID
      modelID ??= info.model.modelID
      variant ??= info.model.variant
      const compaction = parts.find((part) => part.type === "compaction")
      if (compaction && compaction.type === "compaction") {
        timeline.push({ kind: "compaction", auto: compaction.auto })
        activity = "compacting context"
        continue
      }
      activity = "starting"
      const texts = parts.filter((part) => part.type === "text")
      const text = plain(texts.map((part) => (part.type === "text" ? part.text : "")).join(" "))
      const synthetic = texts.length > 0 && texts.every((part) => part.type === "text" && part.synthetic)
      if (!synthetic) prompts++
      if (text) timeline.push({ kind: "prompt", text, synthetic })
      continue
    }

    hasAssistant = true
    agent = info.agent || info.mode || agent
    providerID = info.providerID
    modelID = info.modelID
    variant = info.variant ?? variant
    cost += info.cost
    tokens.input += info.tokens.input
    tokens.output += info.tokens.output
    tokens.reasoning += info.tokens.reasoning
    tokens.cacheRead += info.tokens.cache.read
    tokens.cacheWrite += info.tokens.cache.write
    if (info.time.completed) activeMs += info.time.completed - info.time.created
    runningSince = info.time.completed ? undefined : info.time.created
    lastError = undefined

    if (info.summary) {
      activity = "compacting context"
      compactions++
      // After a compaction the context holds little more than the summary it produced.
      if (info.tokens.output > 0) used = info.tokens.output
      continue
    }

    steps++
    activity = "thinking"
    if (info.tokens.output > 0 || info.tokens.input > 0) used = contextTokens(info.tokens)
    for (const part of parts) {
      if (part.type === "reasoning") activity = "thinking"
      if (part.type === "tool") {
        const label = toolTitle(part, input.root)
        if (part.state.status === "completed" || part.state.status === "error") activity = "thinking"
        else if (part.tool === "task") activity = `waiting on ${label || "a subagent"}`
        else activity = label ? `${part.tool} ${label}` : part.tool
        toolCalls++
        tools.set(part.tool, (tools.get(part.tool) ?? 0) + 1)
        const time = "time" in part.state ? (part.state.time as { start: number; end?: number }) : undefined
        timeline.push({
          kind: "tool",
          tool: part.tool,
          title: toolTitle(part, input.root),
          status: part.state.status,
          ms: time?.end ? time.end - time.start : undefined,
        })
      } else if (part.type === "text" && !part.synthetic) {
        const text = plain(part.text)
        if (text) {
          timeline.push({ kind: "reply", text })
          activity = "writing"
        }
      }
    }
    if (info.error) {
      const data = info.error.data as { message?: string } | undefined
      lastError = { name: info.error.name, message: oneLine(data?.message ?? info.error.name) }
      if (info.error.name !== "MessageAbortedError") timeline.push({ kind: "error", text: lastError.message })
    }
  }
  tokens.total = tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite

  const titleMatch = session.title.match(SUBAGENT_TITLE)
  agent ??= titleMatch?.[1] ?? "subagent"
  variant ??= input.configuredVariant?.(agent)

  const { provider, model } = modelLimit(input.providers, providerID, modelID)
  const window = model?.limit.context || undefined
  const compactAt = input.compactLimit?.(agent)
  const capacity = compactAt && (!window || compactAt < window) ? compactAt : window

  let status: AgentStatus = hasAssistant ? "done" : "idle"
  let statusDetail: string | undefined
  if (input.status?.type === "busy") status = "running"
  else if (input.status?.type === "retry") {
    status = "retry"
    statusDetail = oneLine(input.status.message)
  } else if (lastError) {
    status = lastError.name === "MessageAbortedError" ? "aborted" : "error"
    statusDetail = status === "error" ? lastError.message : undefined
  }

  return {
    sessionID: session.id,
    agent,
    title: session.title.replace(SUBAGENT_TITLE, "").trim() || session.title,
    status,
    statusDetail,
    activity: status === "running" ? (activity ?? "starting") : undefined,
    modelName: model?.name ?? modelID,
    providerName: provider?.name ?? providerID,
    variant,
    context: {
      used,
      capacity,
      window,
      compactAt,
      fraction: capacity ? Math.max(0, Math.min(1, used / capacity)) : undefined,
    },
    tokens,
    cost,
    prompts,
    steps,
    toolCalls,
    tools: [...tools.entries()].sort((a, b) => b[1] - a[1]),
    compactions,
    created: session.time.created,
    updated: session.time.updated,
    activeMs,
    runningSince,
    timeline,
  }
}

/**
 * All sessions below `rootID` in spawn order: depth-first, siblings by
 * creation time, so a subagent's own subagents follow it directly.
 */
export function orderTree(
  rootID: string,
  sessions: ReadonlyArray<Session>,
): { session: Session; depth: number; last: boolean; ancestorsLast: boolean[] }[] {
  const children = new Map<string, Session[]>()
  for (const session of sessions) {
    if (!session.parentID) continue
    const list = children.get(session.parentID) ?? []
    list.push(session)
    children.set(session.parentID, list)
  }
  const out: { session: Session; depth: number; last: boolean; ancestorsLast: boolean[] }[] = []
  const visit = (parentID: string, depth: number, ancestorsLast: boolean[]) => {
    const list = (children.get(parentID) ?? []).sort((a, b) => a.time.created - b.time.created || a.id.localeCompare(b.id))
    list.forEach((session, index) => {
      const last = index === list.length - 1
      out.push({ session, depth, last, ancestorsLast })
      visit(session.id, depth + 1, [...ancestorsLast, last])
    })
  }
  visit(rootID, 0, [])
  return out
}

// ---------------------------------------------------------------- formatting

export const METER_CELLS = 8

/** How many of the meter's cells are lit. Any usage at all lights the first one. */
export function meterFilled(fraction: number | undefined, cells = METER_CELLS): number {
  if (!fraction || fraction <= 0) return 0
  return Math.max(1, Math.min(cells, Math.round(fraction * cells)))
}

export type MeterLevel = "low" | "medium" | "high" | "critical"

export function meterLevel(fraction: number | undefined): MeterLevel {
  // Judge the whole percent that is displayed, so "90%" is never drawn in the colour of 89%.
  const value = Math.round((fraction ?? 0) * 100) / 100
  if (value >= 0.9) return "critical"
  if (value >= 0.75) return "high"
  if (value >= 0.5) return "medium"
  return "low"
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(Math.round(count))
  if (count < 10_000) return (count / 1000).toFixed(1).replace(/\.0$/, "") + "k"
  if (count < 1_000_000) return Math.round(count / 1000) + "k"
  return (count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0).replace(/\.0$/, "") + "M"
}

export function formatPercent(fraction: number | undefined): string {
  if (fraction === undefined) return "–"
  const percent = fraction * 100
  if (percent > 0 && percent < 1) return "<1%"
  return Math.round(percent) + "%"
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return ms <= 0 ? "0s" : "<1s"
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return seconds + "s"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`
}

export function formatCost(cost: number): string {
  if (cost <= 0) return "$0"
  if (cost < 0.01) return "<$0.01"
  return "$" + cost.toFixed(2)
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

function width(text: string): number {
  return typeof Bun !== "undefined" ? Bun.stringWidth(text) : text.length
}

/** Cut `text` to at most `max` terminal cells, ending in an ellipsis when cut. */
export function truncate(text: string, max: number): string {
  if (max <= 0) return ""
  if (width(text) <= max) return text
  if (max === 1) return "…"
  let out = ""
  let used = 0
  for (const char of text) {
    const next = width(char)
    if (used + next > max - 1) break
    out += char
    used += next
  }
  return out.trimEnd() + "…"
}

/** Word-wrap `text` to `max` cells per line, keeping at most `maxLines` (the last one ellipsised). */
export function wrap(text: string, max: number, maxLines: number): string[] {
  if (max <= 0 || maxLines <= 0) return []
  const lines: string[] = []
  let line = ""
  const words = text.split(" ").filter(Boolean)
  for (let index = 0; index < words.length; index++) {
    let word = words[index]!
    while (width(word) > max) {
      // A single word wider than the line: hard-break it.
      if (line) {
        lines.push(line)
        line = ""
      }
      let head = ""
      for (const char of word) {
        if (width(head + char) > max) break
        head += char
      }
      lines.push(head)
      word = word.slice(head.length)
    }
    if (!line) line = word
    else if (width(line) + 1 + width(word) <= max) line += " " + word
    else {
      lines.push(line)
      line = word
    }
    if (lines.length >= maxLines) {
      const rest = [line, ...words.slice(index + 1)].filter(Boolean).join(" ")
      if (rest) lines[maxLines - 1] = truncate(lines[maxLines - 1]! + " " + rest, max)
      return lines.slice(0, maxLines)
    }
  }
  if (line) lines.push(line)
  return lines
}
