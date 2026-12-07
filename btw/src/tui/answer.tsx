/** @jsxImportSource @opentui/solid */
import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, onCleanup, Show } from "solid-js"
import { copy } from "./clipboard.ts"
import { syntaxStyle } from "./syntax.ts"

const GROUP = "/btw"

export function formatDuration(ms: number | undefined) {
  if (ms === undefined) return ""
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
}

/** The answer to a side question: the question, the answer as markdown, and a way to copy it. */
export function Answer(props: { api: TuiPluginApi; question: string; answer: string; duration?: number }) {
  const api = props.api
  const theme = () => api.theme.current
  const dimensions = useTerminalDimensions()
  // The host places a dialog a quarter of the way down the screen.
  const maxHeight = createMemo(() => Math.max(4, Math.floor(dimensions().height * 0.6) - 6))
  const syntax = createMemo(() => syntaxStyle(theme()))
  onCleanup(() => syntax().destroy())
  const [copied, setCopied] = createSignal<boolean>()
  let scroll: ScrollBoxRenderable | undefined

  const copyAnswer = () => {
    void copy(api.renderer, props.answer).then(setCopied)
  }
  const by = (rows: number) => () => scroll?.scrollBy(rows)

  onCleanup(
    api.keymap.registerLayer({
      bindings: [
        { key: "c", desc: "Copy answer", group: GROUP, cmd: copyAnswer },
        { key: "up", desc: "Scroll up", group: GROUP, cmd: by(-1) },
        { key: "k", desc: "Scroll up", group: GROUP, cmd: by(-1) },
        { key: "down", desc: "Scroll down", group: GROUP, cmd: by(1) },
        { key: "j", desc: "Scroll down", group: GROUP, cmd: by(1) },
        { key: "pageup", desc: "Page up", group: GROUP, cmd: () => scroll?.scrollBy(-maxHeight()) },
        { key: "pagedown", desc: "Page down", group: GROUP, cmd: () => scroll?.scrollBy(maxHeight()) },
        { key: "home", desc: "Top", group: GROUP, cmd: () => scroll?.scrollTo(0) },
        { key: "end", desc: "Bottom", group: GROUP, cmd: () => scroll?.scrollTo(scroll.scrollHeight) },
        { key: "return", desc: "Close", group: GROUP, cmd: () => api.ui.dialog.clear() },
      ],
    }),
  )

  return (
    <box paddingLeft={2} paddingRight={2} gap={1} paddingBottom={1}>
      <box flexDirection="row" gap={2}>
        <text attributes={TextAttributes.BOLD} fg={theme().text} flexShrink={0}>
          /btw
        </text>
        <text fg={theme().textMuted} wrapMode="none" truncate flexGrow={1}>
          {props.question.replace(/\s+/g, " ")}
        </text>
        <text fg={theme().textMuted} flexShrink={0} onMouseUp={() => api.ui.dialog.clear()}>
          esc
        </text>
      </box>
      <scrollbox
        ref={(element: ScrollBoxRenderable) => (scroll = element)}
        maxHeight={maxHeight()}
        contentOptions={{ minHeight: 0 }}
        scrollbarOptions={{ visible: false }}
      >
        <markdown
          syntaxStyle={syntax()}
          content={props.answer}
          conceal
          internalBlockMode="top-level"
          tableOptions={{ style: "grid", cellPaddingX: 1 }}
          fg={theme().markdownText}
          bg={theme().backgroundPanel}
        />
      </scrollbox>
      <box flexDirection="row" gap={2}>
        <Show
          when={copied() === undefined}
          fallback={
            <text fg={copied() ? theme().success : theme().error} onMouseUp={copyAnswer}>
              {copied() ? "✓ copied" : "✗ could not copy"}
            </text>
          }
        >
          <text fg={theme().textMuted} onMouseUp={copyAnswer}>
            <span style={{ fg: theme().text }}>c</span> copy
          </text>
        </Show>
        <text fg={theme().textMuted}>
          <span style={{ fg: theme().text }}>↑/↓</span> scroll
        </text>
        <box flexGrow={1} />
        <text fg={theme().textMuted}>{formatDuration(props.duration)}</text>
      </box>
    </box>
  )
}
