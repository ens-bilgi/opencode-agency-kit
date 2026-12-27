// Quote: reply to a part of a message without selecting text in the chat.
// "Quote" under an answer (phone) or in a message's menu opens a sheet with the
// message as text. Tap a passage to take it, or hold and drag over exact words;
// then Quote puts a card in the composer, Copy puts the text on the clipboard.
// Nothing is sent, and words already in the composer stay.
//
// Why the sheet draws and selects its own text: on a touch screen a hold on a
// message opens the host's menu before text can be selected, and the host gives
// plugins no way to read a selection made in ui.markdown.
//
// Paint rules (web build 2.6.6): never return null from a render or Memo.

const ui = require("@opencode/ui");
const M = require("./quote-model");

const HOLD = 0.32; // seconds a finger rests before it selects words
const SLOP = 8; // points the host lets a tap wander
const GRAB = 26; // points around a handle that take hold of it
const EDGE = 40; // points at the list's ends that scroll while dragging
const PAD = 20;
// The list draws the text in tiles of one height, so that its scroll offset is
// exact: it only guesses the height of rows it has not drawn yet.
const TILE = 48;
const SPILL = 8; // what a handle paints outside its own line
const HOST_LIMIT = 20000; // characters the host keeps in one quote card
const HEAD_H = 56; // plus a hairline
const FOOT_H = 48 + 12 + 30; // buttons, space above, home bar below

const QUIET = Object.freeze({ size: 13, lineHeight: 18, color: "text-base", noWrap: true });

