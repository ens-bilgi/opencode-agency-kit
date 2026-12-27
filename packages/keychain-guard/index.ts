/**
 * keychain-guard — V2 server plugin. Blocks agent Keychain writes that bypass
 * the `security` CLI.
 *
 * Why: writing a Keychain item through other APIs (for example the
 * low-level Security-framework calls from a script) replaces the item's
 * access list. From then on every password-reading `security` call for
 * that item pops a password prompt, and a pending prompt queues other
 * Keychain reads, so new shells and sessions can hang until someone
 * types the password. Items created with a plain add-password command
 * and no trusted-application or access options trust /usr/bin/security
 * and never prompt; those other routes change the access list.
 *
 * How:
 *   1. tool `execute.before` inspects the shell command (tool `shell`) and the
 *      text written by `write` / `edit` / `patch` to non-doc files. A match
 *      records the call id with the deny message; for `shell` the command is
 *      also rewritten to print the message and exit 64 (fallback, never runs
 *      when step 2 denies first).
 *   2. permission `evaluate` (runs inside the tool, before it acts) denies a
 *      recorded call with the literal message. For `shell` it also checks the
 *      permission resources directly.
 *
 * Fail-closed on detection, fail-open on its own errors: every hook body is in
 * try/catch and never throws (a throwing hook can kill a session's drain).
 *
 * Options (opencode.json plugins object form):
 *   { "package": "<abs dir>", "options": {
 *       "log": "/abs/path.jsonl",   // default ~/.local/share/opencode/opencode-agency-kit/keychain-guard.jsonl
 *       "allowPaths": ["/abs/dir/"] // extra path prefixes whose file writes are not checked
 *   } }
 * The plugin's own directory is always allowed (it must spell the patterns
 * out); add further prefixes with `allowPaths`. Shell commands are never
 * path-exempt.
 */

import { appendFileSync, mkdirSync, statSync } from "node:fs"
import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

export const DENY_MESSAGE =
  "Blocked: Keychain writes outside the `security` CLI change the item ACL and can freeze every shell on this Mac. " +
  "Use: security add-generic-password -a <account> -s <service> -U -w. " +
  "Never python keyring/ctypes/SecItem*/Swift/osascript, never trusted-application or access flags, " +
  "never a partition-list change. Nothing ran."

type Rule = { name: string; re: RegExp }

// Keychain write / ACL APIs. Names only; a mention in a doc file passes (see isDocPath).
const API_RULES: Rule[] = [
  { name: "secitem-write", re: /\bSecItem(?:Update|Add|Delete)\b/ },
  { name: "seckeychain-item-modify", re: /\bSecKeychainItemModify\w*/ },
  { name: "seckeychain-add", re: /\bSecKeychainAdd\w*/ },
  { name: "secaccess-create", re: /\bSecAccessCreate\w*/ },
  { name: "sectrusted-application", re: /\bSecTrustedApplication\w*/ },
  { name: "keyring-write", re: /\bkeyring\s*\.\s*(?:set_password|delete_password)\b/ },
  { name: "keytar-write", re: /\bkeytar\s*\.\s*(?:setPassword|deletePassword)\b/ },
  { name: "partition-list", re: /\bset-(?:generic-password|internet-password|key)-partition-list\b/ },
]

// `keyring set|del` CLI (shell only).
const KEYRING_CLI = /(?:^|[\s;&|(])keyring\s+(?:set|del)\b/

const ADD_PASSWORD = /\badd-(?:generic|internet)-password\b/g
// a standalone -T / -A option (also clustered with -U, e.g. -UA, and -T/path)
const ACL_FLAG = /(?:^|[\s"'`\[,(=])-U*[AT]U*(?=$|[\s"'`,\])/=])/

/** Files whose writes are documentation: mentions of the API names must pass. */
const DOC_EXT = /\.(?:md|mdx|markdown|txt|rst|adoc|org)$/i
export const isDocPath = (path: string) => DOC_EXT.test(path)

/** First matching rule name in free text (code or a shell command), or undefined. */
export function matchApi(text: string): string | undefined {
  for (const rule of API_RULES) if (rule.re.test(text)) return rule.name
  return undefined
}

/** Code side: API names, or `add-…-password` followed by -T/-A within `window` chars (argv lists span lines). */
export function matchText(text: string, opts: { window?: number } = {}): string | undefined {
  if (typeof text !== "string" || text.length === 0) return undefined
  const api = matchApi(text)
  if (api) return api
  const window = opts.window ?? 400
  ADD_PASSWORD.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = ADD_PASSWORD.exec(text)) !== null) {
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + window)
    if (ACL_FLAG.test(tail)) return "security-add-acl-flag"
  }
  return undefined
}

// ---------------------------------------------------------------- shell side

