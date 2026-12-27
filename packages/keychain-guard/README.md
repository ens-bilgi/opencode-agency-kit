# keychain-guard — blocks Keychain writes outside the `security` CLI

A V2 server plugin for the shared OpenCode service (macOS). It stops agents from writing to the macOS Keychain through anything but the `security` command-line tool.

**Why.** Writing a Keychain item through other APIs — the Security framework's item calls from a script, a keyring library, Swift, `osascript`, or extra options on `security add-generic-password` that name trusted applications or access lists — replaces the item's access list. From then on, every password-reading `security` call for that item pops a password prompt, a pending prompt queues other Keychain reads, and new shells and sessions can hang until someone types the password. Items created with a plain `security add-generic-password -a <account> -s <service> -U -w` trust `/usr/bin/security` and never prompt.

## What it blocks

Agent tool calls only (`shell`, `write`, `edit`, `patch` and friends). The agent gets a plain message: blocked, why, and the one `security` command form to use instead. Nothing runs, nothing is written.

| Rule | Matches |
| --- | --- |
| `secitem-write` | The item add/update/delete calls of the Security framework |
| `seckeychain-item-modify` / `seckeychain-add` | Keychain item modify/add calls |
| `secaccess-create` / `sectrusted-application` | Access creation and trusted-application calls |
| `keyring-write` / `keyring-cli-write` | keyring library set/delete calls; the `keyring set` CLI |
| `keytar-write` | keytar set/delete calls |
| `partition-list` | The `set-…-partition-list` security commands |
| `security-add-acl-flag` | `add-generic-password` / `add-internet-password` with a trusted-application or access option, on the shell or in code (within a short window, since argv lists span lines) |

Never blocked: reads (item copy-matching, keyring get, `security find-generic-password`), `security delete-generic-password`, and plain `add-…-password … -U -w`.

Documentation writes (`.md`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.org`) are not checked, so docs can name the APIs. A shell command made only of read-only searches (`grep`, `rg`, `cat`, `git log`, …) with no substitution or redirection may also mention the names. Anything else in the same command is blocked; split the command or reword.

## How

1. The `execute.before` tool hook computes the verdict from the tool input. A hit records the call id; for `shell` the command is also rewritten to print the message and exit (a fallback that only matters if step 2 never runs).
2. The `permission` `evaluate` hook denies every permission check carrying a recorded call id, with the same message. For `shell` it also matches the permission resources directly.

Fail-closed on detection, fail-open on its own errors: every hook body is in try/catch. The log holds rule names, tool names and ids only — never the command or file text, which may itself carry a value.

This is a habit guard for agents, not a boundary: your own terminals are not covered, and a determined script can bypass a text match. Known gaps include:

- Direct library imports whose call text differs from the spelled patterns — for example `from keyring import set_password`, then calling it as a bare imported name rather than as `keyring.set_password(...)`.
- Scripts already on disk being executed: the guard sees tool calls, not the contents of a file at run time, and a bare `python3 file.py` shell call contains none of the patterns.
- `security -i` commands fed through stdin, which need not be spelled out in the shell call text itself.
- Code Mode and MCP tools: only the listed agent tools (`shell`, `write`, `edit`, `patch` and friends) are inspected, so other execution paths are not covered.
- Code saved into a documentation-exempt `.md` / `.txt` file (whose writes pass unchecked, as above) and then run.

## Install and options

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/keychain-guard",
  "options": { "log": "/path/to/logs/keychain-guard.jsonl",
               "allowPaths": ["/path/to/a/checkout/"] } }
```

- `log` — JSONL log path (default `~/.local/share/opencode/opencode-agency-kit/keychain-guard.jsonl`, mode 0600, stops writing above 10 MB).
- `allowPaths` — extra absolute path prefixes whose file writes are not checked. The package's own folder is always exempt. Shell commands are never path-exempt.

Plugin file edits hot-reload. To switch off, remove the registration entry.

## Tests

```sh
bun test test
```

The tests touch only strings; nothing reads or writes a real Keychain.
