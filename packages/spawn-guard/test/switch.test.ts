// Run from this package directory: bun test test
// Provider switch: provider-a -> provider-b -> provider-c -> provider-d.
// All providers and models are invented. Temp files only.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { catalogFromList, check, classifyQuotaError, createHooks, loadRules, readState, recordQuota } from "../index.ts"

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

const RULES = loadRules(join(import.meta.dir, "..", "spawn-guard.rules.example.json"))
const A = "provider-a/model-small"
const B = "provider-b/model-small"
const C = "provider-c/model-large#max"
const NOW = Date.parse("2099-01-01T00:00:00Z")
const HOUR = 3600_000
const variants = (...ids: string[]) => ids.map((id) => ({ id }))
const LIST = {
  data: [
    { providerID: "provider-a", id: "model-small", variants: variants("low", "high", "max") },
    { providerID: "provider-b", id: "model-small", variants: variants("high", "max") },
    { providerID: "provider-c", id: "model-large", variants: variants("max") },
    { providerID: "provider-d", id: "model-small", variants: variants("none", "low", "high", "max") },
  ],
}
const CATALOG = catalogFromList(LIST)!

/** The shipped example chain file, temp quota state and readings. */
function fixture(now = NOW) {
  const dir = tmpDir("spawn-guard-switch-")
  const aQuota = join(dir, "a.json")
  const bQuota = join(dir, "b.json")
  const f = {
    dir,
    state: join(dir, "quota.json"),
    chain: join(import.meta.dir, "..", "model-chain.example.json"),
    windowQuotas: { "provider-a": aQuota, "provider-b": bQuota },
    aQuota,
    bQuota,
    log: join(dir, "log.jsonl"),
    catalogFile: join(dir, "catalog.json"),
    catalog: CATALOG,
    rules: RULES,
  }
  const reading = (path: string, key: string, percent: number, resets: number) =>
    writeFileSync(path, JSON.stringify({ schema: 1, takenAt: now - 1000, windows: { [key]: { key, percent, status: percent >= 100 ? "rate-limited" : "ok", resetsAt: resets / 1000 } } }))
  return {
    ...f,
    aOut: () => reading(aQuota, "weekly", 100, now + 24 * HOUR),
    b: (key: string, percent: number, resets: number) => reading(bQuota, key, percent, resets),
    reading,
  }
}

