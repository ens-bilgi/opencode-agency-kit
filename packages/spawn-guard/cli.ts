#!/usr/bin/env bun
/**
 * spawn-guard CLI: the same checks as the plugin, for a spawn wrapper
 * around your own session spawns, plus the quota list.
 *
 *   bun cli.ts check [--model <provider/id[#variant]>] [--agent <name>] [--brief-file <path>] [--can-switch]   (brief on stdin if no file)
 *       Without --model it checks the model the spawn would run on: the agent's configured model
 *       (default_agent when --agent is empty), else the top-level model of opencode.json.
 *       --can-switch: the caller spawns on the model printed on stdout, if one is (a configured
 *       switch applies; the note is on stderr). Without the flag such a spawn is denied and the
 *       message names that model.
 *       exit 0 allow · exit 3 deny (message on stderr) · anything else = the guard failed (callers should fail open)
 *   bun cli.ts list                         providers recorded as out of quota (+ configured live readings)
 *   bun cli.ts record <provider> [--until <ISO>] [--reason <text>]
 *   bun cli.ts clear <provider>             clear by hand (also overrides an older live reading)
 *
 * Catalog for the top-variant rule: the plugin's cache file (< 1 h) only.
 * (Fetching the live catalog needs an apiLib helper module, which only the
 * plugin option can select; the CLI deliberately has no such env var.)
 * Without a fresh-enough cache the effort rule stays off.
 *
 * Env overrides: SPAWN_GUARD_STATE, SPAWN_GUARD_CHAIN, SPAWN_GUARD_RULES,
 * SPAWN_GUARD_OWNER_NAME, SPAWN_GUARD_TIMEZONE, SPAWN_GUARD_WINDOW_QUOTAS
 * ("provider=/path,provider=/path"), SPAWN_GUARD_BUCKET_QUOTA,
 * SPAWN_GUARD_BUCKET_PROVIDER, SPAWN_GUARD_LOG, SPAWN_GUARD_CATALOG,
 * SPAWN_GUARD_OPENCODE_CONFIG, SPAWN_GUARD_FORECAST_CONFIG,
 * SPAWN_GUARD_FORECAST_DIR.
 */

import { readFileSync } from "node:fs"
import {
  DEFAULTS,
  loadRules,
  type Catalog,
  agentDefaultModel,
  check,
  clearQuota,
  exhausted,
  isEmptyRules,
  makeLogger,
  readCatalogFile,
  readState,
  recordQuota,
} from "./index.ts"
import { forecastNote } from "./forecast.ts"

