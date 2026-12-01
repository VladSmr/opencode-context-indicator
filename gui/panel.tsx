// gui/panel.tsx
//
// The Desktop side-panel tab: the eight category rows of the TUI sidebar plus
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

import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { DesktopContextRpc } from "../lib/rpc.js"
import type { DesktopFamilyResult, DesktopRow } from "../lib/rpc.js"
import { fmt, splitFamily, familyTail, sumCtx, maxFamilyRows, familyDepth } from "../lib/format.js"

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
  ["other", "Other"],
] as const

type Category = (typeof CATEGORIES)[number]

// Short category labels for the compact lines under a subagent row and under
// the family total - the same letters the TUI log uses (u/a/r/t). The narrow
// side region cannot carry eight labelled rows per child.
const CAT_SHORT = [
  ["system", "s"],
  ["toolSchemas", "ts"],
  ["user", "u"],
  ["assistant", "a"],
  ["reasoning", "r"],
  ["toolArgs", "t"],
  ["toolOut", "to"],
  ["other", "o"],
] as const

type CatKey = (typeof CAT_SHORT)[number][0]

// "u 1.2k · a 3.4k · r 900" - only measured categories, so a session without
// reasoning does not print a zero it never had.
function catLine(row: Partial<Record<CatKey, number>>): string {
  return CAT_SHORT.filter(([key]) => (row[key] || 0) > 0)
    .map(([key, label]) => `${label} ${fmt(row[key] || 0)}`)
    .join(" · ")
}

// A category that measured zero costs a row and says nothing: a real panel
// showed "Other 0 0%" under eight fixed rows. Zero rows are dropped, but the
// full eight-row layout is kept when NOTHING is measured, so a freshly created
// session does not collapse into an empty block (the caller only renders this
// when the row exists, but every category can still be 0 while `ctx` is not).
function visibleCategories(row: DesktopRow): ReadonlyArray<Category> {
  const shown = CATEGORIES.filter((c) => (row[c[0]] || 0) > 0)
  return shown.length > 0 ? shown : CATEGORIES
}

// "provider/model" for the header TOOLTIP; the visible header stays the bare
// model id (the row has a fixed width and a long id is clipped by CSS anyway).
function modelLabel(row: DesktopRow): string {
  const model = row.modelID || "unknown model"
  return row.providerID ? `${row.providerID}/${model}` : model
}

