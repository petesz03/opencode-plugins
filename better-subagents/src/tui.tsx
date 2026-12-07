/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { SubagentInfoDialog } from "./tui/info.tsx"
import { SubagentSetDialog } from "./tui/set.tsx"

const tui: TuiPlugin = async (api) => {
  api.keymap.registerLayer({
    commands: [
      {
        name: "subagents.info",
        title: "Subagent info",
        desc: "Track the subagents spawned in this session",
        slashName: "subagent-info",
        slashAliases: ["subagents"],
        category: "Agent",
        namespace: "palette",
        run() {
          // The host draws the dialog frame around whatever this renders; the dialog picks its own width.
          api.ui.dialog.replace(() => <SubagentInfoDialog api={api} />)
        },
      },
      {
        name: "subagents.set",
        title: "Subagent configs",
        desc: "Create, edit, delete and choose subagent configs",
        slashName: "subagent-set",
        slashAliases: ["subagent-config"],
        category: "Agent",
        namespace: "palette",
        run() {
          api.ui.dialog.replace(() => <SubagentSetDialog api={api} />)
          api.ui.dialog.setSize("large")
        },
      },
    ],
  })
}

export default { id: "better-subagents", tui } satisfies TuiPluginModule
