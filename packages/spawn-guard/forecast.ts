/**
 * Lane forecast (optional): does this Mac carry one more testing lane of
 * that project? A note in the spawn answer, never a refusal. Numbers come
 * from an external state file written by a separate tool that is not part
 * of this repository; nothing is measured here.
 *
 * Off unless a forecast config file with "spawn_warning": true is
 * configured (plugin options forecastConfig/forecastStateDir, passed in
 * by the caller).
 * State shape: {updated: <epoch seconds>, forecast: {<slug>: {repo,
 * lanes_now, fit, gb_per_lane, small_gb, remote?}}} in <dir>/state.json;
 * spawns this note has seen are appended to <dir>/spawns.jsonl.
 */
import { appendFileSync, readFileSync } from "node:fs"

const STALE_MS = 15 * 60_000
/** A lane counts as "new" this long; after that its own test runs are in the state file. */
const NEW_LANE_MS = 20 * 60_000
const READ_ONLY_AGENTS = new Set(["reviewer", "explore"])

type Forecast = { repo: string; lanes_now: number; fit: number; gb_per_lane: number; small_gb: number; remote?: boolean }
export type Spawn = { brief?: unknown; agent?: unknown; model?: unknown; cwd?: string }

function projectOf(spawn: Spawn, known: Record<string, Forecast>): string | undefined {
  const brief = typeof spawn.brief === "string" ? spawn.brief : ""
  const named = /^.*\bProject:\s*([a-z0-9-]+)/im.exec(brief)?.[1]?.toLowerCase()
  if (named) return known[named] ? named : Object.keys(known).find((slug) => known[slug].repo === named)
  return Object.keys(known).find((slug) => (spawn.cwd ?? "").includes(`/${known[slug].repo}`))
}

/** The note for this spawn, or undefined. Also remembers the spawn, so a batch counts itself. Never throws. */
export function forecastNote(spawn: Spawn, now = Date.now(), dir = "", config = ""): string | undefined {
  try {
    if (!dir || !config) return undefined
    if (JSON.parse(readFileSync(config, "utf8"))?.spawn_warning !== true) return undefined
    if (READ_ONLY_AGENTS.has(String(spawn.agent ?? ""))) return undefined
    const state = JSON.parse(readFileSync(`${dir}/state.json`, "utf8"))
    if (!(now - Number(state?.updated) * 1000 < STALE_MS)) return undefined
    const project = projectOf(spawn, state.forecast ?? {})
    if (!project) return undefined
    const f: Forecast = state.forecast[project]
    let recent = 0
    try {
      for (const line of readFileSync(`${dir}/spawns.jsonl`, "utf8").split("\n")) {
        if (!line) continue
        const row = JSON.parse(line)
        if (row.project === project && now - row.t < NEW_LANE_MS) recent++
      }
    } catch {
      // no spawns noted yet
    }
    appendFileSync(`${dir}/spawns.jsonl`, `${JSON.stringify({ t: now, project })}\n`, { mode: 0o600 })
    const lanes = f.lanes_now + recent + 1
    if (lanes <= f.fit || lanes * f.gb_per_lane < f.small_gb) return undefined
    const wayOut = f.remote ? "run its tests on a remote machine, or start it when another lane is done" : "start it when another lane is done"
    return (
      `Note (bottleneck forecast, nothing was refused): this is about testing lane number ${lanes} of ${project}; this Mac carries about ${f.fit} ` +
      `(${f.gb_per_lane} GB of test memory per lane, measured). Tests will queue. Way out: ${wayOut}. ` +
      `If this lane runs no tests, ignore this.`
    )
  } catch {
    return undefined
  }
}

/** Puts the note under a finished subagent call's answer. */
export function addNote(event: any, note: string): void {
  if (event?.status !== "completed" || !event.result || typeof event.result !== "object") return
  const { content, output } = event.result
  const next = { ...event.result }
  if (typeof content === "string") next.content = `${content}\n\n${note}`
  else if (Array.isArray(content)) next.content = [...content, { type: "text", text: note }]
  if (typeof output === "string") next.output = `${output}\n\n${note}`
  event.result = next
}
