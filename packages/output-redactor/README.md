# output-redactor — credential-shaped strings in tool results

A V2 server plugin for the shared OpenCode service. It inspects every **tool result** after the tool ran and before the result is stored and sent to the model provider, looking for credential-shaped strings — a connection string with a password in it, or a dump of a process environment, entering a transcript is the leak this is aimed at.

**Report-only by default.** In the default `report` mode it changes nothing: it never touches the result, and only appends one JSONL line per tool call that *would* have been masked. Run it that way first, look at what it finds, and only then switch to `redact` mode.

## What it looks for

By shape, or by the name in front of a value:

- PEM private-key blocks (`-----BEGIN … PRIVATE KEY-----` … `-----END …-----`, body length-bounded).
- A bare 40-character base64-ish secret with a digit in it, right after an `aws_secret…` label.
- Key/value pairs whose key names a secret: it ends in `password`, `passwd`, `passphrase`, `secret` or `token`, in `api`/`access`/`private`/`encryption`/`account`/`secret`/`signing` + `key`, or in `pass`/`pwd` after an owner such as `DB_`, `SMTP_` or `USER_`; `_BASE`, `_PROD`, `_2` and the like may follow. Case and style do not matter (`authToken`, `AUTH_TOKEN`, `auth-token`). Paging and cancel tokens (`nextPageToken`) do not count. The name alone is not enough; one of these must hold as well:
  - The surroundings mark the value as given: an `UPPER_CASE=` line as in an env dump, `--flag=value`, a URL query, a connection string (`host=… password=…`, `Server=…;Password=…`), an upper-case JSON key, or an `UPPER_CASE_PASSWORD: value` line as in a compose file. Then almost any value is masked, a plain word too.
  - Anywhere else (YAML, JSON, source code) the value itself must look random enough: digits mixed with letters (most such values pass, not all, see below), a long run of letters, or, for passwords, one of `!@#$%^&*` right after a letter, or six and more digits. Accented Latin letters (`ç`, `Ş`, `ü`) count as letters.

  Only the value is masked; key, separator and quotes stay. In a structured result (`{password: "…"}`) the field name is the key. Name and value may also stand in fields of their own, in text and in structured results: `{"name":"DB_PASSWORD","value":"…"}`, the same pair in YAML or as XML attributes, and `{password:{value:"…"}}`. In a URL with a host behind an `@` the user name is not read as such a key (`https://x-access-token:…@host`): only the password is masked and the host stays.
- URLs with a password: `scheme://user:pass@host`, also with an empty user, a template in place of the scheme (`${PROTO}://…`), and database URLs with a driver (`postgresql+asyncpg://`). The password may contain `/` and `@`: it ends at the first `@` with a full host behind it (a dot, a port or `localhost`), else at the last `@`.
- `Authorization: Basic …` and `Bearer …` values, in upper or lower case.
- The common API-key/token prefixes: Anthropic and OpenAI keys, Stripe keys (`sk_live_`, `sk_test_`, `rk_…`, `whsec_…`), GitHub personal access tokens and tokens, GitLab tokens (`glpat-…`), npm tokens (`npm_` plus 36 alphanumeric characters), Slack tokens (`xox…` and `xapp-…`), AWS key ids (`AKIA…` / `ASIA…`, 20 characters), Google API keys, and JWT-shaped strings.

**Escapes and colour codes.** A token, an address or a key is also found when an escape of printed JSON or source code touches it (`\n`, `\r`, `\t`, `\u0026`, `\u001b[31m`). Real terminal colour codes in front of a secret, behind it or inside it (`grep --color`) do not hide it: the text is read without them. In redact mode a text with a hit therefore comes back without its colours; a text without a hit is not touched.

Stand-ins are neither counted nor masked, in key/value and URL-password positions: empty values, `***`, `$VAR`, `${VAR}`, `{{…}}`, `<…>`, `your-…`, `null`, `true`, and words such as `password` or `secret` themselves.

