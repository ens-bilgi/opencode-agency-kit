// Run from this package directory: node --test gui/pills-model.test.mjs
// gui/ is CommonJS for the Rune host while package.json says "module", so the
// model is loaded through the same small wrapper as the other gui tests.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

const module = { exports: {} }
new Function("module", "exports", "require", readFileSync(new URL("./pills-model.js", import.meta.url), "utf8"))(module, module.exports, () => {
  throw new Error("the model must not import anything")
})
const M = module.exports

// Far-future reset times so Date.now() never expires a window in a test.
const FUTURE = Math.floor(Date.parse("2099-01-01T00:00:00Z") / 1000)
const w = (percent, label, short) => ({ percent, label, short, resetsAt: FUTURE })
const claude = (five, week) => ({
  snapshot: {
    windows: {
      five_hour: w(five, "5-hour limit", "5h"),
      seven_day: w(week, "Weekly limit", "wk"),
    },
  },
})
const openai = (five, week) => ({
  fiveHour: w(five, "5-hour limit", "5h"),
  weekly: w(week, "Weekly limit", "wk"),
})
const go = (roll, week, month) => ({
  windows: {
    rolling: w(roll, "Rolling limit", "roll"),
    weekly: w(week, "Weekly limit", "wk"),
    monthly: w(month, "Monthly limit", "mo"),
  },
})
const nexus = (session, month) => ({
  windows: {
    session: w(session, "5-hour session", "5h"),
    monthly: w(month, "Monthly limit", "mo"),
  },
})

test("normal values: short phone text, full accessibility label", () => {
  assert.deepEqual(M.phonePill("claude", claude(10, 20), ""), { text: "Claude 20%", label: "Claude, week 20%" })
  assert.deepEqual(M.phonePill("openai", openai(30, 10), ""), { text: "OpenAI 30%", label: "OpenAI, 5-hour 30%" })
  assert.deepEqual(M.phonePill("go", go(10, 30, 20), ""), { text: "Go 30%", label: "Go, week 30%" })
  assert.deepEqual(M.phonePill("nexus", nexus(0, 0.4), ""), { text: "Nexus 0%", label: "Nexus, month 0%" })
})

test("all four sources at 100 %", () => {
  // Equal percentages keep the first window in payload order as the binding one.
  assert.deepEqual(M.phonePill("claude", claude(100, 100), ""), { text: "Claude 100%", label: "Claude, 5-hour 100%" })
  assert.deepEqual(M.phonePill("openai", openai(100, 100), ""), { text: "OpenAI 100%", label: "OpenAI, 5-hour 100%" })
  assert.deepEqual(M.phonePill("go", go(100, 100, 100), ""), { text: "Go 100%", label: "Go, rolling 100%" })
  assert.deepEqual(M.phonePill("nexus", nexus(100, 100), ""), { text: "Nexus 100%", label: "Nexus, 5-hour 100%" })
  // The worst case the phone row is measured against: all four at 100 %.
  assert.deepEqual(["claude", "openai", "go", "nexus"].map((s) => M.phonePill(s, {
    claude: claude(100, 100), openai: openai(100, 100), go: go(100, 100, 100), nexus: nexus(100, 100),
  }[s], "").text), ["Claude 100%", "OpenAI 100%", "Go 100%", "Nexus 100%"])
})

test("binding window wins: the highest percentage across all windows", () => {
  assert.deepEqual(M.phonePill("go", go(10, 20, 60), ""), { text: "Go 60%", label: "Go, month 60%" })
  assert.deepEqual(M.phonePill("openai", openai(80, 10), ""), { text: "OpenAI 80%", label: "OpenAI, 5-hour 80%" })
})

test("null percent: reset wording, never a crash or an empty pill", () => {
  const allNull = M.phonePill("claude", claude(null, null), "")
  assert.deepEqual(allNull, { text: "Claude reset", label: "Claude, reset" })
  // One null window next to a real one: the real one is binding.
  const mixed = M.phonePill("go", go(null, 20, null), "")
  assert.deepEqual(mixed, { text: "Go 20%", label: "Go, week 20%" })
  // Reset-since-reading forces the window to null too.
  const expired = { windows: { rolling: { ...w(10, "Rolling limit", "roll"), resetSinceReading: true }, weekly: { ...w(null, "Weekly limit", "wk") } } }
  assert.deepEqual(M.phonePill("go", expired, ""), { text: "Go reset", label: "Go, reset" })
})

test("never-loaded source is quiet; loaded-then-failed keeps the older behaviour", () => {
  const long = "threw: connect ECONNREFUSED 127.0.0.1:4097 — a very long error message that would break the row"
  // Never returned data yet: just the name, no error text anywhere.
  assert.deepEqual(M.phonePill("nexus", null, long), { text: "Nexus", label: "Nexus" })
  assert.deepEqual(M.phonePill("nexus", null, long, false), { text: "Nexus", label: "Nexus" })
  // Data was seen once, then failed with nothing current: name and a
  // dash on screen, the error wording in the accessibility label.
  const failed = M.phonePill("nexus", null, long, true)
  assert.equal(failed.text, "Nexus –")
  assert.equal(failed.label, "Nexus, error: " + long)
  // A stale reading still shows its numbers; the error badge lives in the popover.
  assert.deepEqual(M.phonePill("nexus", nexus(10, 20), "refresh failed — showing last fetched values"), {
    text: "Nexus 20%",
    label: "Nexus, month 20%",
  })
  assert.deepEqual(M.phonePill("nexus", nexus(10, 20), "refresh failed — showing last fetched values", true), {
    text: "Nexus 20%",
    label: "Nexus, month 20%",
  })
})

