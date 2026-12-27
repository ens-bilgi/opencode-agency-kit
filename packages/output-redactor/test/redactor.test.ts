// Run from this package directory: bun test test
// Fake values only, built by concatenation so no credential-shaped
// literal sits in the source. Nothing here is a real credential.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import plugin, { createHook, redact, RULE_NAMES } from "../index.ts"

const FAKE = {
  pg: "postgres" + "ql://u:" + "FAKE" + "PASS123@h.example/d",
  pgAlchemy: "postgres" + "ql+psycopg://appuser:" + "FAKE" + "PASS456@db.example:5432/x",
  pgWhole: "postgres" + "ql://u:" + "FAKE" + "PASS9/@zz" + "@h.example/db",
  redis: "redis" + "://default:" + "FAKE" + "PASS789@cache.example:6379",
  redisEmpty: "redis" + "://:" + "FAKE" + "PASS000@cache.example:6379",
  conninfo: "host=h.example pass" + "word=" + "FAKE" + "PASS321 dbname=d",
  openai: "sk-" + "FAKE" + "0".repeat(28),
  anthropic: "sk" + "-ant-" + "FAKE" + "0".repeat(24),
  stripe: "sk" + "_live_" + "FAKE" + "0".repeat(24),
  stripeWhsec: "wh" + "sec_" + "FAKE" + "0".repeat(24),
  ghp: "gh" + "p_" + "FAKE" + "0".repeat(28),
  ghpat: "github_" + "pat_" + "FAKE" + "0".repeat(28),
  gitlab: "gl" + "pat-" + "FAKE" + "0".repeat(20),
  npm: "npm" + "_" + "FAKE" + "0".repeat(32),
  slack: "xox" + "b-" + "FAKE" + "0".repeat(12),
  slackXapp: "xa" + "pp-" + "FAKE" + "0".repeat(20),
  aws: "AK" + "IA" + "FAKE" + "0".repeat(12),
  awsAs: "AS" + "IA" + "FAKE" + "0".repeat(12),
  awsSecret: "aws_" + "secret_access_" + "key: " + "FAKE" + "0".repeat(36),
  google: "AI" + "za" + "FAKE" + "0".repeat(31),
  bearer: "Authorization: Bearer " + "FAKE" + "tokenFAKEtokenFAKE",
  basic: "Authorization: Basic " + "FAKE" + "base64tokenFAKE123",
  jwt: "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJ" + "zdWIiOiJmYWtlIn0" + "." + "FAKE" + "signatureFAKE",
  pem:
    "-----BEGIN " +
    "PRIVATE KEY-----\n" +
    "FAKE" +
    "0".repeat(48) +
    "\n-----END " +
    "PRIVATE KEY-----",
}
// substrings that must never appear in any log line or redacted text
const SECRET_BITS = [
  "FAKE" + "PASS123",
  "FAKE" + "PASS456",
  "FAKE" + "PASS789",
  "FAKE" + "PASS000",
  "FAKE" + "PASS321",
  "FAKE" + "PASS9/@zz",
  "FAKE" + "0".repeat(12),
  "FAKE" + "tokenFAKE",
  "FAKE" + "base64token",
  "FAKE" + "signatureFAKE",
  "eyJ" + "zdWIiOiJmYWtlIn0",
]

// Piece-built building blocks for the added cases below, so no
// credential-shaped literal sits in this source file.
const PW = "FAKE" + "PWSECRET999"
const KEY = {
  password: "pass" + "word",
  passwd: "pass" + "wd",
  dbPassword: "DB_" + "PASSWORD",
  apiKey: "api" + "_key",
  accessKey: "access" + "_key",
  authToken: "auth" + "Token",
  secret: "sec" + "ret",
  token: "tok" + "en",
}

const tmpDirs: string[] = []
const tmpLog = () => {
  const dir = mkdtempSync(join(tmpdir(), "redactor-test-"))
  tmpDirs.push(dir)
  return join(dir, "log.jsonl")
}
// Runs after failed tests too. Only folders made here, by their full path.
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})
const readLog = (path: string) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

const allFake = Object.values(FAKE).join("\n")

/** Processor time of this process: on a busy machine, waiting for a turn does not count. */
const cpuMs = () => {
  const { user, system } = process.cpuUsage()
  return (user + system) / 1000
}

