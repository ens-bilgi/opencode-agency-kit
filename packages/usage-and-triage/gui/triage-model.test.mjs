// Run from this package directory: node --test gui/triage-model.test.mjs
// The gui/ files are CommonJS for the Rune host while package.json says
// "module", so the model is loaded through a small wrapper here.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const load = (file) => {
  const module = { exports: {} }
  new Function("module", "exports", "require", readFileSync(new URL(file, import.meta.url), "utf8"))(module, module.exports, () => {
    throw new Error("the model must not import anything")
  })
  return module.exports
}
const M = load("./triage-model.js")
const now = Date.parse("2098-12-15T00:50:00+03:00")
const projects = [{ slug: "client-a", data_p: "client-a", name: "Client A", repo: "/r/client-a" }]
const ask = (text) => M.needs({ needs: { asks: [text] }, projects }, now).asks[0]

test("an ask loses its date, topic and source but keeps the question", () => {
  const a = ask("14.12 client-a — Want a copy of the example file (v2)? (The lead session, REF-123)")
  assert.equal(a.title, "Want a copy of the example file (v2)?")
  assert.equal(a.topic, "Client A")
  // The closing source goes whichever way it is written.
  for (const lead of ["the lead session", "The lead session", "THE LEAD SESSION"]) assert.equal(ask(`14.12 client-a — Example question? (${lead}, REF-123)`).title, "Example question?")
  assert.equal(ask("14.12 client-a — Example question? (EXAMPLE, REF-123)").title, "Example question? (EXAMPLE, REF-123)")
  assert.equal(a.ref, "REF-123")
  assert.equal(M.dayName(a.at, now), "Yesterday")
  assert.equal(M.prefillFor(a.ref, a.title), "Re REF-123 “Want a copy of the example file (v2)?”: ")
})

test("only our own untouched reference may be replaced in the composer", () => {
  for (const [ref, title] of [["REF-123", "Want a copy?"], ["", "x".repeat(200)], ["failed machine job", "example job"], ["at this machine:", "Example setting"]]) {
    assert.equal(M.isPrefill(M.prefillFor(ref, title)), true)
    assert.equal(M.isPrefill(M.prefillFor(ref, title) + "yes"), false)
  }
  assert.equal(M.isPrefill("Re the plan: go"), false)
})

test("an ask in another shape is shown whole", () => {
  const a = ask("No date at all (keep this)")
  assert.deepEqual([a.title, a.topic, a.at, a.ref], ["No date at all (keep this)", "", null, ""])
})

test("dates are plain English in Istanbul time, also across midnight and New Year", () => {
  assert.equal(M.dayTime(Date.parse("2098-12-14T21:15:00Z"), now), "Today 00:15")
  assert.equal(M.dayTime(Date.parse("2098-12-16T10:00:00+03:00"), now), "Tomorrow 10:00")
  assert.equal(M.dayTime(Date.parse("2098-12-18T07:00:00+03:00"), now), "Thu 18 Dec 07:00")
  assert.equal(M.dayName(Date.parse("2099-10-20T10:00:00+03:00"), now), "Tue 20 Oct 2099")
  assert.equal(M.dayName(ask("31.12 x — y").at, Date.parse("2099-01-02T10:00:00+03:00")), "Wed 31 Dec")
})

