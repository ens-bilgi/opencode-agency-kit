// Triage panel: Needs you, Running, Coming, Projects. Draws what
// triage-model.js shapes from board.json; Running is the tree of all sessions
// (tree.js). It never sends anything: an "Answer" opens the session and puts a
// reference in its empty composer.
//
// Paint rules (web build 2.6.6): never return null from a render or Memo.

const ui = require("@opencode/ui");
const M = require("./triage-model");
const createTree = require("./tree");

const VIEWS = [
  { id: "needs", label: "Needs you" },
  { id: "running", label: "Running" },
  { id: "coming", label: "Coming" },
  { id: "projects", label: "Projects" },
];
const PANEL = "needs"; // kept from the first version so saved tabs survive
const REFRESH_AFTER = 60 * 1000;
const LATER_OPEN = 3; // a longer Later list starts folded
const INTENT_LIFE = 6 * 1000; // then give up, so a deleted session cannot keep pulling

const TITLE = Object.freeze({ size: 15, lineHeight: 20, color: "text-strong", wrap: true, minW: 0 });
// text-weak falls under 4.5:1 on a card, so quiet text is smaller, not fainter.
const META = Object.freeze({ size: 13, lineHeight: 18, color: "text-base", wrap: true, minW: 0 });
const BODY = Object.freeze({ size: 14, lineHeight: 21, color: "text-base", wrap: true, minW: 0, selectable: true });
const HEAD = Object.freeze({ size: 13, lineHeight: 18, weight: "semibold", color: "text-strong" });
const COUNT = Object.freeze({ size: 13, lineHeight: 18, color: "text-base", tabular: true });
const CARD = Object.freeze({ w: "full", minW: 0, radius: 12, fill: "surface-1", clip: 12 });

