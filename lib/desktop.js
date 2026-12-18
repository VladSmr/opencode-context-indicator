// lib/desktop.js
//
// Server side of the Desktop GUI panel: registers the RPC contract from
// lib/rpc.js and answers it from the collection the CLI/unit harness share
// (lib/commands.js collectFamilyReports); the TUI `/cx` panel reads the same
// state.json snapshot through its own bridge. The GUI is a window in
// the desktop app and cannot read state.json or the plugin's memory, so this is
// its only data path.
//
// Nothing here runs on hosts without the GUI API: the registration is guarded
// and a failure is logged, never thrown, so the TUI and the slash commands are
// unaffected. For the same reason lib/rpc.js - which imports
// `@opencode/plugin/rpc`, an OPTIONAL peer - is loaded lazily inside the guard:
// a host that does not provide that module must still load index.js, not fail
// at import time.

import { collectFamilyReports } from "./commands.js";
import { FAMILY_DEPTH_CAP, maxFamilyRows, num } from "./format.js";
import { safeMedia } from "./estimate.js";
import { isEmptyStateEntry, logErr, readStateSnapshot } from "./state.js";

// A GUI panel polls this while it is open, so the budget is much smaller than
// the command's: the collection is state.json + in-memory caches only (the live
// lookups are skipped once the state entry carries the agent/model), and a poll
// must never hold a hook longer than a fraction of a second.
const DESKTOP_COLLECT_BUDGET_MS = 2000;

// One wire row (see lib/rpc.d.ts). JSON has no undefined/null in this contract:
// every optional value is flattened to "" or 0, which the GUI treats as
// "unknown". `report` is the sanitized object from collectSessionReport.
function toDesktopRow(report) {
  const c = report?.categories || {};
  const pre = report?.preCompaction;
  // 2.1.3: media metadata behind the residual relabel. Read through the ONE
  // sanitiser (safeMedia) like every surface - the report is already
  // sanitised upstream, but this builder is also the harness's entry point,
  // so the caps apply here regardless. Flattened to 0 like every optional
  // figure in this contract (absent = no media detected).
  const media = safeMedia(report?.media);
  return {
    sessionID: typeof report?.sessionID === "string" ? report.sessionID : "",
    // Resolved nearest MEASURED ancestor (see format.resolveFamilyTree): a
    // grandchild behind a phantom intermediate is re-parented here so the tree
    // and branch-collapse stay intact. "" for the root.
    parentID: typeof report?.parentID === "string" ? report.parentID : "",
    // True depth from the root (0 = root, phantom hops counted), clamped to the
    // shared cap so indentation matches familyDepth() and cannot run away. The
    // panel indents by this; it is optional on the wire (an older server does
    // not emit it).
    depth:
      typeof report?.depth === "number" && report.depth >= 0
        ? Math.min(FAMILY_DEPTH_CAP, Math.floor(report.depth))
        : 0,
    agent: typeof report?.agent === "string" ? report.agent : "",
    modelID: typeof report?.modelID === "string" ? report.modelID : "",
    providerID: typeof report?.providerID === "string" ? report.providerID : "",
    ctx: num(report?.ctxTokens),
    input: num(report?.inputTokens),
    // Cumulative lifetime spend (survives compaction) and its cost.
    lifetime: num(report?.lifetimeTokens),
    lifetimeCost: num(report?.lifetimeCost),
    usable: num(report?.usable),
    reserve: num(report?.reserve),
    user: num(c.user),
    assistant: num(c.assistant),
    reasoning: num(c.reasoning),
    toolArgs: num(c.toolArgs),
    toolOut: num(c.toolOut),
    system: num(c.system),
    toolSchemas: num(c.toolSchemas),
    // 2.1.3 owner rework: the 9th category cell (media and other partition
    // the residual; an older server that does not emit it flattens to 0).
    media: num(c.media),
    other: num(c.other),
    // 2.1.3: flattened media metadata (see `media` above).
    mediaItems: media ? media.items : 0,
    mediaBytes: media ? media.bytes : 0,
    source: typeof report?.source === "string" ? report.source : "",
    updatedAt: typeof report?.updatedAt === "string" ? report.updatedAt : "",
    // "First launch" sort key: host session creation when known, else the first
    // write this plugin made (firstSeenAt). "" = unknown.
    startedAt: typeof report?.startedAt === "string" ? report.startedAt : "",
    stale: report?.compactStale === true,
    // B17: the ctx figure is a char estimate from the context hook (shown before
    // the first completed step). The panel and pill label it "(est)".
    est: report?.est === true,
    // B9: pre-compaction snapshot. preCtx = ctx before last compaction.
    // preDenom = usable window AT CAPTURE TIME (the percentage denominator;
    // legacy entries without it fall back to the current usable).
    // preSource = "compaction-hook" | "event-snapshot" | "persisted-borrow".
    preCtx: pre && typeof pre.ctx === "number" && pre.ctx > 0 ? pre.ctx : 0,
    preDenom:
      pre && typeof pre.denom === "number" && pre.denom > 0
        ? pre.denom
        : pre && num(report?.usable) > 0
          ? num(report?.usable)
          : 0,
    preSource:
      pre && typeof pre.source === "string" ? pre.source : "",
  };
}