describe("redact()", () => {
  test("masks every fake credential shape", () => {
    const result = redact(allFake)
    for (const bit of SECRET_BITS) expect(result.text).not.toContain(bit)
    expect(Object.keys(result.rules).sort()).toEqual(
      [
        "anthropic-key",
        "aws-key-id",
        "aws-secret",
        "basic-auth",
        "bearer",
        "credential-pair",
        "github-pat",
        "github-token",
        "gitlab-token",
        "google-api-key",
        "jwt",
        "npm-token",
        "openai-key",
        "password-kv",
        "pem-private-key",
        "postgres-url",
        "slack-token",
        "slack-xapp-token",
        "stripe-key",
      ].sort(),
    )
  })

  test("a postgres URL counts once (no double count by credential-pair)", () => {
    const result = redact(FAKE.pg)
    expect(result.hits).toBe(1)
    expect(result.rules["postgres-url"]?.count).toBe(1)
    expect(result.rules["credential-pair"]).toBeUndefined()
    expect(result.text).toBe("postgres" + "ql://u:" + "***" + "@h.example/d")
  })

  test("benign text is untouched", () => {
    const benign = [
      "https://example.com/path?q=1",
      "git@github.com:org/repo.git",
      "ssh://git@host/repo",
      "sk" + "-short",
      "the pass" + "word field is required",
      "Bearer short",
      '{"url":"https://api.example.com/v1","ok":true}',
    ].join("\n")
    const result = redact(benign)
    expect(result.hits).toBe(0)
    expect(result.text).toBe(benign)
  })

  test("masks secret key/value pairs (env, YAML, JSON) keeping the key", () => {
    const forms = [
      `${KEY.dbPassword}=${PW}`,
      `${KEY.password}: ${PW}`,
      `"${KEY.password}": "${PW}"`,
      `${KEY.authToken}=${PW}`,
      `${KEY.apiKey}='${PW}'`,
      `${KEY.accessKey}: ${PW}`,
      `${KEY.passwd}=${PW}`,
      `${KEY.secret}=${PW}`,
      `${KEY.token}: ${PW}`,
    ]
    for (const form of forms) {
      const result = redact(form)
      expect(result.text).not.toContain(PW)
      expect(result.text).toContain("***")
      expect(result.hits).toBe(1)
      expect(result.rules["password-kv"]?.count).toBe(1)
    }
    expect(redact(forms[2]).text).toBe(`"${KEY.password}": "***"`)
    expect(redact(forms[4]).text).toBe(`${KEY.apiKey}='***'`)
  })

  test("placeholders and empty secret values are neither counted nor masked", () => {
    const dollar = "$"
    const values = ["", '""', "***", `${dollar}MY_PW`, `${dollar}{MY_PW}`, "<" + "your-" + KEY.password + ">"]
    for (const value of values) {
      const input = `${KEY.password}=${value}`
      const result = redact(input)
      expect(result.hits).toBe(0)
      expect(result.text).toBe(input)
    }
    const angle = "<" + "your-" + KEY.password + ">"
    const jsonInput = `"${KEY.password}": "${angle}"`
    const jsonResult = redact(jsonInput)
    expect(jsonResult.hits).toBe(0)
    expect(jsonResult.text).toBe(jsonInput)
    const scheme = "custom" + "://"
    const urlInputs = [
      scheme + "user:" + "***" + "@h.example/db",
      scheme + "user:" + "@h.example/db",
      scheme + "user:" + "<" + "pw" + ">" + "@h.example/db",
      scheme + "user:" + "$" + "{MY_PW}" + "@h.example/db",
      scheme + "user:" + "$" + "MY_PW" + "@h.example/db",
    ]
    for (const input of urlInputs) {
      const result = redact(input)
      expect(result.hits).toBe(0)
      expect(result.text).toBe(input)
    }
  })

  test("URL passwords containing @ and / are masked whole, empty-user too", () => {
    const whole = "postgres" + "ql://u:" + "FAKE" + "PASS9/@zz" + "@h.example/db"
    const result = redact(whole)
    expect(result.hits).toBe(1)
    expect(result.rules["postgres-url"]?.count).toBe(1)
    expect(result.text).toBe("postgres" + "ql://u:" + "***" + "@h.example/db")
    expect(result.text).not.toContain("PASS9")
    expect(result.text).not.toContain("@zz")
    const atOnly = "postgres" + "ql://u:" + "FAKE" + "PASS@zz" + "@h.example/db"
    expect(redact(atOnly).text).toBe("postgres" + "ql://u:" + "***" + "@h.example/db")
    const emptyUser = "redis" + "://:" + "FAKE" + "PASS000" + "@cache.example:6379"
    const emptyResult = redact(emptyUser)
    expect(emptyResult.rules["credential-pair"]?.count).toBe(1)
    expect(emptyResult.text).toBe("redis" + "://:" + "***" + "@cache.example:6379")
  })

  test("masks stripe, gitlab, npm, xapp, aws-id variants and basic auth", () => {
    const forms: Array<[string, string]> = [
      ["rk" + "_test_" + "FAKE" + "0".repeat(24), "stripe-key"],
      ["sk" + "_test_" + "FAKE" + "0".repeat(24), "stripe-key"],
      ["wh" + "sec_" + "FAKE" + "0".repeat(24), "stripe-key"],
      ["gl" + "pat-" + "FAKE" + "0".repeat(24), "gitlab-token"],
      ["npm" + "_" + "FAKE" + "0".repeat(32), "npm-token"],
      ["xa" + "pp-" + "FAKE" + "0".repeat(24), "slack-xapp-token"],
      ["AS" + "IA" + "FAKE" + "0".repeat(12), "aws-key-id"],
      ["Authorization: Basic " + "FAKE" + "base64tokenFAKE123", "basic-auth"],
    ]
    for (const [input, rule] of forms) {
      const result = redact(input)
      expect(result.text).not.toContain("FAKE" + "0".repeat(12))
      expect(result.text).not.toContain("FAKE" + "base64token")
      expect(result.rules[rule]?.count).toBe(1)
    }
    expect(redact("npm" + "_" + "FAKE" + "0".repeat(31)).hits).toBe(0)
  })

  test("masks a bare aws secret after its label; other lengths go through the kv rule", () => {
    const bare = "aws_" + "secret " + "FAKE" + "0".repeat(36)
    const bareResult = redact(bare)
    expect(bareResult.rules["aws-secret"]?.count).toBe(1)
    expect(bareResult.text).not.toContain("FAKE" + "0".repeat(12))
    const short = "aws_" + "secret_access_" + "key=" + "FAKE" + "0".repeat(20)
    const shortResult = redact(short)
    expect(shortResult.rules["aws-secret"]).toBeUndefined()
    expect(shortResult.rules["password-kv"]?.count).toBe(1)
    expect(shortResult.text).not.toContain("FAKE" + "0".repeat(12))
  })

  test("masks a PEM private key block keeping its headers; unterminated is untouched", () => {
    const input =
      "-----BEGIN " + "RSA PRIVATE KEY-----\n" + "FAKE" + "0".repeat(48) + "\n-----END " + "RSA PRIVATE KEY-----"
    const result = redact(input)
    expect(result.rules["pem-private-key"]?.count).toBe(1)
    expect(result.text).not.toContain("FAKE" + "0".repeat(12))
    expect(result.text).toBe("-----BEGIN " + "RSA PRIVATE KEY-----\n***\n-----END " + "RSA PRIVATE KEY-----")
    const unterminated = "-----BEGIN " + "PRIVATE KEY-----\n" + "FAKE" + "0".repeat(48)
    expect(redact(unterminated).hits).toBe(0)
  })

  test("linear time on adversarial inputs", () => {
    const mk = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n)
    // Sized so that a pattern without its bound, or a search that starts over
    // at every key, takes far longer than the limit, also on a fast machine.
    // The ones that fail soonest come first.
    const inputs = [
      mk("abcdefghij.", 524_288),
      mk("eyJ" + "aaaaaaaaa.", 524_288),
      mk("x://a:", 262_144),
      mk("pass" + "word=", 1_310_720),
      mk("a.", 262_144),
      mk("sk-", 262_144),
      mk("Bearer ", 262_144),
      mk("AI" + "za", 262_144),
    ]
    for (const input of inputs) {
      const started = cpuMs()
      redact(input)
      expect(cpuMs() - started).toBeLessThan(3_000)
    }
  }, 30_000)
})

/** `text` comes back as it was. */
const untouched = (text: string) => expect({ hits: redact(text).hits, text: redact(text).text }).toEqual({ hits: 0, text })
/** `secret` is gone from `text`, everything around it is still there. */
const masked = (before: string, secret: string, after = "") => {
  const result = redact(before + secret + after)
  expect(result.text).toBe(`${before}***${after}`)
  expect(result.hits).toBe(1)
}

describe("ordinary text stays as it is", () => {
  test("an address with a port and an @ later on is not a password", () => {
    untouched("http://localhost:5173/@vite/client")
    untouched('{"url":"http://localhost:3000","items":[1,2,3],"mail":"a@b.example"}')
    for (const next of ["/", "?x=", "#", '","m":"', ",", "'", ")", ">", "]", "\\n"]) untouched(`http://localhost:3000${next}a@b.example`)
    untouched("[page](http://localhost:3000)a@b.example")
    untouched("https://x.example/a/b@1.2.3 ssh://git@h.example:22/x@y")
  })

  test("a masked address keeps everything behind its host", () => {
    const url = "https" + "://u:"
    masked(url, PW, "@h.example/@scope/pkg?mail=a@b.example")
    masked(`{"url":"${url}`, PW, '@h.example","items":[1,2],"mail":"a@b.example"}')
    masked(`http://localhost:3000/x?next=${url}`, PW, "@h.example/")
    const two = redact(`${url}${PW}@h.example/?b=${url}${PW}@i.example`)
    expect([two.hits, two.text.includes(PW)]).toEqual([2, false])
  })

  const word = KEY.password
  const lines = [
    `${word}: see the wiki`, `${word}: string;`, `${word}?: string`, `const ${word} = get` + "Password()", `${word} = read(2)`, `${word}: process.env.DB_PW2`,
    `connect(user=user, ${word}=${word})`, `"${word}": "Your new ${word}"`, `"${word}": "At least 8 characters"`, `${word}:\n  min: 8`, `<input type="${word}" name="${word}" />`,
    `max_${KEY.token}s: 4096`, `"total_${KEY.token}s":1523`, `${KEY.token}izer: cl100k`, `${KEY.token}: string`, `${KEY.token}: Uint8Array`, `${KEY.token}: 1523`, `${KEY.token} == "abc123def"`, `const ${KEY.token} = await next()`,
    `this.${KEY.token} = ${KEY.token}s[0]`, `${KEY.token}: "access_${KEY.token}_v2"`, `"next_page_${KEY.token}": "abc123def456"`, `(${KEY.token}) => ${KEY.token}.value2`, `x.${KEY.token}=function(a,b){return a}`,
    `"${word}": "Wrong ${word}!"`, `"${word}": "Şifre hatalı!"`, `"${word}": "En az 8 karakter"`, `"${word}": "密码长度至少为8位"`, `"${word}": "/run/${KEY.secret}s/db1"`, `${KEY.token}: "/api/v1/oauth2/${KEY.token}"`, `"${KEY.token}": "https://h.example/a1b2c3d4e5"`,
    `{"name":"${word}","value":"string"}`, `<input name="${word}" value="">`, `{"name":"color","value":"abc123def456"}`, `{ name: "${word}", value: form.${word} }`, `${word}: { value: string }`, "- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef: abc123def", `{"key":"${KEY.token}","type":"x"}`,
    `Secre${"tary"}: John`, `${KEY.secret}s: inherit`, `${KEY.secret}: base64url`, `arn:aws:x:eu-1:123:${KEY.secret}:Name-6Random`, `GITHUB_TOKEN: \${{ ${KEY.secret}s.GITHUB_TOKEN }}`,
    'TOKEN="$(cat f)"', "TOKEN=$1", "USE_TOKEN=1", "ENABLE_PASSWORD=yes", "PASS=12 FAIL=0", "tests_pass: 120000", "PWD=/example/x1", "publicKey: abc123def456", "key: abc123def456",
    "sk-learn-compatible-estimators-v2", "Bearer authentication-required", "Authorization: Basic authentication", "https://REDACTED:REDACTED@h.example/",
  ]
  for (const line of lines) test(line.replaceAll("\n", "\\n"), () => untouched(line))

  test("a stray quote does not swallow the lines below it", () => {
    const text = `TOKEN="a\nnext line 1\nnext line 2 "x"`
    expect(redact(text).text).toContain("\nnext line 1\nnext line 2")
  })
})

