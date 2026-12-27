// Triage — the tree of all sessions: plain data in, nodes out. No UI, no
// services, no network. Shapes only what the server and the spawn record say.

const M = require("./triage-model");

const isObj = M.isObj;
const str = M.str;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ------------------------------------------------------------------- input
// Only what the tree needs, so a thousand sessions stay light in memory.
function slimModel(m) {
  if (!isObj(m)) return null;
  const providerID = str(m.providerID).trim();
  const id = str(m.id).trim();
  const variant = str(m.variant).trim();
  if (!providerID && !id) return null;
  return { providerID, id, variant };
}
function slim(s) {
  if (!isObj(s) || !/^ses_\w+$/.test(str(s.id))) return null;
  const t = isObj(s.time) ? s.time : {};
  return {
    id: s.id,
    title: str(s.title),
    parent: str(s.parentID),
    fork: isObj(s.fork) ? str(s.fork.sessionID) : "",
    directory: isObj(s.location) ? str(s.location.directory) : "",
    outcome: str(s.outcome),
    model: slimModel(s.model),
    created: num(t.created) || 0,
    updated: num(t.updated) || num(t.created) || 0,
    busy: num(t.busy),
    idle: num(t.idle),
    archived: num(t.archived) || 0,
  };
}
// A newer page laid over what is already known.
function merge(old, page) {
  const byId = new Map(old.map((s) => [s.id, s]));
  for (const raw of page) {
    const s = slim(raw);
    if (s) byId.set(s.id, s);
  }
  return Array.from(byId.values());
}

const own = (o, k) => (isObj(o) && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined);
// What a session hangs under: OpenCode's own parent, else who spawned it, else
// what it was forked from.
const ups = (s, links) => [s.parent, str(own(links, s.id)), s.fork].filter(Boolean);

// Lays pages over the known state: {sessions, shelved}. An archived session
// leaves the list, unless it runs. `shelved` keeps {id, parent, fork} of the
// archived ones that something in the list still hangs under, nothing else.
function settle(state, page) {
  const running = isObj(state.running) ? state.running : {};
  const shelf = Object.assign({}, state.shelved);
  const sessions = [];
  for (const s of merge(state.sessions, page)) {
    if (s.archived && own(running, s.id) !== true) {
      shelf[s.id] = { id: s.id, parent: s.parent, fork: s.fork };
    } else {
      delete shelf[s.id];
      sessions.push(s);
    }
  }
  const shelved = {};
  const queue = sessions.slice();
  while (queue.length) {
    for (const up of ups(queue.pop(), state.parents)) {
      const hit = own(shelf, up);
      if (!hit || own(shelved, up)) continue;
      shelved[up] = hit;
      queue.push(hit);
    }
  }
  return { sessions: sessions, shelved: shelved };
}

// ------------------------------------------------------------------- words
// "TASK-ONE" -> "Task one"; a normal title stays as it is.
function sayTitle(raw, project) {
  let title = str(raw).trim().replace(/^stopped:\s*/i, "").replace(/^(lane|orch|done):\s*/i, "");
  const tail = title.match(/\s*\(([^()]{2,24})\)$/);
  if (tail && project && project.toLowerCase().startsWith(tail[1].toLowerCase().split(/[\s-]/)[0])) {
    title = title.slice(0, title.length - tail[0].length) || title;
  }
  title = title.replace(/^[A-Z0-9]+(?:-[A-Z0-9]+)+(?![\w-])/, (code) => {
    const words = code.split("-").map((w) => (/\d/.test(w) || /^(PDF|UI|API|QA)$/.test(w) ? w : w.toLowerCase()));
    const text = words.join(" ");
    return text.charAt(0).toUpperCase() + text.slice(1);
  });
  return M.sessionTitle(title);
}
function span(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return "just now";
  if (m < 60) return m + " min";
  if (m < 48 * 60) return Math.round(m / 60) + " h";
  return Math.round(m / 1440) + " days";
}
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);

