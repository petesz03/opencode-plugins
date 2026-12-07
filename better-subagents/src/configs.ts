import { existsSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

/**
 * A config is one `<name>.json` file of the subagents folder: a named set of
 * subagent definitions. This module is everything that reads or changes those
 * files; it works on the raw JSON so keys it does not know (and `$schema`)
 * survive an edit.
 */
export type RawConfig = Record<string, unknown>
export type RawSubagent = Record<string, unknown>

/** Holds the name of the config in use. Without it every config is loaded. */
export const ACTIVE_FILE = ".active"

export type ConfigInfo = {
  name: string
  /** Names of the subagents it defines, in file order. */
  subagents: string[]
  /** Set when the file cannot be read as a config. */
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const fileOf = (dir: string, name: string) => path.join(dir, `${name}.json`)

// ---------------------------------------------------------------- names

/** Why `name` cannot be a config name (it becomes a file name), or undefined when it can. */
export function configNameProblem(name: string): string | undefined {
  if (!name) return "Enter a name"
  if (name.length > 64) return "Use 64 characters or fewer"
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name)) return "Use letters, digits, spaces, dots, dashes and underscores, starting with a letter or digit"
  if (name.endsWith(".") || name.endsWith(" ")) return "The name cannot end with a dot or a space"
  return undefined
}

/** Why `name` cannot be a subagent name, or undefined when it can. */
export function subagentNameProblem(name: string): string | undefined {
  if (!name) return "Enter a name"
  if (name.length > 64) return "Use 64 characters or fewer"
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) return "Use letters, digits, dashes and underscores, starting with a letter or digit"
  return undefined
}

/** What the user typed, as a config name: trimmed, without a `.json` they may have added. */
export function cleanConfigName(input: string): string {
  return input.trim().replace(/\.json$/i, "").trim()
}

// ---------------------------------------------------------------- files

/** A config file as read: its contents, or why it could not be read. */
export type LoadedConfig = { name: string; raw: RawConfig; error?: string }

/** Every config of the folder (created if missing) with its contents, by name. */
export async function loadConfigs(dir: string): Promise<LoadedConfig[]> {
  await mkdir(dir, { recursive: true })
  // By name rather than by file name, where "team-2.json" would come before "team.json".
  const names = (await readdir(dir))
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort()
  return Promise.all(
    names.map(async (name): Promise<LoadedConfig> => {
      try {
        return { name, raw: await readConfig(dir, name) }
      } catch (error) {
        return { name, raw: {}, error: error instanceof Error ? error.message : String(error) }
      }
    }),
  )
}

export async function listConfigs(dir: string): Promise<ConfigInfo[]> {
  return (await loadConfigs(dir)).map(({ name, raw, error }) => ({ name, subagents: subagentNames(raw), ...(error ? { error } : {}) }))
}

export async function readConfig(dir: string, name: string): Promise<RawConfig> {
  const parsed: unknown = JSON.parse(await readFile(fileOf(dir, name), "utf8"))
  if (!isRecord(parsed)) throw new Error("the top level must be an object of name -> subagent definition")
  return parsed
}

export async function writeConfig(dir: string, name: string, raw: RawConfig): Promise<void> {
  await mkdir(dir, { recursive: true })
  // Written beside the file and moved into place, so a crash cannot leave half a config.
  const temporary = path.join(dir, `.${name}.json.tmp`)
  await writeFile(temporary, formatConfig(raw))
  await rename(temporary, fileOf(dir, name))
}

/** JSON as people write these files by hand: indented, with lists of plain values kept on one line. */
export function formatConfig(value: unknown): string {
  const format = (item: unknown, indent: string): string => {
    if (Array.isArray(item)) {
      if (item.every((entry) => typeof entry !== "object" || entry === null)) return `[${item.map((entry) => JSON.stringify(entry)).join(", ")}]`
      return `[\n${item.map((entry) => `${indent}  ${format(entry, indent + "  ")}`).join(",\n")}\n${indent}]`
    }
    if (isRecord(item)) {
      const entries = Object.entries(item).filter(([, entry]) => entry !== undefined)
      if (entries.length === 0) return "{}"
      return `{\n${entries.map(([key, entry]) => `${indent}  ${JSON.stringify(key)}: ${format(entry, indent + "  ")}`).join(",\n")}\n${indent}}`
    }
    return JSON.stringify(item)
  }
  return format(value, "") + "\n"
}

export function configExists(dir: string, name: string): boolean {
  return existsSync(fileOf(dir, name))
}

