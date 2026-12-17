// lib/rpc.js
//
// The RPC contract between the server part and the Desktop GUI part. The server
// registers it in V2 setup (lib/desktop.js) and the GUI calls it through
// `ctx.client.rpc()`; it is also published as the `./rpc` export so other
// plugins and clients can call it without loading the implementation.
//
// JSON Schema only. A Standard Schema validator (zod/valibot) would give
// inferred TypeScript types but adds a runtime dependency to the published
// package; every consumer here casts the one response it reads anyway, and the
// app validates both formats identically.
//
// The wire shape is FLAT on purpose: `lib/desktop.js` builds every row from one
// report, and the T30 gate check compares the schema keys with that builder's
// output keys, so a field added to one side without the other fails the gate.

import { Rpc } from "@opencode/plugin/rpc"

const ROW_PROPERTIES = {
  // Session ids and the parent link, as reported by the state snapshot.
  sessionID: { type: "string" },
  // "" for the root session (JSON has no undefined; nulls would need a union
  // type every consumer has to narrow).
  parentID: { type: "string" },
  // True depth from the root (0 = root, phantom hops counted). Optional on the
  // wire: an older server does not emit it and the panel falls back to walking
  // parentID. See lib/format.js resolveFamilyTree.
  depth: { type: "number" },
  agent: { type: "string" },
  modelID: { type: "string" },
  providerID: { type: "string" },
  // Token counts. `usable` and `reserve` are 0 when the window is unknown.
  ctx: { type: "number" },
  input: { type: "number" },
  // Cumulative lifetime token spend (prompt incl. cache + output + reasoning,
  // survives compaction) and its reported cost. 0 = never reported.
  lifetime: { type: "number" },
  lifetimeCost: { type: "number" },
  usable: { type: "number" },
  reserve: { type: "number" },
  // The nine breakdown categories, in tokens. `media` and `other` partition
  // the residual (2.1.3 owner rework): with detected media parts the whole
  // residual sits in `media`, else in `other`.
  user: { type: "number" },
  assistant: { type: "number" },
  reasoning: { type: "number" },
  toolArgs: { type: "number" },
  toolOut: { type: "number" },
  system: { type: "number" },
  toolSchemas: { type: "number" },
  media: { type: "number" },
  other: { type: "number" },
  // Media metadata behind the media category (2.1.3): items + bytes detected
  // in the measured payload. Flattened to 0 when absent (no media, or an
  // older server that does not emit them) - the panel treats 0 as "no media"
  // and prints a plain 0 media row.
  mediaItems: { type: "number" },
  mediaBytes: { type: "number" },
  // Provenance of the numbers and the measurement time ("" when unknown).
  source: { type: "string" },
  updatedAt: { type: "string" },
  // Sort keys ("" when unknown): startedAt = host session creation time (or the
  // first write this plugin made); updatedAt = last measurement/response.
  startedAt: { type: "string" },
  // True when the session was compacted after this measurement.
  stale: { type: "boolean" },
  // B17: the ctx figure is a char estimate from the context hook (no provider
  // usage yet). Optional on the wire (an older server does not emit it).
  est: { type: "boolean" },
  // Pre-compaction snapshot (B9): context tokens BEFORE the most recent
  // compaction. Flattened like everything in this contract (0 when absent).
  preCtx: { type: "number" },
  // The usable denominator at the time of capture. 0 when no preCompaction.
  preDenom: { type: "number" },
  // Source tag: "compaction-hook" (the hook captured this instance's own
  // pre-compaction counters), "event-snapshot" (a mirror instance fell back
  // to its own mirrored counters on the trailing event) or "persisted-borrow"
  // (no counters anywhere: borrowed from the state entry). "" when absent.
  preSource: { type: "string" },
}

// New keys that a window must not require: during an upgrade a newer window can
// talk to an older server that does not emit them yet. The panel treats a
// missing value as unknown ("" / 0 / a parentID walk), so these stay optional on
// the wire. mediaItems/mediaBytes (2.1.3) join them: an older server does not
// emit the media metadata, and a hard-required key would make the panel REJECT
// the whole row instead of just printing a plain 0 media row.
const ROW_OPTIONAL = new Set([
  "startedAt",
  "depth",
  "lifetime",
  "lifetimeCost",
  "est",
  "mediaItems",
  "mediaBytes",
])
const ROW_REQUIRED = Object.keys(ROW_PROPERTIES).filter((key) => !ROW_OPTIONAL.has(key))

export const DesktopContextRpc = Rpc.define({
  // Same id as the plugin itself: one RPC per plugin keeps the event names and
  // client subclients unambiguous.
  id: "context-indicator",
  methods: {
    // Root session plus every descendant that has a measurement, in the same
    // order the panels use (root first, then breadth-first children).
    family: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: ROW_PROPERTIES,
              required: ROW_REQUIRED,
              // Forward-compat: a newer server may add row keys; a 2.0.4+
              // window must tolerate them instead of failing validation.
              additionalProperties: true,
            },
          },
          // Effective visible-row cap (env override read server-side). The
          // window cannot read process.env, so it renders with this value and
          // offers "Show all" beyond it. Optional on the wire: a 2.0.1 window
          // may talk to a 2.0.0 server during an upgrade, and the panel falls
          // back to its own default instead of failing validation.
          maxRows: { type: "number" },
          // XS-1 (2.1.4): cross-session aggregate over the whole state.json
          // snapshot (all measured sessions this server's process sees, not
          // just the open family). Optional on the wire: an older server does
          // not emit it and the panel hides the aggregate line. Inside the
          // object only the always-computable fields are required; a figure
          // that cannot be computed honestly (no valid cache pair, no lifetime
          // reported by any entry) is OMITTED rather than flattened to 0 -
          // the panel renders "n/a" / "not reported", never a fake 0%.
          cross: {
            type: "object",
            properties: {
              sessions: { type: "number" },
              inputTokens: { type: "number" },
              cacheInputTokens: { type: "number" },
              hitRate: { type: "number" },
              lifetimeTokens: { type: "number" },
            },
            required: ["sessions", "inputTokens"],
            // Forward-compat, same policy as the top-level family object: a
            // newer server may add fields and an older window must not fail
            // output validation because of them.
            additionalProperties: true,
          },
        },
        required: ["rows"],
        // Forward-compat: tolerate extra top-level keys from a newer server so
        // an old window bundle is not rejected by output validation.
        additionalProperties: true,
      },
    },
  },
  events: {},
})

// Exported for the T30 gate check (schema/row drift) without a second copy of
// the key list. Lists every property; `startedAt`, `depth`, `lifetime`,
// `lifetimeCost` and `est` are the optional keys (an older server does not emit
// them; see ROW_OPTIONAL).
export const DESKTOP_ROW_KEYS = Object.keys(ROW_PROPERTIES)
