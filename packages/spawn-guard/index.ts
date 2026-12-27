/**
 * spawn-guard — V2 server plugin. Checks the model of every subagent spawn
 * before it happens.
 *
 * Not a Code Mode agents guard: Code Mode agents resolve their model without
 * the subagent tool, so this plugin never sees them (see README).
 *
 * Rules (first hit wins), all driven by the rules file (EMPTY_RULES below;
 * copy spawn-guard.rules.example.json to your own file and point the
 * `rules` option at it, or save it as spawn-guard.rules.json next to this
 * file):
 *   1. gated    whole providers, model prefixes, fast-endpoint models and
 *               non-standard serving modes need an anchored owner line in
 *               the brief that names them (see ownerAsked).
 *   2. quota    a provider recorded as out of quota is denied; the message
 *               names the next spawnable model in the configured model
 *               chain. Recorded from typed quota errors a session hits
 *               (`session.step.failed`: provider.quota / go-limit /
 *               budget-limit / model-budget-limit / free-limit /
 *               chatgpt-limit, or HTTP 402; never a plain rate limit),
 *               from configured live quota readings, or by hand
 *               (`cli.ts record`). Entries expire at their reset time;
 *               `cli.ts clear <provider>` clears one by hand. A configured
 *               provider switch (rules.switches) turns a quota denial for
 *               the same model at another provider into a switch instead
 *               of a refusal.
 *   3. effort   every provider except the configured not-cheap ones must
 *               run its model at the highest variant in the live catalog
 *               (bare when it has none). The rule applies only when a
 *               catalog is available and rules.notCheapProviders names at
 *               least one provider. Models listed in rules.volumeFloor
 *               run at that floor variant or above instead.
 *
 * How (subagent tool): `tool execute.before` computes the verdict. A deny
 * rewrites the call's `agent` to the deny message, so the tool stops at its
 * first step ("Unknown agent: spawn-guard: …") before any session exists, and
 * records the call id; `permission evaluate` denies the `subagent` permission
 * for a recorded call as a backstop. A spawn wrapper can run the same check
 * through `cli.ts check`. A follow-up (sessionID) without a model is checked
 * on the child's own model and only ever switched, never denied.
 *
 * Blocks on a finding, lets the call through on its own errors: every hook
 * body is in try/catch and never throws (a throwing hook can kill a
 * session's drain).
 *
 * Options (opencode.json plugins object form), all optional:
 *   { "log": "/abs/spawn-guard.jsonl", "state": "/abs/quota.json",
 *     "chain": "/abs/model-chain.json", "rules": "/abs/rules.json",
 *     "ownerName": "Owner", "timeZone": "Europe/Istanbul",
 *     "windowQuotas": {"provider-a": "/abs/live-quota.json"},
 *     "bucketQuota": "/abs/bucket-quota.json", "bucketProvider": "openai",
 *     "catalog": "/abs/catalog.json", "api": "<backend origin override>",
 *     "apiLib": "/abs/oc-api.mjs", "record": true,
 *     "forecastConfig": "/abs/forecast-config.json",
 *     "forecastStateDir": "/abs/forecast-state" }
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { addNote, forecastNote } from "./forecast.ts"

const HOME = process.env.HOME ?? "/tmp"
export const DEFAULTS = {
  log: `${HOME}/.local/share/opencode/opencode-agency-kit/spawn-guard.jsonl`,
  state: `${HOME}/.local/state/opencode-agency-kit/spawn-guard/quota.json`,
  /** Model chain file; "" = no chain (quota denials then name no next model). */
  chain: "",
  catalog: `${HOME}/.local/state/opencode-agency-kit/spawn-guard/catalog.json`,
  opencodeConfig: `${HOME}/.config/opencode/opencode.json`,
  /** Backend origin override; empty = the apiLib helper's own default origin. */
  api: "",
  /** Module exporting `ocFetch(path, init)` for /api/model; "" = no live catalog. */
  apiLib: "",
  /** Name that opens an anchored owner line in a brief: `<ownerName> (verbatim, …): "…"`. */
  ownerName: "Owner",
  /** Time zone for reset times in messages and monthly-limit arithmetic. */
  timeZone: "Europe/Istanbul",
  forecastConfig: "",
  forecastStateDir: "",
}

/** GET /api/model on the backend with auth; throws on transport errors or non-2xx, or when no apiLib helper is configured. */
export async function fetchModelList(api: string, timeoutMs: number, apiLib: string = DEFAULTS.apiLib): Promise<unknown> {
  if (!apiLib) throw new Error("no model-catalog helper configured (set the apiLib option)")
  const lib = await import(apiLib)
  const path = api ? `${api.replace(/\/+$/, "")}/api/model` : "/api/model"
  const response: Response = await lib.ocFetch(path, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`/api/model HTTP ${response.status}`)
  return response.json()
}

export type SpawnRules = {
  /** Providers exempt from the top-variant rule. Empty or missing = the rule is off, never "every provider is cheap". */
  notCheapProviders: string[]
  /** Whole providers that need an anchored owner line. */
  gatedProviders: string[]
  /** Model base prefixes that need an anchored owner line, e.g. "provider-c/labs". */
  gatedPrefixes: string[]
  /** Providers whose `-fast` models need an anchored owner line naming "fast". */
  fastProviders: string[]
  /** Provider -> non-standard serving-mode suffixes that are gated (e.g. fast/flex modes). */
  modeGatedProviders: Record<string, string[]>
  /** Provider -> the standard serving model suggested for a gated mode. */
  standardModels: Record<string, string>
  /** Volume models that may run at this floor variant instead of the top variant. */
  volumeFloor: { variant: string; models: string[] } // no variant = no floor
  /** Same model at another provider: a quota denial switches there instead of refusing. */
  switches: Array<{ from: string; to: string }>
  /** Providers never auto-recorded from quota errors; record those by hand. */
  noAutoRecordProviders: string[]
  /** Bucket-reading window usage (percent) counted as out of quota; 0 = bucket reading unused. */
  bucketOutPercent: number
}

/**
 * Built-in rules when none are configured: empty. Without a rules file the
 * gated and effort rules allow everything (quota records still apply), and
 * the hooks log once that no rules are set. spawn-guard.rules.example.json
 * carries an invented example policy; point the `rules` option at your own
 * file to change any of it. A field present in your file — even `{}` or
 * `[]` — replaces the default for that field.
 */
export const EMPTY_RULES: SpawnRules = {
  notCheapProviders: [],
  gatedProviders: [],
  gatedPrefixes: [],
  fastProviders: [],
  modeGatedProviders: {},
  standardModels: {},
  volumeFloor: { variant: "", models: [] },
  switches: [],
  noAutoRecordProviders: [],
  bucketOutPercent: 0,
}

