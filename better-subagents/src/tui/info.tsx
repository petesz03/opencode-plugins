/** @jsxImportSource @opentui/solid */
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { RGBA, TextRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { batch, createEffect, createMemo, createSignal, For, Index, onCleanup, Show } from "solid-js"
import { centreDialog, dialogRoom } from "./frame.ts"
import { wrap } from "./model.ts"
import {
  clip,
  detailHeader,
  hintLine,
  listRow,
  spread,
  summary,
  timelineLines,
  treeRow,
  windowStart,
  type Line,
  type Seg,
  type Tone,
} from "./render.ts"
import { createSubagentStore } from "./store.ts"
import { styledLine } from "./styled.ts"

type Hint = readonly [key: string, label: string]

/** Dialog sizes "large" and "xlarge": the wider one is used when the terminal leaves room around it. */
const LARGE = 88
const XLARGE = 116
const PADDING = 2
const MARKER = "┃ "
/** Rows wanted for the tree and the details: enough for every detail and a good stretch of conversation. */
const BODY_ROWS = 24
const GROUP = "Subagents"

const seg = (text: string, tone?: Tone, bold?: boolean): Seg => ({ text, tone, bold })

/**
 * `/subagent-info`: the subagents a session has spawned as a tree, with the
 * details and the conversation of the one under the cursor beside it.
 */
export function SubagentInfoDialog(props: { api: TuiPluginApi }) {
  const api = props.api
  const theme = () => api.theme.current
  const dimensions = useTerminalDimensions()
  const route = api.route.current
  const sessionID =
    route.name === "session" && route.params && typeof route.params.sessionID === "string" ? route.params.sessionID : undefined
  const store = createSubagentStore(api, sessionID)

  // ----------------------------------------------------------------- layout
  // The dialog sits in the middle of the screen, as tall as what it draws:
  // `lines` of them, out of the `height` the terminal has room for.
  const frame = centreDialog(
    () => dimensions().height,
    () => lines(),
  )
  const roomWide = () => dimensions().width >= XLARGE + 8
  createEffect(() => api.ui.dialog.setSize(roomWide() ? "xlarge" : "large"))
  const width = () => Math.max(20, Math.min(roomWide() ? XLARGE : LARGE, dimensions().width - 2) - PADDING * 2)
  const height = () => dialogRoom(dimensions().height, frame.centred())
  /** Room for a blank line above and below the lists. */
  const roomy = () => height() >= 14
  const chrome = () => (roomy() ? 4 : 2)
  /** Room for the tree and the details side by side; otherwise one at a time. */
  const wide = () => width() >= 62
  const treeWidth = () => (wide() ? Math.max(22, Math.min(32, Math.floor(width() * 0.34))) : width())
  const paneWidth = () => (wide() ? width() - treeWidth() - 3 : width())

  // ------------------------------------------------------------------ clock
  // Drives the spinner and the elapsed times, only while something is running.
  const [now, setNow] = createSignal(Date.now())
  const [tick, setTick] = createSignal(0)
  const busy = createMemo(() => store.subagents().some((item) => item.status === "running"))
  createEffect(() => {
    if (!busy()) return
    const timer = setInterval(() => {
      batch(() => {
        setNow(Date.now())
        setTick((value) => value + 1)
      })
    }, 120)
    onCleanup(() => clearInterval(timer))
  })

  // ------------------------------------------------------------------ state
  const [selectedID, setSelectedID] = createSignal<string>()
  /** The tree, or the details of the subagent under its cursor (whose conversation the keys then scroll). */
  const [focus, setFocus] = createSignal<"tree" | "details">("tree")
  /** Lines the conversation is scrolled up from its end, so the newest activity stays in view until then. */
  const [fromEnd, setFromEnd] = createSignal(0)

  /** What to say in place of the lists, when there is nothing to list. */
  const notice = createMemo((): { text: string; tone: Tone } | undefined => {
    const failed = store.error()
    if (failed) return { text: failed, tone: "danger" }
    if (!sessionID) return { text: "Open a session to see the subagents it has spawned.", tone: "muted" }
    if (store.loading()) return { text: "Loading subagents…", tone: "muted" }
    if (store.subagents().length === 0) return { text: "No subagents have been spawned in this session yet.", tone: "muted" }
    return undefined
  })
  const noticeLines = createMemo(() => wrap(notice()?.text ?? "", width(), 4))

  // The lists take what the terminal has, but no more than they can use. With
  // nothing to list the dialog is as small as what it says; while loading it
  // already has the size it is most likely to end up with.
  const bodySize = () => {
    if (notice() && !store.loading()) return Math.max(1, noticeLines().length)
    return Math.max(3, Math.min(height() - chrome(), Math.max(BODY_ROWS, store.subagents().length)))
  }
  const lines = () => bodySize() + chrome()

  // ------------------------------------------------------------------- tree
  const index = createMemo(() => Math.max(0, store.subagents().findIndex((item) => item.sessionID === selectedID())))
  const current = createMemo(() => store.subagents()[index()])
  const select = (position: number) => {
    const all = store.subagents()
    const item = all[Math.max(0, Math.min(all.length - 1, position))]
    if (item) setSelectedID(item.sessionID)
  }
  let treeStart = 0
  const treeWindow = createMemo(() => {
    const all = store.subagents()
    treeStart = windowStart(treeStart, index(), bodySize(), all.length)
    return all.slice(treeStart, treeStart + bodySize())
  })
  // Rows are keyed by session so live updates repaint them in place instead of rebuilding them.
  const treeIDs = createMemo(() => treeWindow().map((item) => item.sessionID))
  const byID = createMemo(() => new Map(store.subagents().map((item) => [item.sessionID, item])))

  // Another subagent's conversation starts at its newest entry again.
  const currentID = createMemo(() => current()?.sessionID)
  createEffect(() => {
    currentID()
    setFromEnd(0)
  })
  // Details are of the subagent under the cursor: without one (its session was deleted), back to the tree.
  createEffect(() => {
    if (focus() === "details" && !current()) setFocus("tree")
  })

  // ---------------------------------------------------------------- details
  /** The details get blank lines between their groups when the lists are tall enough to spare them. */
  const spacious = () => bodySize() >= 18
  const header = createMemo(() => {
    const info = current()
    // Leave room for the "Conversation" line and at least three lines of it; given the rows, well over a third of them.
    const most = Math.min(bodySize() - 4, Math.ceil(bodySize() * 0.6))
    return info ? detailHeader(info, paneWidth(), now(), tick(), most, spacious()) : []
  })
  const timeline = createMemo(() => {
    const info = current()
    return info ? timelineLines(info, paneWidth()) : []
  })
  const timelineSize = () => Math.max(1, bodySize() - header().length - 1)
  const timelineWindow = createMemo(() => {
    const all = timeline()
    const size = timelineSize()
    const maxOffset = Math.max(0, all.length - size)
    const end = all.length - Math.min(fromEnd(), maxOffset)
    const start = Math.max(0, end - size)
    return { start, end, total: all.length, lines: all.slice(start, end), maxOffset }
  })
  const scroll = (delta: number) => {
    const { maxOffset } = timelineWindow()
    setFromEnd((value) => Math.max(0, Math.min(maxOffset, Math.min(value, maxOffset) - delta)))
  }
  const paneLines = createMemo((): Line[] => {
    const view = timelineWindow()
    const range = view.total > view.lines.length ? `${view.start + 1}–${view.end} of ${view.total}` : ""
    return [
      ...header(),
      // The heading takes the cursor's colour while the keys scroll what is under it.
      spread([seg("Conversation", focus() === "details" ? "primary" : "text", true)], [seg(range, "muted")], paneWidth()),
      ...(view.total ? view.lines : [[seg("Nothing yet.", "muted")]]),
    ]
  })

  // ------------------------------------------------------------------- keys
  const detailed = () => focus() === "details"
  const move = (delta: number) => (detailed() ? scroll(delta) : select(index() + delta))
  const page = () => Math.max(1, (detailed() ? timelineSize() : bodySize()) - 1)
  const edge = (end: boolean) => {
    if (detailed()) setFromEnd(end ? 0 : timelineWindow().maxOffset)
    else select(end ? store.subagents().length - 1 : 0)
  }
  const openDetails = () => {
    if (current()) setFocus("details")
  }
  const back = () => void setFocus("tree")
  const openSession = () => {
    const info = current()
    if (!info) return
    api.ui.dialog.clear()
    api.route.navigate("session", { sessionID: info.sessionID })
  }
  onCleanup(
    api.keymap.registerLayer({
      bindings: [
        { key: "up", desc: "Previous", group: GROUP, cmd: () => move(-1) },
        { key: "k", desc: "Previous", group: GROUP, cmd: () => move(-1) },
        { key: "down", desc: "Next", group: GROUP, cmd: () => move(1) },
        { key: "j", desc: "Next", group: GROUP, cmd: () => move(1) },
        { key: "pageup", desc: "Page up", group: GROUP, cmd: () => move(-page()) },
        { key: "pagedown", desc: "Page down", group: GROUP, cmd: () => move(page()) },
        { key: "home", desc: "First", group: GROUP, cmd: () => edge(false) },
        { key: "end", desc: "Last", group: GROUP, cmd: () => edge(true) },
        { key: "return", desc: "Open", group: GROUP, cmd: () => (detailed() ? openSession() : openDetails()) },
        { key: "right", desc: "Details", group: GROUP, cmd: openDetails },
        { key: "l", desc: "Details", group: GROUP, cmd: openDetails },
        { key: "tab", desc: "Switch side", group: GROUP, cmd: () => (detailed() ? back() : openDetails()) },
        { key: "left", desc: "Back", group: GROUP, cmd: back },
        { key: "h", desc: "Back", group: GROUP, cmd: back },
        { key: "backspace", desc: "Back", group: GROUP, cmd: back },
      ],
    }),
  )
  // In the details escape steps back to the tree; in the tree it is left alone, so it closes the dialog.
  createEffect(() => {
    if (!detailed()) return
    onCleanup(api.keymap.registerLayer({ priority: 10, bindings: [{ key: "escape", desc: "Back", group: GROUP, cmd: back }] }))
  })

  // ----------------------------------------------------------------- footer
  const titleLine = (): Line => {
    const info = current()
    // One list at a time: the details say whose they are.
    const left: Line =
      !wide() && detailed() && info
        ? [seg(`Subagents › ${info.agent}`, "text", true)]
        : [seg("Subagents", "text", true), seg("  " + summary(store.subagents()), "muted")]
    return spread(left, [seg("esc", "muted")], width())
  }
  const hints = (): Hint[] => {
    if (notice()) return [["esc", "close"]]
    if (detailed()) return [["↑↓", "scroll"], ["enter", "open session"], ["esc", "back"]]
    return [["↑↓", "move"], ["enter", "details"]]
  }
  const hintsLine = (): Line => {
    // How far down a tree that does not fit the cursor is.
    const total = store.subagents().length
    const position: Line = !detailed() && total > bodySize() ? [seg(`${index() + 1}/${total}`, "muted")] : []
    return spread(hintLine(hints(), width() - (position.length ? 8 : 0)), position, width())
  }

  // ------------------------------------------------------------------- view
  // The reconciler stringifies a `content` prop, so styled text is set on the element itself.
  const Row = (row: { line: Line; bg?: RGBA }) => (
    <text wrapMode="none" bg={row.bg} ref={(element: TextRenderable) => createEffect(() => (element.content = styledLine(theme(), row.line)))} />
  )
  const wheel = (event: { scroll?: { direction: string } }) => (event.scroll?.direction === "up" ? -1 : 1)

  function clickRow(id: string) {
    // Side by side a click moves the cursor and a second one opens the details;
    // with one list at a time, moving the cursor alone would show nothing new.
    if (!wide() || (focus() === "tree" && current()?.sessionID === id)) {
      setSelectedID(id)
      return openDetails()
    }
    batch(() => {
      setSelectedID(id)
      setFocus("tree")
    })
  }

  function Tree() {
    return (
      <box flexDirection="column" width={treeWidth()} height={bodySize()} onMouseScroll={(event) => select(index() + wheel(event))}>
        <For each={treeIDs()}>
          {(id) => {
            const selected = () => id === current()?.sessionID
            const line = createMemo((): Line => {
              const item = byID().get(id)
              if (!item) return []
              // Beside its details a row is short; on its own it has the whole width to say more.
              return wide() ? treeRow(item, treeWidth() - 2, now(), tick()) : listRow(item, treeWidth() - 2, now(), tick())
            })
            // The cursor is dimmed while it is the conversation that the keys move through.
            const marker = (): Seg => seg(selected() ? MARKER : "  ", detailed() ? "faint" : "primary")
            return (
              <box onMouseUp={() => clickRow(id)}>
                <Row line={[marker(), ...line()]} bg={selected() ? theme().backgroundElement : undefined} />
              </box>
            )
          }}
        </For>
      </box>
    )
  }

  function Pane() {
    return (
      <box
        flexDirection="column"
        width={paneWidth()}
        height={bodySize()}
        onMouseUp={() => openDetails()}
        onMouseScroll={(event) => scroll(wheel(event))}
      >
        <Index each={paneLines()}>{(line) => <Row line={line()} />}</Index>
      </box>
    )
  }

  // Side by side when there is room; otherwise the tree, and the details in its place while they are open.
  const showTree = () => wide() || !detailed()
  return (
    <box ref={frame.ref} paddingLeft={PADDING} paddingRight={PADDING} paddingBottom={1} flexDirection="column">
      <Row line={titleLine()} />
      <Show when={roomy()}>
        <text> </text>
      </Show>
      <Show
        when={!notice()}
        fallback={
          <box flexDirection="column" height={bodySize()}>
            <Index each={noticeLines()}>{(text) => <Row line={[seg(text(), notice()?.tone)]} />}</Index>
          </box>
        }
      >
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
      </Show>
      <Show when={roomy()}>
        <text> </text>
      </Show>
      <Row line={clip(hintsLine(), width())} />
    </box>
  )
}
