import type { Renderable } from "@opentui/core"
import { createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js"

/** Rows left free above and below a dialog, so the session stays visible around it. */
export function dialogMargin(rows: number): number {
  return rows >= 30 ? 3 : rows >= 20 ? 2 : 1
}

/**
 * How many lines a dialog can draw on a terminal of `rows` rows. The host adds
 * a row of padding above them and the dialog one below. Left where opencode
 * puts it, a dialog starts a quarter of the way down (rounded up) and one row
 * is kept free under it; centred, it can take all but the margins.
 */
export function dialogRoom(rows: number, centred: boolean): number {
  const outside = centred ? dialogMargin(rows) * 2 : Math.ceil(rows / 4) + 1
  return Math.max(8, rows - outside - 2)
}

/** The screen row a dialog drawing `lines` lines starts on to sit in the middle. */
export function dialogTop(rows: number, lines: number): number {
  return Math.max(0, Math.floor((rows - (lines + 2)) / 2))
}

/**
 * Centres the dialog on the screen. opencode starts every dialog a quarter of
 * the way down, which suits a list that grows downwards but leaves a tall
 * dialog hanging towards the bottom. Where a dialog starts is the top padding
 * of the full-screen box around its panel; this sets that padding to what
 * centres `lines` lines, and puts it back when the dialog goes.
 *
 * `ref` goes on the dialog's root element. `centred` says whether the box was
 * found: when it was not, the dialog is where opencode put it and has only the
 * room that leaves (see `dialogRoom`).
 */
export function centreDialog(rows: Accessor<number>, lines: Accessor<number>) {
  const [screen, setScreen] = createSignal<Renderable>()
  let root: Renderable | undefined

  const find = () => {
    // root → the panel opencode draws → the box covering the screen
    const box = root?.parent?.parent
    if (box && !box.isDestroyed) setScreen(box)
    return Boolean(box)
  }
  onMount(() => {
    if (!find()) setTimeout(find, 1)
  })

  createEffect(() => {
    const box = screen()
    if (!box) return
    const top = dialogTop(rows(), lines())
    const place = () => {
      if (!box.isDestroyed) box.paddingTop = top
    }
    place()
    // On a resize opencode sets its own padding again; this makes ours the last word.
    queueMicrotask(place)
  })
  onCleanup(() => {
    const box = screen()
    if (box && !box.isDestroyed) box.paddingTop = rows() / 4
  })

  return {
    ref: (element: Renderable) => void (root = element),
    centred: () => screen() !== undefined,
  }
}
