// gui/panel.tsx
//
// The Desktop side-panel tab: the nine category rows of the TUI sidebar plus
// the per-subagent rollup, laid out for a narrow region. This file is bundled by Vite
// (vite.gui.config.mjs), NOT by the OpenTUI transform - it renders DOM in the
// desktop app's window, so there is no @opentui pragma and no OpenTUI import.
//
// Data comes from the server part over the RPC contract in lib/rpc.js: a window
// has no filesystem access, so reading state.json here is not possible. The
// panel polls instead of subscribing to events: the contract stays one method,
// the call is cheap once the per-session caches are warm, and a poll recovers by
// itself after the desktop app's background server restarts (ctx.client is read
// on every call for exactly that reason).

import { For, Show, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { DesktopContextRpc } from "../lib/rpc.js"
import type { DesktopCrossSessionStats, DesktopFamilyResult, DesktopRow } from "../lib/rpc.js"
import { fmt, splitFamily, familyTail, sumCtx, sumLifetime, maxFamilyRows, familyDepth, sortFamilyRows, familyVisibility, subtreeTotals, compactionLeftLabel, mediaDetail } from "../lib/format.js"
import { nameColorCss } from "../lib/name-color.js"
import { categoryColorCss } from "../lib/category-color.js"
import type { DonutItem } from "../lib/donut.js"
import { CatDonut } from "./cat-donut"

const POLL_MS = 1500

// One warning per window, not one per click: a host without ctx.tabs should not
// flood the console when a user clicks several rows.
let warnedTabApi = false

function warnTabApiOnce(err?: unknown) {
  if (warnedTabApi) return
  warnedTabApi = true
  try {
    console.warn(
      "[context-indicator] ctx.tabs is unavailable: subagent rows cannot open their session",
      err,
    )
  } catch {
    /* console is best-effort */
  }
}

// Order matters: the biggest movers (system prompt and tool schemas are fixed
// cost, the conversation grows) read top-down like the TUI panel.
const CATEGORIES = [
  ["system", "System"],
  ["toolSchemas", "Tool schemas"],
  ["user", "User"],
  ["assistant", "Assistant"],
  ["reasoning", "Reasoning"],
  ["toolArgs", "Tool args"],
  ["toolOut", "Tool output"],
  ["media", "Media"],
  ["other", "Other"],
] as const

type Category = (typeof CATEGORIES)[number]

// Full labels keyed by category, shared with the donut arc tooltips: a hover
// must use the legend's wording ("Tool schemas 8%"), not the raw key.
const CATEGORY_LABELS: Readonly<Record<string, string>> = Object.fromEntries(CATEGORIES)

// One-line meanings for the in-panel help block (the essence of
// docs/basics.md): a user must not have to leave the panel to learn what a
// category counts. Kept short - the side region is narrow.
const CAT_HELP: Readonly<Record<string, string>> = {
  system: "system prompt (host + agent instructions)",
  toolSchemas: "definitions of the tools the model can call",
  user: "your messages, pasted code and files (tool results have their own row)",
  assistant: "the model's visible replies",
  reasoning: "the model's hidden thinking",
  toolArgs: "JSON arguments sent with tool calls",
  toolOut: "what tools returned - files, command output",
  media: "residual attributed to detected attachments (images/files); never token-estimated provider-side",
  other: "the residual when nothing was detected (0 when attachments were - it goes to Media then)",
}

// Short category labels for the compact lines under a subagent row and under
// the family total - the same letters the TUI log uses (u/a/r/t). The narrow
// side region cannot carry nine labelled rows per child.
const CAT_SHORT = [
  ["system", "s"],
  ["toolSchemas", "ts"],
  ["user", "u"],
  ["assistant", "a"],
  ["reasoning", "r"],
  ["toolArgs", "t"],
  ["toolOut", "to"],
  ["media", "m"],
  ["other", "o"],
] as const

type CatKey = (typeof CAT_SHORT)[number][0]

// The per-row category line, split into label/value pairs so the value can be
// rendered brighter than its label: one flat string of dim text was unreadable
// in a narrow region (the owner reported the numbers barely visible). Only
// measured categories, so a session without reasoning does not print a zero it
// never had. `key` rides along so the renderer can pull the category's stable
// palette color (lib/category-color.js) - one color per category everywhere.
function catParts(
  row: Partial<Record<CatKey, number>>,
): ReadonlyArray<{ key: CatKey; label: string; value: string }> {
  return CAT_SHORT.filter(([key]) => (row[key] || 0) > 0).map(([key, label]) => ({
    key,
    label,
    value: fmt(row[key] || 0),
  }))
}

// Raw (unformatted) category values for the donut math [B27]: all nine keys
// with 0 for unmeasured ones - buildDonutSegments drops them itself, so the
// ring and the table always see the same source list.
function donutItems(row: Partial<Record<CatKey, number>>): DonutItem[] {
  return CAT_SHORT.map(([key]) => ({ key, value: row[key] || 0 }))
}

// localStorage read at signal init, defensive: the desktop window may block
// storage (and throws on access in some configurations).
function loadCatView(): "bars" | "rings" {
  try {
    return localStorage.getItem("cx-desktop-cat-view") === "rings" ? "rings" : "bars"
  } catch {
    return "bars"
  }
}

// The sort cycle: tree -> size -> start -> recent -> tree. Labels stay short
// because the control sits in a narrow header row.
const SORT_MODES = ["tree", "size", "start", "recent"] as const
type SortMode = (typeof SORT_MODES)[number]

function sortLabel(mode: SortMode): string {
  return mode === "tree"
    ? "tree"
    : mode === "size"
      ? "by size"
      : mode === "start"
        ? "by start"
        : "by last reply"
}

function nextSort(mode: SortMode): SortMode {
  const at = SORT_MODES.indexOf(mode)
  return SORT_MODES[(at + 1) % SORT_MODES.length]
}

// Stable row identity across polls. The RPC builds fresh objects every 1.5 s,
// and Solid's <For> keys by item reference, so 100+ subagent cards were torn
// down and rebuilt on every poll even when nothing changed. Reuse the previous
// object when every field is identical; return the previous ARRAY when the
// whole family is untouched (setting the same reference is a no-op).
function sameRow(a: DesktopRow, b: DesktopRow): boolean {
  const ka = Object.keys(a) as Array<keyof DesktopRow>
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const key of ka) if (a[key] !== b[key]) return false
  return true
}

function reconcileRows(
  prev: readonly DesktopRow[],
  next: readonly DesktopRow[],
): readonly DesktopRow[] {
  if (prev.length === 0) return next
  const byId = new Map<string, DesktopRow>()
  for (const row of prev) byId.set(row.sessionID, row)
  let changed = prev.length !== next.length
  const out = next.map((row) => {
    const old = byId.get(row.sessionID)
    if (old && sameRow(old, row)) return old
    changed = true
    return row
  })
  if (!changed && out.every((row, i) => row === prev[i])) return prev
  return out
}

// A category that measured zero costs a row and says nothing: a real panel
// showed "Other 0 0%" under eight fixed rows. Zero rows are dropped, but the
// full nine-row layout is kept when NOTHING is measured, so a freshly created
// session does not collapse into an empty block (the caller only renders this
// when the row exists, but every category can still be 0 while `ctx` is not).
function visibleCategories(row: DesktopRow): ReadonlyArray<Category> {
  const shown = CATEGORIES.filter((c) => (row[c[0]] || 0) > 0)
  return shown.length > 0 ? shown : CATEGORIES
}

