import type { Provider } from "@opencode-ai/sdk/v2"
import { MODES, type Mode } from "../config.ts"
import { delegatesOf, variantOf, type RawSubagent } from "../configs.ts"
import { formatTokens } from "./model.ts"

/** Everything `/subagent-set` shows that does not need the TUI: pure, so it can be unit-tested. */

export type ModelRef = { providerID: string; modelID: string }
export type Providers = ReadonlyArray<Provider>

export function parseModel(model: unknown): ModelRef | undefined {
  if (typeof model !== "string") return undefined
  const slash = model.indexOf("/")
  if (slash <= 0 || slash === model.length - 1) return undefined
  return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) }
}

export const modelString = (ref: ModelRef) => `${ref.providerID}/${ref.modelID}`

function findModel(model: unknown, providers: Providers) {
  const ref = parseModel(model)
  const provider = ref && providers.find((item) => item.id === ref.providerID)
  const info = provider?.models[ref!.modelID]
  return provider && info ? { provider, info } : undefined
}

/** The model's display name, falling back to the id when opencode does not know it. */
export function modelLabel(model: unknown, providers: Providers): string | undefined {
  if (typeof model !== "string" || !model.trim()) return undefined
  return findModel(model, providers)?.info.name ?? model
}

/** The variants (effort levels) a model offers; empty when it has none or is unknown. */
export function variantsFor(model: unknown, providers: Providers): string[] {
  return Object.keys(findModel(model, providers)?.info.variants ?? {})
}

export type ModelOption = ModelRef & {
  title: string
  /** Section heading: "Favorites", "Recent" or the provider's name. */
  category: string
  /** Provider name, for the sections that mix providers. */
  description?: string
  footer?: string
}

const sameModel = (a: ModelRef, b: ModelRef) => a.providerID === b.providerID && a.modelID === b.modelID

/**
 * The models to choose from, laid out like opencode's own picker: favourites
 * and recently used first, then every provider (opencode's first, the others
 * by name) with its models newest first, free ones ahead and deprecated ones
 * left out.
 */
export function modelOptions(
  providers: Providers,
  favorites: ReadonlyArray<ModelRef> = [],
  recent: ReadonlyArray<ModelRef> = [],
): ModelOption[] {
  const option = (provider: Provider, modelID: string, category: string, description?: string): ModelOption[] => {
    const info = provider.models[modelID]
    if (!info) return []
    // opencode does not offer these either
    if (provider.id === "opencode" && modelID.includes("-nano")) return []
    return [
      {
        providerID: provider.id,
        modelID,
        title: info.name ?? modelID,
        category,
        description,
        footer: info.cost?.input === 0 && provider.id === "opencode" ? "Free" : undefined,
      },
    ]
  }
  const pinned = (refs: ReadonlyArray<ModelRef>, category: string) =>
    refs.flatMap((ref) => {
      const provider = providers.find((item) => item.id === ref.providerID)
      return provider ? option(provider, ref.modelID, category, provider.name) : []
    })
  const top = [
    ...pinned(favorites, "Favorites"),
    ...pinned(
      recent.filter((ref) => !favorites.some((favorite) => sameModel(favorite, ref))),
      "Recent",
    ),
  ]

  const rest = [...providers]
    .sort((a, b) => Number(a.id !== "opencode") - Number(b.id !== "opencode") || a.name.localeCompare(b.name))
    .flatMap((provider) =>
      Object.entries(provider.models)
        .filter(([, info]) => info.status !== "deprecated")
        .filter(([modelID]) => !top.some((item) => item.providerID === provider.id && item.modelID === modelID))
        .flatMap(([modelID, info]) => option(provider, modelID, provider.name).map((item) => ({ item, date: info.release_date ?? "" })))
        .sort(
          (a, b) =>
            Number(a.item.footer !== "Free") - Number(b.item.footer !== "Free") ||
            b.date.localeCompare(a.date) ||
            a.item.title.localeCompare(b.item.title),
        )
        .map(({ item }) => item),
    )
  return [...top, ...rest]
}

/** opencode's own list of favourite and recently used models (`model.json` of its state folder). */
export function parseModelState(raw: unknown): { favorites: ModelRef[]; recent: ModelRef[] } {
  const refs = (value: unknown): ModelRef[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is ModelRef =>
            typeof item === "object" && item !== null && typeof item.providerID === "string" && typeof item.modelID === "string",
        )
      : []
  const state = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
  return { favorites: refs(state.favorite), recent: refs(state.recent) }
}