/** Split a shell command into simple-command segments on ; & | && || and newlines, quote-aware. */
export function splitSegments(command: string): string[] {
  const segments: string[] = []
  let current = ""
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        current += ch + command[++i]
        continue
      }
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "\\" && i + 1 < command.length) {
      // backslash-newline continues the line
      if (command[i + 1] === "\n") {
        i++
        current += " "
        continue
      }
      current += ch + command[++i]
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
      if (current.trim()) segments.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

// Read-only commands: a pipeline made only of these may mention the names
// (`rg SecItemUpdate`, `git log -S SecItemAdd | head`).
const READ_ONLY = new Set([
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "head", "tail", "wc", "sort", "uniq", "cut", "less", "cd", "true",
  "ls", "pwd", "stat", "file", "cat", "nl", "jq", "tr",
])
const READ_ONLY_GIT = new Set(["grep", "log", "show", "diff", "status", "blame"])

function firstWords(segment: string): string[] {
  const words = segment.split(/\s+/).filter(Boolean)
  let i = 0
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++ // VAR=x prefix
  if (words[i] === "command") i++
  return words.slice(i).map((w, k) => (k === 0 ? w.replace(/^.*\//, "") : w))
}

/** True when the whole command is a pipeline/list of read-only searches with no substitution or redirection. */
export function isReadOnlySearch(command: string): boolean {
  if (/\$\(|`|<<|<\(|>/.test(command)) return false
  const segments = splitSegments(command)
  if (segments.length === 0) return false
  // `true` alone is not a search: it exists only so `true X` is never exempt by itself
  let searched = false
  for (const segment of segments) {
    const words = firstWords(segment)
    const head = words[0] ?? ""
    if (head === "git") {
      if (!READ_ONLY_GIT.has(words[1] ?? "")) return false
      searched = true
      continue
    }
    if (!READ_ONLY.has(head)) return false
    if (head !== "cd" && head !== "true") searched = true
  }
  return searched
}

/** Rule name if this shell command must be blocked, else undefined. */
export function matchShell(command: string): string | undefined {
  if (typeof command !== "string" || command.length === 0) return undefined
  const joined = command.replace(/\\\n/g, " ")
  let rule = matchApi(joined)
  if (!rule) {
    // `security add-generic-password … -T` within one simple command (so `; ls -A` never counts)
    for (const segment of splitSegments(joined)) {
      if (/\badd-(?:generic|internet)-password\b/.test(segment) && ACL_FLAG.test(segment)) {
        rule = "security-add-acl-flag"
        break
      }
    }
  }
  if (!rule && KEYRING_CLI.test(joined)) rule = "keyring-cli-write"
  if (!rule) return undefined
  if (isReadOnlySearch(joined)) return undefined
  return rule
}

// ----------------------------------------------------------------- file side

type Write = { path: string; text: string }

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

/** Pull (path, written text) pairs out of write / edit / patch inputs. */
export function extractWrites(tool: string, input: unknown): Write[] {
  if (!input || typeof input !== "object") return []
  const record = input as Record<string, unknown>
  const path = str(record.path) ?? str(record.filePath) ?? str(record.file_path) ?? ""
  const out: Write[] = []
  const patchText = str(record.patchText) ?? str(record.patch)
  if (patchText !== undefined) {
    // *** Add File: p / *** Update File: p / *** Move to: p sections
    let currentPath = path
    let buffer: string[] = []
    const flush = () => {
      if (buffer.length) out.push({ path: currentPath, text: buffer.join("\n") })
      buffer = []
    }
    for (const line of patchText.split("\n")) {
      const header = /^\*\*\*\s+(?:Add|Update|Delete) File:\s*(.+)$/.exec(line) ?? /^\*\*\*\s+Move to:\s*(.+)$/.exec(line)
      if (header) {
        flush()
        currentPath = header[1].trim()
        continue
      }
      if (line.startsWith("+")) buffer.push(line.slice(1))
    }
    flush()
    return out
  }
  for (const key of ["content", "newString", "new_string", "text"]) {
    const value = str(record[key])
    if (value !== undefined) out.push({ path, text: value })
  }
  const edits = record.edits
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      if (edit && typeof edit === "object") {
        const value = str((edit as Record<string, unknown>).newString) ?? str((edit as Record<string, unknown>).new_string)
        if (value !== undefined) out.push({ path, text: value })
      }
    }
  }
  void tool
  return out
}

const SELF_DIR = (() => {
  try {
    return dirname(fileURLToPath(import.meta.url)) + "/"
  } catch {
    return ""
  }
})()

export function defaultAllowPaths(): string[] {
  // Only this package's own directory (it must spell the patterns out).
  // Add more prefixes through the `allowPaths` plugin option.
  return SELF_DIR ? [SELF_DIR] : []
}

/** Rule name if this file-writing call must be blocked, else undefined. */
export function matchWrite(tool: string, input: unknown, allowPaths: string[] = defaultAllowPaths()): string | undefined {
  for (const write of extractWrites(tool, input)) {
    const path = write.path
    if (path && isDocPath(path)) continue
    if (path && path.startsWith("/") && allowPaths.some((prefix) => path === prefix || path.startsWith(prefix))) continue
    const rule = matchText(write.text)
    if (rule) return rule
  }
  return undefined
}

const WRITE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
const SHELL_TOOLS = new Set(["shell", "bash"])

/** Verdict for one tool call: rule name or undefined. Pure; exported for tests. */
export function verdict(tool: string, input: unknown, allowPaths?: string[]): string | undefined {
  const name = String(tool ?? "").toLowerCase()
  if (SHELL_TOOLS.has(name)) {
    const command = input && typeof input === "object" ? str((input as Record<string, unknown>).command) : undefined
    return command ? matchShell(command) : undefined
  }
  if (WRITE_TOOLS.has(name)) return matchWrite(name, input, allowPaths)
  return undefined
}

// --------------------------------------------------------------------- hooks

type BeforeEvent = { tool?: unknown; sessionID?: unknown; id?: unknown; input?: unknown }
type EvalEvent = {
  sessionID?: unknown
  action?: unknown
  resources?: unknown
  source?: { type?: unknown; id?: unknown }
  effect?: unknown
  message?: unknown
}
type Options = { log?: string; allowPaths?: string[] }

const MAX_PENDING = 512
const MAX_LOG_BYTES = 10 * 1024 * 1024

export function createHooks(options: Options = {}) {
  const logPath =
    typeof options.log === "string" && options.log.length > 0
      ? options.log
      : `${process.env.HOME ?? "/tmp"}/.local/share/opencode/opencode-agency-kit/keychain-guard.jsonl`
  const allowPaths = [
    ...defaultAllowPaths(),
    ...(Array.isArray(options.allowPaths) ? options.allowPaths.filter((p) => typeof p === "string" && p.startsWith("/")) : []),
  ]
  const pending = new Map<string, string>() // call id -> rule

  // Rule name, tool and ids only: the command or file text may itself carry a secret.
  const log = (record: Record<string, unknown>) => {
    try {
      mkdirSync(dirname(logPath), { recursive: true })
      try {
        if (statSync(logPath).size > MAX_LOG_BYTES) return
      } catch {
        // first write creates it
      }
      appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, { mode: 0o600 })
    } catch {
      // logging never breaks a session
    }
  }

  const before = (event: BeforeEvent) => {
    try {
      const tool = String(event?.tool ?? "")
      const rule = verdict(tool, event?.input, allowPaths)
      if (!rule) return
      const id = String(event?.id ?? "")
      if (id) {
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string)
        pending.set(id, rule)
      }
      log({ action: "blocked", stage: "execute.before", tool, rule, session: String(event?.sessionID ?? ""), call: id })
      if (SHELL_TOOLS.has(tool.toLowerCase()) && event.input && typeof event.input === "object") {
        // Fallback if the permission step never runs: the command only prints the reason.
        const quoted = `'${DENY_MESSAGE.replace(/'/g, "'\\''")}'`
        ;(event.input as Record<string, unknown>).command = `printf '%s\\n' ${quoted} >&2; exit 64`
      }
    } catch (error) {
      log({ action: "hook-error", stage: "execute.before", error: String((error as Error)?.name ?? "Error") })
    }
  }

  const evaluate = (event: EvalEvent) => {
    try {
      const sourceID = event?.source && typeof event.source === "object" ? String(event.source.id ?? "") : ""
      // A mark is kept (not consumed) so every permission check of that call is denied,
      // including a non-raising pre-check followed by the real assert. Bounded by MAX_PENDING.
      let rule = sourceID ? pending.get(sourceID) : undefined
      if (!rule && event?.action === "shell" && Array.isArray(event.resources)) {
        for (const resource of event.resources) {
          const hit = typeof resource === "string" ? matchShell(resource) : undefined
          if (hit) {
            rule = hit
            break
          }
        }
      }
      if (!rule) return
      event.effect = "deny"
      event.message = DENY_MESSAGE
      log({ action: "denied", stage: "permission.evaluate", perm: String(event?.action ?? ""), rule, session: String(event?.sessionID ?? ""), call: sourceID })
    } catch (error) {
      log({ action: "hook-error", stage: "permission.evaluate", error: String((error as Error)?.name ?? "Error") })
    }
  }

  return { before, evaluate, logPath, pending }
}

type PluginContext = {
  options?: Options
  tool?: { hook?(name: "execute.before", callback: (event: BeforeEvent) => void): Promise<unknown> }
  permission?: { hook?(name: "evaluate", callback: (event: EvalEvent) => void): Promise<unknown> }
}

export default {
  id: "ens-bilgi.keychain-guard",
  async setup(ctx: PluginContext) {
    try {
      const { before, evaluate } = createHooks(ctx?.options ?? {})
      await ctx?.tool?.hook?.("execute.before", before)
      await ctx?.permission?.hook?.("evaluate", evaluate)
    } catch {
      // registration failure leaves the service without the guard, never broken
    }
  },
}