// The donut LEGEND list (2.1.3 owner rework): Media is a true 9th category,
// so the legend lists it even at 0 ("Media 0") - the arc simply renders no
// segment for a zero value. Every other zero category keeps the "only
// measured rows" rule above; Media is inserted at its fixed position (before
// Other) when the filter dropped it.
function legendCategories(row: DesktopRow): ReadonlyArray<Category> {
  const shown = visibleCategories(row)
  if (shown.some(([key]) => key === "media")) return shown
  const media = CATEGORIES.find(([key]) => key === "media")!
  const at = shown.findIndex(([key]) => key === "other")
  return at === -1 ? [...shown, media] : [...shown.slice(0, at), media, ...shown.slice(at)]
}

// "provider/model" for the header TOOLTIP; the visible header stays the bare
// model id (the row has a fixed width and a long id is clipped by CSS anyway).
function modelLabel(row: DesktopRow): string {
  const model = row.modelID || "unknown model"
  return row.providerID ? `${row.providerID}/${model}` : model
}

// The muted "(n items, ~X kB)" detail for the Media category row; empty
// string when there is no media (the render sites hide it entirely then).
// The fields are optional on the wire (an older server does not emit them),
// so the reads default to 0 - `undefined > 0` would be false-falsy NaN
// territory.
function residualMediaDetail(row: DesktopRow): string {
  return mediaDetail(row.mediaItems ?? 0, row.mediaBytes ?? 0)
}

// Date + time for the measurement/start/last labels: a HH:MM:SS alone cannot
// tell a session measured or started today from one from last week. Visible text
// is MM-DD HH:MM:SS (year omitted to fit the narrow rings track); the tooltip
// carries the full YYYY-MM-DD HH:MM:SS. Deterministic LOCAL time, built from the
// Date getters instead of toLocaleTimeString(): the latter follows the host
// locale (AM/PM, dotted separators, seconds dropped) and made the pill/panel
// text differ from the TUI sidebar on the same machine.
function stamp(iso: string | undefined | null): string {
  if (!iso) return "?"
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return "?"
    const pad = (n: number) => String(n).padStart(2, "0")
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return "?"
  }
}

function fullStamp(iso: string | undefined | null): string {
  if (!iso) return "?"
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return "?"
    const pad = (n: number) => String(n).padStart(2, "0")
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  } catch {
    return "?"
  }
}

function percent(part: number, total: number): string {
  if (!total || total <= 0) return ""
  return `${((part / total) * 100).toFixed(0)}%`
}

