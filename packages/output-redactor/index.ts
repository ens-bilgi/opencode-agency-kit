/**
 * output-redactor — V2 server plugin, REPORT-ONLY by default.
 *
 * Inspects tool results *after* the tool ran and *before* the result is
 * persisted to the session and sent to the model provider, looking for
 * credential-shaped strings (a connection string or a process/env dump
 * entering a transcript is the leak this is aimed at). In "report" mode
 * (the default) it never touches the event: it only appends a JSONL line
 * describing what "redact" mode WOULD have masked. The line carries rule
 * names, counts and match lengths, never any matched text.
 *
 * Why mutation works in "redact" mode: the runtime reads the tool result
 * back from the `execute.after` hook event after the hook runs, so a hook
 * that reassigns `event.result` changes what is stored and sent on.
 *
 * Safety contract (tested in test/redactor.test.ts):
 *   - fail-open: every path is inside try/catch; an exception or an unexpected
 *     event shape leaves the event untouched and the hook returns normally.
 *   - report mode never assigns to `event` or anything reachable from it.
 *   - bounded work: linear time in the input (see "How a scan works"); at most
 *     `scan_bytes` characters per string and `event_budget` characters per tool
 *     result are scanned (defaults 256 KiB / 1 MiB); JSON output is walked at
 *     most 8 levels deep and 10,000 nodes.
 *   - kill switch: if the file `<log>.off` exists the hook does nothing
 *     (checked at most every 2 s).
 *
 * Options (opencode.json plugins object form):
 *   { "package": "<abs dir>", "options": {
 *       "mode": "report" | "redact",   // default report
 *       "log": "/abs/path.jsonl",      // default ~/.local/share/opencode/opencode-agency-kit/output-redactor.jsonl
 *       "scan_bytes": 262144, "event_budget": 1048576,
 *       "trace": false                 // true: also log zero-hit calls (timing checks only)
 *   } }
 */

import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { dirname } from "node:path"

type Options = {
  mode?: "report" | "redact"
  log?: string
  scan_bytes?: number
  event_budget?: number
  trace?: boolean
}

// Minimal structural views of the runtime shapes. The plugin folder is
// loaded directly by path, so no npm install / package resolution is needed.
type TextPart = { type?: string; text?: string }
type ToolResult = { content?: unknown; output?: unknown; metadata?: Record<string, unknown> }
type HookEvent = {
  tool?: unknown
  sessionID?: unknown
  status?: unknown
  result?: ToolResult
  error?: { message?: unknown }
}
type PluginContext = {
  options?: Options
  tool?: {
    hook?(name: "execute.after", callback: (event: HookEvent) => void): Promise<unknown>
  }
}

// How a scan works. Every rule has a start pattern (`re`) that begins on a
// fixed literal or on a word boundary and has only bounded repetitions. Two
// rules then read on from the end of that match by hand (`take`): the
// key/value rule and the URL rule. What they read on over is either bounded
// or remembered between matches, so the work stays linear in the input.
//
// When a match could be a secret or ordinary text, the text is left alone:
// a masked value in the middle of source code does more harm than a gap that
// the README names ("What it does not catch").

type Taken = { end: number; text: string }
type Rule = {
  name: string
  /** Every one of these must occur in the text, else the rule cannot hit and is skipped: most results name no secret at all. */
  needs?: RegExp[]
  /** `re` is sticky and starts with the key: it is tried only at names with a KEY_WORD in them (see `keyed`). */
  keyed?: true
  re: RegExp
  /** The masked text and where it ends, or null for "leave it"; the scan then goes on right after the match of `re`. */
  take: (m: RegExpExecArray, text: string, scan: Scan) => Taken | null
}

// ------------------------------------------------------ escapes and colour codes

