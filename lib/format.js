// lib/format.js
//
// Number formatting shared by every surface: the TUI sidebar and breakdown
// panel (re-exported from lib/tui-data.js, so existing imports keep working)
// and the Desktop GUI panel.
//
// Pure JS with no imports at all: the Desktop GUI bundle inlines this file, and
// a `node:*` import here would break the browser-side bundle.

// Compact token count: 12846 -> "12.8k", 940 -> "940", 10300000 -> "10.3M".
// The millions step matters for family totals: one measured family added up to
// 10.3M tokens across 146 sessions, and "10328.7k" is both unreadable and too
// wide for the TUI panel. The 999_950 boundary keeps 999999 from printing as
// "1000.0k".
export function fmt(n) {
  if (!Number.isFinite(n)) return "0"
  const abs = Math.abs(n)
  if (abs >= 999_950) return `${(n / 1e6).toFixed(1)}M`
  return abs >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n))
}

// Coerce any untrusted value (state.json is user-writable) to a finite number.
export function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

// Sum of each session's own context usage across a family. Every session has its
// OWN window, so this is a total of tokens used, not one window's occupancy;
// non-finite and negative values are ignored (rows can come from state.json).
export function sumCtx(rows) {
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
export function sumLifetime(rows) {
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
export const MAX_FAMILY_ROWS = 20

// Visible-row cap for the family lists on BOTH surfaces. The env override lets
// a user raise (or lift, with a large number) the cap without a rebuild:
// OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS=500. Read at CALL time so a
// long-lived host process picks the value up on the next render. `process` is
// absent in the Desktop renderer, where the server sends the effective value
// over the RPC and the caller passes it as the `limit` argument instead.
export function maxFamilyRows() {
  try {
    const env =
      typeof globalThis !== "undefined" && globalThis.process
        ? globalThis.process.env
        : undefined
    const raw = env ? env.OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS : undefined
    if (raw === undefined || raw === null || raw === "") return MAX_FAMILY_ROWS
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : MAX_FAMILY_ROWS
  } catch {
    return MAX_FAMILY_ROWS
  }
}

// Split a family walk (root first, children in walk order) into the rows both
// surfaces render and the tail. Children are sorted heaviest-first so the
// sessions that actually eat a window are the ones kept; the root never counts
// against the cap. `hiddenCtx` keeps the tail honest: the total row still sums
// EVERY row (sumCtx), and the tail says what the hidden rows add up to.
export function splitFamily(rows, limit = maxFamilyRows()) {
  const list = Array.isArray(rows) ? rows : []
  const cap =
    Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : MAX_FAMILY_ROWS
  const root = list.length > 0 ? list[0] : null
  const children = list.slice(1).sort((a, b) => num(b?.ctx) - num(a?.ctx))
  const shown = children.slice(0, cap)
  const hidden = children.slice(shown.length)
  return { root, shown, hidden, hiddenCtx: sumCtx(hidden) }
}

// One-line summary of the rows a surface does NOT render. `hidden` is the array
// splitFamily() returned, `total` is the whole family sum (sumCtx(rows)). The
// text is what the TUI prints; the desktop tail uses the parts (it lays count
// and amount out in two columns). `percent` is null when the total is not a
// usable denominator, and the text then omits the share instead of printing
// "(NaN%)" or "(0%)" for an empty family.
export function familyTail(hidden, total) {
  const rows = Array.isArray(hidden) ? hidden : []
  const hiddenCtx = sumCtx(rows)
  const pct = Number.isFinite(total) && total > 0 ? Math.round((hiddenCtx / total) * 100) : null
  const text = `+${rows.length} more - ${fmt(hiddenCtx)}${pct === null ? "" : ` (${pct}%)`}`
  return { count: rows.length, hiddenCtx, percent: pct, text }
}

// Sort modes of the Desktop subagent list. `tree` nests each row directly under
// its parent (depth-first pre-order over parentID, siblings in input order), so a
// collapsed branch always hides the rows a reader sees right below the toggled
// row - the server's BFS order interleaves levels, which left a visible caret
// whose descendants sat past the display cap, so expanding it changed nothing.
// `size` is splitFamily's heaviest-first order; `start` = first launch
// (startedAt ascending, unknown last); `recent` = last response (updatedAt
// descending, unknown last). Returns a new array; the input is never mutated.
export function sortFamilyRows(rows, mode) {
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

// Hard cap on a family row's depth. Indentation is `depth * pixels`, and the
// panel polls a possibly-merged state.json every 1.5 s, so a pathological chain
// must not push padding off the chart (or differ between the server-resolved
// depth and the familyDepth() fallback). Both paths clamp to this same value.
export const FAMILY_DEPTH_CAP = 32

// Depth of a family row counted from the root: the root is 0, a direct child 1,
// a grandchild 2. The Desktop panel indents by this, so subagents of subagents
// read as a tree instead of a flat list.
//
// CONTRACT: this is the CLIENT-SIDE FALLBACK used only when the server did not
// resolve a `depth` onto the row (a <= 2.0.4 server). It walks the parentID
// edges PRESENT IN `rows`, so a grandchild sitting behind a phantom (unmeasured)
// intermediate under-counts by the phantom hop (it answers 1, a 2.0.5 server
// answers 2). That is an accepted transient cosmetic of a mixed-version install
// (window newer than server) lasting one upgrade; the fallback must never guess
// hops it cannot see, so the missing link is simply not counted.
//
// The walk is defensive on purpose: a state file can hold a cycle or an orphan
// whose chain never reaches the root, and the panel polls it every 1.5 s, so the
// loop is bounded (maxDepth) and remembers visited ids. A row that is not in
// `rows` (or a non-array) answers 0.
export function familyDepth(rows, sessionID, maxDepth = FAMILY_DEPTH_CAP) {
  if (!Array.isArray(rows) || rows.length === 0) return 0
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
  while (cur && cur !== rootID && depth < maxDepth && !seen.has(cur)) {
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
export function subtreeTotals(rows) {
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
        ctx,
        sessions,
        own: ctxOf.get(frame.id) || 0,
        lifetime,
        ownLifetime: ltOf.get(frame.id) || 0,
      })
      onPath.delete(frame.id)
      stack.pop()
    }
  }
  for (const id of ids) if (!memo.has(id)) compute(id)
  return memo
}

// Resolve the family tree across PHANTOM intermediate sessions. A phantom is a
// session row with no measurement that is therefore never emitted, but it can
// still sit between a measured ancestor and a measured descendant: the family
// walk descends THROUGH phantoms (see state.js collectDescendantSessionIDs), so
// a grandchild arrives with parentID = the phantom, which is not in the row set.
// Without this the Desktop tree drew that grandchild as a TOP-LEVEL row and
// collapsing its real ancestor hid nothing (the reported "collapse does
// nothing" for nested branches).
//
// This re-parents each report to its nearest MEASURED ancestor that is present in
// `reports` and records the TRUE depth (phantom hops counted), so indentation
// and collapse survive the missing node. `reports` (root + descendants) is
// mutated in place and returned; `state` is the state.json snapshot used to walk
// the parentID chain; `rootID` is the family root. Defensive on purpose (state is
// untrusted): a missing or cyclic chain stops at the root, and a hard hop cap
// bounds the walk.
export function resolveFamilyTree(reports, state, rootID) {
  const list = Array.isArray(reports) ? reports : []
  const ids = new Set()
  for (const r of list) {
    if (r && typeof r.sessionID === "string" && r.sessionID) ids.add(r.sessionID)
  }
  const parentOf = (id) => {
    if (!id || !state || !Object.prototype.hasOwnProperty.call(state, id)) return ""
    const entry = state[id]
    const pid = entry && typeof entry === "object" ? entry.parentID : ""
    return typeof pid === "string" ? pid : ""
  }
  const MAX_HOPS = 1000
  for (const r of list) {
    if (!r || typeof r.sessionID !== "string") continue
    if (r.sessionID === rootID) {
      r.parentID = ""
      r.depth = 0
      continue
    }
    let cur = typeof r.parentID === "string" ? r.parentID : ""
    let resolved = ""
    let depth = 0
    const seen = new Set()
    while (cur && !seen.has(cur) && depth < MAX_HOPS) {
      seen.add(cur)
      depth += 1
      if (cur === rootID) {
        if (!resolved) resolved = rootID
        break
      }
      // Never resolve a row to ITSELF: a self-parent is typical state.json
      // garbage and would break the "nearest measured ANCESTOR" contract (and
      // make the branch uncollapsible).
      if (!resolved && cur !== r.sessionID && ids.has(cur)) resolved = cur
      cur = parentOf(cur)
    }
    // A row whose chain never reaches the root (an orphan) still lands under the
    // root so it stays reachable and collapsible instead of floating on top.
    // A non-root row is at least depth 1 (an empty parentID means "lost link",
    // not "this IS the root"), and depth is clamped to the shared cap so
    // indentation matches the familyDepth() fallback and cannot run away.
    r.parentID = resolved || rootID || ""
    r.depth = Math.min(FAMILY_DEPTH_CAP, depth > 0 ? depth : 1)
  }
  return list
}

// Rows hidden by a collapsed branch. `collapsed` holds session ids whose
// DESCENDANTS (not the row itself) are hidden; the root can never be hidden.
// Works in every sort mode: the panel filters the family first and sorts after,
// so a collapsed branch disappears regardless of the visible order. Returns a
// new array; the input is never mutated. `hidden` is the number of descendants
// removed (0 when nothing is collapsed).
export function familyVisibility(rows, collapsed) {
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
// Pure arithmetic on the ALREADY-computed usable; both helpers live in this
// pure module (no node builtins) so the TUI and the Desktop GUI bundle share
// one implementation.
// ---------------------------------------------------------------------------

// { left, pct } or null when the input cannot describe a distance: a missing /
// non-positive usable (no window known yet, a model without a limit) or a
// negative / non-finite ctx (untrusted state.json). `pct` is the share of the
// usable window still LEFT, rounded to a whole percent.
export function compactionLeftOf(ctx, usable) {
  if (typeof usable !== "number" || !Number.isFinite(usable) || !(usable > 0))
    return null
  if (typeof ctx !== "number" || !Number.isFinite(ctx) || !(ctx >= 0))
    return null
  const left = Math.max(0, usable - ctx)
  return { left, pct: Math.round((left / usable) * 100) }
}

// One short muted line for the sidebar / Desktop meta row:
// "~46k to compaction (30%)". Kept short on purpose - the sidebar line must
// fit a narrow column. null when compactionLeftOf is null (the render sites
// hide the line instead of printing a placeholder).
export function compactionLeftLabel(ctx, usable) {
  const l = compactionLeftOf(ctx, usable)
  if (!l) return null
  return `~${fmt(l.left)} to compaction (${l.pct}%)`
}

// ---------------------------------------------------------------------------
// Media relabel (2.1.3): the residual row annotation
// ---------------------------------------------------------------------------

// Human-readable byte size for the media detail ("1.2 MB", "18.5 kB", "9 B").
// Pure and dependency-free like the rest of this module, so the Desktop GUI
// bundle and the TUI share one implementation. Empty string for <= 0 - the
// callers OMIT the size instead of printing "~0 B" (remote URIs carry no
// measurable bytes; see mediaDetail).
export function humanBytes(n) {
  const v = num(n)
  if (v <= 0) return ""
  if (v >= 999_950) return `${(v / 1e6).toFixed(1)} MB`
  if (v >= 1000) return `${(v / 1000).toFixed(1)} kB`
  return `${Math.round(v)} B`
}

// The muted "(n items, ~X kB)" detail for the media category row. Empty
// string when there are no media items (the callers then print a plain 0
// row with no annotation); the byte size is omitted when it is 0 (items
// detected, sizes unknown). The ~ marks the value as an annotation, not an
// exact figure: data-URL bytes are a base64-length approximation and remote
// URIs contribute none at all.
export function mediaDetail(items, bytes) {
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
export function mediaRow(items, bytes, cellValue) {
  const n = num(items)
  return {
    label: "media",
    value: num(cellValue),
    detail: n > 0 ? mediaDetail(n, bytes) : "",
  }
}

