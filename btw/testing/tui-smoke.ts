/**
 * /btw end to end in the real TUI: asks the session to remember a word, sends
 * "/btw" with a question about it, and checks the answer dialog, that closing
 * it leaves the conversation as it was, and the palette command's own prompt.
 *
 *   bun testing/tui-smoke.ts [provider/model]
 */
import { launch } from "./tui-harness.ts"

const model = process.argv[2] ?? "opencode/big-pickle"
const tui = await launch({ cols: 110, rows: 36, args: ["--model", model] })
const step = (name: string) => console.log(`\n=== ${name}\n${tui.screen()}`)
let failed = false
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`)
  if (!ok) failed = true
}

try {
  await tui.waitFor("Ask anything")
  await tui.type("Remember this word: kumquat. Reply with just OK.")
  await tui.key("enter")
  await tui.waitFor(/\bOK\b/, 90_000)
  await tui.sleep(1500)

  // The slash menu offers /btw, and selecting it leaves room for the question.
  await tui.type("/bt")
  step("slash menu")
  check("slash menu lists /btw", /\/btw\s+Ask a side question/.test(tui.text()))
  await tui.key("enter")
  await tui.type("which word did I ask you to remember? Answer with a markdown list of one item.")
  await tui.key("enter")
  await tui.waitFor(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \/btw/, 20_000)
  check("prompt shows the question is being answered", true)
  await tui.waitFor("esc", 90_000)
  await tui.waitFor("c copy", 90_000)
  await tui.sleep(1500)
  step("answer dialog")
  check("dialog shows the question", tui.text().includes("/btw  which word did I ask"))
  check("dialog shows the answer", /kumquat/i.test(tui.text().split("/btw  which word")[1] ?? ""))

  await tui.type("c")
  await tui.sleep(500)
  check("copy reports its outcome", /✓ copied|✗ could not copy/.test(tui.text()))
  await tui.key("esc")
  await tui.waitGone("c copy")
  step("after closing")
  check("question is not in the conversation", !tui.text().includes("which word did I ask"))
  check("no error toast", !/Unexpected server error|BtwHandled/.test(tui.text()))

  // The palette command asks for the question in a dialog.
  await tui.key("ctrl+p")
  await tui.type("side question")
  step("palette")
  await tui.key("enter")
  await tui.waitFor("Ask anything")
  await tui.type("Reply with exactly: pong")
  step("prompt dialog")
  await tui.key("enter")
  await tui.waitFor("c copy", 90_000)
  const shown = Date.now()
  const body = () => tui.text().split("Reply with exactly: pong")[1] ?? ""
  while (!/pong/i.test(body()) && Date.now() - shown < 5000) await tui.sleep(20)
  console.log(`answer painted ${Date.now() - shown}ms after the dialog`)
  step("second answer")
  check("palette question is answered", /pong/i.test(body()))
  await tui.key("esc")

  // "/btw" with no question asks for it the same way.
  await tui.waitGone("c copy")
  await tui.type("/btw")
  await tui.key("enter")
  await tui.key("enter")
  await tui.waitFor("enter submit", 10_000)
  check("bare /btw asks for the question", true)
  await tui.key("esc")
} catch (error) {
  step("at failure")
  console.error(error)
  failed = true
} finally {
  await tui.close()
}
process.exit(failed ? 1 : 0)
