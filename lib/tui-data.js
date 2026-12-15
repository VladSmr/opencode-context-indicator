// lib/tui-data.js
//
// Data layer for the TUI entry (tui.ts): the state.json bridge (readSnapshot /
// isEmptyEntry / collectFamily), the shared formatting helpers (fmt / num / fit
// / updatedAt) and the family walk. Plain JS with JSDoc — same shape as
// lib/contributors.js — so tui.ts stays a thin setup shell and the node tooling
// (resolve gate, unit tests) can import it without a transform.
//
// These helpers must stay free of solid-js / @opentui imports: the TUI host
// bridges those modules only for the plugin bundle, and keeping this file pure
// means it also loads anywhere node does.
//
// state.json shape (written by writeStateFile() in index.js, untrusted input):
//   { [sessionID]: { sessionID, parentID, role, agent, model, providerID,
//     ctx, input, usable, reserve, limit, reasoning, lifetimeTokens,
//     lifetimeCost, lifetimeAt, categories{...9 cells incl. media},
//     media{items,bytes} (2.1.3 media metadata; absent when no media),
//     toolOutByTool{name->tokens}, compactedAt, compactStale, updatedAt } }
// The authoritative TS mirror of the entry shape is the `StateEntry` interface
// in lib/tui-data.d.ts — keep the two structurally compatible.

import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSafeSessionKey, safeMedia, sumCategories } from "./estimate.js";
import {
  fmt,
  num,
  splitFamily,
  MAX_FAMILY_ROWS,
  familyTail,
  sumCtx,
  subtreeTotals,
  sumLifetime,
  compactionLeftOf,
  humanBytes,
  mediaDetail,
  mediaRow,
} from "./format.js";

// Re-exported so the panel keeps importing it from this module; the
// implementation is the shared one (lib/estimate.js) — no second copy to drift.
export { toolOutEntries } from "./estimate.js";

// Same for the number helpers: lib/format.js is pure (no node builtins), so the
// Desktop GUI bundle can inline it, while the panel keeps importing them here.
export { fmt, num, splitFamily, MAX_FAMILY_ROWS, familyTail, sumCtx, subtreeTotals, sumLifetime };

// Media row helpers (2.1.3): the same shared implementations, re-exported
// for the sidebar and pinned by the harness next to mediaRowOf below.
export { humanBytes, mediaDetail, mediaRow };

// Compose the `ctx` cell. A subagent that spawned its own subagents spent tokens
// across all of them, and each of those is a SEPARATE row with its own window, so
// the plain own `ctx` under-reports the branch it owns. When the row's subtree
// holds more than one session, print `own(all)` - the subtree total in
// parentheses. Each session keeps its own window, so this is token spend, not one
// window's fill; the percentage of a single window is meaningless for the sum, so
// it is dropped for those rows. A plain row keeps `own (pct)`, as before.
// Pure (no host imports) so the unit harness pins it.
export function ctxCell(own, sub, denom) {
  const o = Math.max(0, num(own))
  if (sub && num(sub.sessions) > 1) {
    const total = Math.max(o, num(sub.ctx))
    return `${fmtCompact(o)}(${fmtCompact(total)})`
  }
  const d = num(denom)
  return d > 0 ? `${fmt(o)} (${Math.round((o / d) * 100)}%)` : fmt(o)
}

// Integer k/M form for the `own(all)` cell: the 12-column ctx cell cannot hold
// two one-decimal values plus the parentheses at 6 digits each, so a summed
// branch total rounds to whole k/M (detail stays in the Desktop panel). Width
// stays <= 10 for any realistic value, so fit() never has to cut the closing
// parenthesis.
function fmtCompact(n) {
  const abs = Math.abs(n)
  if (abs >= 999_950) return `${Math.round(n / 1e6)}M`
  if (abs >= 1000) {
    const k = Math.round(n / 1000)
    // 999_500..999_949 round to 1000k; print 1M instead of a bogus "1000k".
    if (k >= 1000) return `${Math.round(n / 1e6)}M`
    return `${k}k`
  }
  return String(Math.round(n))
}

export const STATE_FILE =
  process.env.OPENCODE_CONTEXT_INDICATOR_STATE_FILE ||
  join(tmpdir(), "opencode-context-indicator-state.json");

export const POLL_MS = 1000;