/** Colours and "clear to end of line", as `grep --color` prints them: nothing to the eye, so taken out. */
const COLOUR_CODE = /\x1b(?:\[[0-9;:]{0,64}[mK]|\([A-Z0-9])/g
/** Other terminal codes move the cursor or the like: they separate, as a space does, but not a value from its "=" or ":". */
const TERMINAL_CODE = /([=:]?)\x1b\[[0-9;:?]{0,64}[A-Za-z]/g

/** The text as a reader sees it, so that a code in front of a secret, behind it or in the middle of it does not hide it. */
const withoutCodes = (text: string) => (text.includes("\x1b") ? text.replace(COLOUR_CODE, "").replace(TERMINAL_CODE, (_, sep: string) => sep || " ") : text)

/** How printed JSON and source code write the ESC in front of a colour code. */
const WRITTEN_ESC = "(?:u001[bB]|x1[bB]|033|e)"
const WRITTEN_CODE = String.raw`(?<!\\)\\+${WRITTEN_ESC}\[[0-9;:]{0,64}[mK]`
/**
 * Where a token may start: at the start of a word, or right behind an escape
 * in printed JSON or source code, whose last letter touches the token
 * (`\ngh…`, `\u0026gh…`, `\u001b[31mgh…`).
 */
const ESCAPE = String.raw`\\(?:[nrt]|${WRITTEN_ESC}\[[0-9;:]{0,64}[mK]|u[0-9A-Fa-f]{4})`
const START = String.raw`(?:\b|(?<=${ESCAPE}))`
/**
 * START is slower than \b on every rule, so it is used only for a text in
 * which an escape does touch the beginning of a token or an address. A new
 * token rule needs its beginning here; a test names the rules nobody tried.
 */
const TOUCHED = new RegExp(String.raw`${ESCAPE}(?:sk-|[sr]k_|whsec_|gh[pousr]_|github_pat_|glpat-|npm_|xox|xapp-|A[KS]IA|AIza|eyJ|bearer\s|authorization|aws_secret|[a-z][a-z0-9+.\-]{0,31}:\/\/)`, "i")
/** `re` with START for its \b. */
const fromStart = (re: RegExp) => new RegExp(re.source.replace("\\b", () => START), re.flags)

// ------------------------------------------------------------- key/value rule

type Key = { password: boolean; upper: boolean }

/** Every key that `secretKey` accepts has one of these in it. */
const KEY_WORD = /pass|pwd|secret|token|key/i
const KEY_WORDS = new RegExp(KEY_WORD, "gi")
/** Only so much of a name is read: in structured results it can be of any length, and it is not part of the budget. */
const MAX_KEY = 128
const isNameChar = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 45 && c <= 57 && c !== 47) || c === 95 || c === 36 // [\w$.-]

/**
 * The matches of a `keyed` rule. Trying it at every name of a text is most of
 * the time of a scan, and only names with a KEY_WORD can count: so go from
 * one such word to the next, back to where its name starts, and match there.
 * Going back stops at the word before (`seen`), so the work stays linear.
 */
function keyed(re: RegExp, text: string): (from: number) => RegExpExecArray | null {
  let seen = -1 // position of the last word looked at
  return (from) => {
    KEY_WORDS.lastIndex = Math.max(from, seen + 1)
    for (let word = KEY_WORDS.exec(text); word; word = KEY_WORDS.exec(text)) {
      let start = word.index
      while (start > 0 && start > seen && isNameChar(text.charCodeAt(start - 1))) start -= 1
      const sameName = seen >= 0 && start <= seen
      seen = word.index
      if (sameName) continue // tried at the word before
      if (start < from || word.index - start >= MAX_KEY) continue
      re.lastIndex = start
      const m = re.exec(text)
      if (m) return m
    }
    return null
  }
}

/** Words that may follow the secret word: SECRET_KEY_BASE, DB_PASSWORD_PROD. */
const KEY_TAIL = new Set("base prod production stage staging dev development test live old new current previous primary secondary main backup value".split(" "))
/** `pass`, `pwd` and `key` say nothing alone (tests pass, the working folder, a map key): the word before decides. */
const PASS_OWNER = new Set("db database user admin root pg postgres mysql mariadb mssql sql redis mongo mongodb smtp imap mail email ftp sftp ssh proxy basic auth login api http ldap rabbitmq service app".split(" "))
const KEY_OWNER = new Set("api access private encryption account secret signing".split(" "))
/** Tokens that page through results or cancel a call. */
const PLAIN_TOKEN = new Set("page next prev previous continuation continue sync cancel cancellation cursor".split(" "))

/** What a key says about its value, or null when it does not name a secret. */
function secretKey(raw: string): Key | null {
  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  while (words.length > 1 && (KEY_TAIL.has(words[words.length - 1]) || /^\d+$/.test(words[words.length - 1]))) words.pop()
  const last = (words.pop() ?? "").replace(/(?<!\d)\d+$/, "") // the lookbehind keeps this linear on many digits
  const before = words.pop() ?? ""
  const password = /(?:password|passwd|passphrase)$/.test(last) || ((last === "pass" || last === "pwd") && PASS_OWNER.has(before))
  const other =
    /secret$/.test(last) ||
    (/token$/.test(last) && !PLAIN_TOKEN.has(before) && !PLAIN_TOKEN.has(last.slice(0, -5))) ||
    (last === "key" && KEY_OWNER.has(before)) ||
    /(?:api|access|private|encryption|account|secret|signing)key$/.test(last)
  return password || other ? { password, upper: /^[A-Z][A-Z0-9_]*$/.test(raw) } : null
}

const NOT_A_VALUE = new Set("null nil none undefined void true false yes no on off nan string number boolean".split(" "))

/** Empty, already masked, a variable or template, or a stand-in such as <token> or your-key. */
function isPlaceholder(v: string): boolean {
  return (
    v === "" ||
    v.includes("***") ||
    /^[*•.…_xX#?-]+$/.test(v) ||
    /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*?])$/.test(v) || // $NAME, whole
    /^\$[A-Z_][A-Z0-9_]*[/:.]/.test(v) || // $HOME/…
    /\$\{|\$\(|\{\{|#\{|%\(/.test(v) || // template text anywhere
    /^`.*`$/.test(v) ||
    /^<[^<>]*>?$/.test(v) ||
    /^\[[\w .-]*\]?$/.test(v) ||
    /^redacted$/i.test(v) ||
    /^\{[\w.]*\}?$/.test(v) ||
    /^%(?:\w+%|[sdv@])$/.test(v) ||
    /^(?:your|YOUR)[-_ .A-Z]/.test(v) ||
    (v.startsWith("-----BEGIN ") && !/[A-Za-z0-9+/=]{16}/.test(v)) || // a key block without a body
    /^(?:my[-_]?)?(?:password|passwd|passphrase|pass|pwd|pw|secret|token|api[-_]?key)$/i.test(v) ||
    NOT_A_VALUE.has(v.toLowerCase())
  )
}

/** Names that end in a number: Uint8Array, base64, sha256, oauth2. */
const NUMBERED_NAME = /(?:u?int|float|base|sha|md|utf|hs|rs|es|ps|oauth|aes|rsa|web|http|ipv|x|v)[-_]?\d+/gi
const CLASSIFY_CHARS = 256

/** /run/secrets/db1, ./x, ~/x, /reset?a=b, https://…: segments of words, none of them long with digits mixed in as in base64. */
function isPath(v: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return true
  const path = /^(?:\.{1,2}|~)?((?:\/[\w.@:{}*-]*)+)(?:[?#].*)?$/.exec(v)
  return !!path && !path[1].split("/").some((part) => part.length >= 8 && /\d\D*[A-Za-z]\D*\d/.test(part))
}

/**
 * Does a value look like a secret by itself? Asked for every value whose
 * surroundings do not already say so. `line`: the value ends its line in a
 * `key: value` line, as in YAML, so a word with one digit counts. `prose`:
 * one word out of a text with spaces.
 */
function looksSecret(value: string, password: boolean, quoted: boolean, line: boolean, prose = false): boolean {
  // Accented Latin letters count as letters. Other scripts do not: they write whole sentences without a space.
  const v = value.slice(0, CLASSIFY_CHARS).normalize("NFC").replace(/[\u00c0-\u024f\u1e00-\u1eff]/g, "a")
  if (isPlaceholder(v)) return false
  if (/\s/.test(v)) return v.split(/\s+/).some((word) => looksSecret(word.replace(/^[^\w$]+|[.,:;!?)\]]+$/g, ""), password, quoted, false, true))
  if (v.length < 6 || !/^[\x21-\x7e]+$/.test(v)) return false
  if (quoted ? isPath(v) : /^(?:[a-z][a-z0-9+.-]*:)?\/|^\.{1,2}\/|^~\//i.test(v)) return false // a path or a URL
  // An operator, a tag, code. Quotes around the whole value rule that out.
  if ((!quoted || prose) && (/^[!@&|>=+,:;-]/.test(v) || /[|&=<>?]{2}[^=]|=>/.test(v))) return false
  if (!quoted && /[()[\]{}]/.test(v)) return false // a call or an index
  if (!/[A-Za-z]/.test(v)) return password && /^\d{6,}$/.test(v)
  const parts = v.split(/[-_.:/]/)
  const long = parts.some((part) => part.length >= 12 && /\d\D+\d/.test(part))
  if (!long && /^[A-Za-z_$][\w$-]*(?:\??\.[A-Za-z_$][\w$-]*)+$/.test(v)) return false // config.auth.token2
  if (!line && !quoted && /^[A-Za-z_$]+\d$/.test(v)) return false // token2
  if (/\d/.test(v.length < 32 ? v.replace(NUMBERED_NAME, "") : v)) {
    // test-token-1, access_token_v2: words with a counter (in a password four digits may be a year: Summer-2024)
    const counted = password ? /^(?:[A-Za-z]*|\d{1,3}|[A-Za-z]{1,8}\d{1,2})$/ : /^(?:[A-Za-z]*|\d{1,4}|[A-Za-z]{1,8}\d{1,2})$/
    return !(parts.length > 1 && parts.every((part) => counted.test(part)))
  }
  if (password && (quoted || line) && /[A-Za-z][!@#$%^&*]/.test(v)) return true
  if (!/^[A-Za-z]+$/.test(v)) return false
  const humps = (v.match(/[a-z][A-Z]/g) ?? []).length
  return (v.length >= 16 && humps >= v.length / 5 && /[A-Z]{2}/.test(v)) || (v.length >= 24 && humps === 0)
}

/** The surroundings say "assignment of a secret": only stand-ins, switches, small numbers, calls and paths are left alone. */
function isGivenSecret(value: string): boolean {
  const v = value.slice(0, CLASSIFY_CHARS)
  if (isPlaceholder(v) || /^\d{1,3}$/.test(v)) return false
  return !/^[A-Za-z_][\w.]*\(.*\)$/.test(v) && !/^(?:\.{0,2}|~)(?:\/[a-z_.-]+)+\/?$/i.test(v)
}

/**
 * Where values end. The next stop is remembered, so many keys before one far
 * stop do not each search for it. One entry per pattern is enough: the keys of
 * a rule come in the order of the text, so a pattern never has to look at a
 * place twice.
 */
class Scan {
  private stops = new Map<RegExp, { from: number; at: number }>()
  constructor(private text: string) {}
  next(re: RegExp, from: number): number {
    const known = this.stops.get(re)
    if (known && known.from <= from && known.at >= from) return known.at
    re.lastIndex = from
    const at = re.exec(this.text)?.index ?? this.text.length
    this.stops.set(re, { from, at })
    return at
  }
  private trimmed = new Map<number, number>()
  /** `end` without the closing characters in front of it, but not before `from`. Remembered for every end: many keys may share a few of them, each behind a long ")))…". */
  trim(from: number, end: number): number {
    let at = this.trimmed.get(end)
    if (at === undefined) {
      at = end
      while (at > 0 && CLOSING.test(this.text[at - 1])) at -= 1
      this.trimmed.set(end, at)
    }
    return Math.max(from, at)
  }
}

/** Behind a value without quotes these belong to the text around it. */
const CLOSING = /[,;.)\]}>:]/
const SPACE = /\s/g
const LINE_END = /\n/g
// (?<!\\) in front of \\+: a run of backslashes is tried once, at its start. Without it a long run takes quadratic time.
/** A written-out colour code ends a value, but not with more of the value behind it, as when a search coloured a piece of it. */
const CODE_AT_END = String.raw`${WRITTEN_CODE}(?!\w|\\+${WRITTEN_ESC}\[)`
const WRITTEN_CODES = new RegExp(WRITTEN_CODE, "g")
const CODES_AT_START = new RegExp(`(?:${WRITTEN_CODE}){1,8}`, "y")
/** White space, a closing quote, an escaped line end or colour code, or a separator with the next `key=` behind it. */
const STOP = new RegExp(String.raw`\s|["'\x60](?!\w)|(?<!\\)\\+[nrt"'\x60]|${CODE_AT_END}|[,;&]["']?[A-Za-z_][\w .-]{0,64}["']?[:=]|[<>]`, "g")
const QUERY_STOP = /[\s"'`<>&#]|(?<!\\)\\+[nrt"'`]/g
const AT_SIGN = /@/g
/** What ends the run of characters the URL rule reads a password from (the opposite of URL_RUN). */
const URL_BREAK = /[\s"'`,<>()[\]{}]/g
const MAX_URL_RUN = 1024
/** A port, not a password. */
const URL_PORT = /^\d{1,5}(?:[/?#\\;&|]|$)/
const ENV_STOP = /\s|;[A-Za-z_][A-Za-z0-9_]{0,64}=/g
/** The same inside a string, whose end is the end of the value too; a quote with a letter behind it is part of the value, as in STOP. */
const ESCAPED_ENV_STOP = new RegExp(String.raw`\s|["'\x60](?!\w)|(?<!\\)\\+[nrt"'\x60]|${CODE_AT_END}|;[A-Za-z_][A-Za-z0-9_]{0,64}=`, "g")
/** A written-out colour code up to its last number; that one reads as part of the name behind it: \u001b[1;31mDB_PASSWORD. */
const WRITTEN_COLOUR = new RegExp(String.raw`\\${WRITTEN_ESC}\[[0-9;:]{0,64}$`)
const URL_SCHEME = /(?:[A-Za-z][A-Za-z0-9+.\-]{0,31}|\})$/
const MAX_QUOTED = 65_536

/** End of a quoted value: the next quote as deep in backslashes as the opening one (JSON inside JSON). -1 = not closed. */
function closingQuote(text: string, from: number, quote: string, depth: number): number {
  for (let at = text.indexOf(quote, from); at >= 0 && at - from <= MAX_QUOTED; at = text.indexOf(quote, at + 1)) {
    let slashes = 0
    while (at - slashes > from && text[at - slashes - 1] === "\\") slashes += 1
    if (slashes < depth) return -1 // the string around it ends here
    if (slashes % (2 * (depth + 1)) === depth) return at
  }
  return -1
}

/** Backslashes of the escape in front of `start`: 1 in a string, 2 in a string inside a string. */
function backslashesBefore(text: string, start: number): number {
  const last = text.lastIndexOf("\\", start - 1)
  let count = 0
  while (count < 16 && text[last - count] === "\\") count += 1
  return count
}

const OPEN_QUOTE = /(\\{0,15})(["'`])/y

/** `m`: the key, the quote behind it, the separator; the value starts where the match ends. */
function takeKeyValue(m: RegExpExecArray, text: string, scan: Scan): Taken | null {
  const [, rawKey, keyQuote = "", sep] = m
  return takeValue(m.index, m.index + m[0].length, rawKey, keyQuote, sep, text, scan)
}

/** The value from `from` on, given the key it belongs to; the masked piece runs from `start`. */
function takeValue(start: number, from: number, rawKey: string, keyQuote: string, sep: string, text: string, scan: Scan): Taken | null {
  let lead = start > 0 ? text[start - 1] : ""
  // "\nDB_PASSWORD=" inside a JSON string, or an escaped colour code there: the key starts behind it, as on a new line.
  const escape =
    lead === "\\" ? /^[nrt](?=.)/.exec(rawKey) : /[[;:]/.test(lead) && WRITTEN_COLOUR.test(text.slice(Math.max(0, start - 72), start)) ? /^\d{0,3}[mK](?=.)/.exec(rawKey) : null
  if (escape) {
    rawKey = rawKey.slice(escape[0].length)
    lead = "\n"
  }
  if (lead === ":" && sep === ":") return null // one part of a name: arn:aws:…:secret:Name
  if (sep === ":" && start >= 4 && text.startsWith("://", start - 3) && URL_SCHEME.test(text.slice(Math.max(0, start - 35), start - 3))) {
    // The user of a URL: the URL rule masks the password only. Without an "@" there is no user, and this rule decides.
    const at = scan.next(AT_SIGN, from)
    if ((at < scan.next(URL_BREAK, from) && at - from < MAX_URL_RUN) || URL_PORT.test(text.slice(from, from + 6))) return null
  }
  const flag = rawKey.startsWith("--")
  const key = secretKey(rawKey.replace(/^[-.]+/, ""))
  if (!key) return null
  CODES_AT_START.lastIndex = from
  from += CODES_AT_START.exec(text)?.[0].length ?? 0
  const tight = sep === "="
  const env = tight && key.upper && !keyQuote && (lead === "" || /\s/.test(lead))
  const query = tight && ((lead === "?" && start > 1) || (lead === "&" && text[start - 2] !== "&"))
  // host=h user=u password=…, or Server=s;Password=…
  const conninfo =
    tight &&
    !keyQuote &&
    !rawKey.includes(".") &&
    /[\w.]=[^\s,(){}]{1,64}(?:;|[ \t]{1,8})$/.test(text.slice(Math.max(0, start - 96), start)) &&
    !/^[^\s;]{0,64}[(){}]|^[^\s;]{0,3}(?:[\s;]|$)/.test(text.slice(from, from + 68))
  const marked = query || conninfo || (tight && flag) || (tight && key.upper && /["']/.test(lead))

  OPEN_QUOTE.lastIndex = from
  const open = OPEN_QUOTE.exec(text)
  // "A=1\nDB_PASSWORD=" + pw: with no more backslashes than the string around it needs, the quote may well
  // end that string, and what follows is not the value. So the value has to look like a secret by itself.
  const given = marked || (env && !(escape && open && open[1].length < backslashesBefore(text, start)))
  if (open) {
    const inner = from + open[0].length
    const quoteAt = closingQuote(text, inner, open[2], open[1].length)
    const close = quoteAt < 0 ? -1 : quoteAt - open[1].length // the backslashes belong to the quote
    const lineEnd = scan.next(LINE_END, inner)
    // Only a key block may run over several lines; a stray quote must not swallow the text below it.
    if (close >= 0 && (close <= lineEnd || text.startsWith("-----BEGIN ", inner))) {
      const value = open[1] ? text.slice(inner, close).replace(/(?<!\\)\\+(?=["'\\/])/g, "") : text.slice(inner, close)
      const json = key.upper && keyQuote.endsWith('"') && !/\s/.test(value.slice(0, CLASSIFY_CHARS))
      const secret = given || json ? isGivenSecret(value) : looksSecret(value, key.password, true, false)
      return secret ? { end: close, text: `${text.slice(start, inner)}***` } : null
    }
    // Not closed on its line (cut off output): what follows up to the next space.
    const end = Math.min(scan.next(SPACE, inner), lineEnd)
    return looksSecret(text.slice(inner, Math.min(end, inner + CLASSIFY_CHARS)), key.password, true, false) ? { end, text: `${text.slice(start, inner)}***` } : null
  }
  if (sep.endsWith(">")) return null // key => value without quotes is code
  let end = scan.next(env ? (escape ? ESCAPED_ENV_STOP : ENV_STOP) : query ? QUERY_STOP : STOP, from)
  if (env) {
    if (end > from + 1 && /[;,"'`]/.test(text[end - 1])) end -= 1
  } else end = scan.trim(from, end)
  if (end <= from) return null
  const value = text.slice(from, Math.min(end, from + CLASSIFY_CHARS)).replace(WRITTEN_CODES, "")
  // AUTH_TOKEN=Bearer a1B2…: the word is not the secret, and without it the rule for the token behind it would not find that.
  if (/^(?:authorization:?|bearer)$/i.test(value) && /^[ \t]{1,8}\S/.test(text.slice(end, end + 9))) return null
  const line = sep.startsWith(":") && /^[ \t]*(?:\r?\n|$)/.test(text.slice(end, end + 16)) && /(?:^|\n)[ \t]*(?:- )?["']?$/.test(text.slice(Math.max(0, start - 64), start))
  // DB_PASSWORD: word, alone on its line as in a compose file
  const setting = line && key.upper && key.password && rawKey.includes("_") && !/^(?:required|optional)$/i.test(value)
  const secret = given || setting ? isGivenSecret(value) : looksSecret(value, key.password, false, line)
  return secret ? { end, text: `${text.slice(start, from)}***` } : null
}

/** The value stands in a field "value"; `m` holds the name it belongs to and the quote behind that. */
const takeNamed = (m: RegExpExecArray, text: string, scan: Scan) => takeValue(m.index, m.index + m[0].length, m[1], m[2] ?? "", ":", text, scan)

// ------------------------------------------------------------------- URL rule

const URL_RUN = new RegExp(`[^\\s"'\`,<>()[\\]{}]{1,${MAX_URL_RUN}}`, "y")
const URL_HOST = /(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,252}|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?(?![\w@:.-])/y

/**
 * The password of scheme://user:password@host. It may hold "/" and "@", so
 * the "@" that counts is the first one with a full host behind it (a dot, a
 * port or localhost), else the last one.
 */
function takeUrl(m: RegExpExecArray, text: string): Taken | null {
  const from = m.index + m[0].length
  URL_RUN.lastIndex = from
  const run = URL_RUN.exec(text)?.[0]
  if (!run || !run.includes("@", 1)) return null
  if (/^\d{1,5}[/?#\\;&|]/.test(run)) return null // a port, not a password
  let at = run.lastIndexOf("@")
  for (let i = run.indexOf("@", 1); i >= 0; i = run.indexOf("@", i + 1)) {
    URL_HOST.lastIndex = from + i + 1
    const host = URL_HOST.exec(text)?.[0]
    if (host && /[.:[]|^localhost$/.test(host)) {
      at = i
      break
    }
  }
  return isPlaceholder(run.slice(0, at)) ? null : { end: from + at + 1, text: `${m[0]}***@` }
}

// ---------------------------------------------------------------------- rules

/** A token of a known shape; `check` looks at the part that would be masked. */
const shape = (name: string, re: RegExp, prefix: (m: RegExpExecArray) => string, check: (secret: string) => boolean = () => true): Rule => ({
  name,
  re,
  take: (m) => {
    const keep = prefix(m)
    return check(m[0].slice(keep.length)) ? { end: m.index + m[0].length, text: `${keep}***` } : null
  },
})
const hasDigit = (s: string) => /\d/.test(s)
/** Letters alone are a word ("Bearer authentication-required") unless their case is mixed. */
const isMixed = (s: string) => /[\d=]/.test(s) || (s.match(/[a-z][A-Z]/g) ?? []).length > 1
/** sk-… keys hold one long run without a separator; sk-learn-compatible-estimators-v2 does not. */
const hasLongRun = (s: string) => (s.match(/[A-Za-z0-9]{16,}/g) ?? []).some(hasDigit)

const RULES: Rule[] = [
  // PEM private-key blocks first, so a body is not scanned piecemeal by the
  // rules below. Body is bounded; an unterminated block never matches.
  {
    name: "pem-private-key",
    needs: [/-----END /i],
    re: /(-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----)([\s\S]{0,8192}?)(-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----)/gi,
    take: (m) => (/[A-Za-z0-9+/=]{16}/.test(m[2]) ? { end: m.index + m[0].length, text: `${m[1]}\n***\n${m[3]}` } : null),
  },
  // Bare 40-char base64-ish secret right after an aws_secret label (colon,
  // equals or white space); other lengths go through the key/value rule.
  shape(
    "aws-secret",
    /\b(aws_secret[A-Za-z0-9_.\-]{0,64}(?:\s{0,8}[:=]\s{0,8}|\s{1,8}))[A-Za-z0-9+/][A-Za-z0-9+/=_-]{39}(?![A-Za-z0-9+/=_-])/gi,
    (m) => m[1],
    hasDigit,
  ),
  // Key/value pairs in env, YAML, JSON and code: any name followed by "=",
  // ":", ":=" or "=>"; takeKeyValue decides on the name, then on the value.
  // Only the value is masked; key, separator and quotes stay.
  {
    name: "password-kv",
    keyed: true,
    re: /(?<![\w$.\-])([\w$.\-]{1,128})(\\{0,15}["'`]\]?)?([ \t]{0,8}(?::=|=>|=(?![=~])|:(?![:=]))[ \t]{0,8})/y,
    take: takeKeyValue,
  },
  // Name and value in fields of their own: {"name":"DB_PASSWORD","value":"…"},
  // the same in YAML and XML, and {password:{value:"…"}}.
  {
    name: "password-kv",
    needs: [/value/i, KEY_WORD],
    re: /(?:(?<![\w$.\-])|(?<=\\[nrt]))(?:name|key)(?:\\{0,15}["'])?[ \t]{0,8}[:=][ \t]{0,8}(?:\\{0,15}["'])?([\w.\-]{1,128})(\\{0,15}["'])?(?:\s|\\[nrt]){0,64}(?:,(?:\s|\\[nrt]){0,64})?(?:\\{0,15}["'])?value(?:\\{0,15}["'])?[ \t]{0,8}[:=][ \t]{0,8}/gi,
    take: takeNamed,
  },
  {
    name: "password-kv",
    needs: [/value/i],
    keyed: true,
    re: /(?<![\w$.\-])([\w$.\-]{1,128})(\\{0,15}["'])?[ \t]{0,8}[:=](?:\s|\\[nrt]){0,64}(?:\{(?:\s|\\[nrt]){0,64})?(?:\\{0,15}["'])?value(?:\\{0,15}["'])?[ \t]{0,8}[:=][ \t]{0,8}/iy,
    take: takeNamed,
  },
  // scheme://user:password@host, the user may be empty. Two names for one
  // rule, so database URLs can be told apart in the log. A template may stand
  // in place of the scheme: ${PROTO}://user:password@host.
  { name: "postgres-url", needs: [/:\/\//, /@/], re: /\bpostgres(?:ql)?(?:\+[A-Za-z0-9]{1,16})?:\/\/[^\s/:@"'`,<>()[\]{}?#]{0,256}:/g, take: takeUrl },
  { name: "credential-pair", needs: [/:\/\//, /@/], re: /(?:\b[A-Za-z][A-Za-z0-9+.\-]{0,31}|\}):\/\/[^\s/:@"'`,<>()[\]{}?#]{0,256}:/g, take: takeUrl },
  shape("basic-auth", /\b(Authorization\\{0,15}["']?\s{0,8}[:=]\s{0,8}\\{0,15}["']?Basic\s{1,8})[A-Za-z0-9+/=_-]{8,4096}/gi, (m) => m[1], isMixed),
  shape("bearer", /\b(Bearer\s{1,8})[A-Za-z0-9._~+/-]{16,4096}={0,2}/gi, (m) => m[1], isMixed),
  shape("anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{16,512}/g, () => "sk-ant-", hasLongRun),
  shape("stripe-key", /\b((?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9_+/=-]{8,512}/g, (m) => m[1], hasDigit),
  shape("openai-key", /\bsk-[A-Za-z0-9_-]{20,512}/g, () => "sk-", hasLongRun),
  shape("github-pat", /\bgithub_pat_[A-Za-z0-9_]{20,255}/g, () => "github_pat_"),
  shape("github-token", /\b(gh[pousr]_)[A-Za-z0-9]{20,255}/g, (m) => m[1]),
  shape("gitlab-token", /\bglpat-[A-Za-z0-9_-]{8,512}/g, () => "glpat-"),
  shape("npm-token", /\bnpm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g, () => "npm_"),
  shape("slack-token", /\b(xox[abprs]-)[A-Za-z0-9-]{10,255}/g, (m) => m[1], hasDigit),
  shape("slack-xapp-token", /\bxapp-[A-Za-z0-9-]{10,255}/g, () => "xapp-", hasDigit),
  shape("aws-key-id", /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, (m) => m[1]),
  shape("google-api-key", /\bAIza[0-9A-Za-z_-]{30,64}/g, () => "AIza"),
  // JWT-ish: three base64url segments starting with the {" header
  {
    name: "jwt",
    re: /\beyJ[A-Za-z0-9_-]{8,4096}\.eyJ[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,4096}/g,
    take: (m) => ({ end: m.index + m[0].length, text: "eyJ***.***.***" }),
  },
]

const ESCAPE_RE = new Map(RULES.filter((rule) => rule.re.source.includes("\\b")).map((rule) => [rule, fromStart(rule.re)]))

export const RULE_NAMES = [...new Set(RULES.map((rule) => rule.name))]

export type RuleHits = Record<string, { count: number; lengths: number[] }>
export type RedactResult = { text: string; hits: number; rules: RuleHits }

const MAX_LENGTHS_PER_RULE = 20

/** Pure function: masked text plus per-rule counts and match lengths. */
export function redact(input: string): RedactResult {
  let text = withoutCodes(input)
  let hits = 0
  const rules: RuleHits = {}
  const escapes = text.includes("\\") && TOUCHED.test(text)
  for (const rule of RULES) {
    if (rule.needs?.some((need) => !need.test(text))) continue
    const scan = new Scan(text)
    const out: string[] = []
    let done = 0
    const re = (escapes && ESCAPE_RE.get(rule)) || rule.re
    const all = (from: number) => {
      re.lastIndex = from
      return re.exec(text)
    }
    const next = rule.keyed ? keyed(re, text) : all
    let after = 0
    for (let m = next(0); m; m = next(after)) {
      after = m.index + m[0].length
      const taken = rule.take(m, text, scan)
      if (!taken) continue
      const entry = (rules[rule.name] ??= { count: 0, lengths: [] })
      entry.count += 1
      if (entry.lengths.length < MAX_LENGTHS_PER_RULE) entry.lengths.push(taken.end - m.index)
      hits += 1
      out.push(text.slice(done, m.index), taken.text)
      done = after = taken.end
    }
    if (done > 0) text = out.join("") + text.slice(done)
  }
  return { text: hits > 0 ? text : input, hits, rules }
}

/**
 * A string that sits under `key` in a structured result ({password: "…"}):
 * the same questions the key/value rule asks of `"password": "…"` in text. If the name says nothing, `redactText` scans the value.
 */
function redactField(key: string, value: string, redactText: (value: string) => RedactResult): RedactResult {
  key = key.slice(-MAX_KEY) // the end of a name says what it is: module.….credentials.password
  value = withoutCodes(value)
  const one = (name: string, text: string): RedactResult => ({ text, hits: 1, rules: { [name]: { count: 1, lengths: [value.length] } } })
  if (/^(?:proxy-)?authorization$/i.test(key)) {
    const basic = /^(Basic\s{1,8})([A-Za-z0-9+/=_-]{8,4096})\s*$/i.exec(value)
    if (basic && isMixed(basic[2])) return one("basic-auth", `${basic[1]}***`)
  }
  const kind = secretKey(key)
  if (kind && !value.includes("-----BEGIN ")) {
    const given = kind.upper && !/\s/.test(value.slice(0, CLASSIFY_CHARS))
    if (given ? isGivenSecret(value) : looksSecret(value, kind.password, true, false)) return one("password-kv", "***")
  }
  return redactText(value)
}

/** The key a field's value belongs to: for {name: "DB_PASSWORD", value: "…"} the name, for {password: {value: "…"}} the key around it. */
function fieldKey(record: Record<string, unknown>, field: string, around: string): string {
  if (!/^value$/i.test(field)) return field
  for (const label of [record.name, record.Name, record.key, record.Key, around]) {
    if (typeof label === "string" && secretKey(label.slice(-MAX_KEY))) return label
  }
  return field
}

type ScanState = {
  budget: number // characters left to scan for this tool result
  nodes: number // JSON nodes left to visit
  truncated: boolean
  hits: number // raw matches across every scanned string (redact-mode trigger)
  // Per source group ("content" = content / content[], "output", "error").
  // The runtime usually carries the same text in content AND output, so the
  // logged per-rule count is the MAX over groups, not the sum (see finalRules).
  groups: Record<string, RuleHits>
  where: Set<string>
  /** The last text scanned: `output` mostly repeats `content`, which then costs a comparison instead of a scan. */
  last?: { text: string; result: RedactResult }
}

const DEFAULT_SCAN_BYTES = 262_144
const DEFAULT_EVENT_BUDGET = 1_048_576
const MAX_DEPTH = 8
const MAX_NODES = 10_000
const MAX_LOG_BYTES = 50 * 1024 * 1024

const groupOf = (where: string) => (where.startsWith("content") ? "content" : where)

function merge(state: ScanState, where: string, found: RuleHits) {
  const group = (state.groups[groupOf(where)] ??= {})
  for (const [name, entry] of Object.entries(found)) {
    const into = (group[name] ??= { count: 0, lengths: [] })
    into.count += entry.count
    for (const length of entry.lengths) {
      if (into.lengths.length < MAX_LENGTHS_PER_RULE) into.lengths.push(length)
    }
    state.hits += entry.count
  }
}

/** Per rule: the group with the highest count wins (content vs output mirror). */
export function finalRules(groups: Record<string, RuleHits>): { hits: number; rules: RuleHits } {
  const rules: RuleHits = {}
  for (const group of Object.values(groups)) {
    for (const [name, entry] of Object.entries(group)) {
      if (!rules[name] || entry.count > rules[name].count) rules[name] = entry
    }
  }
  const hits = Object.values(rules).reduce((sum, entry) => sum + entry.count, 0)
  return { hits, rules }
}

/**
 * Scan one string within the budgets. Returns the masked string (prefix masked,
 * unscanned tail appended unchanged) — only used in redact mode.
 */
function scanString(text: string, where: string, state: ScanState, scanBytes: number, key = ""): string {
  if (state.budget <= 0) {
    if (text.length > 0) state.truncated = true
    return text
  }
  const limit = Math.min(scanBytes, state.budget)
  const head = text.length > limit ? text.slice(0, limit) : text
  if (head.length < text.length) state.truncated = true
  state.budget -= head.length
  const result = redactField(key, head, (value) => {
    if (state.last?.text !== value) state.last = { text: value, result: redact(value) }
    return state.last.result
  })
  if (result.hits === 0) return text
  merge(state, where, result.rules)
  state.where.add(where)
  return head.length < text.length ? result.text + text.slice(head.length) : result.text
}

/** Report mode: read-only traversal. Never builds or assigns anything on the input. `key`: the field the value sits under, also through a list. */
function scanValue(value: unknown, where: string, depth: number, state: ScanState, scanBytes: number, key = "") {
  if (state.nodes <= 0 || state.budget <= 0) {
    state.truncated = true
    return
  }
  state.nodes -= 1
  if (typeof value === "string") {
    scanString(value, where, state, scanBytes, key)
    return
  }
  if (value === null || typeof value !== "object" || depth <= 0) return
  if (Array.isArray(value)) {
    for (const item of value) scanValue(item, where, depth - 1, state, scanBytes, key)
    return
  }
  for (const name of Object.keys(value)) {
    const record = value as Record<string, unknown>
    scanValue(record[name], where, depth - 1, state, scanBytes, fieldKey(record, name, key))
  }
}

/** Redact mode: returns a rewritten copy; input is not mutated. */
function rewriteValue(value: unknown, where: string, depth: number, state: ScanState, scanBytes: number, key = ""): unknown {
  if (state.nodes <= 0 || state.budget <= 0) {
    state.truncated = true
    return value
  }
  state.nodes -= 1
  if (typeof value === "string") return scanString(value, where, state, scanBytes, key)
  if (value === null || typeof value !== "object" || depth <= 0) return value
  if (Array.isArray(value)) return value.map((item) => rewriteValue(item, where, depth - 1, state, scanBytes, key))
  const out: Record<string, unknown> = {}
  for (const name of Object.keys(value)) {
    const record = value as Record<string, unknown>
    out[name] = rewriteValue(record[name], where, depth - 1, state, scanBytes, fieldKey(record, name, key))
  }
  return out
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

export function createHook(options: Options = {}) {
  const mode: "report" | "redact" = options.mode === "redact" ? "redact" : "report"
  const logPath: string =
    typeof options.log === "string" && options.log.length > 0
      ? options.log
      : `${process.env.HOME ?? "/tmp"}/.local/share/opencode/opencode-agency-kit/output-redactor.jsonl`
  const offPath = `${logPath}.off`
  const scanBytes = positive(options.scan_bytes, DEFAULT_SCAN_BYTES)
  const eventBudget = positive(options.event_budget, DEFAULT_EVENT_BUDGET)
  const trace = options.trace === true

  let offCheckedAt = 0
  let off = false
  const isOff = () => {
    const now = Date.now()
    if (now - offCheckedAt > 2_000) {
      offCheckedAt = now
      try {
        off = existsSync(offPath)
      } catch {
        off = false
      }
    }
    return off
  }

  let logDirReady = false
  const write = (record: Record<string, unknown>) => {
    try {
      try {
        if (statSync(logPath).size > MAX_LOG_BYTES) return
      } catch {
        // missing file: first write creates it
      }
      if (!logDirReady) {
        mkdirSync(dirname(logPath), { recursive: true })
        logDirReady = true
      }
      appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, { mode: 0o600 })
    } catch {
      // logging must never break a session
    }
  }

  const hook = (event: HookEvent) => {
    try {
      if (isOff()) return
      const started = performance.now()
      const state: ScanState = {
        budget: eventBudget,
        nodes: MAX_NODES,
        truncated: false,
        hits: 0,
        groups: {},
        where: new Set(),
      }
      const status = event?.status
      if (status === "completed") {
        const current = event.result
        if (current && typeof current === "object") {
          if (mode === "report") {
            const content = current.content
            if (typeof content === "string") scanString(content, "content", state, scanBytes)
            else if (Array.isArray(content)) {
              for (const part of content) {
                const candidate = part as TextPart
                if (candidate && candidate.type === "text" && typeof candidate.text === "string") {
                  scanString(candidate.text, "content[]", state, scanBytes)
                }
              }
            }
            scanValue(current.output, "output", MAX_DEPTH, state, scanBytes)
          } else {
            const content = current.content
            let nextContent: unknown = content
            if (typeof content === "string") nextContent = scanString(content, "content", state, scanBytes)
            else if (Array.isArray(content)) {
              nextContent = content.map((part: unknown) => {
                const candidate = part as TextPart
                return candidate && candidate.type === "text" && typeof candidate.text === "string"
                  ? { ...candidate, text: scanString(candidate.text, "content[]", state, scanBytes) }
                  : part
              })
            }
            const nextOutput = rewriteValue(current.output, "output", MAX_DEPTH, state, scanBytes)
            if (state.hits > 0) event.result = { ...current, content: nextContent, output: nextOutput }
          }
        }
      } else if (status === "error") {
        const message = event.error?.message
        if (typeof message === "string") {
          const masked = scanString(message, "error", state, scanBytes)
          if (mode === "redact" && state.hits > 0 && event.error) event.error = { ...event.error, message: masked }
        }
      }
      if (state.hits > 0 || trace) {
        const final = finalRules(state.groups)
        write({
          mode,
          action: state.hits > 0 ? (mode === "redact" ? "redacted" : "would-redact") : "trace",
          session: String(event?.sessionID ?? ""),
          tool: String(event?.tool ?? ""),
          status: String(status ?? ""),
          where: [...state.where],
          hits: final.hits,
          rules: final.rules,
          scanned: eventBudget - state.budget,
          truncated: state.truncated,
          ms: Math.round((performance.now() - started) * 1000) / 1000,
        })
      }
    } catch (error) {
      // A hook that throws can kill the session's drain — never let that happen.
      write({ mode, action: "hook-error", error: String((error as Error)?.name ?? "Error") })
    }
  }

  return { hook, mode, logPath, offPath, scanBytes, eventBudget }
}

export default {
  id: "ens-bilgi.output-redactor",
  // No cleanup return: the runtime disposes a plugin's hook registrations when it unloads/reloads it.
  async setup(ctx: PluginContext) {
    try {
      const { hook } = createHook(ctx?.options ?? {})
      await ctx?.tool?.hook?.("execute.after", hook)
    } catch {
      // Registration failure leaves the service without the hook, never broken.
    }
  },
}
