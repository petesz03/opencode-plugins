import { existsSync } from "node:fs"
import { mkdir, readdir, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readActive } from "./configs.ts"

export const MODES = ["subagent", "primary", "all"] as const
export type Mode = (typeof MODES)[number]

/** One entry of a `.opencode/subagents/*.json` file, after validation. */
export type SubagentDefinition = {
  /** System prompt of the subagent. */
  definition: string
  /** Names of the subagents this one may delegate to through the task tool. */
  delegate: string[]
  /** `provider/model`. Unset: inherit the model of the calling session. */
  model?: string
  /** Model variant / thinking level, e.g. "high". (`thinking` is accepted as an alias.) */
  variant?: string
  /** When to use this subagent; shown to the agents that can delegate to it. */
  description: string
  mode: Mode
  temperature?: number
  /** Maximum number of agentic steps. */
  steps?: number
  /** Hex code or theme color name. */
  color?: string
  /**
   * Whether the agent appears in the TUI menus (Tab agent picker for
   * primary/all, @ mention list for subagent/all). When false it can still be
   * delegated to.
   */
  show_in_menu?: boolean
  /**
   * Compact the agent's session once a step's context reaches this many
   * tokens, instead of waiting for the model's context window to fill up.
   */
  compact_token_limit?: number
  /** Keep the entry in the file but do not register it. */
  disabled?: boolean
  /** File the definition was read from. */
  source: string
}

export type LoadResult = {
  dir: string
  /** The config chosen with `/subagent-set`, when one is; otherwise every config was loaded. */
  active?: string
  subagents: Record<string, SubagentDefinition>
  warnings: string[]
}

/**
 * The folder subagent files are read from: `<directory>/.opencode/subagents`
 * when the project opencode was launched in has a `.opencode` folder,
 * otherwise `subagents/` in the global opencode config folder.
 */
export function resolveSubagentsDir(directory: string, env: NodeJS.ProcessEnv = process.env): string {
  const local = path.join(directory, ".opencode")
  if (existsSync(local)) return path.join(local, "subagents")
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config")
  return path.join(configHome, "opencode", "subagents")
}

const KNOWN_KEYS = new Set([
  "definition",
  "delegate",
  "model",
  "variant",
  "thinking",
  "description",
  "mode",
  "temperature",
  "steps",
  "color",
  "show_in_menu",
  "compact_token_limit",
  "disabled",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function firstLine(text: string): string {
  const line = text.trim().split("\n")[0]!.trim()
  return line.length > 200 ? line.slice(0, 197) + "..." : line
}

/** Validate one subagent entry. Returns the definition, or undefined (with warnings) if unusable. */
export function parseDefinition(
  name: string,
  raw: unknown,
  source: string,
  warnings: string[],
): SubagentDefinition | undefined {
  const where = `${source}: "${name}"`
  if (!isRecord(raw)) {
    warnings.push(`${where} must be an object, skipped`)
    return
  }
  if (typeof raw.definition !== "string" || !raw.definition.trim()) {
    warnings.push(`${where} needs a non-empty "definition" string, skipped`)
    return
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) warnings.push(`${where} has unknown key "${key}", ignored`)
  }

  const optional = <T>(key: string, ok: (v: unknown) => v is T, expected: string): T | undefined => {
    const value = raw[key]
    if (value === undefined) return undefined
    if (ok(value)) return value
    warnings.push(`${where}: "${key}" must be ${expected}, ignored`)
    return undefined
  }
  const isString = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
  const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
  const isBoolean = (v: unknown): v is boolean => typeof v === "boolean"

  let delegate: string[] = []
  if (raw.delegate !== undefined) {
    if (Array.isArray(raw.delegate) && raw.delegate.every(isString)) delegate = [...new Set(raw.delegate)]
    else warnings.push(`${where}: "delegate" must be a list of subagent names, ignored`)
  }

  const model = optional("model", isString, "a string")
  if (model && !model.includes("/")) warnings.push(`${where}: "model" should look like "provider/model"`)

  if (raw.variant !== undefined && raw.thinking !== undefined) {
    warnings.push(`${where}: both "variant" and "thinking" are set, using "variant"`)
  }

  return {
    definition: raw.definition,
    delegate,
    model,
    variant: optional("variant", isString, "a string") ?? optional("thinking", isString, "a string"),
    description: optional("description", isString, "a string") ?? firstLine(raw.definition),
    mode: optional("mode", (v): v is Mode => MODES.includes(v as Mode), `one of ${MODES.join(", ")}`) ?? "subagent",
    temperature: optional("temperature", isNumber, "a number"),
    steps: optional("steps", (v): v is number => Number.isInteger(v) && (v as number) > 0, "a positive integer"),
    color: optional("color", isString, "a string"),
    show_in_menu: optional("show_in_menu", isBoolean, "a boolean"),
    compact_token_limit: optional(
      "compact_token_limit",
      (v): v is number => Number.isInteger(v) && (v as number) > 0,
      "a positive integer",
    ),
    disabled: optional("disabled", isBoolean, "a boolean"),
    source,
  }
}

/**
 * Create the subagents folder if needed and read the configs in it: the one
 * named in `.active` when a config has been chosen, otherwise every `*.json`.
 */
export async function loadSubagents(dir: string): Promise<LoadResult> {
  const warnings: string[] = []
  const subagents: Record<string, SubagentDefinition> = {}
  await mkdir(dir, { recursive: true })

  let files = (await readdir(dir)).filter((file) => file.endsWith(".json")).sort()
  let active = await readActive(dir)
  if (active !== undefined) {
    if (files.includes(`${active}.json`)) files = [`${active}.json`]
    else {
      warnings.push(`the config in use, "${active}", does not exist in ${dir}; loading every config instead`)
      active = undefined
    }
  }
  for (const file of files) {
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(path.join(dir, file), "utf8"))
    } catch (error) {
      warnings.push(`${file}: ${error instanceof Error ? error.message : String(error)}, file skipped`)
      continue
    }
    if (!isRecord(parsed)) {
      warnings.push(`${file}: top level must be an object of name -> subagent definition, file skipped`)
      continue
    }
    for (const [name, raw] of Object.entries(parsed)) {
      if (name.startsWith("$")) continue // "$schema" and friends
      const definition = parseDefinition(name, raw, file, warnings)
      if (!definition) continue
      const previous = subagents[name]
      if (previous) warnings.push(`${file}: "${name}" is already defined in ${previous.source}, overriding it`)
      subagents[name] = definition
    }
  }
  return { dir, active, subagents, warnings }
}
