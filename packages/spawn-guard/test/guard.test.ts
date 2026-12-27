// Run from this package directory: bun test test
// Uses temp files only: never the live quota state, catalog or chain.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, {
  SELFTEST_THROW_MODEL,
  agentDefaultModel,
  catalogFromList,
  chainModels,
  check,
  classifyQuotaError,
  clearQuota,
  createHooks,
  ownerAllowsVariant,
  ownerAsked,
  exhausted,
  isEmptyRules,
  loadRules,
  mergeRules,
  nextModel,
  nextMonthStart,
  parseModel,
  readCatalogFile,
  readState,
  recordQuota,
  topVariant,
  writeCatalogFile,
} from "../index.ts"

const tmpDirs: string[] = []
const tmpDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
// Runs after failed tests too. Only folders made here, by their full path.
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

const EXAMPLE_RULES = loadRules(join(import.meta.dir, "..", "spawn-guard.rules.example.json"))

const CHAIN = {
  primary: "c-large",
  pool: [
    { id: "c-large", model: "provider-c/model-large#max" },
    { id: "d-small", model: "provider-d/model-small#max" },
    { id: "e-old", model: "provider-e/model-old#max" },
    { id: "stateless", model: "provider-direct:model-small" },
  ],
  fallback_order: ["e-old", "d-small", "stateless"],
}

