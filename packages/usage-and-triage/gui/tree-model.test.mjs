// Run from this package directory: node --test gui/tree-model.test.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const load = (file) => {
  const module = { exports: {} }
  new Function("module", "exports", "require", readFileSync(new URL(file, import.meta.url), "utf8"))(module, module.exports, (name) => {
    assert.equal(name, "./triage-model", "the model may only use the other model")
    return load("./triage-model.js")
  })
  return module.exports
}
const T = load("./tree-model.js")
const now = Date.parse("2098-06-01T12:00:00+03:00")
const MIN = 60000
const board = { projects: [{ slug: "client-a", data_p: "client-a", name: "Client A" }] }
const id = (n) => "ses_test" + String(n).padStart(4, "0")
const raw = (n, o = {}) => ({
  id: id(n), title: o.title || "S" + n, parentID: o.parent ? id(o.parent) : null, outcome: o.outcome === undefined ? "succeeded" : o.outcome,
  fork: o.fork ? { sessionID: id(o.fork) } : undefined,
  ...(o.model !== undefined ? { model: o.model } : {}),
  time: { created: now - (o.age || 60) * MIN, updated: now - (o.ago || 5) * MIN, idle: now - (o.ago || 5) * MIN },
  location: { directory: o.dir || "/r/client-a" },
})
const build = (list, o = {}) => T.build({
  sessions: T.merge([], list), running: Object.fromEntries((o.running || []).map((n) => [id(n), true])),
  parents: Object.fromEntries((o.links || []).map(([c, p]) => [id(c), id(p)])),
  lead: { live: o.lead ? id(o.lead) : "", previous: (o.old || []).map(id) },
}, board)
const names = (list) => list.map(T.titleOf)
const everyone = (t) => {
  const out = []
  const queue = (t.lead ? [t.lead] : []).concat(t.groups.flatMap((g) => g.nodes))
  while (queue.length) { const n = queue.pop(); out.push(n.id); queue.push(...n.children) }
  return out
}

test("The lead session on top, then orchestrators, their lanes and subagents", async () => {
  const t = await build([
    raw(1, { title: "Lead session · 02.01", dir: "/r/agency" }), raw(2, { title: "orch: Client A example", age: 9000 }),
    raw(3, { title: "lane: TASK-ONE (client-a)" }), raw(4, { parent: 3, title: "Example subtask" }), raw(5, { parent: 1, title: "Example side task", age: 1 }),
  ], { lead: 1, links: [[2, 1], [3, 2]], running: [4, 5] })
  assert.equal(T.titleOf(t.lead), "Lead session")
  assert.deepEqual(names(t.lead.children), ["Client A example", "Example side task"])
  assert.deepEqual(names(t.lead.children[0].children), ["Task one"])
  assert.deepEqual([t.running, t.groups.length, t.lead.below], [2, 0, 2])
  // Ended itself, but something runs under it: stays open and says so.
  const lane = t.lead.children[0].children[0]
  assert.deepEqual([lane.state, lane.live, T.endLine(lane)], ["finished", true, "Finished, 1 running below"])
})

test("every former lead folds into the live one, with all it started", async () => {
  const t = await build([raw(1), raw(2, { title: "Lead session · 01.01" }), raw(3), raw(4, { parent: 2 }), raw(5, { fork: 1, title: "Lead session · 02.01 (fork #1)" })],
    { lead: 1, old: [2, 9], links: [[3, 9]], running: [3] })
  assert.equal(t.groups.length, 0)
  assert.deepEqual(t.lead.children.map((n) => n.id).sort(), [2, 3, 4, 5].map(id))
})

