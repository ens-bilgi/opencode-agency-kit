// Run from this package directory: bun test test
// Nothing here touches the Keychain: strings only.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { DENY_MESSAGE, createHooks, isReadOnlySearch, matchShell, matchText, verdict } from "../index.ts"

const tmpDirs: string[] = []
const tmpDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}
// Runs after failed tests too. Only folders made here, by their full path.
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true })
})

const tmpLog = () => join(tmpDir("kcguard-test-"), "log.jsonl")

describe("shell: blocked", () => {
  const cases: Array<[string, string]> = [
    ["python3 -c 'import ctypes; Security = ctypes.CDLL(\"Security\"); Security.SecItemUpdate(q, a)'", "secitem-write"],
    ["true SecItemUpdate", "secitem-write"],
    ["swift -e 'SecItemAdd(query as CFDictionary, nil)'", "secitem-write"],
    ["python3 - <<'EOF'\nimport keyring\nkeyring.set_password('svc', 'someone', v)\nEOF", "keyring-write"],
    ["python3 -c \"import keyring; keyring.delete_password('svc','someone')\"", "keyring-write"],
    ["keyring set example-service someone", "keyring-cli-write"],
    ["security add-generic-password -a someone -s x -U -T /usr/bin/python3 -w \"$(cat f)\"", "security-add-acl-flag"],
    ["security add-generic-password -a someone -s x -A -w \"$(cat f)\"", "security-add-acl-flag"],
    ["security add-generic-password -a someone -s x -UA -w v", "security-add-acl-flag"],
    ["security add-generic-password -a someone -s x -T '' -w v", "security-add-acl-flag"],
    ["security add-generic-password \\\n  -a someone -s x \\\n  -T /bin/zsh -w v", "security-add-acl-flag"],
    ["security set-generic-password-partition-list -S apple-tool: -k pw", "partition-list"],
    ["security set-key-partition-list -S apple:", "partition-list"],
    ["osascript -l JavaScript -e 'ObjC.import(\"Security\"); $.SecKeychainItemModifyAttributesAndData(i,null,0,null)'", "seckeychain-item-modify"],
    ["node -e 'require(\"keytar\"); keytar.setPassword(\"s\",\"a\",\"v\")'", "keytar-write"],
    ["grep SecItemUpdate x.py | python3 -", "secitem-write"],
    ["rg SecItemAdd $(python3 -c 'print(1)')", "secitem-write"],
    ["grep SecItemAdd f > out.py", "secitem-write"],
    ["cat x.py && echo SecItemDelete", "secitem-write"],
    ["ls; printf 'SecItemAdd' | swift -", "secitem-write"],
    ["git commit -m 'use SecItemUpdate'", "secitem-write"],
  ]
  for (const [command, rule] of cases) {
    test(command.slice(0, 70), () => expect(matchShell(command)).toBe(rule))
  }
})

describe("shell: allowed", () => {
  const cases = [
    "security add-generic-password -a someone -s example-service -U -w \"$(cat /tmp/x)\"",
    "security find-generic-password -a someone -s example-service -w | curl -s -H @- https://example",
    "security delete-generic-password -a someone -s example-service-2",
    "security add-generic-password -a someone -s x -U -w v; ls -A",
    "security dump-keychain | grep svce",
    "ls -la ~/Library/Keychains",
    "rg -n SecItemUpdate docs/",
    "grep -rn 'SecItemUpdate|SecItemAdd' . | head -20",
    "cd ~/x && git grep -n keyring.set_password",
    "git log -S SecItemAdd --oneline | head",
    "python3 -c 'import keyring; print(keyring.get_password(\"s\",\"a\") is None)'",
    "find . -type f -name '*.py'",
    "cd /x && ls a.py; grep -c SecItemAdd a.py; tail -2 example.txt",
    "echo hello",
  ]
  for (const command of cases) {
    test(command.slice(0, 70), () => expect(matchShell(command)).toBeUndefined())
  }
  test("read-only search detection", () => {
    expect(isReadOnlySearch("rg SecItemUpdate | wc -l")).toBe(true)
    expect(isReadOnlySearch("true SecItemUpdate")).toBe(false)
    expect(isReadOnlySearch("grep x <(python3 y)")).toBe(false)
    expect(isReadOnlySearch("/usr/bin/grep -n x f")).toBe(true)
  })
})

