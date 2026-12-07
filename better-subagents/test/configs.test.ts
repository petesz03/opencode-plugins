import { expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { loadSubagents } from "../src/config.ts"
import {
  addSubagent,
  cleanConfigName,
  configNameProblem,
  createConfig,
  deleteConfig,
  formatConfig,
  freeName,
  listConfigs,
  readActive,
  readConfig,
  removeSubagent,
  renameConfig,
  renameSubagent,
  setField,
  subagentNameProblem,
  subagentNames,
  variantOf,
  writeActive,
  writeConfig,
} from "../src/configs.ts"

async function tmp() {
  return path.join(await mkdtemp(path.join(os.tmpdir(), "better-subagents-")), "subagents")
}

const TEAM = {
  $schema: "x",
  lead: { definition: "Lead.", delegate: ["writer", "explore"], custom: { keep: [1, 2] } },
  writer: { definition: "Write.", delegate: ["lead"], thinking: "high" },
}

test("config and subagent names are checked before they become files and keys", () => {
  expect(cleanConfigName("  review team.json ")).toBe("review team")
  for (const name of ["team", "review team", "v2.1_final-b"]) expect(configNameProblem(name)).toBeUndefined()
  for (const name of ["", ".hidden", "a/b", "../up", "trailing.", "x".repeat(65)]) expect(configNameProblem(name)).toBeString()
  for (const name of ["writer", "code-reviewer_2"]) expect(subagentNameProblem(name)).toBeUndefined()
  for (const name of ["", "$schema", "two words", "-x", "a/b"]) expect(subagentNameProblem(name)).toBeString()
})

test("configs are created, copied, renamed and deleted as files", async () => {
  const dir = await tmp()
  expect(await listConfigs(dir)).toEqual([]) // also creates the folder

  await createConfig(dir, "team")
  expect(await readConfig(dir, "team")).toEqual({})
  await writeConfig(dir, "team", TEAM)
  await createConfig(dir, "review", "team")
  expect(await readConfig(dir, "review")).toEqual(TEAM)
  expect(createConfig(dir, "team")).rejects.toThrow("already exists")

  await writeFile(path.join(dir, "broken.json"), "{ nope")
  await writeFile(path.join(dir, "list.json"), "[]")
  const list = await listConfigs(dir)
  expect(list.map((config) => config.name)).toEqual(["broken", "list", "review", "team"])
  expect(list[0]!.error).toBeString()
  expect(list[1]!.error).toContain("top level")
  expect(list[3]).toEqual({ name: "team", subagents: ["lead", "writer"] })

  expect(renameConfig(dir, "review", "team")).rejects.toThrow("already exists")
  await renameConfig(dir, "review", "audit")
  await deleteConfig(dir, "broken")
  await deleteConfig(dir, "list")
  expect((await listConfigs(dir)).map((config) => config.name)).toEqual(["audit", "team"])
})

test("the config in use follows renames and is cleared when it is deleted", async () => {
  const dir = await tmp()
  await writeConfig(dir, "team", TEAM)
  await createConfig(dir, "review", "team")
  expect(await readActive(dir)).toBeUndefined()

  await writeActive(dir, "review")
  expect(await readActive(dir)).toBe("review")
  await renameConfig(dir, "review", "audit")
  expect(await readActive(dir)).toBe("audit")
  await renameConfig(dir, "team", "main") // not the one in use
  expect(await readActive(dir)).toBe("audit")
  await deleteConfig(dir, "audit")
  expect(await readActive(dir)).toBeUndefined()

  await writeActive(dir, "main")
  await writeActive(dir, undefined)
  expect(await readActive(dir)).toBeUndefined()
})

test("only the config in use is loaded; without one, or with a missing one, all are", async () => {
  const dir = await tmp()
  await writeConfig(dir, "a", { one: { definition: "One." } })
  await writeConfig(dir, "b", { two: { definition: "Two." } })

  let loaded = await loadSubagents(dir)
  expect(Object.keys(loaded.subagents)).toEqual(["one", "two"])
  expect(loaded.active).toBeUndefined()

  await writeActive(dir, "b")
  loaded = await loadSubagents(dir)
  expect(Object.keys(loaded.subagents)).toEqual(["two"])
  expect(loaded.active).toBe("b")
  expect(loaded.warnings).toEqual([])

  await writeActive(dir, "gone")
  loaded = await loadSubagents(dir)
  expect(Object.keys(loaded.subagents)).toEqual(["one", "two"])
  expect(loaded.active).toBeUndefined()
  expect(loaded.warnings.join()).toContain('"gone"')
})

test("files are written the way they are written by hand, keeping what the editor does not know", async () => {
  expect(formatConfig(TEAM)).toBe(`{
  "$schema": "x",
  "lead": {
    "definition": "Lead.",
    "delegate": ["writer", "explore"],
    "custom": {
      "keep": [1, 2]
    }
  },
  "writer": {
    "definition": "Write.",
    "delegate": ["lead"],
    "thinking": "high"
  }
}
`)
  expect(formatConfig({ a: { delegate: [], nested: [{ x: 1 }], empty: {} } })).toBe(`{
  "a": {
    "delegate": [],
    "nested": [
      {
        "x": 1
      }
    ],
    "empty": {}
  }
}
`)
  const dir = await tmp()
  await writeConfig(dir, "team", setField(TEAM, "lead", "model", "p/m"))
  const text = await readFile(path.join(dir, "team.json"), "utf8")
  expect(JSON.parse(text)).toEqual({ ...TEAM, lead: { ...TEAM.lead, model: "p/m" } })
  expect((await listConfigs(dir))[0]!.subagents).toEqual(["lead", "writer"]) // "$schema" is not a subagent
})

test("fields are set and removed without touching the rest", () => {
  expect(subagentNames(TEAM)).toEqual(["lead", "writer"])
  const next = setField(TEAM, "lead", "steps", 5)
  expect(next.lead).toEqual({ ...TEAM.lead, steps: 5 })
  expect(TEAM.lead).not.toHaveProperty("steps") // the original is not mutated
  expect(setField(next, "lead", "steps", undefined).lead).toEqual(TEAM.lead)

  // "thinking" is an alias: writing the variant replaces it rather than leaving two answers
  expect(variantOf(TEAM.writer)).toBe("high")
  const variant = setField(TEAM, "writer", "variant", "low").writer as Record<string, unknown>
  expect(variant).toEqual({ definition: "Write.", delegate: ["lead"], variant: "low" })
  expect(variantOf(setField(TEAM, "writer", "variant", undefined).writer as Record<string, unknown>)).toBeUndefined()
})

test("subagents are added, copied, renamed and removed, and delegate lists follow", () => {
  const added = addSubagent(TEAM, "reviewer")
  expect(Object.keys(added)).toEqual(["$schema", "lead", "writer", "reviewer"])
  expect(added.reviewer).toEqual({ definition: "", delegate: [] })

  // a copy goes right after the original and shares nothing with it
  const copied = addSubagent(TEAM, "lead-copy", TEAM.lead, "lead")
  expect(Object.keys(copied)).toEqual(["$schema", "lead", "lead-copy", "writer"])
  expect(copied["lead-copy"]).toEqual(TEAM.lead)
  expect((copied["lead-copy"] as typeof TEAM.lead).delegate).not.toBe(TEAM.lead.delegate)

  const renamed = renameSubagent(TEAM, "writer", "author")
  expect(Object.keys(renamed)).toEqual(["$schema", "lead", "author"]) // keeps its place
  expect((renamed.lead as typeof TEAM.lead).delegate).toEqual(["author", "explore"])
  expect(renamed.$schema).toBe("x")

  const removed = removeSubagent(TEAM, "writer")
  expect(Object.keys(removed)).toEqual(["$schema", "lead"])
  expect((removed.lead as typeof TEAM.lead).delegate).toEqual(["explore"])

  expect(freeName("writer", ["lead", "writer"])).toBe("writer-copy")
  expect(freeName("writer", ["writer", "writer-copy", "writer-copy-2"])).toBe("writer-copy-3")
})