// Shapes like the live /api/model returns. All providers and models are invented.
const CATALOG_LIST = {
  data: [
    { providerID: "provider-c", id: "model-large", variants: [{ id: "max" }] },
    { providerID: "provider-d", id: "model-small", variants: [{ id: "none" }, { id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-e", id: "model-old", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-e", id: "model-glm", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }] },
    { providerID: "provider-e", id: "model-qwen", variants: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
    { providerID: "provider-e", id: "model-tiny", variants: [] },
    { providerID: "provider-e", id: "zeta", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-a", id: "model-small", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-a", id: "model-small-fast", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-b", id: "model-small", variants: [{ id: "high" }, { id: "max" }] },
    { providerID: "provider-f", id: "model-small", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] },
    { providerID: "provider-f", id: "model-fast", variants: [{ id: "max" }] },
    { providerID: "provider-router", id: "model-x1", variants: [{ id: "none" }, { id: "thinking" }] },
    { providerID: "provider-c", id: "model-premium", variants: [{ id: "low" }, { id: "high" }, { id: "xhigh" }, { id: "max" }] },
  ],
}
const CATALOG = catalogFromList(CATALOG_LIST)!

function fixture(windowReading?: unknown) {
  const dir = tmpDir("spawn-guard-test-")
  const chain = join(dir, "model-chain.json")
  writeFileSync(chain, JSON.stringify(CHAIN))
  const windowQuota = join(dir, "window-quota.json")
  if (windowReading) writeFileSync(windowQuota, JSON.stringify(windowReading))
  return {
    dir,
    state: join(dir, "state", "quota.json"),
    chain,
    windowQuotas: { "provider-a": windowQuota },
    windowQuota,
    log: join(dir, "log.jsonl"),
    catalogFile: join(dir, "catalog.json"),
    rules: EXAMPLE_RULES,
  }
}

const NOW = Date.parse("2099-01-10T12:00:00Z")
const COMPARISON = 'Owner (verbatim): "Run model-small at max and high in this comparison."'

describe("catalog", () => {
  test("top variant ordering", () => {
    expect(topVariant(["low", "high", "max"])).toBe("max")
    expect(topVariant(["low", "medium", "high"])).toBe("high")
    expect(topVariant(["low", "medium", "high", "xhigh"])).toBe("xhigh")
    expect(topVariant(["none", "thinking"])).toBe("thinking")
    expect(topVariant([])).toBe("")
  })
  test("file round trip and expiry", () => {
    const f = fixture()
    writeCatalogFile(f.catalogFile, CATALOG, NOW)
    expect(readCatalogFile(f.catalogFile, NOW)?.get("provider-c/model-large")).toEqual(["max"])
    expect(readCatalogFile(f.catalogFile, NOW + 25 * 3600_000)).toBeUndefined()
  })
})

describe("no rules configured: everything is allowed", () => {
  test("no options at all: ordinary providers pass, with or without a catalog entry", () => {
    const f = fixture()
    const bare = { state: f.state, chain: f.chain }
    for (const model of [
      "google/gemini-x",
      "google/gemini-x#low",
      "anthropic/claude-x",
      "anthropic/claude-x#low",
      "opencode/model-x",
      "ollama/llama-x",
      "openrouter/model-x",
      "openrouter/model-x#low",
      "provider-a/model-small-fast#low",
      "provider-b/model-small-flex#low",
      undefined,
      "",
    ]) {
      expect(check(model, "", bare, NOW)).toBeUndefined()
    }
  })
  test("empty rules are empty; {} and [] in a rules file clear a rule", () => {
    expect(isEmptyRules(loadRules(undefined))).toBe(true)
    expect(isEmptyRules(mergeRules({}))).toBe(true)
    const cleared = mergeRules({ modeGatedProviders: {}, standardModels: {}, gatedProviders: [], switches: [] })
    expect(cleared.modeGatedProviders).toEqual({})
    expect(cleared.standardModels).toEqual({})
    const overExample = mergeRules({ ...EXAMPLE_RULES, modeGatedProviders: {}, gatedProviders: [] })
    expect(overExample.modeGatedProviders).toEqual({})
    expect(overExample.gatedProviders).toEqual([])
    expect(overExample.fastProviders).toEqual(EXAMPLE_RULES.fastProviders)
  })
  test("the shipped example rules refuse as described", () => {
    const f = { ...fixture(), catalog: CATALOG }
    expect(check("provider-a/model-small-fast#max", "", f, NOW)?.rule).toBe("gated")
    expect(check("provider-router/model-x1#thinking", "", f, NOW)?.rule).toBe("gated")
    expect(check("provider-b/model-small-flex#max", "", f, NOW)?.rule).toBe("gated")
    expect(check("provider-e/model-old#high", "", f, NOW)?.rule).toBe("effort")
  })
  test("hooks log once that no rules are set", () => {
    const f = fixture()
    createHooks({ log: f.log, state: f.state, chain: f.chain })
    const log = readFileSync(f.log, "utf8")
    expect(log).toContain('"action":"rules-empty"')
    expect(log.split("rules-empty").length - 1).toBe(1)
  })
})

describe("no rules, a missing file, a broken file: nothing is refused, with and without a catalog", () => {
  const MODELS = ["provider-e/model-old#high", "provider-e/model-glm", "provider-d/model-small#low", "provider-a/model-small-fast#low", "unlisted/model-x#low"]
  const dir = tmpDir("spawn-guard-norules-")
  const broken = join(dir, "broken.json")
  writeFileSync(broken, '{ "notCheapProviders": ["provider-c"')
  const cases: Array<[string, string | undefined]> = [["no rules", undefined], ["missing file", join(dir, "none.json")], ["broken file", broken]]
  for (const [name, rules] of cases) {
    for (const withCatalog of [true, false]) {
      test(`plugin: ${name}, ${withCatalog ? "with" : "without"} a catalog`, () => {
        const f = fixture()
        if (withCatalog) writeCatalogFile(f.catalogFile, CATALOG)
        const hooks = createHooks({ log: f.log, state: f.state, chain: f.chain, catalog: f.catalogFile, ...(rules && { rules }) })
        for (const model of MODELS) {
          const event: any = { tool: "subagent", id: model, input: { agent: "general", prompt: "p", model } }
          hooks.before(event)
          expect(event.input).toEqual({ agent: "general", prompt: "p", model })
        }
        expect(hooks.pending.size).toBe(0)
        expect(Boolean(hooks.cache.catalog)).toBe(withCatalog) // the catalog really was there
        expect(readFileSync(f.log, "utf8").split("rules-empty").length - 1).toBe(1)
      })
      test(`cli: ${name}, ${withCatalog ? "with" : "without"} a catalog`, async () => {
        const f = fixture()
        if (withCatalog) writeCatalogFile(f.catalogFile, CATALOG)
        for (const model of MODELS.slice(0, 2)) {
          const p = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), "check", "--model", model], {
            stdin: new Blob(["brief"]), stdout: "pipe", stderr: "pipe",
            env: { ...process.env, SPAWN_GUARD_STATE: f.state, SPAWN_GUARD_CHAIN: f.chain, SPAWN_GUARD_LOG: f.log, SPAWN_GUARD_CATALOG: f.catalogFile, SPAWN_GUARD_RULES: rules ?? "" },
          })
          expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""])
        }
      })
    }
  }
})