**False positives.** Where a value could be a secret or ordinary text, the text is left alone, because a masked value in the middle of source code does harm of its own. Code such as `password = getPassword()` or `token: string` is not touched. What is still hit: example passwords and URLs in docs and tests, badge tokens in a README, sample JWTs, and now and then plain code whose value mixes letters and digits like a secret, such as `password = 0x0000` or `private_key: PKCS7PrivateKeyTypes`. In redact mode the agent then reads `***` in that place. We counted 175 hits in about 45,400 files (206 MB) of published JavaScript and Python packages, in 117 of the files: 107 key/value pairs, 36 URLs, 16 key blocks and 16 tokens. Your own work differs, so look at report mode first.

## What it does not catch

- **Unlabelled random strings.** A secret with no recognised shape and no secret name in front of it is not seen.
- **Passwords that are plain words, outside the marked places above.** `"password": "swordfish"` and `password: swordfish` stay, and so does a passphrase made of words. So do values of fewer than six characters, and the words `password`, `secret` and `token` as a value anywhere.
- **Other values that do not look random enough**, outside the marked places. Without a digit: a random token that happens to have none (`xK+qLmWz/RtYbNcd`), and a password without one unless one of `!@#$%^&*` follows a letter or it is a long run of letters. For random base64 of 32 characters in quotes that is about 1 in 250, for 16 characters about 1 in 14. A few values with a digit are missed too, when they read as a name with a number (`sKTnv2WWtugB`) or as dotted code. With symbols under a token name about 1 in 5 of 16 characters stays; unquoted in YAML, most values with many symbols do.
- **Numbers** under a key that is not a password (`token: 123456`).
- **The rest of an unquoted value with spaces.** `DB_PASSPHRASE=two words` loses only its first word; in quotes the whole value goes.
- **Unquoted values that read as code**, outside the marked places: with brackets in them, starting with `/` or one of `! @ & | > = + , : ; -`, or with two operator characters in a row (`&&`, `??`). In quotes they count like any other value.
- **Values that read as a path or an address**, also in quotes: `/run/secrets/db1`, `https://…`.
- **Values with template or mask signs in them:** `${`, `$(`, `{{`, `#{`, `%(` or `***` anywhere in the value makes it a stand-in, even on an env line (`DB_PASSWORD=ab12%(cd34ef`).
- **A plain word behind a quote that never closes** on its line, even on an env line (`DB_PASSWORD="swordfish`), as in cut-off output.
- **Passwords in other scripts** than Latin (Cyrillic, Greek, Chinese, …), outside the marked places.
- **Name and value in separate fields, in other forms than above.** In text the value must follow the name directly: with another field between them, or the value first, it is missed. Structured results do not have this limit. The field must be called `value`, the other one `name` or `key`.
- **A flag with a space** (`--password value`, `-p value`) and **XML elements** (`<password>…</password>`).
- **Some URL passwords:** one with quotes, commas, brackets or angle brackets in it is missed. One made of one to five digits and then `/`, `?` or `#` is read as a port. One that itself contains `@` and a full host name is masked only up to there.
- **A cut-off address**, `https://user:pass` without the `@`, unless the user's name is itself a token name (`x-access-token`).
- **An address with escaped slashes**, as PHP writes JSON: `https:\/\/user:pass@host`.
- **A token with a letter, a digit or `_` directly in front of it**, also where that is the end of another encoding: `%0A`, `%3D`, `\f`, `\x0a`.
- **Colour codes written out as text** (`\u001b[31m`) inside a token of a known shape, between a key and its `=` or `:` (`\u001b[36mpassword\u001b[0m=k9…`), or inside a value right before a symbol (the rest of the value stays).
- **Codes that move the cursor, and terminal links**, inside any value, or as the only thing between name and value (`name<ESC>[2Cvalue`).
- **An `AKIA…` or `npm_…` token followed by a real colour code and then, without a space, by a letter or a digit.** Read without the code, the token has no end.
- **A coloured word diff that shows a replaced key.** The old and the new name are read as one (`tokenapi_key=…`).
- **Lines inside a JSON string, in part.** An env line there is read like a real one (`"A=1\nDB_PASSWORD=swordfish"`), but not a YAML line with a plain word or a word with a single digit (`"\nDB_PASSWORD: swordfish"`), nor a plain word in bare quotes (`'A=1\nDB_PASSWORD="swordfish"'`), because such a quote may just as well end the string.
- **A header repeated as its own value:** `Authorization: Basic Authorization: Basic …`.
- **`file:password:value`**, as `grep` prints a line `password:value`.
- **A key name over 128 characters** in text. In structured results the last 128 characters of a name are read (`module.….credentials.password`).
- **A token cut in two by the scan limit** (`scan_bytes`).
- **Cut-off key blocks.** A PEM block without its `END` line, or with a body over 8,192 characters, is not masked as a block.
- **Encoded or split values.** A value that is base64- or hex-encoded, or split across strings or chunks, so the secret itself never appears in one scanned string.
- **Tool inputs.** Only tool results are inspected (after the tool ran); the inputs/call arguments themselves are not scanned.
- **`result.metadata`.** That field is not walked.
- **Object keys.** Only values are scanned; a secret used as a JSON object key is not scanned.