module.exports = function createTriage({ ctx, source, treeSource, changed, refresh, refreshTree }) {
  const svc = (name) => {
    try {
      return ctx.GetService(name);
    } catch (e) {
      return null;
    }
  };
  const Layout = svc("Layout");
  const Tabs = svc("Tabs");
  const System = svc("System");
  const Commands = svc("Commands");
  const Composer = svc("Composer");
  const App = svc("App");
  const Toast = svc("Toast");

  const st = { view: "needs", open: "", unfolded: {}, checkedAt: 0, following: false };
  // In memory only, but outliving a reload of the plugin.
  const Store = svc("Store");
  const keep = (name, initial) => {
    if (Store && Store.Memory) return Store.Memory("triage." + name, initial);
    let value = initial;
    return { Get: () => value, Set: (v) => (value = v) };
  };
  const kept = { intent: keep("intent", null), view: keep("view", "needs"), board: keep("board", null) };
  st.view = kept.view.Get() || "needs";
  if (!source.data && kept.board.Get()) Object.assign(source, kept.board.Get());
  // No board file configured: the panel opens on Running, not Needs you.
  // `configured` arrives with the triage payload from the server (and is
  // kept in the saved board snapshot), so it may only be known once the
  // first fetch lands; settleView applies it then, unless the owner has
  // already tapped a tab in this copy of the plugin.
  let viewPicked = false;
  if (source.configured === false) st.view = "running";
  const configuredFlag = () => {
    if (typeof source.configured === "boolean") return source.configured;
    const d = M.isObj(source.data) ? source.data : null;
    return d && typeof d.configured === "boolean" ? d.configured : undefined;
  };
  function settleView() {
    if (viewPicked) return;
    if (configuredFlag() === false && st.view === "needs") st.view = "running";
  }
  const data = () => (M.isObj(source.data) && M.isObj(source.data.needs) ? source.data : null);
  const count = () => (data() ? M.needsCount(data(), Date.now()) : null);
  const failedCount = () => (data() ? M.coming(data(), Date.now()).failed.length : 0);

  // ------------------------------------------------------------- navigation
  const routed = () => {
    try {
      return (App && App.Route().sessionId) || "";
    } catch (e) {
      return "";
    }
  };
  // Going to a session is a saved intent, not a running task: the host loads
  // the plugin again whenever the route moves to another folder, which ends
  // every task half way. The new copy picks the intent up from here.
  //   {id, text, panel, bounce, at}
  function go(intent) {
    if (!intent.id || !Tabs) return;
    // A phone keeps Triage in front when the session is already the open one,
    // and the host has no call to switch back (probed on 2.6.6: ClosePanel,
    // HidePanel, TogglePanel, Tabs.Open). Leaving the route for a moment does it.
    const bounce = !intent.panel && !!Layout && Layout.Narrow() && routed() === intent.id;
    kept.intent.Set(Object.assign({ text: "", panel: false }, intent, { bounce: bounce, at: Date.now() }));
    if (bounce && Commands) Commands.Run("automations.open");
    task.spawn(follow);
  }
  async function follow() {
    if (st.following) return;
    st.following = true;
    try {
      let held = 0;
      for (let i = 0; ; i++) {
        const goal = kept.intent.Get();
        if (!goal) return;
        if (Date.now() - goal.at > INTENT_LIFE) return kept.intent.Set(null);
        const there = routed() === goal.id;
        if (goal.bounce) {
          if (!there) kept.intent.Set(Object.assign({}, goal, { bounce: false }));
          else await task.wait(0.05);
          continue;
        }
        held = there ? held + 1 : 0;
        if (!there && i % 5 === 0) Tabs.Open({ sessionId: goal.id });
        // Held for a moment: the route has settled and a stored draft is in.
        if (held > 4 && (!goal.text || (Composer && Composer.Active()))) {
          kept.intent.Set(null);
          if (goal.panel && Layout) Layout.OpenPanel(PANEL, { sessionId: goal.id });
          if (goal.text) prefill(goal.text);
          return;
        }
        await task.wait(0.1);
      }
    } finally {
      st.following = false;
    }
  }
  // Puts a reference in the composer. Never sends, and never touches words
  // that are already there.
  function prefill(text) {
    const now = Composer.Text();
    if (now.trim() && !M.isPrefill(now)) {
      if (Toast) Toast.Info("Your draft is still in the composer", "Reference not added: " + text.trim());
      return;
    }
    Composer.SetText(text);
    Composer.Focus();
  }
  const openSession = (id) => go({ id: id });
  function askLead(text) {
    const id = data() ? M.leadSession(data()) : "";
    if (id) go({ id: id, text: text });
    else if (Toast) Toast.Error("The board has no link to the lead session");
  }
  function openLink(url) {
    if (url && System) System.OpenExternal(url);
  }
  function openAutomations() {
    if (!Commands || !Commands.Run("automations.open")) {
      if (Toast) Toast.Error("OpenCode's Automations page did not open");
    }
  }
  function openPanel() {
    onFocus();
    if (!Layout) return;
    if (routed()) {
      Layout.OpenPanel(PANEL);
      return;
    }
    // Panels live in a session; from the new-session screen use the lead session's.
    const id = data() ? M.leadSession(data()) : "";
    if (!id) {
      if (Toast) Toast.Error("Triage could not open here", "Panels live in a session, and there is no lead session to open it from. Open a session first.");
      return;
    }
    go({ id: id, panel: true });
  }

  // ------------------------------------------------------------- refreshing
  function onFocus() {
    settleView();
    st.checkedAt = Date.now();
    refresh();
    if (st.view === "running") tree.refresh();
  }
  // A phone tab gets no onFocus from the host, so drawing the panel after a
  // pause counts as opening it.
  function onDraw() {
    void pulse.Version();
    drawnAt = Date.now();
    if (st.view === "running") tree.wake();
    if (Date.now() - st.checkedAt > REFRESH_AFTER) {
      st.checkedAt = Date.now();
      task.defer(onFocus);
    }
  }

  // -------------------------------------------------------------- pieces
  const show = (view) => () => {
    viewPicked = true;
    st.view = view;
    kept.view.Set(view);
    st.open = "";
    if (view === "running") tree.refresh();
    changed.Fire();
  };
  const toggle = (key) => () => {
    st.open = st.open === key ? "" : key;
    changed.Fire();
  };
  const unfold = (key) => () => {
    st.unfolded[key] = !st.unfolded[key];
    changed.Fire();
  };
  const oneLine = (props) => Object.assign({ noWrap: true, truncate: true, wrap: false }, props);

  // Status is an icon in colour beside plain words: amber or red words are
  // too faint on the light theme.
  function flag(key, tone, text) {
    return ui.row({ key: key, gap: 6, align: "start", w: "full", minW: 0 }, [
      ui.box({ pt: 2 }, [ui.icon("warning", { size: 14, color: tone })]),
      ui.text(text, META, { color: "text-strong", grow: 1, shrink: true }),
    ]);
  }
  function heading(text, n) {
    const kids = [ui.text(text, HEAD, {})];
    if (n !== undefined) kids.push(ui.text(String(n), COUNT, {}));
    return ui.row({ key: "h:" + text, gap: 6, align: "center", px: 4, role: "heading" }, kids);
  }
  function group(title, n, children) {
    const inner = [];
    children.forEach((c, i) => {
      if (i) inner.push(ui.divider({ key: "d" + i, color: "border-weak", mx: 14 }));
      inner.push(c);
    });
    return ui.col({ key: "g:" + title, gap: 8, w: "full", minW: 0 }, [heading(title, n), ui.col(CARD, {}, inner)]);
  }
  function bigButton(text, icon, onPress, quiet) {
    return ui.row(
      {
        key: "do:" + text, h: 44, w: "full", radius: 10, gap: 8, align: "center", justify: "center",
        fill: quiet ? "surface-3" : "surface-inverse", role: "button", label: text, focusable: true, onPress: onPress,
      },
      [
        ui.icon(icon, { size: 16, color: quiet ? "icon-strong" : "bg-base" }),
        ui.text(text, { size: 15, weight: "medium", noWrap: true, color: quiet ? "text-strong" : "bg-base" }),
      ]
    );
  }
  // The one item shape. Tap the words: it opens in place. Tap the pill: it acts.
  //   {key, title, meta, metaTone, muted, lead, trail, act: {text, run}, press, body: [nodes]}
  function item(o) {
    const isOpen = st.open === o.key;
    const press = o.press || toggle(o.key);
    const texts = [
      ui.text(o.title, TITLE, Object.assign({ key: "t" }, isOpen ? { selectable: true } : { maxLines: o.lines || 2, truncate: true }, o.muted ? { color: "text-base" } : {})),
    ];
    if (o.meta) texts.push(ui.text(o.meta, META, oneLine(o.metaTone ? { key: "m", color: o.metaTone } : { key: "m" })));
    const head = [];
    if (o.lead) head.push(o.lead);
    head.push(ui.col({ key: "x", gap: 2, grow: 1, minW: 0, shrink: true }, texts));
    if (o.trail) head.push(o.trail);
    if (!o.act || isOpen) head.push(ui.icon(o.press ? "chevron-right" : isOpen ? "chevron-down" : "chevron-right", { key: "c", size: 16, color: "icon-weak" }));
    const main = ui.row(
      {
        key: "main", gap: 12, align: isOpen ? "start" : "center", grow: 1, shrink: true, minW: 0, minH: 56, pl: 14,
        pr: o.act && !isOpen ? 4 : 14, py: 10, hover: "surface-hover", press: "surface-press", role: "button",
        focusable: true, label: o.title, onPress: press,
      },
      head
    );
    if (!isOpen) {
      const line = [main];
      if (o.act) {
        line.push(
          ui.row(
            { key: "act", minW: 44, px: 10, align: "center", justify: "center", role: "button", focusable: true, label: o.act.text + ": " + o.title, onPress: o.act.run },
            [ui.row({ h: 32, px: 12, radius: 16, fill: "surface-3", align: "center" }, [ui.text(o.act.text, { size: 13, weight: "medium", color: "text-strong", noWrap: true })])]
          )
        );
      }
      return ui.row({ key: o.key, w: "full", minW: 0, align: "stretch" }, line);
    }
    return ui.col({ key: o.key, w: "full", minW: 0 }, [
      ui.row({ key: "r", w: "full", minW: 0 }, [main]),
      ui.col({ key: "body", gap: 12, px: 14, pb: 14, pt: 6, w: "full", minW: 0 }, (o.body || []).filter(Boolean)),
    ]);
  }
  function fact(name, value) {
    if (!value) return false;
    return ui.col({ key: "f:" + name, gap: 1, w: "full", minW: 0 }, [ui.text(name, META, {}), ui.text(value, BODY, {})]);
  }
  function folded(key, title, n, build) {
    const isOpen = !!st.unfolded[key];
    const row = ui.row(
      { key: "fold:" + key, w: "full", minH: 48, px: 14, gap: 8, align: "center", role: "button", focusable: true, label: title, hover: "surface-hover", press: "surface-press", onPress: unfold(key) },
      [
        ui.text(title, TITLE, { grow: 1, color: "text-base" }),
        ui.text(String(n), COUNT, {}),
        ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 16, color: "icon-weak" }),
      ]
    );
    const kids = [row];
    if (isOpen) {
      build().forEach((c, i) => kids.push(ui.divider({ key: "fd" + i, color: "border-weak", mx: 14 }), c));
    }
    return ui.col(CARD, { key: "folded:" + key }, kids);
  }
  // The first five, and one row that shows the rest.
  function showFirst(key, all, row) {
    const open = !!st.unfolded[key];
    const out = (open ? all : all.slice(0, 5)).map(row);
    const label = open ? "Show fewer" : "Show all " + all.length;
    if (all.length > 5) {
      out.push(ui.row({ key: "more", w: "full", minH: 48, px: 14, align: "center", role: "button", focusable: true, label: label, hover: "surface-hover", press: "surface-press", onPress: unfold(key) }, [
        ui.text(label, TITLE, { size: 14, weight: "medium" }),
      ]));
    }
    return out;
  }
  function quiet(title, text) {
    return ui.col({ key: "quiet:" + title, gap: 4, w: "full", px: 14, py: 20, align: "center" }, [
      ui.text(title, TITLE, { textAlign: "center" }),
      ui.text(text, META, { textAlign: "center" }),
    ]);
  }
  function notice(key, title, text, action) {
    const kids = [
      ui.icon("warning", { size: 16, color: "status-warning" }),
      ui.col({ gap: 2, grow: 1, minW: 0, shrink: true }, [ui.text(title, TITLE, { size: 14 }), ui.text(text, META, {})]),
    ];
    if (action) kids.push(action);
    return ui.row({ key: key, gap: 10, align: "center", w: "full", minW: 0, radius: 12, fill: "status-warning-bg", pl: 14, pr: action ? 4 : 14, py: 8, role: "status" }, kids);
  }
  function refreshButton() {
    return ui.row(
      { key: "refresh", h: 44, minW: 44, px: 10, gap: 6, radius: 10, align: "center", justify: "center", role: "button", focusable: true, label: "Refresh", disabled: source.loading, hover: "surface-hover", press: "surface-press", onPress: onFocus },
      [ui.text(source.loading ? "Refreshing…" : "Refresh", { size: 13, weight: "medium", color: "text-strong", noWrap: true })]
    );
  }

  // --------------------------------------------------------------- views
  function failedJobs(jobs) {
    return group("Failed", jobs.length, jobs.map((j) => item({
      key: "bad:" + j.name,
      lead: ui.icon("circle-x", { key: "l", size: 18, color: "status-danger" }),
      title: j.title,
      meta: ["Machine job", j.last].filter(Boolean).join(" · "),
      metaTone: "text-strong",
      body: [
        fact("Job", j.name),
        fact("Schedule", j.schedule),
        j.log ? ui.text(j.log.slice(-800), BODY, { key: "log", mono: true, size: 12, lineHeight: 17 }) : false,
        bigButton("Open in the lead session", "speech-bubble", () => askLead(M.prefillFor("failed machine job", j.name))),
      ],
    })));
  }

  // One question, in either group; answering is the same in both.
  function askRow(a, now, waits) {
    const go = () => askLead(M.prefillFor(a.ref, a.title));
    const key = "ask:" + a.index + ":" + (a.ref || a.title.slice(0, 24));
    const isOpen = st.open === key;
    const asked = a.at === null ? "" : M.dayName(a.at, now);
    const until = !waits ? "" : a.later.at !== null ? "from " + M.startOf(a.later.at, now) : a.later.words;
    return item({
      key: key,
      title: a.title,
      meta: [a.topic, waits && !isOpen ? until : asked, isOpen ? a.ref : ""].filter(Boolean).join(" · "),
      act: { text: "Answer", run: go },
      body: [
        isOpen && until ? fact("Later", until) : false,
        a.later.badMark ? flag("mark", "status-warning", "Its “later” mark can't be read: " + a.later.badMark) : false,
        bigButton("Answer in the lead session", "speech-bubble", go),
      ],
    });
  }

  // Opens and closes a long Later list; closed, it says when the next one is due.
  function laterFold(all, now) {
    const isOpen = !!st.unfolded.later;
    const label = isOpen ? "Hide" : "Show all " + all.length;
    const next = all[0].later.at;
    return ui.row(
      { key: "fold", w: "full", minH: 48, px: 14, gap: 8, align: "center", role: "button", focusable: true, label: label + " for later", hover: "surface-hover", press: "surface-press", onPress: unfold("later") },
      [
        ui.text(label, TITLE, { key: "t", size: 14, weight: "medium", grow: 1 }),
        isOpen || next === null ? false : ui.text("Next: " + M.startOf(next, now), META, { key: "n", noWrap: true, wrap: false }),
        ui.icon(isOpen ? "chevron-down" : "chevron-right", { key: "c", size: 16, color: "icon-weak" }),
      ].filter(Boolean)
    );
  }

  function needsView(d, now) {
    const n = M.needs(d, now);
    const failed = M.coming(d, now).failed;
    const kids = [];
    if (failed.length) kids.push(failedJobs(failed));
    const nothingNow = !n.asks.length && !n.drafts.length && !n.mac.length && !failed.length;
    if (nothingNow) kids.push(quiet(n.later.length ? "Nothing needs you now" : "Nothing needs you", "Questions, drafts to send and jobs for this machine show up here."));
    if (n.asks.length) kids.push(group("Answer now", n.asks.length, n.asks.map((a) => askRow(a, now, false))));
    if (n.later.length) {
      const long = n.later.length > LATER_OPEN;
      const rows = long && !st.unfolded.later ? [] : n.later.map((a) => askRow(a, now, true));
      kids.push(group("Later", n.later.length, long ? [laterFold(n.later, now)].concat(rows) : rows));
    }
    if (n.drafts.length) {
      kids.push(group("Drafts to send", n.drafts.length, n.drafts.map((m, i) => {
        const when = m.sendAt !== null ? "Sends " + M.dayTime(m.sendAt, now) : m.edited !== null ? "Edited " + M.dayTime(m.edited, now) : "";
        return item({
          key: "draft:" + i + ":" + m.title.slice(0, 24),
          title: m.title,
          meta: m.to ? "To " + m.to : when,
          act: m.link ? { text: "Open", run: () => openLink(m.link) } : undefined,
          body: [fact("To", m.allTo), fact("When", when), m.link ? bigButton("Open in mail", "square-arrow-top-right", () => openLink(m.link)) : fact("Mail", "This draft has no link; find it in Drafts.")],
        });
      })));
    }
    if (n.draftsError) kids.push(notice("drafts-error", "Mail drafts could not be read", n.draftsError));
    if (n.mac.length) {
      kids.push(group("At this machine", n.mac.length, n.mac.map((m, i) => item({
        key: "mac:" + i,
        title: m.title,
        body: [
          m.text !== m.title ? ui.text(m.text, BODY, { key: "full" }) : false,
          bigButton("Open in the lead session", "speech-bubble", () => askLead(M.prefillFor("at this machine:", m.title))),
        ],
      }))));
    }
    return kids;
  }

  // Is the Running view on screen? Only then does the tree read on its own.
  // For a phone tab the host always answers "closed" (probed on 2.6.6), so
  // there the screen is asked: a signal only this panel's render listens to.
  const pulse = ctx.CreateSignal();
  let awake = true;
  let drawnAt = 0;
  async function onScreen() {
    if (!awake || st.view !== "running" || !Layout) return false;
    if (!Layout.Narrow()) return Layout.PanelState(PANEL) === "visible";
    const asked = Date.now();
    pulse.Fire();
    await task.wait(0.5);
    return awake && st.view === "running" && drawnAt >= asked;
  }
  // Everything the tree draws with comes from here, so it looks like the rest.
  const tree = createTree({
    svc, source: treeSource, refreshSource: refreshTree, changed, keep, board: () => data() || {}, openSession,
    onScreen,
    look: { TITLE, META, CARD, heading, notice, quiet, refreshButton: () => refreshButton(), oneLine },
  });

  // What an agenda item opens: the place it runs or lands.
  function agendaDoor(i) {
    if (i.native) return bigButton("Open Automations", "clock", openAutomations, true);
    if (i.session) return bigButton("Open session", "speech-bubble", () => openSession(i.session), true);
    if (i.link) return bigButton("Open in mail", "square-arrow-top-right", () => openLink(i.link), true);
    if (i.lead || i.mine) return bigButton("Open in the lead session", "speech-bubble", () => askLead(M.prefillFor("reminder", i.title)), true);
    return false;
  }
  function mineRow(i, k, now) {
    return item({ key: "mine:" + k, title: i.title, meta: M.dayTime(i.at, now) + " · " + i.where, body: [fact("Goes to", i.goes), agendaDoor(i)] });
  }
  function backgroundRow(i, key, now) {
    const isOpen = st.open === key;
    const today = M.dayName(i.at, now) === "Today";
    const row = ui.row(
      { key: "r", w: "full", minW: 0, minH: 48, px: 14, py: 8, gap: 12, align: isOpen ? "start" : "center", role: "button", focusable: true, label: i.title, hover: "surface-hover", press: "surface-press", onPress: toggle(key) },
      [
        today ? ui.text(M.clock(i.at), { key: "at", size: 14, lineHeight: 20, w: 42, tabular: true, noWrap: true }) : false,
        ui.col({ key: "x", grow: 1, shrink: true, minW: 0, gap: 2 }, [
          ui.text(i.title, TITLE, Object.assign({ key: "t", color: "text-base" }, isOpen ? { selectable: true } : oneLine({}))),
          today ? false : ui.text(M.dayTime(i.at, now), META, { key: "d" }),
        ].filter(Boolean)),
        ui.text(i.where, META, { key: "w", noWrap: true, wrap: false }),
      ].filter(Boolean)
    );
    if (!isOpen) return ui.col({ key: key, w: "full", minW: 0 }, [row]);
    const body = [i.goes ? ui.text(i.goes, META, { key: "goes" }) : false, i.last ? ui.text("Last run: " + i.last, META, { key: "last" }) : false, agendaDoor(i)];
    return ui.col({ key: key, w: "full", minW: 0 }, [row, ui.col({ key: "body", gap: 10, pl: today ? 68 : 14, pr: 14, pb: 14, w: "full", minW: 0 }, body.filter(Boolean))]);
  }
  function jobRow(j) {
    return item({
      key: "job:" + j.name,
      title: j.title,
      lines: 1,
      muted: j.status === "ok",
      meta: [j.schedule, j.last].filter(Boolean).join(" · "),
      metaTone: j.status === "ok" ? undefined : "text-strong",
      lead: j.status === "ok" ? undefined : ui.icon("warning", { key: "l", size: 18, color: "status-warning" }),
      body: [fact("Job", j.name), fact("What it does", j.about), fact("Schedule", j.schedule), fact("Last run", j.last), j.log ? ui.text(j.log.slice(-800), BODY, { key: "log", mono: true, size: 12, lineHeight: 17 }) : false],
    });
  }
  function comingView(d, now) {
    const c = M.coming(d, now);
    const kids = [];
    if (c.failed.length) kids.push(failedJobs(c.failed));
    if (c.unusual.length) kids.push(group("Needs a check", c.unusual.length, c.unusual.map(jobRow)));
    if (c.mine.length) kids.push(group("For you", c.mine.length, showFirst("mine", c.mine, (i, k) => mineRow(i, k, now))));
    else kids.push(quiet("Nothing coming for you", "Your reminders and mail set to send later show up here."));
    const list = (name, all) => () => all.map((i, k) => backgroundRow(i, name + k, now));
    if (c.today.length) kids.push(folded("today", "Background, today", c.today.length, list("today:", c.today)));
    if (c.next.length) kids.push(folded("next", "Background, later", c.next.length, list("next:", c.next)));
    if (c.constant.length) kids.push(folded("constant", "Always on", c.constant.length, () => c.constant.map(jobRow)));
    kids.push(ui.col(CARD, { key: "native" }, [
      ui.row({ key: "r", w: "full", minH: 48, px: 14, gap: 8, align: "center", role: "link", focusable: true, label: "OpenCode Automations", hover: "surface-hover", press: "surface-press", onPress: openAutomations }, [
        ui.text("OpenCode Automations", TITLE, { grow: 1 }),
        ui.icon("arrow-right", { size: 16, color: "icon-base" }),
      ]),
    ]));
    return kids;
  }

  function phaseRow(f, i) {
    const complete = f.total > 0 && f.done >= f.total;
    const texts = [ui.text(f.title, BODY, { key: "t", color: complete ? "text-base" : "text-strong", weight: f.current ? "semibold" : "regular" })];
    f.waits.forEach((w, k) => texts.push(flag("w" + k, "status-warning", "Waiting on " + w)));
    return ui.row({ key: "p" + i, w: "full", minW: 0, gap: 10, align: "start" }, [
      ui.text(String(f.n === null ? i + 1 : f.n), BODY, { key: "n", w: 18, tabular: true, color: "text-base", selectable: false }),
      ui.col({ key: "x", grow: 1, shrink: true, minW: 0, gap: 1 }, texts),
      ui.text(complete ? "Done" : f.done + " of " + f.total, BODY, { key: "c", tabular: true, noWrap: true, wrap: false, color: "text-base", selectable: false }),
    ]);
  }
  function projectSubline(p) {
    const parts = [];
    if (p.checked) {
      let text = "Checked " + p.checked;
      if (p.workSince) text += ", work went on since";
      else if (p.old) text += " · may be out of date";
      parts.push(text);
    } else {
      parts.push(p.old ? "Not checked yet · may be out of date" : "Not checked yet");
    }
    if (p.working > 0) parts.push(p.working + " working now");
    return parts.join(" · ");
  }
  function projectCard(p) {
    const key = "proj:" + p.slug;
    const isOpen = st.open === key;
    const head = [
      ui.row({ key: "a", w: "full", gap: 8, align: "center" }, [
        ui.text(p.name, TITLE, oneLine({ grow: 1, shrink: true, size: 16, weight: "semibold" })),
        ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 16, color: "icon-weak" }),
      ]),
    ];
    if (p.now) {
      head.push(ui.text(p.now, BODY, Object.assign({ key: "now" }, isOpen ? { selectable: true } : { maxLines: 2, truncate: true })));
    }
    if (p.next) {
      head.push(ui.text("Next: " + p.next, BODY, Object.assign({ key: "nx" }, isOpen ? { selectable: true } : { maxLines: 2, truncate: true })));
    }
    if (p.waiting) head.push(ui.text("Waiting for " + p.waiting, META, { key: "w" }));
    head.push(ui.text(projectSubline(p), META, { key: "s" }));
    if (p.asks > 0) {
      head.push(flag("q", "status-warning", p.asks + (p.asks === 1 ? " question for you" : " questions for you")));
    }
    const kids = [ui.col({ key: "head", gap: 8, w: "full", minW: 0, pad: 14, role: "button", focusable: true, label: p.name, hover: "surface-hover", press: "surface-press", onPress: toggle(key) }, head)];
    if (isOpen) {
      const body = [];
      if (p.plan) {
        body.push(ui.row({ key: "pt", w: "full", minW: 0, gap: 8, align: "center" }, [
          ui.text(p.pct + "%", BODY, { key: "pct", tabular: true, noWrap: true, color: "text-strong", weight: "semibold" }),
          ui.text([p.headline, p.counts].filter(Boolean).join(" · "), META, { key: "hd", grow: 1, shrink: true }),
        ]));
        if (p.pct !== null) body.push(ui.progressBar({ key: "bar", value: p.pct, max: 100, tone: "accent", height: 6, w: "full", label: p.name + " " + p.pct + "%" }));
        if (p.phases.length) body.push(ui.col({ key: "ph", gap: 10, w: "full", minW: 0 }, p.phases.map(phaseRow)));
        if (p.goal) body.push(fact("Goal", p.goal));
        if (p.target) body.push(fact("Releases", p.target));
      }
      if (p.session) body.push(bigButton("Open project session", "speech-bubble", () => openSession(p.session)));
      else if (p.repo) body.push(bigButton("Start a session in this project", "plus", () => Layout && Layout.NewDraft(p.repo)));
      if (body.length) kids.push(ui.col({ key: "body", gap: 14, px: 14, pb: 14, w: "full", minW: 0 }, body));
    }
    return ui.col(CARD, { key: key }, kids);
  }
  function projectsView(d, now) {
    const pv = M.projects(d, now);
    const kids = [];
    if (!pv.all.length) kids.push(quiet("No projects", "Projects come from the board file."));
    for (const g of pv.groups) {
      if (g.key === "paused") kids.push(folded("paused", g.title, g.rows.length, () => g.rows.map(projectCard)));
      else kids.push(group(g.title, g.rows.length, g.rows.map(projectCard)));
    }
    const log = M.done(d, now);
    if (log.length) {
      const rows = showFirst("done", log, (e, i) => item({ key: "done:" + i, title: e.text, meta: [e.project, e.day].filter(Boolean).join(" · "), muted: true, body: [] }));
      kids.push(group("Done this week", log.length, rows));
    }
    return kids;
  }

  // --------------------------------------------------------------- panel
  function nav(d, now) {
    // No board (none configured, or unreadable): the other tabs count 0
    // and the Running tree still works on its own.
    const counts = {
      needs: d ? M.needsCount(d, now) : 0,
      running: tree.count() === null ? (d ? M.sessions(d).filter((s) => s.working).length : 0) : tree.count(),
      coming: d ? M.coming(d, now).mine.length : 0,
      projects: d ? M.projects(d, now).active : 0,
    };
    const said = { needs: "", running: " working", coming: " for you", projects: " active" };
    return ui.row({ key: "nav", w: "full", minW: 0, gap: 4, px: 12, pt: 10, pb: 6 }, VIEWS.map((v) => {
      const on = st.view === v.id;
      return ui.col(
        {
          key: v.id, w: 0, grow: 1, minW: 0, h: 56, gap: 1, radius: 12, align: "center", justify: "center", role: "tab", focusable: true,
          fill: on ? "surface-3" : undefined, selected: on, hover: on ? undefined : "surface-hover", press: "surface-press",
          label: v.label + ", " + counts[v.id] + said[v.id], onPress: show(v.id),
        },
        [
          ui.text(String(counts[v.id]), { size: 18, lineHeight: 22, weight: "semibold", tabular: true, noWrap: true, color: on ? "text-strong" : "text-base" }),
          ui.text(v.label, { size: 12, lineHeight: 16, noWrap: true, color: on ? "text-strong" : "text-base" }),
        ]
      );
    }));
  }
  // The skeleton is the framed list's content, so the tab bar above it
  // is drawn even while the board is still loading.
  function skeleton() {
    const bar = (w, h) => ui.box({ w: w, h: h, radius: 6, fill: "surface-2" });
    const block = (k) => ui.col(CARD, { key: k, pad: 14, gap: 10 }, [bar(220, 14), bar(140, 12)]);
    return [ui.shimmer("Loading Triage…", { key: "loading", size: 13, color: "text-weak" }), block("a"), block("b"), block("c")];
  }
  function build() {
    settleView();
    const d = data();
    const now = Date.now();
    // The tree reads the server itself: it works with no board at all,
    // and the board's age says nothing about it.
    if (st.view === "running") return frame(d, now, tree.draw(now));
    // The tab bar is always drawn, even with no board to show yet:
    // the skeleton and the notice sit under it, framed like any view.
    if (!d) {
      if (source.loading || !source.error) return frame(d, now, skeleton());
      return frame(d, now, [
        notice(
          "no-data",
          "Triage could not load",
          configuredFlag() === false
            ? "No board file is configured. The Running view works without a board."
            : "The board file could not be read. The Running view works without a board.",
          refreshButton()
        ),
      ]);
    }
    const kids = [];
    const old = M.staleSince(d, now);
    const updated = M.time(d.updated);
    if (old !== null) kids.push(notice("stale", "This is an old copy", "Last built " + M.dayTime(old, now) + ".", refreshButton()));
    else if (source.stale || source.error) kids.push(notice("offline", "Could not refresh", "Showing the copy from " + M.dayTime(updated === null ? source.fetchedAt : updated, now) + ".", refreshButton()));
    const errs = M.isObj(d.errors) ? Object.keys(d.errors).filter((k) => d.errors[k]) : [];
    if (errs.length) kids.push(notice("sources", "Some sources could not be read", errs.map((k) => k.replace(/_/g, " ") + ": " + M.plain(d.errors[k])).join("\n")));
    const view = { needs: needsView, coming: comingView, projects: projectsView }[st.view];
    kids.push(...view(d, now));
    if (old === null && !source.stale && !source.error) {
      kids.push(ui.row({ key: "foot", w: "full", align: "center", justify: "between", pl: 4 }, [
        ui.text(updated === null ? "" : "Updated " + M.dayTime(updated, now), META, {}),
        refreshButton(),
      ]));
    }
    return frame(d, now, kids);
  }
  function frame(d, now, kids) {
    const scroll = { key: "scroll:" + st.view, w: "full", grow: 1, minH: 0, minW: 0, scrollY: true };
    if (st.view === "running") scroll.onScroll = tree.onScroll;
    return ui.col({ key: "usage-and-triage.triage", w: "full", h: "full", minW: 0, fill: "bg-base" }, [
      nav(d, now),
      ui.col(scroll, [ui.col({ key: "list", w: "full", minW: 0, gap: 20, px: 12, pt: 10, pb: 24 }, kids)]),
    ]);
  }
  function render(view) {
    onDraw();
    const key = [changed.Version(), view.dark ? 1 : 0, Math.floor(Date.now() / 60000)].join(":");
    return view.Memo("triage-panel", key, build);
  }

  // One row under the new-session composer on a phone: what waits, one tap away.
  function entry(view) {
    const narrow = !!(Layout && Layout.Narrow());
    const n = count();
    const bad = failedCount();
    if (!narrow || n === null) return ui.row({ h: 0 }, []);
    return view.Memo("triage-entry", [n, bad, view.dark ? 1 : 0].join(":"), () =>
      ui.row(
        { key: "usage-and-triage.entry", w: "full", minH: 48, mt: 12, px: 14, gap: 10, radius: 12, fill: "surface-1", align: "center", role: "button", focusable: true, label: "Open Triage", hover: "surface-hover", press: "surface-press", onPress: openPanel },
        [
          ui.text(n === 0 ? "Nothing needs you" : n + (n === 1 ? " thing needs you" : " things need you"), TITLE, { grow: 1, shrink: true }),
          bad ? ui.row({ gap: 6, align: "center" }, [ui.icon("circle-x", { size: 14, color: "status-danger" }), ui.text(bad + " failed", META, { color: "text-strong", noWrap: true, wrap: false })]) : ui.text("Triage", META, { noWrap: true, wrap: false }),
          ui.icon("chevron-right", { size: 16, color: "icon-weak" }),
        ]
      )
    );
  }

  // Coming back to the app after a while: fetch again, so the first look is current.
  const back = (active) => {
    if (active && !source.loading && Date.now() - st.checkedAt > REFRESH_AFTER) onFocus();
  };
  if (App && App.VisibilityChanged) App.VisibilityChanged.Connect((active) => {
    awake = active;
    back(active);
    if (active) changed.Fire();
  });
  if (ctx.FocusChanged) ctx.FocusChanged.Connect(back);

  if (kept.intent.Get()) task.spawn(follow);

  // Nothing redraws an idle window, so wake it when the next Later row is due.
  let alarm = null;
  function armLater() {
    if (alarm) alarm.cancel();
    alarm = null;
    const now = Date.now();
    const next = data() ? M.needs(data(), now).later[0] : null;
    if (!next || next.later.at === null) return;
    // In steps of an hour at most: a sleeping device stretches long timers.
    alarm = task.delay(Math.min(3600, (next.later.at - now) / 1000 + 0.5), () => {
      alarm = null;
      changed.Fire();
      armLater();
    });
  }
  armLater();

  // The last good board, so a reloaded plugin starts from it.
  const loaded = () => {
    settleView();
    kept.board.Set({ data: source.data, fetchedAt: source.fetchedAt, stale: source.stale, configured: source.configured });
    armLater();
    task.spawn(tree.rebuild); // the board names the projects
  };
  return { PANEL, loaded, treeLoaded: () => tree.sourceLoaded(), render, entry, onFocus, openPanel, count, failedCount };
};