describe("partly filled rules files: a missing field switches its own rule off, nothing else", () => {
  const at = (partial: object) => ({ ...fixture(), catalog: CATALOG, rules: mergeRules(partial) })
  test("no notCheapProviders (missing, empty or of the wrong type): no top-variant rule, the other rules hold", () => {
    for (const extra of [{}, { notCheapProviders: [] }, { notCheapProviders: "provider-c" }]) {
      const f = at({ gatedProviders: ["provider-router"], ...extra })
      expect(check("provider-e/model-old#low", "", f, NOW)).toBeUndefined()
      expect(check("provider-router/model-x1#none", "", f, NOW)?.rule).toBe("gated")
    }
  })
  test("one exempt provider named: everyone else is held to the top variant", () => {
    const f = at({ notCheapProviders: ["provider-c"] })
    expect(check("provider-e/model-old#low", "", f, NOW)?.suggestion).toBe("provider-e/model-old#max")
    expect(check("provider-c/model-premium#low", "", f, NOW)).toBeUndefined()
  })
  test("a volume floor alone holds its own models only; models without a floor variant are left alone", () => {
    const floor = at({ volumeFloor: { variant: "high", models: ["provider-d/model-small"] } })
    expect(check("provider-d/model-small#low", "", floor, NOW)?.suggestion).toBe("provider-d/model-small#high")
    expect(check("provider-e/model-old#low", "", floor, NOW)).toBeUndefined()
    const none = at({ volumeFloor: { models: ["provider-d/model-small"] } })
    expect(check("provider-d/model-small#low", "", none, NOW)).toBeUndefined()
    expect(check("provider-d/model-small", "", none, NOW)).toBeUndefined()
  })
  test("a switch without a floor keeps a bare model bare", () => {
    const f = at({ switches: [{ from: "provider-e/model-old", to: "provider-d/model-small" }] })
    writeFileSync(f.chain, JSON.stringify({ primary: "d", pool: [{ id: "d", model: "provider-d/model-small" }] }))
    recordQuota(f.state, { provider: "provider-e", until: NOW + 3600_000, reason: "t" }, "t", NOW)
    expect(check("provider-e/model-old", "", f, NOW)?.switchTo).toBe("provider-d/model-small")
    expect(check("provider-e/model-old#low", "", f, NOW)?.switchTo).toBe("provider-d/model-small#low")
  })
})

describe("effort: cheap models at their top variant (example rules + catalog)", () => {
  const f = { ...fixture(), catalog: CATALOG }
  const denied: Array<[string, string]> = [
    ["provider-d/model-small", "provider-d/model-small#high"], // volume model: floor #high
    ["provider-d/model-small#low", "provider-d/model-small#high"],
    ["provider-d/model-small#none", "provider-d/model-small#high"],
    ["provider-a/model-small#low", "provider-a/model-small#high"],
    ["provider-b/model-small#low", "provider-b/model-small#high"],
    ["provider-e/model-old#high", "provider-e/model-old#max"],
    ["provider-e/model-glm", "provider-e/model-glm#high"],
    ["provider-e/model-glm#max", "provider-e/model-glm#high"],
    ["provider-e/model-qwen#high", "provider-e/model-qwen#xhigh"],
    ["provider-f/model-small", "provider-f/model-small#max"], // every provider but the configured not-cheap ones
  ]
  for (const [model, fixed] of denied) {
    test(`deny ${model}`, () => {
      const v = check(model, "", f, NOW)
      expect(v?.rule).toBe("effort")
      expect(v?.suggestion).toBe(fixed)
      expect(v?.message).toContain(`"${fixed}"`)
    })
  }
  test("allowed: top variants, no-variant models bare, not-cheap providers", () => {
    for (const model of [
      "provider-c/model-large#max",
      "provider-c/model-large",
      "provider-d/model-small#max",
      "provider-d/model-small#high",
      "provider-a/model-small#high",
      "provider-a/model-small#max",
      "provider-b/model-small#high",
      "provider-e/model-glm#high",
      "provider-e/model-qwen#xhigh",
      "provider-e/model-tiny",
      "provider-c/model-premium#high",
      "provider-c/model-premium#max",
      undefined,
      "",
    ]) {
      expect(check(model, "", f, NOW)).toBeUndefined()
    }
  })
  test("with a catalog but empty rules, the top-variant rule is off for every provider", () => {
    const g = { ...fixture(), catalog: CATALOG }
    delete (g as any).rules
    for (const m of CATALOG_LIST.data) {
      for (const variant of ["", "#none", "#low", "#medium", "#high", "#max"]) {
        expect(check(`${m.providerID}/${m.id}${variant}`, "", g, NOW)).toBeUndefined()
      }
    }
  })
  test("no catalog: the effort rule stays off (gated still applies)", () => {
    const g = fixture()
    expect(check("provider-e/model-old#high", "", g, NOW)).toBeUndefined()
    expect(check("provider-e/model-glm", "", g, NOW)).toBeUndefined()
    expect(check("provider-a/model-small-fast#max", "", g, NOW)?.rule).toBe("gated")
  })
})