// ---------------------------------------------------------------- inputs

/** "50000", "50k", "1.5m" or "50,000" as a positive whole number of tokens. */
export function parseTokenCount(input: string): number | undefined {
  const match = input.trim().toLowerCase().replaceAll(",", "").replaceAll("_", "").match(/^(\d+(?:\.\d+)?)\s*([km]?)$/)
  if (!match) return undefined
  const value = Math.round(Number(match[1]) * (match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1000 : 1))
  return value > 0 ? value : undefined
}

export function parsePositiveInteger(input: string): number | undefined {
  return /^\d+$/.test(input.trim()) && Number(input) > 0 ? Number(input) : undefined
}

export function parseTemperature(input: string): number | undefined {
  const value = Number(input.trim())
  return input.trim() !== "" && Number.isFinite(value) && value >= 0 && value <= 2 ? value : undefined
}

/** A hex colour ("#ff8800", "#f80") or one of opencode's theme colour names. */
export const THEME_COLORS = ["primary", "secondary", "accent", "success", "warning", "error", "info"] as const
export function parseColor(input: string): string | undefined {
  const value = input.trim()
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value.toLowerCase()
  return THEME_COLORS.includes(value as (typeof THEME_COLORS)[number]) ? value : undefined
}

export const MODE_HELP: Record<Mode, string> = {
  subagent: "launched by other agents",
  primary: "selected as the main agent",
  all: "launched or selected as main",
}

export function modeOf(agent: RawSubagent): Mode {
  return MODES.includes(agent.mode as Mode) ? (agent.mode as Mode) : "subagent"
}

/** Text on one line, cut to `max` characters. */
export function preview(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? line.slice(0, Math.max(0, max - 1)).trimEnd() + "…" : line
}

// ----------------------------------------------------------------- rows

export const FIELDS = [
  "name",
  "description",
  "definition",
  "model",
  "variant",
  "temperature",
  "delegate",
  "mode",
  "show_in_menu",
  "steps",
  "compact_token_limit",
  "color",
  "disabled",
] as const
export type Field = (typeof FIELDS)[number]

export type FieldRow = {
  field: Field
  title: string
  /** Rows of one group are kept together. */
  category: string
  /** The current value, or what applies when it is not set. */
  value: string
  /** What the value means, where that is not obvious. */
  note?: string
  /** Whether the file says so, rather than this being the default. */
  set: boolean
  /** The value is missing and the subagent cannot be loaded without it. */
  problem?: boolean
}

/** Values are shown on one line; the dialog cuts them to the width it has. */
const VALUE_WIDTH = 120

/** One row per parameter of a subagent, with its current value. */
export function fieldRows(name: string, agent: RawSubagent, providers: Providers): FieldRow[] {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "")
  const delegates = delegatesOf(agent)
  const row = (field: Field, title: string, category: string, value: string | undefined, fallback: string, extra: Partial<FieldRow> = {}): FieldRow => ({
    field,
    title,
    category,
    value: preview(value || fallback, VALUE_WIDTH),
    set: Boolean(value),
    ...extra,
  })
  const number = (value: unknown) => (typeof value === "number" ? String(value) : undefined)
  const mode = modeOf(agent)
  return [
    row("name", "Name", "Subagent", name, ""),
    row("description", "Description", "Subagent", text(agent.description), "first line of the definition"),
    row("definition", "Definition", "Subagent", text(agent.definition), "required", { problem: !text(agent.definition) }),
    row("model", "Model", "Model", modelLabel(agent.model, providers), "same as the calling session"),
    row("variant", "Variant", "Model", variantOf(agent), "default"),
    row("temperature", "Temperature", "Model", number(agent.temperature), "default"),
    row("delegate", "Delegates to", "Delegation", delegates.join(", "), "nobody"),
    row("mode", "Mode", "Delegation", mode, "", { note: MODE_HELP[mode], set: mode !== "subagent" }),
    agent.show_in_menu === false
      ? row("show_in_menu", "In menus", "Delegation", "no", "", { note: "can still be delegated to" })
      : row("show_in_menu", "In menus", "Delegation", undefined, "yes"),
    row("steps", "Max steps", "Limits", number(agent.steps), "no limit"),
    row(
      "compact_token_limit",
      "Compact at",
      "Limits",
      typeof agent.compact_token_limit === "number" ? `${formatTokens(agent.compact_token_limit)} tokens` : undefined,
      "the model's context window",
    ),
    row("color", "Color", "Appearance", text(agent.color), "default"),
    agent.disabled === true
      ? row("disabled", "Enabled", "Appearance", "no", "", { note: "kept in the file, not loaded" })
      : row("disabled", "Enabled", "Appearance", undefined, "yes"),
  ]
}