describe("the whole value goes, nothing else", () => {
  test("env lines", () => {
    masked(`${KEY.dbPassword}=`, "ab;rest")
    masked(`export ${KEY.dbPassword}="`, "ab;the rest", '"')
    masked(`A=1\n${KEY.dbPassword}=`, "sword" + "fish", "\nB=2")
    for (const key of ["DB_" + "PASS", "PRIVATE" + "_KEY", "ENCRYPTION" + "_KEY", "SECRET" + "_KEY_BASE", "SMTP_" + "PWD"]) masked(`${key}=`, PW)
    masked(`docker run -e ${KEY.dbPassword}=`, "sword" + "fish", " x")
    masked(`x --${KEY.password}=`, "sword" + "fish", " y")
  })
  test("connection strings and addresses", () => {
    masked("AccountName=x;Account" + "Key=", PW + "==", ";EndpointSuffix=core")
    masked("Server=s;User Id=u;Pass" + "word=", "sword" + "fish", ";Encrypt=true")
    masked(`host=h user=u ${KEY.password}=`, "sword" + "fish", " dbname=d")
    masked(`https://h.example/a?access_${KEY.token}=`, PW, "&b=1")
  })
  test("a value that starts with $ and is not a variable", () => {
    masked(`${KEY.dbPassword}=`, "$" + "ecret!word")
    masked(`${KEY.password}: "`, "$" + PW + "!x", '"')
    for (const ref of ["$DB_PW", "${DB_PW}", "$HOME/x"]) untouched(`${KEY.dbPassword}=${ref}`)
  })
  test("quoted: escaped quotes, JSON inside JSON, a long value", () => {
    masked(`{"${KEY.password}":"`, 'ab\\"' + PW, '","b":1}')
    masked(`{"${KEY.password}":"`, PW + "\\\\", '","b":1}')
    masked(`"{\\"${KEY.password}\\": \\"`, PW, '\\",\\"b\\":1}"')
    masked(`"{\\"${KEY.password}\\": \\"`, 'ab\\\\\\"' + PW, '\\"}"')
    masked(`\\\\\\"${KEY.password}\\\\\\": \\\\\\"`, PW, '\\\\\\"}')
    for (const n of [600, 5_000, 60_000]) masked(`${KEY.token}="`, "a1b2c3".repeat(n / 6), '" x')
    masked(`"A=1\\n${KEY.dbPassword}=`, PW, '\\nB=2"')
  })
  test("quoted: symbols that look like code, a leading slash, accented letters", () => {
    for (const key of [KEY.password, KEY.token]) {
      for (const first of ["/", "!", "@", "&", "|", ">", "=", "+", ",", ":", ";", "-"]) masked(`{"${key}":"`, first + "k9Jw2Qe7" + "aZ81xY3b", '","b":1}')
      for (const pair of ["??", "&&", "=>", "||", "<>"]) masked(`${key}: "`, "k9Jw2" + pair + "Qe7aZ81", '"\nb: 1')
      masked(`"${key}":"`, "/2MTId1GC5" + "jNioLDEwXw0MfbSvYKibDh", '"')
      masked(`"${key}":"`, "çilek2024" + "Şeker9", '"')
      masked(`"${key}":"`, "çilek2024Şeker9".normalize("NFD"), '"')
    }
    masked(`  ${KEY.password}: `, "çilek2024" + "Şeker9", "\n  user: x")
  })
  test("name and value in fields of their own", () => {
    const [db, value] = [KEY.dbPassword, "k9Jw2Qe7" + "aZ81"]
    masked(`{"name":"${db}","value":"`, value, '"}')
    masked(`{"name":"${db}","value":"`, "sword" + "fish", '"},{"name":"B","value":"x"}')
    masked(`{\n  "Key": "${KEY.password}",\n  "Value": "`, value, '"\n}')
    masked(`"{\\"name\\":\\"${db}\\",\\"value\\":\\"`, value, '\\"}"')
    masked(`  - name: ${db}\n    value: `, value, "\n  - name: B\n    value: x")
    masked(`  - name: "${db}"\n    value: "`, value, '"\n')
    masked(`"env:\\n  - name: ${db}\\n    value: `, value, '\\n"')
    masked(`<add key="${KEY.password}" value="`, value, '" />')
    masked(`{${KEY.password}:{value:"`, value, '"}}')
    masked(`"${KEY.password}": {\n  "value": "`, value, '"\n}')
    masked(`${KEY.password}:\n  value: `, value, "\nb: 1")
  })
  test("a token as the user's name in an address: the host stays", () => {
    const user = "https" + "://x-access-" + KEY.token + ":"
    masked(user, "gh" + "s_" + "FAKE" + "0".repeat(32), "@github.com/o/r.git")
    masked(user, PW, "@h.example/o/r.git")
    masked(`{"url":"${user}`, PW, '@h.example/o/r.git","b":1}')
  })
  test("a token name behind :// without a host: the value goes", () => {
    const user = "https" + "://x-access-" + KEY.token + ":"
    const value = "k9Jw2Qe7" + "aZ81"
    masked(user, value)
    masked(`clone ${user}`, value, " failed, mail a@b.example")
    masked(`{"url":"${user}`, value, '","mail":"a@b.example"}')
    masked(user, value + "x".repeat(1_100) + "@h")
    masked(`myapp://access_${KEY.token}=`, value)
    masked(`myapp://access_${KEY.token}=`, value, " a@b.example")
    untouched(`http://auth-${KEY.token}:8080/api/a1b2c3d4 http://${KEY.secret}:3000`)
  })
  test("bearer in any case, a GitLab token without a digit", () => {
    for (const word of ["bearer", "Bearer", "BEARER"]) masked(`authorization: ${word} `, "FAKE" + "tokenFAKEtoken123")
    masked("x gl" + "pat-", "FAKE" + "AbCdEfGhIjKlMnOp", " y")
  })
  test("Authorization: Basic in JSON", () => {
    const value = "FAKE" + "base64tokenFAKE123=="
    for (const q of ['"', '\\"', "'"]) masked(`{${q}Authorization${q}: ${q}Basic `, value, `${q}}`)
  })
  test("code, YAML and maps", () => {
    masked(`const API_KEY = "`, PW, '"')
    masked(`  ${KEY.password}: `, "hunter" + "2", "\n  user: x")
    masked(`  ${KEY.dbPassword}: `, "sword" + "fish", "\n  B: x")
    masked(`'${KEY.password}' => '`, PW, "'")
    masked(`spring.datasource.${KEY.password}=`, PW)
    masked(`f(${KEY.token}=`, PW, ", x=1)")
  })
  test("keys of a known vendor shape with - and _ in them", () => {
    const key = "sk-" + "proj-FAKE_" + "a1".repeat(12) + "-x_" + "b2".repeat(12)
    expect(redact(`x ${key} y`).text).toBe("x sk-*** y")
  })
})

