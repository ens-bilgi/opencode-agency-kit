# spawn-guard — checks the model of subagent spawns

A V2 server plugin for the shared OpenCode service, plus a CLI with the same checks for a spawn wrapper of your own. It answers one question before a subagent starts: is this the model we meant to spend on this?

**Why.** Cheap models left below their highest effort variant, spawns sent to a provider already out of quota, and "fast" endpoint models that burn a plan allowance quickly are all easy to do by accident and hard to notice after the fact. A rule in a document does not stop them; a check at spawn time does.

Not a Code Mode agents guard: Code Mode agents resolve their model directly, never through the `subagent` tool, so this plugin does not see them. Do not turn Code Mode agents on for spawn work on the strength of this plugin — that needs a hook at the point where they pick their model.

## The rules

First hit wins. All of it is driven by the rules file described below. The built-in defaults are empty: with no rules file, or a missing or broken one, the gated and effort rules allow everything, with or without a model catalog. Quota records still apply. The guard logs that no rules are set, once per plugin start and once per CLI run. `spawn-guard.rules.example.json` is an invented example policy.

| Rule | Denied | The message gives |
| --- | --- | --- |
| `gated` | Whole providers in `gatedProviders`, model prefixes in `gatedPrefixes`, `-fast` models of `fastProviders`, and non-standard serving modes in `modeGatedProviders` — unless the brief carries an anchored owner line naming them | What the brief must carry, and the model to use instead (the non-fast id, or the provider's standard model) |
| `quota` | A provider recorded as out of quota (see below) | The reset time and the next spawnable model from your model chain. When a configured switch applies (same model at another provider), the spawn is switched there instead of denied |
| `effort` | A cheap model below its highest variant — only when a model catalog is available and `notCheapProviders` names at least one provider; every other provider is then "cheap". Models in `volumeFloor.models` are held to that floor variant instead of the highest | The corrected model string, e.g. `provider/model#max` |

**The anchored owner line.** A brief line that starts (after optional `-`, `*`, `>`) with `<ownerName> (verbatim, …):` and names the model inside the quoted words. The name defaults to `Owner` and is configured with the `ownerName` option. A marker in the middle of a line, or a model name outside the quote, does not count. For a fast model, the word "fast" inside the quote counts; "non-fast" does not. The same line form can allow a below-top variant (for example a comparison arm): it must name both the variant and the model family inside the quote. A bare model (no variant) never counts as a named variant.

**Switches.** `rules.switches` pairs a model base with the same model at another provider. When the first provider is out of quota and the second is named next in the coding chain, the spawn runs on the second at the variant asked for, with a note in the answer — logged as `switched`. A follow-up message to a session that stopped on its provider's limit gets the same switch (and is never denied); the check reads the child's own model from the server, within 1 s, and leaves the call alone on any error or when the follow-up names another agent (which brings its own model).

**Spawns without a model.** The plugin checks the `subagent` tool's `model` only. The CLI, called without `--model`, checks the model the spawn would run on: the agent's configured model (`--agent`, else the config's `default_agent`), else the top-level `model` of `opencode.json`.

## The rules file

Which models are gated, which providers are cheap, which models may run at a floor variant, and which switches exist are preferences, so they live in JSON, not in the code. Copy `spawn-guard.rules.example.json` (an invented example policy), edit it, and point the plugin's `rules` option at your copy (or save it as `spawn-guard.rules.json` next to `index.ts`). The built-in defaults are empty: fields not present in your file fall back to empty, and a field present in your file replaces the default for that field even when it is `{}` or `[]` (that clears the rule). A field of the wrong type counts as not present. A missing or unreadable file also falls back to the empty defaults — the guard fails open, never closed, on its own configuration — and the log says that no rules are set.

| Field | Meaning |
| --- | --- |
| `notCheapProviders` | Providers exempt from the top-variant rule. Missing or empty switches that rule off; it never means that every provider is cheap. To hold every provider to its top variant, name one you do not use. |
| `gatedProviders` | Whole providers that need an anchored owner line. |
| `gatedPrefixes` | Model base prefixes that need one, e.g. `provider-c/labs`. |
| `fastProviders` | Providers whose `-fast` models need one naming "fast". |
| `modeGatedProviders` | Provider → non-standard serving-mode suffixes that are gated (e.g. `provider-b`: fast, ultrafast, ultra-fast, flex, spot). |
| `standardModels` | Provider → the standard model suggested for a gated mode. |
| `volumeFloor` | `{variant, models}`: these model bases may run at `variant` or above instead of the top variant. Works without `notCheapProviders`. Without a `variant`, the listed models are left alone. |
| `switches` | `[{from, to}]` model-base pairs for quota switches. |
| `noAutoRecordProviders` | Providers never auto-recorded from quota errors; record those by hand. |
| `bucketOutPercent` | Bucket-reading window usage (percent) counted as out of quota; `0` (the default) leaves the bucket reading unused. The bucket reading is taken from the `bucketProvider` (default `openai`). |

## The model chain file

When a provider is out, the denial names the next spawnable model from your chain file (`chain` option; `model-chain.example.json` is a neutral example):

```json
{
  "primary": "a-small",
  "pool": [
    { "id": "a-small", "model": "provider-a/model-small#high" },
    { "id": "b-small", "model": "provider-b/model-small#high" },
    { "id": "c-large", "model": "provider-c/model-large#max" },
    { "id": "d-small", "model": "provider-d/model-small#high" },
    { "id": "direct-stateless", "model": "provider-direct:model-small" }
  ],
  "fallback_order": ["c-large", "d-small", "direct-stateless"],
  "coding_fallback_order": ["b-small", "c-large", "d-small", "direct-stateless"]
}
```

Chain order is `primary`, then `fallback_order` — or, for the volume models, `coding_fallback_order` when present. Entries whose model contains a `:` are stateless API lanes, not spawns, and are skipped. A model the live catalog does not know is left out of the coding order.

## Quota records

State file (`state` option, default `~/.local/state/opencode-agency-kit/spawn-guard/quota.json`, mode 0600). Entries expire at their reset time; `cli.ts clear <provider>` clears one by hand.

Recorded automatically from a session's first **typed** quota error (`session.step.failed`): `provider.quota`, `provider.go-limit`, `provider.budget-limit`, `provider.model-budget-limit`, `provider.free-limit`, `provider.chatgpt-limit`, or HTTP 402 (412 too, for a switch-target provider only). A plain rate limit (`provider.rate-limit`) and errors without an HTTP status never record — except the plan-limit type `provider.go-limit`, which arrives without a status when the refusal comes inside a stream. Until when: `retryAfterMs`, else a `retry-after` in the stored error body, else the named window's reset from a live reading, else 5 hours; monthly limits without a retry value run to the start of next month in the configured time zone, weekly 7 days, daily 1 day. Providers in `noAutoRecordProviders` are never auto-recorded (a false positive would stop every lane on that provider); record those by hand.

Also recorded, when you configure the reading files (all optional; the two shapes differ):

- **Window readings** (`windowQuotas`, a map of provider → file): `{"takenAt": …, "windows": {"<name>": {"percent": …, "status": …, "resetsAt": <seconds>}}}` — a window at 100% or `rate-limited` that has not reset counts as out for that provider.
- **Bucket reading** (`bucketQuota`, one file for the `bucketProvider`, default `openai`): `{"takenAt": …, "buckets": {"<bucket>": {"primary": {"usedPercent": …, "windowMinutes": …, "resetsAt": <seconds>}, "secondary": {…}}}}` — a window at or over `bucketOutPercent` that has not reset counts as out, because the reported bucket can read low while requests are already refused. A manual clear holds for 5 hours against readings.

Producing those readings is a separate tool's job; spawn-guard only reads the files. By hand: `bun cli.ts record <provider> [--until ISO] [--reason text]`, `bun cli.ts list` to see what is out now.

## How it blocks

- **subagent tool (plugin):** the `execute.before` hook computes the verdict. A deny rewrites the call's `agent` to the deny message, so the tool stops at its first step before any child session exists; the call id is recorded too, and `permission` `evaluate` denies the `subagent` permission for it as a backstop.
- **Spawn wrapper (CLI):** `bun cli.ts check [--model M] [--agent A] [--brief-file F] [--can-switch]` with the brief on stdin. Exit 0 = allowed (with `--can-switch`, a switchable model is printed on stdout and the note on stderr); exit 3 = denied, message on stderr, nothing spawned; anything else = the guard itself failed, and your wrapper should warn and spawn unchecked rather than block everyone.

The plugin refreshes the live model catalog (`/api/model`) through a helper module you configure with `apiLib` — a module exporting `ocFetch(path, init)` that performs an authenticated GET on your backend. Without it there is no live catalog and the effort rule stays off (the plugin still uses a fresh cached catalog file when one is present). The catalog is cached in the `catalog` file (1 hour) for the CLI; the CLI uses only that cache, never HTTP. Right after a plugin reload the service can briefly serve the catalog without other plugins' model transforms, so the plugin does not fetch in the first minute after loading.

Blocks on a finding, passes on its own errors: every hook body is in try/catch. The log (`log` option, default `~/.local/share/opencode/opencode-agency-kit/spawn-guard.jsonl`, stops at 10 MB) holds rule, model, suggestion and ids — never the brief. One exception: its own hook-error lines carry up to 200 characters of an error message (from the runtime or a catalog fetch), never a brief or a command. The model id `spawn-guard-selftest/throw` makes the checker throw on purpose, as a live fail-open probe; it is not a real model.

Never reached by this guard: automations with a model of their own, direct API calls, Code Mode agents, and a model picked in the app.

## Install and options

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/spawn-guard",
  "options": { "chain": "/path/to/model-chain.json",
               "rules": "/path/to/rules.json",
               "ownerName": "Owner", "timeZone": "Europe/Istanbul" } }
```

Other optional options: `state`, `log`, `catalog`, `windowQuotas` (provider → reading file), `bucketQuota`, `bucketProvider`, `api` (backend origin override), `apiLib`, `record` (set `false` to stop auto-recording quota errors), `forecastConfig`, `forecastStateDir`. The CLI reads the same values from `SPAWN_GUARD_STATE`, `SPAWN_GUARD_CHAIN`, `SPAWN_GUARD_RULES`, `SPAWN_GUARD_OWNER_NAME`, `SPAWN_GUARD_TIMEZONE`, `SPAWN_GUARD_WINDOW_QUOTAS` (`provider=/path,provider=/path`), `SPAWN_GUARD_BUCKET_QUOTA`, `SPAWN_GUARD_BUCKET_PROVIDER`, `SPAWN_GUARD_LOG`, `SPAWN_GUARD_CATALOG`, `SPAWN_GUARD_OPENCODE_CONFIG`, `SPAWN_GUARD_FORECAST_CONFIG`, `SPAWN_GUARD_FORECAST_DIR`. The CLI deliberately has no variable that selects an `apiLib` module to import; only the plugin option does that.

Plugin file edits hot-reload. To switch off, remove the registration entry (and the CLI call in your spawn wrapper).

**Lane forecast (optional, off by default).** With `forecastConfig` pointing at a JSON file containing `"spawn_warning": true` and `forecastStateDir` holding a `state.json` in the shape described in `forecast.ts`, a spawn that went through gets a note — never a refusal — when its project's testing lanes would exceed what the machine carries. Without both files it stays silent.

## Tests

```sh
bun test test
```

Temp files only: the tests never touch your live quota state, catalog or chain. The CLI test spawns `bun cli.ts`.
