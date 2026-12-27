/**
 * usage-and-triage allowlist tests — run: node test/allowlist.test.mjs
 * Proves: only the six fixed sources resolve (usage = exact loopback
 * URLs from the configured usageBase, needs = the configured board
 * file, tree = the spawn record and lead-session files); every other
 * input (URLs, paths, lookalikes) is refused; a non-loopback usageBase
 * falls back to the default; the board payload guard accepts the board
 * shape and refuses everything else.
 */
import assert from "node:assert/strict"

import { expandHome, fetchJson, isBoardPayload, isTreePayload, makeSources, parseLead, parseSpawned, resolveSource, usageBaseFrom } from "../src/allowlist.js"

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`ok - ${name}`)
}

check("six fixed sources resolve: usage loopback URLs, needs the board file, tree its two files", () => {
  const cfg = makeSources({ boardFile: "~/board/board.json", spawnFile: "/state/spawned.jsonl", leadFile: "/state/lead.json" })
  assert.equal(resolveSource("claude", cfg.sources).url, "http://127.0.0.1:4097/oc-claude-usage.json")
  assert.equal(resolveSource("openai", cfg.sources).url, "http://127.0.0.1:4097/oc-openai-usage.json")
  assert.equal(resolveSource("go", cfg.sources).url, "http://127.0.0.1:4097/oc-go-usage.json")
  assert.equal(resolveSource("nexus", cfg.sources).url, "http://127.0.0.1:4097/oc-nexus-usage.json")
  assert.ok(cfg.boardFile.endsWith("/board/board.json"))
  assert.equal(resolveSource("needs", cfg.sources).file, cfg.boardFile)
  assert.equal(resolveSource("needs", cfg.sources).url, undefined)
  assert.deepEqual(Object.keys(cfg.sources).sort(), ["claude", "go", "needs", "nexus", "openai", "tree"])
  assert.deepEqual(resolveSource("tree", cfg.sources), { file: "/state/spawned.jsonl", lead: "/state/lead.json", kind: "tree" })
  // Defaults: no board, spawn record or lead session configured.
  const bare = makeSources()
  assert.equal(bare.boardFile, "")
  assert.equal(bare.spawnFile, "")
  assert.equal(bare.leadFile, "")
  assert.equal(resolveSource("needs", bare.sources).file, "")
  // The default table (no second argument) is the bare configuration.
  assert.equal(resolveSource("claude").url, "http://127.0.0.1:4097/oc-claude-usage.json")
})

check("a configured loopback usageBase is used; anything else falls back to the default", () => {
  assert.equal(usageBaseFrom("http://localhost:4187/"), "http://localhost:4187")
  assert.equal(usageBaseFrom("http://127.0.0.1:4187"), "http://127.0.0.1:4187")
  for (const bad of ["https://example.com", "http://example.com:4097", "http://192.168.1.5:4097", "http://127.0.0.1.evil.example", "", null, undefined, 42, "not a url"]) {
    assert.equal(usageBaseFrom(bad), "http://127.0.0.1:4097", `should fall back: ${JSON.stringify(bad)}`)
  }
  const cfg = makeSources({ usageBase: "http://127.0.0.1:4187" })
  assert.equal(resolveSource("go", cfg.sources).url, "http://127.0.0.1:4187/oc-go-usage.json")
  assert.equal(expandHome("~/x/y.json", "/home/example"), "/home/example/x/y.json")
  assert.equal(expandHome("/abs/x.json", "/home/example"), "/abs/x.json")
  assert.equal(expandHome("", "/home/example"), "")
  assert.equal(expandHome(null), "")
})

check("non-allowlisted inputs are refused", () => {
  const refused = [
    "",
    "http://127.0.0.1:4096/api/info",
    "http://127.0.0.1:4096/oc-claude-usage.json",
    "http://127.0.0.1:4097/api/info",
    "http://127.0.0.1:4097/",
    "https://example.com/oc-claude-usage.json",
    "/oc-claude-usage.json",
    "../oc-claude-usage.json",
    "claude/../api",
    "CLAUDE",
    "Claude",
    "claude ",
    " claude",
    "usage",
    "automations",
    "http://127.0.0.1:41871/",
    "http://127.0.0.1:41871/board.json",
    "/state/board.json",
    "board.json",
    "spawned.jsonl",
    "tree/../needs",
    "../board/board.json",
    "127.0.0.1:4096",
    null,
    undefined,
    42,
    {},
    ["claude"],
  ]
  for (const bad of refused) {
    assert.equal(resolveSource(bad), null, `should refuse: ${JSON.stringify(bad)}`)
    assert.equal(resolveSource(bad, makeSources({ boardFile: "/state/board.json" }).sources), null)
  }
})