test("only what reaches the owner directly is theirs; agent wakes, machine jobs and automations share one background agenda", () => {
  const c = M.coming({
    coming_up: {
      one_shots: [
        { at: "2098-12-15T10:00:00+03:00", text: "Example wake", target: "lead session" },
        { at: "2098-12-15T05:00:00+03:00", text: "Example follow-up", target: "ses_x" },
        { at: "2099-01-02T10:00:00+03:00", text: "Example task", target: "Telegram to the owner" },
        { at: "2099-03-03T10:00:00+03:00", text: "Example later", target: "lead session" },
      ],
      scheduled_sends: [{ send_at: "2098-12-16T09:00:00+03:00", subject: "Example mail", to: "a@b.c" }],
    },
    automations: [{ name: "Example automation", next_due: "2098-12-15T09:00:00+03:00", project: "client-a", trigger: "once" }, { name: "Old", status: "done", next_due: null }],
    scheduled: {
      lead: [
        { short: "nightly", what: "Example nightly job (02:00)", schedule: "daily 02:00", next_run: "2098-12-15T02:00:00+03:00", status_class: "ok" },
        { short: "repeat", what: "Example repeating job", schedule: "every 20 min · at load", next_run: "2098-12-15T01:00:00+03:00", status_class: "ok" },
        { short: "morning", what: "Example morning job", schedule: "daily 08:00", next_run: "2098-12-15T08:00:00+03:00", status_class: "failed" },
      ],
    },
    projects,
  }, now)
  assert.deepEqual(c.mine.map((i) => [i.title, i.where]), [["Example mail", "Mail"], ["Example task", "Telegram"]])
  assert.deepEqual(c.today.map((i) => [M.clock(i.at), i.title, i.where]), [
    ["02:00", "Example nightly job", "Machine job"],
    ["05:00", "Example follow-up", "Lead wake"],
    ["08:00", "Example morning job", "Machine job"],
    ["09:00", "Example automation", "OpenCode"],
    ["10:00", "Example wake", "Lead wake"],
  ])
  assert.deepEqual(c.next.map((i) => i.title), ["Example later"])
  assert.deepEqual(c.constant.map((j) => j.name), ["repeat"])
  assert.deepEqual(c.failed.map((j) => j.name), ["morning"])
})

test("sessions drop their prefix; a project finds its session", () => {
  const data = {
    projects: [{ slug: "client-a", name: "Client A", state: "Active", repo: "/r/client-a", repo_paths: ["/r/client-a"] }],
    running: { lead_tree: [], groups: [{ rows: [
      { id: "ses_test0001", title: "lane: TASK-TWO (client-a)", state: "working", directory: "/r/client-a", depth: 0, tag: "lane", model: "model-x #high" },
      { id: "ses_test0002", title: "orch: Build", state: "idle", directory: "/r/client-a", depth: 0, tag: "orch" },
      { id: "ses_test0003", title: "lane: TASK-THREE (client-a)", state: "idle", directory: "/r/client-a-wt/task-three", depth: 0 },
    ] }] },
  }
  assert.deepEqual(M.sessions(data).map((s) => [s.title, s.working]), [["TASK-TWO (client-a)", true], ["Build", false], ["TASK-THREE (client-a)", false]])
  assert.equal(M.projects(data, now).all[0].session, "ses_test0002")
  // A worktree or a repo without a running session still belongs to the project.
  const dataWt = { ...data, running: { lead_tree: [], groups: [{ rows: [
    { id: "ses_test0003", title: "lane: TASK-THREE (client-a)", state: "working", directory: "/r/client-a-wt/task-three", depth: 0 },
  ] }] } }
  assert.equal(M.projects(dataWt, now).all[0].session, "ses_test0003")
})

test("a job's last run is said in words, and an endless word can break", () => {
  const c = M.coming({ scheduled: { lead: [{ short: "x", status_class: "failed", last: "failed 14.12 02:00 (exit 1)" }] } }, now)
  assert.equal(c.failed[0].last, "failed Yesterday 02:00 (exit 1)")
  assert.equal(M.plain("**Some** ☐ example"), "Some example") // the host font has no checkbox glyph
  assert.ok(M.plain("a".repeat(60)).includes("\u200b"))
  assert.equal(M.prefillFor("", M.plain("a".repeat(60))), "Re “" + "a".repeat(60) + "”: ")
})

test("99.5 percent is not shown as finished", () => {
  assert.equal(M.projects({ projects: [{ slug: "x", name: "x", state: "Active", plan: { pct: 99.5 } }] }, now).all[0].pct, 99)
})