/** Create a config, empty or as a copy of `from`. */
export async function createConfig(dir: string, name: string, from?: string): Promise<void> {
  if (configExists(dir, name)) throw new Error(`A config named "${name}" already exists`)
  await writeConfig(dir, name, from ? await readConfig(dir, from) : {})
}

export async function renameConfig(dir: string, name: string, next: string): Promise<void> {
  if (name === next) return
  if (configExists(dir, next)) throw new Error(`A config named "${next}" already exists`)
  await rename(fileOf(dir, name), fileOf(dir, next))
  if ((await readActive(dir)) === name) await writeActive(dir, next)
}

export async function deleteConfig(dir: string, name: string): Promise<void> {
  await rm(fileOf(dir, name), { force: true })
  if ((await readActive(dir)) === name) await writeActive(dir, undefined)
}

/** The config chosen to be used, or undefined when none is (then all of them are). */
export async function readActive(dir: string): Promise<string | undefined> {
  try {
    return cleanConfigName(await readFile(path.join(dir, ACTIVE_FILE), "utf8")) || undefined
  } catch {
    return undefined
  }
}

export async function writeActive(dir: string, name: string | undefined): Promise<void> {
  const file = path.join(dir, ACTIVE_FILE)
  if (name === undefined) return rm(file, { force: true })
  await mkdir(dir, { recursive: true })
  await writeFile(file, name + "\n")
}

// ------------------------------------------------- changes to one config

/** The subagents a config defines (`$schema` and other `$` keys are not subagents). */
export function subagentNames(raw: RawConfig): string[] {
  return Object.keys(raw).filter((key) => !key.startsWith("$"))
}

export function getSubagent(raw: RawConfig, name: string): RawSubagent {
  const value = raw[name]
  return isRecord(value) ? value : {}
}

/** The list a subagent may delegate to, tolerating a malformed file. */
export function delegatesOf(agent: RawSubagent): string[] {
  return Array.isArray(agent.delegate) ? agent.delegate.filter((item): item is string => typeof item === "string") : []
}

/** `variant`, or its alias `thinking`. */
export function variantOf(agent: RawSubagent): string | undefined {
  const value = agent.variant ?? agent.thinking
  return typeof value === "string" && value.trim() ? value : undefined
}

/** Set one key of a subagent; `undefined` removes it. Returns a new config. */
export function setField(raw: RawConfig, name: string, key: string, value: unknown): RawConfig {
  const agent = { ...getSubagent(raw, name) }
  if (value === undefined) delete agent[key]
  else agent[key] = value
  // `thinking` is an alias of `variant`: keep only the one being written.
  if (key === "variant") delete agent.thinking
  return { ...raw, [name]: agent }
}

/** Add a subagent, blank or as a copy of `template`. `after` places it behind that entry. */
export function addSubagent(raw: RawConfig, name: string, template?: RawSubagent, after?: string): RawConfig {
  const agent: RawSubagent = template ? structuredClone(template) : { definition: "", delegate: [] }
  if (after === undefined || !(after in raw)) return { ...raw, [name]: agent }
  const next: RawConfig = {}
  for (const [key, value] of Object.entries(raw)) {
    next[key] = value
    if (key === after) next[name] = agent
  }
  return next
}

/** Rename a subagent in place, and in the delegate lists that name it. */
export function renameSubagent(raw: RawConfig, name: string, next: string): RawConfig {
  if (name === next) return raw
  const out: RawConfig = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("$") || !isRecord(value)) {
      out[key === name ? next : key] = value
      continue
    }
    const agent = Array.isArray(value.delegate)
      ? { ...value, delegate: value.delegate.map((item) => (item === name ? next : item)) }
      : value
    out[key === name ? next : key] = agent
  }
  return out
}

/** Remove a subagent, and its name from the delegate lists of the others. */
export function removeSubagent(raw: RawConfig, name: string): RawConfig {
  const out: RawConfig = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === name) continue
    out[key] =
      !key.startsWith("$") && isRecord(value) && Array.isArray(value.delegate)
        ? { ...value, delegate: value.delegate.filter((item) => item !== name) }
        : value
  }
  return out
}

/** A name not yet taken, built from `base`: "writer-copy", "writer-copy-2", ... */
export function freeName(base: string, taken: Iterable<string>, suffix = "-copy"): string {
  const used = new Set(taken)
  let candidate = base + suffix
  for (let index = 2; used.has(candidate); index++) candidate = `${base}${suffix}-${index}`
  return candidate
}
