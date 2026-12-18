// gui/gui-format.js
//
// CommonJS port of lib/format.js for the Psychoscript plugin VM (OI-2, 2.1.5).
// The VM's require() binds only the host modules (@opencode/plugin,
// @opencode/ui, @rune/signal) and local ./ files - and lib/*.js are ESM
// ("export function"), which the VM cannot load. This file is therefore a
// 1:1 copy of lib/format.js with `module.exports` instead of `export`,
// comment-for-comment faithful: the TUI and the unit gate test the original,
// and any drift between the two copies is a bug.
//
// The one addition is ROW_PROPERTIES / normalizeRow at the bottom: the wire
// row shape from lib/rpc.js (its DESKTOP_ROW_KEYS), so the panel normalizes
// incoming RPC rows against the same key list the server builds with. The
// gate (d) T30-style check compares this list with lib/rpc.js's
// DESKTOP_ROW_KEYS on every run.

// Compact token count: 12846 -> "12.8k", 940 -> "940", 10300000 -> "10.3M".
// The millions step matters for family totals: one measured family added up to
// 10.3M tokens across 146 sessions, and "10328.7k" is both unreadable and too
// wide for the TUI panel. The 999_950 boundary keeps 999999 from printing as
// "1000.0k".
function fmt(n) {
  if (!Number.isFinite(n)) return "0"
  const abs = Math.abs(n)
  if (abs >= 999950) return `${(n / 1e6).toFixed(1)}M`
  return abs >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n))
}

// Coerce any untrusted value (state.json is user-writable) to a finite number.
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

// Sum of each session's own context usage across a family. Every session has its
// OWN window, so this is a total of tokens used, not one window's occupancy;
// non-finite and negative values are ignored (rows can come from state.json).
function sumCtx(rows) {
  let total = 0
  for (const r of Array.isArray(rows) ? rows : []) {
    const n = num(r && typeof r === "object" ? r.ctx : null)
    if (n > 0) total += n
  }
  return total
}

// Sum of each session's CUMULATIVE lifetime token spend across a family - the
// host's `session.usage.updated` totals (prompt incl. cache + output +
// reasoning), which survive compaction and never reset. Unlike sumCtx() this is
// the whole volume every session in the family ever burned, not the current
// window fills. Non-finite and negative values are ignored (rows are untrusted
// state.json).
function sumLifetime(rows) {
  let total = 0
  for (const r of Array.isArray(rows) ? rows : []) {
    const n = num(r && typeof r === "object" ? r.lifetimeTokens : null)
    if (n > 0) total += n
  }
  return total
}

// How many CHILD rows the TUI /cx panel and the Desktop tab render before the
// "+N more" tail. One measured family had 145 subagent sessions: the total row
// is pinned above the list, but the list itself was several screens long.
const MAX_FAMILY_ROWS = 20

// Visible-row cap for the family lists on BOTH surfaces. The env override lets
// a user raise (or lift, with a large number) the cap without a rebuild:
// OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS=500. Read at CALL time so a
// long-lived host process picks the value up on the next render. The VM has no
// `process` global - the panel passes the server's maxRows (sent over the RPC)
// as the `limit` argument instead; this fallback only answers the default.
function maxFamilyRows() {
  return MAX_FAMILY_ROWS
}

// Split a family walk (root first, children in walk order) into the rows both
// surfaces render and the tail. Children are sorted heaviest-first so the
// sessions that actually eat a window are the ones kept; the root never counts
// against the cap. `hiddenCtx` keeps the tail honest: the total row still sums
// EVERY row (sumCtx), and the tail says what the hidden rows add up to.
function splitFamily(rows, limit) {
  const list = Array.isArray(rows) ? rows : []
  const cap =
    Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : MAX_FAMILY_ROWS
  const root = list.length > 0 ? list[0] : null
  const children = list.slice(1).sort((a, b) => num(b && b.ctx) - num(a && a.ctx))
  const shown = children.slice(0, cap)
  const hidden = children.slice(shown.length)
  return { root: root, shown: shown, hidden: hidden, hiddenCtx: sumCtx(hidden) }
}