// A row is worth showing only when the session has been measured at least once:
// no tokens, no window and no timestamp means "never seen by this plugin" (a
// foreign or already-pruned session), and a full row of zeros would read as a
// real, empty context. The GUI turns an empty list into its empty state.
function hasMeasurement(row) {
  return row.ctx > 0 || row.usable > 0 || row.updatedAt !== "" || row.lifetime > 0;
}

// ---------------------------------------------------------------------------
// XS-1 (2.1.4, upstream request #58024): cross-session aggregate for the
// Desktop panel. The panel's rows describe ONE family (the open session and
// its descendants); this aggregates every measured session the process sees in
// state.json - all projects/roots of this plugin instance - and derives a
// prompt-cache hit rate from the persisted pairs. PURE: one pass over the
// entry list, no I/O (the caller reads the snapshot it already reads for the
// family walk). Exported for the unit harness.
//
// Honesty rules (the issue explicitly asks for them): a figure that cannot be
// computed is null, and the GUI renders "not reported" / "n/a" - never a fake
// 0. `cacheInputTokens` is the sum of the persisted FULL-prompt pair anchors
// (state.json `cacheInput`, 2.0.6+): a pair is valid only when its anchor is a
// finite number <= the entry's own full-prompt `input` (the same pairing
// contract the hit-rate gate uses on live lines); entries written before the
// pairing existed carry no anchor and are excluded. `lifetimeTokens` is null
// when NO entry reports it (2.0.8+, host `session.usage.updated`; may be
// absent on old entries) rather than a misleading 0.
function computeCrossSessionStats(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const sessionIDs = new Set();
  let inputTokens = 0;
  let cacheInputTokens = 0;
  let pairInputTokens = 0;
  let hasValidPair = false;
  let lifetimeTokens = 0;
  let hasLifetime = false;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const input = num(entry.input);
    // Same phantom filter the family walk uses - the canonical predicate
    // (isEmptyStateEntry: zero categories, no ctx/input AND no lifetime
    // total; a session that only reported usage still owns its honest
    // figure). Reusing the one predicate keeps this classification from
    // diverging from BFS discovery / the B19 aggregation.
    if (isEmptyStateEntry(entry)) continue;
    if (typeof entry.sessionID === "string" && entry.sessionID) {
      sessionIDs.add(entry.sessionID);
    }
    // state.json is user-writable and treated as untrusted (the sumCtx
    // stance): a negative figure is garbage, not a measurement - it must not
    // poison the sums or the rate's denominator.
    if (input >= 0) {
      inputTokens += input;
      const cacheInput = entry.cacheInput;
      if (
        typeof cacheInput === "number" &&
        Number.isFinite(cacheInput) &&
        cacheInput >= 0 &&
        cacheInput <= input
      ) {
        cacheInputTokens += cacheInput;
        // The rate counts this entry's prompt in its denominator: the panel
        // promises "across sessions with a reported cache pair", and sessions
        // without a valid pair would silently deflate the number.
        pairInputTokens += input;
        hasValidPair = true;
      }
    }
    const lifetime = entry.lifetimeTokens;
    if (typeof lifetime === "number" && Number.isFinite(lifetime) && lifetime >= 0) {
      lifetimeTokens += lifetime;
      hasLifetime = true;
    }
  }
  return {
    sessions: sessionIDs.size,
    inputTokens,
    cacheInputTokens: hasValidPair ? cacheInputTokens : null,
    // Denominator = prompts of the PAIR-VALID sessions only (see above).
    hitRate:
      hasValidPair && pairInputTokens > 0
        ? cacheInputTokens / pairInputTokens
        : null,
    lifetimeTokens: hasLifetime ? lifetimeTokens : null,
  };
}