test("projects group in order, keep Active as the tab count, and sort by nearest date then newest work", () => {
  const rows = [
    { slug: "p1", name: "Paused one", state: "Paused" },
    { slug: "l1", name: "Lead one", state: "Lead" },
    { slug: "i1", name: "Internal", state: "Internal tool" },
    { slug: "a1", name: "Active undated old", state: "Active", last_work: "2098-12-12T10:00:00+03:00" },
    { slug: "a2", name: "Active dated", state: "Active", date: "2098-12-21", last_work: "2098-12-11T10:00:00+03:00" },
    { slug: "a3", name: "Active undated new", state: "Active", date: "2098-12-01", last_work: "2098-12-14T10:00:00+03:00" },
    { slug: "a4", name: "Active sooner", state: "Active", date: "2098-12-16", last_work: "2098-12-01T10:00:00+03:00" },
    { slug: "s1", name: "Service", state: "Service line" },
  ]
  const pv = M.projects({ projects: rows }, now)
  assert.deepEqual(pv.groups.map((g) => g.title), ["In work", "Leads", "Our own", "Paused"])
  assert.deepEqual(pv.groups.map((g) => g.key), ["active", "leads", "own", "paused"])
  assert.equal(pv.active, 4)
  assert.deepEqual(pv.groups[0].rows.map((p) => p.slug), ["a4", "a2", "a3", "a1"])
  assert.deepEqual(pv.groups[2].rows.map((p) => p.slug).sort(), ["i1", "s1"])
})

test("project rows say checked when, working now, waiting, and out-of-date calmly", () => {
  const rows = [
    { slug: "a", name: "A", state: "Active", asof: "2098-12-15", working: 3, asks: 2, who: "us",
      last_work: "2098-12-15T20:00:00+03:00" },
    { slug: "b", name: "B", state: "Active", asof: "2098-12-14", old: true, old_why: "x", who: "Client A",
      last_work: "2098-12-17T12:00:00+03:00" },
    { slug: "c", name: "C", state: "Lead", asof: "2098-12-05", old: true, old_why: "checked 10 days ago", who: "nobody" },
  ]
  const out = M.projects({ projects: rows }, now)
  const [a, b, c] = [out.all.find((p) => p.slug === "a"), out.all.find((p) => p.slug === "b"), out.all.find((p) => p.slug === "c")]
  assert.equal(a.checked, "today")
  assert.equal(a.working, 3)
  assert.equal(a.asks, 2)
  assert.equal(a.waiting, "")
  assert.equal(a.old, false)
  assert.equal(b.checked, "yesterday")
  assert.equal(b.waiting, "Client A")
  assert.equal(b.old, true)
  assert.equal(b.workSince, true)
  assert.equal(c.checked, "05.12")
  assert.equal(c.waiting, "")
  assert.equal(c.workSince, false)
  // Within the 24 h grace after the checked day work is not "since".
  const grace = M.projects({ projects: [{ slug: "g", state: "Active", asof: "2098-12-15", old: true, last_work: "2098-12-16T20:00:00+03:00" }] }, now).all[0]
  assert.equal(grace.workSince, false)
})

test("a plan is shown only when the board sent one; pct floors and phases map", () => {
  const withPlan = M.projects({ projects: [{ slug: "s", name: "S", state: "Active", plan: {
    pct: 30.9, goal: "Example goal", target: "20.12", headline: "Phase 1 of 3", done: 1, total: 6, updated_date: "2098-12-15",
    phases: [{ n: 1, title: "One", done: 1, total: 2, current: true }, { n: 2, title: "Two", done: 0, total: 2 }, { n: 3, title: "Three", done: 0, total: 2 }],
  } }] }, now).all[0]
  assert.equal(withPlan.pct, 30)
  assert.equal(withPlan.goal, "Example goal")
  assert.equal(withPlan.phases.length, 3)
  assert.equal(withPlan.phases[0].current, true)
  assert.equal(withPlan.counts, "1 of 6 done")
  const noPlan = M.projects({ projects: [{ slug: "s", name: "S", state: "Active" }] }, now).all[0]
  assert.equal(noPlan.plan, null)
  assert.equal(noPlan.pct, null)
  assert.deepEqual(noPlan.phases, [])
})

