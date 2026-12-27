// Usage-pill labels and window extraction (pure: no UI, no services, no
// network). The server half sends the usage payloads; everything here only
// shapes them into the wide titlebar pill wording and the short phone chip
// wording. Wide pills keep the full "Claude · 5h 10% · wk 20%" wording; the
// phone chip drops the window name ("Claude 20%") so all four fit one row,
// and keeps the full wording as its accessibility label.

const NAMES = { claude: "Claude", openai: "OpenAI", go: "Go", nexus: "Nexus" };
const LONG_WINDOW = { "5h": "5-hour", wk: "week", mo: "month", roll: "rolling" };

function isTable(v) {
  return typeof v === "object" && v !== null;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function parseISODate(s) {
  if (typeof s !== "string") return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
function resetMsOf(w) {
  if (!isTable(w)) return null;
  const sec = num(w.resetsAt);
  if (sec !== null) return sec * 1000;
  return parseISODate(w.resetsAtISO);
}

// Normalized window: {label, short, percent, lastPercent, resetsMs, resetSince}
function normWindow(w, fallbackLabel, short) {
  if (!isTable(w)) return null;
  let pct = num(w.percent);
  if (pct === null && num(w.utilization) !== null) pct = w.utilization * 100;
  const resetSince = w.resetSinceReading === true || w.expired === true;
  const resetsMs = resetMsOf(w);
  const past = resetsMs !== null && resetsMs <= Date.now();
  return {
    label: typeof w.label === "string" && w.label ? w.label : fallbackLabel,
    short: short,
    percent: resetSince || past ? null : pct,
    lastPercent: num(w.lastPercent),
    resetsMs: resetsMs,
    resetSince: resetSince || past,
  };
}
function claudeWindows(data) {
  const snap = isTable(data) && isTable(data.snapshot) ? data.snapshot : null;
  const wins = snap && isTable(snap.windows) ? snap.windows : {};
  const out = [];
  if (wins.five_hour) out.push(normWindow(wins.five_hour, "5-hour limit", "5h"));
  if (wins.seven_day) out.push(normWindow(wins.seven_day, "Weekly limit", "wk"));
  return out.filter(Boolean);
}
function openAIWindows(data) {
  if (!isTable(data)) return [];
  return [
    normWindow(data.fiveHour, "5-hour limit", "5h"),
    normWindow(data.weekly, "Weekly limit", "wk"),
  ].filter(Boolean);
}
function goWindows(data) {
  const wins = isTable(data) && isTable(data.windows) ? data.windows : {};
  return [
    normWindow(wins.rolling, "Rolling limit", "roll"),
    normWindow(wins.weekly, "Weekly limit", "wk"),
    normWindow(wins.monthly, "Monthly limit", "mo"),
  ].filter(Boolean);
}
// The 5-hour session opens at its first use: none open = 0 %, without a reset time.
function nexusWindows(data) {
  const wins = isTable(data) && isTable(data.windows) ? data.windows : {};
  const session = normWindow(wins.session, "5-hour session", "5h");
  if (session && wins.session.status === "not-open") session.note = "no session open · starts with the next use";
  return [session, normWindow(wins.monthly, "Monthly limit", "mo")].filter(Boolean);
}
function windowsOf(source, data) {
  if (source === "claude") return claudeWindows(data);
  if (source === "openai") return openAIWindows(data);
  if (source === "go") return goWindows(data);
  if (source === "nexus") return nexusWindows(data);
  return [];
}

// Wide titlebar pill: every window, e.g. "Go · roll 10% · wk 20% · mo 30%".
function pillLabel(source, data) {
  const name = NAMES[source] || source;
  if (!isTable(data)) return name;
  const wins = windowsOf(source, data);
  if (!wins.length) return name + " · …";
  if (wins.every((w) => w.percent === null)) return name + " · reset";
  const parts = wins.map((w) =>
    w.percent === null ? w.short + " reset" : w.short + " " + Math.round(w.percent) + "%"
  );
  return name + " · " + parts.join(" · ");
}

function bindingWindow(source, data) {
  const wins = windowsOf(source, data);
  let best = null;
  for (const w of wins) {
    if (w.percent !== null && (best === null || w.percent > best.percent)) best = w;
  }
  return { wins, best };
}

// Phone composer chip: {text, label}. text is the short visible wording
// ("Claude 20%", "Nexus –", "Claude reset", "Claude …"); label is the full
// wording for screen readers ("Claude, week 20%"). A source that has
// never returned data yet is quiet at first start: just its name, no
// error text (the error lives in the popover). Once data has been seen
// (`seenData`, or data is present), an error with no current data keeps
// the older behaviour — only the name and a dash on screen, the error
// wording in the label — so a long error can never push the fourth
// pill onto a second row.
function phonePill(source, data, error, seenData) {
  const name = NAMES[source] || source;
  const err = typeof error === "string" ? error.trim() : "";
  const seen = typeof seenData === "boolean" ? seenData : isTable(data);
  if (err && !isTable(data) && seen) {
    return { text: name + " –", label: name + ", error: " + err };
  }
  if (!isTable(data)) return { text: name, label: name };
  const { wins, best } = bindingWindow(source, data);
  if (!wins.length) return { text: name + " …", label: name + ", loading" };
  if (!best) return { text: name + " reset", label: name + ", reset" };
  const pct = Math.round(best.percent) + "%";
  const windowName = LONG_WINDOW[best.short] || best.label || best.short;
  return { text: name + " " + pct, label: name + ", " + windowName + " " + pct };
}

// Earliest reset still ahead of nowMs over every window of all four sources,
// in ms; null when nothing is due. Past or missing reset times are ignored.
function nextResetMs(state, nowMs) {
  let next = null;
  for (const src of Object.keys(NAMES)) {
    const s = isTable(state) && isTable(state[src]) ? state[src] : null;
    if (!s) continue;
    for (const w of windowsOf(src, s.data)) {
      if (w.resetsMs === null || w.resetsMs <= nowMs) continue;
      if (next === null || w.resetsMs < next) next = w.resetsMs;
    }
  }
  return next;
}

module.exports = { NAMES, windowsOf, pillLabel, phonePill, nextResetMs };