module.exports = function registerQuote(ctx) {
  const svc = (name) => {
    try {
      return ctx.GetService(name);
    } catch (e) {
      return null;
    }
  };
  const Layout = svc("Layout");
  const Timeline = svc("Timeline");
  const Composer = svc("Composer");
  const System = svc("System");
  const Toast = svc("Toast");
  const changed = ctx.CreateSignal();
  const narrow = () => !!(Layout && Layout.Narrow());

  let s = null; // the open sheet
  let opened = 0;

  // ------------------------------------------------------------ open, close
  function open(o) {
    const doc = M.prepare(o.text);
    if (!doc.blocks.length) {
      if (Toast) Toast.Info("No text to quote", "This message only holds a card.");
      return;
    }
    s = {
      id: ++opened, doc, role: o.role, sessionId: o.sessionId, messageId: o.messageId,
      sel: M.empty(), lay: null, viewH: 0, scroll: 0, goto: -1, atEnd: !!o.atEnd,
      finger: null, timer: null, roll: null, pull: 0,
    };
    changed.Fire();
  }
  function close() {
    if (!s) return;
    drop();
    s = null;
    changed.Fire();
  }
  function openTurn(sessionId, messageId) {
    const turn = Timeline && Timeline.Turns(sessionId).find((t) => t.messageId === messageId);
    if (turn) open({ text: turn.text, role: "assistant", sessionId, messageId, atEnd: true });
    else if (Toast) Toast.Error("This message could not be read", "Reload the chat and try again.");
  }

  // --------------------------------------------------------------- actions
  const chosen = () => (M.isEmpty(s.sel) ? [s.doc.source] : M.passages(s.doc, s.sel));
  function copy() {
    if (!s || !System) return;
    System.CopyText(chosen().join("\n\n"));
    close();
    if (Toast) Toast.Show({ title: "Copied", variant: "success", duration: 2 });
  }
  function quote() {
    if (!s || !Composer) return;
    const texts = chosen();
    const source = s.role === "user" ? "The user's earlier message" : "The assistant's earlier message";
    texts.forEach((text, i) => {
      Composer.AttachQuote({ text, source, messageId: s.messageId, focus: i === texts.length - 1 });
    });
    close();
    if (texts.some((t) => t.length > HOST_LIMIT) && Toast) {
      Toast.Info("Only the beginning was quoted", "One quote holds 20,000 characters.");
    }
  }
  function clear() {
    s.sel = M.empty();
    changed.Fire();
  }

  // --------------------------------------------------------------- fingers
  // One handler reads every touch on the text. The host keeps scrolling to
  // itself (`dragAxis: "x"`) until a hold, a sideways move or a grabbed handle
  // makes the touch ours; it then says so with a cancelled `up` or by moves.
  function posAt(x, y) {
    return M.hit(s.doc, s.lay, x - PAD, y + s.scroll);
  }
  function ends() {
    if (!s.sel.words || !s.lay) return null;
    const [from, to] = s.sel.words;
    return { from: M.point(s.doc, s.lay, from, false), to: M.point(s.doc, s.lay, to, true) };
  }
  function drop() {
    if (!s) return;
    if (s.timer) task.cancel(s.timer);
    if (s.roll) task.cancel(s.roll);
    s.timer = s.roll = s.finger = null;
  }
  function reach(f) {
    f.active = true;
    s.sel = M.drag(s.doc, f.before, f.anchor, posAt(f.x, f.y - f.lift));
    changed.Fire();
  }
  const tileCount = () => Math.ceil((s.lay.height + 24) / TILE);
  // Rolls the text while the finger waits at its top or bottom edge.
  function roll() {
    if (!s || !s.finger || !s.finger.active) return;
    const f = s.finger;
    const up = f.y < EDGE, down = f.y > s.viewH - EDGE;
    if (up || down) {
      const next = down ? Math.floor((s.scroll + s.viewH - 1) / TILE) + 1 : Math.ceil(s.scroll / TILE) - 1;
      s.goto = Math.max(0, Math.min(tileCount() - 1, next));
      reach(f);
    }
    s.roll = task.delay(0.1, roll);
  }
  function grabbed(x, y) {
    const e = ends();
    if (!e || !e.from || !e.to) return null;
    const far = (p, dy) => Math.hypot(PAD + p.x - x, p.y - s.scroll + dy - y);
    const a = far(e.from, 0), b = far(e.to, e.to.h);
    if (Math.min(a, b) > GRAB) return null;
    return a < b ? { anchor: s.sel.words[1] - 1, lift: -M.STYLE.text.lh / 2 } : { anchor: s.sel.words[0], lift: M.STYLE.text.lh / 2 };
  }
  function onText(e) {
    if (!s || !s.lay) return;
    if (e.phase === "down") {
      drop();
      s.goto = -1;
      const inText = e.y + s.scroll <= s.lay.height;
      const grip = grabbed(e.x, e.y);
      const f = (s.finger = { x: e.x, y: e.y, x0: e.x, y0: e.y, lift: 0, active: false, inText, before: s.sel, anchor: inText ? posAt(e.x, e.y) : 0 });
      if (grip) {
        Object.assign(f, grip, { active: true, grip: true });
        changed.Fire();
      } else if (inText) {
        s.timer = task.delay(HOLD, () => {
          if (!s || s.finger !== f || f.active) return;
          reach(f);
          roll();
        });
      }
      return;
    }
    const f = s.finger;
    if (!f) return;
    f.x = e.x;
    f.y = e.y;
    if (e.phase === "move") {
      if (!f.active && Math.hypot(e.x - f.x0, e.y - f.y0) < SLOP) return;
      if (!f.inText && !f.grip) return;
      reach(f);
      if (!s.roll) roll();
      return;
    }
    drop();
    if (e.cancelled && !f.active) return; // the host took it to scroll
    if (!f.active && f.inText) s.sel = M.tap(s.doc, s.sel, f.anchor);
    s.goto = -1;
    changed.Fire();
  }
  // The strip on top: pull it down to close.
  function onHandle(e) {
    if (!s) return;
    if (e.phase === "move") s.pull = Math.max(0, e.dy);
    else if (e.phase === "up") {
      if (s.pull > 70 && !e.cancelled) return close();
      s.pull = 0;
    } else return;
    changed.Fire();
  }

  // ---------------------------------------------------------------- drawing
  function segments(block, from, to) {
    const { size } = M.STYLE[block.kind];
    if (block.kind === "code") return [{ text: block.vis.slice(from, to), mono: true, size, color: "text-strong" }];
    const strong = block.kind === "head" || block.kind === "top";
    const base = block.kind === "top" || block.kind === "quote" ? "text-base" : "text-strong";
    const out = [];
    for (let i = from; i < to; ) {
      const st = block.sty[i];
      let j = i + 1;
      while (j < to && block.sty[j] === st) j++;
      const code = !!(st & M.CODE);
      out.push({
        text: block.vis.slice(i, j), size: code ? size - 1.5 : size, mono: code, italic: !!(st & M.ITALIC), strike: !!(st & M.STRIKE),
        weight: strong || st & M.BOLD_ON ? "semibold" : "regular", color: st & M.LINK ? "text-interactive" : base,
      });
      i = j;
    }
    return out;
  }
  function grip(p, isEnd, gap) {
    const x = PAD + p.x;
    const top = gap;
    return [
      ui.box({ key: "bar" + isEnd, pin: { left: x - 1, top }, w: 2, h: p.h, fill: "text-interactive" }),
      ui.box({ key: "dot" + isEnd, pin: { left: x - 6, top: isEnd ? top + p.h - 5 : top - 6 }, w: 12, h: 12, radius: 6, fill: "text-interactive", raise: true }),
    ];
  }
  // One line of the message at `top`: highlight, marker, words, handles.
  function lineRow(i, marks, e, top) {
    const line = s.lay.lines[i];
    const block = s.doc.blocks[line.b];
    const lh = M.STYLE[block.kind].lh;
    const kids = [];
    if (block.kind === "code") {
      const last = line.to >= block.vis.length, first = line.from === 0;
      const r = [first ? 10 : 0, first ? 10 : 0, last ? 10 : 0, last ? 10 : 0];
      kids.push(ui.box({ key: "bg", pin: { left: PAD, right: PAD, top: line.space }, h: line.h - line.space, fill: "surface-1", corners: r }));
    }
    marks.forEach(([from, to], n) => {
      const x = line.x + M.widthOf(block, line.from, from);
      const w = M.widthOf(block, from, to);
      kids.push(ui.box({ key: "m" + n, pin: { left: PAD + x - 3, top: line.gap }, w: w + 6, h: lh, radius: 4, fill: "accent-subtle" }));
    });
    if (block.kind === "item" && line.from === 0) {
      const bullet = /^[-*+]$/.test(block.marker) ? "•" : /^[-*+] \[ \]$/.test(block.marker) ? "☐" : /^[-*+] \[/.test(block.marker) ? "☑" : block.marker;
      kids.push(ui.text(bullet, { key: "n", pin: { left: PAD + line.x - M.INDENT, top: line.gap }, size: 16, lineHeight: lh, color: "text-base", tabular: true, noWrap: true }));
    }
    kids.push(ui.rich(segments(block, line.from, line.to), { key: "t", pin: { left: PAD + line.x, top: line.gap }, size: M.STYLE[block.kind].size, lineHeight: lh, noWrap: true }));
    if (e && e.from && e.from.line === i) kids.push(...grip(e.from, 0, line.gap));
    if (e && e.to && e.to.line === i) kids.push(...grip(e.to, 1, line.gap));
    return ui.box({ key: "l" + i, pin: { left: 0, right: 0, top }, h: line.h }, kids);
  }
  // The lines a tile shows, whole or in part.
  function linesIn(k) {
    const { lines } = s.lay;
    const out = [];
    const end = (k + 1) * TILE + SPILL;
    for (let i = M.lineAt(s.lay, k * TILE - SPILL); i < lines.length && lines[i].top < end; i++) {
      if (lines[i].top + lines[i].h > k * TILE - SPILL) out.push(i);
    }
    return out;
  }
  function marksOf() {
    const { doc, lay, sel } = s;
    const all = M.ranges(doc, sel);
    let r = 0;
    return lay.lines.map((line) => {
      const at = doc.blocks[line.b].at;
      const from = at + line.from, to = at + line.to;
      while (r < all.length && all[r][1] <= from) r++;
      const out = [];
      for (let k = r; k < all.length && all[k][0] < to; k++) out.push([Math.max(from, all[k][0]) - at, Math.min(to, all[k][1]) - at]);
      return out;
    });
  }
  function button(key, text, icon, onPress, main, off) {
    return ui.row(
      {
        key, h: 48, grow: main ? 2 : 1, w: 0, minW: 0, gap: 8, radius: 12, align: "center", justify: "center", role: "button", label: text, focusable: true,
        fill: main ? "surface-inverse" : "surface-3", opacity: off ? 0.4 : 1, disabled: off, pressScale: 0.98, onPress,
      },
      [
        ui.icon(icon, { size: 18, color: main ? "bg-base" : "icon-strong" }),
        ui.text(text, { size: 16, weight: "medium", noWrap: true, color: main ? "bg-base" : "text-strong" }),
      ]
    );
  }

  function sheet(view, props) {
    const W = Math.min(props.width || 430, 640);
    const H = props.height || 800;
    if (!s.lay || s.lay.width !== W - 2 * PAD) {
      s.lay = M.layout(s.doc, W - 2 * PAD);
      s.tiles = Array.from({ length: tileCount() }, (_, k) => linesIn(k));
      if (s.atEnd) s.goto = s.tiles.length - 1;
      s.atEnd = false;
    }
    const lay = s.lay;
    s.viewH = Math.round(Math.min(s.tiles.length * TILE, H * 0.86 - HEAD_H - FOOT_H));
    const none = M.isEmpty(s.sel);
    const n = none ? 0 : M.wordCount(M.passages(s.doc, s.sel));
    const e = ends();
    const marks = marksOf();
    const can = !!(Composer && Composer.Quotable());
    const live = !!(s.finger && s.finger.active);
    const pose = (p, i) => (p && p.line === i ? p.x + "," + p.y : "");
    const looks = (i) => marks[i].join(";") + (e ? "|" + pose(e.from, i) + "|" + pose(e.to, i) : "");

    const head = ui.row(
      { key: "head", w: "full", h: HEAD_H, pl: PAD, pr: 8, gap: 4, align: "center", onDrag: onHandle },
      [
        ui.box({ key: "grab", pin: { left: W / 2 - 18, top: 6 }, w: 36, h: 4, radius: 2, fill: "surface-4" }),
        ui.text(none ? "Tap a passage, or hold and drag" : !n ? "Selected" : n + (n === 1 ? " word" : " words"), { key: "say", size: 15, lineHeight: 20, weight: none ? "regular" : "medium", color: none ? "text-base" : "text-strong", noWrap: true, truncate: true, grow: 1, minW: 0, tabular: true }),
        none
          ? ui.box({ key: "noclear", w: 0, h: 44 })
          : ui.row({ key: "clear", h: 44, px: 12, align: "center", role: "button", focusable: true, label: "Clear", onPress: clear }, [ui.text("Clear", { size: 15, weight: "medium", color: "text-strong", noWrap: true })]),
        ui.row({ key: "close", w: 44, h: 44, center: true, role: "button", focusable: true, label: "Close", onPress: close }, [ui.icon("close", { size: 18, color: "icon-strong" })]),
      ]
    );
    const text = ui.col(
      Object.assign({ key: "text", w: "full", h: s.viewH, minW: 0, role: "region", label: "Message text", onDrag: onText }, live ? {} : { dragAxis: "x" }),
      [
        ui.virtualList({
          key: "lines:" + s.id, w: "full", h: s.viewH, count: s.tiles.length, estimatedRowHeight: TILE, version: s.id + ":" + lay.width + ":" + (view.dark ? 1 : 0),
          rowVersions: s.tiles.map((t) => t.map(looks).join("/")),
          rowKey: (k) => "t" + k,
          scrollToIndex: s.goto < 0 ? undefined : s.goto,
          onScroll: (ev) => {
            if (s) s.scroll = ev.y || 0;
          },
          renderRow: (k) => ui.box({ key: "t" + k, w: "full", h: TILE, clip: true }, s.tiles[k].map((i) => lineRow(i, marks[i], e, lay.lines[i].top - k * TILE))),
        }),
      ]
    );
    const foot = ui.row({ key: "foot", w: "full", h: FOOT_H, gap: 8, px: PAD, pt: 12, align: "start" }, [
      button("copy", none ? "Copy all" : "Copy", "outline-copy", copy, !can),
      can ? button("quote", none ? "Quote whole message" : "Quote", "outline-quote", quote, true) : ui.box({ key: "noquote", w: 0, h: 0 }),
    ]);
    return ui.box({ key: "usage-and-triage.quote:" + s.id, w: "full", h: "full" }, [
      ui.box({ key: "shade", pin: { left: 0, top: 0, right: 0, bottom: 0 }, fill: ui.hex("#00000080"), role: "button", label: "Close quote", onPress: close, enter: "fade" }),
      ui.col(
        {
          key: "sheet", pin: { left: ((props.width || W) - W) / 2, bottom: 0 }, w: W, fill: "bg-base", corners: [20, 20, 0, 0], shadow: "overlay", role: "region", label: "Quote",
          offset: { x: 0, y: s.pull }, onPress: () => {}, enter: "slide-up",
        },
        [head, ui.divider({ key: "rule", color: "border-weak" }), text, foot]
      ),
    ]);
  }

  // ----------------------------------------------------------------- places
  ctx.AddSlot({
    id: "quote-sheet",
    at: "window.overlay",
    order: 50,
    render: (view, props) => {
      changed.Version();
      return s ? sheet(view, props || {}) : ui.row({ key: "none", w: 0, h: 0 }, []);
    },
  });

  // Below other plugins' cards (order -10) when an answer has them.
  ctx.AddSlot({
    id: "quote-button",
    at: "session.message.footer",
    order: 40,
    render: (view, props) => {
      if (!narrow() || !props || !props.messageId) return ui.row({ key: "none", h: 0 }, []);
      return ui.row({ key: "usage-and-triage.quote-row", w: "full", h: 44, align: "center" }, [
        ui.row(
          { key: "quote", h: 44, pr: 16, align: "center", role: "button", focusable: true, label: "Quote", onPress: () => openTurn(props.sessionId, props.messageId) },
          [
            ui.row({ h: 32, px: 12, gap: 6, radius: 16, fill: "surface-2", align: "center" }, [
              ui.icon("outline-quote", { size: 16, color: "icon-base" }),
              ui.text("Quote", QUIET, { weight: "medium" }),
            ]),
          ]
        ),
      ]);
    },
  });

  ctx.AddMenuItem({
    menu: "session.message",
    id: "quote",
    title: "Quote",
    order: -10,
    run: (messageId, c) => {
      if (c && c.text) open({ text: c.text, role: c.role, sessionId: c.sessionId, messageId: c.messageId || messageId });
    },
  });
};