check("every URL source is loopback http; every entry has exactly url XOR file", () => {
  const cfg = makeSources({ boardFile: "/state/board.json", usageBase: "http://localhost:4187" })
  for (const entry of Object.values(cfg.sources)) {
    assert.ok(("url" in entry) !== ("file" in entry), JSON.stringify(entry))
    if (!entry.url) continue
    const u = new URL(entry.url)
    assert.equal(u.protocol, "http:")
    assert.ok(u.hostname === "127.0.0.1" || u.hostname === "localhost", entry.url)
    assert.ok(!entry.url.includes(".."), entry.url)
  }
  assert.ok(cfg.boardFile.endsWith("/board.json"))
  assert.ok(!cfg.boardFile.includes("://"))
})

check("isBoardPayload accepts the board shape only", () => {
  assert.equal(isBoardPayload({ counts: { needs: 2 }, needs: { asks: [] } }), true)
  // Full documented shape, incl. `done` (contract: passed through whole).
  assert.equal(
    isBoardPayload({
      updated: "2026-01-15T00:00:00+03:00",
      counts: { needs: 1 },
      lead_link: "",
      needs: {},
      coming_up: { one_shots: [], scheduled_sends: [] },
      scheduled: { lead: [], machine: [] },
      automations: [],
      running: { lead_tree: [], groups: [] },
      done: [{ project: "X", entries: [] }],
      projects: [],
      errors: {},
    }),
    true
  )
  assert.equal(isBoardPayload({ counts: {}, needs: {} }), true)
  const refused = [
    null,
    undefined,
    "html",
    42,
    [],
    {},
    { counts: {} },
    { needs: {} },
    { counts: null, needs: {} },
    { counts: {}, needs: null },
    { counts: [], needs: {} },
  ]
  for (const bad of refused) {
    assert.equal(isBoardPayload(bad), false, `should refuse: ${JSON.stringify(bad)}`)
  }
})

check("the spawn record gives checked session ids only; the lead file gives live + retired", () => {
  const a = "ses_example1"
  const b = "ses_example2"
  const c = "ses_example3"
  const text = [
    JSON.stringify({ child: a, parent: b, at: "2026-01-15T17:00:00+03:00", note: "/etc/passwd" }),
    "not json", "null", "[]", "",
    JSON.stringify({ child: a, parent: "../../x" }),
    JSON.stringify({ child: "__proto__", parent: b }),
    JSON.stringify({ child: b, parent: b }),
    JSON.stringify({ child: a, parent: c }),
    '{"child":"' + b, // a line cut off half way
  ].join("\n")
  assert.deepEqual(parseSpawned(text), { [a]: c })
  assert.deepEqual(parseSpawned(""), {})
  assert.deepEqual(parseSpawned(null), {})
  assert.deepEqual(parseLead({ lead: a, title: "x", previous: [{ lead: b, why: "y" }, c, null, { session: 5 }] }), { live: a, previous: [b, c] })
  assert.deepEqual(parseLead({ session: a, previous: [{ session: b }] }), { live: a, previous: [b] })
  for (const bad of [null, [], "x", { lead: "/tmp" }]) assert.deepEqual(parseLead(bad), { live: "", previous: [] })
  assert.equal(isTreePayload({ parents: {}, lead: { live: "", previous: [] } }), true)
  for (const bad of [null, {}, { parents: [], lead: {} }, { parents: {} }]) assert.equal(isTreePayload(bad), false)
})

await (async () => {
  const seen = []
  const okFetch = async (url, opts) => {
    seen.push(opts)
    return { ok: true, json: async () => ({ hello: "world" }) }
  }
  assert.deepEqual(await fetchJson("http://127.0.0.1:41871/oc-claude-usage.json", okFetch), { hello: "world" })
  assert.equal(seen[0].redirect, "error")
  // A refused redirect (the fake rejects, as redirect: "error" does)
  // is a quiet null, never a throw escaping the helper.
  const refusingFetch = async (url, opts) => {
    seen.push(opts)
    throw new Error("redirect refused")
  }
  assert.equal(await fetchJson("http://127.0.0.1:41871/oc-claude-usage.json", refusingFetch), null)
  assert.equal(seen[1].redirect, "error")
  const httpFailFetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  assert.equal(await fetchJson("http://127.0.0.1:41871/oc-claude-usage.json", httpFailFetch), null)
  passed += 1
  console.log("ok - fetchJson sends redirect: \"error\" and reports a refused redirect as null")
})()

console.log(`${passed} checks passed`)
