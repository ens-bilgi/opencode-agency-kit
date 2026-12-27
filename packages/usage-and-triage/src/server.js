/**
 * usage-and-triage — server half (runs inside the OpenCode server).
 *
 * The ONLY data path for the GUI half: RPC `get(source)` reads one exact
 * allowlisted source (./allowlist.js) and returns it whole: a loopback URL
 * fetch for the usage payloads, a disk read of the configured board file
 * for `needs`, or the configured spawn record and lead-session files
 * behind `tree` (of which only checked session ids are passed on).
 * No other hosts or paths are read. On any failure the last good reading
 * is served marked stale; a source that is not configured at all reports
 * not-available quietly. No credential reads of any kind: the usage
 * payloads and the board file are produced by separate tools that are
 * not part of this repository.
 *
 * Options (opencode.json plugins object form): `usageBase`, `boardFile`,
 * `spawnFile`, `leadFile` — see ./allowlist.js. Option `fixtureDir`
 * (test flag): when set, `<fixtureDir>/<source>.json` is served instead
 * of the network or disk (usage payloads verbatim; for `needs`, a
 * board-shaped object — the same isBoardPayload guard applies; for
 * `tree`, a {parents, lead} payload). Fixtures still go through the
 * same source allowlist.
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"

import { Plugin } from "@opencode/plugin"

import { fetchJson, isBoardPayload, isTreePayload, makeSources, parseLead, parseSpawned, resolveSource } from "./allowlist.js"
import { UsageTriage } from "./rpc.js"

const FETCH_TIMEOUT_MS = 5000

export default Plugin.define({
  id: "usage-and-triage",
  async setup(ctx) {
    const options = ctx.options && typeof ctx.options === "object" ? ctx.options : {}
    const fixtureDir =
      typeof options.fixtureDir === "string" && options.fixtureDir ? options.fixtureDir : null
    const { sources, boardFile, spawnFile } = makeSources(options)
    const lastGood = new Map()
    // Whether the file-backed sources are configured at all (`needs`:
    // a board file is set; `tree`: a spawn record is set). The window
    // half uses it for its default view and its not-configured wording;
    // the board and spawn/lead file shapes themselves are untouched.
    const configuredFor = (name) =>
      name === "needs" ? Boolean(boardFile) : name === "tree" ? Boolean(spawnFile) : true

    async function fetchSource(name) {
      const entry = resolveSource(name, sources)
      if (!entry) return null
      if (fixtureDir) {
        const raw = await readFile(join(fixtureDir, `${name}.json`), "utf8")
        const data = JSON.parse(raw)
        if (!data || typeof data !== "object") throw new Error("bad payload")
        if (name === "needs" && !isBoardPayload(data)) throw new Error("bad board payload")
        if (name === "tree" && !isTreePayload(data)) throw new Error("bad tree payload")
        lastGood.set(name, data)
        return { data, fixture: true }
      }
      if (entry.kind === "tree") {
        // Either file alone is still useful, so a missing or unconfigured
        // one is reported in the payload instead of failing the source.
        const read = (file) => (file ? readFile(file, "utf8").catch(() => null) : Promise.resolve(null))
        const [spawned, leadRaw] = await Promise.all([read(entry.file), read(entry.lead)])
        let ids = parseLead(null)
        try {
          ids = parseLead(JSON.parse(leadRaw))
        } catch {
          // no readable lead ids: every session is then grouped by project
        }
        const data = { parents: parseSpawned(spawned ?? ""), known: spawned !== null, configured: Boolean(entry.file), lead: ids }
        lastGood.set(name, data)
        return { data, fixture: false }
      }
      if (entry.file !== undefined) {
        // `needs`: read the configured board file from disk. No file
        // configured = no board; fail quietly to the stale/empty path.
        if (!entry.file) throw new Error("no board file configured")
        const raw = await readFile(entry.file, "utf8")
        const data = JSON.parse(raw)
        if (!data || typeof data !== "object") throw new Error("bad payload")
        if (name === "needs" && !isBoardPayload(data)) throw new Error("bad board payload")
        lastGood.set(name, data)
        return { data, fixture: false }
      }
      // fetchJson sends redirect: "error" and reports any failure
      // (including a refused redirect) as null; null is a failure
      // here too, so the caller serves the last good reading stale.
      const data = await fetchJson(entry.url, undefined, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!data || typeof data !== "object") throw new Error("bad payload")
      if (name === "needs" && !isBoardPayload(data)) throw new Error("bad board payload")
      lastGood.set(name, data)
      return { data, fixture: false }
    }

    await ctx.rpc.register(UsageTriage, {
      get: async (input, context) => {
        const source = input && typeof input.source === "string" ? input.source : ""
        if (!resolveSource(source, sources)) {
          return context.error("refused", `Refused non-allowlisted source: ${source || "(empty)"}`, {
            source,
          })
        }
        const now = Date.now()
        try {
          const { data, fixture } = await fetchSource(source)
          return { source, ok: true, fetchedAt: now, stale: false, fixture, configured: configuredFor(source), data }
        } catch {
          const cached = lastGood.get(source)
          return {
            source,
            ok: false,
            fetchedAt: now,
            stale: true,
            configured: configuredFor(source),
            data: cached && typeof cached === "object" ? cached : {},
          }
        }
      },
    })
  },
})