// Whole state.json snapshot ({ sessionID: entry }) or {} on any error. The
// sidebar resolves one entry from it and the breakdown panel walks the
// parentID family over it. Never throws - a missing / empty / corrupt
// file simply yields {}.
//
// Cache: the file is up to STATE_MAX_BYTES (20 MB) and every TUI instance
// re-reads it once per POLL_MS, so a bare readFileSync + JSON.parse every tick
// would burn the CPU on an unchanged file (actual writes are throttled). We
// parse only when statSync's mtimeMs/size changed (another instance's write
// bumps both), and return a fresh SHALLOW COPY each call: callers rely on a new
// reference per tick to re-read live host data, and the shallow copy keeps the
// TOP-LEVEL map private. The nested entry objects are SHARED and must stay
// read-only (no consumer mutates them; the writer parses its own fresh copy).
// The parsed tree stays resident until the next write replaces it (bounded by
// the 20 MB cap) - cheaper than re-parsing every tick.
let snapshotCache = null; // { mtimeMs, size, value }
export function readSnapshot() {
  let stat
  try {
    stat = statSync(STATE_FILE)
  } catch {
    return {}
  }
  let value
  if (
    snapshotCache &&
    snapshotCache.mtimeMs === stat.mtimeMs &&
    snapshotCache.size === stat.size
  ) {
    value = snapshotCache.value
  } else {
    value = {}
    try {
      const raw = readFileSync(STATE_FILE, "utf8")
      const all = JSON.parse(raw)
      if (all && typeof all === "object" && !Array.isArray(all)) {
        // Rebuild into a fresh plain object: drops prototype-poisoning keys
        // (__proto__ / constructor / prototype) and non-object entries in one pass.
        const clean = {}
        for (const [k, v] of Object.entries(all)) {
          if (isSafeSessionKey(k) && v && typeof v === "object") clean[k] = v
        }
        value = clean
      }
    } catch {
      value = {}
    }
    snapshotCache = { mtimeMs: stat.mtimeMs, size: stat.size, value }
  }
  return { ...value }
}

// True when an entry carries no measured tokens at all (a registered session
// that never served a step). Mirrors isEmptyStateEntry() in lib/state.js:
// `categories` is always persisted, so the emptiness test SUMS its fields —
// a missing categories object is not the only trigger. `system` / `toolSchemas`
// may legitimately be null, hence the num() coercion.
function isEmptyEntry(e) {
  return (
    sumCategories(e?.categories) === 0 &&
    num(e?.ctx) === 0 &&
    num(e?.input) === 0 &&
    // A lifetime total alone still counts as a measurement (the session
    // reported usage but its window fill was not measured here).
    num(e?.lifetimeTokens) === 0
  )
}

// The panel row set: the root entry (panel.sessionID) plus every entry whose
// parentID chain reaches it, breadth-first. A small local walk over the snapshot
// — the server's collectDescendantSessionIDs lives in lib/state.js and is NOT
// imported here (the TUI entry stays independent of the server code by design). A
// phantom node (no tokens, see isEmptyEntry) is not emitted, but traversal still
// descends through it so real grandchildren behind it are found. `seen` guards
// against cycles (parentID loops) and double-listing.
export function collectFamily(snapshot, rootID) {
  const out = []
  // hasOwnProperty guard: a host-supplied rootID of "__proto__"/"constructor"
  // must never resolve through the prototype chain into a phantom row.
  const root = Object.prototype.hasOwnProperty.call(snapshot, rootID)
    ? snapshot[rootID]
    : undefined
  if (root && typeof root === "object") out.push(root)
  const seen = new Set([rootID])
  const queue = [rootID]
  // Index the snapshot by parentID once (O(n)) instead of an O(n) scan per node.
  const byParent = new Map()
  for (const [id, e] of Object.entries(snapshot)) {
    const pid = e?.parentID
    if (!pid || typeof pid !== "string") continue
    const kids = byParent.get(pid)
    if (kids) kids.push(id)
    else byParent.set(pid, [id])
  }
  while (queue.length > 0) {
    const cur = queue.shift()
    const kids = byParent.get(cur)
    if (!kids) continue
    for (const id of kids) {
      if (!id || seen.has(id)) continue
      seen.add(id)
      const e = snapshot[id]
      if (e && !isEmptyEntry(e)) out.push(e)
      queue.push(id) // descend through phantom parents too
    }
  }
  return out
}

// Code-point-safe column fit: truncate on code points (never splitting a
// surrogate pair at a column boundary), mark a truncated cell with a trailing
// "~" so clipping is VISIBLE (a silently clipped cell reads as two columns
// colliding), then pad to the column width.
export function fit(s, w) {
  const cps = Array.from(s)
  if (cps.length > w) return `${cps.slice(0, Math.max(0, w - 1)).join("")}~`
  return s.padEnd(w)
}