// One-line summary of the rows a surface does NOT render. `hidden` is the array
// splitFamily() returned, `total` is the whole family sum (sumCtx(rows)). The
// text is what the TUI prints; the desktop tail uses the parts (it lays count
// and amount out in two columns). `percent` is null when the total is not a
// usable denominator, and the text then omits the share instead of printing
// "(NaN%)" or "(0%)" for an empty family.
function familyTail(hidden, total) {
  const rows = Array.isArray(hidden) ? hidden : []
  const hiddenCtx = sumCtx(rows)
  const pct = Number.isFinite(total) && total > 0 ? Math.round((hiddenCtx / total) * 100) : null
  const text = `+${rows.length} more - ${fmt(hiddenCtx)}${pct === null ? "" : ` (${pct}%)`}`
  return { count: rows.length, hiddenCtx: hiddenCtx, percent: pct, text: text }
}

// Sort modes of the Desktop subagent list. `tree` nests each row directly under
// its parent (depth-first pre-order over parentID, siblings in input order), so a
// collapsed branch always hides the rows a reader sees right below the toggled
// row - the server's BFS order interleaves levels, which left a visible caret
// whose descendants sat past the display cap, so expanding it changed nothing.
// `size` is splitFamily's heaviest-first order; `start` = first launch
// (startedAt ascending, unknown last); `recent` = last response (updatedAt
// descending, unknown last). Returns a new array; the input is never mutated.
function sortFamilyRows(rows, mode) {
  const list = Array.isArray(rows) ? rows.slice() : []
  if (mode === "tree") {
    // The root row is passed separately (callers hand in visible.slice(1)), so a
    // row whose parent is not in this slice is a top-level entry. Cycle-safe:
    // rows unreachable from a top-level row are appended in input order. A
    // duplicate session id collapses to its first row (one session, one row);
    // rows with no id are deduplicated by identity so appending never doubles
    // one.
    const ids = new Set()
    const parentOf = new Map()
    for (const row of list) {
      const id = row && typeof row.sessionID === "string" ? row.sessionID : ""
      if (!id) continue
      ids.add(id)
      parentOf.set(id, typeof row.parentID === "string" ? row.parentID : "")
    }
    const children = new Map()
    const top = []
    for (const row of list) {
      const id = row && typeof row.sessionID === "string" ? row.sessionID : ""
      const pid = id ? parentOf.get(id) : ""
      if (pid && pid !== id && ids.has(pid)) {
        const kids = children.get(pid)
        if (kids) kids.push(row)
        else children.set(pid, [row])
      } else {
        top.push(row)
      }
    }
    const out = []
    const seen = new Set()
    const done = new Set()
    const visit = (row) => {
      const id = row && typeof row.sessionID === "string" ? row.sessionID : ""
      if (id) {
        if (seen.has(id)) return
        seen.add(id)
      } else {
        if (done.has(row)) return
        done.add(row)
      }
      out.push(row)
      const kids = id ? children.get(id) : undefined
      if (kids) for (const kid of kids) visit(kid)
    }
    for (const row of top) visit(row)
    for (const row of list) visit(row)
    return out
  }
  if (mode !== "start" && mode !== "recent") return list
  const key = mode === "start" ? "startedAt" : "updatedAt"
  const ms = (row) => {
    const raw = row && typeof row[key] === "string" ? row[key] : ""
    const value = raw ? Date.parse(raw) : NaN
    return Number.isFinite(value) ? value : null
  }
  list.sort((a, b) => {
    const ta = ms(a)
    const tb = ms(b)
    if (ta === null && tb === null) return 0
    if (ta === null) return 1
    if (tb === null) return -1
    return mode === "start" ? ta - tb : tb - ta
  })
  return list
}

// Hard cap on a family row's depth. Indentation is `depth * points`, and the
// panel polls a possibly-merged state.json every 1.5 s, so a pathological chain
// must not push padding off the chart (or differ between the server-resolved
// depth and the familyDepth() fallback). Both paths clamp to this same value.
const FAMILY_DEPTH_CAP = 32