describe("comparison arms: a lower variant needs an owner line naming variant + family", () => {
  const f = { ...fixture(), catalog: CATALOG }
  test("comparison model-small #high passes on the volume routes named in the line", () => {
    expect(check("provider-d/model-small#high", `Comparison arm 2.\n${COMPARISON}`, f, NOW)).toBeUndefined()
    expect(check("provider-a/model-small#high", COMPARISON, f, NOW)).toBeUndefined()
    expect(check("provider-e/model-old#high", `- ${COMPARISON}`, f, NOW)).toBeUndefined()
  })
  test("volume routes at #high pass without a line; other models at #high still need one", () => {
    expect(check("provider-d/model-small#high", "Example brief", f, NOW)).toBeUndefined()
    expect(check("provider-a/model-small#high", "", f, NOW)).toBeUndefined()
    expect(check("provider-e/model-old#high", "Example brief", f, NOW)?.rule).toBe("effort")
    expect(check("provider-f/model-small#high", "", f, NOW)?.rule).toBe("effort")
  })
  test("the line must name the family and the exact variant, and be anchored", () => {
    expect(check("provider-e/zeta#high", COMPARISON, f, NOW)?.rule).toBe("effort") // family zeta not named
    expect(check("provider-e/model-old#low", COMPARISON, f, NOW)?.rule).toBe("effort") // variant low not named
    expect(check("provider-e/model-old#high", `Orchestrator: per ${COMPARISON}`, f, NOW)?.rule).toBe("effort")
    expect(ownerAllowsVariant(parseModel("provider-d/model-small#high")!, 'Owner (verbatim): "model-small at xhigh"')).toBe(false)
  })
  test("-fast stays denied in a comparison", () => {
    const v = check("provider-a/model-small-fast#high", COMPARISON, f, NOW)
    expect(v?.rule).toBe("gated")
    expect(v?.suggestion).toBe("provider-a/model-small#high")
  })
  test("bare is never a named variant", () => {
    expect(check("provider-d/model-small", COMPARISON, f, NOW)?.rule).toBe("effort")
  })
})

describe("gated: owner (verbatim) line at the start, model named inside the quote", () => {
  const f = { ...fixture(), catalog: CATALOG }
  test("gated prefix (labs)", () => {
    expect(check("provider-c/labs-1#high", "Example brief", f, NOW)?.rule).toBe("gated")
    expect(check("provider-c/labs-1#high", 'Owner (verbatim): "use labs for this one"', f, NOW)).toBeUndefined()
  })
  test("gated provider (router)", () => {
    const m = "provider-router/model-x1#thinking"
    expect(check(m, "", f, NOW)?.rule).toBe("gated")
    expect(check(m, 'Owner (verbatim): "go go go"', f, NOW)?.rule).toBe("gated")
    expect(check(m, '- Owner (verbatim): "run it on provider-router"', f, NOW)).toBeUndefined()
    expect(check(m, 'Owner (verbatim): "try model-x1 here"', f, NOW)).toBeUndefined()
  })
  test("unanchored marker or name outside the quote does not count", () => {
    const labs = parseModel("provider-c/labs-1")!
    expect(ownerAsked(labs, "Orchestrator: per Owner (verbatim) policy, labs is off", EXAMPLE_RULES)).toBe(false)
    expect(ownerAsked(labs, 'labs: Owner (verbatim): "yes"', EXAMPLE_RULES)).toBe(false)
    expect(ownerAsked(labs, 'Owner (verbatim): "yes" — labs', EXAMPLE_RULES)).toBe(false)
  })
  test("the premium provider's ordinary models are not gated", () => {
    expect(check("provider-c/model-premium#xhigh", "", f, NOW)).toBeUndefined()
  })
})