test("OpenCode's own parent wins over the spawn record; unknown ones go by project", async () => {
  const t = await build([raw(1), raw(2), raw(3, { parent: 1 }), raw(4, { dir: "/r/client-a-wt/x", parent: 77 }), raw(5, { dir: "/r/lead-wt/y" })], { links: [[3, 2]], running: [5] })
  assert.deepEqual(t.groups.map((g) => [g.name, g.nodes.length, g.live]), [["Lead", 1, true], ["Client A", 3, false]])
  assert.equal(everyone(t).length, 5)
  assert.deepEqual(T.missing({ sessions: T.merge([], [raw(4, { parent: 77 }), raw(5)]), parents: { [id(5)]: id(78) }, lead: { live: id(79) } }), [77, 78, 79].map(id))
})

test("running first, then the ones that ended last", async () => {
  const t = await build([raw(1, { ago: 50 }), raw(2, { ago: 3 }), raw(3, { ago: 90 }), raw(4, { ago: 1, parent: 3 })], { running: [1, 4] })
  assert.deepEqual(names(t.groups[0].nodes), ["S3", "S1", "S2"])
})

test("loops and a session that is its own parent lose nobody", async () => {
  const t = await build([raw(1, { parent: 2 }), raw(2, { parent: 3 }), raw(3, { parent: 1 }), raw(4, { parent: 4 }), raw(5, { parent: 1 })], { links: [[4, 4]], running: [5] })
  assert.deepEqual(everyone(t).sort(), [1, 2, 3, 4, 5].map(id))
  assert.equal(t.running, 1)
  const lead = await build([raw(1, { parent: 2 }), raw(2, { parent: 1 })], { lead: 1 })
  assert.deepEqual([lead.groups.length, lead.lead.children.length], [0, 1])
})

test("a thousand sessions, in one chain or side by side", async () => {
  const chain = Array.from({ length: 1000 }, (_, i) => raw(i + 1, { parent: i }))
  const t = await build(chain, { running: [1000] })
  assert.deepEqual([everyone(t).length, t.groups[0].nodes[0].below, t.groups[0].live], [1000, 1, true])
  assert.equal((await build(chain.map((s) => ({ ...s, parentID: null })))).groups[0].nodes.length, 1000)
})

test("no list, no spawn record, no lead, or odd rows never throw", async () => {
  assert.deepEqual((await T.build({ sessions: [] }, {})).groups, [])
  assert.deepEqual(T.merge([], [null, 3, {}, { id: "../x" }, { id: "ses_ok" }]).map((s) => s.id), ["ses_ok"])
  const t = await T.build({ sessions: T.merge([], [{ id: "ses_ok" }]), running: null, parents: [], lead: { live: "ses_gone", previous: null } }, {})
  assert.deepEqual([T.titleOf(t.lead), t.groups[0].name, T.titleOf(t.groups[0].nodes[0])], ["Lead session", "Other", "(untitled session)"])
  T.missing({ sessions: [] })
})

test("how a session ended is said, never guessed", async () => {
  const t = await build([raw(1, { outcome: "failed" }), raw(2, { outcome: "interrupted" }), raw(3, { title: "stopped: lane: A-B" }), raw(4, { outcome: null }), raw(5), raw(6, { title: "orch: X" })])
  const by = Object.fromEntries(t.groups[0].nodes.map((n) => [n.id, n]))
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => T.endLine(by[id(n)])), ["Failed", "Stopped", "Stopped", "Ended", "Finished", "Idle"])
  assert.equal(T.titleOf(by[id(3)]), "A b")
  assert.equal(T.foldWords(t.groups[0].nodes), "2 finished, 1 idle, 1 failed, 2 stopped")
})

// Like the view does it: a page over what is known, then the tree.
const arch = (n, o = {}) => { const s = raw(n, o); s.time.archived = now - (o.ago || 5) * MIN; return s }
const state = (list, o = {}, before = {}) => {
  const st = { sessions: [], shelved: {}, ...before,
    running: Object.fromEntries((o.running || []).map((n) => [id(n), true])),
    parents: Object.fromEntries((o.links || []).map(([c, p]) => [id(c), id(p)])),
    lead: { live: o.lead ? id(o.lead) : "", previous: (o.old || []).map(id) } }
  return Object.assign(st, T.settle(st, list))
}