// Depth of a family row counted from the root: the root is 0, a direct child 1,
// a grandchild 2. The Desktop panel indents by this, so subagents of subagents
// read as a tree instead of a flat list.
//
// CONTRACT: this is the CLIENT-SIDE FALLBACK used only when the server did not
// resolve a `depth` onto the row (an older server). It walks the parentID
// edges PRESENT IN `rows`, so a grandchild sitting behind a phantom (unmeasured)
// intermediate under-counts by the phantom hop. That is an accepted transient
// cosmetic of a mixed-version install (window newer than server) lasting one
// upgrade; the fallback must never guess hops it cannot see, so the missing
// link is simply not counted.
//
// The walk is defensive on purpose: a state file can hold a cycle or an orphan
// whose chain never reaches the root, and the panel polls it every 1.5 s, so the
// loop is bounded (maxDepth) and remembers visited ids. A row that is not in
// `rows` (or a non-array) answers 0.
function familyDepth(rows, sessionID, maxDepth) {
  if (!Array.isArray(rows) || rows.length === 0) return 0
  const cap = Number.isFinite(maxDepth) && maxDepth >= 0 ? maxDepth : FAMILY_DEPTH_CAP
  const parentOf = new Map()
  for (const row of rows) {
    if (row && typeof row.sessionID === "string") {
      parentOf.set(row.sessionID, typeof row.parentID === "string" ? row.parentID : null)
    }
  }
  const rootID = rows[0] && rows[0].sessionID
  const seen = new Set()
  let depth = 0
  let cur = sessionID
  while (cur && cur !== rootID && depth < cap && !seen.has(cur)) {
    seen.add(cur)
    const next = parentOf.get(cur)
    if (!next) break
    cur = next
    depth += 1
  }
  return depth
}

// Per-session aggregate over the row's OWN subtree: the session plus every
// descendant below it. A subagent that spawned its own subagents spent tokens
// across all of them, and each of those has its own window, so the plain `ctx`
// of the parent under-reports the family it owns. Returns
// Map<sessionID, { ctx, sessions, own, lifetime, ownLifetime }> where `ctx` is
// the subtree window fill sum, `sessions` the number of sessions counted (self
// included), `own` the session's own `ctx`, `lifetime` the subtree's cumulative
// lifetime token spend (survives compaction) and `ownLifetime` the session's own.
// Cycle-safe: a parentID loop contributes each node once.
function subtreeTotals(rows) {
  const list = Array.isArray(rows) ? rows : []
  const ctxOf = new Map()
  const ltOf = new Map()
  const byParent = new Map()
  const ids = []
  for (const row of list) {
    if (!row || typeof row.sessionID !== "string") continue
    ids.push(row.sessionID)
    ctxOf.set(row.sessionID, Math.max(0, num(row.ctx)))
    ltOf.set(row.sessionID, Math.max(0, num(row.lifetimeTokens)))
    const pid = typeof row.parentID === "string" ? row.parentID : ""
    if (!pid) continue
    const kids = byParent.get(pid)
    if (kids) kids.push(row.sessionID)
    else byParent.set(pid, [row.sessionID])
  }
  const memo = new Map()
  const compute = (start) => {
    const stack = [{ id: start, state: 0 }]
    const onPath = new Set()
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      if (memo.has(frame.id)) {
        stack.pop()
        continue
      }
      const kids = byParent.get(frame.id) || []
      if (frame.state === 0) {
        onPath.add(frame.id)
        frame.state = 1
        // Push children last-first so the pop order matches the walk order.
        for (let i = kids.length - 1; i >= 0; i -= 1) {
          const kid = kids[i]
          if (kid !== frame.id && !memo.has(kid) && !onPath.has(kid)) {
            stack.push({ id: kid, state: 0 })
          }
        }
        continue
      }
      let ctx = ctxOf.get(frame.id) || 0
      let lifetime = ltOf.get(frame.id) || 0
      let sessions = 1
      for (const kid of kids) {
        if (kid === frame.id) continue
        const child = memo.get(kid)
        if (!child) continue // a back-edge of a cycle: already counted above
        ctx += child.ctx
        lifetime += child.lifetime
        sessions += child.sessions
      }
      memo.set(frame.id, {
        ctx: ctx,
        sessions: sessions,
        own: ctxOf.get(frame.id) || 0,
        lifetime: lifetime,
        ownLifetime: ltOf.get(frame.id) || 0,
      })
      onPath.delete(frame.id)
      stack.pop()
    }
  }
  for (const id of ids) if (!memo.has(id)) compute(id)
  return memo
}

// The family walk on the server resolves the tree across PHANTOM intermediate
// sessions and stamps every row with its TRUE depth, so the panel does not need
// resolveFamilyTree() here (the lib copy mutates rows against a state.json
// snapshot the window never sees). Rows arrive with `depth` already resolved;
// an older server omits it and the panel falls back to familyDepth().
// (Ported surface kept minimal on purpose - see the header comment.)