describe("structured results: the field name counts", () => {
  const run = (output: unknown, mode: "redact" | "report" = "redact") => {
    const log = tmpLog()
    const event: any = { tool: "execute", sessionID: "s", status: "completed", result: { output } }
    createHook({ log, mode }).hook(event)
    return { output: event.result.output, log: readLog(log)[0] }
  }
  test("a secret is masked under its key, in lists and in nested objects too", () => {
    const { output, log } = run({ user: "u", [KEY.password]: PW, db: { [KEY.dbPassword]: "sword" + "fish" }, [KEY.token]: [PW, "x"], headers: { Authorization: "Basic " + "FAKE" + "base64token1=" } })
    expect(output).toEqual({ user: "u", [KEY.password]: "***", db: { [KEY.dbPassword]: "***" }, [KEY.token]: ["***", "x"], headers: { Authorization: "Basic ***" } })
    expect([log.rules["password-kv"].count, log.rules["basic-auth"].count]).toEqual([3, 1])
    expect(log.rules["password-kv"].lengths[0]).toBe(PW.length)
  })
  test("symbols that look like code, accented letters, name and value in fields of their own", () => {
    const value = "k9Jw2Qe7" + "aZ81"
    const input = {
      a: { [KEY.password]: "=" + value, [KEY.token]: "/" + value + "&&x" }, b: { [KEY.password]: "çilek2024" + "Şeker9" },
      env: [{ name: KEY.dbPassword, value }, { value, type: "String", name: KEY.dbPassword }, { Key: KEY.token, Value: value }, { name: "color", value }],
      c: { [KEY.password]: { value, label: "x" } },
    }
    expect(run(input).output).toEqual({
      a: { [KEY.password]: "***", [KEY.token]: "***" }, b: { [KEY.password]: "***" },
      env: [{ name: KEY.dbPassword, value: "***" }, { value: "***", type: "String", name: KEY.dbPassword }, { Key: KEY.token, Value: "***" }, { name: "color", value }],
      c: { [KEY.password]: { value: "***", label: "x" } },
    })
    expect(run(input, "report").log.rules["password-kv"].count).toBe(7)
  })
  test("report mode counts the same and changes nothing", () => {
    const value = { [KEY.password]: PW }
    const { output, log } = run(value, "report")
    expect(output).toBe(value)
    expect(value).toEqual({ [KEY.password]: PW })
    expect(log.rules["password-kv"].count).toBe(1)
    expect(JSON.stringify(log)).not.toContain(PW)
  })
  test("ordinary fields stay: counts, types, prose, stand-ins", () => {
    const value = { max_tokens: 4096, [KEY.token]: "string", [KEY.password]: "see the wiki", [KEY.secret]: "<" + "yours" + ">", nextPageToken: "abc123def456", tokenizer: "cl100k_base" }
    expect(run(value)).toEqual({ output: value, log: undefined })
  })
  test("other rules still run on a field whose name says nothing", () => {
    expect(run({ [KEY.password]: "see " + FAKE.pg }).output[KEY.password]).not.toContain("PASS123")
  })
})