// Compose the `updated` cell. The stale marker is appended AFTER fitting: fit()
// cuts the tail and replaces it with "~", so a marker folded into the fitted
// string would disappear at the first narrow width - while the legend line below
// the table would still advertise it. The time cell keeps at least 5 columns.
export function updatedCell(iso, stale, width, est) {
  // stale wins over est: a stale row has a REAL pre-compaction measurement, so
  // labelling it "(est)" would be wrong; est is only the "not measured yet" hint.
  const marker = stale === true ? " *" : est === true ? " e" : ""
  const timeW = Math.max(5, width - marker.length)
  return fit(updatedAt(iso), timeW) + marker
}

// Deterministic clock for the updated column: HH:MM:SS in LOCAL time, built
// from the Date getters instead of toLocaleTimeString(). toLocaleTimeString()
// follows the host locale (AM/PM, dots, seconds dropped) and can exceed the
// column width - the sidebar and the `/cx` row then lose their alignment on
// non-en-US machines.
export function updatedAt(iso) {
  if (!iso) return "?"
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return "?"
    const pad = (n) => String(n).padStart(2, "0")
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return "?"
  }
}

// Panel column layout (monospace), derived from the host-provided panel width so
// cells never collide on narrow terminals. Pure math (no JSX, no host imports),
// so the unit harness can assert the row never grows past the panel.
//
// Columns: role | model | ctx | cost | updated, four 2-column gutters.
//
// Width budget (row = role + model + ctx + cost + updated + 4 gutters):
//   - the `updated` cell takes 10 columns (HH:MM:SS + " *") only when that
//     leaves the model cell at its 8-column floor, otherwise 8 (the marker then
//     elides the seconds) - growing it must never push the row past the panel;
//   - the model cell absorbs whatever is left above its floor;
//   - if both floors bind (narrow panels), the ROLE cell gives back the
//     difference down to its own floor: without that clawback the row landed on
//     an exact fit at w=60..62, and an exact fit is what clipped the last cell
//     (the stale marker) in the first place;
//   - PANEL_SAFE_COLUMNS is therefore preserved for every width >= 57; at 56
//     the role floor stops the clawback and the row is an exact fit.
// Below 56 columns the fixed columns (ctx 12 + cost 8 + updated 8 + four
// gutters) plus the role/model floors no longer fit; the host clips the right
// edge there.
const PANEL_GUTTER = 2
const PANEL_CTX_WIDTH = 12
const PANEL_COST_WIDTH = 8
// One spare column: the host adds its own padding/border around a panel and an
// exact fit let the last cell land on the right edge (clipped on some widths).
const PANEL_SAFE_COLUMNS = 1
// Model cell floor: a model name shorter than this is unreadable.
const PANEL_MIN_MODEL_W = 8
// Role cell floor: `subagent-12` is the longest role label we print.
const PANEL_MIN_ROLE_W = 12
// `HH:MM:SS` is 8 columns; the stale marker needs 2 more.
const PANEL_TIME_W = 8
const PANEL_TIME_STALE_W = 10

export function panelLayout(panelWidth) {
  const w = num(panelWidth) > 0 ? num(panelWidth) : 60
  const ctxW = PANEL_CTX_WIDTH
  const costW = PANEL_COST_WIDTH
  const gutters = 4 * PANEL_GUTTER
  let roleW = Math.max(PANEL_MIN_ROLE_W, Math.min(20, Math.floor(w * 0.28)))
  const usable = w - PANEL_SAFE_COLUMNS - roleW - ctxW - costW - gutters
  // Prefer the full `HH:MM:SS` + " *" cell. When that does not leave the model
  // cell its floor, fall back to the 8-column time cell: the marker then elides
  // the SECONDS instead of the row overrunning the panel (which clipped the very
  // marker the legend explains).
  const updW =
    usable - PANEL_TIME_STALE_W >= PANEL_MIN_MODEL_W
      ? PANEL_TIME_STALE_W
      : PANEL_TIME_W
  const modelW = Math.max(PANEL_MIN_MODEL_W, usable - updW)
  // Both floors binding (narrow panel) made the row an EXACT fit: the model
  // floor ate PANEL_SAFE_COLUMNS and the last cell again landed on the panel
  // edge. Take the difference back from the role cell instead - it is prose and
  // elides gracefully, and the safe column survives.
  const total = roleW + modelW + ctxW + costW + updW + gutters
  const over = total - (w - PANEL_SAFE_COLUMNS)
  if (over > 0) {
    roleW = Math.max(PANEL_MIN_ROLE_W, roleW - over)
  }
  return {
    roleW,
    modelW,
    ctxW,
    costW,
    updW,
    gutter: " ".repeat(PANEL_GUTTER),
  }
}

