import type { CliRenderer } from "@opentui/core"

const NATIVE: Record<string, string[][]> = {
  darwin: [["pbcopy"]],
  linux: [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]],
  win32: [["clip.exe"]],
}

async function pipe(command: string[], text: string) {
  const proc = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "ignore" })
  proc.stdin.write(text)
  await proc.stdin.end()
  if ((await proc.exited) !== 0) throw new Error(`${command[0]} failed`)
}

/**
 * Copies through the terminal (OSC 52, which also works over SSH) and through
 * the first clipboard tool the platform has, since many terminals ignore OSC 52.
 * Resolves to whether either route took it.
 */
export async function copy(renderer: CliRenderer, text: string): Promise<boolean> {
  const terminal = renderer.copyToClipboardOSC52(text)
  for (const command of NATIVE[process.platform] ?? []) {
    if (!Bun.which(command[0]!)) continue
    if (
      await pipe(command, text).then(
        () => true,
        () => false,
      )
    )
      return true
  }
  return terminal
}
