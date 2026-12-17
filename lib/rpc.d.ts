// lib/rpc.d.ts
//
// Type surface of the Desktop RPC contract (lib/rpc.js). The GUI part is
// TypeScript, the server part is JS, so the row type lives here once and the
// GUI imports it: `DesktopRow` must stay in sync with ROW_PROPERTIES, which the
// T30 gate check enforces at runtime.

import type { Rpc } from "@opencode/plugin/rpc"

/** One row of the Desktop context panel: one session, its own window. */
export interface DesktopRow {
  readonly sessionID: string
  /** "" for the root session of the family (resolved nearest measured ancestor). */
  readonly parentID: string
  /**
   * True depth from the root (0 = root, phantom hops counted). Optional on the
   * wire: an older server does not emit it, so the panel walks parentID instead.
   */
  readonly depth?: number
  readonly agent: string
  readonly modelID: string
  readonly providerID: string
  /** Context tokens in use (prompt + tool schemas + system). */
  readonly ctx: number
  readonly input: number
  /**
   * Cumulative lifetime token spend (prompt incl. cache + output + reasoning).
   * Survives compaction; distinct from `ctx` (the current window fill). 0 when
   * the host never reported `session.usage.updated`.
   */
  readonly lifetime?: number
  /** Lifetime cost in USD; 0 when unknown. */
  readonly lifetimeCost?: number
  /** The engine's usable window; 0 when the model limits are not known yet. */
  readonly usable: number
  /** The compaction reserve subtracted from the window; 0 when unknown. */
  readonly reserve: number
  readonly user: number
  readonly assistant: number
  readonly reasoning: number
  readonly toolArgs: number
  readonly toolOut: number
  readonly system: number
  readonly toolSchemas: number
  /**
   * 2.1.3 owner rework: media is a TRUE 9th category. `media` and `other`
   * partition the residual: with detected media parts the whole residual sits
   * in `media` and `other` is 0, otherwise `media` is 0. An older server that
   * does not emit the cell flattens to 0.
   */
  readonly media: number
  readonly other: number
  /**
   * Media metadata behind the media category (2.1.3): media items and bytes
   * detected in the measured payload. Optional on the wire (an older server
   * does not emit them); absent/0 both mean "no media" - the media row reads
   * a plain 0.
   */
  readonly mediaItems?: number
  readonly mediaBytes?: number
  /** "live" | "snapshot" | "client-context" | "no-data" (or an engine tag). */
  readonly source: string
  /** ISO timestamp of the measurement; "" when unknown. */
  readonly updatedAt: string
  /**
   * Host session creation time (first launch), else the first write this plugin
   * made for the session; "" when unknown. Optional on the wire: a window may
   * talk to an older server that does not emit it yet.
   */
  readonly startedAt?: string
  /** The session was compacted after this measurement. */
  readonly stale: boolean
  /**
   * B17: the ctx figure is a char estimate from the context hook (no provider
   * usage yet). Optional on the wire: an older server does not emit it.
   */
  readonly est?: boolean
  /** Context tokens BEFORE the most recent compaction (B9); 0 when absent. */
  readonly preCtx: number
  /** Usable window at the time of capture; 0 when no preCompaction was recorded. */
  readonly preDenom: number
  /** "compaction-hook" | "event-snapshot" | "persisted-borrow" | "" (B9). */
  readonly preSource: string
}

/**
 * XS-1 (2.1.4): cross-session aggregate over the whole state.json snapshot
 * (every measured session the server's process sees, not just the open
 * family). Rides the existing `family` poll response as an ADDITIVE OPTIONAL
 * field: an older server does not emit it and the panel hides the aggregate
 * line. Honesty rule (upstream request #58024): a figure that cannot be
 * computed is absent (null on the pure server-side computation is omitted on
 * the wire) - the panel renders "not reported" / "n/a", never a fake 0%.
 */
export interface DesktopCrossSessionStats {
  /** Distinct measured (non-phantom) sessions in the snapshot. */
  readonly sessions: number
  /** Sum of the entries' full-prompt `input` over non-phantom entries. */
  readonly inputTokens: number
  /**
   * Sum of the persisted cache-pair anchors (`cacheInput`, the FULL prompt the
   * pair was measured against; 2.0.6+). Absent when no entry carries a valid
   * pair (a finite anchor <= the entry's own input).
   */
  readonly cacheInputTokens?: number
  /**
   * cacheInputTokens / pairInputTokens (0..1) - the denominator counts only
   * prompts of pair-valid sessions. Absent when no valid pair exists
   * or nothing was measured - rendered "hit n/a", never 0%.
   */
  readonly hitRate?: number
  /**
   * Sum of the cumulative lifetime token totals (host `session.usage.updated`,
   * 2.0.8+). Absent when no entry reports one - rendered "lifetime not
   * reported".
   */
  readonly lifetimeTokens?: number
}

/** Output of the `family` method. */
export interface DesktopFamilyResult {
  readonly rows: readonly DesktopRow[]
  /**
   * Effective visible-row cap (env override read server-side); 0 hides all children.
   * Optional on the wire so a newer window can talk to an older server.
   */
  readonly maxRows?: number
  /**
   * Cross-session aggregate (XS-1, 2.1.4). Optional on the wire: an older
   * server does not emit it.
   */
  readonly cross?: DesktopCrossSessionStats
}

export declare const DesktopContextRpc: Rpc.PortableDefinition
export declare const DESKTOP_ROW_KEYS: readonly string[]