test("before data arrives: the pill stays short", () => {
  assert.deepEqual(M.phonePill("claude", null, ""), { text: "Claude", label: "Claude" })
  assert.deepEqual(M.phonePill("openai", undefined, ""), { text: "OpenAI", label: "OpenAI" })
  assert.deepEqual(M.phonePill("go", {}, ""), { text: "Go …", label: "Go, loading" })
  assert.deepEqual(M.phonePill("nexus", {}, ""), { text: "Nexus …", label: "Nexus, loading" })
})

test("all four sources keep their names and short texts bounded", () => {
  const payloads = {
    claude: claude(100, 100),
    openai: openai(100, 100),
    go: go(100, 100, 100),
    nexus: nexus(100, 100),
  }
  for (const src of ["claude", "openai", "go", "nexus"]) {
    const p = M.phonePill(src, payloads[src], "")
    assert.ok(p.text.length <= 11, `${src}: phone text too long: ${p.text}`)
    assert.equal(p.text, M.NAMES[src] + " 100%")
    assert.match(p.label, new RegExp("^" + M.NAMES[src] + ", .+ 100%$"))
  }
})

test("wide titlebar pillLabel keeps its full wording", () => {
  assert.equal(M.pillLabel("claude", claude(10, 20)), "Claude · 5h 10% · wk 20%")
  assert.equal(M.pillLabel("openai", openai(30, 10)), "OpenAI · 5h 30% · wk 10%")
  assert.equal(M.pillLabel("go", go(10, 30, 20)), "Go · roll 10% · wk 30% · mo 20%")
  assert.equal(M.pillLabel("nexus", nexus(0, 0.4)), "Nexus · 5h 0% · mo 0%")
  assert.equal(M.pillLabel("claude", null), "Claude")
  assert.equal(M.pillLabel("claude", claude(null, null)), "Claude · reset")
})

// ---------------------------------------------------------- next reset timer
const NOW = Date.parse("2098-06-01T12:00:00.000Z")
const sec = (ms) => Math.floor(ms / 1000)
const stateOf = (payloads) => Object.fromEntries(["claude", "openai", "go", "nexus"].map((s) => [s, { data: payloads[s] ?? null }]))

test("nextResetMs: earliest future reset across several sources", () => {
  const st = stateOf({
    openai: openai(10, 20),
    go: go(10, 20, 30),
    nexus: nexus(10, 20),
  })
  st.openai.data.fiveHour.resetsAt = sec(NOW + 9000)
  st.openai.data.weekly.resetsAt = sec(NOW + 6000)
  st.go.data.windows.rolling.resetsAt = sec(NOW + 5000)
  st.go.data.windows.weekly.resetsAt = sec(NOW + 3000)
  st.nexus.data.windows.monthly.resetsAt = sec(NOW + 8000)
  assert.equal(M.nextResetMs(st, NOW), NOW + 3000)
})

test("nextResetMs: past resets are ignored", () => {
  const st = stateOf({ claude: claude(10, 20), go: go(10, 20, 30) })
  st.claude.data.snapshot.windows.five_hour.resetsAt = sec(NOW - 60000)
  st.claude.data.snapshot.windows.seven_day.resetsAt = sec(NOW - 1000)
  st.go.data.windows.rolling.resetsAt = sec(NOW - 500)
  st.go.data.windows.weekly.resetsAt = sec(NOW + 4000)
  st.go.data.windows.monthly.resetsAt = sec(NOW + 9000)
  assert.equal(M.nextResetMs(st, NOW), NOW + 4000)
})

test("nextResetMs: a reset exactly now is not in the future", () => {
  const st = stateOf({ go: go(10, 20, 30) })
  st.go.data.windows.rolling.resetsAt = sec(NOW)
  st.go.data.windows.weekly.resetsAt = sec(NOW)
  st.go.data.windows.monthly.resetsAt = sec(NOW)
  assert.equal(M.nextResetMs(st, NOW), null)
  st.go.data.windows.monthly.resetsAt = sec(NOW + 1000)
  assert.equal(M.nextResetMs(st, NOW), NOW + 1000)
})

test("nextResetMs: no resets or no data gives null", () => {
  const bare = {
    claude: { snapshot: { windows: { seven_day: { percent: 20 } } } },
    openai: { fiveHour: { percent: 30 }, weekly: { percent: 10 } },
    go: { windows: { rolling: { percent: 10 }, weekly: { percent: 30 }, monthly: { percent: 20 } } },
    nexus: { windows: { session: { percent: 0 }, monthly: { percent: 10 } } },
  }
  assert.equal(M.nextResetMs(stateOf(bare), NOW), null)
  assert.equal(M.nextResetMs(stateOf({}), NOW), null)
  assert.equal(M.nextResetMs(null, NOW), null)
})

test("nextResetMs: ISO and seconds reset forms both work", () => {
  const st = stateOf({
    claude: { snapshot: { windows: { seven_day: { percent: 20, resetsAtISO: new Date(NOW + 7000).toISOString() } } } },
    openai: { fiveHour: { percent: 30, resetsAt: sec(NOW + 2000) }, weekly: { percent: 10 } },
  })
  assert.equal(M.nextResetMs(st, NOW), NOW + 2000)
  const isoOnly = stateOf({
    claude: { snapshot: { windows: { seven_day: { percent: 20, resetsAtISO: new Date(NOW + 7000).toISOString() } } } },
  })
  assert.equal(M.nextResetMs(isoOnly, NOW), NOW + 7000)
})