describe("fast models (stay on non-fast)", () => {
  const f = { ...fixture(), catalog: CATALOG }
  test("denied with the non-fast id", () => {
    const v = check("provider-a/model-small-fast#max", "", f, NOW)
    expect(v?.rule).toBe("gated")
    expect(v?.suggestion).toBe("provider-a/model-small#high")
    expect(v?.message).toContain('"provider-a/model-small#high"')
    expect(check("provider-a/model-small-fast#high", "", f, NOW)?.rule).toBe("gated")
  })
  test("the owner's own non-fast line does not unlock it; naming fast does", () => {
    const nonFast = 'Owner (verbatim): "stay on the non-fast endpoint for model-small."'
    expect(check("provider-a/model-small-fast#max", nonFast, f, NOW)?.rule).toBe("gated")
    expect(check("provider-a/model-small-fast#max", 'Owner (verbatim): "use the fast endpoint for this one"', f, NOW)).toBeUndefined()
  })
  test("non-fast models and another provider's -fast are not this rule", () => {
    expect(check("provider-a/model-small#max", "", f, NOW)).toBeUndefined()
    expect(check("provider-f/model-fast#max", "", f, NOW)).toBeUndefined()
  })
})

describe("quota", () => {
  test("recorded provider denied with next chain model, expires, clears", () => {
    const f = fixture()
    recordQuota(f.state, { provider: "provider-e", until: NOW + 3600_000, reason: "test" }, "test", NOW)
    const v = check("provider-e/model-old#max", "", f, NOW)
    expect(v?.rule).toBe("quota")
    expect(v?.suggestion).toBe("provider-d/model-small#max")
    expect(check("provider-e/model-old#max", "", f, NOW + 2 * 3600_000)).toBeUndefined()
    clearQuota(f.state, "provider-e", NOW)
    expect(check("provider-e/model-old#max", "", f, NOW)).toBeUndefined()
  })
  test("quota wins over the effort hint and the suggestion skips other exhausted providers", () => {
    const f = fixture()
    recordQuota(f.state, { provider: "provider-c", until: NOW + 3600_000, reason: "t" }, "t", NOW)
    recordQuota(f.state, { provider: "provider-e", until: NOW + 3600_000, reason: "t" }, "t", NOW)
    const v = check("provider-c/model-large", "", f, NOW)
    expect(v?.rule).toBe("quota")
    expect(v?.suggestion).toBe("provider-d/model-small#max")
  })
  test("window reading: rate-limited window until reset; a later clear overrides it", () => {
    const resetsAt = Math.floor((NOW + 7 * 86_400_000) / 1000)
    const f = fixture({ schema: 1, takenAt: NOW - 1000, windows: { monthly: { percent: 100, status: "rate-limited", resetsAt } } })
    const v = check("provider-a/model-small#max", "", f, NOW)
    expect(v?.rule).toBe("quota")
    expect(v?.suggestion).toBe("provider-c/model-large#max")
    expect(check("provider-a/model-small#max", "", f, resetsAt * 1000 + 1)).toBeUndefined()
    clearQuota(f.state, "provider-a", NOW)
    expect(check("provider-a/model-small#max", "", f, NOW)).toBeUndefined()
  })
  test("no spawnable model left", () => {
    const f = fixture()
    for (const p of ["provider-c", "provider-e", "provider-d"]) recordQuota(f.state, { provider: p, until: NOW + 3600_000, reason: "t" }, "t", NOW)
    const v = check("provider-d/model-small#max", "", f, NOW)
    expect(v?.suggestion).toBeUndefined()
    expect(v?.message).toContain("No spawnable model left")
  })
  test("chain models: order, top variant added, direct lane skipped", () => {
    const f = fixture()
    expect(chainModels(f.chain, CATALOG)).toEqual([
      "provider-c/model-large#max",
      "provider-e/model-old#max",
      "provider-d/model-small#max",
    ])
    expect(nextModel(parseModel("provider-d/model-small#max")!, chainModels(f.chain), () => false)).toBe("provider-c/model-large#max")
  })
  test("volume chain shape: volume #high kept as written, provider-a out -> provider-c max, provider-c out -> volume #high", () => {
    const f = fixture()
    writeFileSync(f.chain, JSON.stringify({
      primary: "c-large",
      pool: [
        { id: "c-large", model: "provider-c/model-large#max" },
        { id: "d-small", model: "provider-d/model-small#high" },
        { id: "stateless", model: "provider-direct:model-small" },
      ],
      fallback_order: ["d-small", "stateless"],
    }))
    expect(chainModels(f.chain, CATALOG, false, EXAMPLE_RULES)).toEqual(["provider-c/model-large#max", "provider-d/model-small#high"])
    recordQuota(f.state, { provider: "provider-a", until: NOW + 3600_000, reason: "t" }, "t", NOW)
    expect(check("provider-a/model-small#high", "", f, NOW)?.suggestion).toBe("provider-c/model-large#max")
    recordQuota(f.state, { provider: "provider-c", until: NOW + 3600_000, reason: "t" }, "t", NOW)
    expect(check("provider-c/model-large#max", "", f, NOW)?.suggestion).toBe("provider-d/model-small#high")
  })
  test("the shipped example chain file parses", () => {
    const example = join(import.meta.dir, "..", "model-chain.example.json")
    expect(chainModels(example).length).toBeGreaterThan(0)
    expect(chainModels(example, CATALOG, true, EXAMPLE_RULES)).toEqual([
      "provider-a/model-small#high",
      "provider-b/model-small#high",
      "provider-c/model-large#max",
      "provider-d/model-small#high",
    ])
  })
})