describe("provider switch order: provider-a -> provider-b -> provider-c", () => {
  test("provider-a out: the same model on provider-b, at the variant asked for", () => {
    const f = fixture()
    expect(check(`${A}#high`, "", f, NOW)).toBeUndefined()
    f.aOut()
    const v = check(`${A}#high`, "", f, NOW)
    expect(v?.switchTo).toBe(`${B}#high`)
    expect(v?.suggestion).toBe(`${B}#high`)
    expect(v?.message).toContain(`"${B}#high"`)
    expect(v?.note).toContain("02.01.2099")
    expect(check(`${A}#max`, "", f, NOW)?.switchTo).toBe(`${B}#max`)
  })
  test("provider-a + provider-b out: provider-c is named, nothing is switched", () => {
    const f = fixture()
    f.aOut()
    f.b("session", 100, NOW + 2 * HOUR)
    for (const model of [`${A}#high`, `${B}#high`]) {
      const v = check(model, "", f, NOW)
      expect(v?.rule).toBe("quota")
      expect(v?.suggestion).toBe(C)
      expect(v?.switchTo).toBeUndefined()
    }
    // the session window has reset: provider-b is back
    expect(check(`${A}#high`, "", f, NOW + 3 * HOUR)?.switchTo).toBe(`${B}#high`)
  })
  test("below #high is refused, on provider-b and on a provider-a spawn that would move there", () => {
    const f = fixture()
    for (const model of [B, `${B}#low`]) {
      const v = check(model, "", f, NOW)
      expect(v?.rule).toBe("effort")
      expect(v?.suggestion).toBe(`${B}#high`)
    }
    expect(check(`${B}#high`, "", f, NOW)).toBeUndefined()
    expect(check(`${B}#max`, "", f, NOW)).toBeUndefined()
    f.aOut()
    for (const model of [A, `${A}#low`]) {
      const v = check(model, "", f, NOW)
      expect(v?.switchTo).toBeUndefined()
      expect(v?.suggestion).toBe(`${B}#high`)
    }
  })
  test("only the standard mode: -flex, -fast, -ultrafast and -spot are refused at any variant", () => {
    const f = fixture()
    for (const mode of ["flex", "fast", "ultrafast", "ultra-fast", "spot"]) {
      const v = check(`${B}-${mode}#max`, "", f, NOW)
      expect(v?.rule).toBe("gated")
      expect(v?.suggestion).toBe(`${B}#high`)
    }
    f.aOut()
    expect(check(`${A}-fast#high`, "", f, NOW)?.switchTo).toBeUndefined()
  })
  test("a catalog without provider-b (provider entry removed): provider-c, as before", () => {
    const f = fixture()
    f.aOut()
    const catalog = catalogFromList({ data: LIST.data.filter((m) => m.providerID !== "provider-b") })!
    const v = check(`${A}#high`, "", { ...f, catalog }, NOW)
    expect(v?.switchTo).toBeUndefined()
    expect(v?.suggestion).toBe(C)
  })
  test("other models never land on provider-b: provider-a's other models, provider-chat and provider-c keep the conversation order", () => {
    const f = fixture()
    f.aOut()
    for (const provider of ["provider-chat", "provider-c"]) recordQuota(f.state, { provider, until: NOW + HOUR, reason: "t" }, "t", NOW)
    expect(check("provider-a/model-other#high", "", f, NOW)?.suggestion).toBe("provider-d/model-small#high")
    expect(check("provider-chat/model-z#medium", "", f, NOW)?.suggestion).toBe("provider-d/model-small#high")
    expect(check(C, "", f, NOW)?.suggestion).toBe("provider-d/model-small#high")
  })
})

describe("switch-target refusals are recorded", () => {
  test("402, the suspended-account 412 and a typed quota error; no plain 429, no 412 elsewhere", () => {
    const at = (error: object, provider = "provider-b") => classifyQuotaError({ message: "x", ...error }, provider, NOW, "", "", RULES)?.provider
    expect(at({ type: "provider.unknown", status: 402 })).toBe("provider-b")
    expect(at({ type: "provider.invalid-request", status: 412 })).toBe("provider-b")
    expect(at({ type: "provider.quota", status: 429 })).toBe("provider-b")
    expect(at({ type: "provider.rate-limit", status: 429 })).toBeUndefined()
    expect(at({ type: "provider.invalid-request", status: 412 }, "provider-d")).toBeUndefined()
  })
  test("until the open session window's reset, else five hours; never the calendar month", () => {
    const f = fixture()
    const error = { type: "provider.quota", status: 402, message: "example or session limit reached" }
    expect(classifyQuotaError(error, "provider-b", NOW, f.bQuota, "", RULES)?.until).toBe(NOW + 5 * HOUR)
    f.b("session", 90, NOW + 2 * HOUR)
    expect(classifyQuotaError(error, "provider-b", NOW, f.bQuota, "", RULES)?.until).toBe(NOW + 2 * HOUR)
  })
})

/** An example stored step error for a plan limit, with round numbers. No status, no retryAfterMs. */
const EXAMPLE_LIMIT = {
  type: "provider.go-limit",
  message: "Example plan weekly usage limit reached. Switch to a free model, or turn on extra usage on the plan page to keep going.",
  response: {
    body: JSON.stringify({
      type: "error", sequence_number: 0, status: 429, code: "ExampleUsageLimitError",
      error: { type: "ExampleUsageLimitError", code: "ExampleUsageLimitError", message: "Example plan usage limit reached (weekly, resets in 2d 0h).", param: null },
      metadata: { limitName: "weekly", product: "example-plan" }, headers: { "retry-after": "172800" },
    }),
  },
}