describe("a secret that touches an escape or a colour code", () => {
  const ESC = "\x1b"
  const word = "sword" + "fish"
  const kinds: Record<string, [before: string, secret: string, after?: string]> = {
    "openai-key": ["sk-", "FAKE" + "0".repeat(28)],
    "anthropic-key": ["sk-" + "ant-", "FAKE" + "0".repeat(24)],
    "stripe-key": ["sk" + "_live_", "FAKE" + "0".repeat(24)],
    "github-token": ["gh" + "p_", "FAKE" + "0".repeat(28)],
    "github-pat": ["github_" + "pat_", "FAKE" + "0".repeat(28)],
    "gitlab-token": ["gl" + "pat-", "FAKE" + "0".repeat(20)],
    "npm-token": ["npm" + "_", "FAKE" + "0".repeat(32)],
    "slack-token": ["xox" + "b-", "FAKE" + "0".repeat(12)],
    "slack-xapp-token": ["xa" + "pp-", "FAKE" + "0".repeat(20)],
    "aws-key-id": ["AK" + "IA", "FAKE" + "0".repeat(12)],
    "google-api-key": ["AI" + "za", "FAKE" + "0".repeat(31)],
    "aws-secret": ["aws_" + "secret ", "FAKE" + "0".repeat(36)],
    bearer: ["Bearer ", "FAKE" + "tokenFAKE" + "token123"],
    "basic-auth": ["Authorization: Basic ", "FAKE" + "base64tokenFAKE123"],
    jwt: ["eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJ" + "zdWIiOiJmYWtlIn0" + ".", "FAKE" + "signatureFAKE"],
    "postgres-url": ["postgres" + "ql://u:", PW, "@h.example/d"],
    "credential-pair": ["https" + "://u:", PW, "@h.example/d"],
    "password-kv": [`${KEY.dbPassword}=`, PW],
    "password-kv, a plain word": [`${KEY.dbPassword}=`, word],
    "password-kv, an API key": [`${KEY.apiKey}=`, PW],
  }
  const middle = (s: string, code: string, end = "") => s.slice(0, 5) + code + s.slice(5, 8) + end + s.slice(8)
  const grep = `${ESC}[01;31m${ESC}[K`
  const grepEnd = `${ESC}[m${ESC}[K`
  const places: Record<string, (before: string, secret: string, after: string) => string> = {
    "escaped \\n": (b, s, a) => `{"out":"x\\n${b}${s}${a}\\ny"}`,
    "escaped \\t": (b, s, a) => `{"out":"x\\t${b}${s}${a}\\ty"}`,
    "escaped \\r\\n": (b, s, a) => `{"out":"x\\r\\n${b}${s}${a}\\r\\ny"}`,
    "escaped twice \\\\n": (b, s, a) => `"{\\"out\\":\\"x\\\\n${b}${s}${a}\\\\ny\\"}"`,
    "colour codes around it": (b, s, a) => `x ${ESC}[1;31m${b}${s}${a}${ESC}[0m y`,
    "grep --color, all of it": (b, s, a) => `x ${grep}${b}${s}${a}${grepEnd} y`,
    "grep --color, the name or prefix": (b, s, a) => `x ${grep}${b}${grepEnd}${s}${a} y`,
    "grep --color, only the secret": (b, s, a) => `x ${b}${grep}${s}${grepEnd}${a} y`,
    "grep --color, a piece of the secret": (b, s, a) => `x ${b}${middle(s, grep, grepEnd)}${a} y`,
    "escaped colour codes around it": (b, s, a) => `{"out":"\\u001b[31m${b}${s}${a}\\u001b[0m"}`,
  }
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*[mK]/g, "")
  for (const [place, put] of Object.entries(places)) {
    for (const [kind, [before, secret, after = ""]] of Object.entries(kinds)) {
      const name = `${place}: ${kind}`
      test(name, () => {
        const text = put(before, secret, after)
        const result = redact(text)
        const caught = !plain(result.text).includes(secret)
        if (process.env.REDACTOR_TABLE) console.log(`table|${place}|${kind}|${caught}`)
        expect(caught).toBe(true)
        expect(result.hits).toBe(1)
        expect(Object.keys(result.rules)).toEqual([kind.split(",")[0]])
        // All around it stays, but for the colour codes.
        const [left, right] = plain(text).split(secret)
        expect(plain(result.text).startsWith(kind === "jwt" ? left.slice(0, left.indexOf("eyJ")) : left)).toBe(true)
        if (!place.startsWith("escaped colour")) expect(plain(result.text).endsWith(right)).toBe(true)
      })
    }
  }

  test("every rule is tried in every place", () => {
    const tried = new Set(Object.keys(kinds).map((kind) => kind.split(",")[0]))
    // A key block starts with "-----", which no escape can touch.
    const missing = RULE_NAMES.filter((name) => name !== "pem-private-key" && !tried.has(name))
    if (missing.length > 0) throw new Error(`add an invented example to \`kinds\` in this test for: ${missing.join(", ")}; if it then fails behind an escape, add the beginning of the token to TOUCHED in index.ts`)
  })

  test("an env line in a string: a quote inside the value is part of it", () => {
    for (const quote of ["'", "`"]) {
      masked(`{"env":"A=1\\n${KEY.dbPassword}=`, `k9${quote}Jw2Qe7` + "aZ81", '"}')
      masked(`{"env":"A=1\\n${KEY.dbPassword}=`, `k9${quote}Jw2Qe7` + "aZ81", '\\nB=2"}')
      masked(`"{\\"env\\":\\"A=1\\\\n${KEY.dbPassword}=`, `sword${quote}` + "fish", '\\"}"')
    }
    masked(`{"${KEY.password}":"`, `k9'Jw2Qe7` + "aZ81", '"}')
    masked(`{"env":"A=1\\n${KEY.dbPassword}=\\"`, `sword'` + "fish two", '\\"\\nB=2"}')
    masked(`x = "A=1\\n${KEY.dbPassword}='`, "k9Jw2Qe7" + "aZ81", `'\\nB=2"`)
    masked(`x = 'A=1\\n${KEY.dbPassword}="`, "k9Jw2Qe7" + "aZ81", `"\\nB=2'`)
  })

  test("an env line whose value is a whole header: the token goes, not the word in front of it", () => {
    const [bearer, basic] = ["a1B2c3" + "d4E5f6g7H8i9", "FAKE" + "base64token123"]
    const name = "AUTH_" + "TOKEN="
    for (const [before, after] of [["", ""], ["A=1\n", "\nB=2"], ['{"env":"A=1\\n', '"}'], ['{"env":"A=1\\n', '\\nB=2"}'], ['"\\u001b[31m', '\\u001b[0m"']]) {
      masked(`${before}${name}Bearer `, bearer, after)
      masked(`${before}${name}bearer `, bearer, after)
      masked(`${before}${name}Authorization: Basic `, basic, after)
    }
    masked('{"out":"x\\nAuthorization: Basic ', basic, '"}')
    // A password that is the word itself.
    masked(`${KEY.dbPassword}=`, "bearer")
    masked(`A=1\n${KEY.dbPassword}=`, "bearer", "\nB=2")
    masked(`A=1\n${KEY.dbPassword}=`, "bearer", " \nB=2")
  })

  test("an env line in a string: an empty value ends with the string", () => {
    const line = `A=1\\n${KEY.dbPassword}=`
    for (const text of [
      `{"env":"${line}","x":"y"}`, `{"env":"${line}"}`, `["${line}","swordfish"]`, `"${line}" + pw + "\\n"`, `'${line}' + pw + '\\n'`, `'${line}',pw,'x'`, "`" + line + "` + pw + `x`",
      `"{\\"env\\":\\"A=1\\\\n${KEY.dbPassword}=\\",\\"x\\":\\"y\\"}"`, `{"env":"${line}\\"\\"","x":"y"}`, `{"env":"${line}''","x":"y"}`, `'${line}""'`, `{"env":"${line}\\n","x":"y"}`,
      `{"env":"A=1\\u001b[31m${KEY.dbPassword}=","x":"y"}`, `{"env":"${line}`, `{"env":"${line}"`,
    ]) untouched(text)
  })

  test("colour codes in all their forms", () => {
    const token = "gh" + "p_"
    const secret = "FAKE" + "0".repeat(28)
    for (const code of ["31", "1;38;2;255;128;0", "1;4;38;2;255;128;100;48;2;255;128;100", "38:2::255:128:0"]) {
      for (const esc of ["\\u001b", "\\u001B", "\\x1b", "\\x1B", "\\033", "\\e"]) {
        masked(`"${esc}[${code}m${token}`, secret, `${esc}[0m"`)
        masked(`"${esc}[${code}m${KEY.dbPassword}=`, word, `${esc}[0m"`)
        masked(`"${esc}[${code}m${KEY.apiKey}=`, PW, `${esc}[0m"`)
      }
      expect(redact(`${ESC}[${code}m${token}${secret}${ESC}[0m`).text).toBe(`${token}***`)
    }
    // Behind the separator, and around a piece of the value.
    for (const key of [`${KEY.apiKey}=`, `--${KEY.password}=`, `${KEY.token}: `, `\\n${KEY.dbPassword}=`]) {
      const [on, off] = ["\\u001b[01;31m\\u001b[K", "\\u001b[m\\u001b[K"]
      masked(`"x ${key}${on}`, PW, '"')
      expect(redact(`"x ${key}${on}${PW}${off}"`).text).not.toContain(PW)
      const pieces = redact(`"x ${key}k9Jw${on}2Qe7${off}` + `aZ81 y"`)
      expect(pieces.text).toBe(`"x ${key}*** y"`)
      untouched(`"x ${key}${on}${off}"`)
    }
    expect(redact(`${ESC}(B${token}${secret}${ESC}(B`).text).toBe(`${token}***`)
  })

  test("paths, words and colours without a secret stay as they are", () => {
    for (const text of [
      "C:\\new\\token\\readme.txt", "C:\\nsk-learn-compatible-estimators-v2", "D:\\tokens\\r1", "C:\\temp\\new_" + "token=" + "none", "x\\nbearer authentication-required", "\\\\nas\\token\\share",
      `${ESC}[32mok${ESC}[0m 12 pass`, `${ESC}[1m${KEY.password}${ESC}[0m: see the wiki`, `${ESC}[31m${KEY.token}${ESC}[0m: string`, `const red = "\\x1b[31m"`,
    ]) untouched(text)
  })
  test("a letter in front of a token still means it is no token", () => {
    for (const lead of ["x", "7", "_", "n", "m", "31m"]) untouched(`${lead}gh${"p_"}FAKE${"0".repeat(28)}`)
  })
  test("a result without a hit keeps its colours, one with a hit loses them", () => {
    const text = `${ESC}[32mok${ESC}[0m`
    expect(redact(`${text} ${FAKE.openai}`).text).toBe("ok sk-***")
    const event: any = { status: "completed", result: { content: text, output: { [KEY.password]: `${ESC}[31m${PW}${ESC}[0m`, b: text } } }
    createHook({ log: tmpLog(), mode: "redact" }).hook(event)
    expect(event.result).toEqual({ content: text, output: { [KEY.password]: "***", b: text } })
  })
  test("a code that moves the cursor separates like a space", () => {
    masked(`ok${ESC}[20G`.replace(`${ESC}[20G`, " ") + "gh" + "p_", "FAKE" + "0".repeat(28))
    expect(redact(`${KEY.dbPassword}=${ESC}[20G${word}`).text).toBe(`${KEY.dbPassword}=***`)
    expect(redact(`ok${ESC}[20G${FAKE.ghp}`).text).toBe("ok gh" + "p_***")
  })
  test("an env line in a JSON string ends where the string or the line ends", () => {
    masked(`{"env":"A=1\\n${KEY.dbPassword}=`, word, '"}')
    masked(`{"env":"A=1\\n${KEY.dbPassword}=`, word, '\\nB=2","mail":"a@b.example"}')
    untouched(`{"env":"A=1\\n${KEY.dbPassword}=\\nB=2"}`)
  })
  test("a template in place of the scheme: the password goes, the host stays", () => {
    const dollar = "$"
    for (const scheme of [`${dollar}{PROTO}`, "{{ proto }}", `${dollar}PROTO`]) {
      masked(`${scheme}://x-access-${KEY.token}:`, PW, "@h.example/o/r.git")
      masked(`${scheme}://u:`, PW, "@h.example/o/r.git")
    }
    expect(redact(`://x-access-${KEY.token}:${PW}@h.example`).text).not.toContain(PW)
    untouched(`${dollar}{proto}://${dollar}{user}:${dollar}{pw}@${dollar}{host}`)
  })
})

