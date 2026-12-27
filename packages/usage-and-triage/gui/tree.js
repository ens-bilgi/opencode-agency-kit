// Triage › Running: the tree of all sessions. The lead session first, then who works
// for whom; a tap opens the session. Shapes come from tree-model.js.
//
// Reads (GET only): the newest sessions once, then small pages; which ones are
// running; and the newest message of running rows that are on screen. All of
// it only while this view is open: closed, nothing here runs.
//
// Paint rules (web build 2.6.6): never return null from a render or Memo.

const ui = require("@opencode/ui");
const T = require("./tree-model");
const M = require("./triage-model");

const ALL = 1000; // about a week of sessions
const PAGE = 60;
const SHELF = 100; // newest archived ones per look
const OLD = 3600000; // a kept list older than this is read in full again
const TICK = 5; // seconds between looks while the view is open
const PAGE_EVERY = 6; // ticks
const RETRY = TICK * PAGE_EVERY; // seconds to the next try after an error, as the notice says
const AT_ONCE = 4;
const MAX_PARENTS = 40; // named parents outside the list, fetched one by one
const SHOW = 20; // rows of an opened fold; the next ones replace them
const MOST = 80; // running rows drawn at most
const INDENT = 16;
const MAX_INDENT = 4;
const ROW = 61; // about one row's height, to know which ones are on screen
const SCREEN = 1000;

