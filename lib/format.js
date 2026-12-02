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

// Sort modes of the Desktop subagent list. `tree` keeps the server's BFS order
// (a parent precedes its children, so indentation reads as a tree); `size` is
// splitFamily's heaviest-first order; `start` = first launch (startedAt
// ascending, unknown last); `recent` = last response (updatedAt descending,
// unknown last). Returns a new array; the input is never mutated.
export function sortFamilyRows(rows, mode) {
  const list = Array.isArray(rows) ? rows.slice() : []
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

// Depth of a family row counted from the root: the root is 0, a direct child 1,
// a grandchild 2. The Desktop panel indents by this, so subagents of subagents
// read as a tree instead of a flat list.
//
// The walk is defensive on purpose: a state file can hold a cycle or an orphan
// whose chain never reaches the root, and the panel polls it every 1.5 s, so the
// loop is bounded (maxDepth) and remembers visited ids. A row that is not in
// `rows` (or a non-array) answers 0.
export function familyDepth(rows, sessionID, maxDepth = 32) {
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
// Map<sessionID, { ctx, sessions, own }> where `ctx` is the subtree sum,
// `sessions` the number of sessions counted (self included) and `own` the
// session's own `ctx`. Cycle-safe: a parentID loop contributes each node once.
export function subtreeTotals(rows) {
  const list = Array.isArray(rows) ? rows : []
  const ctxOf = new Map()
  const byParent = new Map()
  const ids = []
  for (const row of list) {
    if (!row || typeof row.sessionID !== "string") continue
    ids.push(row.sessionID)
    ctxOf.set(row.sessionID, Math.max(0, num(row.ctx)))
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
      let sessions = 1
      for (const kid of kids) {
        if (kid === frame.id) continue
        const child = memo.get(kid)
        if (!child) continue // a back-edge of a cycle: already counted above
        ctx += child.ctx
        sessions += child.sessions
      }
      memo.set(frame.id, { ctx, sessions, own: ctxOf.get(frame.id) || 0 })
      onPath.delete(frame.id)
      stack.pop()
    }
  }
  for (const id of ids) if (!memo.has(id)) compute(id)
  return memo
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

