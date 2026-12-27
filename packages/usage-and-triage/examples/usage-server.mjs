/**
 * Tiny example usage service for usage-and-triage.
 *
 * Serves the four example payloads in ./usage/ at the paths the plugin
 * expects, on loopback only:
 *
 *   node examples/usage-server.mjs            (port 4097)
 *   USAGE_EXAMPLE_PORT=4187 node examples/usage-server.mjs
 *
 * Then point the plugin at it with the `usageBase` option, e.g.
 * "http://127.0.0.1:4187". This server only serves static example
 * files; it reads no credential and talks to no vendor. A real setup
 * needs your own local service that returns the same JSON shapes
 * (see ../README.md) with current numbers.
 */
import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const dir = join(dirname(fileURLToPath(import.meta.url)), "usage")
const ROUTES = {
  "/oc-claude-usage.json": "claude.json",
  "/oc-openai-usage.json": "openai.json",
  "/oc-go-usage.json": "go.json",
  "/oc-nexus-usage.json": "nexus.json",
}

const port = Number(process.env.USAGE_EXAMPLE_PORT || 4097)
const server = createServer(async (req, res) => {
  const file = ROUTES[new URL(req.url || "/", "http://127.0.0.1").pathname]
  if (!file || req.method !== "GET") {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "not found" }))
    return
  }
  try {
    const body = await readFile(join(dir, file), "utf8")
    res.writeHead(200, { "content-type": "application/json" })
    res.end(body)
  } catch {
    res.writeHead(500, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "example file unreadable" }))
  }
})
server.listen(port, "127.0.0.1", () => {
  console.log(`example usage service on http://127.0.0.1:${port}`)
})
