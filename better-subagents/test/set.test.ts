import { expect, test } from "bun:test"
import {
  choicesFor,
  FIELD_HELP,
  fieldKind,
  fieldRows,
  FIELDS,
  modelLabel,
  modelOptions,
  modelString,
  parseColor,
  parseModel,
  parseModelState,
  parsePositiveInteger,
  parseTemperature,
  parseTokenCount,
  preview,
  stepChoice,
  subagentSummary,
  variantsFor,
} from "../src/tui/set-model.ts"

function model(name: string, extra: Record<string, unknown> = {}) {
  return { id: name, name, cost: { input: 1, output: 1 }, status: "active", release_date: "2026-01-01", ...extra }
}

const PROVIDERS: any[] = [
  {
    id: "zeta",
    name: "Zeta",
    models: {
      old: model("Old One", { release_date: "2024-05-01" }),
      new: model("New One", { release_date: "2026-03-01", variants: { low: {}, high: {} } }),
      gone: model("Gone", { status: "deprecated" }),
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    models: {
      paid: model("Paid", { release_date: "2026-06-01" }),
      "big-pickle": model("Big Pickle", { cost: { input: 0, output: 0 }, release_date: "2025-01-01" }),
      "tiny-nano": model("Tiny Nano", { cost: { input: 0, output: 0 } }),
    },
  },
  { id: "acme", name: "Acme", models: { a: model("Alpha") } },
]

test("models are parsed, named and asked for their variants", () => {
  expect(parseModel("opencode/big-pickle")).toEqual({ providerID: "opencode", modelID: "big-pickle" })
  expect(parseModel("openrouter/vendor/model")).toEqual({ providerID: "openrouter", modelID: "vendor/model" })
  for (const bad of ["nomodel", "/x", "x/", undefined, 3]) expect(parseModel(bad)).toBeUndefined()
  expect(modelString({ providerID: "a", modelID: "b/c" })).toBe("a/b/c")

  expect(modelLabel("opencode/big-pickle", PROVIDERS)).toBe("Big Pickle")
  expect(modelLabel("other/unknown", PROVIDERS)).toBe("other/unknown") // not connected: show what the file says
  expect(modelLabel(undefined, PROVIDERS)).toBeUndefined()
  expect(variantsFor("zeta/new", PROVIDERS)).toEqual(["low", "high"])
  expect(variantsFor("zeta/old", PROVIDERS)).toEqual([])
  expect(variantsFor("other/unknown", PROVIDERS)).toEqual([])
})

test("the model list is laid out like opencode's picker", () => {
  const options = modelOptions(PROVIDERS)
  expect(options.map((option) => `${option.category}: ${option.title}${option.footer ? ` (${option.footer})` : ""}`)).toEqual([
    // opencode first with its free models ahead, then providers by name, each newest first
    "OpenCode: Big Pickle (Free)",
    "OpenCode: Paid",
    "Acme: Alpha",
    "Zeta: New One",
    "Zeta: Old One",
  ])
  // neither deprecated models nor the ones opencode itself hides are offered
  expect(options.some((option) => option.title === "Gone" || option.title === "Tiny Nano")).toBe(false)

  const pinned = modelOptions(
    PROVIDERS,
    [{ providerID: "zeta", modelID: "old" }],
    [
      { providerID: "zeta", modelID: "old" },
      { providerID: "acme", modelID: "a" },
      { providerID: "nope", modelID: "x" },
    ],
  )
  expect(pinned.slice(0, 2).map((option) => `${option.category}: ${option.title} · ${option.description}`)).toEqual([
    "Favorites: Old One · Zeta",
    "Recent: Alpha · Acme", // a favourite is not repeated under Recent, an unknown model is dropped
  ])
  // and each model is listed once
  expect(pinned.filter((option) => option.title === "Old One").length).toBe(1)
  expect(pinned.length).toBe(options.length)
})

test("opencode's model state file is read defensively", () => {
  expect(parseModelState({ favorite: [{ providerID: "a", modelID: "b" }, { nope: 1 }, "x"], recent: "bad" })).toEqual({
    favorites: [{ providerID: "a", modelID: "b" }],
    recent: [],
  })
  expect(parseModelState(null)).toEqual({ favorites: [], recent: [] })
})

test("typed values are parsed strictly", () => {
  expect(parseTokenCount("50000")).toBe(50_000)
  expect(parseTokenCount(" 50k ")).toBe(50_000)
  expect(parseTokenCount("1.5M")).toBe(1_500_000)
  expect(parseTokenCount("50,000")).toBe(50_000)
  for (const bad of ["", "abc", "0", "-5", "5x", "k"]) expect(parseTokenCount(bad)).toBeUndefined()

  expect(parsePositiveInteger("12")).toBe(12)
  for (const bad of ["0", "1.5", "-1", "ten", ""]) expect(parsePositiveInteger(bad)).toBeUndefined()

  expect(parseTemperature("0")).toBe(0)
  expect(parseTemperature("0.7")).toBe(0.7)
  for (const bad of ["", "hot", "-1", "2.5"]) expect(parseTemperature(bad)).toBeUndefined()

  expect(parseColor("#FF8800")).toBe("#ff8800")
  expect(parseColor("#f80")).toBe("#f80")
  expect(parseColor("accent")).toBe("accent")
  for (const bad of ["ff8800", "#ff88", "blue", ""]) expect(parseColor(bad)).toBeUndefined()

  expect(preview("  two\n  lines   here ", 40)).toBe("two lines here")
  expect(preview("a long sentence that will not fit", 12)).toBe("a long sent…")
})

test("a subagent's rows show every parameter with its value or what applies without one", () => {
  const blank = fieldRows("reviewer", { definition: "", delegate: [] }, PROVIDERS)
  expect(Object.fromEntries(blank.map((row) => [row.field, row.value]))).toEqual({
    name: "reviewer",
    description: "first line of the definition",
    definition: "required",
    model: "same as the calling session",
    variant: "default",
    temperature: "default",
    delegate: "nobody",
    mode: "subagent",
    show_in_menu: "yes",
    steps: "no limit",
    compact_token_limit: "the model's context window",
    color: "default",
    disabled: "yes",
  })
  // only the name is the file's own; the missing definition is flagged
  expect(blank.filter((row) => row.set).map((row) => row.field)).toEqual(["name"])
  expect(blank.filter((row) => row.problem).map((row) => row.field)).toEqual(["definition"])

  const full = fieldRows(
    "lead",
    {
      definition: "You lead.\nDelegate everything.",
      description: "Coordinates",
      delegate: ["writer", "explore"],
      model: "zeta/new",
      thinking: "high",
      temperature: 0.2,
      mode: "all",
      show_in_menu: false,
      steps: 12,
      compact_token_limit: 50_000,
      color: "#ff8800",
      disabled: true,
    },
    PROVIDERS,
  )
  expect(Object.fromEntries(full.map((row) => [row.field, row.note ? `${row.value} (${row.note})` : row.value]))).toEqual({
    name: "lead",
    description: "Coordinates",
    definition: "You lead. Delegate everything.",
    model: "New One",
    variant: "high",
    temperature: "0.2",
    delegate: "writer, explore",
    mode: "all (launched or selected as main)",
    show_in_menu: "no (can still be delegated to)",
    steps: "12",
    compact_token_limit: "50k tokens",
    color: "#ff8800",
    disabled: "no (kept in the file, not loaded)",
  })
  expect(full.every((row) => row.set && !row.problem)).toBe(true)
  // grouped, in a fixed order, each with help, and a long value does not grow without bound
  expect([...new Set(full.map((row) => row.category))]).toEqual(["Subagent", "Model", "Delegation", "Limits", "Appearance"])
  expect(full.map((row) => row.field)).toEqual([...FIELDS])
  for (const field of FIELDS) expect(FIELD_HELP[field]).toBeString()
  const long = fieldRows("x", { definition: "word ".repeat(100) }, PROVIDERS)
  for (const row of long) expect(row.value.length).toBeLessThanOrEqual(120)
})

test("each parameter is changed in the way that suits it", () => {
  const known = { definition: "x", model: "zeta/new" }
  const kinds = (agent: Record<string, unknown>) => Object.fromEntries(FIELDS.map((field) => [field, fieldKind(field, agent, PROVIDERS)]))
  expect(kinds(known)).toEqual({
    name: "text",
    description: "text",
    definition: "editor",
    model: "model",
    variant: "choice",
    temperature: "text",
    delegate: "chips",
    mode: "choice",
    show_in_menu: "toggle",
    steps: "text",
    compact_token_limit: "text",
    color: "choice",
    disabled: "toggle",
  })
  // which variants exist is not known for the session's model, or one opencode does not know: typed instead
  expect(kinds({ definition: "x" }).variant).toBe("text")
  expect(kinds({ definition: "x", model: "other/unknown" }).variant).toBe("text")

  expect(choicesFor("mode", known, PROVIDERS)).toEqual(["subagent", "primary", "all"])
  expect(choicesFor("variant", known, PROVIDERS)).toEqual(["default", "low", "high"])
  // a value the list does not have (typed by hand, left from another model) stays in it
  expect(choicesFor("variant", { ...known, variant: "max" }, PROVIDERS)).toEqual(["default", "low", "high", "max"])
  expect(choicesFor("color", { ...known, color: "#f80" }, PROVIDERS).slice(-2)).toEqual(["info", "#f80"])
  expect(choicesFor("color", known, PROVIDERS)[0]).toBe("default")

  expect(stepChoice("mode", known, PROVIDERS, 1)).toBe("primary")
  expect(stepChoice("mode", known, PROVIDERS, -1)).toBe("all") // wraps around
  expect(stepChoice("variant", { ...known, thinking: "high" }, PROVIDERS, 1)).toBe("default")
  expect(stepChoice("color", { ...known, color: "primary" }, PROVIDERS, -1)).toBe("default")
})

test("a subagent is summed up by its model, or by what stops it loading", () => {
  expect(subagentSummary({ definition: "x", model: "zeta/new", variant: "high" }, PROVIDERS)).toBe("New One · high")
  expect(subagentSummary({ definition: "x" }, PROVIDERS)).toBe("session model")
  expect(subagentSummary({ definition: "x", disabled: true }, PROVIDERS)).toBe("disabled")
  expect(subagentSummary({ definition: " " }, PROVIDERS)).toBe("needs a definition")
})