// ------------------------------------------------------------ model tags
// A short tag for the tight row: provider word + one model word, never a
// table of every model. A new model gets a sensible tag without a change.
// Only providers whose name does not say it by itself; any other one gets the
// first word of its id.
const PROVIDER_WORD = {
  anthropic: "Claude",
  openai: "GPT",
  "opencode-go": "Go",
  deepseek: "DeepSeek",
  openrouter: "Router",
};
const MAKER_WORDS = new Set([
  "gpt", "claude", "muse", "deepseek", "gemini", "llama", "qwen", "mistral",
  "grok", "kimi", "glm", "gemma", "phi", "openai", "anthropic", "meta",
]);
const NOISE_WORDS = new Set([
  "contributor", "contributors", "preview", "latest", "beta", "alpha",
  "experimental", "exp", "free", "instruct",
]);
const big = (w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : "");
const isVersion = (w) => /^v?\d/i.test(w);
function providerWord(providerID) {
  const raw = str(providerID).trim().toLowerCase();
  if (!raw) return "";
  if (PROVIDER_WORD[raw]) return PROVIDER_WORD[raw];
  const first = raw.split(/[-_\s]+/).filter(Boolean)[0] || "";
  return big(first);
}
function modelWord(id) {
  const last = str(id).trim().split("/").filter(Boolean).pop() || "";
  const pieces = last.split(/[-_]+/).filter(Boolean);
  if (!pieces.length) return "";
  const kept = pieces.filter((p) => {
    const low = p.toLowerCase();
    return !isVersion(p) && !MAKER_WORDS.has(low) && !NOISE_WORDS.has(low);
  });
  return big(kept.length ? kept[kept.length - 1] : pieces[0]);
}
function modelTag(model) {
  if (!isObj(model)) return "";
  const id = str(model.id).trim();
  const provider = str(model.providerID).trim();
  if (!id && !provider) return "";
  const tag = [providerWord(provider), modelWord(id)].filter(Boolean).join(" ");
  if (!tag) return "";
  return tag.length > 16 ? tag.slice(0, 15) + "…" : tag;
}
function modelFull(model) {
  if (!isObj(model)) return "";
  const provider = str(model.providerID).trim();
  const id = str(model.id).trim();
  const variant = str(model.variant).trim();
  const base = provider && id ? provider + "/" + id : provider || id;
  if (!base) return "";
  return variant ? base + ", " + variant : base;
}