const styles = {
  // The side region gives the panel a fixed height and does not scroll it: the
  // root must own the scrollbar, or a family with 100+ rows is clipped at the
  // bottom with no way to reach the rest.
  panel: {
    display: "flex",
    "flex-direction": "column",
    gap: "14px",
    padding: "12px 12px 18px",
    "font-size": "12px",
    "line-height": "1.45",
    height: "100%",
    "max-height": "100%",
    flex: "1 1 auto",
    "min-height": "0",
    "box-sizing": "border-box",
    "overflow-y": "auto",
    "overflow-x": "hidden",
    "overscroll-behavior": "contain",
    "scrollbar-width": "thin",
  },
  hint: {
    opacity: "0.65",
    "font-size": "12px",
    "line-height": "1.6",
  },
  header: {
    display: "flex",
    "align-items": "baseline",
    "justify-content": "space-between",
    gap: "8px",
    padding: "0 0 8px",
    "border-bottom": "1px solid rgba(128,128,128,0.22)",
  },
  model: {
    "font-size": "13px",
    "font-weight": "650",
    "letter-spacing": "0.2px",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
  },
  total: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "12px",
    "font-weight": "600",
    "font-variant-numeric": "tabular-nums",
    "white-space": "nowrap",
  },
  section: {
    display: "flex",
    "flex-direction": "column",
    gap: "3px",
  },
  row: {
    display: "grid",
    "grid-template-columns": "minmax(0, 1fr) 56px 72px 42px",
    "align-items": "center",
    gap: "8px",
    padding: "1px 0",
  },
  label: {
    "font-size": "11px",
    opacity: "0.72",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
  },
  // 2.1.3: the muted "(n items, ~X kB)" suffix on the relabeled residual row.
  mediaDetail: {
    "font-size": "10px",
    opacity: "0.6",
    "font-weight": "400",
    "white-space": "nowrap",
  },
  value: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "11.5px",
    "font-weight": "500",
    "font-variant-numeric": "tabular-nums",
    "text-align": "right",
  },
  track: {
    height: "4px",
    "border-radius": "2px",
    // Neutral track WITHOUT an opacity property: the colored fill inside must
    // render at its own (near-full) alpha - a group alpha of 0.12 on the track
    // crushed the category hues to an indistinguishable ~11% (review round 2,
    // Minor 2), making the per-category bars pointless.
    background: "rgba(128,128,128,0.12)",
    overflow: "hidden",
  },
  fill: {
    height: "4px",
    "border-radius": "2px",
    // No default background: the only call site always sets the category's
    // palette color. A neutral fallback here would read as a working path and
    // silently de-color a future second call site.
    opacity: "0.9",
  },
  share: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    opacity: "0.55",
    "text-align": "right",
    "font-variant-numeric": "tabular-nums",
  },
  meta: {
    display: "flex",
    "flex-wrap": "wrap",
    gap: "4px 10px",
    opacity: "0.55",
    "font-size": "10px",
    "letter-spacing": "0.1px",
  },
  subRow: {
    display: "flex",
    "flex-direction": "column",
    gap: "2px",
    padding: "5px 7px",
    "border-radius": "5px",
    background: "rgba(128,128,128,0.06)",
    "border": "1px solid rgba(128,128,128,0.10)",
    "box-sizing": "border-box",
    cursor: "pointer",
  },
  depth: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "9px",
    opacity: "0.55",
    "margin-right": "4px",
    "flex-shrink": "0",
  },
  titleRow: {
    display: "flex",
    "justify-content": "space-between",
    "align-items": "baseline",
    gap: "8px",
    padding: "2px 0 0",
  },
  toggle: {
    "font-size": "10px",
    opacity: "0.6",
    cursor: "pointer",
    "text-decoration": "underline",
    "text-underline-offset": "2px",
  },
  // The category section header row [B27]: a caption left, the bars/rings
  // toggle right - one thin row in both modes so the switch never jumps.
  catViewRow: {
    display: "flex",
    "justify-content": "space-between",
    "align-items": "baseline",
    gap: "8px",
  },
  catViewTitle: {
    "font-size": "10px",
    "font-weight": "650",
    "letter-spacing": "0.07em",
    "text-transform": "uppercase",
    opacity: "0.65",
  },
  // Title + help toggle sit together on the left [B30]: the '?' must be found
  // where the word "Categories" is read, not off at the view switch.
  catViewLeft: {
    display: "flex",
    gap: "6px",
    "align-items": "baseline",
    "min-width": "0",
  },
  // The categories help [B30]: a '?' beside the view toggle expands the
  // category meanings in place (the in-panel copy of docs/basics.md). Sized
  // to be READ: the body is 12px, the side notes 10.5px - at 9-10px the
  // primer was barely legible in the side panel.
  helpBox: {
    display: "flex",
    "flex-direction": "column",
    gap: "3px",
    padding: "6px 0 8px",
    "font-size": "12px",
    "line-height": "1.5",
  },
  helpLine: {
    display: "flex",
    gap: "4px",
  },
  helpNote: {
    "font-size": "10.5px",
    opacity: "0.75",
    "line-height": "1.45",
  },
  // Root donut [B27, V2 layout]: ring left, category legend right. The legend
  // is the panel-wide palette key (every ring below reuses the same colors)
  // and the hole carries the total and the window %.
  donutRow: {
    display: "flex",
    gap: "10px",
    "align-items": "center",
    padding: "2px 0 6px",
  },
  donutLegend: {
    display: "flex",
    "flex-direction": "column",
    gap: "1px",
    "min-width": "0",
    flex: "1",
  },
  legendRow: {
    display: "grid",
    "grid-template-columns": "8px minmax(0, 1fr) auto 32px",
    gap: "6px",
    "align-items": "center",
    "font-size": "10px",
  },
  legendDot: {
    width: "7px",
    height: "7px",
    "border-radius": "50%",
  },
  legendShare: {
    "font-variant-numeric": "tabular-nums",
    opacity: "0.6",
    "text-align": "right",
  },
  donutTotal: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "13px",
    "font-weight": "650",
    "font-variant-numeric": "tabular-nums",
  },
  donutPct: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "9px",
    opacity: "0.6",
    "font-variant-numeric": "tabular-nums",
  },
  // A subagent card in the rings mode: mini ring left, existing content right.
  subRowRings: {
    "flex-direction": "row",
    "align-items": "center",
    gap: "8px",
  },
  // Rings cards pack into a grid - as many per row as the panel width allows
  // (3-4 on a wide side panel; 1 on a narrow one). The tree indent is dropped
  // here (indentation inside a grid is meaningless): depth stays readable via
  // the L2/L3 badge and the "under <parent>" tooltip, and collapsing a parent
  // still hides its descendants from the list. The bars view keeps the tree.
  // 200px is the practical floor: ring 48 + a ~125px text column, enough for
  // the agent name + share row, a full model line and the two short time
  // labels. On a wide panel this gives 3-4 per row (a 5th column would starve
  // the text), on a narrow one 1.
  subGrid: {
    display: "grid",
    "grid-template-columns": "repeat(auto-fill, minmax(200px, 1fr))",
    gap: "4px 6px",
    "align-items": "start",
  },
  // The bars view keeps the plain column stack it always had (the section's
  // own 3px gap used to come from the parent; the grid wrapper needs its own).
  subList: {
    display: "flex",
    "flex-direction": "column",
    gap: "3px",
  },
  subRingBox: {
    "flex-shrink": "0",
    cursor: "inherit",
  },
  // Mini ring center [B27, V2 layout]: the session's own total in the hole.
  // The ctx cell below still prints the window share (and the full ctx in the
  // bars view), so the ring itself carries no extra label.
  subRingTotal: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "9px",
    "font-weight": "650",
    "font-variant-numeric": "tabular-nums",
  },
  subBody: {
    display: "flex",
    "flex-direction": "column",
    gap: "2px",
    "min-width": "0",
    flex: "1",
  },
  sub: {
    display: "flex",
    "justify-content": "space-between",
    "align-items": "baseline",
    gap: "8px",
    "font-size": "11px",
  },
  totalRow: {
    display: "grid",
    "grid-template-columns": "minmax(0, 1fr) auto auto",
    "align-items": "center",
    gap: "8px",
    padding: "7px 9px",
    "border-radius": "6px",
    background: "rgba(128,128,128,0.10)",
    "border": "1px solid rgba(128,128,128,0.16)",
    "font-weight": "650",
    "box-sizing": "border-box",
  },
  subName: {
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
    opacity: "0.95",
    // One step above the breakdown line: the agent name is the row's anchor,
    // the numbers are support, not the other way round.
    "font-size": "12px",
    "font-weight": "650",
    "letter-spacing": "0.01em",
  },
  subValue: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "11.5px",
    "font-weight": "600",
    "font-variant-numeric": "tabular-nums",
    "white-space": "nowrap",
    "flex-shrink": "0",
  },
  subPercent: {
    "font-weight": "400",
    opacity: "0.6",
  },
  // Category pairs are laid out as chips instead of one dim string: a flat line
  // of 50%-opacity monospace merged into the card background and read as noise.
  subCatsLine: {
    display: "flex",
    "flex-wrap": "wrap",
    gap: "3px 6px",
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10.5px",
    "font-variant-numeric": "tabular-nums",
  },
  catPair: {
    display: "inline-flex",
    "align-items": "baseline",
    gap: "3px",
    padding: "0 4px",
    "border-radius": "3px",
    background: "rgba(128,128,128,0.10)",
    "border": "1px solid rgba(128,128,128,0.12)",
    "box-sizing": "border-box",
  },
  catLabel: {
    // No dim opacity: both call sites render this label in a palette color at
    // full strength (a tint under alpha was the B29 review's Major 1). The
    // per-site opacity: 1 overrides stay as a pin in case a dim value ever
    // returns here.
    "font-size": "9.5px",
    "text-transform": "uppercase",
  },
  catValue: {
    "font-weight": "650",
    opacity: "0.95",
  },
  subTimes: {
    display: "flex",
    gap: "10px",
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    opacity: "0.55",
    "font-variant-numeric": "tabular-nums",
  },
  // Rings cards put start/last on their own line: spread them across the full
  // card width (the bars view keeps them grouped left, as before).
  subTimesRings: {
    "justify-content": "space-between",
  },
  // ...and stack them when the grid track is narrow: two 10-char labels on one
  // 110px line would both ellipsis into "s 14:3...", so rings stacks the two
  // 10px lines instead (full HH:MM:SS stays readable).
  subTimesRingsStack: {
    "flex-direction": "column",
    gap: "0",
    "line-height": "1.35",
  },
  // The rings model line: full width under the name row. Model IDs are long
  // and dashy, so the line WRAPS on hyphens/anywhere instead of ellipsis - the
  // owner's live panel showed "claude-sonn…" as useless.
  subModelRings: {
    "min-width": "0",
    "white-space": "normal",
    "overflow-wrap": "anywhere",
    "line-height": "1.3",
  },
  // [B27] Depth on a rings card, printed (not just a tooltip): "under <parent>"
  // is the one cue a grid layout has left once the tree indent is gone.
  subUnder: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "9.5px",
    opacity: "0.6",
    "min-width": "0",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
    cursor: "pointer",
  },
  // Each time span can shrink instead of clipping on deep indents: ellipsis
  // beats a right-edge overflow clipped by the panel.
  timeSpan: {
    "min-width": "0",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
  },
  caret: {
    display: "inline-block",
    "font-size": "10px",
    width: "12px",
    "margin-right": "2px",
    opacity: "0.8",
    cursor: "pointer",
    "flex-shrink": "0",
    "text-align": "center",
  },
  subFamily: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    opacity: "0.75",
    "font-variant-numeric": "tabular-nums",
  },
  controls: {
    display: "flex",
    "flex-wrap": "wrap",
    gap: "6px",
    "align-items": "center",
  },
  subModel: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    // No dim opacity here: the model span in a subagent row overrides the
    // color anyway, and an alpha stacked under a tint pushed it below
    // readable contrast on a light theme (review round 1, Major 1).
  },
  subCats: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    // No group opacity here: opacity on an ancestor composites over everything
    // inside and CANNOT be undone by opacity:1 on the colored chips - a tint
    // under group alpha was exactly the review's Major 1 (round B29). The
    // secondary look comes from dimming the caption span, per element.
    "letter-spacing": "0.02em",
    "font-variant-numeric": "tabular-nums",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
  },
  subMore: {
    display: "flex",
    "justify-content": "space-between",
    gap: "8px",
    padding: "3px 7px",
    "font-size": "10px",
    opacity: "0.5",
  },
  link: {
    "align-self": "flex-start",
    "font-size": "11px",
    "font-weight": "600",
    padding: "4px 8px",
    "border-radius": "5px",
    background: "rgba(128,128,128,0.12)",
    cursor: "pointer",
  },
  title: {
    "font-size": "10px",
    "font-weight": "650",
    "letter-spacing": "0.07em",
    "text-transform": "uppercase",
    opacity: "0.5",
    padding: "2px 0 0",
  },
} as const