/** True when no rule of any kind is set. */
export function isEmptyRules(rules: SpawnRules = EMPTY_RULES): boolean {
  return (
    rules.notCheapProviders.length === 0 &&
    rules.gatedProviders.length === 0 &&
    rules.gatedPrefixes.length === 0 &&
    rules.fastProviders.length === 0 &&
    Object.keys(rules.modeGatedProviders).length === 0 &&
    Object.keys(rules.standardModels).length === 0 &&
    !rules.volumeFloor.variant &&
    rules.volumeFloor.models.length === 0 &&
    rules.switches.length === 0 &&
    rules.noAutoRecordProviders.length === 0 &&
    !rules.bucketOutPercent
  )
}

function stringList(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : fallback
}

/** Rules from an unknown JSON value, field by field over the empty defaults. A field present in the file replaces the default for that field, even when it is `{}` or `[]`. */
export function mergeRules(partial: unknown): SpawnRules {
  const d = EMPTY_RULES
  const p = (partial && typeof partial === "object" ? partial : {}) as Record<string, any>
  const has = (k: string) => Object.prototype.hasOwnProperty.call(p, k)
  const modes: Record<string, string[]> = {}
  if (has("modeGatedProviders") && p.modeGatedProviders && typeof p.modeGatedProviders === "object") {
    for (const [k, v] of Object.entries(p.modeGatedProviders)) modes[k] = stringList(v, [])
  }
  const standard: Record<string, string> = {}
  if (has("standardModels") && p.standardModels && typeof p.standardModels === "object") {
    for (const [k, v] of Object.entries(p.standardModels)) if (typeof v === "string") standard[k] = v
  }
  const switches = has("switches") && Array.isArray(p.switches)
    ? p.switches.filter((s: any) => typeof s?.from === "string" && typeof s?.to === "string").map((s: any) => ({ from: s.from, to: s.to }))
    : d.switches
  return {
    notCheapProviders: stringList(p.notCheapProviders, d.notCheapProviders),
    gatedProviders: stringList(p.gatedProviders, d.gatedProviders),
    gatedPrefixes: stringList(p.gatedPrefixes, d.gatedPrefixes),
    fastProviders: stringList(p.fastProviders, d.fastProviders),
    modeGatedProviders: has("modeGatedProviders") ? modes : d.modeGatedProviders,
    standardModels: has("standardModels") ? standard : d.standardModels,
    volumeFloor: {
      variant: typeof p.volumeFloor?.variant === "string" ? p.volumeFloor.variant : d.volumeFloor.variant,
      models: stringList(p.volumeFloor?.models, d.volumeFloor.models),
    },
    switches,
    noAutoRecordProviders: stringList(p.noAutoRecordProviders, d.noAutoRecordProviders),
    bucketOutPercent: typeof p.bucketOutPercent === "number" && Number.isFinite(p.bucketOutPercent) ? p.bucketOutPercent : d.bucketOutPercent,
  }
}

/** Load rules from `path`, else spawn-guard.rules.json next to this file, else the defaults. Never throws. */
export function loadRules(path?: string): SpawnRules {
  const candidates = path ? [path] : [join(dirname(fileURLToPath(import.meta.url)), "spawn-guard.rules.json")]
  for (const candidate of candidates) {
    try {
      return mergeRules(JSON.parse(readFileSync(candidate, "utf8")))
    } catch {
      // missing or unreadable: next candidate, then the built-in defaults
    }
  }
  return EMPTY_RULES
}

/** OpenCode's typed quota errors (its error mapper's QuotaExceeded family). Rate limits are `provider.rate-limit`. */
export const QUOTA_ERROR_TYPES = new Set([
  "provider.quota",
  "provider.go-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
  "provider.free-limit",
  "provider.chatgpt-limit",
])
/** A model id that makes the checker throw on purpose: the live fail-open probe. Never spawnable. */
export const SELFTEST_THROW_MODEL = "spawn-guard-selftest/throw"

const MAX_LOG_BYTES = 10 * 1024 * 1024
const MAX_PENDING = 512
const MAX_SESSIONS = 4096
const FOLLOW_UP_READ_MS = 1000
export const CATALOG_MAX_AGE_MS = 3600_000
const CATALOG_REFRESH_MS = 10 * 60_000
/**
 * Right after a plugin (re)load the service can briefly serve /api/model
 * without the other plugins' model transforms (a longer, raw model list).
 * No catalog fetch in this window.
 */
const CATALOG_SETTLE_MS = 60_000

// ---------------------------------------------------------------- model refs

export type ModelRef = { provider: string; id: string; variant: string; base: string; raw: string }

export function parseModel(raw: unknown): ModelRef | undefined {
  if (typeof raw !== "string") return undefined
  const text = raw.trim()
  if (!text) return undefined
  const hash = text.indexOf("#")
  const base = hash >= 0 ? text.slice(0, hash) : text
  const variant = hash >= 0 ? text.slice(hash + 1).trim() : ""
  const slash = base.indexOf("/")
  if (slash <= 0) return { provider: "", id: base, variant, base, raw: text }
  return { provider: base.slice(0, slash), id: base.slice(slash + 1), variant, base, raw: text }
}

/** Held to the top variant: any provider the rules do not exempt. Rules that exempt nobody have not said which providers are cheap, so nobody is. */
export const isCheap = (ref: ModelRef, rules: SpawnRules = EMPTY_RULES) =>
  ref.provider !== "" && rules.notCheapProviders.length > 0 && !rules.notCheapProviders.includes(ref.provider)

/** A "fast" endpoint model of a provider listed in rules.fastProviders (fast endpoints burn the plan allowance quickly). */
export const gatedFast = (ref: ModelRef, rules: SpawnRules = EMPTY_RULES) =>
  rules.fastProviders.includes(ref.provider) && /-fast(?=$|[-.])/i.test(ref.id)
export const nonFastBase = (ref: ModelRef) => `${ref.provider}/${ref.id.replace(/-fast(?=$|[-.])/i, "")}`

/** A non-standard serving mode of a provider listed in rules.modeGatedProviders, e.g. a "-flex" or "-ultra-fast" suffix. */
export function gatedMode(ref: ModelRef, rules: SpawnRules = EMPTY_RULES): boolean {
  const modes = rules.modeGatedProviders[ref.provider]
  if (!modes) return false
  for (const m of ref.id.matchAll(/-((?:ultra-?)?[a-z]+)(?=$|[-.])/gi)) {
    const suffix = m[1].toLowerCase()
    if (modes.includes(suffix) || modes.includes(suffix.replace(/^ultra-?/, ""))) return true
  }
  return false
}

// ------------------------------------------------------------ live catalog

/** provider/id -> variant ids, from the live model catalog. */
export type Catalog = Map<string, string[]>

const VARIANT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
const variantRank = (id: string) => {
  const i = VARIANT_ORDER.indexOf(id)
  return i >= 0 ? i : 4.5 // unknown ids (e.g. "thinking") sit above high, below xhigh
}

/** The highest variant of a list, or "" when there is none. */
export function topVariant(variants: string[]): string {
  let best = ""
  for (const v of variants) if (!best || variantRank(v) > variantRank(best)) best = v
  return best
}