module.exports = function createTree({ svc, source, refreshSource, changed, keep, board, openSession, onScreen, look }) {
  const { TITLE, META, CARD, heading, notice, quiet, refreshButton, oneLine } = look;
  const Server = svc("Server");
  const kept = keep("tree", null); // outlives a reload of the plugin
  const st = Object.assign({ sessions: [], running: {}, shelved: {}, gone: {}, parents: {}, lead: {}, at: 0 }, kept.Get());
  const view = { lines: {}, open: [], page: 0, rows: [], y: 0, error: false, loading: false, looping: false, peeking: false, made: null, building: false, again: false };

  // The host stops a plugin that runs longer than 250 ms in one go (seen on
  // 2.6.6, a red box instead of the panel). So the tree is made in a task that
  // pauses, never in a draw, and a draw has a fixed most of rows.
  const pause = () => task.wait();
  async function rebuild() {
    view.again = true;
    if (view.building || !st.at) return;
    view.building = true;
    try {
      while (view.again) {
        view.again = false;
        view.made = await T.build(st, board(), pause);
      }
    } finally {
      view.building = false;
    }
    changed.Fire();
  }
  async function save() {
    await pause();
    kept.Set({ sessions: st.sessions, running: st.running, shelved: st.shelved, gone: st.gone, parents: st.parents, lead: st.lead, at: st.at });
    await pause();
  }

  // --------------------------------------------------------------- reading
  async function get(path) {
    const res = await Server.RequestAsync("GET", path);
    if (!res || !res.ok || !M.isObj(res.json)) throw Object.assign(new Error("unreadable"), { status: res && res.status });
    return res.json.data === undefined ? res.json : res.json.data;
  }
  async function each(list, run) {
    const queue = list.slice();
    const work = async () => {
      while (queue.length) await run(queue.shift());
    };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, work));
  }
  async function readRunning() {
    const data = await get("/api/session/active");
    const now = {};
    for (const id of Object.keys(M.isObj(data) ? data : {})) now[id] = true;
    const before = Object.keys(st.running);
    const same = before.length === Object.keys(now).length && before.every((id) => now[id]);
    st.running = now;
    return !same;
  }
  // Archived sessions are left out. The second list says which known ones got
  // archived: archiving puts a session at its top.
  async function readSessions(limit) {
    const page = await get("/api/session?archived=false&order=desc&limit=" + limit);
    const shelf = await get("/api/session?archived=true&order=desc&limit=" + (limit === ALL ? ALL : SHELF));
    if (!Array.isArray(page) || !Array.isArray(shelf)) throw new Error("unreadable");
    await pause();
    if (limit === ALL) Object.assign(st, { sessions: [], shelved: {} });
    Object.assign(st, T.settle(st, shelf.concat(page)));
    st.at = Date.now();
    if (limit === ALL) st.gone = {};
    // Two rounds: a fetched parent can name another one.
    for (let round = 0; round < 2; round++) {
      await pause();
      const have = new Set(st.sessions.map((s) => s.id));
      const want = T.missing(st).concat(Object.keys(st.running).filter((id) => !have.has(id)));
      const ask = want.filter((id, i) => !st.gone[id] && want.indexOf(id) === i).slice(0, MAX_PARENTS);
      if (!ask.length) return;
      const found = [];
      await each(ask, async (id) => {
        try {
          found.push(await get("/api/session/" + encodeURIComponent(id)));
        } catch (e) {
          if (e && e.status === 404) st.gone[id] = true;
        }
      });
      Object.assign(st, T.settle(st, found));
    }
  }
  async function readLines(onlyNew) {
    const ids = view.rows.filter((r) => r.y > view.y - SCREEN / 3 && r.y < view.y + SCREEN && !(onlyNew && view.lines[r.id])).map((r) => r.id);
    let news = false;
    await each(ids, async (id) => {
      try {
        const words = T.activity(await get("/api/session/" + encodeURIComponent(id) + "/message?type=assistant&order=desc&limit=1"));
        if (words && words !== view.lines[id]) {
          view.lines[id] = words;
          news = true;
        }
      } catch (e) {
        // The row keeps its last line; the next look tries again.
      }
    });
    return news;
  }

  async function load(limit) {
    if (!Server || view.loading) return;
    view.loading = true;
    try {
      await readRunning();
      await readSessions(limit);
      view.error = false;
    } catch (e) {
      view.error = true;
    }
    view.loading = false;
    await rebuild();
    if (!view.error) await save();
    changed.Fire();
  }
  // A kept list from before model tags or the archive has no such key at all;
  // one full read fills it in, then never again. An old list may have missed
  // more than the small pages show.
  const needsAll = () => Date.now() - st.at > OLD || st.sessions.some((s) => s.model === undefined || s.archived === undefined);
  // Runs while the view is on screen and ends by itself when it is not.
  async function loop() {
    if (view.looping || !Server) return;
    view.looping = true;
    try {
      for (let tick = 1; await onScreen(); tick++) {
        if (needsAll()) {
          await load(ALL);
          if (!(await onScreen())) return;
          if (view.error) {
            await task.wait(RETRY);
            continue;
          }
        }
        if (await readLines()) changed.Fire();
        await task.wait(TICK);
        if (!(await onScreen())) return;
        const page = tick % PAGE_EVERY === 0;
        if (view.error) {
          if (page) await load(st.sessions.length ? PAGE : ALL);
          continue;
        }
        let moved = false;
        try {
          moved = await readRunning();
        } catch (e) {
          view.error = true;
          changed.Fire();
          continue;
        }
        if (!moved && !page) continue;
        await load(PAGE);
        // A new session without a parent: its spawner may just have been noted.
        if (st.sessions.some((s) => st.running[s.id] && !s.parent && !st.parents[s.id] && s.id !== st.lead.live)) refreshSource();
      }
    } finally {
      view.looping = false;
    }
  }
  // Called at every draw. The short wait lets a panel that is just opening
  // count as open; a loop that ended is started again by the next draw.
  function wake() {
    if (!view.looping) task.delay(0.3, loop);
  }
  function refresh() {
    refreshSource();
    task.spawn(async () => {
      await load(ALL);
      await loop();
    });
  }
  function sourceLoaded() {
    const d = source.data;
    if (!M.isObj(d) || !M.isObj(d.parents)) return;
    const lead = M.isObj(d.lead) ? d.lead : {};
    const next = { parents: d.parents, lead };
    if (JSON.stringify(next) === JSON.stringify({ parents: st.parents, lead: st.lead })) return;
    Object.assign(st, next);
    task.spawn(rebuild);
  }

  const count = () => (view.made ? view.made.running : null);
  if (st.at) task.spawn(rebuild);

  // --------------------------------------------------------------- drawing
  // One fold is open at a time, with the ones it sits in; `path` is that chain.
  const isOpen = (key) => view.open.includes(key);
  const toggle = (path) => () => {
    const key = path[path.length - 1];
    view.open = isOpen(key) ? path.slice(0, -1) : path;
    view.page = 0;
    changed.Fire();
  };
  const turn = (path, page) => () => {
    view.open = path;
    view.page = page;
    changed.Fire();
  };
  // A filled dot runs, a ring does not; failed is the one mark in colour.
  function mark(n) {
    if (n.state === "failed") return ui.icon("circle-x", { key: "l", size: 14, color: "status-danger" });
    const on = n.state === "running";
    return ui.row({ key: "l", w: 14, h: 14, align: "center", justify: "center" }, [
      ui.box({ w: 8, h: 8, radius: 4, fill: on ? "text-strong" : undefined, border: on ? undefined : "icon-weak" }),
    ]);
  }
  const left = (depth) => 14 + INDENT * Math.min(depth, MAX_INDENT);
  function row(n, depth, now, fold) {
    const on = n.state === "running";
    const title = T.titleOf(n);
    const line = on ? view.lines[n.id] || "Working" : T.endLine(n);
    const since = on ? n.started : n.ended;
    const long = T.span(now - since);
    const when = !since ? "" : on || long === "just now" ? long : long + " ago";
    const model = n.raw ? n.raw.model : null;
    const tag = T.modelTag(model);
    const full = T.modelFull(model);
    const main = ui.row(
      {
        key: "main", gap: 10, align: "start", grow: 1, shrink: true, minW: 0, minH: 60, pl: left(depth), pr: fold ? 4 : 14, py: 10,
        hover: "surface-hover", press: "surface-press", role: "button", focusable: true,
        label: title + (full ? ", " + full : "") + ", " + (on ? "running: " : "") + line + (when ? ", " + when : ""), onPress: () => openSession(n.id),
      },
      [
        ui.box({ key: "s", pt: 3 }, [mark(n)]),
        ui.col({ key: "x", gap: 2, grow: 1, shrink: true, minW: 0 }, [
          ui.text(title, TITLE, { key: "t", maxLines: 2, truncate: true, color: on || n.live ? "text-strong" : "text-base", weight: n.lead ? "semibold" : "regular" }),
          ui.row({ key: "m", gap: 10, w: "full", minW: 0, align: "center" }, [
            tag ? ui.row({ key: "g", gap: 5, grow: 1, shrink: true, minW: 0, align: "center" }, [
              ui.text(tag, META, { key: "g", noWrap: true, wrap: false, shrink: false, color: on || n.live ? "text-strong" : "text-base" }),
              ui.text("·", META, { key: "d", noWrap: true, wrap: false, shrink: false }),
              ui.text(line, META, oneLine({ key: "a", grow: 1, shrink: true })),
            ]) : ui.text(line, META, oneLine({ key: "a", grow: 1, shrink: true })),
            ui.text(when, META, { key: "w", noWrap: true, wrap: false, shrink: false, tabular: true }),
          ].filter(Boolean)),
        ]),
      ]
    );
    return ui.row({ key: n.id, w: "full", minW: 0, align: "stretch" }, fold ? [main, fold] : [main]);
  }
  function foldRow(key, words, depth, isOpenNow, onPress, strong) {
    return ui.row(
      { key: key, w: "full", minW: 0, minH: 48, pl: left(depth) + (strong ? 0 : 24), pr: 14, gap: 8, align: "center", role: "button", focusable: true, label: (isOpenNow ? "Hide " : "Show ") + (strong ? strong + ", " : "") + words, hover: "surface-hover", press: "surface-press", onPress: onPress },
      [
        strong ? ui.text(strong, TITLE, oneLine({ key: "t", grow: 1, shrink: true, color: "text-base" })) : false,
        ui.text(words, META, oneLine({ key: "w", grow: strong ? undefined : 1, shrink: !strong })),
        ui.icon(isOpenNow ? "chevron-down" : "chevron-right", { key: "c", size: 16, color: "icon-weak" }),
      ].filter(Boolean)
    );
  }
  // Puts a list of sisters into `out`: live ones open, the rest behind a count.
  function branch(out, list, key, path, depth, now) {
    for (const n of list) {
      if (!n.live) break; // live ones come first
      if (out.length >= MOST) {
        out.cut = (out.cut || 0) + n.below + (n.state === "running" ? 1 : 0);
        continue;
      }
      out.push({ node: n, depth: depth, el: row(n, depth, now) });
      branch(out, n.children, n.id, path.concat(n.id), depth + 1, now);
    }
    const rest = list.filter((n) => !n.live);
    if (!rest.length) return;
    const here = path.concat("fold:" + key);
    out.push({ depth: depth, el: foldRow("fold:" + key, T.foldWords(rest), depth, isOpen("fold:" + key), toggle(here)) });
    if (isOpen("fold:" + key)) ended(out, rest, here, depth, now);
  }
  // A page of an opened fold. Only the innermost open one has its own page;
  // the ones around it show the page that holds the open row.
  function ended(out, list, path, depth, now) {
    const key = path[path.length - 1];
    const inner = view.open[view.open.length - 1] === key;
    const held = inner ? -1 : list.findIndex((x) => isOpen("kids:" + x.id));
    const page = Math.min(inner ? view.page : Math.max(0, Math.floor(held / SHOW)), Math.floor((list.length - 1) / SHOW));
    const from = page * SHOW;
    const step = (name, to, words) => out.push({ depth: depth, el: foldRow(name + key, words, depth, false, turn(path, to)) });
    if (page) step("back:", page - 1, "Newer ones");
    for (const x of list.slice(from, from + SHOW)) {
      const kids = x.children.length;
      const here = path.concat("kids:" + x.id);
      const shown = kids > 0 && isOpen("kids:" + x.id);
      const button = kids
        ? ui.row({ key: "kids", minW: 48, px: 10, align: "center", justify: "center", role: "button", focusable: true, hover: "surface-hover", press: "surface-press", label: (shown ? "Hide " : "Show ") + T.plural(kids, "session", "sessions") + " below " + T.titleOf(x), onPress: toggle(here) }, [
            ui.icon(shown ? "chevron-down" : "chevron-right", { size: 16, color: "icon-base" }),
          ])
        : null;
      out.push({ node: x, depth: depth, el: row(x, depth, now, button) });
      if (shown) ended(out, x.children, here, depth + 1, now);
    }
    const left = list.length - from - SHOW;
    if (left > 0) step("more:", page + 1, "Older ones, " + left + " more");
  }

  function skeleton() {
    const bar = (w, h) => ui.box({ w: w, h: h, radius: 6, fill: "surface-2" });
    const block = (k) => ui.col(CARD, { key: k, pad: 14, gap: 10 }, [bar(220, 14), bar(140, 12)]);
    return [ui.shimmer("Loading sessions…", { key: "s", size: 13, color: "text-weak" }), block("a"), block("b"), block("c")];
  }
  function draw(now) {
    if (!view.made) {
      if (!view.error) return skeleton();
      return [notice("tree-off", "Sessions could not be read", "OpenCode on this machine did not answer. It is tried again every 30 seconds.", refreshButton())];
    }
    const t = view.made;
    const kids = [];
    const rows = [];
    let y = 0;
    const card = (key, title, n, list) => {
      const inner = [];
      if (title) y += 26;
      list.forEach((x, i) => {
        if (i) inner.push(ui.divider({ key: "d" + i, color: "border-weak", ml: left(x.depth), mr: 14 }));
        if (x.node && x.node.state === "running") rows.push({ id: x.node.id, y: y });
        inner.push(x.el);
        y += x.node ? ROW : 49;
      });
      y += 20;
      if (list.cut) inner.push(ui.divider({ key: "dc", color: "border-weak", mx: 14 }), ui.row({ key: "cut", px: 14, py: 14 }, [ui.text(list.cut + " more are running; there is no room to draw them here.", META, {})]));
      const body = ui.col(CARD, { key: "c:" + key }, inner);
      kids.push(title ? ui.col({ key: "g:" + key, gap: 8, w: "full", minW: 0 }, [heading(title, n), body]) : body);
    };

    if (view.error) kids.push(notice("tree-old", "Could not refresh", "Showing the sessions as of " + M.dayTime(st.at, now) + ".", refreshButton()));
    if (!t.total) kids.push(quiet("No sessions yet", "Every OpenCode session on this machine shows up here."));
    if (t.lead) {
      const list = [{ node: t.lead, depth: 0, el: row(t.lead, 0, now) }];
      branch(list, t.lead.children, t.lead.id, [], 1, now);
      card("lead", "", undefined, list);
    }
    for (const g of t.groups.filter((x) => x.live)) {
      const list = [];
      branch(list, g.nodes, "group:" + g.name, [], 0, now);
      card(g.name, g.name, undefined, list);
    }
    const over = t.groups.filter((x) => !x.live);
    if (over.length) {
      const list = [];
      for (const g of over) {
        const path = ["fold:group:" + g.name];
        const on = isOpen(path[0]);
        list.push({ depth: 0, el: foldRow(path[0], T.foldWords(g.nodes), 0, on, toggle(path), g.name) });
        if (on) ended(list, g.nodes, path, 0, now);
      }
      card("over", "Other sessions", undefined, list);
    }
    view.rows = rows;
    const known = source.data ? source.data.known !== false : !source.error;
    const spawnConfigured =
      typeof source.configured === "boolean"
        ? source.configured
        : source.data && typeof source.data.configured === "boolean"
          ? source.data.configured
          : undefined;
    const day = M.dayName(t.since, now).replace(/^(Today|Yesterday)$/, (d) => d.toLowerCase());
    const spawnWords =
      spawnConfigured === false
        ? " The spawn record is not configured, so some sessions are listed by project."
        : known
          ? ""
          : " Who started which one can't be read now, so some are listed by project.";
    const foot = "The newest " + String(t.total).replace(/(\d)(?=\d{3}$)/, "$1,") + " sessions, since " + day + "." + spawnWords;
    kids.push(ui.row({ key: "foot", w: "full", align: "center", justify: "between", gap: 8, pl: 4 }, [
      ui.text(t.total ? foot : "", META, { grow: 1, shrink: true }),
      view.error ? false : refreshButton(),
    ].filter(Boolean)));
    return kids;
  }
  const onScroll = (event) => {
    view.y = (event && event.y) || 0;
    if (view.peeking) return;
    view.peeking = true;
    // Rows that just came in get their line without waiting for the next look.
    task.delay(0.4, async () => {
      view.peeking = false;
      if (await readLines(true)) changed.Fire();
    });
  };

  return { draw, wake, refresh, rebuild, sourceLoaded, count, onScroll };
};
