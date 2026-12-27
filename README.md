# OpenCode Agency Kit

Four small OpenCode 2 add-ons for a small software or AI agency that runs several coding agents at once, in the Rune window app, on the web, and on a phone. Together they show provider quota at a glance, show what every running session is doing, report (and, if you switch it on, mask) credential-shaped strings in tool results, block the common ways an agent writes to the Keychain by accident, and refuse a subagent starting on the wrong model. They are the add-ons we use ourselves, published as they are.

| Part | What it does |
| --- | --- |
| `packages/usage-and-triage` | Window plugin: usage pills for Claude, OpenAI/Codex, OpenCode Go and Nexus (wide titlebar pills, phone chips, a detail popover), a Triage panel (needs you, the tree of running sessions, coming up, projects), and Quote (tap or drag over part of a message to quote or copy it). |
| `packages/keychain-guard` | Server plugin: blocks agent Keychain writes made outside the macOS `security` CLI, which would change an item's access list and can freeze shells and sessions behind a password prompt. |
| `packages/output-redactor` | Server plugin: scans every tool result for credential-shaped strings before the result is stored and sent to the model provider. Report-only by default; redaction is one option away. |
| `packages/spawn-guard` | Server plugin plus a CLI: checks the model of every subagent spawn (gated models, provider quota, highest-effort variants), with the rules in a JSON file you control. |

## Requirements

- OpenCode 2.6.6 (the Rune window app and the shared service it runs). The window plugin declares contract `1.22` in its `gui/plugin.toml`. The OpenCode docs say the web build does not load third-party plugin folders; we have seen this one working on the web build of 2.6.6, on a computer and on a phone, but do not count on it.
- Node 20 or newer for the `usage-and-triage` tests and its example server. Bun for the three server plugins' tests, and to run the `spawn-guard` CLI.
- macOS only for `keychain-guard` (it is about the macOS Keychain).
- No `npm install` is needed to load the plugins: register the package folders as shown below and OpenCode imports them directly.

## Install

Register each part in your OpenCode configuration (`~/.config/opencode/opencode.json`, or a project's `opencode.json`) under `plugins`. Use absolute paths to your checkout. A part whose data source you have not configured stays quiet; it does not error the service.

### usage-and-triage

```jsonc
{
  "plugins": [
    { "package": "/path/to/opencode-agency-kit/packages/usage-and-triage",
      "options": {
        "usageBase": "http://127.0.0.1:4097",
        "boardFile": "/path/to/board.json",
        "spawnFile": "/path/to/spawned.jsonl",
        "leadFile": "/path/to/lead.json"
      } }
  ]
}
```

All four options are optional. With no `boardFile`, the Triage panel still opens (on its Running view, the tree of running sessions) with its tabs drawn; the board-fed views show a not-configured notice. With no usage service configured or reachable at first start, the pills stay quiet: they show only their names until data first arrives. See `packages/usage-and-triage/README.md` for the two JSON contracts (usage payloads and the board file) and a tiny example server that serves example payloads, so you can see the pills work before you write your own service.

### keychain-guard

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/keychain-guard",
  "options": { "log": "/path/to/logs/keychain-guard.jsonl", "allowPaths": ["/path/to/extra/"] } }
```

Both options are optional; `log` defaults to `~/.local/share/opencode/opencode-agency-kit/keychain-guard.jsonl` and `allowPaths` adds file-write exemptions (the package's own folder is always exempt, because it must spell the patterns out).

### output-redactor

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/output-redactor",
  "options": { "mode": "report", "log": "/path/to/logs/output-redactor.jsonl" } }
```

`mode` is `"report"` (default: change nothing, only log what would have been masked) or `"redact"`. Optional extras: `scan_bytes`, `event_budget`, `trace`. See the package README.

### spawn-guard

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/spawn-guard",
  "options": { "chain": "/path/to/model-chain.json", "rules": "/path/to/rules.json" } }
```

Both options are optional. Without a `chain` file, quota denials name no next model; without a `rules` file, or with one that is missing or broken, no gated or effort rule is set: the guard allows every model, with or without a model catalog (only a provider known to be out of quota is still refused), and logs that no rules are set. `packages/spawn-guard/spawn-guard.rules.example.json` is an invented example policy you can copy and edit. The CLI (`packages/spawn-guard/cli.ts`) gives a spawn wrapper the same checks; see the package README.

Each browser profile must approve the window plugin's trust dialog once (capability `server-rpc`). Approvals do not transfer between devices or profiles, and OpenCode ties an approval to the plugin's files, so a changed version asks once more per device.

## What it reads, and what it never reads

The window plugin's server half reads exactly the sources in its allowlist: four loopback usage URLs under the configured `usageBase`, the configured board file, and the configured spawn record and lead-session files. Those last two contribute checked session ids only. The window half also reads this server's own session list, running sessions, and newest messages (GET only, and only while the Running view is on screen).

None of these plugins reads a credential, a Keychain item, an environment file, or a vendor account. The usage payloads and the board file are produced by separate local tools that are not included here; writing those tools is your part, and the JSON shapes they must produce are documented in `packages/usage-and-triage/README.md`. The other three plugins log rule names, counts, model ids and session ids — never the text that triggered them, never a brief, never a command. One exception: spawn-guard's own hook-error lines log up to 200 characters of an error message (from the runtime or a catalog fetch); even those never carry a brief or a command.

## Tests

From the repository root:

```sh
node --test packages/usage-and-triage/gui/*.test.mjs
node packages/usage-and-triage/test/allowlist.test.mjs
bun test packages/keychain-guard/test packages/output-redactor/test packages/spawn-guard/test
```

Each package also has its own `test` script with the same commands (spawn-guard's CLI tests spawn `bun`).

## What is not included

- The local service that produces the four usage payloads (how the numbers are fetched from each vendor is deliberately not in this repository; the plugin only reads the service).
- The tool that builds the board file for the Triage panel.
- The tool that appends to the spawn record, and any session-spawn wrapper script (spawn-guard's CLI is the check such a wrapper calls).
- A module that fetches the live model catalog for spawn-guard (`apiLib` option; without it there is no live catalog and the effort rule stays off — the CLI likewise uses only its cached catalog).
- The lane-forecast state producer behind spawn-guard's optional forecast note.

## License and support

MIT, see `LICENSE`. Copyright (c) 2026 ENS Bilgi Teknolojileri A.Ş.

Chip style inspired by anak1n-twelf/opencode-rune-usage (MIT).

Provided as is: we use it ourselves, no support promised, issues and pull requests may stay unanswered.