/** Normalize a /api/model or ctx.model.list() result into a Catalog. */
export function catalogFromList(result: unknown): Catalog | undefined {
  const r = result as any
  const list = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.models) ? r.models : undefined
  if (!list || list.length === 0) return undefined
  const out: Catalog = new Map()
  for (const m of list) {
    const provider = m?.providerID
    const id = m?.id ?? m?.modelID
    if (typeof provider !== "string" || typeof id !== "string") continue
    const variants = Array.isArray(m?.variants) ? m.variants.map((v: any) => (typeof v === "string" ? v : v?.id)).filter((v: unknown) => typeof v === "string") : []
    out.set(`${provider}/${id}`, variants)
  }
  return out.size > 0 ? out : undefined
}

export function writeCatalogFile(path: string, catalog: Catalog, now = Date.now()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ takenAt: now, models: Object.fromEntries(catalog) })}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

export function readCatalogFile(path: string, now = Date.now(), maxAge = CATALOG_MAX_AGE_MS): Catalog | undefined {
  try {
    if (!existsSync(path)) return undefined
    const data = JSON.parse(readFileSync(path, "utf8"))
    if (!(Number(data?.takenAt) > now - maxAge)) return undefined
    const out: Catalog = new Map()
    for (const [key, variants] of Object.entries<any>(data?.models ?? {})) if (Array.isArray(variants)) out.set(key, variants)
    return out.size > 0 ? out : undefined
  } catch {
    return undefined
  }
}

// ------------------------------------------------- gated: the owner's anchored line

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The quoted text of each anchored `<ownerName> (verbatim, …): "…"` line, lowercased. */
export function ownerQuotes(brief: unknown, ownerName = DEFAULTS.ownerName): string[] {
  if (typeof brief !== "string" || !brief) return []
  const lineRe = new RegExp(`^\\s*(?:[-*>•]\\s*)*${escapeRegExp(ownerName)}\\s*\\(verbatim\\b[^)]*\\)\\s*:?\\s*(.*)$`, "i")
  const out: string[] = []
  for (const line of brief.split(/\r?\n/)) {
    const m = lineRe.exec(line)
    if (!m) continue
    const rest = m[1]
    const open = rest.search(/["“]/)
    if (open < 0) continue
    const tail = rest.slice(open + 1)
    let close = -1
    for (let i = tail.length - 1; i >= 0; i--) if (tail[i] === '"' || tail[i] === "”") { close = i; break }
    out.push((close >= 0 ? tail.slice(0, close) : tail).toLowerCase())
  }
  return out
}

export function isGated(ref: ModelRef, rules: SpawnRules = EMPTY_RULES): boolean {
  const base = ref.base.toLowerCase()
  return (
    rules.gatedProviders.includes(ref.provider) ||
    rules.gatedPrefixes.some((p) => base.startsWith(p.toLowerCase())) ||
    gatedFast(ref, rules) ||
    gatedMode(ref, rules)
  )
}

/** True when an anchored owner (verbatim) quote names this gated model. */
export function ownerAsked(ref: ModelRef, brief: unknown, rules: SpawnRules = EMPTY_RULES, ownerName = DEFAULTS.ownerName): boolean {
  const quotes = ownerQuotes(brief, ownerName)
  if (quotes.length === 0) return false
  const exact = [ref.base, ref.id].map((n) => n.toLowerCase())
  for (const q of quotes) {
    if (exact.some((n) => n.length >= 3 && q.includes(n))) return true
    if (gatedFast(ref, rules)) {
      // "fast" counts, "non-fast" / "not fast" / "no fast" does not
      const cleaned = q.replace(/\b(?:non|not|no)[-\s]+fast\b/g, " ")
      if (/\bfast\b/.test(cleaned)) return true
      continue
    }
    if (rules.gatedProviders.includes(ref.provider)) {
      const last = (ref.id.split("/").pop() ?? "").toLowerCase()
      if (q.includes(ref.provider) || (last.length >= 3 && q.includes(last))) return true
      continue
    }
    // A gated prefix: its keyword (the first word after the provider) counts.
    for (const prefix of rules.gatedPrefixes) {
      if (!ref.base.toLowerCase().startsWith(prefix.toLowerCase())) continue
      const keyword = (prefix.split("/")[1] ?? "").split(/[^a-z]/i)[0].toLowerCase()
      if (keyword && new RegExp(`\\b${escapeRegExp(keyword)}\\b`).test(q)) return true
    }
  }
  return false
}

const VARIANT_WORDS = new Set(VARIANT_ORDER)

/** Words that name a model's family: the letter tokens of its last id segment (small, large, …) and the id itself. */
export function familyNames(ref: ModelRef): string[] {
  const last = (ref.id.split("/").pop() ?? ref.id).toLowerCase()
  const tokens = last.split(/[-_.\s]+/).filter((t) => /[a-z]/.test(t) && t.length >= 3 && !VARIANT_WORDS.has(t) && t !== "fast")
  return [...new Set([ref.id.toLowerCase(), last, ...tokens])]
}

/**
 * A variant below the top passes only when an anchored owner (verbatim)
 * quote names that variant and the model family, for example a comparison
 * line: "Run model-small at max and high in this comparison."
 */
export function ownerAllowsVariant(ref: ModelRef, brief: unknown, ownerName = DEFAULTS.ownerName): boolean {
  if (!ref.variant) return false
  const variant = new RegExp(`(?:^|[^a-z0-9])${ref.variant.toLowerCase().replace(/[^a-z0-9]/g, "")}(?:$|[^a-z0-9])`)
  const families = familyNames(ref)
  return ownerQuotes(brief, ownerName).some((q) => variant.test(q) && families.some((f) => q.includes(f)))
}

// ------------------------------------------------------------- quota state

export type QuotaEntry = { until: string; recordedAt: string; reason: string; source: string }
export type QuotaState = { providers: Record<string, QuotaEntry>; cleared: Record<string, string> }

const emptyState = (): QuotaState => ({ providers: {}, cleared: {} })

export function readState(path: string): QuotaState {
  try {
    if (!existsSync(path)) return emptyState()
    const data = JSON.parse(readFileSync(path, "utf8"))
    return {
      providers: data && typeof data.providers === "object" && data.providers ? data.providers : {},
      cleared: data && typeof data.cleared === "object" && data.cleared ? data.cleared : {},
    }
  } catch {
    return emptyState()
  }
}

export function writeState(path: string, state: QuotaState, now = Date.now()): void {
  // prune expired entries so the file stays the live list
  for (const [provider, entry] of Object.entries(state.providers)) {
    if (!(Date.parse(entry?.until) > now)) delete state.providers[provider]
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // best effort
  }
}

export type Exhausted = { provider: string; until: number; reason: string; source: string }

/** A plan window reading: a rate-limited window that has not reset yet. */
function planExhausted(provider: string, name: string, path: string, clearedAt: number, now: number): Exhausted | undefined {
  try {
    if (!existsSync(path)) return undefined
    const data = JSON.parse(readFileSync(path, "utf8"))
    const takenAt = Number(data?.takenAt ?? 0)
    if (!(takenAt > clearedAt)) return undefined
    let worst: Exhausted | undefined
    for (const [key, window] of Object.entries<any>(data?.windows ?? {})) {
      const resets = Number(window?.resetsAt ?? 0) * 1000
      const limited = window?.status === "rate-limited" || Number(window?.percent) >= 100
      if (limited && resets > now && (!worst || resets > worst.until)) {
        worst = { provider, until: resets, reason: `${name} ${key} limit (live quota reading)`, source: "window quota reading" }
      }
    }
    return worst
  } catch {
    return undefined
  }
}

/**
 * Bucket plan reading: out from rules.bucketOutPercent on. The bucket shape
 * comes from a provider that meters this client under a shared limit and
 * reports only one bucket, which can read well below the real refusal point.
 */
/** The reading is renewed every few minutes, so a clear by hand holds this long (a refusal still records at once). */
const BUCKET_CLEAR_MS = 5 * 3600_000

/** The last bucket reading: a window at or over the configured percent that has not reset yet. */
export function bucketExhausted(path: string, clearedAt: number, now = Date.now(), rules: SpawnRules = EMPTY_RULES, provider = "openai"): Exhausted | undefined {
  if (!rules.bucketOutPercent) return undefined
  try {
    if (!existsSync(path)) return undefined
    const data = JSON.parse(readFileSync(path, "utf8"))
    if (clearedAt > now - BUCKET_CLEAR_MS) return undefined
    let worst: Exhausted | undefined
    for (const bucket of Object.values<any>(data?.buckets ?? {})) {
      for (const window of [bucket?.primary, bucket?.secondary]) {
        const percent = Number(window?.usedPercent)
        const resets = Number(window?.resetsAt ?? 0) * 1000
        if (percent >= rules.bucketOutPercent && resets > now && (!worst || resets > worst.until)) {
          const name = Number(window.windowMinutes) >= 10080 ? "weekly" : `${Math.round(Number(window.windowMinutes) / 60)}-hour`
          worst = {
            provider, until: resets, source: "bucket quota reading",
            reason: `bucket ${name} window at ${percent} %, counted as out from ${rules.bucketOutPercent} % because the meter reads low for this client`,
          }
        }
      }
    }
    return worst
  } catch {
    return undefined
  }
}

export function exhausted(
  provider: string,
  opts: { state: string; windowQuotas?: Record<string, string>; bucketQuota?: string; bucketProvider?: string; rules?: SpawnRules },
  now = Date.now()
): Exhausted | undefined {
  if (!provider) return undefined
  const state = readState(opts.state)
  const entry = state.providers[provider]
  if (entry && Date.parse(entry.until) > now) {
    return { provider, until: Date.parse(entry.until), reason: entry.reason, source: entry.source }
  }
  const windowPath = opts.windowQuotas?.[provider]
  if (windowPath) {
    const cleared = Date.parse(state.cleared[provider] ?? "") || 0
    return planExhausted(provider, provider, windowPath, cleared, now)
  }
  const bucketProvider = opts.bucketProvider ?? "openai"
  if (provider === bucketProvider && opts.bucketQuota) {
    return bucketExhausted(opts.bucketQuota, Date.parse(state.cleared[provider] ?? "") || 0, now, opts.rules ?? EMPTY_RULES, provider)
  }
  return undefined
}

// ------------------------------------------------------- quota error parse

export type QuotaHit = { provider: string; until: number; reason: string }

/** Offset (ms) of `timeZone` at instant `at`: wall clock there minus UTC. */
function tzOffsetMs(timeZone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(at))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"))
  return asUTC - Math.floor(at / 1000) * 1000
}

/** Start of next month in `timeZone`, as epoch ms. */
export function nextMonthStart(now = Date.now(), timeZone = DEFAULTS.timeZone): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(new Date(now))
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const utcMidnight = Date.UTC(get("year"), get("month"), 1) // month is 1-based here: Date.UTC month arg = next month
  return utcMidnight - tzOffsetMs(timeZone, utcMidnight)
}