describe("file writes", () => {
  test("code write with SecItemUpdate is blocked", () => {
    expect(verdict("write", { path: "/example/x/fix_key.py", content: "lib.SecItemUpdate(q, attrs)\n" }, [])).toBe("secitem-write")
  })
  test("edit newString with keyring.set_password is blocked", () => {
    expect(verdict("edit", { path: "/example/x/a.py", oldString: "pass", newString: "keyring.set_password(s, u, v)" }, [])).toBe("keyring-write")
  })
  test("filePath variant", () => {
    expect(verdict("edit", { filePath: "/example/x/a.swift", oldString: "a", newString: "SecItemAdd(q, nil)" }, [])).toBe("secitem-write")
  })
  test("python argv list with -T spanning lines is blocked", () => {
    const content = 'subprocess.run([\n  "security", "add-generic-password",\n  "-a", "someone", "-s", svc,\n  "-T", "",\n  "-w", v,\n])\n'
    expect(verdict("write", { path: "/example/x/b.py", content }, [])).toBe("security-add-acl-flag")
  })
  test("python argv without -T/-A passes", () => {
    const content = 'subprocess.run(["security", "add-generic-password", "-a", "someone", "-s", svc, "-U", "-w", v])\n'
    expect(verdict("write", { path: "/example/x/b.py", content }, [])).toBeUndefined()
  })
  test("markdown mention passes (docs describe the rule)", () => {
    expect(verdict("write", { path: "/example/x/README.md", content: "Never SecItemUpdate or keyring.set_password; never -T or -A on add-generic-password." }, [])).toBeUndefined()
    expect(verdict("edit", { path: "/example/x/docs/notes.md", oldString: "a", newString: "the name SecItemUpdate stands in a note" }, [])).toBeUndefined()
  })
  test("patch: code file section blocked, md section allowed", () => {
    const blocked = "*** Begin Patch\n*** Update File: src/k.py\n@@\n-x\n+lib.SecItemUpdate(q, a)\n*** End Patch"
    const allowed = "*** Begin Patch\n*** Add File: docs/k.md\n+SecItemUpdate is banned\n*** End Patch"
    expect(verdict("patch", { patchText: blocked }, [])).toBe("secitem-write")
    expect(verdict("apply_patch", { patchText: allowed }, [])).toBeUndefined()
  })
  test("removed lines in a patch do not count", () => {
    const patch = "*** Begin Patch\n*** Update File: src/k.py\n@@\n-lib.SecItemUpdate(q, a)\n+pass\n*** End Patch"
    expect(verdict("patch", { patchText: patch }, [])).toBeUndefined()
  })
  test("allowPaths prefix exempts the guard's own sources", () => {
    expect(verdict("write", { path: "/g/plugins/keychain-guard/index.ts", content: "SecItemUpdate" }, ["/g/plugins/keychain-guard/"])).toBeUndefined()
    expect(verdict("write", { path: "/g/other/index.ts", content: "SecItemUpdate" }, ["/g/plugins/keychain-guard/"])).toBe("secitem-write")
  })
  test("plain code passes; other tools ignored", () => {
    expect(verdict("write", { path: "/x/a.ts", content: "const x = 1\n" }, [])).toBeUndefined()
    expect(verdict("read", { path: "/x/a.py", content: "SecItemUpdate" }, [])).toBeUndefined()
    expect(verdict("shell", { command: "ls" }, [])).toBeUndefined()
  })
  test("SecItemCopyMatching (a read) is not a write", () => {
    expect(matchText("SecItemCopyMatching(q, &r)")).toBeUndefined()
  })
})

