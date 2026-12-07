/** @jsxImportSource @opentui/solid */
import type { TuiDialogSelectOption, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { InputRenderable, RGBA, TextareaRenderable, TextRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { batch, createEffect, createMemo, createSignal, Index, onCleanup, onMount, Show } from "solid-js"
import { resolveSubagentsDir } from "../config.ts"
import {
  addSubagent,
  cleanConfigName,
  configExists,
  configNameProblem,
  createConfig,
  delegatesOf,
  deleteConfig,
  freeName,
  getSubagent,
  loadConfigs,
  readActive,
  removeSubagent,
  renameConfig,
  renameSubagent,
  setField,
  subagentNameProblem,
  subagentNames,
  variantOf,
  writeActive,
  writeConfig,
  type LoadedConfig,
  type RawConfig,
} from "../configs.ts"
import { centreDialog, dialogRoom } from "./frame.ts"
import { plural } from "./model.ts"
import { clip, hintLine, lineWidth, spread, windowStart, type Line, type Seg, type Tone } from "./render.ts"
import {
  DEFAULT_CHOICE,
  FIELD_HELP,
  fieldKind,
  fieldRows,
  FIELDS,
  modelOptions,
  modelString,
  parseColor,
  parseModel,
  parseModelState,
  parsePositiveInteger,
  parseTemperature,
  parseTokenCount,
  preview,
  stepChoice,
  variantsFor,
  type Field,
  type ModelRef,
} from "./set-model.ts"
import {
  ADD_CONFIG_KEY,
  agentKey,
  chipStrip,
  configKey,
  configLines,
  configState,
  delegateChips,
  fieldLabel,
  fieldLine,
  fieldSlots,
  helpLines,
  INPUT_KEY,
  inputPrefix,
  LABEL_WIDTH,
  treeLine,
  treeRows,
  type Naming,
  type TreeRow,
} from "./set-view.ts"
import { styledLine } from "./styled.ts"

type Option = TuiDialogSelectOption<unknown>

/** The two views that take the dialog over: opencode's model list, and the editor for a definition. */
type Overlay =
  | { kind: "model"; config: string; agent: string }
  | { kind: "variant"; config: string; agent: string; variants: string[] }
  | { kind: "editor"; config: string; agent: string; text: string }

type Mode = "tree" | "fields" | "naming" | "typing" | "confirm" | Overlay["kind"]
type Hint = readonly [key: string, label: string]

const DIALOG_WIDTH = 88 // dialog size "large"
const PADDING = 2
const MARKER = "┃ "
/** Rows wanted for the lists: every parameter with a blank line between its groups. */
const BODY_ROWS = 17
/** Lines wanted for the definition editor, its heading and key hints included. */
const EDITOR_ROWS = 28
const GROUP = "Subagent configs"

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold })

export function SubagentSetDialog(props: { api: TuiPluginApi }) {
  const api = props.api
  const theme = () => api.theme.current
  const dimensions = useTerminalDimensions()
  const providers = () => api.state.provider

  const dir = resolveSubagentsDir(api.state.path.directory)
  const home = os.homedir()
  const local = dir.startsWith(api.state.path.directory + path.sep)
  const folder = local ? path.relative(api.state.path.directory, dir) : dir.startsWith(home) ? "~" + dir.slice(home.length) : dir
  const scope = local ? "this project" : "global"

  // ----------------------------------------------------------------- layout
  // The dialog sits in the middle of the screen, as tall as what it draws:
  // `lines` of them, out of the `height` the terminal has room for.
  const frame = centreDialog(
    () => dimensions().height,
    () => (overlay()?.kind === "editor" ? editorSize() + 4 : mainLines()),
  )
  const width = () => Math.max(20, Math.min(DIALOG_WIDTH, dimensions().width - 2) - PADDING * 2)
  const height = () => dialogRoom(dimensions().height, frame.centred())
  /** Room for blank lines around the lists and a line of help under them. */
  const roomy = () => height() >= 14
  /** Room for the tree and the parameters side by side; otherwise one at a time. */
  const wide = () => width() >= 62
  const treeWidth = () => (wide() ? Math.max(22, Math.min(30, Math.floor(width() * 0.34))) : width())
  const paneWidth = () => (wide() ? width() - treeWidth() - 3 : width())

  // ------------------------------------------------------------------ state
  const [configs, setConfigs] = createSignal<LoadedConfig[]>([])
  const [loaded, setLoaded] = createSignal(false)
  /** The config chosen to be the only one loaded; undefined when all are. */
  const [active, setActive] = createSignal<string>()
  /** Agents opencode knows that can be delegated to (built-in ones included). */
  const [knownAgents, setKnownAgents] = createSignal<string[]>([])
  const [modelState, setModelState] = createSignal<{ favorites: ModelRef[]; recent: ModelRef[] }>({ favorites: [], recent: [] })

  /** Key of the tree row under the cursor. */
  const [cursor, setCursor] = createSignal(ADD_CONFIG_KEY)
  const [focus, setFocus] = createSignal<"tree" | "fields">("tree")
  const [field, setFieldCursor] = createSignal<Field>("name")
  const [chip, setChip] = createSignal(0)
  const [naming, setNaming] = createSignal<Naming>()
  /** The parameter whose value is being typed in place. */
  const [typing, setTyping] = createSignal<Field>()
  const [confirm, setConfirm] = createSignal<{ question: string; detail?: string; run: () => void }>()
  const [overlay, setOverlay] = createSignal<Overlay>()
  /** What just happened, or why what was typed is refused; shown until the next key. */
  const [note, setNote] = createSignal<{ text: string; tone: Tone }>()
  /** Whether something opencode has loaded was changed, so it must reload to use it. */
  let dirty = false
  /** The input a name or value is being typed into. */
  let input: InputRenderable | undefined

  const mode = createMemo((): Mode => overlay()?.kind ?? (confirm() ? "confirm" : naming() ? "naming" : typing() ? "typing" : focus()))
  const editing = () => mode() === "fields" || mode() === "typing"

  const fail = (error: unknown) =>
    api.ui.toast({ variant: "error", title: GROUP, message: error instanceof Error ? error.message : String(error) })
  const used = (name: string) => active() === undefined || active() === name
  const touched = (name: string) => {
    if (used(name)) dirty = true
  }
  const find = (config: string) => configs().find((item) => item.name === config)
  const rawOf = (config: string): RawConfig => find(config)?.raw ?? {}

  // Changes to the files happen one after another, in the order they were made.
  let pending: Promise<unknown> = Promise.resolve()
  function queue<T>(job: () => Promise<T>): Promise<T> {
    const run = pending.then(job)
    pending = run.catch(() => {})
    return run
  }
  async function refresh() {
    const [list, chosen] = await queue(() => Promise.all([loadConfigs(dir), readActive(dir)]))
    batch(() => {
      setConfigs(list)
      // A chosen config that no longer exists is the same as none being chosen.
      setActive(chosen !== undefined && list.some((item) => item.name === chosen) ? chosen : undefined)
    })
  }
  /** Change a config: at once in what is shown, then in its file. */
  function save(config: string, next: RawConfig) {
    setConfigs((list) => list.map((item) => (item.name === config ? { ...item, raw: next } : item)))
    touched(config)
    queue(() => writeConfig(dir, config, next)).catch(fail)
  }
  function choose(name: string | undefined) {
    dirty = true
    setActive(name)
    queue(() => writeActive(dir, name)).catch(fail)
  }

  refresh()
    .then(() => {
      // Start on the config in use, which is the one most likely to be edited.
      const first = active() ?? configs()[0]?.name
      batch(() => {
        if (first) setCursor(configKey(first))
        setLoaded(true)
      })
    })
    .catch(fail)
  api.client.app
    .agents()
    .then((result) => setKnownAgents((result.data ?? []).filter((agent) => agent.mode !== "primary").map((agent) => agent.name)))
    .catch(() => {})
  readFile(path.join(api.state.path.state, "model.json"), "utf8")
    .then((text) => setModelState(parseModelState(JSON.parse(text))))
    .catch(() => {})

  // Leaving the dialog: make opencode load what was changed. Reloading stops
  // agents that are mid-task, so it waits for a restart when any is working.
  onCleanup(() => {
    if (!dirty) return
    void (async () => {
      await pending
      const statuses = await api.client.session.status().then((result) => Object.values(result.data ?? {}), () => [])
      if (statuses.some((status) => status.type !== "idle")) {
        api.ui.toast({ variant: "info", title: GROUP, message: "Saved. An agent is still working, so the changes apply when opencode restarts." })
        return
      }
      await api.client.instance.dispose()
      api.ui.toast({ variant: "success", title: GROUP, message: "Saved and reloaded." })
    })().catch(fail)
  })

  // ------------------------------------------------------------------- tree
  const rows = createMemo(() => treeRows(configs(), naming()))
  let lastIndex = 0
  /** Where the cursor is. A row that has gone (deleted, renamed) leaves it on the row now in its place. */
  const index = createMemo(() => {
    const list = rows()
    const key = naming() ? INPUT_KEY : cursor()
    const found = list.findIndex((row) => row.key === key)
    lastIndex = found >= 0 ? found : Math.max(0, Math.min(lastIndex, list.length - 1))
    return lastIndex
  })
  const current = createMemo(() => rows()[index()]!)
  /** The subagent whose parameters are shown. */
  const agentRow = createMemo(() => {
    const row = current()
    return row.kind === "agent" ? row : undefined
  })
  const agentOf = (row: { config: string; agent: string }) => getSubagent(rawOf(row.config), row.agent)

  // The lists take what the terminal has, but no more than they can use.
  const bodySize = () => Math.max(3, Math.min(height() - (roomy() ? 5 : 2), Math.max(BODY_ROWS, rows().length)))
  /** Title, lists and key hints, with blank lines around the lists and help under them when there is room. */
  const mainLines = () => bodySize() + (roomy() ? 5 : 2)
  /** The definition editor is given more rows than the lists need, when the terminal has them. */
  const editorSize = () => Math.max(3, Math.min(height(), Math.max(mainLines(), EDITOR_ROWS)) - 4)

  const moveTree = (delta: number) => {
    const list = rows()
    setCursor(list[Math.max(0, Math.min(list.length - 1, index() + delta))]!.key)
  }

  // The parameters are of the subagent under the cursor: without one, back to the tree.
  createEffect(() => {
    if (focus() === "fields" && !agentRow()) setFocus("tree")
  })
  // (a memo, so that an edit, which rebuilds the rows, does not count as another subagent)
  const agentID = createMemo(() => agentRow()?.key)
  createEffect(() => {
    agentID()
    setChip(0)
  })

  /** Enter on a tree row. */
  function activateRow() {
    const row = current()
    switch (row.kind) {
      case "config": {
        if (find(row.config)?.error) return setNote({ text: "This config cannot be read. Press x to delete it.", tone: "warning" })
        const only = active() === row.config
        choose(only ? undefined : row.config)
        return setNote({ text: only ? "Using every config again." : `Using only ${row.config}.`, tone: "success" })
      }
      case "agent":
        return setFocus("fields")
      case "add-agent":
        return setNaming({ what: "new-agent", config: row.config })
      case "add-config":
        return setNaming({ what: "new-config" })
    }
  }
  function startRename() {
    const row = current()
    if (row.kind === "config") setNaming({ what: "rename-config", config: row.config })
    if (row.kind === "agent") setNaming({ what: "rename-agent", config: row.config, agent: row.agent })
  }
  function startCopy() {
    const row = current()
    if (row.kind === "config" && !find(row.config)?.error) setNaming({ what: "copy-config", config: row.config })
    if (row.kind === "agent") setNaming({ what: "copy-agent", config: row.config, agent: row.agent })
  }
  function startDelete() {
    const row = current()
    if (row.kind === "config") {
      const count = subagentNames(rawOf(row.config)).length
      setConfirm({
        question: `Delete ${row.config}?`,
        detail: count ? `Its ${plural(count, "subagent")} go with it.` : undefined,
        run: () => {
          touched(row.config)
          queue(() => deleteConfig(dir, row.config)).then(refresh).catch(fail)
        },
      })
    }
    if (row.kind === "agent") {
      const raw = rawOf(row.config)
      const callers = subagentNames(raw).filter((other) => other !== row.agent && delegatesOf(getSubagent(raw, other)).includes(row.agent))
      setConfirm({
        question: `Delete ${row.agent}?`,
        detail: callers.length ? `${callers.join(", ")} will stop delegating to it.` : undefined,
        run: () => save(row.config, removeSubagent(rawOf(row.config), row.agent)),
      })
    }
  }

  // ----------------------------------------------------------------- naming
  /** What the name being typed is for: a heading, and a sentence about it. */
  const namingHelp = (what: Naming | TreeRow): { title: string; text: string } => {
    const kind = "what" in what ? what.what : what.kind === "add-agent" ? "new-agent" : "new-config"
    const config = "config" in what ? what.config : undefined
    const agent = "agent" in what ? what.agent : undefined
    switch (kind) {
      case "new-agent":
        return { title: "New subagent", text: `Starts blank in ${config}. To start from an existing subagent, press d on it instead.` }
      case "copy-agent":
        return { title: `Copy of ${agent}`, text: `A new subagent with the same parameters as ${agent}.` }
      case "rename-agent":
        return { title: `Rename ${agent}`, text: "The subagents of this config that delegate to it follow the new name." }
      case "copy-config":
        return { title: `Copy of ${config}`, text: `A new config with the same subagents as ${config}.` }
      case "rename-config":
        return { title: `Rename ${config}`, text: "Renames its file. If it is the config in use, it stays so." }
      default:
        return {
          title: "New config",
          text: `A config is a named set of subagents, saved as one file in ${folder} (${scope}). It starts empty. To start from an existing config, press d on it instead.`,
        }
    }
  }
  const namingValue = (what: Naming) => {
    switch (what.what) {
      case "rename-config":
        return what.config
      case "rename-agent":
        return what.agent
      case "copy-config":
        return freeName(what.config, configs().map((item) => item.name))
      case "copy-agent":
        return freeName(what.agent, subagentNames(rawOf(what.config)))
      default:
        return ""
    }
  }
  const refuse = (text: string) => void setNote({ text, tone: "danger" })

  async function commitNaming() {
    const what = naming()
    if (!what || !input) return
    const value = input.value
    if (what.what === "new-config" || what.what === "copy-config" || what.what === "rename-config") {
      const name = cleanConfigName(value)
      if (what.what === "rename-config" && name === what.config) return setNaming(undefined)
      const problem = configNameProblem(name) ?? (configExists(dir, name) ? `A config named "${name}" already exists` : undefined)
      if (problem) return refuse(problem)
      if (what.what === "rename-config") {
        touched(what.config)
        await queue(() => renameConfig(dir, what.config, name))
      } else await queue(() => createConfig(dir, name, what.what === "copy-config" ? what.config : undefined))
      await refresh()
      touched(name)
      batch(() => {
        setNote(undefined)
        setNaming(undefined)
        setCursor(configKey(name))
      })
      return
    }
    const name = value.trim()
    if (what.what === "rename-agent" && name === what.agent) return setNaming(undefined)
    const raw = rawOf(what.config)
    const problem = subagentNameProblem(name) ?? (name in raw ? `"${name}" is already in this config` : undefined)
    if (problem) return refuse(problem)
    batch(() => {
      if (what.what === "new-agent") save(what.config, addSubagent(raw, name))
      if (what.what === "copy-agent") save(what.config, addSubagent(raw, name, getSubagent(raw, what.agent), what.agent))
      if (what.what === "rename-agent") save(what.config, renameSubagent(raw, what.agent, name))
      setNote(undefined)
      setNaming(undefined)
      setCursor(agentKey(what.config, name))
      // A blank subagent needs its definition next.
      if (what.what === "new-agent") {
        setFieldCursor("definition")
        setFocus("fields")
      }
    })
  }

  // ------------------------------------------------------------- parameters
  const chips = createMemo(() => {
    const row = agentRow()
    return row ? delegateChips(rawOf(row.config), row.agent, knownAgents()) : []
  })
  const chipIndex = () => Math.max(0, Math.min(chips().length - 1, chip()))
  const kindOf = (name: Field) => {
    const row = agentRow()
    return row ? fieldKind(name, agentOf(row), providers()) : "text"
  }
  const moveField = (delta: number) => setFieldCursor(FIELDS[Math.max(0, Math.min(FIELDS.length - 1, FIELDS.indexOf(field()) + delta))]!)
  const setOf = (row: { config: string; agent: string }) => (key: string, value: unknown) =>
    save(row.config, setField(rawOf(row.config), row.agent, key, value))

  /** Enter on a parameter. */
  function activateField() {
    const row = agentRow()
    if (!row) return
    const name = field()
    switch (kindOf(name)) {
      case "text":
        return setTyping(name)
      case "toggle":
      case "chips":
        return stepField(1, true)
      case "choice":
        // A colour can also be typed, as a hex code.
        return name === "color" ? setTyping(name) : stepField(1)
      case "model":
        return setOverlay({ kind: "model", config: row.config, agent: row.agent })
      case "editor": {
        const text = agentOf(row).definition
        return setOverlay({ kind: "editor", config: row.config, agent: row.agent, text: typeof text === "string" ? text : "" })
      }
    }
  }

  /** Left and right on a parameter; `enter` is the same key press as enter. */
  function stepField(delta: number, enter = false) {
    const row = agentRow()
    if (!row) return
    const name = field()
    const agent = agentOf(row)
    const set = setOf(row)
    switch (kindOf(name)) {
      case "toggle":
        if (name === "show_in_menu") set("show_in_menu", agent.show_in_menu === false ? undefined : false)
        else set("disabled", agent.disabled === true ? undefined : true)
        return
      case "choice": {
        const next = stepChoice(name, agent, providers(), delta)
        return set(name, next === DEFAULT_CHOICE || (name === "mode" && next === "subagent") ? undefined : next)
      }
      case "chips": {
        if (!enter) return setChip(Math.max(0, Math.min(chips().length - 1, chipIndex() + delta)))
        const target = chips()[chipIndex()]
        if (!target) return
        const allowed = delegatesOf(agent)
        return set("delegate", target.on ? allowed.filter((other) => other !== target.name) : [...allowed, target.name])
      }
    }
  }

  const typingValue = (name: Field) => {
    const row = agentRow()
    if (!row) return ""
    if (name === "name") return row.agent
    const agent = agentOf(row)
    const value = name === "variant" ? variantOf(agent) : agent[name]
    return value === undefined || value === null ? "" : String(value)
  }

  function commitTyping() {
    const name = typing()
    const row = agentRow()
    if (!name || !row || !input) return
    const value = input.value.trim()
    const set = setOf(row)
    const done = () =>
      batch(() => {
        setNote(undefined)
        setTyping(undefined)
      })
    /** A value that is checked; leaving it empty goes back to the default. */
    const parsed = (parse: (text: string) => unknown, invalid: string) => {
      const result = value ? parse(value) : undefined
      if (value && result === undefined) return refuse(invalid)
      set(name, result)
      done()
    }
    switch (name) {
      case "name": {
        if (value === row.agent) return done()
        const raw = rawOf(row.config)
        const problem = subagentNameProblem(value) ?? (value in raw ? `"${value}" is already in this config` : undefined)
        if (problem) return refuse(problem)
        return batch(() => {
          save(row.config, renameSubagent(raw, row.agent, value))
          setCursor(agentKey(row.config, value))
          done()
        })
      }
      case "temperature":
        return parsed(parseTemperature, "Enter a number from 0 to 2")
      case "steps":
        return parsed(parsePositiveInteger, "Enter a whole number above 0")
      case "compact_token_limit":
        return parsed(parseTokenCount, "Enter a number of tokens, such as 50000 or 50k")
      case "color":
        return parsed(parseColor, "Enter a hex code such as #ff8800, or a theme colour such as accent")
      default:
        // description, variant
        set(name, value || undefined)
        return done()
    }
  }

  // ------------------------------------------------------------------- keys
  /** A key that moves or acts: whatever was said about the last one no longer applies. */
  const fresh = (run: () => void) => () => {
    setNote(undefined)
    run()
  }
  const keys = (): Array<[key: string, desc: string, run: () => void]> => {
    switch (mode()) {
      case "tree": {
        const page = () => Math.max(1, bodySize() - 1)
        return [
          ["up", "Previous", fresh(() => moveTree(-1))],
          ["k", "Previous", fresh(() => moveTree(-1))],
          ["down", "Next", fresh(() => moveTree(1))],
          ["j", "Next", fresh(() => moveTree(1))],
          ["pageup", "Page up", fresh(() => moveTree(-page()))],
          ["pagedown", "Page down", fresh(() => moveTree(page()))],
          ["home", "First", fresh(() => moveTree(-rows().length))],
          ["end", "Last", fresh(() => moveTree(rows().length))],
          ["return", "Open", fresh(activateRow)],
          ["tab", "Edit", fresh(() => agentRow() && setFocus("fields"))],
          ["right", "Edit", fresh(() => agentRow() && setFocus("fields"))],
          ["r", "Rename", fresh(startRename)],
          ["d", "Duplicate", fresh(startCopy)],
          ["x", "Delete", fresh(startDelete)],
          ["delete", "Delete", fresh(startDelete)],
        ]
      }
      case "fields":
        return [
          ["up", "Previous", fresh(() => moveField(-1))],
          ["k", "Previous", fresh(() => moveField(-1))],
          ["down", "Next", fresh(() => moveField(1))],
          ["j", "Next", fresh(() => moveField(1))],
          ["home", "First", fresh(() => moveField(-FIELDS.length))],
          ["end", "Last", fresh(() => moveField(FIELDS.length))],
          ["left", "Change", fresh(() => stepField(-1))],
          ["h", "Change", fresh(() => stepField(-1))],
          ["right", "Change", fresh(() => stepField(1))],
          ["l", "Change", fresh(() => stepField(1))],
          ["return", "Edit", fresh(activateField)],
          ["space", "Edit", fresh(activateField)],
          ["escape", "Back", fresh(() => setFocus("tree"))],
          ["tab", "Back", fresh(() => setFocus("tree"))],
        ]
      case "naming":
        return [
          ["return", "Save", () => void commitNaming().catch(fail)],
          ["escape", "Cancel", fresh(() => setNaming(undefined))],
        ]
      case "typing":
        return [
          ["return", "Save", commitTyping],
          ["escape", "Cancel", fresh(() => setTyping(undefined))],
        ]
      case "confirm": {
        const yes = () => {
          const run = confirm()?.run
          setConfirm(undefined)
          run?.()
        }
        return [
          ["return", "Confirm", yes],
          ["y", "Confirm", yes],
          ["escape", "Cancel", () => setConfirm(undefined)],
          ["n", "Cancel", () => setConfirm(undefined)],
        ]
      }
      case "model":
      case "variant":
        return [["escape", "Back", () => setOverlay(undefined)]]
      default:
        return [] // the editor has its own
    }
  }
  // One layer per mode, so keys typed into an input are never taken as commands.
  // The tree leaves escape alone: there it closes the dialog.
  createEffect(() => {
    const bindings = keys().map(([key, desc, cmd]) => ({ key, desc, group: GROUP, cmd }))
    if (bindings.length) onCleanup(api.keymap.registerLayer({ priority: 10, bindings }))
  })
  createEffect(() => api.ui.dialog.setSize(mode() === "model" || mode() === "variant" ? "medium" : "large"))

  // ------------------------------------------------------------------ lines
  let treeStart = 0
  const treeWindow = createMemo(() => {
    treeStart = windowStart(treeStart, index(), bodySize(), rows().length)
    return rows().slice(treeStart, treeStart + bodySize())
  })

  type PaneItem = { line: Line; field?: Field; active?: boolean; typing?: boolean }
  let fieldStart = 0
  /** What the right-hand side shows for the tree row under the cursor. */
  const paneItems = createMemo((): PaneItem[] => {
    const row = current()
    const columns = paneWidth()
    const size = bodySize()
    const plain = (lines: Line[]): PaneItem[] => lines.map((line) => ({ line }))
    if (!loaded()) return plain([[seg("Loading…", "muted")]])
    if (row.kind === "config") {
      const config = find(row.config)
      return config ? plain(configLines(config, active(), configs().length, providers(), knownAgents(), columns, size)) : []
    }
    if (row.kind !== "agent") {
      const help = namingHelp(naming() ?? row)
      return plain(helpLines(help.title, help.text, columns, size))
    }
    const agent = agentOf(row)
    const fields = fieldRows(row.agent, agent, providers())
    const slots = fieldSlots(fields, size)
    fieldStart = editing() ? windowStart(fieldStart, slots.findIndex((slot) => "field" in slot && slot.field === field()), size, slots.length) : 0
    return slots.slice(fieldStart, fieldStart + size).map((slot): PaneItem => {
      if ("gap" in slot) return { line: [] }
      const info = fields.find((item) => item.field === slot.field)!
      const selected = editing() && slot.field === field()
      const marker = seg(selected ? MARKER : "  ", "primary")
      if (selected && typing() === slot.field) return { line: [marker, ...fieldLabel(info)], field: slot.field, active: true, typing: true }
      const kind = fieldKind(slot.field, agent, providers())
      const strip = selected && kind === "chips" ? chipStrip(chips(), chipIndex(), columns - 2 - LABEL_WIDTH) : undefined
      return { line: [marker, ...fieldLine(info, kind, columns - 2, selected, strip)], field: slot.field, active: selected }
    })
  })

  const titleLine = (): Line => {
    const row = agentRow()
    const list = configs()
    const left: Line =
      !wide() && editing() && row
        ? [seg(`${row.config} › ${row.agent}`, "text", true)]
        : [
            seg("Subagent configs", "text", true),
            ...(wide() && loaded()
              ? [seg("  " + (list.length ? `${plural(list.length, "config")} · ${active() ?? (list.length > 1 ? "all" : list[0]!.name)} in use` : "none yet"), "muted")]
              : []),
          ]
    return spread(left, [seg("esc", "muted")], width())
  }

  /** The line under the lists: what happened or is asked, else help for what is selected. */
  const helpLine = (): Line => {
    const said = note()
    if (said) return [seg(said.text, said.tone)]
    const asked = confirm()
    if (asked) return [seg(asked.question, "warning", true), ...(asked.detail ? [seg(" " + asked.detail, "muted")] : [])]
    if (editing()) return [seg(FIELD_HELP[field()], "muted")]
    const row = current()
    const config = "config" in row && row.config ? find(row.config) : undefined
    // Side by side, the right-hand side already explains these.
    if (!wide() && row.kind !== "config" && row.kind !== "agent") return [seg(namingHelp(naming() ?? row).text, "muted")]
    if (!wide() && config?.error) return [seg(configState(config, active(), configs().length), "danger")]
    return [seg(config ? `${folder}/${config.name}.json · ${scope}` : `${folder} · ${scope}`, "muted")]
  }

  const hints = (): Hint[] => {
    const move: Hint = ["↑↓", "move"]
    switch (mode()) {
      case "confirm":
        return [["enter", "delete"], ["esc", "cancel"]]
      case "naming":
      case "typing":
        return [["enter", "save"], ["esc", "cancel"]]
      case "fields": {
        const back: Hint = ["esc", "back"]
        switch (kindOf(field())) {
          case "toggle":
            return [move, ["enter", "switch"], back]
          case "choice":
            return field() === "color" ? [move, ["←→", "change"], ["enter", "type a hex"], back] : [move, ["←→", "change"], back]
          case "chips":
            return chips().length ? [move, ["←→", "pick"], ["enter", chips()[chipIndex()]?.on ? "deny" : "allow"], back] : [move, back]
          case "model":
            return [move, ["enter", "choose"], back]
          default:
            return [move, ["enter", "edit"], back]
        }
      }
      default: {
        const row = current()
        if (row.kind === "config") {
          if (find(row.config)?.error) return [move, ["x", "delete"]]
          return [move, ["enter", active() === row.config ? "use all" : "use"], ["r", "rename"], ["d", "copy"], ["x", "delete"]]
        }
        if (row.kind === "agent") return [move, ["enter", "edit"], ["r", "rename"], ["d", "copy"], ["x", "delete"]]
        return [move, ["enter", "add"]]
      }
    }
  }
  const hintsLine = (): Line => {
    // How far down a list that does not fit the cursor is.
    const total = editing() ? FIELDS.length : rows().length
    const at = editing() ? FIELDS.indexOf(field()) : index()
    // Without room for a help line this one carries it: what was said in place
    // of the keys, what is asked in front of them (and giving way to them).
    if (!roomy() && note()) return clip(helpLine(), width())
    if (!roomy() && confirm()) return spread(helpLine(), hintLine([["enter", "yes"], ["esc", "no"]], width()), width())
    // The position is the first to go: the keys other than those for moving matter more.
    const keys = hints().filter(([key]) => key !== "↑↓")
    const position: Line = total > bodySize() && lineWidth(hintLine(keys, width())) + 7 <= width() ? [seg(`${at + 1}/${total}`, "muted")] : []
    return spread(hintLine(hints(), width() - (position.length ? 7 : 0)), position, width())
  }

  // ------------------------------------------------------------------- view
  // The reconciler stringifies a `content` prop, so styled text is set on the element itself.
  const Row = (row: { line: Line; bg?: RGBA }) => (
    <text wrapMode="none" bg={row.bg} ref={(element: TextRenderable) => createEffect(() => (element.content = styledLine(theme(), row.line)))} />
  )

  /** A one-line input drawn in place of the text it changes. Enter and escape are taken by the mode's keys. */
  function TextInput(text: { value: string; width: number; placeholder?: string }) {
    const initial = text.value
    onCleanup(() => (input = undefined))
    return (
      <input
        ref={(element: InputRenderable) => {
          input = element
          // By default the text scrolls well before the cursor reaches the edge,
          // which in a column this narrow would hide the start of most names.
          element.editorView.setScrollMargin(0)
          setTimeout(() => {
            if (element.isDestroyed) return
            element.focus()
            element.gotoBufferHome()
            element.gotoBufferEnd()
          }, 1)
        }}
        width={Math.max(4, text.width)}
        value={initial}
        placeholder={text.placeholder}
        textColor={theme().text}
        focusedTextColor={theme().text}
        backgroundColor={theme().backgroundElement}
        focusedBackgroundColor={theme().backgroundElement}
        cursorColor={theme().primary}
        placeholderColor={theme().textMuted}
      />
    )
  }

  const selectable = () => mode() === "tree" || mode() === "fields"
  function clickRow(key: string) {
    if (!selectable()) return
    setNote(undefined)
    if (mode() === "tree" && current().key === key) return activateRow()
    batch(() => {
      setFocus("tree")
      setCursor(key)
    })
  }
  function clickField(name: Field) {
    if (!selectable() || !agentRow()) return
    setNote(undefined)
    if (mode() === "fields" && field() === name) return activateField()
    batch(() => {
      setFieldCursor(name)
      setFocus("fields")
    })
  }

  function Tree() {
    return (
      <box
        flexDirection="column"
        width={treeWidth()}
        height={bodySize()}
        onMouseScroll={(event) => mode() === "tree" && moveTree(event.scroll?.direction === "up" ? -1 : 1)}
      >
        <Index each={treeWindow()}>
          {(row) => {
            const selected = () => row().key === current().key
            // The cursor is dimmed while it is the parameters that are being moved through.
            const marker = (): Seg => seg(selected() ? MARKER : "  ", editing() ? "faint" : "primary")
            return (
              <Show
                when={row().kind === "input" && naming()}
                keyed
                fallback={
                  <box onMouseUp={() => clickRow(row().key)}>
                    <Row
                      line={[marker(), ...treeLine(row() as Exclude<TreeRow, { kind: "input" }>, configs(), active(), treeWidth() - 2)]}
                      bg={selected() ? theme().backgroundElement : undefined}
                    />
                  </box>
                }
              >
                {(what) => {
                  const prefix = (): Line => [seg(MARKER, "primary"), ...inputPrefix(row() as Extract<TreeRow, { kind: "input" }>, active())]
                  return (
                    <box flexDirection="row" backgroundColor={theme().backgroundElement}>
                      <Row line={prefix()} />
                      <TextInput value={namingValue(what)} width={treeWidth() - lineWidth(prefix())} placeholder="name" />
                    </box>
                  )
                }}
              </Show>
            )
          }}
        </Index>
      </box>
    )
  }

  function Pane() {
    return (
      <box
        flexDirection="column"
        width={paneWidth()}
        height={bodySize()}
        onMouseScroll={(event) => mode() === "fields" && moveField(event.scroll?.direction === "up" ? -1 : 1)}
      >
        <Index each={paneItems()}>
          {(item) => (
            <Show
              when={item().typing && item().field}
              keyed
              fallback={
                <box onMouseUp={() => item().field && clickField(item().field!)}>
                  <Row line={item().line} bg={item().active ? theme().backgroundElement : undefined} />
                </box>
              }
            >
              {(name) => (
                <box flexDirection="row" backgroundColor={theme().backgroundElement}>
                  <Row line={item().line} />
                  <TextInput value={typingValue(name)} width={paneWidth() - lineWidth(item().line)} />
                </box>
              )}
            </Show>
          )}
        </Index>
      </box>
    )
  }

  function Main() {
    // Side by side when there is room; otherwise the tree, and the parameters in its place while they are edited.
    const showTree = () => wide() || !editing()
    return (
      <box paddingLeft={PADDING} paddingRight={PADDING} paddingBottom={1} flexDirection="column">
        <Row line={titleLine()} />
        <Show when={roomy()}>
          <text> </text>
        </Show>
        <box flexDirection="row" height={bodySize()}>
          <Show when={showTree()}>
            <Tree />
          </Show>
          <Show when={wide()}>
            <text fg={theme().border} wrapMode="none">
              {Array.from({ length: bodySize() }, () => " │ ").join("\n")}
            </text>
          </Show>
          <Show when={wide() || !showTree()}>
            <Pane />
          </Show>
        </box>
        <Show when={roomy()}>
          <text> </text>
          <Row line={clip(helpLine(), width())} />
        </Show>
        <Row line={hintsLine()} />
      </box>
    )
  }

  // --------------------------------------------------------------- overlays
  /** opencode's own select dialog, for its model list. */
  function Select(select: { title: string; options: Option[]; current?: unknown }) {
    // The host's list is about half the screen less six rows. On a short
    // terminal that is a row or two, so section headings are left out to keep
    // those rows for the entries. It also cuts a row that is too long
    // mid-word, so descriptions are shortened here to what is left for them.
    const short = () => dimensions().height < 20
    const room = () => Math.min(60, dimensions().width - 2) - 8
    const options = createMemo(() =>
      select.options.map((option): Option => {
        const footer = typeof option.footer === "string" ? option.footer.length + 2 : 0
        return {
          ...option,
          category: short() ? undefined : option.category,
          description: option.description && preview(option.description, Math.max(6, room() - option.title.length - 1 - footer)),
        }
      }),
    )
    return <api.ui.DialogSelect title={select.title} placeholder="Search" options={options()} current={select.current} flat />
  }

  function ModelPicker(picker: { view: Extract<Overlay, { kind: "model" }> }) {
    const view = picker.view
    const set = setOf(view)
    const done = (ref: ModelRef | undefined) => {
      set("model", ref ? modelString(ref) : undefined)
      const variants = ref ? variantsFor(modelString(ref), providers()) : []
      // Like opencode's picker: a model with variants asks for one next.
      if (variants.length) return setOverlay({ kind: "variant", config: view.config, agent: view.agent, variants })
      if (ref && variantOf(agentOf(view))) set("variant", undefined)
      setOverlay(undefined)
    }
    const options = createMemo((): Option[] => [
      { title: "Same as the calling session", value: "$session", description: "no model of its own", onSelect: () => done(undefined) },
      ...modelOptions(providers(), modelState().favorites, modelState().recent).map((model) => ({
        title: model.title,
        value: { providerID: model.providerID, modelID: model.modelID },
        category: model.category,
        description: model.description,
        footer: model.footer,
        onSelect: () => done({ providerID: model.providerID, modelID: model.modelID }),
      })),
    ])
    return <Select title="Select model" options={options()} current={parseModel(agentOf(view).model) ?? "$session"} />
  }

  function VariantPicker(picker: { view: Extract<Overlay, { kind: "variant" }> }) {
    const view = picker.view
    const current = variantOf(agentOf(view))
    const pick = (variant: string | undefined) => {
      setOf(view)("variant", variant)
      setOverlay(undefined)
    }
    // A variant the model does not list (typed by hand, or left from another model) stays selectable.
    const listed = current && !view.variants.includes(current) ? [...view.variants, current] : view.variants
    const options: Option[] = [
      { title: "Default", value: DEFAULT_CHOICE, onSelect: () => pick(undefined) },
      ...listed.map((variant) => ({ title: variant, value: variant, onSelect: () => pick(variant) })),
    ]
    return <Select title="Select variant" options={options} current={current ?? DEFAULT_CHOICE} />
  }

  /** The multi-line editor for a definition: a system prompt needs more than a one-line input. */
  function Editor(editor: { view: Extract<Overlay, { kind: "editor" }> }) {
    const view = editor.view
    let area: TextareaRenderable | undefined
    /** The text as it was when escape was pressed on unsaved changes; again on the same text discards them. */
    const [warned, setWarned] = createSignal<string>()
    const text = () => area?.plainText.trim() ?? view.text
    const commit = () => {
      if (!area) return
      setOf(view)("definition", text())
      setOverlay(undefined)
    }
    const escape = () => {
      if (text() === view.text.trim() || warned() === text()) return setOverlay(undefined)
      setWarned(text())
    }
    onMount(() => {
      area?.gotoBufferEnd()
      setTimeout(() => area && !area.isDestroyed && area.focus(), 1)
    })
    onCleanup(
      api.keymap.registerLayer({
        priority: 10,
        bindings: [
          { key: "ctrl+s", desc: "Save", group: GROUP, cmd: commit },
          // The host takes enter before the text area sees it, so the new line is added here.
          { key: "return", desc: "New line", group: GROUP, cmd: () => void area?.newLine() },
          { key: "escape", desc: "Back", group: GROUP, cmd: escape },
        ],
      }),
    )
    const hint = (): Line =>
      warned() !== undefined
        ? [seg("Unsaved changes. ", "warning", true), ...hintLine([["esc", "discard them"], ["ctrl+s", "save"]], width() - 17)]
        : hintLine([["enter", "new line"], ["ctrl+s", "save"], ["esc", "cancel"]], width())
    return (
      <box paddingLeft={PADDING} paddingRight={PADDING} paddingBottom={1} flexDirection="column">
        <Row
          line={spread(
            [seg("Definition", "text", true), seg(`  ${view.config} › ${view.agent}`, "muted")],
            [seg("esc", "muted")],
            width(),
          )}
        />
        <text> </text>
        <textarea
          ref={(element: TextareaRenderable) => (area = element)}
          height={editorSize()}
          initialValue={view.text}
          placeholder="The system prompt: who this subagent is and how it should work"
          placeholderColor={theme().textMuted}
          textColor={theme().text}
          focusedTextColor={theme().text}
          backgroundColor={theme().backgroundElement}
          focusedBackgroundColor={theme().backgroundElement}
          cursorColor={theme().primary}
          wrapMode="word"
          onContentChange={() => setWarned(undefined)}
        />
        <text> </text>
        <Row line={hint()} />
      </box>
    )
  }

  // A real element at the top: the host re-creates the whole dialog when what
  // it is given is itself reactive (a bare <Show> is), which would lose all state.
  return (
    <box ref={frame.ref} flexDirection="column">
      <Show when={overlay()} keyed fallback={<Main />}>
        {(view) => (view.kind === "editor" ? <Editor view={view} /> : view.kind === "model" ? <ModelPicker view={view} /> : <VariantPicker view={view} />)}
      </Show>
    </box>
  )
}