describe("adversarial timing (up to 1 MB through the hook, generous bound)", () => {
  const MB = 1_000_000
  const mk = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n)
  const cases: Array<{ name: string; input: string; mode: "redact" | "report" }> = [
    // The slow ones are smaller: a pattern without its bound, or a search that
    // starts over at every key, is far over the limit at that size too.
    { name: "colour-codes", input: mk("\x1b[31m", MB), mode: "redact" },
    { name: "colour-codes-cut-off", input: mk("\x1b[1;1;1;1;1;1;", MB), mode: "redact" },
    { name: "colours-in-names", input: mk("tok\x1b[Ken=a1b2c3d4;", MB), mode: "redact" },
    { name: "escapes", input: mk("\\n", MB), mode: "redact" },
    { name: "escaped-colour-codes", input: mk("\\u001b[31m", MB), mode: "redact" },
    { name: "escaped-colour-digits", input: mk("[1;1;1;1;1;1;1;1msk-", MB), mode: "redact" },
    { name: "escaped-token-starts", input: mk("\\nsk-", MB), mode: "redact" },
    { name: "escaped-jwt-starts", input: mk("\\ney" + "J", MB), mode: "report" },
    { name: "escaped-env-lines", input: mk("\\nDB_PASS" + "WORD=a", MB), mode: "redact" },
    { name: "template-schemes", input: mk("}://a:", MB), mode: "redact" },
    { name: "jwt-starts-without-a-dot", input: mk("-ey" + "J", MB / 4), mode: "report" },
    { name: "jwt-starts-joined-by-dots", input: mk(("-ey" + "J").repeat(1000) + ".ey" + "J" + ("-ey" + "J").repeat(2000) + "!", MB / 2), mode: "report" },
    { name: "secret-kv-no-value", input: mk("pass" + "word=,", MB), mode: "redact" },
    { name: "url-scheme-fragments", input: mk("a://", MB / 2), mode: "redact" },
    { name: "postgres-fragments", input: mk("postgres" + "ql://u:pw", MB / 2), mode: "report" },
    { name: "many-at-signs", input: mk("a@", MB), mode: "report" },
    { name: "openai-prefix-repeats", input: mk("sk-", MB), mode: "redact" },
    { name: "stripe-prefix-repeats", input: mk("sk" + "_live_", MB), mode: "report" },
    { name: "gitlab-prefix-repeats", input: mk("gl" + "pat-", MB), mode: "redact" },
    { name: "npm-prefix-repeats", input: mk("npm" + "_" + "AAAA", MB), mode: "report" },
    { name: "pem-begin-no-end", input: "-----BEGIN " + "PRIVATE KEY-----\n" + "A".repeat(MB), mode: "redact" },
    { name: "long-base64-run", input: mk("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=", MB), mode: "report" },
    { name: "basic-header-repeats", input: mk("Authorization: Basic ", MB), mode: "redact" },
    { name: "jwt-ish-repeats", input: mk("eyJ" + "aaaaaaaaa.", MB), mode: "report" },
    // key/value rule: many keys before one far end, open and escaped quotes, every separator
    { name: "kv-chained", input: mk("pass" + "word=", MB), mode: "redact" },
    { name: "kv-one-far-end", input: mk("/pass" + "word=a", MB), mode: "redact" },
    { name: "kv-names-only", input: mk("a.b-c_", MB), mode: "report" },
    { name: "kv-open-quotes", input: mk("pass" + "word:'pass" + 'word:"', MB), mode: "redact" },
    { name: "kv-escaped-quotes", input: mk("pass" + 'word:\\"', MB), mode: "redact" },
    { name: "kv-one-open-quote", input: "pass" + 'word:"' + mk('\\"', MB), mode: "redact" },
    { name: "kv-backslashes", input: "pass" + 'word:"' + mk("\\", MB), mode: "redact" },
    { name: "kv-deep-json", input: mk('\\\\\\"pass' + 'word\\\\\\":\\\\\\"x', MB), mode: "redact" },
    { name: "kv-env-lines", input: mk("\nDB_PASS" + "WORD=x;y", MB), mode: "redact" },
    { name: "kv-env-one-line", input: mk("DB_PASS" + "WORD=", MB), mode: "redact" },
    { name: "kv-query", input: mk("&tok" + "en=a", MB), mode: "redact" },
    { name: "kv-conninfo", input: mk("a=b pass" + "word=ab(c ", MB), mode: "redact" },
    { name: "kv-yaml", input: mk("\npass" + "word: a b", MB), mode: "report" },
    { name: "kv-quoted-paths", input: mk("pass" + 'word:"/a/b/c/d/e/f/g/h"', MB), mode: "redact" },
    { name: "kv-accents", input: mk("pass" + 'word:"çşğçşğç"', MB), mode: "redact" },
    { name: "kv-pairs", input: mk('"name":"pass' + 'word","value":"x",', MB), mode: "redact" },
    { name: "kv-pair-gaps", input: mk("name:pass" + "word" + " ".repeat(64) + "," + " ".repeat(64), MB), mode: "redact" },
    { name: "kv-pair-names", input: mk("name:" + "a".repeat(128), MB), mode: "redact" },
    { name: "kv-pair-backslashes", input: mk("name:a" + "\\n".repeat(64) + "\\".repeat(15), MB), mode: "redact" },
    { name: "kv-nested", input: mk("pass" + "word:{value:", MB), mode: "redact" },
    { name: "kv-nested-gaps", input: mk("a:" + "\n".repeat(64) + "{" + " ".repeat(64), MB), mode: "redact" },
    { name: "url-key-user", input: mk("x://tok" + "en:a", MB / 2), mode: "redact" },
    { name: "kv-words-in-one-name", input: mk("pass" + "token", MB), mode: "redact" },
    { name: "kv-long-names", input: mk("a".repeat(127) + "key ", MB), mode: "redact" },
    { name: "kv-short-of-a-separator", input: mk("tok" + "en ", MB), mode: "redact" },
    { name: "pem-begin-repeats-one-end", input: mk("-----BEGIN " + "PRIVATE KEY-----", MB) + "-----END ", mode: "redact" },
    { name: "url-key-user-one-far-at", input: mk("x://tok" + "en:a", MB / 2) + "@h", mode: "redact" },
    { name: "url-key-user-no-at", input: mk("x://tok" + "en:a ", MB), mode: "redact" },
    { name: "bearer-lower", input: mk("bearer ", MB), mode: "redact" },
    { name: "url-ports", input: mk("http://localhost:3000/@a", MB / 2), mode: "redact" },
    { name: "url-no-at", input: mk("x://a:", MB / 2), mode: "redact" },
    { name: "url-many-ats", input: "x://a:" + mk("@", MB), mode: "redact" },
    { name: "url-many-hosts", input: mk("x://a:" + "@a".repeat(400), MB), mode: "redact" },
    { name: "openai-words", input: mk("sk-learn-compatible-estimators-", MB), mode: "redact" },
    { name: "bearer-words", input: mk("Bearer authentication-required ", MB), mode: "redact" },
    { name: "basic-json-repeats", input: mk('Authorization\\": \\"Basic ', MB), mode: "redact" },
    { name: "pem-begin-repeats", input: mk("-----BEGIN " + "PRIVATE KEY-----", MB / 2), mode: "redact" },
    { name: "aws-label-repeats", input: mk("aws_" + "secret ", MB), mode: "redact" },
  ]
  for (const c of cases) {
    test(
      `adversarial hook run: ${c.name}`,
      () => {
        const log = tmpLog()
        const { hook } = createHook({ log, mode: c.mode, scan_bytes: 2_000_000, event_budget: 4_000_000 })
        const event = {
          tool: "shell",
          sessionID: "s",
          status: "completed",
          result: { content: c.input },
        }
        const started = cpuMs()
        hook(event)
        const ms = cpuMs() - started
        console.log(`adversarial-timing ${c.name} mode=${c.mode} bytes=${c.input.length} ms=${ms.toFixed(1)}`)
        expect(ms).toBeLessThan(3_000)
      },
      30_000,
    )
  }
})

