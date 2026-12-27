// Triage — pure data shaping: board.json in, display rows out. No UI, no
// services, no network. Everything shown comes from the board; nothing here
// comments on it.

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const STALE_AFTER = 15 * MIN; // the board is rebuilt every 5 minutes
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const rows = (v) => list(v).filter(isObj);
const str = (v) => (typeof v === "string" ? v : v === null || v === undefined ? "" : String(v));
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const time = (v) => {
  const t = typeof v === "string" && v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};
// Board text is lifted from markdown files; drop the marks, keep the words.
// The host does not break inside a word, so very long ones get a soft break.
const SOFT = "\u200b";
const plain = (v) => str(v).replace(/\*\*|`|[\u2610-\u2612]/g, "").replace(/\s+/g, " ").trim().replace(/\S{24}(?=\S{4})/g, "$&" + SOFT);

// ------------------------------------------------------------------ dates
// Europe/Istanbul is UTC+3 all year; fixed here so a UTC host agrees.
const local = (ms) => new Date(ms + 180 * MIN);
const dayOf = (ms) => Math.floor((ms + 180 * MIN) / DAY);
const two = (n) => (n < 10 ? "0" : "") + n;
const clock = (ms) => two(local(ms).getUTCHours()) + ":" + two(local(ms).getUTCMinutes());
function dayName(ms, now) {
  const diff = dayOf(ms) - dayOf(now);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  const d = local(ms);
  const year = d.getUTCFullYear() === local(now).getUTCFullYear() || Math.abs(diff) < 60 ? "" : " " + d.getUTCFullYear();
  return WEEKDAYS[d.getUTCDay()] + " " + d.getUTCDate() + " " + MONTHS[d.getUTCMonth()] + year;
}
const dayTime = (ms, now) => dayName(ms, now) + " " + clock(ms);
function ago(ms, now) {
  const m = Math.round((now - ms) / MIN);
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  if (m < 12 * 60) return Math.round(m / 60) + " h ago";
  return dayTime(ms, now);
}
// "02.01" carries no year: take the one that lands closest to now.
function shortDate(day, month, now) {
  const y = local(now).getUTCFullYear();
  let best = null;
  for (const year of [y - 1, y, y + 1]) {
    const t = Date.UTC(year, month - 1, day, 9);
    if (best === null || Math.abs(t - now) < Math.abs(best - now)) best = t;
  }
  return best;
}

// ------------------------------------------------------------------ names
const ACRONYMS = { opencode: "OpenCode", api: "API", ui: "UI", qa: "QA", pdf: "PDF" };
function words(slug) {
  const parts = str(slug).split(/[-_\s]+/).filter(Boolean);
  return parts
    .map((w, i) => ACRONYMS[w.toLowerCase()] || (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}
function topicName(slug, data) {
  const key = str(slug).toLowerCase();
  const hit = rows(data.projects).find((p) => str(p.data_p).toLowerCase() === key || str(p.slug).toLowerCase() === key);
  return hit ? str(hit.name) : words(slug);
}
function folderName(directory, data) {
  const parts = str(directory).split("/").filter(Boolean);
  if (parts.length === 2 && parts[0] === "Users") return "Home folder";
  let base = parts[parts.length - 1] || "";
  const parent = parts[parts.length - 2] || "";
  if (/-wt$/.test(parent)) base = parent.replace(/-wt$/, "");
  return topicName(base, data);
}

// --------------------------------------------------------------- needs you
// "02.01 client-a — Text … (the lead session, REF-123)"
function parseAsk(raw, data, now) {
  let text = plain(raw);
  let topic = "";
  let at = null;
  const head = text.match(/^(\d{1,2})\.(\d{1,2})\s+(\S+)\s+—\s+/);
  if (head) {
    at = shortDate(Number(head[1]), Number(head[2]), now);
    topic = topicName(head[3], data);
    text = text.slice(head[0].length);
  }
  const ref = (text.match(/\b([A-Z][A-Z0-9]*-\d+)\b/) || [])[1] || "";
  // A closing "(the lead session, REF-123)" is the source, not the question.
  const title = text.replace(/\s*\(the lead session\b[^()]*\)\s*$/i, "") || text;
  return { title: title, topic: topic, at: at, ref: ref };
}
// "Not before", written as "(later: …)" by the board builder:
// {at, text, unreadable}, or nothing. Only a readable mark can
// hold a row back; a board without the field puts every row in Now.
function laterMark(v) {
  if (!isObj(v)) return { at: null, words: "", badMark: "" };
  const text = plain(v.text);
  const at = time(v.at);
  const bad = v.unreadable === true || (at === null && (!text || !!v.at));
  return { at: bad ? null : at, words: bad || at !== null ? "" : text, badMark: bad ? text || "empty" : "" };
}
const isLater = (a, now) => (a.later.at !== null ? a.later.at > now : !!a.later.words);
function prefillFor(ref, title) {
  title = title.split(SOFT).join("");
  const short = title.length > 70 ? title.slice(0, 69).replace(/\s+\S*$/, "") + "…" : title;
  return "Re " + (ref ? ref + " " : "") + "“" + short + "”: ";
}
// Our own reference with nothing typed after it: safe to replace.
const isPrefill = (text) => /^Re [^“”]{0,20}“[^”]*”:\s*$/.test(text);
function recipients(to) {
  const all = str(to).split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!all.length) return "";
  return all[0] + (all.length > 1 ? " +" + (all.length - 1) : "");
}
function needs(data, now) {
  const n = isObj(data.needs) ? data.needs : {};
  const marks = list(n.asks_later);
  const asks = list(n.asks)
    .map((a, i) => (plain(a) ? Object.assign(parseAsk(a, data, now), { index: i, later: laterMark(marks[i]) }) : null))
    .filter(Boolean);
  // Soonest first, then the ones that wait for something said in words.
  const when = (a) => (a.later.at === null ? Infinity : a.later.at);
  return {
    asks: asks.filter((a) => !isLater(a, now)),
    later: asks.filter((a) => isLater(a, now)).sort((a, b) => (when(a) === when(b) ? a.index - b.index : when(a) - when(b))),
    drafts: rows(n.drafts).map((d) => ({
      title: plain(d.subject) || "(no subject)",
      to: recipients(d.to),
      allTo: str(d.to),
      edited: time(d.modified),
      sendAt: time(d.send_at),
      link: /^https:\/\//.test(str(d.web_link)) ? d.web_link : "",
    })),
    draftsError: plain(n.drafts_error),
    mac: rows(n.at_the_mac)
      .map((m) => ({ title: plain(m.lead) || plain(m.text), text: plain(m.text) || plain(m.lead) }))
      .filter((m) => m.title),
  };
}
// "today 14:00"; a mark with a date only starts at midnight.
function startOf(at, now) {
  const day = dayName(at, now).replace(/^(Today|Tomorrow)$/, (d) => d.toLowerCase());
  return day + (clock(at) === "00:00" ? "" : " " + clock(at));
}
// What needs the owner now: rows in Later are not counted.
function needsCount(data, now) {
  const n = needs(data, now);
  return n.asks.length + n.drafts.length + n.mac.length;
}

// ---------------------------------------------------------------- sessions
// The board's own short list, for the other views (the Running view reads the
// server itself, see tree-model.js).
function sessions(data) {
  const r = isObj(data.running) ? data.running : {};
  return rows(r.lead_tree).concat(rows(r.groups).flatMap((g) => rows(g.rows))).map((s) => ({
    id: str(s.id),
    title: sessionTitle(s.title),
    updated: time(s.updated),
    working: s.state === "working",
    nested: (num(s.depth) || 0) > 0,
    orch: s.tag === "orch",
    directory: str(s.directory),
  }));
}

// ------------------------------------------------------------------ coming
const REPEATS = /every\s+\d+\s*(s|sec|min|h)|runs always/i;
// "failed 01.01 02:00 (exit 1)" -> "failed Yesterday 02:00 (exit 1)"
function inWords(text, now) {
  return text.replace(/\b(\d\d)\.(\d\d) (\d\d:\d\d)/g, (_, d, m, t) => dayName(shortDate(Number(d), Number(m), now), now) + " " + t);
}
function sessionTitle(raw) {
  return plain(raw).replace(/^(lane|orch|done):\s*/i, "") || "(untitled session)";
}
function jobs(data, now) {
  const s = isObj(data.scheduled) ? data.scheduled : {};
  return rows(s.lead).concat(rows(s.machine)).map((j) => {
    const name = plain(j.short) || plain(j.label) || "job";
    return {
      name: name,
      title: plain(j.what).replace(/\s*\([^()]*\)$/, "") || name,
      about: plain(j.what),
      schedule: plain(j.schedule),
      next: time(j.next_run),
      last: inWords(plain(j.last), now),
      running: j.running === true,
      status: str(j.status_class) || "ok",
      log: str(j.log_tail).trim(),
      constant: REPEATS.test(str(j.schedule)) || (time(j.next_run) === null && !/\d\d:\d\d/.test(str(j.schedule))),
    };
  });
}
function coming(data, now) {
  const c = isObj(data.coming_up) ? data.coming_up : {};
  const known = sessions(data);
  const items = [];
  for (const o of rows(c.one_shots)) {
    const target = str(o.target);
    const session = /^ses_/.test(target) ? target : "";
    const there = session ? known.find((s) => s.id === session) : null;
    // Only a reminder addressed to the owner (here: via Telegram
    // or a scheduled mail) reaches them directly; the rest wake an agent session.
    const mine = /telegram/i.test(target);
    items.push({
      at: time(o.at),
      mine: mine,
      where: mine ? "Telegram" : "Lead wake",
      title: plain(o.text) || "Reminder",
      goes: session ? (there ? "Goes to " + there.title : "Goes to a session") : target === "lead session" ? "Wakes the lead session" : target,
      session: session,
      lead: target === "lead session",
    });
  }
  for (const d of rows(c.scheduled_sends)) {
    items.push({
      at: time(d.send_at),
      mine: true,
      where: "Mail",
      title: plain(d.subject) || "(no subject)",
      goes: d.to ? "Sends to " + str(d.to) : "",
      link: /^https:\/\//.test(str(d.web_link)) ? d.web_link : "",
    });
  }
  for (const a of rows(data.automations)) {
    items.push({
      at: time(a.next_due),
      where: "OpenCode",
      title: plain(a.name) || "Automation",
      goes: [topicName(a.project, data), plain(a.trigger)].filter(Boolean).join(" · "),
      native: true,
    });
  }
  const all = jobs(data, now);
  for (const j of all) {
    if (j.constant) continue;
    items.push({ at: j.next, where: "Machine job", title: j.title, goes: [j.name, j.schedule].join(" · "), last: j.last });
  }
  const dated = items.filter((i) => i.at !== null && i.at >= now - MIN).sort((a, b) => a.at - b.at);
  const background = dated.filter((i) => !i.mine);
  return {
    mine: dated.filter((i) => i.mine),
    today: background.filter((i) => dayOf(i.at) === dayOf(now)),
    next: background.filter((i) => dayOf(i.at) !== dayOf(now)),
    constant: all.filter((j) => j.constant),
    failed: all.filter((j) => j.status === "failed"),
    unusual: all.filter((j) => j.status !== "failed" && j.status !== "ok"),
  };
}

// ---------------------------------------------------------------- projects
// Board rows: one per project (Active, Lead, Service line, Internal
// tool, Paused). Grouped in screen order; sorted inside a group by nearest
// future date first, then newest work.
const PROJECT_GROUPS = [
  { key: "active", title: "In work", states: ["Active"] },
  { key: "leads", title: "Leads", states: ["Lead"] },
  { key: "own", title: "Our own", states: ["Service line", "Internal tool"] },
  { key: "paused", title: "Paused", states: ["Paused"] },
];
const GROUP_OF = {};
PROJECT_GROUPS.forEach((g) => g.states.forEach((st) => (GROUP_OF[st] = g.key)));

// "2099-01-02" -> UTC midnight of that calendar day (null when not a date).
function isoDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(text));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const t = Date.UTC(y, mo - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return t;
}
function dayStart(now) {
  const d = local(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
// "today" / "yesterday" / "02.01" for the day a row was checked.
function checkedLabel(asof, now) {
  const t = isoDay(asof);
  if (t === null) return "";
  const diff = Math.round((dayStart(now) - t) / DAY);
  if (diff === 0) return "today";
  if (diff === 1) return "yesterday";
  const d = new Date(t);
  return two(d.getUTCDate()) + "." + two(d.getUTCMonth() + 1);
}
function inRepo(directory, repoPaths) {
  const dir = str(directory);
  if (!dir) return false;
  for (const raw of repoPaths) {
    const rp = str(raw).replace(/\/+$/, "");
    if (!rp) continue;
    if (dir === rp || dir.startsWith(rp + "/")) return true;
    const base = rp.split("/").filter(Boolean).pop() || "";
    if (base && (dir.includes("/" + base + "-wt") || dir.includes("/" + base + "-worktrees"))) return true;
  }
  return false;
}
function projectPlan(raw) {
  if (!isObj(raw)) return null;
  const done = num(raw.done);
  const total = num(raw.total);
  return {
    pct: num(raw.pct),
    goal: plain(raw.goal),
    target: plain(raw.target),
    headline: plain(raw.headline),
    counts: done !== null && total !== null ? done + " of " + total + " done" : "",
    updated: str(raw.updated_date || raw.updated || ""),
    phases: rows(raw.phases).map((f) => ({
      n: num(f.n),
      title: plain(f.title),
      done: num(f.done) || 0,
      total: num(f.total) || 0,
      current: f.current === true,
      waits: [],
    })),
  };
}
function projectRow(p, known, now) {
  const state = str(p.state);
  const plan = projectPlan(p.plan);
  const pct = plan && plan.pct !== null ? Math.max(0, Math.min(100, Math.floor(plan.pct))) : null;
  const dateMs = isoDay(p.date);
  const asofMs = isoDay(p.asof);
  const lastWork = time(p.last_work);
  const old = p.old === true;
  const who = plain(p.who);
  const repoPaths = list(p.repo_paths).map(str).filter(Boolean);
  if (!repoPaths.length && str(p.repo)) repoPaths.push(str(p.repo));
  const here = known.filter((s) => inRepo(s.directory, repoPaths));
  const pick = here.find((s) => s.orch) || here.slice().sort((a, b) => (b.updated || 0) - (a.updated || 0))[0] || null;
  // Work newer than the end of the checked day (+24 h grace) means the line
  // may no longer hold; the board flags it, the wording follows the facts.
  const endAsOf = asofMs === null ? null : asofMs + DAY - 3 * 60 * MIN;
  return {
    slug: str(p.slug),
    name: plain(p.name) || plain(p.title) || str(p.slug) || "Project",
    state: state,
    group: GROUP_OF[state] || "",
    now: plain(p.now),
    next: plain(p.next),
    who: who,
    waiting: who && who !== "us" && who !== "nobody" ? who : "",
    date: dateMs,
    asof: asofMs,
    checked: checkedLabel(p.asof, now),
    old: old,
    workSince: old && endAsOf !== null && lastWork !== null && lastWork > endAsOf + DAY,
    oldWhy: plain(p.old_why),
    asks: num(p.asks) !== null ? p.asks : 0,
    working: num(p.working) !== null ? p.working : 0,
    lastWork: lastWork,
    futureDate: dateMs !== null && dateMs >= dayStart(now),
    pct: pct,
    plan: plan,
    goal: plan ? plan.goal : "",
    target: plan ? plan.target : "",
    headline: plan ? plan.headline : "",
    counts: plan ? plan.counts : "",
    phases: plan ? plan.phases : [],
    session: pick ? pick.id : "",
    repo: repoPaths[0] || "",
    repoPaths: repoPaths,
  };
}
function compareProjects(a, b) {
  if (a.futureDate !== b.futureDate) return a.futureDate ? -1 : 1;
  if (a.futureDate && b.futureDate && a.date !== b.date) return a.date - b.date;
  const aw = a.lastWork === null ? -Infinity : a.lastWork;
  const bw = b.lastWork === null ? -Infinity : b.lastWork;
  if (aw !== bw) return bw - aw;
  const an = a.name.toLowerCase(), bn = b.name.toLowerCase();
  return an < bn ? -1 : an > bn ? 1 : 0;
}
function projects(data, now) {
  const known = sessions(data);
  const all = rows(data.projects)
    .map((p) => projectRow(p, known, now))
    .filter((p) => p.group);
  const groups = PROJECT_GROUPS.map((g) => ({
    key: g.key,
    title: g.title,
    rows: all.filter((p) => p.group === g.key).sort(compareProjects),
  })).filter((g) => g.rows.length);
  const active = (groups.find((g) => g.key === "active") || { rows: [] }).rows.length;
  return { groups: groups, active: active, all: all };
}
function done(data, now) {
  const out = [];
  for (const g of rows(data.done)) {
    for (const e of rows(g.entries)) {
      const text = plain(e.text);
      if (!/\p{L}{3}/u.test(text)) continue; // a bare "12:0x" says nothing
      const known = rows(data.projects).find((p) => p.slug === g.slug);
      out.push({ at: time(e.date), project: known ? str(known.name) : plain(g.project), text: text });
    }
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0));
  return out.map((e) => Object.assign(e, { day: e.at === null ? "" : dayName(e.at, now) }));
}

function leadSession(data) {
  return (str(data.lead_link).match(/\/session\/(ses_\w+)/) || [])[1] || "";
}
function staleSince(data, now) {
  const t = time(data.updated);
  return t !== null && now - t > STALE_AFTER ? t : null;
}

module.exports = {
  isObj, str, time, plain, clock, dayName, dayTime, ago,
  needs, needsCount, startOf, prefillFor, isPrefill, sessions, coming, projects, done, sessionTitle, folderName, leadSession, staleSince,
};