// Rows hidden by a collapsed branch. `collapsed` holds session ids whose
// DESCENDANTS (not the row itself) are hidden; the root can never be hidden.
// Works in every sort mode: the panel filters the family first and sorts after,
// so a collapsed branch disappears regardless of the visible order. Returns a
// new array; the input is never mutated. `hidden` is the number of descendants
// removed (0 when nothing is collapsed).
function familyVisibility(rows, collapsed) {
  const list = Array.isArray(rows) ? rows : []
  const set =
    collapsed instanceof Set
      ? collapsed
      : new Set(Array.isArray(collapsed) ? collapsed : [])
  if (set.size === 0 || list.length === 0) {
    return { visible: list.slice(), hidden: 0 }
  }
  const children = new Map()
  for (const row of list) {
    const pid = row && typeof row.parentID === "string" ? row.parentID : ""
    if (!pid) continue
    const kids = children.get(pid)
    if (kids) kids.push(row.sessionID)
    else children.set(pid, [row.sessionID])
  }
  const hidden = new Set()
  const queue = []
  for (const id of set) if (typeof id === "string" && id) queue.push(id)
  while (queue.length > 0) {
    const cur = queue.shift()
    const kids = children.get(cur)
    if (!kids) continue
    for (const kid of kids) {
      if (!kid || kid === cur || hidden.has(kid)) continue
      hidden.add(kid)
      queue.push(kid)
    }
  }
  const rootID = list[0] && list[0].sessionID
  if (rootID) hidden.delete(rootID)
  if (hidden.size === 0) return { visible: list.slice(), hidden: 0 }
  return {
    visible: list.filter((row) => !hidden.has(row && row.sessionID)),
    hidden: hidden.size,
  }
}

// ---------------------------------------------------------------------------
// B20: distance to the compaction trigger, in the user's own units. The
// trigger is the USABLE window (the same denominator every percentage already
// uses: the limit minus the output reserve - the reserve math itself lives in
// lib/limits.js and is NOT repeated here). `left = usable - ctx` clamped at 0,
// so an entry past the usable window reads as 0 left instead of a negative.
// Pure arithmetic on the ALREADY-computed usable.
// ---------------------------------------------------------------------------

// { left, pct } or null when the input cannot describe a distance: a missing /
// non-positive usable (no window known yet, a model without a limit) or a
// negative / non-finite ctx (untrusted state.json). `pct` is the share of the
// usable window still LEFT, rounded to a whole percent.
function compactionLeftOf(ctx, usable) {
  if (typeof usable !== "number" || !Number.isFinite(usable) || !(usable > 0))
    return null
  if (typeof ctx !== "number" || !Number.isFinite(ctx) || !(ctx >= 0))
    return null
  const left = Math.max(0, usable - ctx)
  return { left: left, pct: Math.round((left / usable) * 100) }
}

// One short muted line for the Desktop meta row:
// "~46k to compaction (30%)". Kept short on purpose. null when compactionLeftOf
// is null (the render sites hide the line instead of printing a placeholder).
function compactionLeftLabel(ctx, usable) {
  const l = compactionLeftOf(ctx, usable)
  if (!l) return null
  return `~${fmt(l.left)} to compaction (${l.pct}%)`
}

// ---------------------------------------------------------------------------
// Media relabel (2.1.3): the residual row annotation
// ---------------------------------------------------------------------------

// Human-readable byte size for the media detail ("1.2 MB", "18.5 kB", "9 B").
// Empty string for <= 0 - the callers OMIT the size instead of printing "~0 B"
// (remote URIs carry no measurable bytes; see mediaDetail).
function humanBytes(n) {
  const v = num(n)
  if (v <= 0) return ""
  if (v >= 999950) return `${(v / 1e6).toFixed(1)} MB`
  if (v >= 1000) return `${(v / 1000).toFixed(1)} kB`
  return `${Math.round(v)} B`
}

// The muted "(n items, ~X kB)" detail for the media category row. Empty
// string when there are no media items (the callers then print a plain 0
// row with no annotation); the byte size is omitted when it is 0 (items
// detected, sizes unknown). The ~ marks the value as an annotation, not an
// exact figure: data-URL bytes are a base64-length approximation and remote
// URIs contribute none at all.
function mediaDetail(items, bytes) {
  const n = num(items)
  if (n <= 0) return ""
  const size = humanBytes(bytes)
  const rounded = Math.round(n)
  return size ? `(${rounded} items, ~${size})` : `(${rounded} items)`
}