describe("adversarial timing: endless runs behind a key (processor time)", () => {
  const N = 300_000
  const long = (unit: string, n = N) => unit.repeat(Math.ceil(n / unit.length))
  const keys = {
    "a value": `${KEY.token}:a1b2c3`,
    "a quoted value": `${KEY.token}:"a1b2c3" `,
    "an open quote": `${KEY.token}:"a1b2c3`,
    "an escaped quote": `${KEY.token}:\\"a1b2c3`,
    "an env line": `${KEY.dbPassword}=a1b2c3`,
    "a URL with a query": `https://h.example/?a=b&${KEY.token}=a1b2c3`,
    "nothing": `${KEY.token}:`,
  }
  const runs = { backslashes: "\\", quotes: '"', apostrophes: "'", brackets: "[", "closing brackets": ")", commas: ",", dots: ".", ESC: "\x1b", spaces: " ", "line breaks": "\n", "equals signs": "=", "escaped quotes": '\\"' }
  for (const [where, key] of Object.entries(keys)) {
    for (const [run, unit] of Object.entries(runs)) {
      test(`${run} behind ${where}; many keys before them`, () => {
        for (const text of [key + long(unit), key + long(unit) + "x", long(key + "/", N / 2) + long(unit, N / 2)]) {
          const started = cpuMs()
          redact(text)
          expect(cpuMs() - started).toBeLessThan(3_000)
        }
      }, 120_000)
    }
  }
})

describe("adversarial timing: two kinds of keys that take turns, two far ends (processor time)", () => {
  // All values are stand-ins, so every key is looked at; each kind looks for its own end.
  const D = "$" + "{"
  const kinds: Record<string, string> = {
    plain: `/${KEY.token}:${D}`, "URL query": `/x?${KEY.token}=${D}`, quoted: `/${KEY.token}:"${D}`, "env line": `\t${KEY.dbPassword}=${D}`, "env line in a string": `\\n${KEY.dbPassword}=${D}`,
    flag: `/ --${KEY.password}=${D}`, "URL user": `x://${KEY.token}:${D}`, "behind a colour code": `/${KEY.token}:\\u001b[31m${D}`,
  }
  const names = Object.keys(kinds)
  for (const [i, one] of names.entries()) {
    for (const two of names.slice(i + 1)) {
      test(`${one}, ${two}`, () => {
        for (const run of [")", ".", "\\", "a"]) {
          for (const end of ["#", "'", " "]) {
            const far = run.repeat(65_000)
            const text = (kinds[one] + kinds[two]).repeat(130_000 / (kinds[one] + kinds[two]).length) + far + end + far
            const started = cpuMs()
            redact(text)
            expect(cpuMs() - started).toBeLessThan(3_000)
          }
        }
      }, 120_000)
    }
  }
})

describe("adversarial timing: names in a structured result are not part of the budget", () => {
  const digits = "1".repeat(200_000) + "a"
  const cases: Array<[string, unknown]> = [
    ["120,000 digits and a letter as a name", { ["1".repeat(120_000) + "a"]: "x" }],
    ["200,000 digits and a letter as a name", { [digits]: "x" }],
    ["a list of 9,990 strings under one name of 150,000 letters", { ["a".repeat(150_000)]: Array.from({ length: 9_990 }, () => "x") }],
    ["name and value in fields of their own, a long name", { name: digits, value: "x" }],
    ["a value field under a long name", { [digits]: { value: "x" } }],
    ["3,300 pairs with a name just short enough to be read", Array.from({ length: 3_300 }, () => ({ name: "1".repeat(127) + "a", value: "x" }))],
  ]
  for (const [name, output] of cases) {
    for (const mode of ["report", "redact"] as const) {
      test(`${name} (${mode})`, () => {
        const { hook } = createHook({ log: tmpLog(), mode })
        const event = { tool: "execute", sessionID: "s", status: "completed", result: { output } }
        const started = cpuMs()
        hook(event)
        expect(cpuMs() - started).toBeLessThan(3_000)
        expect(event.result.output).toBe(output)
      }, 30_000)
    }
  }

  test("of a longer name the last 128 characters are read", () => {
    const run = (key: string, value: string) => {
      const event: any = { status: "completed", result: { output: { [key]: value } } }
      createHook({ log: tmpLog(), mode: "redact" }).hook(event)
      return event.result.output[key]
    }
    const name = (length: number) => "a".repeat(length - KEY.token.length - 1) + "_" + KEY.token
    expect(run(name(128), PW)).toBe("***")
    expect(run(name(129), PW)).toBe("***")
    expect(run("module.a[0].".repeat(40) + "credentials." + KEY.password, PW)).toBe("***")
    expect(run(KEY.token + "_" + "a".repeat(200), PW)).toBe(PW)
    expect(run(KEY.token + "_" + "a".repeat(200), FAKE.openai)).toBe("sk-***")
    expect(run(KEY.token + "2".repeat(40), PW)).toBe("***")
  })
})

function completedEvent() {
  return {
    tool: "shell",
    sessionID: "ses_test",
    status: "completed" as const,
    result: {
      content: [
        { type: "text", text: `out\n${allFake}\n` },
        { type: "file", uri: "file:///x.png" },
      ],
      output: { stdout: FAKE.pg, nested: { list: [FAKE.openai, 1, null, true] } },
      metadata: { exit: 0 },
    },
  }
}

describe("report mode", () => {
  test("leaves the event deep-equal AND reference-identical", () => {
    const log = tmpLog()
    const { hook } = createHook({ log })
    const event = completedEvent()
    const before = structuredClone(event)
    const resultRef = event.result
    const contentRef = event.result.content
    const outputRef = event.result.output
    hook(event)
    expect(event).toEqual(before)
    expect(event.result).toBe(resultRef)
    expect(event.result.content).toBe(contentRef)
    expect(event.result.output).toBe(outputRef)
    expect(Object.keys(event)).toEqual(Object.keys(before))
  })

  test("string content variant is untouched too", () => {
    const { hook } = createHook({ log: tmpLog() })
    const event = { tool: "read", sessionID: "s", status: "completed", result: { content: allFake, output: allFake } }
    const before = structuredClone(event)
    hook(event)
    expect(event).toEqual(before)
  })

  test("error variant is untouched", () => {
    const { hook } = createHook({ log: tmpLog() })
    const event = { tool: "shell", sessionID: "s", status: "error", error: { message: `failed ${FAKE.pg}` } }
    const errorRef = event.error
    const before = structuredClone(event)
    hook(event)
    expect(event).toEqual(before)
    expect(event.error).toBe(errorRef)
  })

  test("log line has counts/lengths, never the matched text", () => {
    const log = tmpLog()
    const { hook } = createHook({ log })
    hook(completedEvent())
    const raw = readFileSync(log, "utf8")
    for (const bit of SECRET_BITS) expect(raw).not.toContain(bit)
    expect(raw).not.toContain("h.example")
    const [line] = readLog(log)
    expect(line.mode).toBe("report")
    expect(line.action).toBe("would-redact")
    expect(line.session).toBe("ses_test")
    expect(line.tool).toBe("shell")
    // content has pg + pgAlchemy + pgWhole, output.stdout has pg → per-rule max over groups = 3
    expect(line.rules["postgres-url"].count).toBe(3)
    const pgLen = FAKE.pg.indexOf("@") + 1
    const alchemyLen = FAKE.pgAlchemy.indexOf("@") + 1
    const wholeLen = FAKE.pgWhole.lastIndexOf("@") + 1
    expect(line.rules["postgres-url"].lengths).toEqual([pgLen, alchemyLen, wholeLen])
    expect(line.hits).toBeGreaterThan(10)
    expect(typeof line.ms).toBe("number")
    expect(Object.keys(line).sort()).toEqual(
      ["action", "hits", "mode", "ms", "rules", "scanned", "session", "status", "tool", "truncated", "ts", "where"].sort(),
    )
  })

  test("content mirrored in output counts once (the runtime's usual shape)", () => {
    const log = tmpLog()
    const { hook } = createHook({ log })
    const text = `DSN=${FAKE.pg}\nKEY=${FAKE.openai}\n`
    hook({ tool: "shell", sessionID: "s", status: "completed", result: { content: [{ type: "text", text }], output: text } })
    const [line] = readLog(log)
    expect(line.hits).toBe(2)
    expect(line.rules["postgres-url"].count).toBe(1)
    expect(line.rules["openai-key"].count).toBe(1)
    expect(line.where.sort()).toEqual(["content[]", "output"])
  })

  test("no hits → no log line (unless trace)", () => {
    const log = tmpLog()
    const { hook } = createHook({ log })
    hook({ tool: "read", sessionID: "s", status: "completed", result: { content: "hello", output: "x" } })
    expect(readLog(log)).toEqual([])
    const traced = tmpLog()
    createHook({ log: traced, trace: true }).hook({ tool: "read", sessionID: "s", status: "completed", result: { content: "hello" } })
    expect(readLog(traced)[0].action).toBe("trace")
  })

  test("creates missing log directories on first write", () => {
    const log = join(dirname(tmpLog()), "nested", "deeper", "log.jsonl")
    const { hook } = createHook({ log })
    hook(completedEvent())
    expect(existsSync(log)).toBe(true)
    const lines = readLog(log)
    expect(lines).toHaveLength(1)
    expect(lines[0].action).toBe("would-redact")
  })

  test("kill switch file disables the hook", () => {
    const log = tmpLog()
    writeFileSync(`${log}.off`, "")
    const { hook } = createHook({ log })
    hook(completedEvent())
    expect(readLog(log)).toEqual([])
  })
})