describe("a plan limit error without a status", () => {
  test("recorded until the example retry-after in the stored body", () => {
    expect(classifyQuotaError(EXAMPLE_LIMIT, "opencode-go", NOW)).toEqual({ provider: "opencode-go", until: NOW + 172_800_000, reason: "provider.go-limit (weekly limit)" })
  })
  test("no usable retry-after: the named window's reset in the reading, else 5 hours, never now + 7 days", () => {
    const f = fixture()
    const without = (value?: string) => ({ ...EXAMPLE_LIMIT, response: { body: EXAMPLE_LIMIT.response.body.replace(/"retry-after":"\d+"/, value ? `"retry-after":"${value}"` : "") } })
    // read shortly before the limit: the window is not at 100 % yet
    writeFileSync(f.aQuota, JSON.stringify({ takenAt: NOW - 1000, windows: { rolling: { percent: 10, resetsAt: (NOW + HOUR) / 1000 }, weekly: { percent: 90, resetsAt: (NOW + 24 * HOUR) / 1000 } } }))
    const until = (error: object, path = f.aQuota) => classifyQuotaError(error, "opencode-go", NOW, "", path)?.until
    expect(until(without())).toBe(NOW + 24 * HOUR)
    expect(until(without("999999999"))).toBe(NOW + 24 * HOUR)
    expect(until(without(), join(f.dir, "none.json"))).toBe(NOW + 5 * HOUR)
  })
  test("a wait beyond any plan window is a broken value: the next source counts", () => {
    const f = fixture()
    const broken = 999_999_999_990_00
    const until = (error: object) => classifyQuotaError(error, "opencode-go", NOW, "", f.aQuota)?.until
    expect(until({ ...EXAMPLE_LIMIT, retryAfterMs: broken })).toBe(NOW + 172_800_000)
    writeFileSync(f.aQuota, JSON.stringify({ takenAt: NOW, windows: { weekly: { percent: 100, resetsAt: (NOW + broken) / 1000 } } }))
    expect(until({ ...EXAMPLE_LIMIT, retryAfterMs: broken, response: { body: "" } })).toBe(NOW + 5 * HOUR)
  })
  test("only the plan-limit type: other errors without a status still record nothing", () => {
    for (const type of ["provider.quota", "provider.rate-limit", "unknown"]) expect(classifyQuotaError({ ...EXAMPLE_LIMIT, type }, "opencode-go", NOW)).toBeUndefined()
  })
})

