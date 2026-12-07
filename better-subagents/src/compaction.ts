import type { Event } from "@opencode-ai/sdk"

type Tokens = {
  total?: number
  input: number
  output: number
  cache: { read: number; write: number }
}

/** Context size of a step, computed the same way opencode's own overflow check does. */
export function contextTokens(tokens: Tokens): number {
  return tokens.total || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write
}

export type CompactRequest = { sessionID: string; agent: string; providerID: string; modelID: string; tokens: number; limit: number }

/**
 * Watches assistant steps and asks for a compaction when a session running an
 * agent with `compact_token_limit` goes over it.
 *
 * Only steps that end in tool calls trigger it: the agent is about to keep
 * working, and the session loop picks the compaction up at its next step
 * boundary, then continues the task. A step that ends the run is left alone,
 * so a finished subagent is never woken up again just to compact.
 */
export function createCompactionWatcher(options: {
  limit: (agent: string) => number | undefined
  compact: (request: CompactRequest) => Promise<unknown>
}) {
  const compacting = new Set<string>()
  const seen = new Set<string>()

  return async function onEvent(event: Event): Promise<void> {
    if (event.type === "session.compacted") {
      compacting.delete(event.properties.sessionID)
      return
    }
    if (event.type !== "message.updated") return
    const info = event.properties.info
    if (info.role !== "assistant" || info.summary || info.error || info.finish !== "tool-calls") return

    // v1 messages carry the agent name as `agent` (newer) or `mode` (older).
    const agent = ((info as { agent?: string }).agent ?? info.mode) || ""
    const limit = options.limit(agent)
    if (!limit || seen.has(info.id) || compacting.has(info.sessionID)) return

    const tokens = contextTokens(info.tokens as Tokens)
    if (tokens < limit) return

    seen.add(info.id)
    compacting.add(info.sessionID)
    // Resolves only when the whole run ends (it joins the running loop), so don't await it.
    void options
      .compact({ sessionID: info.sessionID, agent, providerID: info.providerID, modelID: info.modelID, tokens, limit })
      .catch(() => {})
      .finally(() => compacting.delete(info.sessionID))
  }
}