describe("bounded work", () => {
  test("a key of up to 128 characters is found wherever its secret word stands", () => {
    for (const n of [0, 1, 60, 128 - KEY.token.length]) masked(`"${"a".repeat(n)}${KEY.token}": "`, PW, '"')
    masked(`"${KEY.token}_${KEY.password}_${KEY.token}": "`, PW, '"')
    untouched(`"${"a".repeat(200)}${KEY.token}": "${PW}"`)
  })

  test("output that differs from content in one place is scanned by itself", () => {
    for (const mode of ["report", "redact"] as const) {
      const log = tmpLog()
      const text = `x ${FAKE.openai} y`
      const event = { tool: "t", sessionID: "s", status: "completed", result: { content: text, output: { a: text, b: `${text} ${FAKE.pg}`, c: text, [KEY.token]: PW } } }
      createHook({ log, mode }).hook(event)
      const [line] = readLog(log)
      expect([line.rules["openai-key"].count, line.rules["postgres-url"].count, line.rules["password-kv"].count]).toEqual([3, 1, 1])
      expect(line.scanned).toBe(text.length * 4 + 1 + FAKE.pg.length + PW.length)
      if (mode === "redact") expect(event.result.output.c).toBe("x sk-*** y")
    }
  })

  test("a 51 MB output is capped and finishes fast; tail outside the cap is flagged", () => {
    const log = tmpLog()
    const { hook, eventBudget } = createHook({ log })
    const big = "a: ".repeat(17 * 1024 * 1024) + FAKE.pg // text that takes seconds without the cap
    const event = { tool: "shell", sessionID: "s", status: "completed", result: { content: big } }
    const started = cpuMs()
    hook(event)
    const elapsed = cpuMs() - started
    expect(elapsed).toBeLessThan(3_000)
    expect(event.result.content).toBe(big)
    // secret beyond the cap is not seen → no hits → nothing logged
    expect(readLog(log)).toEqual([])
    expect(eventBudget).toBe(1_048_576)
  })

  test("many strings share one per-event budget", () => {
    const log = tmpLog()
    const { hook } = createHook({ log, trace: true })
    const output = Array.from({ length: 5000 }, () => "y".repeat(10_000))
    hook({ tool: "execute", sessionID: "s", status: "completed", result: { output } })
    const [line] = readLog(log)
    expect(line.scanned).toBeLessThanOrEqual(1_048_576)
    expect(line.truncated).toBe(true)
  })

  test("circular and deep outputs terminate", () => {
    const { hook } = createHook({ log: tmpLog() })
    const circular: Record<string, unknown> = { a: FAKE.pg }
    circular.self = circular
    let deep: unknown = FAKE.pg
    for (let i = 0; i < 10_000; i++) deep = { d: deep }
    expect(() => hook({ tool: "t", sessionID: "s", status: "completed", result: { output: circular } })).not.toThrow()
    expect(() => hook({ tool: "t", sessionID: "s", status: "completed", result: { output: deep } })).not.toThrow()
  })
})

describe("fail-open", () => {
  const shapes: unknown[] = [
    undefined,
    null,
    42,
    "string",
    {},
    { status: "completed" },
    { status: "completed", result: null },
    { status: "completed", result: 7 },
    { status: "completed", result: { content: 5, output: Symbol("x") } },
    { status: "completed", result: { content: [null, 1, { type: "text" }, { type: "text", text: 9 }] } },
    { status: "error" },
    { status: "error", error: null },
    { status: "error", error: { message: 3 } },
    { status: "weird", result: { content: FAKE.pg } },
  ]
  for (const [i, shape] of shapes.entries()) {
    test(`unexpected shape #${i} does not throw and is unchanged`, () => {
      const { hook } = createHook({ log: tmpLog() })
      const before = typeof shape === "object" && shape !== null ? JSON.stringify(shape, (_k, v) => (typeof v === "symbol" ? "sym" : v)) : shape
      expect(() => hook(shape as never)).not.toThrow()
      const after = typeof shape === "object" && shape !== null ? JSON.stringify(shape, (_k, v) => (typeof v === "symbol" ? "sym" : v)) : shape
      expect(after).toEqual(before)
    })
  }

  test("throwing getters are swallowed and logged as hook-error", () => {
    const log = tmpLog()
    const { hook } = createHook({ log })
    const event = {
      tool: "shell",
      sessionID: "s",
      status: "completed",
      get result(): never {
        throw new TypeError("boom")
      },
    }
    expect(() => hook(event as never)).not.toThrow()
    const [line] = readLog(log)
    expect(line.action).toBe("hook-error")
    expect(line.error).toBe("TypeError")
  })

  test("unwritable log path never throws", () => {
    const { hook } = createHook({ log: "/nonexistent-dir/x/y.jsonl" })
    expect(() => hook(completedEvent())).not.toThrow()
  })

  test("setup survives a ctx without tool.hook or with a throwing hook()", async () => {
    await expect(plugin.setup({ options: { log: tmpLog() } } as never)).resolves.toBeUndefined()
    await expect(
      plugin.setup({
        options: { log: tmpLog() },
        tool: {
          hook: () => {
            throw new Error("no")
          },
        },
      } as never),
    ).resolves.toBeUndefined()
    let registered: unknown
    await plugin.setup({ options: { log: tmpLog() }, tool: { hook: async (_n: string, cb: unknown) => (registered = cb) } } as never)
    expect(typeof registered).toBe("function")
  })
})

describe("redact mode (enable only after reviewing report-mode data)", () => {
  test("masks content, nested output and error message", () => {
    const log = tmpLog()
    const { hook } = createHook({ log, mode: "redact" })
    const event = completedEvent()
    hook(event)
    const serialized = JSON.stringify(event)
    for (const bit of SECRET_BITS) expect(serialized).not.toContain(bit)
    expect(event.result.metadata).toEqual({ exit: 0 })
    expect(event.result.content[1]).toEqual({ type: "file", uri: "file:///x.png" })
    const err = { tool: "shell", sessionID: "s", status: "error", error: { message: `failed ${FAKE.pg}`, name: "E" } }
    hook(err)
    expect(err.error.message).toBe("failed postgres" + "ql://u:" + "***" + "@h.example/d")
    expect(err.error.name).toBe("E")
    expect(readLog(log)[0].action).toBe("redacted")
  })

  test("no hits → event untouched by reference", () => {
    const { hook } = createHook({ log: tmpLog(), mode: "redact" })
    const event = { tool: "read", sessionID: "s", status: "completed", result: { content: "fine", output: { a: "b" } } }
    const ref = event.result
    hook(event)
    expect(event.result).toBe(ref)
  })
})