describe("hooks and CLI", () => {
  const hookOpts = (f: ReturnType<typeof fixture>) => ({ log: f.log, state: f.state, chain: f.chain, windowQuotas: f.windowQuotas, catalog: f.catalogFile, rules: RULES })
  const spawn = (id: string, model: string): any => ({ tool: "subagent", id, sessionID: "ses_example1", input: { agent: "general", description: "d", prompt: "secret brief", model } })

  test("provider-a out: only the model changes, the call is allowed, the answer carries the note once", async () => {
    const f = fixture(Date.now())
    f.aOut()
    const hooks = createHooks(hookOpts(f), async () => LIST)
    await hooks.refreshCatalog()
    const event = spawn("c1", `${A}#high`)
    hooks.before(event)
    expect(event.input).toEqual({ agent: "general", description: "d", prompt: "secret brief", model: `${B}#high` })
    const perm: any = { action: "subagent", source: { id: "c1" }, effect: "allow" }
    hooks.evaluate(perm)
    expect(perm.effect).toBe("allow")
    const done = { ...event, status: "completed", result: { content: "started" } }
    hooks.after(done)
    expect(done.result.content).toStartWith("started")
    expect(done.result.content).toContain(`runs on "${B}#high"`)
    const again = { ...event, status: "completed", result: { content: "started" } }
    hooks.after(again)
    expect(again.result.content).not.toContain("runs on")
    const log = readFileSync(f.log, "utf8")
    expect(log).toContain('"action":"switched"')
    expect(log).toContain(`"to":"${B}#high"`)
    expect(log).not.toContain("secret brief")
  })
  /** Hooks with provider-a free, a child whose last step ran on `model`, and what the server says about it. */
  const child = async (model: string, session?: () => Promise<any>) => {
    const f = fixture(Date.now())
    const [base, variant] = model.split("#")
    const [providerID, id] = base.split("/")
    const known = async (sid: string) => { if (sid !== "ses_child") throw new Error("not found"); return { agent: "general", model: { providerID, id, variant } } }
    const hooks = createHooks(hookOpts(f), async () => LIST, session ?? known)
    await hooks.refreshCatalog()
    await hooks.onEvent({ type: "session.step.started", data: { sessionID: "ses_child", model: { providerID, id, variant } } })
    const follow = async (id: string, over = {}) => {
      const event: any = { tool: "subagent", id, sessionID: "ses_example1", input: { agent: "general", description: "d", prompt: "go on", sessionID: "ses_child", ...over } }
      await hooks.before(event)
      return event
    }
    return { f, hooks, follow }
  }
  test("a lane stops on its provider limit: its follow-up without a model goes on at provider-b, with a note", async () => {
    const { f, hooks, follow } = await child(`${A}#high`)
    expect((await follow("f1")).input.model).toBeUndefined() // provider-a free: untouched
    await hooks.onEvent({ type: "session.step.failed", data: { sessionID: "ses_child", error: { type: "provider.http", status: 402, message: "Payment Required" } } })
    expect(Object.keys(readState(f.state).providers)).toEqual(["provider-a"])
    const event = await follow("f2")
    expect(event.input).toEqual({ agent: "general", description: "d", prompt: "go on", sessionID: "ses_child", model: `${B}#high` })
    const done = { ...event, status: "completed", result: { content: "started" } }
    hooks.after(done)
    expect(done.result.content).toContain(`this session goes on, with its context, on "${B}#high"`)
  })
  test("a follow-up is never denied: provider-b out, another provider-a model, a child below #high, one nobody knows", async () => {
    for (const model of [`${A}#high`, "provider-a/model-other#high", `${A}#low`]) {
      const { f, hooks, follow } = await child(model)
      f.aOut()
      if (model === `${A}#high`) f.b("session", 100, Date.now() + HOUR)
      const event = await follow("f3")
      expect(event.input).toEqual({ agent: "general", description: "d", prompt: "go on", sessionID: "ses_child" })
      expect(hooks.pending.size).toBe(0)
      expect((await follow("f4", { sessionID: "ses_unknown" })).input.model).toBeUndefined()
    }
  })
  test("a follow-up that names another agent keeps that agent's own model; the child's agent, or none, is switched", async () => {
    const { f, follow } = await child(`${A}#high`)
    f.aOut()
    const review = await follow("a1", { agent: "reviewer" })
    expect(review.input).toEqual({ agent: "reviewer", description: "d", prompt: "go on", sessionID: "ses_child" })
    expect((await follow("a2", { agent: "general" })).input.model).toBe(`${B}#high`)
    expect((await follow("a3", { agent: undefined })).input.model).toBe(`${B}#high`)
  })
  test("only the server's word on the child counts: an error or no answer within 1 s = no switch", async () => {
    const says = (session: () => Promise<any>) => child(`${A}#high`, session).then(async (c) => (c.f.aOut(), (await c.follow("f5")).input.model))
    expect(await says(async () => ({ agent: "general", model: { providerID: "provider-c", id: "model-premium", variant: "medium" } }))).toBeUndefined()
    expect(await says(async () => { throw new Error("down") })).toBeUndefined()
    const start = Date.now()
    expect(await says(() => new Promise(() => {}))).toBeUndefined()
    expect(Date.now() - start).toBeLessThan(2500)
    // after a reload nothing is remembered: the server alone is enough
    const f = fixture(Date.now())
    f.aOut()
    const hooks = createHooks(hookOpts(f), async () => LIST, async () => ({ model: { providerID: "provider-a", id: "model-small", variant: "max" } }))
    await hooks.refreshCatalog()
    const event: any = { tool: "subagent", id: "f6", input: { prompt: "go on", sessionID: "ses_child" } }
    await hooks.before(event)
    expect(event.input.model).toBe(`${B}#max`)
  })
  test("a 402 in a provider-b session stops the next spawn there and names provider-c", async () => {
    const f = fixture(Date.now())
    f.aOut()
    const hooks = createHooks(hookOpts(f), async () => LIST)
    await hooks.refreshCatalog()
    await hooks.onEvent({ type: "session.step.started", data: { sessionID: "ses_n", model: { providerID: "provider-b", id: "model-small" } } })
    await hooks.onEvent({ type: "session.step.failed", data: { sessionID: "ses_n", error: { type: "provider.unknown", status: 402, message: "Payment Required" } } })
    expect(readState(f.state).providers["provider-b"]?.reason).toContain("provider.unknown")
    const event = spawn("c2", `${A}#high`)
    hooks.before(event)
    expect(event.input.model).toBe(`${A}#high`)
    expect(event.input.agent).toContain(`"${C}"`)
  })
  test("mkdir: a log path in a folder that does not exist yet is created", async () => {
    const f = fixture()
    const log = join(f.dir, "deep", "nested", "log.jsonl")
    createHooks({ log, state: f.state, chain: f.chain, rules: RULES })
    // forcing a log line through the selftest model creates the folders:
    const { before } = createHooks({ log, state: f.state, chain: f.chain, rules: RULES })
    before({ tool: "subagent", id: "x", input: { agent: "general", model: "spawn-guard-selftest/throw" } } as any)
    expect(readFileSync(log, "utf8")).toContain("hook-error")
  })
  test("cli check: --can-switch prints the model, without it the spawn is denied and provider-b named", async () => {
    const f = fixture(Date.now())
    f.aOut()
    writeFileSync(f.catalogFile, JSON.stringify({ takenAt: Date.now(), models: Object.fromEntries(CATALOG) }))
    const run = async (...args: string[]) => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), ...args], {
        stdin: new Blob(["brief"]), stdout: "pipe", stderr: "pipe",
        env: {
          ...process.env,
          SPAWN_GUARD_STATE: f.state,
          SPAWN_GUARD_CHAIN: f.chain,
          SPAWN_GUARD_WINDOW_QUOTAS: `provider-a=${f.aQuota},provider-b=${f.bQuota}`,
          SPAWN_GUARD_LOG: f.log,
          SPAWN_GUARD_CATALOG: f.catalogFile,
          SPAWN_GUARD_RULES: join(import.meta.dir, "..", "spawn-guard.rules.example.json"),
        },
      })
      return { out: (await new Response(p.stdout).text()).trim(), err: await new Response(p.stderr).text(), code: await p.exited }
    }
    const yes = await run("check", "--model", `${A}#high`, "--can-switch")
    expect([yes.code, yes.out]).toEqual([0, `${B}#high`])
    expect(yes.err).toContain("out of quota until")
    const no = await run("check", "--model", `${A}#high`)
    expect([no.code, no.out]).toEqual([3, ""])
    expect(no.err).toContain(`"${B}#high"`)
    const plain = await run("check", "--model", C, "--can-switch")
    expect([plain.code, plain.out]).toEqual([0, ""])
    f.b("monthly", 100, Date.now() + 24 * HOUR)
    expect(JSON.parse((await run("list")).out)["provider-b"].reason).toContain("provider-b monthly limit")
    expect(existsSync(f.state)).toBe(false) // checks and list never write the state
  })
})