describe("quota error classification: typed quota errors or 402 only", () => {
  const goError = {
    type: "provider.go-limit",
    message: "Example plan monthly usage limit reached. Switch to a free model, or turn on extra usage.",
    status: 429,
    response: { body: '{"type":"error","error":{"type":"ExampleUsageLimitError"}}' },
    retryAfterMs: 720_000_000,
  }
  test("typed plan limit (example shape) -> that provider until now + retryAfterMs", () => {
    const hit = classifyQuotaError(goError, "", NOW)
    expect(hit?.provider).toBe("opencode-go")
    expect(hit?.until).toBe(NOW + 720_000_000)
  })
  test("typed quota family and 402 record", () => {
    for (const type of ["provider.quota", "provider.budget-limit", "provider.model-budget-limit", "provider.free-limit"]) {
      expect(classifyQuotaError({ type, status: 429, message: "x" }, "provider-e", NOW)?.provider).toBe("provider-e")
    }
    expect(classifyQuotaError({ type: "provider.http", status: 402, message: "Payment Required" }, "provider-e", NOW)?.provider).toBe("provider-e")
  })
  test("plain rate limits never record, whatever the text says", () => {
    for (const message of [
      "Rate limit reached for requests",
      "Rate limit reached for requests (daily limit)",
      "Rate limit reached for requests: monthly usage limit reached",
    ]) {
      expect(classifyQuotaError({ type: "provider.rate-limit", status: 429, message }, "provider-e", NOW)).toBeUndefined()
      expect(classifyQuotaError({ type: "provider.unknown", status: 429, message }, "provider-e", NOW)).toBeUndefined()
    }
  })
  test("errors without a status never record", () => {
    expect(classifyQuotaError({ type: "tool.execution", message: "Disk quota exceeded" }, "provider-c", NOW)).toBeUndefined()
    expect(classifyQuotaError({ type: "provider.quota", message: "quota" }, "provider-c", NOW)).toBeUndefined()
    expect(classifyQuotaError({ type: "unknown", message: "monthly limit reached" }, "provider-c", NOW)).toBeUndefined()
  })
  test("monthly without retry -> start of next month in the configured time zone", () => {
    const hit = classifyQuotaError({ type: "provider.quota", status: 429, message: "monthly quota reached" }, "provider-e", NOW)
    expect(hit?.until).toBe(nextMonthStart(NOW))
    expect(new Date(nextMonthStart(NOW)).toISOString()).toBe("2099-01-31T21:00:00.000Z")
  })
  test("a configured no-auto-record provider is never auto-recorded", () => {
    expect(classifyQuotaError({ type: "provider.quota", status: 429, message: "You've hit your limit" }, "provider-c", NOW, "", "", EXAMPLE_RULES)).toBeUndefined()
  })
})

