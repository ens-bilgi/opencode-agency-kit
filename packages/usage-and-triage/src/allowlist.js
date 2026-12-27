/**
 * usage-and-triage — data allowlist (the ONLY sources the server half
 * may read). Everything else is refused, by construction: `resolveSource`
 * accepts only the six fixed keys below, never a URL or a path from the
 * window half.
 *
 * Configuration (server plugin options, all optional):
 *   usageBase  Loopback base URL of the local usage service, e.g.
 *              "http://127.0.0.1:4097" (default). Only http://127.0.0.1
 *              and http://localhost are accepted; anything else falls
 *              back to the default. The four usage payloads are read
 *              from `<usageBase>/oc-claude-usage.json` etc.
 *   boardFile  Path of the board JSON file for the Triage panel, or ""
 *              (default) for no board: then only the Running view works.
 *   spawnFile  Path of the spawn record (one {"child","parent","at"}
 *              JSON object per line), or "" (default) for none.
 *   leadFile   Path of the lead-session file (JSON: the live lead id
 *              under `lead` or `session`, and a `previous` list), or ""
 *              (default) for no lead session.
 * Paths may start with "~/". A source whose file is not configured or
 * cannot be read reports "not available" to the window half; it never
 * throws.
 *
 * The board file is written by a separate tool that is not part of this
 * repository; its JSON shape is documented in ../README.md. The usage
 * payloads likewise come from a separate local service; the expected
 * JSON shapes are documented there too, with example files.
 * No credentials are read anywhere in this plugin.
 */

export const DEFAULT_USAGE_BASE = "http://127.0.0.1:4097"

/** Expand a leading "~/" to $HOME; return "" for non-string/empty input. */
export function expandHome(path, home = process.env.HOME ?? "") {
  if (typeof path !== "string") return ""
  const text = path.trim()
  if (!text) return ""
  return text.startsWith("~/") && home ? `${home}/${text.slice(2)}` : text
}

/** Accept only loopback http bases; anything else gets the default. */
export function usageBaseFrom(value) {
  if (typeof value !== "string") return DEFAULT_USAGE_BASE
  const text = value.trim().replace(/\/+$/, "")
  let url
  try {
    url = new URL(text)
  } catch {
    return DEFAULT_USAGE_BASE
  }
  if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) {
    return DEFAULT_USAGE_BASE
  }
  return text
}

/**
 * Fetch and parse one loopback usage URL as JSON. Redirects are an
 * error (`redirect: "error"`), so a loopback URL can never redirect
 * the read off-machine. Any failure — a refused redirect, a network
 * error, a non-ok status or unparseable JSON — is reported as null
 * (never a throw) so the caller can serve its last good reading
 * marked stale, exactly as it treats the failures this replaces.
 * `options.signal` (e.g. a timeout) is passed through when given.
 */
export async function fetchJson(url, fetchImpl = fetch, options = {}) {
  try {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      ...(options && options.signal ? { signal: options.signal } : {}),
    })
    if (!res || !res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/**
 * Build the source table from server options. Exported for tests and
 * for the server half; the window half only ever sends a source name.
 */
export function makeSources(options = {}) {
  const usageBase = usageBaseFrom(options.usageBase)
  const boardFile = expandHome(options.boardFile)
  const spawnFile = expandHome(options.spawnFile)
  const leadFile = expandHome(options.leadFile)
  const sources = {
    claude: { url: `${usageBase}/oc-claude-usage.json`, kind: "json" },
    openai: { url: `${usageBase}/oc-openai-usage.json`, kind: "json" },
    go: { url: `${usageBase}/oc-go-usage.json`, kind: "json" },
    nexus: { url: `${usageBase}/oc-nexus-usage.json`, kind: "json" },
    needs: { file: boardFile, kind: "file" },
    tree: { file: spawnFile, lead: leadFile, kind: "tree" },
  }
  return { sources, usageBase, boardFile, spawnFile, leadFile }
}

/** Default source table (no board, spawn record or lead session). */
export const SOURCES = makeSources().sources

export function resolveSource(name, sources = SOURCES) {
  if (typeof name !== "string") return null
  if (!sources || !Object.prototype.hasOwnProperty.call(sources, name)) return null
  return sources[name]
}

/** Shape guard for the board payload: refuse anything that is not the
 *  board's {counts, needs, ...} object (e.g. an HTML error page parsed
 *  as JSON, or a future incompatible publish). The full board shape
 *  (updated, counts, lead_link, needs, coming_up, scheduled,
 *  automations, running, done, projects, errors) passes through
 *  untouched. */
function isRecord(v) {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

export function isBoardPayload(data) {
  return isRecord(data) && isRecord(data.counts) && isRecord(data.needs)
}

const SESSION_ID = /^ses_[A-Za-z0-9]{8,40}$/
const isSessionId = (v) => typeof v === "string" && SESSION_ID.test(v)
const MAX_LINKS = 5000

/** Spawn record (`{"child","parent","at"}` per line) -> {child: parent}.
 *  The last line about a child wins; a line of any other shape is skipped. */
export function parseSpawned(text) {
  const parents = {}
  for (const line of String(text ?? "").split("\n").slice(-MAX_LINKS)) {
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (isRecord(row) && isSessionId(row.child) && isSessionId(row.parent) && row.child !== row.parent) {
      parents[row.child] = row.parent
    }
  }
  return parents
}

/** Lead-session file -> the live lead's id and the retired ones, nothing else.
 *  Accepts {lead, previous} and the older {session, previous} spelling;
 *  `previous` entries may be ids or {lead}/{session} objects. */
export function parseLead(data) {
  const d = isRecord(data) ? data : {}
  const liveRaw = d.lead ?? d.session ?? ""
  const previous = (Array.isArray(d.previous) ? d.previous : [])
    .map((p) => (isRecord(p) ? p.lead ?? p.session : p))
    .filter(isSessionId)
  return { live: isSessionId(liveRaw) ? liveRaw : "", previous }
}

export function isTreePayload(data) {
  const lead = isRecord(data) ? data.lead : undefined
  return isRecord(data) && isRecord(data.parents) && isRecord(lead) && Array.isArray(lead.previous)
}