test("missing or odd data never throws", () => {
  for (const d of [{}, { needs: null, running: [], coming_up: 1, scheduled: { lead: [null, 3, {}] }, projects: [null, {}], done: [{ entries: [{ text: "12:0x" }, null] }], automations: {} }]) {
    M.needs(d, now); M.needsCount(d, now); M.sessions(d); M.coming(d, now); M.projects(d, now)
    assert.deepEqual(M.projects(d, now), { groups: [], active: 0, all: [] })
    assert.equal(M.done(d, now).length, 0)
    assert.equal(M.leadSession(d), "")
    assert.equal(M.staleSince(d, now), null)
  }
})

test("a board older than 15 minutes is stale", () => {
  assert.equal(M.staleSince({ updated: "2098-12-15T00:40:00+03:00" }, now), null)
  assert.notEqual(M.staleSince({ updated: "2098-12-15T00:15:00+03:00" }, now), null)
})

test("a readable mark holds a row back until its time; anything else is Now", () => {
  const at = "2098-12-15T14:00:00+03:00"
  const data = { needs: {
    asks: ["15.12 a — Plain", "15.12 b — Words", "", "15.12 c — Timed", "15.12 d — Bad", "15.12 e — Odd", "15.12 f — Early"],
    asks_later: [null, { at: null, text: "after the example", unreadable: false }, null, { at, text: "15.12 14:00", unreadable: false },
      { at: null, text: "32.12 14:00", unreadable: true }, { at: "nonsense", text: "x" }, { at: "2098-12-15T09:00:00+03:00", text: "15.12 09:00" }],
    drafts: [{ subject: "D" }], at_the_mac: [{ text: "M" }],
  } }
  const titles = (l) => l.map((a) => a.title)
  const due = Date.parse(at)
  const before = M.needs(data, now)
  assert.deepEqual(titles(before.asks), ["Plain", "Bad", "Odd"])
  assert.deepEqual(titles(before.later), ["Early", "Timed", "Words"])
  assert.equal(before.asks[1].later.badMark, "32.12 14:00")
  assert.equal(before.later[2].later.words, "after the example")
  assert.equal(M.needsCount(data, now), 5) // three asks, a draft, an at-this-machine item
  assert.ok(titles(M.needs(data, due - 1).later).includes("Timed"))
  assert.deepEqual(titles(M.needs(data, due).asks), ["Plain", "Timed", "Bad", "Odd", "Early"])
  assert.deepEqual(titles(M.needs(data, due).later), ["Words"])
  assert.equal(M.needsCount(data, due), 7)
  // The row keeps its identity when it moves, so an open one stays open.
  assert.equal(before.later[1].index, M.needs(data, due).asks[1].index)
})

test("an old board, or a broken field, puts every row in Now", () => {
  for (const asks_later of [undefined, null, "x", {}, [], [1, "a"], [{}, { at: 5 }]]) {
    const n = M.needs({ needs: { asks: ["15.12 a — One", "15.12 b — Two"], asks_later } }, now)
    assert.deepEqual([n.asks.length, n.later.length], [2, 0])
  }
})

test("the start of a Later row is said in words", () => {
  const say = (t) => M.startOf(Date.parse(t), now)
  assert.equal(say("2098-12-15T14:00:00+03:00"), "today 14:00")
  assert.equal(say("2098-12-16T00:00:00+03:00"), "tomorrow")
  assert.equal(say("2098-12-22T10:00:00+03:00"), "Mon 22 Dec 10:00")
})