// -------------------------------------------------------------------- tree
//   input: {sessions: [slim], shelved: {id: {id, parent, fork}}, running: {id: true}, parents: {child: parent}, lead: {live, previous}}
//   data: the board, for project names (optional)
//   pause: awaited every STEP sessions. The host stops a plugin that runs longer
//   than 250 ms in one go, and a thousand sessions take longer than that.
// A node: {id, raw, project, above, lead, state, children, live, below, ended, started, orch}
//   state: running | idle | finished | failed | stopped | unknown
//   live: it, or something under it, is running · below: how many under it are
const STEP = 100;
async function build(input, data, pause) {
  let work = 0;
  const due = () => !!pause && ++work % STEP === 0;
  const folders = new Map(); // a few dozen folders for all sessions
  const projectOf = (dir) => {
    if (!folders.has(dir)) folders.set(dir, M.folderName(dir, data));
    return folders.get(dir);
  };
  const running = isObj(input.running) ? input.running : {};
  const links = isObj(input.parents) ? input.parents : {};
  const lead = isObj(input.lead) ? input.lead : {};
  const live = str(lead.live);
  const retired = new Set((Array.isArray(lead.previous) ? lead.previous : []).filter((id) => id !== live));
  const shelved = isObj(input.shelved) ? input.shelved : {};

  // Subagents of an archived session went with it: left out, unless they run
  // or something under them does.
  const all = new Map(input.sessions.map((s) => [s.id, s]));
  const parentOf = (id) => (all.get(id) || own(shelved, id) || {}).parent || "";
  const climb = (id, stop) => {
    const seen = new Set();
    for (let up = parentOf(id); up && !seen.has(up) && !(live && (up === live || retired.has(up))); up = parentOf(up)) {
      if (stop(up)) return true;
      seen.add(up);
    }
    return false;
  };
  const needed = new Set();
  for (const id of Object.keys(running)) {
    needed.add(id);
    climb(id, (up) => !needed.add(up));
  }
  const hidden = new Set();
  for (const s of input.sessions) {
    if (due()) await pause();
    if (s.id !== live && !needed.has(s.id) && climb(s.id, (up) => !all.has(up) && !!own(shelved, up))) hidden.add(s.id);
  }

  const nodes = new Map();
  for (const s of input.sessions) {
    if (nodes.has(s.id) || hidden.has(s.id)) continue;
    if (due()) await pause();
    const isLead = s.id === live;
    const orch = isLead || /^orch:/i.test(s.title);
    const on = own(running, s.id) === true;
    nodes.set(s.id, {
      id: s.id, raw: s, project: projectOf(s.directory), above: "", lead: isLead, orch: orch,
      state: on ? "running"
        : /^stopped:/i.test(s.title) || s.outcome === "interrupted" ? "stopped"
        : s.outcome === "failed" ? "failed"
        : orch ? "idle"
        : s.outcome === "succeeded" ? "finished" : "unknown",
      started: s.busy || s.created, ended: s.idle || s.updated,
      up: "", children: [], live: on, below: 0,
    });
  }
  if (live && !nodes.has(live)) {
    nodes.set(live, { id: live, raw: null, project: "Lead", above: "", lead: true, orch: true, state: "idle", started: 0, ended: 0, up: "", children: [], live: false, below: 0 });
  }

  // Who it hangs under: OpenCode's own parent, else who spawned it, else what
  // it was forked from. Every retired lead stands for the live one, and what is
  // left out hands its children on to what it hung under itself.
  const place = (s) => {
    const seen = new Set([s.id]);
    const queue = ups(s, links);
    while (queue.length) {
      const id = queue.shift();
      const up = live && retired.has(id) ? live : id;
      if (seen.has(up)) continue;
      seen.add(up);
      if (nodes.has(up)) return up;
      const gone = hidden.has(up) ? all.get(up) : own(shelved, up);
      if (gone) queue.unshift(...ups(gone, links));
    }
    return "";
  };
  for (const n of nodes.values()) {
    if (n.lead || !n.raw) continue;
    if (due()) await pause();
    if (live && retired.has(n.id)) {
      n.up = live;
      continue;
    }
    n.up = place(n.raw);
  }
  // A loop is cut where it closes; that session then counts as parentless.
  const safe = new Set();
  for (const start of nodes.values()) {
    if (due()) await pause();
    const path = new Set();
    let n = start;
    while (n && !safe.has(n.id)) {
      path.add(n.id);
      if (n.up && path.has(n.up)) n.up = "";
      n = n.up ? nodes.get(n.up) : null;
    }
    path.forEach((id) => safe.add(id));
  }
  const roots = [];
  for (const n of nodes.values()) (n.up ? nodes.get(n.up).children : roots).push(n);

  // Parents before children, then read backwards: no recursion, any depth.
  const order = roots.slice();
  for (let i = 0; i < order.length; i++) for (const c of order[i].children) order.push(c);
  const rank = (n) => (!n.live ? 2 : n.orch || n.below ? 0 : 1);
  const sort = (a, b) => rank(a) - rank(b) || (a.live ? b.started - a.started : b.ended - a.ended) || (a.id < b.id ? -1 : 1);
  for (let i = order.length - 1; i >= 0; i--) {
    const n = order[i];
    if (due()) await pause();
    for (const c of n.children) n.below += c.below + (c.state === "running" ? 1 : 0);
    n.live = n.live || n.below > 0;
    n.children.sort(sort);
    n.above = n.up ? nodes.get(n.up).project : n.project;
  }

  const groups = new Map();
  for (const n of roots) {
    if (n.lead) continue;
    const name = n.project || "Other";
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(n);
  }
  const sorted = Array.from(groups, ([name, list]) => ({
    name: name, nodes: list.sort(sort), live: list.some((n) => n.live), ended: Math.max(...list.map((n) => n.ended)),
  })).sort((a, b) => Number(b.live) - Number(a.live) || b.ended - a.ended || (a.name < b.name ? -1 : 1));
  return {
    lead: live ? nodes.get(live) : null,
    groups: sorted,
    running: order.filter((n) => n.state === "running").length,
    total: input.sessions.length - hidden.size,
    since: input.sessions.reduce((min, s) => Math.min(min, (!hidden.has(s.id) && s.updated) || Infinity), Infinity),
  };
}

// Parents that are named but not in the list, so the view can fetch them.
function missing(input) {
  const shelved = isObj(input.shelved) ? Object.values(input.shelved) : [];
  const have = new Set(input.sessions.concat(shelved).map((s) => s.id));
  const lead = isObj(input.lead) ? input.lead : {};
  const want = new Set();
  for (const s of input.sessions.concat(shelved)) {
    if (s.id === lead.live || (lead.previous || []).includes(s.id)) continue;
    const up = ups(s, input.parents)[0];
    if (up && !have.has(up) && !(lead.previous || []).includes(up)) want.add(up);
  }
  if (lead.live && !have.has(lead.live)) want.add(lead.live);
  return Array.from(want);
}

// Made when a row is drawn, not for all of them.
const titleOf = (n) => (n.lead ? "Lead session" : sayTitle(n.raw.title, n.above === n.project ? n.project : ""));