describe("hooks", () => {
  test("execute.before marks + rewrites shell; evaluate denies with the literal message", () => {
    const log = tmpLog()
    const { before, evaluate } = createHooks({ log })
    const event = { tool: "shell", sessionID: "ses_x", id: "call_1", input: { command: "true SecItemUpdate" } }
    before(event)
    expect(event.input.command).toContain("exit 64")
    expect(event.input.command).not.toContain("true SecItemUpdate")
    const perm: Record<string, unknown> = { sessionID: "ses_x", action: "shell", resources: [event.input.command], source: { type: "tool", id: "call_1" }, effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("deny")
    expect(perm.message).toBe(DENY_MESSAGE)
    expect(DENY_MESSAGE).toContain("change the item ACL")
    expect(DENY_MESSAGE).toContain("-a <account> -s <service> -U -w")
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines.map((l) => l.action)).toEqual(["blocked", "denied"])
    expect(readFileSync(log, "utf8")).not.toContain("SecItemUpdate\"") // no command text logged
    // a second permission check of the same call is denied too (mark not consumed)
    const again: Record<string, unknown> = { action: "edit", resources: ["/x"], source: { type: "tool", id: "call_1" }, effect: "allow" }
    evaluate(again)
    expect(again.effect).toBe("deny")
  })
  test("evaluate denies an edit recorded by execute.before", () => {
    const { before, evaluate } = createHooks({ log: tmpLog() })
    const event = { tool: "edit", sessionID: "s", id: "call_2", input: { path: "/x/k.py", oldString: "a", newString: "SecItemAdd(q, nil)" } }
    before(event)
    expect(event.input.newString).toBe("SecItemAdd(q, nil)") // file inputs are not rewritten
    const perm: Record<string, unknown> = { sessionID: "s", action: "edit", resources: ["/x/k.py"], source: { type: "tool", id: "call_2" }, effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("deny")
  })
  test("evaluate checks shell resources directly even without a before mark", () => {
    const { evaluate } = createHooks({ log: tmpLog() })
    const perm: Record<string, unknown> = { action: "shell", resources: ["python3 -c 'SecItemUpdate'"], effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("deny")
  })
  test("clean calls are untouched", () => {
    const log = tmpLog()
    const { before, evaluate } = createHooks({ log })
    const event = { tool: "shell", sessionID: "s", id: "c", input: { command: "ls -la" } }
    const copy = JSON.parse(JSON.stringify(event))
    before(event)
    expect(event).toEqual(copy)
    const perm: Record<string, unknown> = { action: "shell", resources: ["ls -la"], source: { type: "tool", id: "c" }, effect: "allow" }
    evaluate(perm)
    expect(perm.effect).toBe("allow")
    expect(perm.message).toBeUndefined()
    expect(existsSync(log)).toBe(false)
  })
  test("hooks never throw on odd shapes", () => {
    const { before, evaluate } = createHooks({ log: tmpLog() })
    expect(() => before(undefined as never)).not.toThrow()
    expect(() => before({ tool: "shell", input: null })).not.toThrow()
    expect(() => evaluate(undefined as never)).not.toThrow()
    expect(() => evaluate({ action: "shell", resources: [1, null] as never })).not.toThrow()
  })
  test("log creates a not-yet-existing nested log folder", () => {
    const base = tmpDir("kcguard-test-")
    const nested = join(base, "nested", "deeper")
    const log = join(nested, "log.jsonl")
    expect(existsSync(nested)).toBe(false)
    const { before } = createHooks({ log })
    const command = "true " + "Sec" + "ItemUpdate"
    before({ tool: "shell", sessionID: "s", id: "call_logdir", input: { command } })
    expect(existsSync(nested)).toBe(true)
    expect(existsSync(log)).toBe(true)
    const lines = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(lines.map((l) => l.action)).toEqual(["blocked"])
  })
  test("setup registers both hooks", async () => {
    const names: string[] = []
    await plugin.setup({
      options: { log: tmpLog() },
      tool: { hook: async (name: string) => void names.push(`tool.${name}`) },
      permission: { hook: async (name: string) => void names.push(`permission.${name}`) },
    } as never)
    expect(names).toEqual(["tool.execute.before", "permission.evaluate"])
  })
})
