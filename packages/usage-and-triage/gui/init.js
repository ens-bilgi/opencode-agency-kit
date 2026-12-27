// usage-and-triage — window half. Usage pills + detail popover (Claude/OpenAI/Go/Nexus);
// the Triage panel lives in triage.js (view) and triage-model.js (data).
// All usage/needs data comes from the server half via RPC
// (allowlist there). Renders cached values only; every fetch is
// async and fires the change signal on completion.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const createTriage = require("./triage");
const registerQuote = require("./quote");
const Pills = require("./pills-model");

const RPC_ID = "usage-and-triage";
const USAGE_SOURCES = ["claude", "openai", "go", "nexus"];
const NAMES = { claude: "Claude", openai: "OpenAI", go: "Go", nexus: "Nexus" };
const TITLES = {
  claude: "Claude usage",
  openai: "OpenAI usage",
  go: "OpenCode Go usage",
  nexus: "Fireworks Nexus usage",
  needs: "Triage",
};
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// ---------------------------------------------------------------- helpers
function isTable(v) {
  return typeof v === "object" && v !== null;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function pad2(n) {
  return n < 10 ? "0" + n : "" + n;
}
// Europe/Istanbul is UTC+3 year-round (no DST since 2016). Manual format
// keeps the GUI independent of host Intl availability.
function istanbul(ms) {
  return new Date(ms + 3 * 3600 * 1000);
}
function fmtDayTime(ms) {
  const d = istanbul(ms);
  return DAY_NAMES[d.getUTCDay()] + " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}
function fmtClock(ms) {
  const d = istanbul(ms);
  return pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes());
}
function fmtDurationPast(ms) {
  const diff = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diff < 45) return "just now";
  const m = Math.round(diff / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h " + (m % 60) + "m ago";
  return Math.floor(h / 24) + "d ago";
}
function fmtUntil(ms) {
  const diff = Math.round((ms - Date.now()) / 1000);
  if (diff <= 0) return "reset";
  const m = Math.round(diff / 60);
  if (m < 60) return "in " + m + "m";
  const h = Math.floor(m / 60);
  if (h < 24) return "in " + h + "h " + (m % 60) + "m";
  return "in " + Math.floor(h / 24) + "d " + (h % 24) + "h";
}
function parseISODate(s) {
  if (typeof s !== "string") return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
function toneFor(pct) {
  if (pct === null) return "neutral";
  if (pct >= 100) return "danger";
  if (pct >= 85) return "warning";
  return "accent";
}
function pctText(pct, lastPct, reset) {
  if (pct !== null) return Math.round(pct) + "%";
  if (reset && lastPct !== null) return "reset (was " + Math.round(lastPct) + "%)";
  return "reset";
}

function worstSource(state) {
  let best = null;
  for (const src of USAGE_SOURCES) {
    const wins = Pills.windowsOf(src, state[src].data);
    for (const w of wins) {
      if (w.percent !== null && (best === null || w.percent > best.percent)) {
        best = { source: src, percent: w.percent };
      }
    }
  }
  return best;
}

// ------------------------------------------------------------------- plugin
module.exports = plugin.defineWindow((ctx) => {
  const svc = (name) => {
    try {
      return ctx.GetService(name);
    } catch (e) {
      return null;
    }
  };
  const Server = svc("Server");
  const Popover = svc("Popover");
  const Layout = svc("Layout");
  const Tabs = svc("Tabs");
  const System = svc("System");

  const changed = ctx.CreateSignal();
  const state = {
    selected: "claude",
    claude: fresh(),
    openai: fresh(),
    go: fresh(),
    nexus: fresh(),
    needs: fresh(),
    tree: fresh(),
  };
  function fresh() {
    return { data: null, fetchedAt: 0, stale: false, fixture: false, error: "", loading: false, attempt: 0, seenData: false, configured: undefined };
  }
  function versionOf(src) {
    const s = state[src];
    return src + ":" + s.fetchedAt + ":" + (s.loading ? 1 : 0) + ":" + s.error.length + ":" + (s.stale ? 1 : 0) + ":" + (s.seenData ? 1 : 0) + ":" + (s.configured === true ? 2 : s.configured === false ? 1 : 0);
  }

  // Nothing redraws an idle window, so wake it when the next usage limit
  // resets. One timer at most; same cancel handling as armLater in triage.js.
  let resetAlarm = null;
  function armReset() {
    if (resetAlarm) resetAlarm.cancel();
    resetAlarm = null;
    const now = Date.now();
    const next = Pills.nextResetMs(state, now);
    if (next === null) return;
    // Never under 1 s (a skewed clock must not spin); cap at 6 hours in
    // steps, because a sleeping device stretches long timers.
    const sec = Math.min(6 * 3600, Math.max(1, (next - now) / 1000 + 1));
    resetAlarm = task.delay(sec, () => {
      resetAlarm = null;
      changed.Fire();
      armReset();
    });
  }

  function fetchSource(src) {
    if (!Server) return;
    const s = state[src];
    const attempt = s.attempt + 1;
    s.attempt = attempt;
    s.loading = true;
    changed.Fire();
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "get", { source: src });
        if (s.attempt !== attempt) return;
        s.loading = false;
        const payload =
          isTable(res && res.json) && isTable(res.json.output)
            ? res.json.output
            : isTable(res && res.json)
              ? res.json
              : null;
        if (payload && typeof payload.configured === "boolean") s.configured = payload.configured;
        else if (payload && isTable(payload.data) && typeof payload.data.configured === "boolean") s.configured = payload.data.configured;
        if (res && res.ok && payload && payload.ok === true) {
          s.data = payload.data;
          s.seenData = true;
          s.stale = payload.stale === true;
          s.fixture = payload.fixture === true;
          s.fetchedAt = num(payload.fetchedAt) || Date.now();
          s.error = "";
          if (src === "needs") triage.loaded();
          if (src === "tree") triage.treeLoaded();
        } else if (res && res.ok && payload && payload.ok === false && isTable(payload.data) && Object.keys(payload.data).length) {
          s.data = payload.data;
          s.seenData = true;
          s.stale = true;
          s.fetchedAt = num(payload.fetchedAt) || Date.now();
          s.error = "refresh failed — showing last fetched values";
          if (src === "tree") triage.treeLoaded();
        } else {
          const raw =
            (res && res.error) ||
            (payload && (payload.message || payload.error)) ||
            "request failed";
          s.error = (typeof raw === "string" ? raw : "request failed").slice(0, 120);
        }
      } catch (e) {
        if (s.attempt !== attempt) return;
        s.loading = false;
        s.error = "threw: " + String((e && e.message) || e).slice(0, 100);
      }
      armReset();
      changed.Fire();
    });
  }

  const triage = createTriage({
    ctx, changed,
    source: state.needs, refresh: () => fetchSource("needs"),
    treeSource: state.tree, refreshTree: () => fetchSource("tree"),
  });

  function refreshAll() {
    for (const src of USAGE_SOURCES) fetchSource(src);
    fetchSource("needs");
  }

  // --------------------------------------------------------------- rendering
  function windowRow(view, w) {
    const pctLabel = pctText(w.percent, w.lastPercent, w.resetSince);
    const children = [
      ui.row({ gap: 8, align: "center" }, [
        ui.text(w.label, { size: 13, color: "text-strong" }),
        ui.text(pctLabel, { size: 13, weight: "semibold", color: "text-strong" }),
      ]),
      ui.progressBar({
        value: w.percent === null ? 0 : Math.max(0, Math.min(100, w.percent)),
        max: 100,
        tone: toneFor(w.percent),
        height: 6,
      }),
    ];
    if (w.resetsMs !== null) {
      children.push(
        ui.text(
          w.resetSince
            ? "reset " + fmtDayTime(w.resetsMs) + " · since last reading"
            : "resets " + fmtDayTime(w.resetsMs) + " · " + fmtUntil(w.resetsMs),
          { size: 12, color: "text-weak", wrap: true }
        )
      );
    }
    if (w.note) children.push(ui.text(w.note, { size: 12, color: "text-weak", wrap: true }));
    if (w.resetSince) {
      children.push(
        ui.text("Reset since last reading — no current percentage.", {
          size: 12,
          color: "status-warning",
        })
      );
    }
    return ui.col({ gap: 4, w: "full" }, children);
  }

  function asOfLine(ms, ageSec) {
    if (ms === null) return null;
    const label = "as of " + fmtClock(ms) + " (" + fmtDurationPast(ms) + ")";
    return ui.text(label, { size: 12, color: "text-weak", wrap: true });
  }

  function staleBanner(s) {
    const bits = [];
    if (s.fixture) bits.push(ui.badge({ text: "test fixture", variant: "warning" }));
    else if (s.stale) bits.push(ui.badge({ text: "last fetched", variant: "warning" }));
    if (s.error) bits.push(ui.badge({ text: "refresh failed", variant: "danger" }));
    if (!bits.length) return null;
    return ui.row({ gap: 6 }, bits);
  }

  function sourceBody(view, source) {
    const s = state[source];
    const data = s.data;
    const kids = [];
    const banner = staleBanner(s);
    if (banner) kids.push(banner);
    if (!isTable(data)) {
      kids.push(
        ui.text(s.loading ? "Loading…" : s.error || "No data yet.", {
          size: 13,
          color: "text-weak",
        })
      );
      return ui.col({ gap: 10, w: "full" }, kids);
    }

    if (source === "claude") {
      for (const w of Pills.windowsOf(source, data)) kids.push(windowRow(view, w));
      const snap = isTable(data.snapshot) ? data.snapshot : {};
      const takenMs = parseISODate(snap.takenAtISO) || num(snap.takenAt);
      const asOf = asOfLine(takenMs, num(snap.ageSeconds));
      if (asOf) kids.push(asOf);
      if (snap.overageStatus) {
        const txt =
          "overage " +
          snap.overageStatus +
          (snap.overageDisabledReason ? " (" + snap.overageDisabledReason + ")" : "");
        kids.push(ui.badge({ text: txt, variant: "neutral" }));
      }
      if (data.refreshHint) kids.push(ui.text(String(data.refreshHint), { size: 12, color: "text-weak", wrap: true }));
      kids.push(
        ui.text(
          "Shown from the local usage service. This plugin only reads that service; it handles no credential.",
          { size: 12, color: "text-weak", wrap: true }
        )
      );
    } else if (source === "openai") {
      for (const w of Pills.windowsOf(source, data)) kids.push(windowRow(view, w));
      const live = isTable(data.live) ? data.live : {};
      const takenMs = parseISODate(live.takenAtISO) || num(live.takenAt);
      const asOf = asOfLine(takenMs, num(live.ageSeconds));
      const badgeRow = [];
      if (asOf) badgeRow.push(asOf);
      if (live.ok === true) badgeRow.push(ui.badge({ text: "Codex live", variant: "success" }));
      else if (live.ok === false) badgeRow.push(ui.badge({ text: "last reading", variant: "warning" }));
      if (live.planType) badgeRow.push(ui.badge({ text: live.planType + " plan", variant: "neutral" }));
      const credits = num(live.resetCreditsAvailable);
      if (credits !== null) {
        badgeRow.push(
          ui.badge({ text: "credits " + credits, variant: "neutral" })
        );
        if (credits > 0) {
          badgeRow.push(
            ui.badge({
              text: credits === 1 ? "1 reset credit" : credits + " reset credits",
              variant: "neutral",
            })
          );
        }
      }
      if (badgeRow.length) kids.push(ui.row({ gap: 6, align: "center" }, badgeRow));
      if (live.ok === false) {
        const reason = live.reason || live.detail || "unknown";
        kids.push(
          ui.text("Live quota read failed (" + reason + ") — showing the last reading.", {
            size: 12,
            color: "status-warning",
          })
        );
      }
      if (data.refreshHint) kids.push(ui.text(String(data.refreshHint), { size: 12, color: "text-weak", wrap: true }));
      if (live.meterNote) kids.push(ui.text(String(live.meterNote), { size: 12, color: "text-weak", wrap: true }));
      kids.push(
        ui.text(
          "Shown from the local usage service. This plugin only reads that service; it handles no credential.",
          { size: 12, color: "text-weak", wrap: true }
        )
      );
    } else if (source === "go" || source === "nexus") {
      for (const w of Pills.windowsOf(source, data)) kids.push(windowRow(view, w));
      const live = isTable(data.live) ? data.live : {};
      const takenMs =
        parseISODate(live.takenAtISO) ||
        (isTable(data.snapshot) ? parseISODate(data.snapshot.takenAtISO) : null);
      const badgeRow = [];
      const asOf = asOfLine(takenMs, num(live.ageSeconds));
      if (asOf) badgeRow.push(asOf);
      if (live.ok === true) badgeRow.push(ui.badge({ text: "live", variant: "success" }));
      else if (live.ok === false) badgeRow.push(ui.badge({ text: "last reading", variant: "warning" }));
      if (badgeRow.length) kids.push(ui.row({ gap: 6, align: "center" }, badgeRow));
      if (live.ok === false) {
        const reason = live.reason || live.detail || "unknown";
        kids.push(
          ui.text("Live read failed (" + reason + ") — showing the last reading.", {
            size: 12,
            color: "status-warning",
          })
        );
      }
      if (source === "nexus" && data.overage === "active") {
        kids.push(
          ui.text("Paid overage is switched on in the usage reading: past the plan limit, the provider charges account credits. Without credits it stops.", {
            size: 12, color: "text-weak", wrap: true,
          })
        );
      }
      if (data.refreshHint) kids.push(ui.text(String(data.refreshHint), { size: 12, color: "text-weak", wrap: true }));
      kids.push(
        ui.text(
          "Shown from the local usage service. This plugin only reads that service; it handles no credential.",
          { size: 12, color: "text-weak", wrap: true }
        )
      );
    }
    return ui.col({ gap: 10, w: "full" }, kids);
  }

  // Detail body, shown in a Popover anchored at the pill/chip. (Dialog
  // mount/close crashed the web paint layer repeatedly in headless
  // WebKit; the popover reopened cleanly. The opaque keyed root below
  // keeps the transcript from showing through.)
  function dialogRender(view) {
    const src = state.selected;
    const s = state[src];
    const switcher = ui.row({ gap: 6 }, USAGE_SOURCES.map((name) =>
      ui.button({
        text: NAMES[name] + (name === src ? " ●" : ""),
        size: "small",
        disabled: name === src,
        onPress: view.Handler(() => {
          state.selected = name;
          fetchSource(name);
          changed.Fire();
        }),
      })
    ));
    const head = ui.row({ gap: 8, align: "center", w: "full" }, [
      ui.text(TITLES[src], { size: 15, weight: "semibold", color: "text-strong", grow: 1 }),
      ui.button({
        text: s.loading ? "Refreshing…" : "Refresh",
        size: "small",
        disabled: s.loading,
        onPress: view.Handler(() => fetchSource(src)),
      }),
      ui.button({
        text: "Close",
        size: "small",
        onPress: view.Handler(() => {
          if (Popover) Popover.Close();
        }),
      }),
    ]);
    return ui.col(
      { key: "usage-and-triage.usage", gap: 14, w: "full", minW: 0, fill: "bg-base", pad: 14 },
      [head, switcher, sourceBody(view, src)]
    );
  }

  // ------------------------------------------------------------------- setup
  // Pills are slots, not AddTitlebarItem: the 2.6.6 web build crashes its
  // paint layer on titlebar items (PaintKeepSlot), while slot rows render
  // fine (a slot row, not a titlebar item).
  // text is what the pill shows; label is the full wording for screen readers
  // (wide pills pass only text, so label falls back to it).
  function pillButton(key, text, dotColor, onPress, compact, label) {
    return ui.row(
      {
        key: key,
        gap: compact ? 4 : 6,
        px: compact ? 3 : 8,
        h: 26,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        role: "button",
        focusable: true,
        label: label === undefined ? text : label,
        onPress: onPress,
      },
      [
        ui.text("●", { size: 9, color: dotColor }),
        ui.text(text, {
          size: compact ? 11 : 12,
          color: "text-muted",
          tabular: true,
          noWrap: true,
        }),
      ]
    );
  }
  function severityDot(source) {
    const wins = Pills.windowsOf(source, state[source].data);
    let worst = null;
    for (const w of wins) {
      if (w.percent !== null && (worst === null || w.percent > worst)) worst = w.percent;
    }
    if (worst === null) return "text-weak";
    if (worst >= 100) return "status-danger";
    if (worst >= 85) return "status-warning";
    return "text-weak";
  }
  function openUsage(source, anchorKey, side) {
    state.selected = source;
    fetchSource(source);
    changed.Fire();
    if (Popover) {
      Popover.Open({
        id: "usage",
        anchorKey: anchorKey,
        triggerKey: anchorKey,
        side: side || "bottom",
        align: side === "top" ? "start" : "end",
        data: { source: source },
      });
    }
  }

  function isNarrow() {
    try {
      return !!(Layout && typeof Layout.Narrow === "function" && Layout.Narrow());
    } catch (e) {
      return false;
    }
  }

  ctx.AddSlot({
    id: "pills",
    at: "titlebar.end",
    order: 30,
    render: (view) => {
      // Wide windows only: on phones these pills painted over the session
      // title. Narrow windows use the composer chips below.
      if (isNarrow()) return ui.row({ h: 0 }, []);
      const key =
        "pills:" + USAGE_SOURCES.map(versionOf).join("|") + ":" + versionOf("needs") + ":" + triage.count() + ":" + changed.Version();
      return view.Memo("titlebar-pills", key, () => {
        const kids = USAGE_SOURCES.map((src) =>
          pillButton(
            "pill-" + src,
            // Quiet at first start: a source that has never returned
            // data shows just its name, with no error text. Once data
            // has been seen, the older error suffix may stay.
            state[src].error && !state[src].data && state[src].seenData
              ? Pills.pillLabel(src, null) + " · " + String(state[src].error).slice(0, 60)
              : Pills.pillLabel(src, state[src].data),
            severityDot(src),
            () => openUsage(src, "pill-" + src, "bottom")
          )
        );
        const waiting = triage.count();
        kids.push(
          pillButton(
            "pill-needs",
            waiting === null ? "Triage" : "Triage · " + waiting,
            triage.failedCount() > 0 ? "status-danger" : waiting ? "status-warning" : "text-weak",
            () => triage.openPanel()
          )
        );
        return ui.row({ gap: 2, align: "center" }, kids);
      });
    },
  });

  // Phone chips above the composer (narrow windows only): all
  // providers, binding-window percentage only ("Go 20%"); the full wording
  // stays in the accessibility label ("Go, week 20%"). The built-in
  // Go pill does not reliably appear on web phone, so Go
  // carries its own chip here; wide titlebar keeps the full labels.
  // NB: never return null from a slot render/Memo — the web paint layer
  // crashes on an empty PaintKeepSlot.
  ctx.AddSlot({
    id: "composer-chip",
    at: "composer.before",
    order: 30,
    render: (view) => {
      if (!isNarrow()) return ui.row({ h: 0 }, []);
      const key =
        "chip:" + USAGE_SOURCES.map(versionOf).join("|") + ":" + changed.Version();
      return view.Memo("composer-chip", key, () => {
        const kids = USAGE_SOURCES.map((src) => {
          const p = Pills.phonePill(src, state[src].data, state[src].error, state[src].seenData);
          return pillButton(
            "chip-" + src,
            p.text,
            severityDot(src),
            () => openUsage(src, "chip-" + src, "top"),
            true,
            p.label
          );
        });
        // Four chips fit one row on a phone (430/393/375 pt at 100 %); px 3
        // and gap 2 keep the 375 pt row under 347 pt. Wrap stays as a safety
        // net for narrower windows.
        return ui.row({ align: "center", gap: 2, pb: 6, wrap: true }, kids);
      });
    },
  });

  ctx.AddPopover({
    id: "usage",
    title: "Usage",
    width: 340,
    render: (view) => dialogRender(view),
  });

  // A switcher tab beside Session on a phone: one tap, full height.
  ctx.AddPanel({
    id: triage.PANEL,
    title: "Triage",
    icon: "checklist",
    description: "What needs you, what is running, what is coming, how projects stand",
    mobile: { title: "Triage", order: 5, kind: "tab", icon: "checklist", cached: true },
    tabTitle: () => {
      void changed.Version();
      const waiting = triage.count();
      return waiting === null ? "Triage" : "Triage · " + waiting;
    },
    onFocus: () => triage.onFocus(),
    render: (view) => triage.render(view),
  });

  ctx.AddSlot({
    id: "triage-entry",
    at: "new-session.composer.after",
    order: 30,
    render: (view) => {
      void changed.Version();
      return triage.entry(view);
    },
  });

  ctx.AddCommand({
    id: "refresh-usage",
    title: "Usage: Refresh all",
    run: () => refreshAll(),
  });
  ctx.AddCommand({
    id: "open-triage",
    title: "Triage: Open panel",
    run: () => triage.openPanel(),
  });
  ctx.AddCommand({
    id: "open-usage",
    title: "Usage: Open details",
    run: () => {
      openUsage(state.selected, "pill-" + state.selected, "bottom");
    },
  });

  registerQuote(ctx);

  refreshAll();
});