// Deterministic HH:MM:SS in LOCAL time, built from the Date getters instead of
// toLocaleTimeString(): the latter follows the host locale (AM/PM, dotted
// separators, seconds dropped) and made the pill/panel text differ from the TUI
// sidebar on the same machine.
function timeOnly(iso: string): string {
  if (!iso) return "?"
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return "?"
    const pad = (n: number) => String(n).padStart(2, "0")
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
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
    background: "currentColor",
    opacity: "0.12",
    overflow: "hidden",
  },
  fill: {
    height: "4px",
    "border-radius": "2px",
    background: "currentColor",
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
    opacity: "0.9",
    "font-size": "11px",
    "font-weight": "550",
  },
  subModel: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    opacity: "0.55",
  },
  subCats: {
    "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    "font-size": "10px",
    opacity: "0.5",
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
  const [error, setError] = createSignal("")
  const [loaded, setLoaded] = createSignal(false)
  // Visible-row cap: the server sends its effective value (env override read
  // where process.env exists); the local fallback covers a server without it.
  const [maxRows, setMaxRows] = createSignal(maxFamilyRows())
  // "Show all" expands the subagent list past the cap. Kept OUTSIDE the poll so
  // it does not collapse every 1.5 s; reset when the panel switches session.
  const [expanded, setExpanded] = createSignal(false)
  // The subagent list reads as a tree (parents before children, indented) or by
  // size (heaviest first). Tree is the default: the indentation is what makes
  // "subagents of subagents" visible. Kept outside the poll, like `expanded`.
  const [tree, setTree] = createSignal(true)

  createEffect(() => {
    const sessionID = props.session.id
    // One request at a time: the poll period (1.5 s) is shorter than the
    // server's collect budget, so overlapping calls could resolve out of order.
    let pending = false
    let disposed = false
    setLoaded(false)
    // Never show another session's numbers while this one loads.
    setRows([])
    setError("")
    setExpanded(false)
    setMaxRows(maxFamilyRows())

    const load = async () => {
      if (disposed || pending) return
      pending = true
      try {
        const result = (await ctx.client
          .rpc(DesktopContextRpc)
          .family({ sessionID })) as DesktopFamilyResult | undefined
        if (disposed) return
        setRows(Array.isArray(result?.rows) ? result.rows : [])
        if (typeof result?.maxRows === "number" && result.maxRows >= 0) {
          setMaxRows(Math.floor(result.maxRows))
        }
        setError("")
      } catch (err) {
        // A missing server part, an older plugin build or a restarting server
        // all land here: keep the last rows, show the reason above them.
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
  })

  const root = () => rows()[0]
  // Heaviest-first only in "by size" mode: splitFamily() re-sorts children. Tree
  // mode keeps the server's BFS order (a parent always precedes its children, so
  // indentation reads as a tree) and applies the same cap. Both modes share the
  // same limit, so the total, the tail and the expand control never disagree.
  const list = createMemo(() => {
    const limit = expanded() ? Number.MAX_SAFE_INTEGER : maxRows()
    if (!tree()) return splitFamily(rows(), limit)
    const kids = rows().slice(1)
    return {
      root: rows()[0] ?? null,
      shown: kids.slice(0, limit),
      hidden: kids.slice(limit),
    }
  })

  // Total child count is independent of the cap and of the sort mode.
  const childCount = createMemo(() => Math.max(0, rows().length - 1))
  const canExpand = createMemo(() => childCount() > maxRows())

  // Depth per session, computed once per poll (the tree view reads it per row).
  const depths = createMemo(() => {
    const map = new Map<string, number>()
    for (const row of rows()) map.set(row.sessionID, familyDepth(rows(), row.sessionID))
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

  // Tail summary for the "+N more" row when some children are hidden.
  const tail = createMemo(() => familyTail(list().hidden, familyTotal()))

  // Whole family's category sum, the same "family cats" line the TUI log prints:
  // DESCENDANTS only (the root's own categories are already the eight rows
  // above). rows() holds every measured member (the display cap only trims the
  // list), so the sum covers every descendant.
  const familyCats = createMemo(() => {
    const totals: Record<CatKey, number> = {
      system: 0,
      toolSchemas: 0,
      user: 0,
      assistant: 0,
      reasoning: 0,
      toolArgs: 0,
      toolOut: 0,
      other: 0,
    }
    for (const row of rows().slice(1)) {
      for (const [key] of CAT_SHORT) {
        totals[key] += row[key] || 0
      }
    }
    return catLine(totals)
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
                <span style={styles.model} title={modelLabel(row())}>
                  {row().modelID || "unknown model"}
                </span>
                <span style={styles.total}>
                  {fmt(row().ctx)}
                  {row().usable > 0
                    ? ` / ${fmt(row().usable)} (${percent(row().ctx, row().usable)})`
                    : ""}
                </span>
              </div>

              <div style={styles.section}>
                <For each={visibleCategories(row())}>
                  {(category) => (
                    <div style={styles.row}>
                      <span style={styles.label}>{category[1]}</span>
                      <span style={styles.value}>{fmt(row()[category[0]])}</span>
                      <span style={styles.track}>
                        <span
                          style={{
                            ...styles.fill,
                            display: "block",
                            width: barWidth(row()[category[0]]),
                          }}
                        />
                      </span>
                      <span style={styles.share}>
                        {percent(row()[category[0]], row().ctx)}
                      </span>
                    </div>
                  )}
                </For>
              </div>

              <div style={styles.meta}>
                <span>{timeOnly(row().updatedAt)}</span>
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
                  <div style={styles.titleRow}>
                    <span style={styles.title}>Subagents ({childCount()})</span>
                    <span
                      style={styles.toggle}
                      role="button"
                      tabindex={0}
                      title={
                        tree()
                          ? "Sort by context usage instead"
                          : "Show the parent/child tree"
                      }
                      on:click={() => setTree(!tree())}
                      on:keydown={(event: KeyboardEvent) =>
                        activate(event, () => setTree(!tree()))
                      }
                    >
                      {tree() ? "by size" : "tree"}
                    </span>
                  </div>
                  <Show when={familyCats()}>
                    <div style={styles.subCats} title="Category totals across every descendant session">
                      Family cats {familyCats()}
                    </div>
                  </Show>
                  <div style={styles.section}>
                  <For each={list().shown}>
                    {(child) => (
                      <div
                        style={{
                          ...styles.subRow,
                          "padding-left": `${7 + Math.max(0, depthOf(child.sessionID) - 1) * 14}px`,
                        }}
                        role="button"
                        tabindex={0}
                        title={`Open session ${child.sessionID} · depth ${depthOf(child.sessionID)} · under ${parentLabel(child)}`}
                        on:click={() => openSession(child)}
                        on:keydown={(event: KeyboardEvent) =>
                          activate(event, () => openSession(child))
                        }
                      >
                        <div style={styles.sub}>
                          <span style={styles.subName} title={modelLabel(child)}>
                            <Show when={depthOf(child.sessionID) >= 2}>
                              <span style={styles.depth}>L{depthOf(child.sessionID)}</span>
                            </Show>
                            {child.agent || "sub"}
                            <Show when={child.modelID && child.modelID !== (root()?.modelID ?? "")}>
                              <span style={styles.subModel}> · {child.modelID}</span>
                            </Show>
                          </span>
                          <span style={styles.value}>
                            {fmt(child.ctx)}
                            {child.usable > 0
                              ? ` (${percent(child.ctx, child.usable)})`
                              : ""}
                          </span>
                        </div>
                        <Show when={catLine(child)}>
                          {(line) => <div style={styles.subCats}>{line()}</div>}
                        </Show>
                      </div>
                    )}
                  </For>
                  <Show when={list().hidden.length > 0}>
                    <div style={styles.subMore}>
                      <span style={styles.subName}>+{tail().count} more</span>
                      <span style={styles.value}>
                        {fmt(tail().hiddenCtx)}
                        {tail().percent === null ? "" : ` (${tail().percent}%)`}
                      </span>
                    </div>
                  </Show>
                  <Show when={canExpand() || expanded()}>
                    <div
                      style={styles.link}
                      role="button"
                      tabindex={0}
                      on:click={() => setExpanded(!expanded())}
                      on:keydown={(event: KeyboardEvent) =>
                        activate(event, () => setExpanded(!expanded()))
                      }
                    >
                      {expanded()
                        ? "Collapse"
                        : `Show all (${childCount()})`}
                    </div>
                  </Show>
                </div>
                </div>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  )
}
