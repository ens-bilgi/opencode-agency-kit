import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addNote, forecastNote } from "../forecast.ts"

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

function fixture(on = true, updated = Date.now() / 1000) {
  const dir = tmpDir("forecast-")
  const config = join(dir, "config.json")
  writeFileSync(config, JSON.stringify({ spawn_warning: on }))
  const base = { small_gb: 5 }
  writeFileSync(join(dir, "state.json"), JSON.stringify({ updated, forecast: {
    "project-a": { ...base, repo: "project-a-repo", lanes_now: 4, fit: 6, gb_per_lane: 2 },
    "project-b": { ...base, repo: "project-b", lanes_now: 2, fit: 1, gb_per_lane: 0.5 } } }))
  return (spawn: any) => forecastNote(spawn, Date.now(), dir, config)
}

test("a batch counts itself: lanes 5 and 6 pass silently, 7 gets the note", () => {
  const spawn = fixture()
  const brief = "Example brief. Project: project-a\nbuild it"
  expect(spawn({ brief })).toBeUndefined()
  expect(spawn({ brief: "no project line", cwd: "/x/project-a-repo-wt/a" })).toBeUndefined()
  expect(spawn({ brief })).toContain("testing lane number 7 of project-a; this Mac carries about 6")
})

test("silent: switched off, old numbers, read-only agents, unknown or tiny projects, broken files", () => {
  const brief = "Project: project-a"
  for (let i = 0; i < 4; i++) {
    expect(fixture(false)({ brief })).toBeUndefined()
    expect(fixture(true, Date.now() / 1000 - 3600)({ brief })).toBeUndefined()
  }
  const spawn = fixture()
  for (let i = 0; i < 4; i++) {
    expect(spawn({ brief, agent: "reviewer" })).toBeUndefined()
    expect(spawn({ brief: "Project: project-b" })).toBeUndefined()
    expect(spawn({ brief: "Project: other" })).toBeUndefined()
  }
  expect(forecastNote({ brief }, Date.now(), "/nowhere", "/nowhere.json")).toBeUndefined()
})

test("the note goes under the answer and keeps it", () => {
  const event: any = { status: "completed", result: { content: [{ type: "text", text: "ses_1" }], output: { sessionID: "ses_1" } } }
  addNote(event, "N")
  expect(event.result).toEqual({ content: [{ type: "text", text: "ses_1" }, { type: "text", text: "N" }], output: { sessionID: "ses_1" } })
  const failed: any = { status: "error", error: { message: "x" } }
  addNote(failed, "N")
  expect(failed).toEqual({ status: "error", error: { message: "x" } })
})
