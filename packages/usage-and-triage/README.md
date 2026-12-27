# usage-and-triage — usage pills and the Triage panel

A window plugin for OpenCode 2.6.6 (Rune). It shows four usage pills — Claude, OpenAI/Codex, OpenCode Go and Nexus — in the titlebar on wide windows and as chips above the composer on narrow ones, with a detail popover per provider. Beside them it adds the Triage panel: what needs you, the tree of all running sessions, what is coming, and how projects stand. A third piece, Quote, lets a reader tap a passage of a message, or hold and drag over exact words, and quote that part into the composer or copy it.

The server half (`src/`) is the only data path. It answers one RPC, `get(source)`, and only from a fixed allowlist: four loopback URLs, one board file, and two small files behind the session tree. The window half (`gui/`) renders cached values only; every fetch is async.

## Install and options

Register the package folder (see the repository README). Options, all optional:

| Option | Default | Meaning |
| --- | --- | --- |
| `usageBase` | `http://127.0.0.1:4097` | Loopback base URL of your local usage service. Only `http://127.0.0.1…` and `http://localhost…` are accepted; anything else falls back to the default. |
| `boardFile` | _(none)_ | Path of the board JSON file for Triage (see the contract below). Without it, only the Running view works. Paths may start with `~/`. |
| `spawnFile` | _(none)_ | Spawn record: one `{"child","parent","at"}` JSON object per line, appended by whatever spawns your detached sessions. Without it, sessions are grouped by project folder. |
| `leadFile` | _(none)_ | Lead-session file: JSON with the live lead session id under `lead` (or `session`) and a `previous` list of retired ids (plain ids or `{"lead": …}` / `{"session": …}` objects). Without it, there is no lead node on top of the tree. |
| `fixtureDir` | _(none)_ | Test flag: serve `<fixtureDir>/<source>.json` instead of the network or disk. Same guards apply. |

A missing source never throws: the pills show their names, the panel shows what it can, and a failed refresh serves the last good reading marked stale. At first start, before a source has ever returned data, its pill and phone chip are quiet — just the provider name, with no error text; once data has been seen, the usual stale/error wording stays in the popover (and, with no current data, in the pill). The RPC reply carries a `configured` boolean alongside `data` — for `needs`, whether a board file is set; for `tree`, whether a spawn record is set — so the panel can pick its default view and its not-configured wording. The board, spawn-record and lead-session file shapes are unchanged.

## The usage payloads (contract)

A separate local service — not included here — serves one JSON document per provider at `<usageBase>/oc-claude-usage.json`, `oc-openai-usage.json`, `oc-go-usage.json` and `oc-nexus-usage.json`. How your service obtains the numbers is your business; this plugin only reads the service. `examples/usage/` holds one example file per provider, and `examples/usage-server.mjs` serves them:

```sh
USAGE_EXAMPLE_PORT=4187 node examples/usage-server.mjs
# then set "usageBase": "http://127.0.0.1:4187" in the plugin options
```

Every window object has the same core shape. All fields are optional except that a window needs `percent` (or `utilization`, 0–1) to show a number:

| Field | Meaning |
| --- | --- |
| `percent` | Percent of the window used, 0–100. |
| `utilization` | Used instead when `percent` is absent; multiplied by 100. |
| `label` | Display name of the window; a per-source default is used when absent. |
| `resetsAt` | Reset time, seconds since the epoch. |
| `resetsAtISO` | Reset time as an ISO string (used when `resetsAt` is absent). |
| `lastPercent` | Previous reading's percent, shown after a reset. |
| `resetSinceReading` / `expired` | `true` when the window reset since the last reading: the percent is then hidden and shown as "reset". A reset time in the past has the same effect. |

Where the windows sit differs per source:

- **claude**: `{"snapshot": {"windows": {"five_hour": {…}, "seven_day": {…}}}}`. The popover also reads optional `snapshot.takenAtISO` / `snapshot.takenAt` (taken time), `snapshot.ageSeconds`, `snapshot.overageStatus`, `snapshot.overageDisabledReason`, and a top-level `refreshHint` string.
- **openai**: `{"fiveHour": {…}, "weekly": {…}}`, plus an optional top-level `live` object and `refreshHint`. `live` fields used by the popover: `ok` (boolean), `takenAtISO`, `ageSeconds`, `planType`, `resetCreditsAvailable`, `reason` / `detail`, `meterNote`.
- **go**: `{"windows": {"rolling": {…}, "weekly": {…}, "monthly": {…}}}`, plus optional `live` (same fields as above) and `refreshHint`.
- **nexus**: `{"windows": {"session": {…}, "monthly": {…}}}`, plus optional `live`, `refreshHint`, and `overage` (the string `"active"` when paid overage is on). A session window with `"status": "not-open"` reads "no session open · starts with the next use".

The example files use far-future reset times (in 2099) so the pills stay readable as a demo; your service returns current times.

## The board file (contract)

The Triage panel's Needs you, Coming and Projects views come from one JSON file, written by a separate tool that is not included here. `examples/board.example.json` is a complete, neutral example. The server refuses any file that is not an object with object-valued `counts` and `needs`; everything else passes through untouched. Field by field:

| Field | Shape |
| --- | --- |
| `updated` | ISO time the board was built. Older than 15 minutes reads as stale. |
| `counts` | Object; not interpreted beyond presence. |
| `lead_link` | Link to the lead session, e.g. `/session/<id>`; "Answer" in the panel puts a reference into that session's composer. It never sends a message. |
| `needs.asks` | Strings, one question each. A leading `DD.MM topic — ` is split into date and topic; a trailing `(the lead session, REF-123)`, in upper or lower case, is treated as the source and left out of the question, and a `WORD-123`-shaped reference is kept for the reply prefill. |
| `needs.asks_later` | Parallel to `asks`: `null`, or `{at, text, unreadable}`. A readable future `at` (or a words-only mark) holds the row in "Later" until its time; anything unreadable puts the row in "Answer now". |
| `needs.drafts` | `{subject, to, modified, send_at, web_link}` rows. `web_link` is followed only when it starts with `https://`. |
| `needs.drafts_error` | String shown when drafts could not be read. |
| `needs.at_the_mac` | `{lead, text}` rows: things that need a person at the machine. |
| `coming_up.one_shots` | `{at, text, target}`. `target` is a session id, a string containing "telegram" (shown as yours), `"lead session"`, or any other label. |
| `coming_up.scheduled_sends` | `{subject, to, send_at, web_link}`: mail set to send later. |
| `scheduled.lead` / `scheduled.machine` | `{short, what, schedule, next_run, last, status_class, running, log_tail}` job rows. Constant schedules (no next run) collect under "Always on"; `status_class` other than `ok`/`failed` reads as unusual, `failed` gets its own group. |
| `automations` | `{name, next_due, project, trigger}` rows (OpenCode's own automations). |
| `running.lead_tree` / `running.groups` | `{id, title, updated, state, depth, tag, directory}` rows; the board's own short session list, used for counts and for finding a project's session. The Running view itself reads the server directly. |
| `done` | `[{slug, project, entries: [{text, date}]}]`, shown as "Done this week". |
| `projects` | One row per project: `{slug, name, state, now, next, who, date, asof, old, old_why, asks, working, last_work, repo, repo_paths, plan}`. `state` is one of `Active`, `Lead`, `Service line`, `Internal tool`, `Paused` (grouped In work / Leads / Our own / Paused). `plan` is optional: `{pct, goal, target, headline, done, total, updated_date, phases: [{n, title, done, total, current}]}`. |
| `errors` | Object of source name to message; shown as a notice when non-empty. |

With no board file configured, the tab bar is still drawn (the loading skeleton and any notice sit under it, framed like any other view) and the panel opens on the Running view, which works fully, with the tree's counts in the tab bar. Needs you, Coming and Projects show a "no board file is configured" notice if opened; with a board file configured but unreadable, the notice says it could not be read instead. Opening Triage from the new-session screen with no lead session to host the panel shows a toast saying so, instead of silently doing nothing.

## The session tree

The Running view reads the server itself (GET only, only while the view is on screen): the newest sessions, which are running, and the newest message of running rows in view, so each row can say what that session is doing. The second line of a row starts with a short provider and model tag (`GPT Small`), read from the session itself and made from the ids by rule, so a new model needs no change; a session without a model has no tag. Screen readers get the full `provider/model, variant`. Parentage is OpenCode's own `parentID`, else the spawn record, else the fork source; retired lead sessions fold into the live lead. Sessions with no known parent are grouped by project folder. Archived sessions are left out of the tree, its counts and the kept list. Their finished subagents are left out of the tree and its counts too, but stay in the kept list. A session that is running shows all the same, under the nearest session above it that is still shown. A session taken out of the archive comes back. The tree payload carries `configured` for the spawn record (in the RPC reply, and in the tree `data`): when no spawn file is configured the footer says the spawn record is not configured, which reads differently from a configured record that cannot be read now.

## Notes for anyone changing the GUI half

Learned the hard way on the web build; these still hold:

- Never return `null` from a slot render or a `Memo` — return an empty row.
- Do not use titlebar items (`AddTitlebarItem`); use slots.
- `ui.frame` direction is `"col"`, not `"column"`.
- For anchored detail surfaces, use a popover with an opaque keyed root (`key`/`minW: 0`/`fill`); dialog mount/close crashed the web paint layer.
- The host stops a plugin that runs longer than about 250 ms without awaiting. Long work goes in a task that awaits between slices, never in a draw, and a draw needs a bounded number of rows.
- A phone tab reports no visible panel state; the Running view detects "on screen" by firing a signal only its own render reads.
- Times in the panel are Europe/Istanbul (UTC+3 all year) by a fixed offset in `gui/triage-model.js` and `gui/init.js`; change the offset there if you need another zone.

## Tests

```sh
node --test gui/pills-model.test.mjs gui/quote-model.test.mjs gui/tree-model.test.mjs gui/triage-model.test.mjs
node test/allowlist.test.mjs
```

## Reads / never reads

Reads: the four configured loopback URLs (fetched with `redirect: "error"`, so a loopback reply cannot redirect the read off-machine), the configured board/spawn/lead files, and this server's session API. Never reads: credentials, Keychain items, environment files, or any other host or path. The `fixtureDir` test option is the only other read path, and it goes through the same allowlist.
