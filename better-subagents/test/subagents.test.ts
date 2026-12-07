import { expect, test } from "bun:test"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { applySubagents, delegationDepth, taskPermission } from "../src/agents.ts"
import { loadSubagents, parseDefinition, resolveSubagentsDir } from "../src/config.ts"

async function tmp() {
  return mkdtemp(path.join(os.tmpdir(), "better-subagents-"))
}

test("resolves to the local .opencode folder when present, else the global config", async () => {
  const project = await tmp()
  const env = { XDG_CONFIG_HOME: "/cfg" }
  expect(resolveSubagentsDir(project, env)).toBe("/cfg/opencode/subagents")
  await mkdir(path.join(project, ".opencode"))
  expect(resolveSubagentsDir(project, env)).toBe(path.join(project, ".opencode", "subagents"))
})

test("creates the folder and loads definitions from every json file", async () => {
  const dir = path.join(await tmp(), ".opencode", "subagents")
  expect((await loadSubagents(dir)).subagents).toEqual({})

  await writeFile(
    path.join(dir, "a.json"),
    JSON.stringify({
      $schema: "x",
      lead: { definition: "You lead.\nMore.", delegate: ["coder", "coder"], model: "p/m", thinking: "high" },
      broken: { delegate: [] },
    }),
  )
  await writeFile(path.join(dir, "b.json"), JSON.stringify({ coder: { definition: "You code.", bogus: 1 } }))
  await writeFile(path.join(dir, "c.json"), "{ not json")

  const { subagents, warnings } = await loadSubagents(dir)
  expect(Object.keys(subagents)).toEqual(["lead", "coder"])
  expect(subagents.lead).toMatchObject({
    delegate: ["coder"],
    model: "p/m",
    variant: "high",
    description: "You lead.",
    mode: "subagent",
  })
  expect(warnings.length).toBe(3) // broken entry, unknown key, unparsable file
})

test("delegate list becomes task permissions", () => {
  expect(taskPermission([])).toBe("deny")
  expect(taskPermission(["a", "b"])).toEqual({ "*": "deny", a: "allow", b: "allow" })
})

test("applies subagents onto the opencode config", async () => {
  const dir = path.join(await tmp(), "subagents")
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, "a.json"),
    JSON.stringify({
      lead: { definition: "Lead.", delegate: ["coder", "ghost", "explore"], variant: "high" },
      coder: { definition: "Code.", model: "p/m", show_in_menu: false },
      shown: { definition: "Shown.", show_in_menu: true },
      off: { definition: "Off.", disabled: true },
    }),
  )
  const config: any = { agent: { coder: { temperature: 0.2, permission: { edit: "ask" } } } }
  const warnings = applySubagents(config, (await loadSubagents(dir)).subagents)

  expect(config.agent.lead).toEqual({
    description: "Lead.",
    prompt: "Lead.",
    mode: "subagent",
    variant: "high",
    permission: { task: { "*": "deny", coder: "allow", ghost: "allow", explore: "allow" } },
  })
  expect(config.agent.coder).toMatchObject({
    temperature: 0.2,
    model: "p/m",
    hidden: true,
    permission: { edit: "ask", task: "deny" },
  })
  expect(config.agent.shown.hidden).toBe(false)
  expect("hidden" in config.agent.lead).toBe(false)
  expect(config.agent.off).toBeUndefined()
  expect(warnings).toEqual([`a.json: "lead" delegates to unknown subagent "ghost"`])
})

function defs(graph: Record<string, { delegate?: string[]; mode?: string; disabled?: boolean }>) {
  const warnings: string[] = []
  return Object.fromEntries(
    Object.entries(graph).map(([name, def]) => [name, parseDefinition(name, { definition: "x", ...def }, "t.json", warnings)!]),
  )
}

test("delegation depth is the longest chain of agents", () => {
  expect(delegationDepth(defs({ a: {}, b: {} }))).toBe(1)
  expect(delegationDepth(defs({ lead: { delegate: ["writer"] }, writer: { delegate: ["researcher"] }, researcher: {} }))).toBe(3)
  // a primary agent is always the main session, so its chain is one level shorter
  expect(
    delegationDepth(defs({ lead: { delegate: ["writer"], mode: "primary" }, writer: { delegate: ["researcher"] }, researcher: {} })),
  ).toBe(2)
  // cycles end where they would repeat; unknown and disabled targets do not extend a chain
  expect(delegationDepth(defs({ a: { delegate: ["b"] }, b: { delegate: ["a", "explore"] } }))).toBe(3)
  expect(delegationDepth(defs({ a: { delegate: ["b"] }, b: { disabled: true, delegate: ["a"] } }))).toBe(1)
})

test("raises subagent_depth for nested delegation unless the user set it", () => {
  const nested = defs({ lead: { delegate: ["writer"] }, writer: { delegate: ["researcher"] }, researcher: {} })
  const unset: any = {}
  expect(applySubagents(unset, nested)).toEqual([])
  expect(unset.subagent_depth).toBe(3)

  const low: any = { subagent_depth: 2 }
  expect(applySubagents(low, nested).join()).toContain('"subagent_depth" is 2')
  expect(low.subagent_depth).toBe(2)

  const flat: any = {}
  applySubagents(flat, defs({ a: {}, b: {} }))
  expect(flat.subagent_depth).toBeUndefined()
})