describe("bucket reading: the configured percent counts as out", () => {
  const RESET = NOW + 2 * 3600_000
  // shape of an example bucket reading, with round invented percentages
  const reading = (primary: number, secondary: number, resetsAt = RESET) => {
    const f = fixture()
    const bucketQuota = join(f.dir, "bucket-quota.json")
    writeFileSync(bucketQuota, JSON.stringify({
      takenAt: NOW - 60_000,
      buckets: { example: {
        primary: { usedPercent: primary, windowMinutes: 300, resetsAt: resetsAt / 1000 },
        secondary: { usedPercent: secondary, windowMinutes: 10080, resetsAt: (resetsAt + 86_400_000) / 1000 },
      } },
    }))
    return { ...f, bucketQuota, bucketProvider: "provider-chat", catalog: CATALOG }
  }
  const bucket = (f: any, now = NOW) => check("provider-chat/model-x#medium", "", f, now)
  test("75 % in the 5-hour window denies, names the cause and the reset", () => {
    const v = bucket(reading(75, 10))
    expect(v?.rule).toBe("quota")
    expect(v?.message).toContain("bucket 5-hour window at 75 %")
    expect(v?.message).toContain("17:00")
  })
  test("the configured percent denies, one below does not, the weekly window counts too", () => {
    expect(bucket(reading(60, 0))?.rule).toBe("quota")
    expect(bucket(reading(59, 59))).toBeUndefined()
    expect(bucket(reading(0, 100))?.message).toContain("weekly window at 100 %")
  })
  test("a window that has reset, no reading, and other providers pass", () => {
    expect(bucket(reading(75, 10), RESET + 1000)).toBeUndefined()
    expect(bucket({ ...fixture(), catalog: CATALOG })).toBeUndefined()
    expect(check("provider-c/model-premium#medium", "", reading(100, 100), NOW)).toBeUndefined()
  })
  test("clear by hand holds for five hours, newer readings included", () => {
    const f = reading(75, 10)
    clearQuota(f.state, "provider-chat", NOW - 3600_000) // the reading is newer than the clear
    expect(bucket(f)).toBeUndefined()
    clearQuota(f.state, "provider-chat", NOW - 6 * 3600_000)
    expect(bucket(f)?.rule).toBe("quota")
  })
  test("the refusal itself is recorded", () => {
    const error = {
      type: "provider.chatgpt-limit", status: 200, message: "Example bucket usage limit reached. Check the plan settings for details.",
      response: { body: '{"type":"error","error":{"message":"The user has reached their shared bucket usage limit.","code":"example_bucket_limit_exceeded"}}' },
    }
    expect(classifyQuotaError(error, "provider-chat", NOW)).toEqual({ provider: "provider-chat", until: NOW + 5 * 3600_000, reason: "provider.chatgpt-limit" })
  })
})

describe("agent default model (spawn without --model)", () => {
  const dir = tmpDir("spawn-guard-cfg-")
  const cfg = join(dir, "opencode.json")
  writeFileSync(cfg, JSON.stringify({
    model: "provider-e/model-basic",
    default_agent: "build",
    agents: {
      build: { model: { providerID: "provider-e", model: "model-spark" } },
      general: { model: { providerID: "provider-c", model: "model-large", variant: "max" } },
      bare: { description: "no model" },
    },
  }))
  test("resolution", () => {
    expect(agentDefaultModel(cfg)).toEqual({ agent: "build", model: "provider-e/model-spark" })
    expect(agentDefaultModel(cfg, "general")).toEqual({ agent: "general", model: "provider-c/model-large#max" })
    expect(agentDefaultModel(cfg, "bare")).toEqual({ agent: "bare", model: "provider-e/model-basic" })
  })
})