// How a row that is not running reads.
function endLine(n) {
  if (n.below) return (n.state === "idle" ? "Idle" : ENDED[n.state]) + ", " + n.below + " running below";
  const kids = n.children.length && !n.lead ? " · " + plural(n.children.length, "session below", "sessions below") : "";
  return ENDED[n.state] + kids;
}
const ENDED = { idle: "Idle", finished: "Finished", failed: "Failed", stopped: "Stopped", unknown: "Ended" };
// "3 finished, 1 failed"
function foldWords(list) {
  const n = { failed: 0, stopped: 0, idle: 0 };
  for (const x of list) if (x.state in n) n[x.state] += 1;
  const rest = list.length - n.failed - n.stopped - n.idle;
  return [rest && rest + " finished", n.idle && n.idle + " idle", n.failed && n.failed + " failed", n.stopped && n.stopped + " stopped"].filter(Boolean).join(", ");
}

// ---------------------------------------------------------------- activity
// What a running session is doing, from its newest message: its own sentence
// about this step, else the tool it is using, in plain words.
const SHELL = [
  [/\b(vitest|jest|pytest|playwright|unittest|node --test)\b/, "Running tests"],
  [/\b(tsc|eslint|typecheck|ruff|mypy|lint)\b/, "Checking the code"],
  [/\b(vercel|wrangler|railway)\b/, "Working on a deploy"],
  [/\b(npm|pnpm|yarn|bun)\s+(run\s+)?build\b|\bnext build\b/, "Building"],
  [/\b[a-z0-9_-]*session\s+(send|spawn|wait|tail)\b/, "Talking to another session"],
  [/\bgit (merge|rebase|push|pull|cherry-pick)\b/, "Merging its work"],
  [/\bgit (commit|add)\b/, "Saving its work"],
  [/\b(psql|createdb|pg_dump|sqlite3)\b/, "Working in a database"],
  [/^\s*(sleep|wait)\b/, "Waiting"],
  [/\b(rg|grep|cat|sed -n|ls|head|tail|find|git (diff|log|status|show))\b/, "Looking through files"],
];
const fileOf = (input) => {
  const p = str(input.path || input.filePath || input.file);
  return p.split("/").filter(Boolean).pop() || "";
};
function toolWords(name, input) {
  const tool = str(name).toLowerCase().split(/[._]+/).filter(Boolean).pop() || "";
  const i = isObj(input) ? input : {};
  const file = fileOf(i);
  if (/^(shell|bash)$/.test(tool)) {
    const hit = SHELL.find(([re]) => re.test(str(i.command)));
    return M.plain(i.description) || (hit ? hit[1] : "Running a command");
  }
  if (/^(edit|write|patch)$/.test(tool)) return file ? "Editing " + file : "Editing a file";
  if (tool === "read") return file ? "Reading " + file : "Reading a file";
  if (/^(grep|glob)$/.test(tool)) return "Searching the files";
  if (/fetch|search/.test(tool)) return "Looking something up on the web";
  if (tool === "subagent") return i.description ? "Handing out: " + M.plain(i.description) : "Handing out work";
  if (tool === "question") return "Asking a question";
  if (tool === "skill") return "Reading a skill";
  return "Using a tool";
}
function firstSentence(text) {
  const line = str(text).replace(/```[\s\S]*?(```|$)/g, " ").split("\n").map((l) => l.replace(/^[\s#>*|-]+/, "").trim()).find((l) => /\p{L}{2}/u.test(l)) || "";
  const clean = M.plain(line.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"));
  const end = clean.match(/^.{12,}?[.!?:](?=\s|$)/);
  return (end ? end[0] : clean).replace(/[.:]$/, "").slice(0, 200);
}
function activity(messages) {
  const m = (Array.isArray(messages) ? messages : []).find((x) => isObj(x) && x.type === "assistant");
  const parts = m && Array.isArray(m.content) ? m.content.filter(isObj) : [];
  const said = parts.filter((p) => p.type === "text" && str(p.text).trim()).pop();
  const words = said ? firstSentence(said.text) : "";
  if (words) return words;
  const tool = parts.filter((p) => p.type === "tool").pop();
  if (tool) return toolWords(tool.name, isObj(tool.state) ? tool.state.input : null);
  return parts.length ? "Thinking" : "";
}

module.exports = { merge, settle, build, missing, titleOf, endLine, foldWords, sayTitle, span, activity, plural, modelTag, modelFull };