## The log

One line per tool call with at least one hit: timestamp, mode, action, session id, tool, status, where the hit was (`content`, `output`, `error`), hit counts per rule with match lengths, characters scanned, whether scanning was truncated, and hook time. **No matched text, no prefix, no context** — rule name, count and match length only. When the same text arrives in both `content` and `output` (the usual runtime shape), the per-rule count is the maximum over the two, not the sum.

The log is a JSONL file (mode 0600); writing stops above 50 MB. Default path `~/.local/share/opencode/opencode-agency-kit/output-redactor.jsonl`. A summary is a few lines of `jq` over that file — counts per rule are the interesting part.

## Safety contract

- **Fail-open.** The whole hook is in try/catch; an unexpected event shape, a throwing getter, or an unwritable log leaves the result untouched and the hook returns normally.
- **Report mode is read-only.** Tests deep-compare the event before and after, and check that `result`, `content`, `output` and `error` keep their identity.
- **Bounded work.** The hook runs synchronously, so the scan has to take linear time. A repetition in a pattern is bounded, or works on a piece of bounded length, or can start only at the beginning of a run; what is read beyond a pattern is bounded or remembered. At most `scan_bytes` characters per string (default 256 KiB) and `event_budget` per tool result (default 1 MiB) are scanned; JSON output is walked at most 8 levels deep and 10,000 nodes. Anything past the character or node budget is flagged `truncated` in the log rather than scanned. Field names are not part of the budget; of a long one only the last 128 characters are read.
- **Time**, measured on an Apple M5 Pro with Bun, for the whole hook on library source code, `content` and `output` alike, median: 0.01 ms for 1 KB, 0.7 ms for 50 KB, 4 ms for 1 MB (of which the default limits scan 256 KiB, twice). Where `output` differs from `content` it takes about twice as long. The worst input we know, four different 256 KiB parts of text made to be slow, takes about 0.5 s with the default limits; lower `event_budget` if that is too much. The tests time up to 1 MB of hostile input in 62 shapes, endless runs behind a key, pairs of keys that take turns, and long field names.
- **Kill switch.** If the file `<log>.off` exists, the hook does nothing (checked at most every 2 s). Create it to silence the plugin without touching configuration; delete it to resume.

## Install and options

```jsonc
{ "package": "/path/to/opencode-agency-kit/packages/output-redactor",
  "options": { "mode": "report",
               "log": "/path/to/logs/output-redactor.jsonl",
               "scan_bytes": 262144, "event_budget": 1048576,
               "trace": false } }
```

- `mode` — `"report"` (default) or `"redact"`. Redact rewrites string content, text parts and JSON output strings, and error messages; for strings over `scan_bytes` only the scanned head is masked, so read the log's `truncated` flag before trusting it.
- `log` — an absolute path; `~` is not expanded here. A missing folder is created when the plugin loads.
- `trace` — also log zero-hit calls (timing checks only).

Plugin file and configuration edits hot-reload; no service restart is needed. To switch off, remove the registration entry (or use the kill switch above).

A note on why redaction can work at all: the runtime reads the tool result back from the `execute.after` hook event after the hook runs, so reassigning `event.result` in the hook changes what is stored. That is the documented hook shape; if a future runtime stops reading it back, redact mode degrades to report mode plus a log line. The tests exercise this with mock `execute.after` events only — they assert what the hook does to those mock events, not just the log — and do not verify the behaviour against a live runtime.

## Tests

```sh
bun test test
```

Fake credential-shaped values only, built by concatenation so no credential-shaped literal sits in the source. Nothing here is a real credential. The tests delete the temporary folders they make.