// The media category row (2.1.3 owner rework): media is a TRUE 9th category,
// not a relabeled residual. `media` and `other` partition the residual - when
// the measurement detected media items the whole residual is attributed to
// `media` (the `categories.media` cell) and `other` is 0; otherwise `media`
// reads 0 and `other` keeps the residual. One builder for every surface: the
// label is fixed, the value is the category cell, and `detail` is the muted
// items+bytes annotation (empty when there are no items - the row then reads
// as a plain 0). The value is RESIDUAL-DERIVED (input minus the text
// estimates, attributed to media): it includes the estimation error and is
// never a provider-exact media figure - the annotation keeps saying the
// tokens are priced provider-side.
function mediaRow(items, bytes, cellValue) {
  const n = num(items)
  return {
    label: "media",
    value: num(cellValue),
    detail: n > 0 ? mediaDetail(n, bytes) : "",
  }
}

// ---------------------------------------------------------------------------
// The wire row shape (lib/rpc.js ROW_PROPERTIES / DESKTOP_ROW_KEYS). The
// server builds rows with exactly these keys; the panel normalizes incoming
// rows against the same list so a missing optional key (an older server)
// reads as 0 / "" / false instead of undefined leaking into a label. The
// T30-style gate check compares this list with lib/rpc.js's DESKTOP_ROW_KEYS
// on every run - the lists MUST stay identical.
// ---------------------------------------------------------------------------
const ROW_PROPERTIES = [
  "sessionID",
  "parentID",
  "depth",
  "agent",
  "modelID",
  "providerID",
  "ctx",
  "input",
  "lifetime",
  "lifetimeCost",
  "usable",
  "reserve",
  "user",
  "assistant",
  "reasoning",
  "toolArgs",
  "toolOut",
  "system",
  "toolSchemas",
  "media",
  "other",
  "mediaItems",
  "mediaBytes",
  "source",
  "updatedAt",
  "startedAt",
  "stale",
  "est",
  "preCtx",
  "preDenom",
  "preSource",
]

// Keys an older server may omit (lib/rpc.js ROW_OPTIONAL). Everything else is
// required on the wire, but normalization still defends against a hostile /
// truncated answer: a wrong-typed required key reads as its zero value.
const ROW_ZERO = {
  depth: 0,
  ctx: 0,
  input: 0,
  lifetime: 0,
  lifetimeCost: 0,
  usable: 0,
  reserve: 0,
  user: 0,
  assistant: 0,
  reasoning: 0,
  toolArgs: 0,
  toolOut: 0,
  system: 0,
  toolSchemas: 0,
  media: 0,
  other: 0,
  mediaItems: 0,
  mediaBytes: 0,
  preCtx: 0,
  preDenom: 0,
  est: false,
  stale: false,
  sessionID: "",
  parentID: "",
  agent: "",
  modelID: "",
  providerID: "",
  source: "",
  updatedAt: "",
  startedAt: "",
  preSource: "",
}

// Copy a wire row down to the canonical shape: every known key present with a
// correctly-typed value, unknown (newer-server) keys dropped. The panel and
// the pill read only this shape, so a newer server adding fields cannot break
// a render.
function normalizeRow(row) {
  if (!row || typeof row !== "object") return null
  const out = {}
  for (const key of ROW_PROPERTIES) {
    const value = row[key]
    const zero = ROW_ZERO[key]
    if (typeof zero === "number") {
      out[key] = typeof value === "number" && Number.isFinite(value) ? value : 0
    } else if (typeof zero === "boolean") {
      out[key] = value === true
    } else {
      out[key] = typeof value === "string" ? value : ""
    }
  }
  return out
}

module.exports = {
  fmt,
  num,
  sumCtx,
  sumLifetime,
  MAX_FAMILY_ROWS,
  maxFamilyRows,
  splitFamily,
  familyTail,
  sortFamilyRows,
  FAMILY_DEPTH_CAP,
  familyDepth,
  subtreeTotals,
  familyVisibility,
  compactionLeftOf,
  compactionLeftLabel,
  humanBytes,
  mediaDetail,
  mediaRow,
  ROW_PROPERTIES,
  normalizeRow,
}
