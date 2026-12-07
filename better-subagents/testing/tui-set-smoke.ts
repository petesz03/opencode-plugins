/**
 * End-to-end smoke test of the /subagent-set dialog in the real TUI.
 *
 *   bun testing/tui-set-smoke.ts [cols] [rows] [screenshot-dir]
 *
 * It replaces the configs of the sandbox workspace
 * (testing/workspace/.opencode/subagents) with one known `team` config, then
 * creates, edits, chooses, renames and deletes configs and subagents through
 * the dialog, checking both what is drawn and what ends up on disk. The
 * folder is put back as it was at the end.
 */
import { cp, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { writeConfig } from "../src/configs.ts"
import { launch, type Tui } from "./tui-harness.ts"

const cols = Number(process.argv[2] ?? 110)
const rows = Number(process.argv[3] ?? 36)
const shots = process.argv[4]
const dir = path.join(import.meta.dir, "workspace/.opencode/subagents")

let failures = 0
function check(ok: unknown, what: string) {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}`)
  if (!ok) failures++
}
function expect(actual: unknown, wanted: unknown, what: string) {
  check(JSON.stringify(actual) === JSON.stringify(wanted), `${what}${JSON.stringify(actual) === JSON.stringify(wanted) ? "" : `: ${JSON.stringify(actual)}`}`)
}

const config = async (name: string) => JSON.parse(await readFile(path.join(dir, `${name}.json`), "utf8")) as Record<string, any>
const exists = (file: string) => existsSync(path.join(dir, file))
const active = async () => (exists(".active") ? (await readFile(path.join(dir, ".active"), "utf8")).trim() : undefined)

// ------------------------------------------------- reading the dialog
// The dialog is 88 columns wide (less on a narrower terminal) and centred,
// with two columns of padding. Everything is read from inside it, so that
// the session showing through around it is never mistaken for it.
let tui: Tui
const dialogWidth = () => Math.min(88, tui.cols - 2)
const left = () => Math.floor((tui.cols - dialogWidth()) / 2) + 2
const inner = () => dialogWidth() - 4
/** Whether the tree and the parameters are side by side (otherwise one at a time). */
const wide = () => inner() >= 62
const treeWidth = () => (wide() ? Math.max(22, Math.min(30, Math.floor(inner() * 0.34))) : inner())
const content = () =>
  tui
    .text()
    .split("\n")
    .map((line) => line.padEnd(tui.cols).slice(left(), left() + inner()))
const treeLines = () => content().map((line) => line.slice(0, treeWidth()).trimEnd())
const paneLines = () => (wide() ? content().map((line) => line.slice(treeWidth() + 3).trimEnd()) : treeLines())
const cursorOf = (lines: string[]) => lines.find((line) => line.startsWith("┃ "))?.slice(2).trim()
/** The tree row under the cursor. */
const treeCursor = () => cursorOf(treeLines())
/** The parameter under the cursor. */
const fieldCursor = () => cursorOf(paneLines())
const shown = (pattern: RegExp) => content().some((line) => pattern.test(line))
/** The terminal is tall enough for the help line under the lists, and for the lists not to scroll much. */
const tall = rows >= 24

/** Wait for something to be true of the screen, and report whether it came to be. */
async function until(test: () => unknown, what: string, timeout = 8000) {
  await tui.sleep(120)
  const start = Date.now()
  let ok = false
  while (!(ok = Boolean(await test())) && Date.now() - start < timeout) await tui.sleep(100)
  check(ok, what)
  if (!ok) console.log(tui.screen())
}
const cursorIs = (pattern: RegExp, what: string) => until(() => pattern.test(treeCursor() ?? ""), `${what}: ${treeCursor()}`)
const fieldIs = (pattern: RegExp, what: string) => until(() => pattern.test(fieldCursor() ?? ""), `${what}: ${fieldCursor()}`)
const says = (pattern: RegExp, what: string) => until(() => shown(pattern), what)

/** Move the tree's cursor to the row matching `pattern`. */
async function goTo(pattern: RegExp) {
  await tui.key("home", 1, 150)
  for (let step = 0; step < 40 && !pattern.test(treeCursor() ?? ""); step++) await tui.key("down", 1, 120)
  check(pattern.test(treeCursor() ?? ""), `moved to ${pattern}: ${treeCursor()}`)
}
/** Move the parameters' cursor to the one labelled `label`. */
async function goToField(label: string) {
  await tui.key("home", 1, 150)
  for (let step = 0; step < 14 && !(fieldCursor() ?? "").startsWith(label); step++) await tui.key("down", 1, 120)
  check((fieldCursor() ?? "").startsWith(label), `moved to ${label}: ${fieldCursor()}`)
}

async function shot(name: string) {
  console.log(tui.screen())
  if (shots) await tui.dump(`${shots}/set-${cols}x${rows}-${name}.json`)
}

/** The dialog is wholly on screen and in the middle of it both ways: found by its panel colour. */
function fits(what: string) {
  const title = tui.text().split("\n").findIndex((line) => line.slice(left()).startsWith("Subagent configs") || / › /.test(line.slice(left(), left() + inner())))
  const panel = tui.background(left() - 1, title)
  let top = title
  while (top > 0 && tui.background(left() - 1, top - 1) === panel) top--
  let bottom = title
  while (bottom < tui.rows - 1 && tui.background(left() - 1, bottom + 1) === panel) bottom++
  let from = left() - 1
  while (from > 0 && tui.background(from - 1, title) === panel) from--
  let to = left()
  while (to < tui.cols - 1 && tui.background(to + 1, title) === panel) to++
  const margins = [from, tui.cols - 1 - to]
  check(
    title > 0 &&
      top > 0 &&
      bottom < tui.rows - 1 &&
      bottom - top >= 7 &&
      Math.abs(top - (tui.rows - 1 - bottom)) <= 1 &&
      Math.abs(margins[0]! - margins[1]!) <= 1 &&
      to - from + 1 === dialogWidth(),
    `${what} fits on screen and is centred (rows ${top + 1}–${bottom + 1} of ${tui.rows}, columns ${from + 1}–${to + 1} of ${tui.cols})`,
  )
}

/** One of opencode's own lists: wait for it by its title line (title on the left, "esc" on the right). */
async function hostList(title: string) {
  // (the session may show through beside it on the same row)
  await tui.waitFor(new RegExp(`${title}\\s+esc(\\s|$)`, "m"), 10_000)
  await tui.sleep(300)
}
/** Type into such a list's search, check which row that selects, and press enter on it. */
async function pick(query: string, expected: RegExp) {
  await tui.type(query)
  await tui.sleep(450)
  const row = tui.highlighted()
  check(row !== undefined && expected.test(row), `searching "${query}" selects ${expected}: ${JSON.stringify(row)}`)
  await tui.key("enter")
  await tui.sleep(450)
}

async function open() {
  await tui.type("/subagent-set")
  await tui.key("enter")
  await until(() => shown(/^Subagent configs/) && treeCursor(), "the dialog opens")
  await tui.sleep(300)
}

/** The config the test starts from. The models are free ones of the sandbox's default provider. */
const team: Record<string, any> = {
  lead: {
    definition: "You are a tech lead. You never do work yourself: break the request down and delegate each piece with the task tool, then summarise the results.",
    description: "Coordinates a task by delegating to specialists",
    delegate: ["researcher", "writer"],
    model: "opencode/big-pickle",
    mode: "all",
  },
  researcher: {
    definition: "You research questions about the codebase and report facts concisely.",
    delegate: [],
    compact_token_limit: 50000,
    model: "opencode/big-pickle",
  },
  writer: {
    definition: "You write short, clear prose from the facts you are given.",
    delegate: ["researcher"],
    model: "opencode/big-pickle",
    thinking: "high",
    show_in_menu: false,
  },
}
await mkdir(dir, { recursive: true })
const backup = await mkdtemp(path.join(os.tmpdir(), "better-subagents-smoke-"))
await cp(dir, backup, { recursive: true })
await rm(dir, { recursive: true, force: true })
await writeConfig(dir, "team", team)

// `-c` reopens the sandbox's last session, as the other smoke test does: the home screen needs a taller terminal.
tui = await launch({ cols, rows, args: ["-c"] })
try {
  await tui.waitFor("ctrl+p", 60_000)
  await tui.sleep(1500)

  console.log(`\n== configs (${cols}x${rows})`)
  await open()
  await shot("config")
  await cursorIs(/^● team\s+in use$/, "the cursor starts on the config, which is in use")
  check(treeLines().some((line) => /^\s+├─ researcher$/.test(line)), "its subagents are listed under it")
  if (wide()) {
    check(shown(/Subagent configs\s+1 config · team in use/), "the title sums up what is in use")
    check(paneLines().some((line) => /^Delegation$/.test(line)) && paneLines().some((line) => /^└─ writer\s+Big Pickle · high$/.test(line)), "beside it: who delegates to whom, with each one's model")
  }
  if (tall) check(shown(/^\.opencode\/subagents\/team\.json · this project/), "says where the config is saved")
  check(shown(/enter use · r rename · d copy · x delete/), "the keys for a config are listed")
  fits("the dialog")

  console.log("\n== new config, empty or as a copy")
  await tui.key("end")
  await cursorIs(/^\+ new config$/, "the last row adds a config")
  await tui.key("enter")
  await says(/enter save · esc cancel/, "enter on it asks for a name in place")
  await shot("naming")
  await tui.key("enter")
  await says(/Enter a name/, "an empty name is refused, with the reason shown")
  await tui.key("esc")
  await cursorIs(/^\+ new config$/, "escape cancels it")
  expect(await configFiles(), ["team.json"], "and nothing was created")

  await goTo(/^● team\s/)
  await tui.type("d")
  await cursorIs(/^\+ team-copy$/, "d starts a copy, with a free name filled in")
  await tui.key("backspace", "-copy".length, 80)
  await tui.key("enter")
  await says(/A config named "team" already exists/, "a name that is taken is refused")
  await tui.type("-smoke")
  await tui.key("enter")
  await cursorIs(/^● team-smoke\s+in use$/, "the copy is created and selected")
  expect(await config("team-smoke"), team, "team-smoke.json is a copy of team.json")
  expect(await config("team"), team, "and team.json is as it was")

  console.log("\n== a subagent's parameters")
  await tui.key("down", 2, 150)
  await cursorIs(/^├─ researcher$/, "down moves through the subagents")
  await shot("agent")
  if (wide()) {
    check(paneLines().some((line) => /^\s+Name\s+researcher$/.test(line)), "its parameters show beside it")
    check(paneLines().some((line) => /^\s+Model\s+Big Pickle$/.test(line)), "with their values")
  }
  check(shown(/enter edit · r rename · d copy · x delete/), "the keys for a subagent are listed")
  await tui.key("tab")
  await fieldIs(/^Name\s+researcher$/, "tab moves to its parameters")
  await tui.key("tab")
  await says(/enter edit · r rename/, "and back to the tree")
  await tui.key("enter")
  await fieldIs(/^Name\s+researcher$/, "as enter does")
  if (!wide()) check(shown(/^team-smoke › researcher\s+esc$/), "on a narrow terminal they take the tree's place, under the subagent's name")
  if (tall) check(shown(/^The name other agents use to delegate to it\./), "the selected parameter is explained")
  fits("the dialog, editing parameters")

  console.log("\n== model, then variant")
  await goToField("Model")
  await fieldIs(/^Model\s+Big Pickle$/, "the model row shows the model's name")
  await tui.key("enter")
  await hostList("Select model")
  await shot("models")
  check(/●\s+Big Pickle/.test(tui.text()), "opencode's model list opens on the current model")
  await pick("beam", /^Beam Free/)
  await hostList("Select variant")
  check(/xhigh/.test(tui.text()) || !tall, "a model with variants asks for one next")
  await pick("high", /^high$/)
  await fieldIs(/^Model\s+Beam Free$/, "back on the model row, which shows the new model")
  let saved = (await config("team-smoke")).researcher
  check(saved.model === "opencode/beam-free" && saved.variant === "high", `saved: model ${saved.model}, variant ${saved.variant}`)

  await tui.key("down")
  await fieldIs(/^Variant\s+‹ high ›$/, "the variant can be stepped in place")
  await shot("variant")
  await tui.key("right")
  await until(async () => (await config("team-smoke")).researcher.variant !== "high", "right steps to the next variant")
  await tui.key("left")
  await fieldIs(/^Variant\s+‹ high ›$/, "left steps back")
  check((await config("team-smoke")).researcher.variant === "high", "saved: variant high again")

  console.log("\n== definition editor")
  await goToField("Definition")
  await tui.key("enter")
  await says(/^Definition\s+team-smoke › researcher\s+esc$/, "enter on the definition opens the editor")
  await shot("editor")
  check(tui.text().includes(team.researcher.definition.slice(0, 30)), "with the current definition")
  await tui.type(" Extra.")
  await tui.key("esc")
  await says(/Unsaved changes\./, "escape with unsaved text warns first")
  await tui.key("enter")
  await tui.type("Second line.")
  // (the session behind the dialog can show through at either side of a row)
  const newLine = await tui.waitFor(/Extra\.[^\n]*\n[^\n]*Second line\./, 5000).then(() => true, () => false)
  check(newLine, "typing on carries on editing, and enter starts a new line")
  check(!shown(/Unsaved changes\./), "the warning goes away again")
  await tui.key("ctrl+s")
  await fieldIs(/^Definition\s+You research/, "ctrl+s returns to the parameters")
  saved = (await config("team-smoke")).researcher
  check(saved.definition === team.researcher.definition + " Extra.\nSecond line.", `and saves it: ${JSON.stringify(saved.definition)}`)
  await tui.key("enter")
  await says(/^Definition\s+team-smoke › researcher\s+esc$/, "the editor opens again")
  await tui.type(" Nope.")
  await tui.key("esc")
  await says(/Unsaved changes\./, "escape warns")
  await tui.key("esc")
  await fieldIs(/^Definition\s+You research/, "escape again discards")
  check(!(await config("team-smoke")).researcher.definition.includes("Nope"), "leaving the definition alone")

  console.log("\n== delegates, switches, choices and numbers")
  await goToField("Delegates to")
  await fieldIs(/^Delegates to\s+· lead\s+· writer/, "selected, the delegates are chips: this config's subagents first")
  await shot("delegates")
  await tui.key("right")
  await tui.key("enter")
  await fieldIs(/^Delegates to\s+· lead\s+✓ writer/, "right picks one and enter allows it")
  expect((await config("team-smoke")).researcher.delegate, ["writer"], "saved: delegate [writer]")
  await tui.key("enter")
  await fieldIs(/^Delegates to\s+· lead\s+· writer/, "enter again denies it")
  expect((await config("team-smoke")).researcher.delegate, [], "saved: delegate []")
  await tui.key("enter")
  await tui.key("down")
  if (tall) check(paneLines().some((line) => /^\s+Delegates to\s+writer$/.test(line)), "left alone, the row lists who it delegates to")

  await fieldIs(/^Mode\s+‹ subagent ›/, "the mode is a choice")
  await tui.key("right")
  await fieldIs(/^Mode\s+‹ primary ›/, "right steps it")
  check((await config("team-smoke")).researcher.mode === "primary", "saved: mode primary")
  await tui.key("left")
  await fieldIs(/^Mode\s+‹ subagent ›/, "left steps it back")
  check(!("mode" in (await config("team-smoke")).researcher), "the default is not written to the file")

  await tui.key("down")
  await fieldIs(/^In menus\s+yes$/, "a yes/no parameter")
  await tui.key("enter")
  await fieldIs(/^In menus\s+no\b/, "flips in place")
  check((await config("team-smoke")).researcher.show_in_menu === false, "saved: show_in_menu false")
  await tui.type(" ")
  await fieldIs(/^In menus\s+yes$/, "and back, with space as well as enter")
  check(!("show_in_menu" in (await config("team-smoke")).researcher), "removing the key")

  await goToField("Compact at")
  await fieldIs(/^Compact at\s+50k tokens$/, "a number shows with its unit")
  await tui.key("enter")
  await says(/enter save · esc cancel/, "enter edits it in place")
  await tui.key("backspace", "50000".length, 80)
  await tui.type("abc")
  await shot("typing")
  await tui.key("enter")
  await says(/Enter a number of tokens/, "a value that is not a number is refused")
  await tui.key("backspace", 3, 80)
  await tui.type("80k")
  await tui.key("enter")
  await fieldIs(/^Compact at\s+80k tokens$/, "80k is accepted")
  check((await config("team-smoke")).researcher.compact_token_limit === 80_000, "and saved as 80000")
  await tui.key("enter")
  await tui.type("1")
  await tui.key("esc")
  await fieldIs(/^Compact at\s+80k tokens$/, "escape while typing leaves the value alone")

  await tui.key("down")
  await fieldIs(/^Color\s+‹ default ›$/, "the colour is a choice")
  await tui.key("right")
  await fieldIs(/^Color\s+■ ‹ primary ›$/, "of theme colours")
  await tui.key("enter")
  await tui.key("backspace", "primary".length, 80)
  await tui.type("#FF8800")
  await tui.key("enter")
  await fieldIs(/^Color\s+■ ‹ #ff8800 ›$/, "or a hex code, typed")
  check((await config("team-smoke")).researcher.color === "#ff8800", "saved: color #ff8800")

  console.log("\n== rename, duplicate and delete a subagent")
  await goToField("Name")
  await tui.key("enter")
  await tui.type("-x")
  await tui.key("enter")
  await fieldIs(/^Name\s+researcher-x$/, "the name is edited like any other parameter")
  saved = await config("team-smoke")
  check(Object.keys(saved).join() === "lead,researcher-x,writer", `renamed in place: ${Object.keys(saved).join()}`)
  check(saved.writer.delegate.join() === "researcher-x" && saved.lead.delegate.join() === "researcher-x,writer", "the others now delegate to the new name")
  await tui.key("esc")
  await cursorIs(/^├─ researcher-x$/, "escape returns to the tree, on the renamed subagent")

  await tui.type("d")
  await cursorIs(/^├─ researcher-x-copy$/, "d starts a copy right under it")
  await tui.key("enter")
  await until(async () => Object.keys(await config("team-smoke")).join() === "lead,researcher-x,researcher-x-copy,writer", "the copy is added after the original")
  saved = await config("team-smoke")
  check(JSON.stringify(saved["researcher-x-copy"]) === JSON.stringify(saved["researcher-x"]), "with the same parameters")
  await cursorIs(/^├─ researcher-x-copy$/, "and is selected")

  await tui.type("x")
  await says(/Delete researcher-x/, "x asks before deleting")
  await shot("confirm")
  check(shown(/enter delete · esc cancel|enter yes · esc no/), "with the keys to confirm or cancel")
  await tui.key("esc")
  await says(/enter edit · r rename/, "escape cancels")
  check("researcher-x-copy" in (await config("team-smoke")), "leaving it in the file")
  await tui.type("x")
  await says(/Delete researcher-x/, "x again")
  await tui.key("enter")
  await until(async () => !("researcher-x-copy" in (await config("team-smoke"))), "enter deletes it")
  await cursorIs(/^├─ writer$/, "the cursor moves to the next row")

  await tui.type("r")
  await tui.type("-y")
  await tui.key("enter")
  await cursorIs(/^├─ writer-y$/, "r renames in the tree")
  check((await config("team-smoke")).lead.delegate.join() === "researcher-x,writer-y", "and delegate lists follow")
  await tui.type("r")
  await tui.key("backspace", 2, 80)
  await tui.key("enter")
  await cursorIs(/^├─ writer$/, "and back")

  console.log("\n== new subagent from scratch")
  await tui.key("down")
  await cursorIs(/^└─ \+ new subagent$/, "the row under a config's subagents adds one")
  await tui.key("enter")
  await tui.type("two words")
  await tui.key("enter")
  await says(/Use letters, digits/, "a name with a space is refused")
  await tui.key("backspace", "two words".length, 80)
  await tui.type("checker")
  await tui.key("enter")
  await fieldIs(/^Definition\s+required$/, "it is created blank, with the cursor on the definition it still needs")
  expect((await config("team-smoke")).checker, { definition: "", delegate: [] }, "saved as a blank entry")
  await tui.key("esc")
  await cursorIs(/^├─ checker\s+empty$/, "and the tree flags it")
  await shot("empty")

  console.log("\n== choose the config to use")
  await goTo(/^● team-smoke\s/)
  await tui.key("enter")
  await says(/Using only team-smoke\./, "enter on a config uses only that one")
  await shot("chosen")
  check((await active()) === "team-smoke", `.active names it: ${await active()}`)
  await cursorIs(/^● team-smoke\s+in use$/, "it is marked in use")
  if (tall) check(treeLines().some((line) => /^\s+○ team$/.test(line)), "and the other one no longer is")
  if (wide()) check(shown(/Subagent configs\s+2 configs · team-smoke in use/), "the title says so too")
  await tui.key("enter")
  await says(/Using every config again\./, "enter again goes back to using every config")
  check((await active()) === undefined, ".active is removed")
  await tui.key("enter")
  await says(/Using only team-smoke\./, "and once more chooses it")

  console.log("\n== closing applies the changes")
  const logged = (await readFile(tui.logFile, "utf8")).length
  await tui.key("esc")
  await tui.waitFor("Saved and reloaded", 20_000)
  check(!shown(/^Subagent configs/), "escape in the tree closes the dialog")
  // opencode builds the new instance on the next request, so its log lines can trail the toast
  let log = ""
  for (let tries = 0; tries < 40 && !/loaded \d+ subagent/.test(log); tries++) {
    await tui.sleep(250)
    log = (await readFile(tui.logFile, "utf8")).slice(logged)
  }
  // lead, researcher-x and writer: the blank "checker" has no definition yet, so it is skipped with a warning
  // (the log escapes the quotes in a message)
  check(/loaded 3 subagent\(s\) from \S+ \(config \\?"team-smoke\\?"\)/.test(log), "opencode reloaded with only the chosen config")
  check(/checker\\?" needs a non-empty/.test(log), "and warns about the subagent that has no definition")
  await tui.sleep(3000)

  console.log("\n== rename, duplicate and delete a config")
  await open()
  await cursorIs(/^● team-smoke\s+in use$/, "reopening starts on the config in use")
  await tui.type("r")
  await tui.type("-2")
  await tui.key("enter")
  await cursorIs(/^● team-smoke-2\s+in use$/, "r renames it")
  check(exists("team-smoke-2.json") && !exists("team-smoke.json"), "the file is renamed")
  check((await active()) === "team-smoke-2", "and it stays the config in use")

  await tui.type("d")
  await tui.key("enter")
  await cursorIs(/^○ team-smoke-2-copy$/, "d copies it; the copy is not in use")
  expect(await config("team-smoke-2-copy"), await config("team-smoke-2"), "the copy has the same subagents")
  await tui.type("x")
  await says(/Delete team-smoke-2/, "x asks before deleting a config")
  if (tall) check(shown(/Its 4 subagents go with it\./), "saying what goes with it")
  await tui.key("enter")
  await until(() => !exists("team-smoke-2-copy.json"), "enter deletes its file")
  check(exists("team-smoke-2.json") && exists("team.json"), "and no other")

  console.log("\n== resize, clean up")
  await goTo(/^● team-smoke-2\s/)
  for (const [nextCols, nextRows] of [[70, 20], [140, 44], [cols, rows]] as const) {
    await tui.resize(nextCols, nextRows)
    await tui.sleep(600)
    await until(() => shown(/^Subagent configs/) && /^● team-smoke\S*\s+in use$/.test(treeCursor() ?? ""), `resized to ${nextCols}x${nextRows}: redrawn with the cursor kept`)
    fits(`at ${nextCols}x${nextRows} the dialog`)
  }
  await tui.type("x")
  await says(/Delete team-smoke-2\?/, "deleting the config in use asks too")
  await tui.key("enter")
  await until(() => !exists("team-smoke-2.json"), "and deletes it")
  await until(async () => (await active()) === undefined, "which leaves no config chosen")
  await until(() => !shown(/team-smoke/), "it is gone from the tree")
  await goTo(/^● team\s+in use$/)
  expect(await config("team"), team, "team.json was never touched")
  await tui.key("esc")
  await tui.waitFor("Saved and reloaded", 20_000)
  check(true, "closing reloads opencode again")
} catch (error) {
  failures++
  console.log(String(error))
} finally {
  await tui.close()
  await rm(dir, { recursive: true, force: true })
  await cp(backup, dir, { recursive: true })
  await rm(backup, { recursive: true, force: true })
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed")
process.exit(failures ? 1 : 0)

async function configFiles() {
  return (await readdir(dir)).filter((file) => !file.startsWith(".")).sort()
}
