// lib/tui-data.d.ts
//
// Types for lib/tui-data.js (the TUI data layer). state.json is written by
// writeStateFile() in index.js and is untrusted input — every consumer treats
// the fields as optional.

export interface Categories {
  user?: number
  assistant?: number
  reasoning?: number
  toolArgs?: number
  toolOut?: number
  system?: number | null
  toolSchemas?: number | null
  other?: number
}

export interface StateEntry {
  sessionID?: string
  parentID?: string | null
  role?: string
  agent?: string | null
  model?: string
  providerID?: string
  ctx?: number
  /** FULL prompt: wire non-cached input + cache read + write (see cache.js promptTotalOf). */
  input?: number
  usable?: number | null
  reserve?: number | null
  limit?: number | null
  reasoning?: number
  /**
   * Cumulative lifetime token spend from the host's `session.usage.updated`:
   * full prompt (input + cache read/write) + output + reasoning. Not the window
   * fill - it survives compaction. Absent/null when the host never reported it.
   */
  lifetimeTokens?: number | null
  /** Cumulative lifetime cost (USD) reported alongside lifetimeTokens. */
  lifetimeCost?: number | null
  /** ISO time lifetimeTokens was last updated. */
  lifetimeAt?: string | null
  categories?: Categories
  /** Per-tool tool-result split: tool name -> estimated tokens. */
  toolOutByTool?: Record<string, number>
  /** Provider-reported prompt-cache tokens (exact; a subset of the full prompt). */
  cacheRead?: number | null
  cacheWrite?: number | null
  /** The full prompt the cache pair was measured against (pairing proof; null = legacy). */
  cacheInput?: number | null
  /** Redundant tool output (waste detector). Findings here are path-free. */
  reclaim?: {
    tokens: number
    count: number
    findings?: Array<{
      kind?: string
      name?: string
      n?: number
      tokens?: number
    }>
  } | null
  /** ISO time of the last session.compacted (marker only). */
  compactedAt?: string | null
  /** True while the entry still shows pre-compaction numbers. */
  compactStale?: boolean
  /**
   * B17: true while ctx/input are a char ESTIMATE from the context hook (no
   * provider usage yet - shown before the first completed step). Every surface
   * prints "(est)". A provider-exact write clears it.
   */
  est?: boolean
  /**
   * Snapshot of the context BEFORE the most recent compaction (B9).
   * Lives INSIDE the session entry and rotates away with family eviction.
   * A newer compaction REPLACES it with fresh values. A no-op compaction on a
   * session that has never been measured leaves this field absent (the house
   * rule: nothing measured -> no field / no fake baseline).
   */
  preCompaction?: {
    ctx: number
    input?: number | null
    reasoning?: number | null
    cacheRead?: number | null
    cacheWrite?: number | null
    /** Usable window AT CAPTURE TIME (percentage denominator); null/absent on legacy entries. */
    denom?: number | null
    /**
     * B12: the pre-compaction category split (tokens). Absent on entries written
     * before 2.0.5 / on a fallback with no breakdown. Estimates, like every
     * category here; /cx labels the line "(est)".
     */
    categories?: {
      user?: number
      assistant?: number
      reasoning?: number
      toolArgs?: number
      toolOut?: number
      system?: number | null
      toolSchemas?: number | null
      other?: number
    } | null
    capturedAt: string
    /** "compaction-hook" | "event-snapshot" | "persisted-borrow" */
    source: string
  } | null
  updatedAt?: string
}

export declare const STATE_FILE: string
export declare const POLL_MS: number
export interface ComposerStatus {
  percent: number
  label: string
  /** B17: the percentage is a char estimate (context hook), not provider usage. */
  est?: boolean
  /**
   * B22: anchored to the compaction trigger - the share of the usable window
   * still LEFT is <= 25% (warning) or <= 10% (danger), boundary inclusive.
   */
  tone?: "warning" | "danger"
}

/**
 * B20: the ONE composition of the /cx compact-at row, shared by
 * lib/tui-panel.ts and pinned by the unit harness (T99). Pure; `root` is the
 * root entry's `{ ctx, usable, reserve }`-ish shape (fields optional, root may
 * be null). Tail `- ~46.0k left (23%)` is omitted when the distance is not
 * computable. Worst case fits panelLayout's 60-column default grid.
 */
export declare function compactLineOf(root: {
  ctx?: number | null
  usable?: number | null
  reserve?: number | null
} | null | undefined): string
export declare const COMPACTION_WARN_LEFT_PERCENT: number
export declare const COMPACTION_DANGER_LEFT_PERCENT: number
export declare function composerStatus(
  entry: StateEntry | null | undefined,
): ComposerStatus | null
export declare function readSnapshot(): Record<string, StateEntry>
export declare function collectFamily(
  snapshot: Record<string, StateEntry>,
  rootID: string,
): StateEntry[]
export declare function fmt(n: number): string
export declare function num(v: unknown): number
export declare const MAX_FAMILY_ROWS: number
export interface FamilySplit {
  root: StateEntry | null
  shown: StateEntry[]
  hidden: StateEntry[]
  hiddenCtx: number
}
export declare function splitFamily(
  rows: readonly StateEntry[],
  limit?: number,
): FamilySplit
export interface FamilyTail {
  count: number
  hiddenCtx: number
  percent: number | null
  text: string
}
export declare function familyTail(
  hidden: readonly StateEntry[],
  total: number,
): FamilyTail
export declare function sumCtx(
  rows:
    | ReadonlyArray<{ ctx?: unknown } | null | undefined>
    | null
    | undefined,
): number
export declare function sumLifetime(
  rows:
    | ReadonlyArray<{ lifetimeTokens?: unknown } | null | undefined>
    | null
    | undefined,
): number
export declare function fit(s: string, w: number): string
export declare function updatedAt(iso: string | undefined): string
export declare function updatedCell(
  iso: string | undefined,
  stale: boolean | undefined,
  width: number,
  est?: boolean,
): string
export declare function panelLayout(panelWidth: number | undefined): {
  roleW: number
  modelW: number
  ctxW: number
  costW: number
  updW: number
  gutter: string
}
export declare function toolOutEntries(
  map: Record<string, number> | undefined,
  limit?: number,
): Array<[string, number]>

export interface SubtreeTotal {
  ctx: number
  sessions: number
  own: number
  /** Subtree cumulative lifetime spend (survives compaction). */
  lifetime: number
  /** This session's own lifetime spend. */
  ownLifetime: number
}
export declare function subtreeTotals(
  rows:
    | ReadonlyArray<
        {
          sessionID?: string
          parentID?: string | null
          ctx?: unknown
          lifetimeTokens?: unknown
        } | null | undefined
      >
    | null
    | undefined,
): Map<string, SubtreeTotal>
export declare function ctxCell(
  own: unknown,
  sub: { ctx?: unknown; sessions?: unknown } | null | undefined,
  denom: unknown,
): string