const FIVE_HOURS_MS = 5 * 3600_000

/**
 * When a switch-target provider's refusal ends: the open session window's
 * reset from its live reading, else five hours. The error does not say
 * which limit it was; a used-up month is held by the reading itself.
 */
export function sessionWindowReset(path: string, now = Date.now()): number {
  try {
    const resets = Number(JSON.parse(readFileSync(path, "utf8"))?.windows?.session?.resetsAt) * 1000
    if (resets > now && resets < now + FIVE_HOURS_MS) return resets
  } catch {
    // no reading: the plain five hours
  }
  return now + FIVE_HOURS_MS
}

/** Longer than any plan window: a wait beyond this is a broken value, not a reset. */
const MAX_WAIT_MS = 32 * 86_400_000

/** The wait in an error's stored body (e.g. `"retry-after":"172800"`, seconds), as ms, or 0. */
export function bodyRetryMs(body: unknown): number {
  const m = /"retry-after"\s*:\s*"?(\d+)/i.exec(String(body ?? ""))
  const ms = m ? Number(m[1]) * 1000 : 0
  return ms <= MAX_WAIT_MS ? ms : 0
}

/** When the window an error names resets, from the live reading; 0 when unknown. The reading may predate the refusal, so its percentage is not asked. */
export function namedWindowReset(path: string, text: string, now = Date.now()): number {
  try {
    const key = /monthly/i.test(text) ? "monthly" : /weekly/i.test(text) ? "weekly" : "rolling"
    const resets = Number(JSON.parse(readFileSync(path, "utf8"))?.windows?.[key]?.resetsAt) * 1000
    return resets > now && resets <= now + MAX_WAIT_MS ? resets : 0
  } catch {
    return 0
  }
}

/**
 * A step error that means "this provider is out of quota", or undefined.
 * Only typed quota errors or an HTTP 402 count; a plain rate limit
 * (`provider.rate-limit`) and an error without an HTTP status never do, so a
 * transient 429 cannot block a healthy provider. Exception: `provider.go-limit`
 * is Go's own word for it and arrives without a status when the refusal comes
 * inside the stream (the 429 is then only in the body). A real quota error that
 * OpenCode types as a rate limit needs `cli.ts record` by hand. A switch
 * target provider also answers 412 for a suspended account (no credits
 * left past the plan): that counts for switch targets only.
 */
