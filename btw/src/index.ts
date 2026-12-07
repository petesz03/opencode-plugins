import type { Plugin } from "@opencode-ai/plugin"
import { ASK_COMMAND, BtwHandled, COMMAND, createBtw, type BtwClient } from "./btw.ts"

// opencode calls every export of a server plugin module as a plugin, so this
// module exports nothing else.
const Btw: Plugin = async ({ client }) => {
  const log = (message: string) =>
    client.app.log({ body: { service: "btw", level: "info", message } }).catch(() => {})
  const btw = createBtw({ client: client as unknown as BtwClient, log: (message) => void log(message) })

  // `tui.executeCommand` only passes on opencode's built-in commands; a published
  // event reaches a plugin's command. The SDK types list the built-in names only.
  const askInTui = () =>
    client.tui
      .publish({ body: { type: "tui.command.execute", properties: { command: ASK_COMMAND as never } } })
      .catch(() => {})

  return {
    // A server command is what makes the prompt offer "/btw" with room for
    // arguments and send "/btw question" here instead of to the model.
    async config(config) {
      config.command ??= {}
      config.command[COMMAND] ??= {
        description: "Ask a side question without adding to the conversation",
        template: "$ARGUMENTS",
      }
    },

    async "command.execute.before"(input) {
      if (input.command !== COMMAND) return
      const question = input.arguments.trim()
      if (question) void btw.ask(input.sessionID, question)
      else void askInTui()
      throw new BtwHandled()
    },

    async "tool.execute.before"(input) {
      btw.guard(input.sessionID)
    },
  }
}

export default Btw
