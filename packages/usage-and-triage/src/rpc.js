import { Rpc } from "@opencode/plugin/rpc"

/**
 * usage-and-triage RPC — one method, `get(source)`, answered only from
 * the allowlist in ./allowlist.js (loopback URLs for usage, the
 * configured board file for `needs`, the configured spawn record and
 * lead-session files for `tree`). Any other source is refused with the
 * declared `refused` error; the GUI never supplies URLs or paths.
 */
export const UsageTriage = Rpc.define({
  id: "usage-and-triage",
  methods: {
    get: {
      input: {
        type: "object",
        properties: { source: { type: "string" } },
        required: ["source"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          source: { type: "string" },
          ok: { type: "boolean" },
          fetchedAt: { type: "number" },
          stale: { type: "boolean" },
          fixture: { type: "boolean" },
          configured: { type: "boolean" },
          data: { type: "object" },
        },
        required: ["source", "ok", "fetchedAt", "stale", "data"],
        additionalProperties: false,
      },
      errors: {
        refused: {
          type: "object",
          properties: { source: { type: "string" } },
          required: ["source"],
          additionalProperties: false,
        },
      },
    },
  },
  events: {},
})