test("archived sessions are not in the tree, the counts or the kept list", async () => {
  const st = state([raw(1), arch(2), raw(3), arch(4, { parent: 3 })])
  assert.deepEqual([st.sessions.map((s) => s.id), st.shelved], [[1, 3].map(id), {}])
  const t = await T.build(st, board)
  assert.deepEqual([everyone(t).sort(), t.total, T.foldWords(t.groups[0].nodes)], [[1, 3].map(id), 2, "2 finished"])
})

test("a session that gets archived later leaves the kept list, and comes back when it is brought back", async () => {
  const before = state([raw(1), raw(2), raw(3, { parent: 2 })])
  const after = state([arch(2)], {}, before)
  assert.deepEqual(after.sessions.map((s) => s.id), [1, 3].map(id))
  assert.deepEqual(everyone(await T.build(after, board)), [id(1)], "its finished subagent went with it")
  const back = state([raw(2)], {}, after)
  assert.deepEqual([everyone(await T.build(back, board)).sort(), back.shelved], [[1, 2, 3].map(id), {}])
})

test("a running child of an archived parent still shows, under the next one that is not archived", async () => {
  const list = [raw(1), raw(2, { title: "orch: X" }), arch(3), raw(4, { parent: 3 }), raw(5, { parent: 4 }), raw(6, { parent: 4 })]
  const o = { lead: 1, links: [[2, 1], [3, 2]], running: [5] }
  const t = await T.build(state(list, o), board)
  assert.deepEqual(names(t.lead.children[0].children), ["S4"])
  assert.deepEqual([names(t.lead.children[0].children[0].children), t.running, t.lead.below, t.total], [["S5"], 1, 1, 4])
  const alone = await T.build(state([arch(3), raw(4, { parent: 3 })], { running: [4] }), board)
  assert.deepEqual(names(alone.groups[0].nodes), ["S4"])
})

test("an archived session shows while it runs, not after", async () => {
  const on = state([arch(3)], { running: [3] })
  assert.deepEqual(everyone(await T.build(on, board)), [id(3)])
  assert.deepEqual(state([], {}, on).sessions, [])
})

test("a lane that an archived session spawned is its own work and stays", async () => {
  const t = await T.build(state([raw(1), arch(2), raw(3)], { lead: 1, links: [[2, 1], [3, 2]] }), board)
  assert.deepEqual(names(t.lead.children), ["S3"])
})

test("retired leads can be archived; what they started stays under the live one", async () => {
  const t = await T.build(state([raw(1), arch(2), raw(3, { parent: 2 }), raw(4)], { lead: 1, old: [2], links: [[4, 2]] }), board)
  assert.deepEqual(names(t.lead.children).sort(), ["S3", "S4"])
})

test("archived parents outside the page are asked for once; loops among them end", async () => {
  const st = state([raw(1, { parent: 9 })])
  assert.deepEqual(T.missing(st), [id(9)])
  const next = state([arch(9, { parent: 8 })], {}, st)
  assert.deepEqual(T.missing(next), [id(8)])
  const loop = state([arch(8, { parent: 9 })], { running: [1] }, next)
  assert.deepEqual([T.missing(loop), everyone(await T.build(loop, board))], [[], [id(1)]])
})

test("titles read as words", async () => {
  const say = (s, p) => T.sayTitle(s, p)
  assert.equal(say("lane: TASK-TWO (client-a)", "Client A"), "Task two")
  assert.equal(say("lane: TASK-TWO (client-a)", ""), "Task two (client-a)")
  assert.equal(say("Client A: example title"), "Client A: example title")
  assert.equal(say("done: TASK-EXAMPLE-LONG-TITLE-FOR-A-PAGE"), "Task example long title for a page")
  assert.equal(say(""), "(untitled session)")
  assert.equal(say("Example notes"), "Example notes")
})