const env = process.env
function parseWindowQuotas(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (text ?? "").split(",")) {
    const i = part.indexOf("=")
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

const opts = {
  state: env.SPAWN_GUARD_STATE || DEFAULTS.state,
  chain: env.SPAWN_GUARD_CHAIN || DEFAULTS.chain,
  windowQuotas: parseWindowQuotas(env.SPAWN_GUARD_WINDOW_QUOTAS),
  bucketQuota: env.SPAWN_GUARD_BUCKET_QUOTA || "",
  bucketProvider: env.SPAWN_GUARD_BUCKET_PROVIDER || "openai",
  rules: loadRules(env.SPAWN_GUARD_RULES || undefined),
  ownerName: env.SPAWN_GUARD_OWNER_NAME || DEFAULTS.ownerName,
  timeZone: env.SPAWN_GUARD_TIMEZONE || DEFAULTS.timeZone,
}
const catalogFile = env.SPAWN_GUARD_CATALOG || DEFAULTS.catalog
const opencodeConfig = env.SPAWN_GUARD_OPENCODE_CONFIG || DEFAULTS.opencodeConfig
const forecastConfig = env.SPAWN_GUARD_FORECAST_CONFIG || DEFAULTS.forecastConfig
const forecastStateDir = env.SPAWN_GUARD_FORECAST_DIR || DEFAULTS.forecastStateDir
const log = makeLogger(env.SPAWN_GUARD_LOG || DEFAULTS.log)
if (isEmptyRules(opts.rules)) log({ action: "rules-empty", note: "no spawn rules configured; gated and effort checks are off" })

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return ""
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

async function loadCatalog(): Promise<Catalog | undefined> {
  // Cache only: fetching the live catalog needs the plugin's apiLib option.
  return readCatalogFile(catalogFile)
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv
  if (command === "check") {
    let model = flag(args, "--model") || undefined
    const agent = flag(args, "--agent") || undefined
    let prefix = ""
    if (!model) {
      const resolved = agentDefaultModel(opencodeConfig, agent)
      model = resolved.model
      prefix = `no --model given; agent "${resolved.agent}" runs on "${model ?? "?"}". `
      if (!model) return 0
    }
    const file = flag(args, "--brief-file")
    const brief = file ? readFileSync(file, "utf8") : await readStdin()
    const verdict = check(model, brief, { ...opts, catalog: await loadCatalog() })
    if (!verdict) {
      log({ action: "allowed", tool: "spawn-cli", model, default: prefix ? "agent" : "" })
      const note = forecastNote({ brief, agent, model, cwd: process.cwd() }, Date.now(), forecastStateDir || undefined, forecastConfig || undefined)
      if (note) process.stderr.write(`${note}\n`)
      return 0
    }
    if (verdict.switchTo && args.includes("--can-switch")) {
      log({ action: "switched", rule: verdict.rule, tool: "spawn-cli", model, default: prefix ? "agent" : "", to: verdict.switchTo })
      process.stderr.write(`${verdict.note}\n`)
      const note = forecastNote({ brief, agent, model: verdict.switchTo, cwd: process.cwd() }, Date.now(), forecastStateDir || undefined, forecastConfig || undefined)
      if (note) process.stderr.write(`${note}\n`)
      process.stdout.write(`${verdict.switchTo}\n`)
      return 0
    }
    log({ action: "blocked", rule: verdict.rule, tool: "spawn-cli", model, default: prefix ? "agent" : "", suggestion: verdict.suggestion ?? "" })
    const message = prefix
      ? verdict.message.replace(/^spawn-guard: /, `spawn-guard: ${prefix}`).replace(/Use model "([^"]+)"/, 'Pass --model "$1"')
      : verdict.message
    process.stderr.write(`${message}\n`)
    return 3
  }
  if (command === "list") {
    const state = readState(opts.state)
    const rows: Record<string, unknown> = {}
    for (const [provider, entry] of Object.entries(state.providers)) {
      if (Date.parse(entry.until) > Date.now()) rows[provider] = entry
    }
    for (const provider of [...Object.keys(opts.windowQuotas), opts.bucketProvider]) {
      const out = rows[provider] ? undefined : exhausted(provider, opts)
      if (out) rows[provider] = { until: new Date(out.until).toISOString(), reason: out.reason, source: out.source }
    }
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
    return 0
  }
  if (command === "record") {
    const provider = args[0]
    if (!provider || provider.startsWith("-")) throw new Error("record <provider> [--until ISO] [--reason text]")
    const untilText = flag(args, "--until")
    const until = untilText ? Date.parse(untilText) : Date.now() + 24 * 3600_000
    if (!(until > Date.now())) throw new Error(`--until must be a future ISO time, got ${untilText}`)
    recordQuota(opts.state, { provider, until, reason: flag(args, "--reason") ?? "recorded by hand" }, "cli record")
    log({ action: "quota-recorded", provider, until: new Date(until).toISOString(), reason: "cli" })
    process.stdout.write(`${provider} out of quota until ${new Date(until).toISOString()}\n`)
    return 0
  }
  if (command === "clear") {
    const provider = args[0]
    if (!provider) throw new Error("clear <provider>")
    clearQuota(opts.state, provider)
    log({ action: "quota-cleared", provider })
    const still = exhausted(provider, opts)
    process.stdout.write(still ? `${provider} still out: ${still.reason}\n` : `${provider} cleared\n`)
    return 0
  }
  process.stderr.write("usage: cli.ts check [--model M] [--agent A] [--brief-file F] [--can-switch] | list | record <provider> [--until ISO] | clear <provider>\n")
  return 2
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`spawn-guard: ${String((error as Error)?.message ?? error)}\n`)
    process.exit(1)
  },
)