// ---------------------------------------------------------------------------
// Composer pill (`prompt.footer.status` slot).
// ---------------------------------------------------------------------------

// B22: the capsule / Desktop pill tones are anchored to the COMPACTION TRIGGER,
// not to raw occupancy: they mean "approaching compaction". The thresholds are
// the share of the usable window still LEFT (usable - ctx), boundary inclusive:
// warning when <= 25% remains, danger when <= 10% remains. Same numbers as the
// Desktop pill (gui/index.tsx PILL_* constants). Kept in ONE place for the TUI
// and mirrored there on purpose - the GUI bundle is separate (it cannot import
// this node module), but a divergence in the two numbers reads as a bug.
export const COMPACTION_WARN_LEFT_PERCENT = 25;
export const COMPACTION_DANGER_LEFT_PERCENT = 10;

// One-line usage capsule: `{ percent, label, tone }`, or null when the entry
// has no usable window (no data yet, a fresh session, or a model without a
// limit). Pure and dependency-free so the unit harness can pin the thresholds.
export function composerStatus(entry) {
  if (!entry || typeof entry !== "object") return null;
  const usable = num(entry.usable);
  const ctx = num(entry.ctx);
  if (!(usable > 0) || ctx < 0) return null;
  const share = (ctx / usable) * 100;
  if (!Number.isFinite(share)) return null;
  const percent = Math.round(share);
  // B22: the TONE reads the distance to the compaction trigger (the share of
  // the usable window still left); the label keeps the used-percentage so the
  // displayed number does not change shape.
  const leftPct = ((usable - ctx) / usable) * 100;
  return {
    percent,
    label: `${percent}% ctx`,
    // B17: the number is a char estimate from the context hook, not provider
    // usage yet. The composer appends "(est)"; the Desktop pill does too.
    est: entry.est === true,
    tone:
      leftPct <= COMPACTION_DANGER_LEFT_PERCENT
        ? "danger"
        : leftPct <= COMPACTION_WARN_LEFT_PERCENT
          ? "warning"
          : undefined,
  };
}

// ---------------------------------------------------------------------------
// /cx compact-at line (B20).
// ---------------------------------------------------------------------------

// The ONE composition of the panel's compact-at row, shared by lib/tui-panel.ts
// and pinned directly by the unit harness (T99) - no second string copy to
// drift. Pure: `root` is the root entry's `{ ctx, usable, reserve }`-ish shape
// (every field optional, `root` itself may be null/undefined on a cold panel).
// Shape: `  compact at 200.0k (23.0k reserve) - ~46.0k left (23%)`. The B20
// tail uses the SHORT "left" form on purpose: in this line's context ("compact
// at ...") it is unambiguous, and it keeps the worst case inside panelLayout's
// 60-column default grid (the sidebar and the Desktop meta row render the full
// `~46.0k to compaction (23%)` label instead). The tail is omitted when the
// distance is not computable (no usable window) - never a zero placeholder.
export function compactLineOf(root) {
  const left =
    root == null ? null : compactionLeftOf(num(root.ctx), num(root.usable));
  return (
    "  compact at " +
    fmt(num(root?.usable)) +
    (num(root?.reserve) > 0
      ? " (" + fmt(num(root?.reserve)) + " reserve)"
      : "") +
    (left ? ` - ~${fmt(left.left)} left (${left.pct}%)` : "")
  );
}

// ---------------------------------------------------------------------------
// Residual row (2.1.3): the `other`/`media` relabel.
// ---------------------------------------------------------------------------

// The ONE composition of the sidebar's media category row, shared with the
// unit harness. 2.1.3 owner rework: media is a TRUE 9th category - `media`
// and `other` partition the residual, so the sidebar renders a FIXED media
// row (the `categories.media` cell, 0 in media-free sessions) and `other`
// keeps its own row. The row VALUE is the cell; `detail` is the muted
// items+bytes annotation from the per-measurement metadata, read through the
// ONE sanitiser (safeMedia, lib/estimate.js) like every other surface - a
// missing / null / malformed / over-cap metadata reads as "no media" (an
// empty detail, the cell value still printed as-is). Pure; the sidebar calls
// it inside getters so the annotation reacts on the next poll.
export function mediaRowOf(entry) {
  const media = safeMedia(entry?.media);
  return mediaRow(
    media ? media.items : 0,
    media ? media.bytes : 0,
    entry?.categories?.media,
  );
}