export function classifyQuotaError(error: any, provider: string, now = Date.now(), sessionQuota = "", namedQuota = "", rules: SpawnRules = EMPTY_RULES, timeZone = DEFAULTS.timeZone): QuotaHit | undefined {
  if (!error || typeof error !== "object") return undefined
  const type = String(error.type ?? "")
  const status = Number(error.status ?? 0)
  if ((!(status > 0) && type !== "provider.go-limit") || type === "provider.rate-limit") return undefined
  if (!(QUOTA_ERROR_TYPES.has(type) || status === 402 || (rules.switches.some((s) => s.to.split("/")[0] === provider) && status === 412))) return undefined
  const target = type === "provider.go-limit" ? "opencode-go" : provider
  if (!target || rules.noAutoRecordProviders.includes(target)) return undefined
  const text = `${String(error.message ?? "")}\n${String(error.response?.body ?? "")}`.slice(0, 4000)
  const given = Number(error.retryAfterMs ?? 0)
  const retry = (given <= MAX_WAIT_MS && given) || bodyRetryMs(error.response?.body)
  let until: number
  if (retry > 0) until = now + retry
  else if (rules.switches.some((s) => s.to.startsWith(`${target}/`))) until = sessionWindowReset(sessionQuota, now) // its month is the plan's, not the calendar's
  else if (target === "opencode-go") until = namedWindowReset(namedQuota, text, now) || now + FIVE_HOURS_MS // too short heals itself, too long blocks the plan after its reset
  else if (/monthly/i.test(text)) until = nextMonthStart(now, timeZone)
  else if (/weekly/i.test(text)) until = now + 7 * 86_400_000
  else if (/daily/i.test(text)) until = now + 86_400_000
  else until = now + FIVE_HOURS_MS
  const period = /monthly/i.test(text) ? "monthly" : /weekly/i.test(text) ? "weekly" : /daily/i.test(text) ? "daily" : ""
  const reason = `${type || `HTTP ${status}`}${period ? ` (${period} limit)` : ""}`
  return { provider: target, until, reason }
}

export function recordQuota(path: string, hit: QuotaHit, source: string, now = Date.now()): boolean {
  const state = readState(path)
  const current = state.providers[hit.provider]
  if (current && Date.parse(current.until) >= hit.until) return false
  state.providers[hit.provider] = {
    until: new Date(hit.until).toISOString(),
    recordedAt: new Date(now).toISOString(),
    reason: hit.reason,
    source,
  }
  writeState(path, state, now)
  return true
}

export function clearQuota(path: string, provider: string, now = Date.now()): void {
  const state = readState(path)
  delete state.providers[provider]
  state.cleared[provider] = new Date(now).toISOString()
  writeState(path, state, now)
}

// ------------------------------------------------------------- effort rule

/** A volume model that may run at the configured floor variant (rules.volumeFloor). */
export const isDsVolume = (ref: ModelRef, rules: SpawnRules = EMPTY_RULES) => {
  const base = ref.base.toLowerCase()
  return rules.volumeFloor.models.some((m) => m.toLowerCase() === base)
}

export type EffortFix = { fixed: string; top: string; source: "catalog" | "static"; floor?: boolean }

/** The corrected model string when a cheap model is below its top variant (volume models: below the floor);
 *  undefined when there is nothing to correct, no catalog, or no rule that says so. */
export function effortFix(ref: ModelRef, catalog?: Catalog, rules: SpawnRules = EMPTY_RULES): EffortFix | undefined {
  if (!catalog || isEmptyRules(rules)) return undefined // no catalog or no rules: nothing to hold a model to
  if (!ref.provider || rules.notCheapProviders.includes(ref.provider)) return undefined
  if (isDsVolume(ref, rules)) {
    const floorVariant = rules.volumeFloor.variant
    if (!floorVariant) return undefined // volume models listed without a floor: no floor to hold them to
    const listed = catalog?.get(ref.base)
    const real = !listed || listed.includes(ref.variant)
    if (ref.variant && real && variantRank(ref.variant) >= variantRank(floorVariant)) return undefined
    const floor = !listed || listed.includes(floorVariant) ? floorVariant : topVariant(listed)
    return { fixed: floor ? `${ref.base}#${floor}` : ref.base, top: floor, source: listed ? "catalog" : "static", floor: true }
  }
  if (!isCheap(ref, rules)) return undefined
  const variants = catalog?.get(ref.base)
  if (variants) {
    if (variants.length === 0) return undefined // no variants: bare (or anything OpenCode accepts)
    const top = topVariant(variants)
    return ref.variant === top ? undefined : { fixed: `${ref.base}#${top}`, top, source: "catalog" }
  }
  return ref.variant === "max" ? undefined : { fixed: `${ref.base}#max`, top: "max", source: "static" }
}

/** `base` at its top variant from the catalog; bare when the catalog lists no variants, or when there is no catalog. */
export function atTop(base: string, catalog?: Catalog): string {
  const variants = catalog?.get(base)
  if (variants) return variants.length ? `${base}#${topVariant(variants)}` : base
  return base
}

/** The variant a spawn onto `base` should use: the floor variant for a volume model, else its top variant. */
export function preferred(base: string, catalog?: Catalog, rules: SpawnRules = EMPTY_RULES): string {
  const ref = parseModel(base)
  if (ref && isDsVolume(ref, rules)) {
    if (catalog) return effortFix({ ...ref, variant: "" }, catalog, rules)?.fixed ?? base
    return rules.volumeFloor.variant ? `${base}#${rules.volumeFloor.variant}` : base
  }
  return atTop(base, catalog)
}

// ------------------------------------------------------------- model chain

/**
 * Spawnable models of the configured model chain file in chain order:
 * primary, then `fallback_order` (the conversation chain), or for the
 * volume coding models `coding_fallback_order` (absent = the conversation
 * order; a model the catalog does not know is left out). Cheap ones as
 * written when they pass the effort rule, else corrected.
 */
export function chainModels(path: string, catalog?: Catalog, coding = false, rules: SpawnRules = EMPTY_RULES): string[] {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"))
    const pool = new Map<string, string>()
    for (const entry of data?.pool ?? []) if (entry?.id && typeof entry.model === "string") pool.set(entry.id, entry.model)
    const order = [data?.primary ?? data?.pool?.[0]?.id, ...((coding && data?.coding_fallback_order) || (data?.fallback_order ?? []))]
    const out: string[] = []
    for (const id of order) {
      const ref = parseModel(pool.get(id))
      if (!ref || !ref.provider || ref.raw.includes(":")) continue // a "provider:model" entry is a stateless API lane, not a spawn
      if (coding && catalog && !catalog.has(ref.base)) continue
      const model = !isCheap(ref, rules) ? ref.raw : effortFix(ref, catalog, rules) || catalog?.get(ref.base)?.length === 0 ? preferred(ref.base, catalog, rules) : ref.raw
      if (!out.includes(model)) out.push(model)
    }
    return out
  } catch {
    return []
  }
}

export function nextModel(denied: ModelRef, chain: string[], isOut: (provider: string) => boolean): string | undefined {
  const index = chain.findIndex((m) => parseModel(m)?.base === denied.base)
  const ordered = index >= 0 ? [...chain.slice(index + 1), ...chain.slice(0, index)] : chain
  return ordered.find((m) => {
    const ref = parseModel(m)
    return ref && ref.provider !== denied.provider && !isOut(ref.provider)
  })
}

// ------------------------------------------------- agent default (spawn without --model)

