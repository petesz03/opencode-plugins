/**
 * End-to-end smoke test of the /subagent-info dialog in the real TUI.
 *
 *   bun testing/tui-smoke.ts [cols] [rows] [screenshot-dir]
 *
 * It reopens the most recent session of the sandbox workspace (`-c`), which
 * must have spawned at least two subagents, e.g. after
 *   cd testing && ./run-opencode.sh .. run --agent lead "Delegate one task to the researcher and one to the writer"
 * and checks opening, moving through the tree, the details beside it (or in
 * its place on a narrow terminal), scrolling the conversation, going back,
 * closing, the mouse, and that the dialog is centred and wholly on screen at
 * this terminal size.
 */
import { launch, type Tui } from "./tui-harness.ts"

const cols = Number(process.argv[2] ?? 110)
const rows = Number(process.argv[3] ?? 36)
const shots = process.argv[4]

let failures = 0
function check(ok: unknown, what: string) {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${what}`)
  if (!ok) failures++
}

// ------------------------------------------------- reading the dialog
// The dialog is 88 columns wide, 116 on a terminal that leaves room around
// that (less on one narrower than it), and centred, with two columns of
// padding. Everything is read from inside it, so that the session showing
// through around it is never mistaken for it.
let tui: Tui
const dialogWidth = () => Math.min(tui.cols >= 124 ? 116 : 88, tui.cols - 2)
const left = () => Math.floor((tui.cols - dialogWidth()) / 2) + 2
const inner = () => dialogWidth() - 4
/** Whether the tree and the details are side by side (otherwise one at a time). */
const wide = () => inner() >= 62
const treeWidth = () => (wide() ? Math.max(22, Math.min(32, Math.floor(inner() * 0.34))) : inner())
const content = () =>
  tui
    .text()
    .split("\n")
    .map((line) => line.padEnd(tui.cols).slice(left(), left() + inner()))
const treeLines = () => content().map((line) => line.slice(0, treeWidth()).trimEnd())
const paneLines = () => (wide() ? content().map((line) => line.slice(treeWidth() + 3).trimEnd()) : treeLines())
const shown = (pattern: RegExp) => content().some((line) => pattern.test(line))
const titleRow = () => content().findIndex((line) => /^Subagents( {2}\d+ spawned| › )/.test(line))

/** The tree row under the cursor: the agent and where in the tree it is. */
function selected(): string | undefined {
  const lines = treeLines()
  const at = lines.findIndex((line) => line.startsWith("┃ "))
  // marker, optional tree rails of a nested subagent, status icon, agent
  const match = lines[at]?.match(/^┃ ((?:[│ ]*[├└]─ )?)\S (\S+)/)
  if (!match) return undefined
  const position = content().join("\n").match(/(\d+)\/\d+\s*$/m)?.[1]
  return `${match[2]} (${position ? "item " + position : "row " + (at - titleRow())}${match[1] ? ", nested" : ""})`
}
/** A detail of the subagent shown, by its label. */
const detail = (label: string) => paneLines().find((line) => line.startsWith(label.padEnd(10)))?.slice(10).trim()
/** Which lines of the conversation are in view: [first, last, total]. */
const range = () => paneLines().join("\n").match(/Conversation\s+(\d+)–(\d+) of (\d+)/)?.slice(1).map(Number)
const inTree = () => shown(/enter details/)
const inDetails = () => shown(/enter open session/)

/** Wait for something to be true of the screen, and report whether it came to be. */
async function until(test: () => unknown, what: string, timeout = 8000) {
  await tui.sleep(120)
  const start = Date.now()
  let ok = false
  while (!(ok = Boolean(test())) && Date.now() - start < timeout) await tui.sleep(100)
  check(ok, what)
  if (!ok) console.log(tui.screen())
}

/** The dialog's panel, found by its colour: [top, bottom, first column, last column]. */
function panel() {
  const title = titleRow()
  const color = tui.background(left() - 1, title)
  let top = title
  while (top > 0 && tui.background(left() - 1, top - 1) === color) top--
  let bottom = title
  while (bottom < tui.rows - 1 && tui.background(left() - 1, bottom + 1) === color) bottom++
  let from = left() - 1
  while (from > 0 && tui.background(from - 1, title) === color) from--
  let to = left()
  while (to < tui.cols - 1 && tui.background(to + 1, title) === color) to++
  return { title, top, bottom, from, to }
}
/** The dialog is wholly on screen, as wide as it should be, and in the middle both ways. */
function fits(what: string) {
  const { title, top, bottom, from, to } = panel()
  const above = top
  const below = tui.rows - 1 - bottom
  const sides = [from, tui.cols - 1 - to]
  check(
    title > 0 && top > 0 && below > 0 && Math.abs(above - below) <= 1 && Math.abs(sides[0]! - sides[1]!) <= 1 && to - from + 1 === dialogWidth(),
    `${what} fits on screen and is centred (rows ${top + 1}–${bottom + 1} of ${tui.rows}, columns ${from + 1}–${to + 1} of ${tui.cols})`,
  )
  return { top, bottom }
}

async function shot(name: string) {
  console.log(tui.screen())
  if (shots) await tui.dump(`${shots}/${cols}x${rows}-${name}.json`)
}

async function open() {
  await tui.type("/subagent-info")
  await tui.key("enter")
  await tui.waitFor(/Subagents\s+\d+ spawned/)
  await tui.sleep(400)
}
/** The details of the subagent under the cursor: beside the tree, or in its place after enter. */
async function openDetails() {
  await tui.key("enter")
  await until(inDetails, "enter moves to the details")
}
const mouse = (button: number, x: number, y: number, release = false) => `\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`
const click = (x: number, y: number) => tui.type(mouse(0, x, y) + mouse(0, x, y, true))

tui = await launch({ cols, rows, args: ["-c"] })
try {
  await tui.waitFor("ctrl+p", 60_000)
  await tui.sleep(1500)

  console.log(`\n== tree (${cols}x${rows}, ${wide() ? "details beside it" : "details in its place"})`)
  await open()
  await shot("tree")
  const total = Number(tui.text().match(/(\d+) spawned/)?.[1])
  check(total >= 2, `lists the spawned subagents (${total})`)
  const first = selected()
  check(first, `first row is selected: ${first}`)
  const frame = fits("the dialog")
  check(/esc$/.test(content()[titleRow()]!.trimEnd()), "the title line reaches its right edge without being cut")
  check(inTree(), "the keys shown are those of the tree")
  const percentages = treeLines().filter((line) => /^[┃ ] .*\S\s+(\d+%|<1%|–)$/.test(line))
  if (wide()) {
    check(percentages.length === Math.min(total, frame.bottom - frame.top - 5), `every row ends in how full its context is (${percentages.length})`)
    check(new Set(percentages.map((line) => line.length)).size === 1, "and they line up at the tree's right edge")
    check(content().filter((line) => line.slice(treeWidth(), treeWidth() + 3) === " │ ").length >= 3, "a rule separates the tree from the details")
  } else {
    check(treeLines().some((line) => /▮{8}\s+(\d+%|<1%|–)/.test(line)), "rows show the context meter")
  }

  console.log("\n== moving through the tree")
  const firstTask = detail("Task")
  if (wide()) check(firstTask && detail("Status") && detail("Context"), `the details of the first subagent are beside it: ${firstTask}`)
  await tui.key("down")
  const second = selected()
  check(second && second !== first, `down moves the cursor: ${second}`)
  if (wide()) check(detail("Task") && (detail("Task") !== firstTask || detail("Tokens") !== undefined), `and the details follow it: ${detail("Task")}`)
  const secondTask = detail("Task")
  await tui.key("up")
  check(selected() === first, "up moves it back")
  if (wide()) check(detail("Task") === firstTask, "with its details")
  await tui.key("up")
  check(selected() === first, "up at the top stays on the first row")
  await tui.key("down", total + 3, 120)
  const last = selected()
  await shot("tree-end")
  check(last && last !== first, `down past the end stops on the last row: ${last}`)
  const moved = panel()
  check(moved.top === frame.top && moved.bottom === frame.bottom, "the dialog does not grow or jump while moving")
  await tui.key("home")
  check(selected() === first, "home jumps to the first row")
  await tui.key("end")
  check(selected() === last, "end jumps to the last row")
  await tui.key("home")

  console.log("\n== details")
  await tui.key("down")
  await openDetails()
  await shot("details")
  fits("with the details open, the dialog")
  if (wide()) check(selected() === second, "the tree stays, with its cursor where it was")
  else check(shown(/^Subagents › \S+\s+esc$/), `the title says whose details they are: ${content()[titleRow()]!.trim()}`)
  check(detail("Task") && (!wide() || detail("Task") === secondTask), `shows the task: ${detail("Task")}`)
  // Short terminals drop the less important rows so the conversation still fits.
  const expected = rows >= 24 ? ["Status", "Task", "Model", "Context", "Tokens", "Activity", "Spawned"] : rows >= 16 ? ["Status", "Task", "Model", "Context"] : ["Status", "Task", "Context"]
  for (const label of expected) check(detail(label), `shows ${label}: ${detail(label)}`)
  check(/▮{8}\s+(\d+%|<1%|–)/.test(detail("Context") ?? ""), "the context is a meter with a percentage")
  check(shown(/Conversation/), "the conversation is under the details")
  const initial = range()
  if (initial) {
    check(initial[1] === initial[2], `the conversation opens at the newest entry (${initial.join(", ")})`)
    await tui.key("up", 2)
    const up = range()!
    check(up[1] === initial[1]! - Math.min(2, initial[0]! - 1), `up scrolls the conversation (${up.join(", ")})`)
    if (wide()) check(selected() === second, "and leaves the tree's cursor alone")
    await tui.key("home")
    check(range()![0] === 1, "home scrolls to the start")
    await tui.key("up")
    check(range()![0] === 1, "up at the start stays put")
    await tui.key("pagedown")
    check(range()![0]! > 1, `page down scrolls a page (${range()!.join(", ")})`)
    await tui.key("end")
    check(range()![1] === initial[2], "end scrolls back to the newest entry")
    const scrolled = panel()
    check(scrolled.top === frame.top && scrolled.bottom === frame.bottom, "the dialog keeps its size while scrolling")
  } else {
    console.log("  (conversation fits without scrolling)")
  }

  console.log("\n== back and close")
  await tui.key("esc")
  await until(inTree, "esc in the details returns to the tree")
  check(/Subagents\s+\d+ spawned/.test(tui.text()), "the dialog stays open")
  check(selected() === second, "the cursor is where it was")
  await tui.key("right")
  await until(inDetails, "right opens the details too")
  await tui.key("left")
  await until(inTree, "and left goes back")
  if (wide()) {
    await tui.key("down")
    await tui.key("up")
    await openDetails()
    check(!range() || range()![1] === range()![2], "a subagent's conversation starts at its newest entry again after looking at another")
    await tui.key("esc")
    await until(inTree, "back in the tree")
  }
  await tui.key("esc")
  await tui.sleep(400)
  check(!/Subagents\s+\d+ spawned/.test(tui.text()), "esc in the tree closes the dialog")
  await tui.key("down")
  await tui.sleep(300)
  check(!/spawned/.test(tui.text()), "keys no longer reach the dialog once closed")

  console.log("\n== mouse")
  await open()
  // title, a blank line when there is room for one, then the tree
  const treeTop = titleRow() + (rows >= 18 ? 2 : 1)
  const overTree = left() + 6
  await tui.type(mouse(65, overTree, treeTop + 1))
  check(selected() === second, `the wheel over the tree moves the cursor: ${selected()}`)
  await tui.type(mouse(64, overTree, treeTop + 1))
  check(selected() === first, "and back")
  if (wide()) {
    const overPane = left() + treeWidth() + 10
    const before = range()
    if (before && before[0]! > 1) {
      await tui.type(mouse(64, overPane, treeTop + 12))
      check(range()![1] === before[1]! - 1 && selected() === first && inTree(), `the wheel over the details scrolls the conversation (${range()!.join(", ")})`)
      await tui.type(mouse(65, overPane, treeTop + 12))
    }
    await click(overTree, treeTop + 1)
    check(selected() === second && inTree() && detail("Task") === secondTask, "clicking a row moves the cursor to it and shows its details")
    await click(overTree, treeTop + 1)
    await until(inDetails, "clicking it again moves to its details")
    await click(overTree, treeTop)
    check(selected() === first && inTree(), "clicking another row goes back to the tree, on that row")
    await click(overPane, treeTop + 3)
    await until(inDetails, "clicking the details moves to them")
  } else {
    await click(overTree, treeTop + 1)
    await until(inDetails, "clicking a row opens its details")
    check(detail("Task") === secondTask || !secondTask, `of the row clicked: ${detail("Task")}`)
  }

  console.log("\n== resize")
  for (const [nextCols, nextRows] of [[70, 20], [140, 44], [56, 16], [cols, rows]] as const) {
    await tui.resize(nextCols, nextRows)
    await tui.sleep(700)
    fits(`resized to ${nextCols}x${nextRows} it`)
    check(inDetails() && detail("Context"), `and still shows the details (${wide() ? "beside the tree" : "in its place"})`)
    if (shots) await tui.dump(`${shots}/${cols}x${rows}-resized-${nextCols}x${nextRows}.json`)
  }
  await tui.key("esc")
  await tui.key("esc")
  await tui.sleep(400)
  check(!/Subagents\s+\d+ spawned/.test(tui.text()), "esc twice closes it from the details")

  console.log("\n== after it, opencode's own dialogs are where they belong")
  await tui.key("ctrl+p")
  await tui.sleep(600)
  const palette = tui.text().split("\n").findIndex((line) => /Commands\s+esc/.test(line))
  check(palette === Math.ceil(rows / 4) + 1, `the command palette starts a quarter of the way down (row ${palette + 1} of ${rows})`)
  await tui.key("esc")
  await tui.sleep(300)

  console.log("\n== open session")
  await open()
  check(selected() === first, "reopening starts on the first row")
  await openDetails()
  await tui.key("enter")
  await tui.sleep(1500)
  await shot("session")
  check(!/enter open session/.test(tui.text()), "enter in the details closes the dialog")
  check(/subagent|Subagent|parent/i.test(tui.text()), "and opens the subagent's session")

  console.log("\n== from inside a subagent session")
  // A subagent's session has no prompt to type a slash command into: use the command palette.
  await tui.key("ctrl+p")
  await tui.type("Subagent info")
  await tui.key("enter")
  await tui.waitFor(/Subagents\s+\d+ spawned/)
  check(Number(tui.text().match(/(\d+) spawned/)?.[1]) === total, "opened from the command palette, the dialog still lists the whole tree")
  await tui.key("esc")
} catch (error) {
  failures++
  console.log(String(error))
} finally {
  await tui.close()
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed")
process.exit(failures ? 1 : 0)
