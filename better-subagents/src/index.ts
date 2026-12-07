import type { Plugin } from "@opencode-ai/plugin"
import { applySubagents } from "./agents.ts"
import { createCompactionWatcher } from "./compaction.ts"
import { loadSubagents, resolveSubagentsDir, type SubagentDefinition } from "./config.ts"

export const BetterSubagents: Plugin = async ({ client, directory }) => {
  const log = (level: "info" | "warn", message: string) =>
    client.app.log({ body: { service: "better-subagents", level, message } }).catch(() => {})

  // Problems found while loading, shown once as a toast when the TUI is up.
  let pending: string[] = []
  let subagents: Record<string, SubagentDefinition> = {}

  const watchCompaction = createCompactionWatcher({
    limit: (agent) => {
      const def = subagents[agent]
      return def && !def.disabled ? def.compact_token_limit : undefined
    },
    compact: ({ sessionID, agent, providerID, modelID, tokens, limit }) => {
      void log("info", `compacting session ${sessionID} (${agent}): ${tokens} tokens >= compact_token_limit ${limit}`)
      // `auto` is accepted by the server but missing from the v1 SDK type: it
      // makes opencode continue the task after compacting.
      return client.session.summarize({
        path: { id: sessionID },
        body: { providerID, modelID, auto: true } as { providerID: string; modelID: string },
      })
    },
  })

  return {
    async event({ event }) {
      await watchCompaction(event)
      if (pending.length === 0) return
      const warnings = pending
      pending = []
      const more = warnings.length > 1 ? ` (+${warnings.length - 1} more, see the opencode log)` : ""
      await client.tui
        .showToast({ body: { title: "better-subagents", message: warnings[0] + more, variant: "warning" } })
        .catch(() => {})
    },
    async config(config) {
      const dir = resolveSubagentsDir(directory)
      let warnings: string[]
      let active: string | undefined
      try {
        const loaded = await loadSubagents(dir)
        subagents = loaded.subagents
        active = loaded.active
        warnings = [...loaded.warnings, ...applySubagents(config, loaded.subagents)]
      } catch (error) {
        warnings = [`could not load ${dir}: ${error instanceof Error ? error.message : String(error)}`]
      }
      void log("info", `loaded ${Object.keys(subagents).length} subagent(s) from ${dir}${active ? ` (config "${active}")` : ""}`)
      for (const warning of warnings) void log("warn", warning)
      pending = warnings
    },
  }
}

export default BetterSubagents