/** A config model selection (string or {providerID, model|id, variant}) as "provider/id[#variant]". */
export function selectionString(selection: unknown): string | undefined {
  if (typeof selection === "string") return selection.trim() || undefined
  const s = selection as any
  if (!s || typeof s !== "object") return undefined
  const id = s.model ?? s.id
  if (typeof s.providerID !== "string" || typeof id !== "string") return undefined
  return `${s.providerID}/${id}${typeof s.variant === "string" && s.variant ? `#${s.variant}` : ""}`
}

/** The model a spawn without --model runs on: the agent's (or default agent's) configured model, else the top-level model. */
export function agentDefaultModel(configPath: string, agent?: string): { agent: string; model?: string } {
  const config = JSON.parse(readFileSync(configPath, "utf8"))
  const name = agent && agent.trim() ? agent.trim() : String(config?.default_agent ?? "build")
  const agents = config?.agents ?? config?.agent ?? {}
  const own = selectionString(agents?.[name]?.model)
  return { agent: name, model: own ?? selectionString(config?.model) }
}

// ------------------------------------------------------------------ verdict

/** `switchTo`: the caller may run the spawn on this model instead of refusing it; `note` then says so. */
export type Verdict = { rule: "gated" | "quota" | "effort"; message: string; suggestion?: string; switchTo?: string; note?: string }
export type CheckOptions = { state: string; chain: string; windowQuotas?: Record<string, string>; bucketQuota?: string; bucketProvider?: string; catalog?: Catalog; rules?: SpawnRules; ownerName?: string; timeZone?: string }

const fmt = (ms: number, timeZone: string = DEFAULTS.timeZone) => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(ms))
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ""
    return `${get("day")}.${get("month")}.${get("year")} ${get("hour")}:${get("minute")}`
  } catch {
    return new Date(ms).toISOString()
  }
}

/** Deny verdict for a spawn onto `model` with brief `brief`, or undefined to allow. Throws only on its own bugs. */
export function check(model: unknown, brief: unknown, opts: CheckOptions, now = Date.now()): Verdict | undefined {
  const ref = parseModel(model)
  if (!ref) return undefined // no explicit model: callers check the agent default themselves
  if (ref.raw === SELFTEST_THROW_MODEL) throw new Error("spawn-guard selftest: deliberate checker error")
  const rules = opts.rules ?? EMPTY_RULES
  const ownerName = opts.ownerName ?? DEFAULTS.ownerName
  const marker = `${ownerName} (verbatim, DD.MM HH:MM): "…"`
  if (isGated(ref, rules) && !ownerAsked(ref, brief, rules, ownerName)) {
    if (gatedFast(ref, rules)) {
      const plain = preferred(nonFastBase(ref), opts.catalog, rules)
      return {
        rule: "gated",
        suggestion: plain,
        message:
          `spawn-guard: "${ref.raw}" is a fast-endpoint model; fast endpoints burn the plan allowance quickly and stay off unless ` +
          `an anchored owner line names "fast" or this model. The line starts a brief line and looks like: ${marker}. Use model "${plain}". Nothing was spawned.`,
      }
    }
    if (gatedMode(ref, rules)) {
      const standard = rules.standardModels[ref.provider]
      const plain = preferred(standard ?? ref.base, opts.catalog, rules)
      return {
        rule: "gated",
        suggestion: plain,
        message:
          `spawn-guard: "${ref.raw}" is not the standard serving mode for "${ref.provider}"; only the standard model runs here ` +
          `(no fast, ultrafast, flex or spot modes). Use model "${plain}". Nothing was spawned.`,
      }
    }
    return {
      rule: "gated",
      message:
        `spawn-guard: "${ref.raw}" needs the owner's explicit ask. The brief needs a line that starts with ${marker} ` +
        `and names it inside the quote. Nothing was spawned.`,
    }
  }
  const out = exhausted(ref.provider, { ...opts, rules }, now)
  if (out) {
    const coding = isDsVolume(ref, rules) // the volume models are the coding lane; other work keeps the conversation order
    const chain = chainModels(opts.chain, opts.catalog, coding, rules)
    const next = nextModel(ref, chain, (p) => exhausted(p, { ...opts, rules }, now) !== undefined)
    const notCheap = rules.notCheapProviders.includes(ref.provider)
      ? " Work on this provider never moves to a cheap model silently: pause it or ask the owner."
      : ""
    // Same model at another provider (a configured switch): switched, not refused. Below the floor variant it is refused like everywhere.
    const pair = rules.switches.find((s) => s.from === ref.base)
    const same = pair && parseModel(next)?.base === pair.to && !effortFix(ref, opts.catalog, rules)
    const switchTo = same && pair ? `${pair.to}${ref.variant ? `#${ref.variant}` : ""}` : undefined
    return {
      rule: "quota",
      suggestion: next,
      ...(switchTo && {
        switchTo,
        note:
          `spawn-guard: "${ref.provider}" is out of quota until ${fmt(out.until, opts.timeZone)} (${out.reason}), so this spawn runs on "${switchTo}" ` +
          `(the same model at another provider) instead of "${ref.raw}".`,
      }),
      message:
        `spawn-guard: provider "${ref.provider}" is out of quota until ${fmt(out.until, opts.timeZone)} (${out.reason}; source ${out.source}). ` +
        (next ? `Next model in the model chain${coding ? " (coding order)" : ""}: "${next}".` : `No spawnable model left in the model chain; ask the owner.`) +
        notCheap +
        ` Clear by hand once it works again: run cli.ts clear ${ref.provider} from the spawn-guard package. Nothing was spawned.`,
    }
  }
  const fix = effortFix(ref, opts.catalog, rules)
  if (fix) {
    const listed = opts.catalog?.get(ref.base)
    const realVariant = !listed || listed.includes(ref.variant)
    if (realVariant && ownerAllowsVariant(ref, brief, ownerName)) return undefined // e.g. a comparison's lower arm
    if (fix.floor) {
      return {
        rule: "effort",
        suggestion: fix.fixed,
        message:
          `spawn-guard: "${ref.raw}" is a volume model ${ref.variant ? `at #${ref.variant}` : "without a variant"}; ` +
          `these run at #${rules.volumeFloor.variant} or above. Use model "${fix.fixed}". ` +
          `A lower variant needs a brief line that starts with ${marker} and names the variant and the ` +
          `model family inside the quote. Nothing was spawned.`,
      }
    }
    const where = fix.source === "catalog" ? `its top variant is #${fix.top}` : `the catalog does not list it, so #max is assumed`
    return {
      rule: "effort",
      suggestion: fix.fixed,
      message:
        `spawn-guard: "${ref.raw}" is a cheap model ${ref.variant ? `at #${ref.variant}` : "without a variant"} (${where}); ` +
        `cheap models run only at their highest effort. Use model "${fix.fixed}". ` +
        `A lower variant (e.g. a comparison's lower arm) needs a brief line that starts with ` +
        `${marker} and names the variant and the model family inside the quote. Nothing was spawned.`,
    }
  }
  return undefined
}

// --------------------------------------------------------------------- hooks