test("the line says the agent's own words, else the tool in plain words", async () => {
  const line = (...content) => T.activity([{ type: "assistant", content }])
  const tool = (name, input) => ({ type: "tool", name, state: { status: "running", input } })
  assert.equal(line({ type: "text", text: "**Updating the example page.** Then tests." }, tool("shell", { command: "git merge x" })), "Updating the example page")
  assert.equal(line({ type: "reasoning", text: "example thought" }, tool("shell", { command: "cd x && npx vitest run" })), "Running tests")
  assert.equal(line(tool("read", { path: "/a/b/example.js" })), "Reading example.js")
  assert.equal(line(tool("shell", {})), "Running a command")
  assert.equal(line({ type: "reasoning", text: "x" }), "Thinking")
  for (const bad of [null, [], [{}], [{ type: "assistant" }], [{ type: "assistant", content: [null, { type: "tool" }] }]]) T.activity(bad)
})

test("a big build pauses often, so the host does not stop the plugin", async () => {
  let pauses = 0
  const input = { sessions: T.merge([], Array.from({ length: 1000 }, (_, i) => raw(i + 1))), running: {}, parents: {}, lead: {} }
  await T.build(input, board, async () => { pauses += 1 })
  assert.equal(pauses, 50)
})

test("a model gets a short tag: provider word and one model word", () => {
  const tag = (providerID, id, variant) => T.modelTag({ providerID, id, variant })
  assert.equal(tag("anthropic", "claude-large-0-1", "high"), "Claude Large")
  assert.equal(tag("openai", "gpt-0.1-small"), "GPT Small")
  assert.equal(tag("opencode-go", "example-v0.1-quick"), "Go Quick")
  assert.equal(tag("deepseek", "deepseek-quick"), "DeepSeek Quick")
  assert.equal(tag("openrouter", "example-maker/gpt-0.1-small"), "Router Small")
})

test("a missing model has no tag, never the word unknown", () => {
  for (const m of [null, undefined, "x", {}, { id: "" }, { providerID: "" }, { id: " ", providerID: " " }]) {
    assert.equal(T.modelTag(m), "")
    assert.equal(T.modelFull(m), "")
  }
  assert.equal(T.modelFull({ providerID: "provider-a", id: "model-small", variant: "high" }), "provider-a/model-small, high")
  assert.equal(T.modelFull({ providerID: "provider-a", id: "model-small" }), "provider-a/model-small")
})

test("an unknown provider or model still gets a sensible tag", () => {
  assert.equal(T.modelTag({ providerID: "acme-ai", id: "quasar-9-preview" }), "Acme Quasar")
  assert.equal(T.modelTag({ providerID: "acme", id: "gpt-0.1-nova" }), "Acme Nova")
  assert.equal(T.modelTag({ providerID: "acme", id: "gpt-0.1-latest" }), "Acme Gpt")
  assert.equal(T.modelTag({ providerID: "acme" }), "Acme")
  assert.equal(T.modelTag({ id: "nova" }), "Nova")
})

test("a too long tag is cut with an ellipsis at 16 characters", () => {
  const tag = T.modelTag({ providerID: "openai", id: "gpt-0.1-extraordinarilylongword" })
  assert.equal(tag, "GPT Extraordina…")
  assert.equal(tag.length, 16)
})

test("a session keeps only provider, model and variant as strings; the newer page wins", () => {
  const model = { providerID: "provider-a", id: "model-small", variant: "high", name: "Small", cost: 1, nested: { a: 1 } }
  const old = T.merge([], [raw(1, { model }), raw(2), raw(3, { model: { providerID: 7, id: "nova", variant: null } })])
  assert.deepEqual(old.map((s) => s.model), [{ providerID: "provider-a", id: "model-small", variant: "high" }, null, { providerID: "7", id: "nova", variant: "" }])
  const next = T.merge(old, [raw(1, { model: { providerID: "provider-b", id: "model-large" } })])
  assert.equal(T.modelFull(next[0].model), "provider-b/model-large")
  assert.equal("model" in next[1], true)
})