/** What each parameter is for; shown under the list while it is selected. */
export const FIELD_HELP: Record<Field, string> = {
  name: "The name other agents use to delegate to it.",
  description: "When to use it; the agents that can delegate to it see this.",
  definition: "The system prompt: who this subagent is and how it should work.",
  model: "The model it runs on. Unset, it uses the model of the session that calls it.",
  variant: "The model's effort level.",
  temperature: "From 0 to 2. Empty for the model's default.",
  delegate: "The agents it may call with the task tool. Any other is denied.",
  mode: "Whether other agents launch it, you select it as the main agent, or both.",
  show_in_menu: "Whether it is listed in the agent picker and the @ menu.",
  steps: "The most steps it may take on one task. Empty for no limit.",
  compact_token_limit: "Compact its context once a step reaches this many tokens, e.g. 50k.",
  color: "Its colour in opencode: a theme colour, or a hex code such as #ff8800.",
  disabled: "Off keeps it in the file without loading it.",
}

/** How a parameter is changed. */
export type FieldKind =
  /** typed in place */
  | "text"
  /** yes or no */
  | "toggle"
  /** one of a few values, stepped through */
  | "choice"
  /** several of a list, each switched on or off */
  | "chips"
  /** picked from opencode's model list */
  | "model"
  /** written in the multi-line editor */
  | "editor"

export function fieldKind(field: Field, agent: RawSubagent, providers: Providers): FieldKind {
  switch (field) {
    case "definition":
      return "editor"
    case "model":
      return "model"
    case "delegate":
      return "chips"
    case "show_in_menu":
    case "disabled":
      return "toggle"
    case "mode":
    case "color":
      return "choice"
    case "variant":
      // Which variants exist is only known for a model opencode knows; otherwise it is typed.
      return findModel(agent.model, providers) ? "choice" : "text"
    default:
      return "text"
  }
}

export const DEFAULT_CHOICE = "default"

/** The values a "choice" parameter steps through, the current one included even when unusual. */
export function choicesFor(field: Field, agent: RawSubagent, providers: Providers): string[] {
  const withCurrent = (list: string[], current: string | undefined) => (current && !list.includes(current) ? [...list, current] : list)
  switch (field) {
    case "mode":
      return [...MODES]
    case "variant":
      return withCurrent([DEFAULT_CHOICE, ...variantsFor(agent.model, providers)], variantOf(agent))
    case "color":
      return withCurrent([DEFAULT_CHOICE, ...THEME_COLORS], typeof agent.color === "string" && agent.color ? agent.color : undefined)
    default:
      return []
  }
}

export function currentChoice(field: Field, agent: RawSubagent): string {
  if (field === "mode") return modeOf(agent)
  if (field === "variant") return variantOf(agent) ?? DEFAULT_CHOICE
  return typeof agent.color === "string" && agent.color ? agent.color : DEFAULT_CHOICE
}

/** The choice `delta` steps on from the current one, wrapping around. */
export function stepChoice(field: Field, agent: RawSubagent, providers: Providers, delta: number): string {
  const choices = choicesFor(field, agent, providers)
  const index = Math.max(0, choices.indexOf(currentChoice(field, agent)))
  return choices[(index + delta + choices.length) % choices.length] ?? currentChoice(field, agent)
}

/** What a subagent row of a config shows on the right: its model and variant, or that it is off. */
export function subagentSummary(agent: RawSubagent, providers: Providers): string {
  if (agent.disabled === true) return "disabled"
  if (typeof agent.definition !== "string" || !agent.definition.trim()) return "needs a definition"
  const variant = variantOf(agent)
  return preview([modelLabel(agent.model, providers) ?? "session model", variant].filter(Boolean).join(" · "), 28)
}