type Options = { log?: string; state?: string; chain?: string; rules?: string | SpawnRules; ownerName?: string; timeZone?: string; windowQuotas?: Record<string, string>; bucketQuota?: string; bucketProvider?: string; catalog?: string; api?: string; apiLib?: string; record?: boolean; forecastConfig?: string; forecastStateDir?: string }
type BeforeEvent = { tool?: unknown; sessionID?: unknown; id?: unknown; input?: unknown }
type EvalEvent = { sessionID?: unknown; action?: unknown; source?: { id?: unknown }; effect?: unknown; message?: unknown }

const SUBAGENT_TOOLS = new Set(["subagent"])

export function resolveOptions(options: Options = {}) {
  const pick = (value: unknown, fallback: string) => (typeof value === "string" && value.startsWith("/") ? value : fallback)
  const text = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value.trim() : fallback)
  const windowQuotas: Record<string, string> = {}
  if (options.windowQuotas && typeof options.windowQuotas === "object") {
    for (const [k, v] of Object.entries(options.windowQuotas)) if (typeof v === "string" && v.startsWith("/")) windowQuotas[k] = v
  }
  return {
    log: pick(options.log, DEFAULTS.log),
    state: pick(options.state, DEFAULTS.state),
    chain: pick(options.chain, DEFAULTS.chain),
    windowQuotas,
    bucketQuota: pick(options.bucketQuota, ""),
    bucketProvider: text(options.bucketProvider, "openai"),
    catalogFile: pick(options.catalog, DEFAULTS.catalog),
    api: text(options.api, DEFAULTS.api),
    apiLib: pick(options.apiLib, ""),
    rules: typeof options.rules === "string" && options.rules ? loadRules(options.rules) : options.rules && typeof options.rules === "object" ? mergeRules(options.rules) : loadRules(undefined),
    ownerName: text(options.ownerName, DEFAULTS.ownerName),
    timeZone: text(options.timeZone, DEFAULTS.timeZone),
    forecastConfig: text(options.forecastConfig, DEFAULTS.forecastConfig),
    forecastStateDir: text(options.forecastStateDir, DEFAULTS.forecastStateDir),
    record: options.record !== false,
  }
}

export function makeLogger(path: string) {
  // Rule, model and ids only: never the brief.
  return (record: Record<string, unknown>) => {
    try {
      try {
        if (statSync(path).size > MAX_LOG_BYTES) return
      } catch {
        mkdirSync(dirname(path), { recursive: true })
      }
      appendFileSync(path, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, { mode: 0o600 })
    } catch {
      // logging never breaks a session
    }
  }
}

export function createHooks(options: Options = {}, listModels?: () => Promise<unknown>, getSession?: (id: string) => Promise<any>) {
  const opts = resolveOptions(options)
  const log = makeLogger(opts.log)
  if (isEmptyRules(opts.rules)) log({ action: "rules-empty", note: "no spawn rules configured; gated and effort checks are off" })
  const pending = new Map<string, string>() // call id -> deny message
  const switched = new Map<string, string>() // call id -> note for the answer
  const sessionModel = new Map<string, string>() // session id -> "provider/id[#variant]" of its last step
  const cache: { catalog?: Catalog; at: number; loading: boolean } = { catalog: undefined, at: 0, loading: false }
  const startedAt = Date.now()

  /** Refresh the in-memory catalog in the background (never awaited by a hook). */
  const refreshCatalog = async () => {
    if (!listModels || cache.loading) return
    cache.loading = true
    try {
      const catalog = catalogFromList(await listModels())
      if (catalog) {
        cache.catalog = catalog
        cache.at = Date.now()
        try {
          writeCatalogFile(opts.catalogFile, catalog)
        } catch {
          // the cached catalog file stays what the CLI uses
        }
      }
    } catch (error) {
      log({ action: "hook-error", stage: "catalog", error: String((error as Error)?.message ?? error).slice(0, 200) })
    } finally {
      cache.loading = false
    }
  }

  const currentCatalog = (): Catalog | undefined => {
    if (Date.now() - startedAt > CATALOG_SETTLE_MS && Date.now() - cache.at > CATALOG_REFRESH_MS) void refreshCatalog()
    if (cache.catalog) return cache.catalog
    const fromFile = readCatalogFile(opts.catalogFile)
    if (fromFile && !cache.catalog) {
      cache.catalog = fromFile
      // keep cache.at as is: the in-memory refresh still runs
    }
    return fromFile
  }

  const noteSwitch = (id: string, note: string) => {
    if (!id) return
    if (switched.size >= MAX_PENDING) switched.delete(switched.keys().next().value as string)
    switched.set(id, note)
  }

  /**
   * A follow-up to a child without a model: it would go on with the child's own
   * model, so a lane that stopped on a provider limit would run into it again.
   * Switches it like a new spawn when a rules switch applies; never denies,
   * whatever the check says. Only on the server's word (1 s): no answer, or a
   * follow-up that names another agent = left alone.
   */
  const followUp = async (event: BeforeEvent, input: Record<string, unknown>, child: string) => {
    try {
      if (!getSession) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), FOLLOW_UP_READ_MS) })
      const answer = await Promise.race([getSession(child).catch(() => undefined), late])
      clearTimeout(timer)
      const session = answer?.data ?? answer
      // another agent brings its own model (a reviewer on a larger one); an explicit model here would beat it
      if (input.agent && input.agent !== session?.agent) return
      const model = selectionString(session?.model)
      const verdict = check(model, input.prompt, { ...opts, catalog: currentCatalog() })
      if (!verdict?.switchTo) return
      const id = String(event?.id ?? "")
      noteSwitch(id, (verdict.note ?? "").replace("this spawn runs on", "this session goes on, with its context, on"))
      event.input = { ...input, model: verdict.switchTo }
      log({ action: "switched", rule: verdict.rule, tool: "subagent", followUp: child, model, to: verdict.switchTo, session: String(event?.sessionID ?? ""), call: id })
    } catch (error) {
      log({ action: "hook-error", stage: "follow-up", error: String((error as Error)?.message ?? error).slice(0, 200) })
    }
  }

  /** Returns a promise only for a follow-up without a model (OpenCode waits for it); everything else is decided at once. */
  const before = (event: BeforeEvent): void | Promise<void> => {
    try {
      const tool = String(event?.tool ?? "")
      if (!SUBAGENT_TOOLS.has(tool)) return
      const input = event?.input && typeof event.input === "object" ? (event.input as Record<string, unknown>) : undefined
      if (!input) return
      const model = input.model
      if (model === undefined || model === "") {
        if (typeof input.sessionID === "string" && input.sessionID) return followUp(event, input, input.sessionID)
        return
      }
      const verdict = check(model, input.prompt, { ...opts, catalog: currentCatalog() })
      if (!verdict) {
        log({ action: "allowed", tool, model: String(model), session: String(event?.sessionID ?? ""), call: String(event?.id ?? "") })
        return
      }
      const id = String(event?.id ?? "")
      if (verdict.switchTo) {
        noteSwitch(id, verdict.note ?? "")
        event.input = { ...input, model: verdict.switchTo }
        log({ action: "switched", rule: verdict.rule, tool, model: String(model), to: verdict.switchTo, session: String(event?.sessionID ?? ""), call: id })
        return
      }
      if (id) {
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string)
        pending.set(id, verdict.message)
      }
      // The tool resolves the agent first: an unknown agent stops it before any session exists,
      // and its error carries this text to the model.
      event.input = { ...input, agent: verdict.message }
      log({ action: "blocked", rule: verdict.rule, tool, model: String(model), suggestion: verdict.suggestion ?? "", session: String(event?.sessionID ?? ""), call: id })
    } catch (error) {
      log({ action: "hook-error", stage: "execute.before", error: String((error as Error)?.message ?? error).slice(0, 200) })
    }
  }

  /** After a spawn that went through: a note when its model was switched, and one when the Mac carries no further testing lane (never a refusal). */
  const after = (event: any) => {
    try {
      if (!SUBAGENT_TOOLS.has(String(event?.tool ?? ""))) return
      const call = String(event?.id ?? "")
      const switchNote = switched.get(call)
      switched.delete(call)
      if (event?.status !== "completed") return
      if (switchNote) addNote(event, switchNote)
      const input = event.input && typeof event.input === "object" ? event.input : {}
      if (input.sessionID) return // a follow-up to a running lane, not a new one
      const note = forecastNote({ brief: input.prompt, agent: input.agent, model: input.model }, Date.now(), opts.forecastStateDir || undefined, opts.forecastConfig || undefined)
      if (!note) return
      addNote(event, note)
      log({ action: "forecast-note", session: String(event?.sessionID ?? ""), call: String(event?.id ?? "") })
    } catch (error) {
      log({ action: "hook-error", stage: "execute.after", error: String((error as Error)?.message ?? error).slice(0, 200) })
    }
  }

  const evaluate = (event: EvalEvent) => {
    try {
      if (event?.action !== "subagent") return
      const id = event?.source && typeof event.source === "object" ? String(event.source.id ?? "") : ""
      const message = id ? pending.get(id) : undefined
      if (!message) return
      event.effect = "deny"
      event.message = message
      log({ action: "denied", stage: "permission.evaluate", session: String(event?.sessionID ?? ""), call: id })
    } catch (error) {
      log({ action: "hook-error", stage: "permission.evaluate", error: String((error as Error)?.message ?? error).slice(0, 200) })
    }
  }

  /** One session event: remembers each session's provider, records quota errors. */
  const onEvent = async (event: any, readSession = getSession) => {
    try {
      const type = event?.type
      const data = event?.data ?? {}
      const sessionID = String(data.sessionID ?? "")
      if (type === "session.step.started") {
        const model = selectionString(data.model)
        if (sessionID && model) {
          if (sessionModel.size >= MAX_SESSIONS) sessionModel.delete(sessionModel.keys().next().value as string)
          sessionModel.set(sessionID, model)
        }
        return
      }
      if (type !== "session.step.failed" || !opts.record) return
      let provider = parseModel(sessionModel.get(sessionID))?.provider ?? ""
      if (!provider && readSession && sessionID) {
        try {
          const session = await readSession(sessionID)
          provider = String(session?.model?.providerID ?? session?.data?.model?.providerID ?? "")
        } catch {
          // provider stays unknown: only typed Go errors can still be recorded
        }
      }
      const hit = classifyQuotaError(data.error, provider, Date.now(), opts.windowQuotas?.[opts.rules.switches[0]?.to.split("/")[0] ?? ""], opts.windowQuotas?.["opencode-go"], opts.rules, opts.timeZone)
      if (!hit) return
      const changed = recordQuota(opts.state, hit, `session ${sessionID}`)
      if (changed) log({ action: "quota-recorded", provider: hit.provider, until: new Date(hit.until).toISOString(), reason: hit.reason, session: sessionID })
    } catch (error) {
      log({ action: "hook-error", stage: "event", error: String((error as Error)?.message ?? error).slice(0, 200) })
    }
  }

  return { before, after, evaluate, onEvent, refreshCatalog, opts, pending, switched, sessionModel, log, cache }
}

