/**
 * Drives the real opencode TUI (through run-opencode.sh) in a pseudo-terminal
 * and renders what it draws with a headless terminal emulator, so a script can
 * type, press keys and take text "screenshots".
 *
 *   const tui = await launch({ cols: 120, rows: 36 })
 *   await tui.waitFor("Ask anything")
 *   await tui.type("/subagent-info"); await tui.key("enter")
 *   console.log(tui.screen())
 *   await tui.close()
 */
import { Terminal } from "@xterm/headless"
import path from "node:path"

const KEYS: Record<string, string> = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  backspace: "\x7f",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  home: "\x1b[H",
  end: "\x1b[F",
  "ctrl+c": "\x03",
  "ctrl+p": "\x10",
  "ctrl+s": "\x13",
}

export type Tui = Awaited<ReturnType<typeof launch>>

export async function launch(options: { cols?: number; rows?: number; args?: string[]; env?: Record<string, string> } = {}) {
  let cols = options.cols ?? 120
  let rows = options.rows ?? 36
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 })
  const testing = import.meta.dir

  const proc = Bun.spawn(["./run-opencode.sh", "..", ...(options.args ?? [])], {
    cwd: testing,
    env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", ...options.env },
    terminal: {
      cols,
      rows,
      data(_terminal, data) {
        term.write(data)
      },
    },
  })
  // Answer the terminal capability queries the TUI sends on startup.
  term.onData((data) => proc.terminal!.write(data))

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const flush = () => new Promise<void>((resolve) => term.write("", resolve))

  function lines(): string[] {
    const buffer = term.buffer.active
    const out: string[] = []
    // After a shrink the emulator keeps the cells beyond the new width; they are not on screen.
    for (let y = 0; y < rows; y++) out.push(buffer.getLine(y)?.translateToString(false, 0, cols) ?? "")
    return out
  }

  const tui = {
    get cols() {
      return cols
    },
    get rows() {
      return rows
    },
    sleep,
    /** The screen as text, right-trimmed, framed so its exact size is visible. */
    screen(): string {
      const body = lines().map((line) => "│" + line.padEnd(cols).slice(0, cols) + "│")
      return ["┌" + "─".repeat(cols) + "┐", ...body, "└" + "─".repeat(cols) + "┘"].join("\n")
    },
    text(): string {
      return lines()
        .map((line) => line.trimEnd())
        .join("\n")
    },
    /**
     * The text of the highlighted row of one of opencode's lists: the row
     * drawn on the selection bar, which is the theme's primary colour (the
     * sandbox runs the default theme).
     */
    highlighted(bar = 0xfab283): string | undefined {
      const buffer = term.buffer.active
      const found: string[] = []
      for (let y = 0; y < rows; y++) {
        const line = buffer.getLine(y)
        if (!line) continue
        let from = -1
        let to = -1
        for (let x = 0; x < cols; x++) {
          const cell = line.getCell(x)
          if (!cell || !cell.isBgRGB() || cell.getBgColor() !== bar) continue
          if (from < 0) from = x
          to = x
        }
        if (to - from >= 12) found.push(line.translateToString(false, from, to + 1).trim())
      }
      return found.length === 1 ? found[0] : undefined
    },
    /** Background colour of one cell: "#rrggbb", "p<n>" for a palette colour, or "default". */
    background(x: number, y: number): string {
      const cell = term.buffer.active.getLine(y)?.getCell(x)
      if (!cell) return "default"
      if (cell.isBgRGB()) return "#" + cell.getBgColor().toString(16).padStart(6, "0")
      return cell.isBgPalette() ? "p" + cell.getBgColor() : "default"
    },
    /** Foreground colour of every non-blank cell run on the rows containing `needle`. */
    colors(needle: string): string[] {
      const buffer = term.buffer.active
      const out: string[] = []
      for (let y = 0; y < rows; y++) {
        const line = buffer.getLine(y)
        if (!line || !line.translateToString(false).includes(needle)) continue
        const runs: string[] = []
        let current = ""
        let text = ""
        for (let x = 0; x < cols; x++) {
          const cell = line.getCell(x)
          if (!cell) continue
          const chars = cell.getChars() || " "
          const color = cell.isFgRGB()
            ? "#" + cell.getFgColor().toString(16).padStart(6, "0")
            : cell.isFgPalette()
              ? "p" + cell.getFgColor()
              : "default"
          const key = chars.trim() ? color : current
          if (key !== current && text.trim()) {
            runs.push(`${current}:"${text.trim()}"`)
            text = ""
          }
          if (chars.trim()) current = color
          text += chars
        }
        if (text.trim()) runs.push(`${current}:"${text.trim()}"`)
        out.push(runs.join(" "))
      }
      return out
    },
    /**
     * Write the screen, colours included, as JSON for testing/screenshot.py:
     *   python3 testing/screenshot.py screen.json screen.png
     */
    async dump(file: string) {
      await flush()
      const buffer = term.buffer.active
      const color = (rgb: boolean, palette: boolean, value: number) =>
        rgb ? "#" + value.toString(16).padStart(6, "0") : palette ? value : null
      const grid = []
      for (let y = 0; y < rows; y++) {
        const line = buffer.getLine(y)
        const row = []
        for (let x = 0; x < cols; x++) {
          const cell = line?.getCell(x)
          if (!cell) continue
          if (cell.getWidth() === 0) continue
          row.push({
            c: cell.getChars() || " ",
            w: cell.getWidth(),
            f: color(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()),
            b: color(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor()),
            o: cell.isBold() ? 1 : 0,
            d: cell.isDim() ? 1 : 0,
            i: cell.isInverse() ? 1 : 0,
          })
        }
        grid.push(row)
      }
      await Bun.write(file, JSON.stringify({ cols, rows, grid }))
    },
    async waitFor(needle: string | RegExp, timeout = 30_000) {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        await flush()
        const text = tui.text()
        if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return
        await sleep(100)
      }
      throw new Error(`timed out waiting for ${needle}\n${tui.screen()}`)
    },
    async waitGone(needle: string, timeout = 30_000) {
      const start = Date.now()
      while (Date.now() - start < timeout) {
        await flush()
        if (!tui.text().includes(needle)) return
        await sleep(100)
      }
      throw new Error(`timed out waiting for "${needle}" to disappear\n${tui.screen()}`)
    },
    async type(text: string, settle = 300) {
      proc.terminal!.write(text)
      await sleep(settle)
      await flush()
    },
    async key(name: string, times = 1, settle = 250) {
      const sequence = KEYS[name]
      if (!sequence) throw new Error(`unknown key ${name}`)
      for (let i = 0; i < times; i++) {
        proc.terminal!.write(sequence)
        await sleep(settle)
      }
      await flush()
    },
    async resize(nextCols: number, nextRows: number) {
      cols = nextCols
      rows = nextRows
      term.resize(nextCols, nextRows)
      proc.terminal!.resize(nextCols, nextRows)
      await sleep(500)
      await flush()
    },
    async close() {
      proc.kill()
      await Promise.race([proc.exited, sleep(3000)])
      proc.terminal!.close()
    },
    logFile: path.join(testing, "opencode/.sandbox/home/.local/share/opencode/log/opencode.log"),
  }
  return tui
}