// The wire keeps the established "no nulls" contract shape where it can, but
// the honest n/a figures must NOT flatten to 0 (that is the fake percentage
// the issue forbids), so a null figure is OMITTED from the cross object
// instead: the panel treats an absent optional field as "not reported" (the
// same tolerance an older server gets for the whole `cross` field).
function toWireCross(stats) {
  if (!stats || typeof stats !== "object") return undefined;
  const cross = {
    sessions: num(stats.sessions),
    inputTokens: num(stats.inputTokens),
  };
  if (stats.cacheInputTokens != null) {
    cross.cacheInputTokens = num(stats.cacheInputTokens);
  }
  if (stats.hitRate != null) {
    cross.hitRate = num(stats.hitRate);
  }
  if (stats.lifetimeTokens != null) {
    cross.lifetimeTokens = num(stats.lifetimeTokens);
  }
  return cross;
}

// Registers the contract on a V2 plugin context. Returns the registration (so
// the caller can keep it alive / dispose it) or null when this host has no RPC
// support (opencode 2.0.x), does not provide `@opencode/plugin/rpc`, or the
// registration failed.

async function registerDesktopRpc(ctx) {
  try {
    if (!ctx?.rpc || typeof ctx.rpc.register !== "function") return null;
    const { DesktopContextRpc } = await import("./rpc.js");
    return await ctx.rpc.register(DesktopContextRpc, {
      family: async (input) => {
        const sessionID =
          input && typeof input.sessionID === "string" ? input.sessionID : "";
        const maxRows = maxFamilyRows();
        const snapshot = readStateSnapshot();
        // XS-1 (2.1.4): additive optional aggregate over the WHOLE state.json
        // snapshot (every measured session this process sees, not just the
        // open family). Same cached read the family collection uses - no new
        // I/O pattern. It rides EVERY answer, including the empty
        // early-returns below: a fresh session showing "No measurement yet"
        // is exactly where the "All sessions" line is most useful. Optional
        // on the wire: an older GUI bundle that does not know the field keeps
        // working unchanged.
        const cross = toWireCross(
          computeCrossSessionStats(Object.values(snapshot)),
        );
        if (!sessionID) {
          return { rows: [], maxRows, cross };
        }
        const { root, children } = await collectFamilyReports(
          ctx,
          sessionID,
          DESKTOP_COLLECT_BUDGET_MS,
        );
        const rootRow = toDesktopRow(root);
        if (!hasMeasurement(rootRow)) {
          return { rows: [], maxRows, cross };
        }
        const rows = [
          rootRow,
          ...children.map(toDesktopRow).filter(hasMeasurement),
        ];
        return { rows, maxRows, cross };
      },
    });
  } catch (err) {
    logErr("desktop RPC registration failed", err);
    return null;
  }
}

export {
  computeCrossSessionStats,
  registerDesktopRpc,
  toDesktopRow,
};