type PluginContext = {
  options?: Options
  location?: { directory?: string }
  tool?: { hook?(name: "execute.before" | "execute.after", callback: (event: any) => void | Promise<void>): Promise<unknown> }
  permission?: { hook?(name: "evaluate", callback: (event: EvalEvent) => void): Promise<unknown> }
  event?: { subscribe?(options: { types: string[]; signal?: AbortSignal }): AsyncIterable<any> }
  session?: { get?(input: any): Promise<any> }
  model?: { list?(input?: any): Promise<unknown> }
}

const REGISTRY_KEY = "__ens_spawn_guard_subscriptions__"

export default {
  id: "ens-bilgi.spawn-guard",
  async setup(ctx: PluginContext) {
    let hooks: ReturnType<typeof createHooks> | undefined
    const controller = new AbortController()
    try {
      // The effective catalog (config overrides applied, what the model resolver accepts) is /api/model.
      // ctx.model.list() returns the raw candidates (other variant sets, missing models): not used.
      const api = typeof (ctx?.options as any)?.api === "string" ? String((ctx.options as any).api) : DEFAULTS.api
      const apiLib = typeof (ctx?.options as any)?.apiLib === "string" ? String((ctx.options as any).apiLib) : ""
      const listModels = apiLib ? () => fetchModelList(api, 5000, apiLib) : undefined
      const getSession = typeof ctx?.session?.get === "function" ? (id: string) => ctx.session!.get!({ sessionID: id }) : undefined
      hooks = createHooks(ctx?.options ?? {}, listModels, getSession)
      await ctx?.tool?.hook?.("execute.before", hooks.before)
      await ctx?.permission?.hook?.("evaluate", hooks.evaluate)
      await ctx?.tool?.hook?.("execute.after", hooks.after)
      // no catalog fetch here: the first spawn after the settle window refreshes it (CATALOG_SETTLE_MS)
    } catch {
      // registration failure leaves the service without the guard, never broken
    }
    try {
      if (hooks && hooks.opts.record && typeof ctx?.event?.subscribe === "function") {
        // One subscription per location: a hot reload aborts the previous one.
        const registry: Map<string, AbortController> = ((globalThis as any)[REGISTRY_KEY] ??= new Map())
        const key = String(ctx?.location?.directory ?? "default")
        registry.get(key)?.abort()
        registry.set(key, controller)
        const stream = ctx.event.subscribe({ types: ["session.step.started", "session.step.failed"], signal: controller.signal })
        const run = hooks
        void (async () => {
          try {
            for await (const event of stream) {
              if (controller.signal.aborted) break
              await run.onEvent(event)
            }
          } catch (error) {
            if (!controller.signal.aborted) run.log({ action: "hook-error", stage: "subscribe", error: String((error as Error)?.message ?? error).slice(0, 200) })
          }
        })()
      }
    } catch {
      // no quota recording; the spawn checks still run
    }
    return () => {
      try {
        controller.abort()
      } catch {
        // nothing to clean
      }
    }
  },
}
