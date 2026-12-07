import type { Config } from "@opencode-ai/plugin"
import type { SubagentDefinition } from "./config.ts"

type AgentConfig = NonNullable<Config["agent"]>[string] & {}

/** Agents opencode ships that can be delegated to without being defined anywhere. */
const BUILTIN_SUBAGENTS = ["general", "explore"]

/**
 * `permission.task` for an agent: deny every subagent, then allow the listed
 * ones (opencode applies the last matching rule).
 */
export function taskPermission(delegate: string[]): "deny" | Record<string, "allow" | "deny"> {
  if (delegate.length === 0) return "deny"
  const rules: Record<string, "allow" | "deny"> = { "*": "deny" }
  for (const name of delegate) rules[name] = "allow"
  return rules
}

export function toAgentConfig(def: SubagentDefinition): AgentConfig {
  const agent: Record<string, unknown> = {
    description: def.description,
    prompt: def.definition,
    mode: def.mode,
    permission: { task: taskPermission(def.delegate) },
  }
  if (def.model) agent.model = def.model
  if (def.variant) agent.variant = def.variant
  if (def.temperature !== undefined) agent.temperature = def.temperature
  if (def.steps !== undefined) agent.steps = def.steps
  if (def.color) agent.color = def.color
  // opencode's `hidden` drops the agent from the Tab picker and @ list, not from the task tool.
  if (def.show_in_menu !== undefined) agent.hidden = !def.show_in_menu
  return agent as AgentConfig
}

/**
 * How deep sessions can nest when every `delegate` chain is followed: the
 * most agents on any chain that starts with an agent usable as a subagent.
 * A `primary` agent only ever runs as the main session, so it starts at 0.
 */
export function delegationDepth(subagents: Record<string, SubagentDefinition>): number {
  const longest = (name: string, seen: Set<string>): number => {
    const def = subagents[name]
    // An agent defined elsewhere (or built in) still occupies a level, but we can't see past it.
    if (!def || def.disabled) return 1
    let below = 0
    for (const target of def.delegate) {
      if (seen.has(target) || subagents[target]?.disabled) continue
      below = Math.max(below, longest(target, new Set(seen).add(target)))
    }
    return 1 + below
  }
  let depth = 0
  for (const [name, def] of Object.entries(subagents)) {
    if (def.disabled) continue
    const chain = longest(name, new Set([name]))
    depth = Math.max(depth, def.mode === "primary" ? chain - 1 : chain)
  }
  return depth
}

/**
 * Register the subagents in the opencode config (mutates it). A subagent with
 * the same name as an existing agent is layered on top of it. Returns warnings.
 */
export function applySubagents(config: Config, subagents: Record<string, SubagentDefinition>): string[] {
  const warnings: string[] = []
  const agents = (config.agent ??= {}) as Record<string, AgentConfig | undefined>

  const enabled = Object.entries(subagents).filter(([, def]) => !def.disabled)
  for (const [name, def] of enabled) {
    const existing = agents[name]
    const next = toAgentConfig(def)
    agents[name] = {
      ...existing,
      ...next,
      permission: {
        ...(typeof existing?.permission === "object" ? existing.permission : {}),
        ...(next.permission as object),
      },
    } as AgentConfig
  }

  for (const [name, def] of enabled) {
    for (const target of def.delegate) {
      const agent = agents[target]
      if (target === name) warnings.push(`${def.source}: "${name}" delegates to itself`)
      else if (subagents[target]?.disabled) warnings.push(`${def.source}: "${name}" delegates to disabled subagent "${target}"`)
      else if (!agent && !BUILTIN_SUBAGENTS.includes(target))
        warnings.push(`${def.source}: "${name}" delegates to unknown subagent "${target}"`)
      else if (agent?.mode === "primary")
        warnings.push(`${def.source}: "${name}" delegates to "${target}", which is a primary agent and cannot be delegated to`)
    }
  }

  // opencode stops subagents from launching subagents unless `subagent_depth`
  // allows it (default 1), which would silently break every nested `delegate`.
  const needed = delegationDepth(subagents)
  const depthConfig = config as { subagent_depth?: number }
  if (needed > 1) {
    if (depthConfig.subagent_depth === undefined) depthConfig.subagent_depth = needed
    else if (depthConfig.subagent_depth < needed)
      warnings.push(
        `"subagent_depth" is ${depthConfig.subagent_depth} in your opencode config, but the delegate chains defined here nest ${needed} deep; deeper delegations will be refused`,
      )
  }
  return warnings
}