describe("hooks", () => {
  const hookOpts = (f: ReturnType<typeof fixture>) => ({ log: f.log, state: f.state, chain: f.chain, windowQuotas: f.windowQuotas, catalog: f.catalogFile, rules: EXAMPLE_RULES })
  test("bare cheap model: input.agent rewritten to the message, call id denied at permission", async () => {
    const f = fixture()
    const hooks = createHooks(hookOpts(f), async () => CATALOG_LIST)
    await hooks.refreshCatalog()
    const { before, evaluate, pending } = hooks
    const event: any = { tool: "subagent", id: "call_1", sessionID: "ses_example1", input: { agent: "general", description: "d", prompt: "p", model: "provider-d/model-small" } }
    before(event)
    expect(event.input.agent).toContain('"provider-d/model-small#high"')
    expect(event.input.prompt).toBe("p")
    expect(pending.has("call_1")).toBe(true)
    const perm: any = { action: "subagent", source: { id: "call_1" }, effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("deny")
    const log = readFileSync(f.log, "utf8")
    expect(log).toContain('"blocked"')
    expect(log).not.toContain('"p"') // never the brief
  })
  test("catalog from the list: model-glm top variant passes, file cache written", async () => {
    const f = fixture()
    const hooks = createHooks(hookOpts(f), async () => CATALOG_LIST)
    await hooks.refreshCatalog()
    expect(existsSync(f.catalogFile)).toBe(true)
    const ok: any = { tool: "subagent", id: "c1", input: { agent: "general", prompt: "p", model: "provider-e/model-glm#high" } }
    hooks.before(ok)
    expect(ok.input.agent).toBe("general")
    const bad: any = { tool: "subagent", id: "c2", input: { agent: "general", prompt: "p", model: "provider-e/model-glm#max" } }
    hooks.before(bad)
    expect(bad.input.agent).toContain('"provider-e/model-glm#high"')
  })
  test("top variant and no-model pass untouched; other tools ignored", () => {
    const f = fixture()
    const { before, evaluate } = createHooks(hookOpts(f))
    const ok: any = { tool: "subagent", id: "c2", input: { agent: "general", prompt: "p", model: "provider-d/model-small#max" } }
    before(ok)
    expect(ok.input.agent).toBe("general")
    const none: any = { tool: "subagent", id: "c3", input: { agent: "general", prompt: "p" } }
    before(none)
    expect(none.input.agent).toBe("general")
    const shell: any = { tool: "shell", id: "c4", input: { command: "echo provider-d/model-small", model: "provider-d/model-small" } }
    before(shell)
    expect(shell.input.command).toBe("echo provider-d/model-small")
    const perm: any = { action: "subagent", source: { id: "c2" }, effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("allow")
  })
  test("fail open: a checker error leaves the call unchanged and logs hook-error", () => {
    const f = fixture()
    const { before } = createHooks(hookOpts(f))
    const event: any = { tool: "subagent", id: "c5", input: { agent: "general", prompt: "p", model: SELFTEST_THROW_MODEL } }
    expect(() => before(event)).not.toThrow()
    expect(event.input.agent).toBe("general")
    expect(readFileSync(f.log, "utf8")).toContain("hook-error")
  })
  test("a failing catalog list never throws out of a hook", async () => {
    const f = fixture()
    const hooks = createHooks(hookOpts(f), async () => {
      throw new Error("model service down")
    })
    await hooks.refreshCatalog()
    const e: any = { tool: "subagent", id: "c6", input: { agent: "general", prompt: "p", model: "provider-d/model-small#max" } }
    expect(() => hooks.before(e)).not.toThrow()
    expect(e.input.agent).toBe("general")
  })
  test("odd shapes never throw", () => {
    const f = fixture()
    const { before, evaluate, onEvent } = createHooks({ log: f.log, state: f.state, catalog: f.catalogFile })
    for (const e of [undefined, null, {}, { tool: "subagent" }, { tool: "subagent", input: "x" }, { tool: "subagent", input: { model: 5 } }]) {
      expect(() => before(e as any)).not.toThrow()
    }
    for (const e of [undefined, null, {}, { action: "subagent", source: null }]) expect(() => evaluate(e as any)).not.toThrow()
    expect(onEvent(undefined)).resolves.toBeUndefined()
  })
  test("events: typed quota error records; a rate limit does not", async () => {
    const f = fixture()
    const { onEvent } = createHooks(hookOpts(f))
    await onEvent({ type: "session.step.started", data: { sessionID: "ses_example1", model: { providerID: "provider-e", id: "model-x1" } } })
    await onEvent({ type: "session.step.failed", data: { sessionID: "ses_example1", error: { type: "provider.rate-limit", status: 429, message: "Rate limit reached for requests" } } })
    expect(Object.keys(readState(f.state).providers)).toEqual([])
    await onEvent({ type: "session.step.started", data: { sessionID: "ses_example2", model: { providerID: "provider-e", id: "model-small" } } })
    await onEvent({ type: "session.step.failed", data: { sessionID: "ses_example2", error: { type: "provider.http", status: 402, message: "Insufficient Balance" } } })
    expect(Object.keys(readState(f.state).providers)).toEqual(["provider-e"])
    expect(exhausted("provider-e", f)).toBeDefined()
    await onEvent(
      { type: "session.step.failed", data: { sessionID: "ses_example3", error: { type: "provider.quota", status: 429, message: "quota" } } },
      async () => ({ model: { providerID: "provider-f" } }),
    )
    expect(Object.keys(readState(f.state).providers).sort()).toEqual(["provider-e", "provider-f"])
  })
  test("plugin setup tolerates a bare context and returns a cleanup", async () => {
    const f = fixture()
    const cleanup = await plugin.setup({ options: { log: f.log, state: f.state, catalog: f.catalogFile } } as any)
    expect(typeof cleanup).toBe("function")
  })
})