export function ContextPanel(props: { session: MountedSession }) {
  const ctx = usePlugin()
  const [rows, setRows] = createSignal<readonly DesktopRow[]>([])
  // XS-1 (2.1.4): cross-session aggregate over the whole state.json snapshot,
  // riding the same poll response as the rows (no second poll loop). Null
  // until the first server answer carries it; an older server never sets it
  // and the aggregate line stays hidden.
  const [cross, setCross] = createSignal<DesktopCrossSessionStats | null>(null)
  const [error, setError] = createSignal("")
  const [loaded, setLoaded] = createSignal(false)
  // Visible-row cap: the server sends its effective value (env override read
  // where process.env exists); the local fallback covers a server without it.
  const [maxRows, setMaxRows] = createSignal(maxFamilyRows())
  // "Show all" lifts the cap; "Show N more" adds one cap-sized page. Both live
  // OUTSIDE the poll so they do not reset every 1.5 s, and both reset when the
  // panel switches session.
  const [expanded, setExpanded] = createSignal(false)
  const [extraPages, setExtraPages] = createSignal(0)
  // Session ids whose DESCENDANTS are collapsed. The collapsed row itself stays
  // visible (it is the toggle). Per-session state, reset on switch.
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set<string>())
  // The subagent list reads as a tree (parents before children, indented), by
  // size (heaviest first), by start (first launch) or by last reply. Tree is the
  // default: the indentation is what makes "subagents of subagents" visible.
  // Outside the poll (it must not reset every 1.5 s) and intentionally persisted
  // across session switches: the chosen order is a user preference, while
  // `expanded` is per-session and resets on switch.
  const [sortMode, setSortMode] = createSignal<SortMode>("tree")

  // Bars table (as always) vs context rings [B27]. Persisted to localStorage
  // when the window allows it; a blocked storage must not break the panel -
  // the choice then just lives for the window's lifetime.
  const [catView, setCatView] = createSignal<"bars" | "rings">(loadCatView())
  // In-panel categories help [B30]: one click from the Categories header.
  const [helpOpen, setHelpOpen] = createSignal(false)
  const flipCatView = () => {
    const next = catView() === "bars" ? "rings" : "bars"
    setCatView(next)
    try {
      localStorage.setItem("cx-desktop-cat-view", next)
    } catch {
      /* storage blocked - in-memory choice only */
    }
  }

  // [B27] Rings depth cues. Clicking "under X" must not bubble to the card's
  // openSession: it jumps to that parent's card in this same grid (everything
  // is already listed here - no extra tab). If the target sits past the page
  // cap (a non-tree sort can place a child before its parent), the jump lifts
  // the cap to "show all" first and retries on the next frame; a short flash
  // marks the landing card, since dozens of same-named agents make a plain
  // scroll ambiguous.
  const [flashID, setFlashID] = createSignal("")
  let flashTimer = 0
  const flashCard = (id: string) => {
    setFlashID(id)
    window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => setFlashID((cur) => (cur === id ? "" : cur)), 1400)
  }
  const jumpToCard = (id: string) => {
    const found = document.getElementById(`cx-card-${id}`)
    if (found) {
      found.scrollIntoView({ block: "center", behavior: "smooth" })
      flashCard(id)
      return
    }
    if (expanded()) return
    setExpanded(true)
    requestAnimationFrame(() => {
      const target = document.getElementById(`cx-card-${id}`)
      if (!target) return
      target.scrollIntoView({ block: "center", behavior: "smooth" })
      flashCard(id)
    })
  }

  // Keyed on the stable session key, not on the MountedSession object: the host
  // replaces that object (same `key`/`id`) when the session is routed, moved or
  // its shell tab becomes known. Re-running this effect on such a replacement
  // tore down the poll and reset collapse/pagination/rows, so a click could
  // appear to do nothing. `on` makes the effect depend on the key alone; reads
  // of `props.session` inside the callback are untracked.
  createEffect(
    on(
      () => props.session.key,
      () => {
        const sessionID = props.session.id
        // One request at a time: the poll period (1.5 s) is shorter than the
        // server's collect budget, so overlapping calls could resolve out of
        // order.
        let pending = false
        let disposed = false
        setLoaded(false)
        // Never show another session's numbers while this one loads.
        setRows([])
        setCross(null)
        setError("")
        setExpanded(false)
        setExtraPages(0)
        setCollapsed(new Set<string>())
        setMaxRows(maxFamilyRows())

        const load = async () => {
          if (disposed || pending) return
          pending = true
          try {
            const result = (await ctx.client
              .rpc(DesktopContextRpc)
              .family({ sessionID })) as DesktopFamilyResult | undefined
            if (disposed) return
            const incoming = Array.isArray(result?.rows) ? result.rows : []
            setRows(reconcileRows(rows(), incoming))
            // XS-1: the aggregate rides the same response (additive optional
            // field - an older server omits it and the line stays hidden).
            setCross(result?.cross ?? null)
            if (typeof result?.maxRows === "number" && result.maxRows >= 0) {
              setMaxRows(Math.floor(result.maxRows))
            }
            setError("")
          } catch (err) {
            // A missing server part, an older plugin build or a restarting
            // server all land here: keep the last rows, show the reason above.
            if (disposed) return
            setError(err instanceof Error ? err.message : String(err))
          } finally {
            pending = false
            if (!disposed) setLoaded(true)
          }
        }

        void load()
        const timer = setInterval(() => void load(), POLL_MS)
        onCleanup(() => {
          disposed = true
          clearInterval(timer)
        })
      },
    ),
  )

  const root = () => rows()[0]
  // Collapse hides a branch's descendants in EVERY sort mode: filter first,
  // then order, then cap. `limit` is the cap (optionally one page at a time, or
  // lifted entirely by "Show all"), so the total, the tail and the controls
  // never disagree.
  const visibility = createMemo(() => familyVisibility(rows(), collapsed()))
  // Page size for "Show N more": at least 1, so a cap of 0 (hide every child
  // row by default) still makes the button advance instead of doing nothing.
  const pageSize = createMemo(() => Math.max(1, maxRows()))
  // The rings grid packs 3-4 cards per visual row, so the same 20-row cap
  // leaves a tall family's grandchildren below the fold (the owner read that
  // as "subagents of subagents are missing"). The rings view therefore shows
  // three pages up front; "Show N more" then adds the same 3x page. The bars
  // view keeps the server's cap untouched.
  const ringsPageFactor = 3
  const visibleLimit = createMemo(() =>
    expanded()
      ? Number.MAX_SAFE_INTEGER
      : (maxRows() + extraPages() * pageSize()) * (catView() === "rings" ? ringsPageFactor : 1),
  )
  const list = createMemo(() => {
    const limit = visibleLimit()
    const mode = sortMode()
    const visible = visibility().visible
    if (mode === "size") return splitFamily(visible, limit)
    const kids = sortFamilyRows(visible.slice(1), mode)
    return {
      root: visible[0] ?? null,
      shown: kids.slice(0, limit),
      hidden: kids.slice(limit),
    }
  })

  // Total child count is independent of the cap, the sort mode and collapse.
  const childCount = createMemo(() => Math.max(0, rows().length - 1))
  const canExpand = createMemo(
    () =>
      list().hidden.length > 0 ||
      expanded() ||
      extraPages() > 0 ||
      visibility().hidden > 0,
  )

  // Direct children per session (used by the collapse caret) and the subtree
  // token sum shown on rows that own descendants.
  const childMap = createMemo(() => {
    const map = new Map<string, string[]>()
    for (const row of rows()) {
      const pid = row.parentID
      if (!pid || pid === row.sessionID) continue
      const kids = map.get(pid)
      if (kids) kids.push(row.sessionID)
      else map.set(pid, [row.sessionID])
    }
    return map
  })
  const childCountOf = (sessionID: string) => childMap().get(sessionID)?.length || 0
  const isCollapsed = (sessionID: string) => collapsed().has(sessionID)
  const toggleCollapsed = (sessionID: string) => {
    const wasCollapsed = collapsed().has(sessionID)
    const next = new Set(collapsed())
    if (wasCollapsed) next.delete(sessionID)
    else next.add(sessionID)
    setCollapsed(next)
    // Expanding a branch whose children sit past the visible page would change
    // no row (the original "nothing happens" report): grow the page once so the
    // rows the caret promises are actually shown. DFS keeps ordinary branches
    // adjacent, so this only fires at the page boundary.
    if (wasCollapsed) {
      const shownIDs = new Set(list().shown.map((r) => r.sessionID))
      const kids = childMap().get(sessionID) || []
      if (kids.length > 0 && !kids.some((kid) => shownIDs.has(kid))) {
        setExtraPages((pages) => pages + 1)
      }
    }
  }
  // The heading's caret owns every branch, so "expand every subagent" clears the
  // whole collapsed set (leaving a nested branch collapsed would contradict the
  // label) and "collapse every subagent" is a fresh set holding only the root.
  const toggleRoot = () => {
    const rootID = root()?.sessionID
    if (!rootID) return
    setCollapsed(
      collapsed().has(rootID) ? new Set<string>() : new Set<string>([rootID]),
    )
  }
  const subtrees = createMemo(() => subtreeTotals(rows()))
  const subtreeOf = (sessionID: string) => subtrees().get(sessionID)

  // Depth per session, computed once per poll (the tree view reads it per row).
  // Prefer the server's resolved depth (it counts phantom intermediate hops the
  // client cannot see: those nodes are absent from rows()); fall back to a walk
  // over the wire rows when talking to an older server that does not emit it.
  const depths = createMemo(() => {
    const map = new Map<string, number>()
    for (const row of rows()) {
      const d =
        typeof row.depth === "number" && row.depth >= 0
          ? row.depth
          : familyDepth(rows(), row.sessionID)
      map.set(row.sessionID, d)
    }
    return map
  })
  const depthOf = (sessionID: string) => depths().get(sessionID) || 0
  const parentLabel = (row: DesktopRow) => {
    const parent = rows().find((r) => r.sessionID === row.parentID)
    return parent ? parent.agent || "session" : "root"
  }

  const barWidth = (tokens: number) => {
    const total = root()?.ctx || 0
    if (total <= 0 || tokens <= 0) return "0%"
    return `${Math.min(100, Math.max(2, Math.round((tokens / total) * 100)))}%`
  }

  // Whole family: every session's own context usage added up. Labelled in the
  // UI as a sum across windows, because each subagent has its own window.
  const familyTotal = () => sumCtx(rows())
  // Cumulative lifetime spend across the whole family (all tokens, survives
  // compaction) - distinct from the window sum above.
  const familyLifetime = () => sumLifetime(rows())

  // XS-1 (2.1.4, upstream request #58024): cross-session aggregate over every
  // session the plugin measured for the whole state.json snapshot (all roots,
  // not just the open family). Rides the existing poll response; the line is
  // rendered only when the snapshot measured at least one session. The honest
  // wordings mirror the TUI panel's muted n/a: a figure the server could not
  // compute is absent on the wire and renders "n/a" / "not reported" - never
  // a fabricated 0%.
  const crossVisible = createMemo(() => {
    const stats = cross()
    return stats && stats.sessions > 0 ? stats : null
  })
  const crossHitLabel = () => {
    const rate = cross()?.hitRate
    return rate != null ? `hit ${Math.round(rate * 100)}%` : "hit n/a"
  }
  const crossLifetimeLabel = () => {
    const total = cross()?.lifetimeTokens
    return total != null ? `lifetime ${fmt(total)} tok` : "lifetime not reported"
  }

  // Tail summary for the "+N more" row when some children are hidden.
  const tail = createMemo(() => familyTail(list().hidden, familyTotal()))

  // Whole family's category sum, the same "family cats" line the TUI log prints:
  // DESCENDANTS only (the root's own categories are already the nine rows
  // above). rows() holds every measured member (the display cap only trims the
  // list), so the sum covers every descendant.
  const familyCatParts = createMemo(() => {
    const totals: Record<CatKey, number> = {
      system: 0,
      toolSchemas: 0,
      user: 0,
      assistant: 0,
      reasoning: 0,
      toolArgs: 0,
      toolOut: 0,
      media: 0,
      other: 0,
    }
    for (const row of rows().slice(1)) {
      for (const [key] of CAT_SHORT) {
        totals[key] += row[key] || 0
      }
    }
    return catParts(totals)
  })

  // Open a subagent's own session tab, as clicking it in the session list does.
  // ctx.tabs arrived with the GUI host; optional chaining would swallow the
  // absence silently, so say it once instead of pretending the row is inert by
  // design.
  const openSession = (row: DesktopRow) => {
    if (typeof ctx.tabs?.open !== "function") {
      warnTabApiOnce()
      return
    }
    try {
      ctx.tabs.open(
        { server: props.session.server.id, id: row.sessionID },
        { focus: true },
      )
    } catch (err) {
      warnTabApiOnce(err)
    }
  }

  // Enter/Space on a role="button" row, shared by the subagent rows and the
  // Show all / Collapse control.
  const activate = (event: KeyboardEvent, run: () => void) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      run()
    }
  }

  return (
    <div style={styles.panel}>
      <Show when={loaded()} fallback={<div style={styles.hint}>Loading context...</div>}>
        <Show when={error()}>
          <div style={styles.hint}>
            Server part unavailable: {error()} (retrying)
          </div>
        </Show>
        <Show
          when={root()}
          fallback={
            // Nothing measured yet - but only say so when the server part is
            // actually answering; otherwise the hint above explains why.
            <Show when={!error()}>
              <div style={styles.hint}>
                No measurement yet. Send a prompt in this session and the numbers
                appear here.
              </div>
            </Show>
          }
        >
          {(row) => (
            <>
              <div style={styles.header}>
                <span
                  style={{ ...styles.model, color: nameColorCss(row().modelID, "model") }}
                  title={modelLabel(row())}
                >
                  {row().modelID || "unknown model"}
                </span>
                <span style={styles.total}>
                  {fmt(row().ctx)}
                  {row().usable > 0
                    ? ` / ${fmt(row().usable)} (${percent(row().ctx, row().usable)})`
                    : ""}
                  {row().est ? " (est)" : ""}
                </span>
              </div>

              <div style={styles.catViewRow}>
                <span style={styles.catViewLeft}>
                  <span style={styles.catViewTitle}>Categories</span>
                  <span
                    style={styles.toggle}
                    role="button"
                    tabindex={0}
                    aria-expanded={helpOpen()}
                    title="What do the categories mean?"
                    on:click={() => setHelpOpen(!helpOpen())}
                    on:keydown={(event: KeyboardEvent) =>
                      activate(event, () => setHelpOpen(!helpOpen()))
                    }
                  >
                    ?
                  </span>
                </span>
                <span
                  style={styles.toggle}
                  role="button"
                  tabindex={0}
                  title={
                    catView() === "bars"
                      ? "Switch to context rings (donut per session)"
                      : "Switch to the bars table"
                  }
                  on:click={flipCatView}
                  on:keydown={(event: KeyboardEvent) => activate(event, flipCatView)}
                >
                  {catView() === "bars" ? "○ rings" : "▮ bars"}
                </span>
              </div>
              <Show when={helpOpen()}>
                {/* [B30] The in-panel copy of docs/basics.md: categories
                    explained where they are read, no trip to the repo. */}
                <div style={styles.helpBox}>
                  <div style={styles.helpLine}>
                    <span style={styles.helpNote}>Estimates (~4 chars/token latin; Cyrillic ~2.5), measured before every model request.</span>
                  </div>
                  <For each={CATEGORIES}>
                    {([key, label]) => (
                      <div style={styles.helpLine}>
                        <span style={{ color: categoryColorCss(key), opacity: 1 }}>{label}</span>
                        <span> - {CAT_HELP[key]}</span>
                      </div>
                    )}
                  </For>
                  <div style={styles.helpLine}>
                    <span style={styles.helpNote}>Window % is usable: the limit minus the output reserve.</span>
                  </div>
                </div>
              </Show>
              <Show when={catView() === "rings"}>
                {/* [B27, V2 layout] Ring left, legend right: one shared
                    palette key for every ring below, values and shares beside
                    the arcs. The hole carries this session's total and its
                    share of the window; the full text rows stay in the bars
                    view. */}
                <div style={styles.donutRow}>
                  <CatDonut
                    items={donutItems(row())}
                    size={104}
                    stroke={12}
                    label={`context breakdown, total ${fmt(row().ctx)}`}
                    labels={CATEGORY_LABELS}
                    center={
                      <>
                        <span style={styles.donutTotal}>{fmt(row().ctx)}</span>
                        <Show when={row().usable > 0}>
                          <span style={styles.donutPct}>{percent(row().ctx, row().usable)} of window</span>
                        </Show>
                        <Show when={!CAT_SHORT.some(([k]) => (row()[k] || 0) > 0)}>
                          <span style={styles.donutPct}>no data yet</span>
                        </Show>
                      </>
                    }
                  />
                  <div style={styles.donutLegend}>
                    <For each={legendCategories(row())}>
                      {(category) => (
                        <div style={styles.legendRow}>
                          <span
                            style={{ ...styles.legendDot, background: categoryColorCss(category[0]) }}
                            title={category[1]}
                          />
                          <span
                            style={{ overflow: "hidden", "text-overflow": "ellipsis", "white-space": "nowrap" }}
                            title={
                              category[0] === "media" && residualMediaDetail(row()) !== ""
                                ? `${category[1]} ${residualMediaDetail(row())}`
                                : category[1]
                            }
                          >
                            {category[1]}
                          </span>
                          <span style={styles.value}>{fmt(row()[category[0]])}</span>
                          <span style={styles.legendShare}>{percent(row()[category[0]] ?? 0, row().ctx)}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
              <Show when={catView() === "bars"}>
                <div style={styles.section}>
                  <For each={visibleCategories(row())}>
                    {(category) => (
                      <div style={styles.row}>
                        {/* The colored label carries the category identity at full opacity - a tint under dim alpha was the exact contrast bug the review caught in the name colors, not repeated here. */}
                        <span style={{ ...styles.label, opacity: 1, color: categoryColorCss(category[0]) }}>
                          {category[1]}
                          {/* 2.1.3: the muted media detail on the Media row only. */}
                          <Show when={category[0] === "media" && residualMediaDetail(row()) !== ""}>
                            <span
                              style={styles.mediaDetail}
                              title="Media detected in the measured payload (items + bytes). The media number is the residual attributed to those parts - media tokens themselves are priced provider-side, never re-estimated."
                            >
                              {" "}
                              {residualMediaDetail(row())}
                            </span>
                          </Show>
                        </span>
                        <span style={styles.value}>{fmt(row()[category[0]])}</span>
                        <span style={styles.track}>
                          <span
                            style={{
                              ...styles.fill,
                              display: "block",
                              width: barWidth(row()[category[0]] ?? 0),
                              background: categoryColorCss(category[0]),
                            }}
                          />
                        </span>
                        <span style={styles.share}>
                          {percent(row()[category[0]] ?? 0, row().ctx)}
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              </Show>

              <div style={styles.meta}>
                <span>{stamp(row().updatedAt)}</span>
                <span>{row().source || "none"}</span>
                <Show when={row().stale}>
                  <span>stale after compaction</span>
                </Show>
                <Show when={row().reserve > 0}>
                  <span>reserve {fmt(row().reserve)}</span>
                </Show>
                <Show when={row().preCtx > 0}>
                  <span>
                    before compaction {fmt(row().preCtx)}
                    {row().preDenom > 0
                      ? ` (${Math.round((row().preCtx / row().preDenom) * 100)}%)`
                      : ""}
                  </span>
                </Show>
                {/* B20: distance to the compaction trigger in the session's own
                    units, hidden entirely when it is not computable (no usable
                    window measured yet) - no zero placeholder. */}
                <Show
                  when={
                    compactionLeftLabel(row().ctx ?? 0, row().usable ?? 0) != null
                  }
                >
                  <span title="Distance to the compaction trigger: the usable window (limit minus the output reserve) minus the current context, with the share of the window still left.">
                    {compactionLeftLabel(row().ctx ?? 0, row().usable ?? 0)}
                  </span>
                </Show>
                <Show when={(row().lifetime ?? 0) > 0}>
                  <span title="Cumulative tokens this session burned over its whole lifetime (prompt incl. cache + output + reasoning). Survives compaction.">
                    lifetime {fmt(row().lifetime ?? 0)}
                  </span>
                </Show>
              </div>

              <Show when={childCount() > 0}>
                <div style={styles.section}>
                  <div
                    style={styles.totalRow}
                    title="Sum of each session's own context usage (every session has its own window)"
                  >
                    <span style={styles.label}>Family total</span>
                    <span style={styles.value}>{fmt(familyTotal())}</span>
                    <span style={styles.share}>{rows().length} sessions</span>
                  </div>
                  <Show when={familyLifetime() > 0}>
                    <div
                      style={styles.totalRow}
                      title="Cumulative tokens the whole family burned over every session's lifetime (prompt incl. cache + output + reasoning). Does not reset on compaction."
                    >
                      <span style={styles.label}>Lifetime</span>
                      <span style={styles.value}>{fmt(familyLifetime())}</span>
                      <span style={styles.share}>all tokens</span>
                    </div>
                  </Show>
                  <div style={styles.titleRow}>
                    <span style={styles.title}>
                      {/* The root owns every direct child, so it needs its own
                          toggle: without it the largest branch (all subagents)
                          could not be collapsed, only paged. */}
                      <Show when={root()?.sessionID}>
                        {(rootID) => (
                          <span
                            style={styles.caret}
                            role="button"
                            tabindex={0}
                            title={
                              isCollapsed(rootID())
                                ? "Expand every subagent"
                                : "Collapse every subagent"
                            }
                            on:click={() => toggleRoot()}
                            on:keydown={(event: KeyboardEvent) => {
                              if (event.key !== "Enter" && event.key !== " ")
                                return
                              event.preventDefault()
                              toggleRoot()
                            }}
                          >
                            {isCollapsed(rootID()) ? "▸" : "▾"}
                          </span>
                        )}
                      </Show>
                      Subagents ({childCount()})
                    </span>
                    <span
                      style={styles.toggle}
                      role="button"
                      tabindex={0}
                      title="Sort: tree (parents first) / by size / by first start / by last reply"
                      on:click={() => setSortMode(nextSort(sortMode()))}
                      on:keydown={(event: KeyboardEvent) =>
                        activate(event, () => setSortMode(nextSort(sortMode())))
                      }
                    >
                      {sortLabel(sortMode())}
                    </span>
                  </div>
                  <Show when={familyCatParts().length > 0}>
                    <div style={styles.subCats} title="Category totals across every descendant session">
                      <span style={{ opacity: 0.5 }}>Family cats</span>
                      <div style={styles.subCatsLine}>
                        <For each={familyCatParts()}>
                          {(part) => (
                            <span style={styles.catPair}>
                              <span style={{ ...styles.catLabel, opacity: 1, color: categoryColorCss(part.key) }}>{part.label}</span>
                              <span style={styles.catValue}>{part.value}</span>
                            </span>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                  <div style={styles.section}>
                  <div style={catView() === "rings" ? styles.subGrid : styles.subList}>
                  <For each={list().shown}>
                    {(child) => (
                      <div
                        id={`cx-card-${child.sessionID}`}
                        style={{
                          ...styles.subRow,
                          ...(catView() === "rings" ? styles.subRowRings : null),
                          ...(catView() === "bars"
                            ? { "padding-left": `${7 + Math.max(0, depthOf(child.sessionID) - 1) * 14}px` }
                            : null),
                          // The landing card of an "under X" jump flashes for
                          // ~1.4s so the user can see WHICH of the dozen
                          // same-named agents they landed on.
                          ...(flashID() === child.sessionID
                            ? { outline: "2px solid rgba(110,160,255,0.95)", "outline-offset": "1px" }
                            : null),
                        }}
                        role="button"
                        tabindex={0}
                        title={`Open session ${child.sessionID} · depth ${depthOf(child.sessionID)} · under ${parentLabel(child)}`}
                        on:click={() => openSession(child)}
                        on:keydown={(event: KeyboardEvent) =>
                          activate(event, () => openSession(child))
                        }
                      >
                        <Show when={catView() === "rings"}>
                          {/* [B27, V2 layout] One ring per subagent: the
                              session's total sits in the hole, the card's two
                              lines carry name/model/ctx% and the start/last
                              times (the category chips stay in the bars view).
                              The subtree total, when any, gets its own muted
                              line below. The tooltip still carries the exact
                              per-category numbers on hover. */}
                          <div
                            style={styles.subRingBox}
                            title={
                              catParts(child).map((p) => `${p.label} ${p.value}`).join(" · ") ||
                              "no measured categories yet"
                            }
                          >
                            <CatDonut
                              items={donutItems(child)}
                              size={48}
                              stroke={6}
                              label={`${child.agent || "sub"} context breakdown`}
                              labels={CATEGORY_LABELS}
                              center={<span style={styles.subRingTotal}>{fmt(child.ctx)}</span>}
                            />
                          </div>
                        </Show>
                        <div style={styles.subBody}>
                        <div style={styles.sub}>
                          <span style={styles.subName} title={modelLabel(child)}>
                            <Show when={childCountOf(child.sessionID) > 0}>
                              <span
                                style={styles.caret}
                                role="button"
                                tabindex={0}
                                title={
                                  isCollapsed(child.sessionID)
                                    ? "Expand this branch"
                                    : "Collapse this branch"
                                }
                                on:click={(event: MouseEvent) => {
                                  event.stopPropagation()
                                  toggleCollapsed(child.sessionID)
                                }}
                                on:keydown={(event: KeyboardEvent) => {
                                  if (event.key !== "Enter" && event.key !== " ") return
                                  event.preventDefault()
                                  event.stopPropagation()
                                  toggleCollapsed(child.sessionID)
                                }}
                              >
                                {isCollapsed(child.sessionID) ? "▸" : "▾"}
                              </span>
                            </Show>
                            <Show when={catView() === "bars" && depthOf(child.sessionID) >= 2}>
                              <span style={styles.depth}>L{depthOf(child.sessionID)}</span>
                            </Show>
                            <span style={{ color: nameColorCss(child.agent, "agent") }}>
                              {child.agent || "sub"}
                            </span>
                            <Show when={catView() === "bars" && child.modelID && child.modelID !== (root()?.modelID ?? "")}>
                              {/* The bars view dedupes against the header. The
                                  rings view prints the model on its own line
                                  (the root's model is not in a card there),
                                  so it is never hidden. The tint carries the
                                  distinction, not the dim opacity: the colored
                                  model span must not inherit subModel's 0.55
                                  alpha, which would push the hsl tint below
                                  readable contrast on a light theme. */}
                              <span style={{ ...styles.subModel, opacity: 1, color: nameColorCss(child.modelID, "model") }}> · {child.modelID}</span>
                            </Show>
                          </span>
                          <span style={styles.subValue}>
                            {/* In the rings view the total already sits in the
                                hole: the cell keeps only the window share. The
                                bars view prints both, as before. */}
                            <Show when={catView() === "bars" || !(child.usable > 0)}>
                              {fmt(child.ctx)}
                            </Show>
                            <Show when={child.usable > 0}>
                              <span style={styles.subPercent}>
                                {" "}
                                {percent(child.ctx, child.usable)}
                              </span>
                            </Show>
                            {/* A subagent that spawned its own subagents: those
                                children are SEPARATE rows (each its own window),
                                so the plain own ctx under-reports the branch.
                                The bars row has room to print the whole subtree
                                total inline; rings would squeeze the agent name
                                (only the name shrinks in that flex row), so it
                                gets its own muted line below instead. */}
                            <Show when={catView() === "bars" && (subtreeOf(child.sessionID)?.sessions ?? 0) > 1}>
                              <span
                                style={styles.subFamily}
                                title={`own ${fmt(child.ctx)} + ${(subtreeOf(child.sessionID)?.sessions ?? 1) - 1} descendant session(s) = ${fmt(subtreeOf(child.sessionID)?.ctx ?? 0)} total (each session has its own window)`}
                              >
                                {" "}
                                (all {fmt(subtreeOf(child.sessionID)?.ctx ?? 0)})
                              </span>
                            </Show>
                          </span>
                        </div>
                        <Show when={catView() === "rings" && (subtreeOf(child.sessionID)?.sessions ?? 0) > 1}>
                          {/* Rings card: the subtree total gets its OWN line in
                              subBody (flex-column), NOT a child of the name row
                              (a flex row where only the name shrinks). */}
                          <span
                            style={{ ...styles.subFamily, display: "block" }}
                            title={`own ${fmt(child.ctx)} + ${(subtreeOf(child.sessionID)?.sessions ?? 1) - 1} descendant session(s) = ${fmt(subtreeOf(child.sessionID)?.ctx ?? 0)} total (each session has its own window)`}
                          >
                            (all {fmt(subtreeOf(child.sessionID)?.ctx ?? 0)})
                          </span>
                        </Show>
                        <Show when={catView() === "rings" && child.modelID}>
                          {/* Rings-only model line: the card is narrow (180px
                              grid track), so the model gets a full-width row of
                              its own instead of fighting the agent name for
                              the first line. Ellipsis + title keep the whole
                              provider/model reachable. */}
                          <span
                            style={{ ...styles.subModel, opacity: 1, color: nameColorCss(child.modelID, "model"), ...styles.subModelRings }}
                            title={modelLabel(child)}
                          >
                            {child.modelID}
                          </span>
                        </Show>
                        <Show when={catView() === "rings" && depthOf(child.sessionID) >= 2 && child.parentID !== "" && child.parentID !== (root()?.sessionID ?? "")}>
                          {/* [B27] The grid has no indent, so the parent link
                              is spelled out on the card itself (the tooltip
                              alone was too easy to miss). Clicking it must NOT
                              bubble to the card's openSession: it jumps to the
                              parent's card in this same grid instead - all the
                              family is already listed here, no extra tab. */}
                          <span
                            style={styles.subUnder}
                            role="button"
                            tabindex={0}
                            title={`Jump to the ${parentLabel(child)} card (everything under it is already listed here)`}
                            on:click={(event: MouseEvent) => {
                              event.stopPropagation()
                              jumpToCard(child.parentID)
                            }}
                            on:keydown={(event: KeyboardEvent) => {
                              if (event.key !== "Enter" && event.key !== " ") return
                              event.preventDefault()
                              event.stopPropagation()
                              jumpToCard(child.parentID)
                            }}
                          >
                            ↳ under {parentLabel(child)}
                          </span>
                        </Show>
                        <Show when={catView() === "bars"}>
                        <Show when={catParts(child).length > 0}>
                          <div style={styles.subCatsLine}>
                            <For each={catParts(child)}>
                              {(part) => (
                                <span style={styles.catPair}>
                                  <span style={{ ...styles.catLabel, opacity: 1, color: categoryColorCss(part.key) }}>{part.label}</span>
                                  <span style={styles.catValue}>{part.value}</span>
                                </span>
                              )}
                            </For>
                          </div>
                        </Show>
                        </Show>
                        <div style={{ ...styles.subTimes, ...(catView() === "rings" ? { ...styles.subTimesRings, ...styles.subTimesRingsStack } : null) }}>
                          {/* Entries written before 2.0.4 carry no startedAt/firstSeenAt and are only re-stamped when that session is measured again - old subagent sessions never are. A tilde marks the honest fallback: last activity, not a known start (the report must not invent a first-write time it does not have). Rendered in BOTH views: the time sorts work in both, so their keys stay visible. Both labels carry the DATE too (MM-DD HH:MM:SS visible, full YYYY-MM-DD in the title) so a session from last week is not confused with a HH:MM:SS today; rings cards use the one-letter labels (s/l) to keep the wider stamp on the narrow grid track. */}
                          <span
                            style={styles.timeSpan}
                            title={
                              child.startedAt
                                ? `start ${fullStamp(child.startedAt)}`
                                : `start ~${fullStamp(child.updatedAt)} (no first-write stamp - entry written by an older plugin build; showing last activity instead)`
                            }
                          >
                            {catView() === "rings" ? "s" : "start"} {child.startedAt ? stamp(child.startedAt) : `~${stamp(child.updatedAt)}`}
                          </span>
                          <span style={styles.timeSpan} title={`last ${fullStamp(child.updatedAt)}`}>
                            {catView() === "rings" ? "l" : "last"} {stamp(child.updatedAt)}
                          </span>
                        </div>
                        </div>
                      </div>
                    )}
                  </For>
                  </div>
                  <Show when={visibility().hidden > 0}>
                    <div style={styles.subMore}>
                      <span style={styles.subName}>
                        {visibility().hidden} hidden in collapsed branches
                      </span>
                    </div>
                  </Show>
                  <Show when={list().hidden.length > 0}>
                    <div style={styles.subMore}>
                      <span style={styles.subName}>+{tail().count} more</span>
                      <span style={styles.value}>
                        {fmt(tail().hiddenCtx)}
                        {tail().percent === null ? "" : ` (${tail().percent}%)`}
                      </span>
                    </div>
                  </Show>
                  <Show when={canExpand()}>
                    <div style={styles.controls}>
                      <Show when={list().hidden.length > 0}>
                        <div
                          style={styles.link}
                          role="button"
                          tabindex={0}
                          title={`Show ${pageSize()} more rows`}
                          on:click={() => setExtraPages(extraPages() + 1)}
                          on:keydown={(event: KeyboardEvent) =>
                            activate(event, () => setExtraPages(extraPages() + 1))
                          }
                        >
                          Show {pageSize()} more ({list().hidden.length})
                        </div>
                      </Show>
                      <Show when={list().hidden.length > 0}>
                        <div
                          style={styles.link}
                          role="button"
                          tabindex={0}
                          on:click={() => setExpanded(true)}
                          on:keydown={(event: KeyboardEvent) =>
                            activate(event, () => setExpanded(true))
                          }
                        >
                          Show all ({childCount()})
                        </div>
                      </Show>
                      <Show when={expanded() || extraPages() > 0}>
                        <div
                          style={styles.link}
                          role="button"
                          tabindex={0}
                          on:click={() => {
                            setExpanded(false)
                            setExtraPages(0)
                          }}
                          on:keydown={(event: KeyboardEvent) =>
                            activate(event, () => {
                              setExpanded(false)
                              setExtraPages(0)
                            })
                          }
                        >
                          Collapse
                        </div>
                      </Show>
                      <Show when={visibility().hidden > 0}>
                        <div
                          style={styles.link}
                          role="button"
                          tabindex={0}
                          on:click={() => setCollapsed(new Set<string>())}
                          on:keydown={(event: KeyboardEvent) =>
                            activate(event, () => setCollapsed(new Set<string>()))
                          }
                        >
                          Expand branches
                        </div>
                      </Show>
                    </div>
                  </Show>
                </div>
                </div>
              </Show>
            </>
          )}
        </Show>
        <Show when={crossVisible()}>
          {(c) => (
            <div style={styles.section}>
              <div
                style={styles.totalRow}
                title="Every session this plugin measured across the whole snapshot (all roots and projects), not just the open family. Each session has its own window - this is a sum of token volumes, not one occupancy figure. The hit rate is the persisted prompt-cache share of the measured prompt."
              >
                <span style={styles.label}>All sessions ({c().sessions})</span>
                <span style={styles.value}>input {fmt(c().inputTokens)} tok</span>
                <span
                  style={styles.share}
                  title={
                    c().hitRate != null
                      ? "Prompt-cache hit rate across sessions with a reported cache pair."
                      : "No session in the snapshot reported a cache pair for its current prompt."
                  }
                >
                  {crossHitLabel()}
                </span>
              </div>
              <div style={styles.meta}>
                <span title="Cumulative tokens across all sessions' lifetimes (prompt incl. cache + output + reasoning), from the host's session.usage.updated totals. Hidden behind 'not reported' until at least one session reports one.">
                  {crossLifetimeLabel()}
                </span>
              </div>
            </div>
          )}
        </Show>
      </Show>
    </div>
  )
}
