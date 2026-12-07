/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createSignal, onCleanup, Show } from "solid-js"
import { ASK_COMMAND, COMMAND, readBtw, type BtwState } from "./btw.ts"
import { Answer } from "./tui/answer.tsx"

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const MISSING_SERVER =
  "/btw needs its server half: add this plugin to the \"plugin\" list in opencode.json as well as tui.json"

/**
 * The TUI half shows what the server half does. A side question runs in a
 * short-lived fork whose `metadata.btw` carries its state, so everything here
 * is driven by the `session.updated` events of those forks.
 */
const tui: TuiPlugin = async (api) => {
  /** Questions being answered: fork session id -> session they were asked in. */
  const [pending, setPending] = createSignal<ReadonlyMap<string, string>>(new Map())
  const settled = new Set<string>()
  /** Answers that arrived while another dialog was open. */
  const waiting: BtwState[] = []
  let waitTimer: ReturnType<typeof setInterval> | undefined

  const setFork = (forkID: string, parentID: string | undefined) =>
    setPending((current) => {
      const next = new Map(current)
      if (parentID) next.set(forkID, parentID)
      else next.delete(forkID)
      return next
    })

  const show = (state: BtwState) => {
    api.ui.dialog.replace(() => (
      <Answer api={api} question={state.question} answer={state.answer ?? ""} duration={state.duration} />
    ))
    api.ui.dialog.setSize("large")
  }

  const drain = () => {
    if (api.ui.dialog.open) return
    const next = waiting.shift()
    if (next) show(next)
    if (waiting.length === 0) {
      clearInterval(waitTimer)
      waitTimer = undefined
    }
  }

  const settle = (state: BtwState) => {
    if (state.status === "error") {
      api.ui.toast({ variant: "error", title: "/btw", message: state.error ?? "No answer", duration: 8000 })
      return
    }
    // An answer never replaces a dialog the user is in; it waits for it to close.
    if (!api.ui.dialog.open) return show(state)
    waiting.push(state)
    api.ui.toast({ variant: "info", title: "/btw", message: "Answer ready; close this dialog to read it" })
    waitTimer ??= setInterval(drain, 250)
  }

  const off = [
    api.event.on("session.updated", (event) => {
      const info = event.properties.info
      const state = readBtw(info)
      if (!state || settled.has(info.id)) return
      if (state.status === "pending") return setFork(info.id, state.parentID)
      settled.add(info.id)
      setFork(info.id, undefined)
      settle(state)
    }),
    // A fork that goes away without settling (server stopped mid-answer) stops counting.
    api.event.on("session.deleted", (event) => setFork(event.properties.info.id, undefined)),
  ]
  api.lifecycle.onDispose(() => {
    off.forEach((dispose) => dispose())
    clearInterval(waitTimer)
  })

  const ask = async (sessionID: string, question: string) => {
    const commands = await api.client.command.list().catch(() => undefined)
    if (commands?.data && !commands.data.some((item) => item.name === COMMAND)) {
      api.ui.toast({ variant: "error", title: "/btw", message: MISSING_SERVER, duration: 10000 })
      return
    }
    // The server half answers on the side and cancels the command itself, so
    // the request is expected to come back as an error.
    void api.client.session.command({ sessionID, command: COMMAND, arguments: question }).catch(() => {})
  }

  api.keymap.registerLayer({
    commands: [
      {
        // No slash name: "/btw" itself is the server command, which takes the question as its argument.
        name: ASK_COMMAND,
        title: "Ask a side question",
        desc: "One-shot answer from the session's context without adding to the conversation",
        category: "Session",
        namespace: "palette",
        run() {
          const route = api.route.current
          const sessionID = route.name === "session" ? route.params?.sessionID : undefined
          if (typeof sessionID !== "string") {
            api.ui.toast({ variant: "warning", message: "Open a session first" })
            return
          }
          api.ui.dialog.replace(() => (
            <api.ui.DialogPrompt
              title="/btw"
              placeholder="Ask anything"
              onConfirm={(value) => {
                api.ui.dialog.clear()
                const question = value.trim()
                if (question) void ask(sessionID, question)
              }}
            />
          ))
        },
      },
    ],
  })

  api.slots.register({
    order: 100,
    slots: {
      session_prompt_right(_ctx, props) {
        const count = () => [...pending().values()].filter((parentID) => parentID === props.session_id).length
        return (
          <Show when={count() > 0}>
            <Spinner color={api.theme.current.accent} label={count() > 1 ? `/btw ×${count()}` : "/btw"} />
          </Show>
        )
      },
    },
  })
}

function Spinner(props: { color: unknown; label: string }) {
  const [frame, setFrame] = createSignal(0)
  const timer = setInterval(() => setFrame((value) => (value + 1) % FRAMES.length), 80)
  onCleanup(() => clearInterval(timer))
  return (
    <text fg={props.color as never} flexShrink={0}>
      {FRAMES[frame()]} {props.label}
    </text>
  )
}

export default { id: "btw", tui } satisfies TuiPluginModule
