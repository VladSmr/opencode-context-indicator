// lib/name-color.js
//
// Stable, stateless color assignment for entity names (agents, models) in the
// Desktop panel [B28]: the same name always renders in the same color - across
// re-renders, plugin instances and restarts - without any stored state, and
// the number of distinct names is unbounded (the user may have 2 or 200).
//
// How: FNV-1a over `<kind>\0<name>` -> one turn of the golden angle
// (137.508deg) per hash step lands quasi-uniformly on the hue wheel, so
// arbitrary name sets spread evenly with no palette table and no allocation
// bookkeeping. Deterministic by construction: the color IS a pure function of
// (name, kind), which is exactly the "always the same color" requirement -
// a stored name->index map would need eviction and cross-instance
// coordination for no additional benefit.
//
// The two kinds hash in SEPARATE spaces (the kind is part of the hashed
// string) and render in different saturation/lightness bands, so an agent and
// a model that share a name never collide, and the two families read as
// different at a glance: agents are saturated, models are muted.
//
// Lightness sits mid-range on purpose: the panel inherits the Desktop theme's
// foreground and can sit on a dark or a light background - and no single hsl
// lightness hits WCAG 4.5:1 on BOTH; hue-wheel coloring cannot manage it at
// all (yellow stays near-white in relative luminance at any s/l). Measured
// across all 360 hues (WCAG): on a DARK background the bands read well -
// worst cases are the indigo blues (agent min 2.4:1, model min 2.7:1) and the
// Desktop theme is dark by default, so the bands are chosen FOR it. On a
// LIGHT background absolute hue colors fall to ~1.5-2.3:1 on the warm/yellow
// side (agent spans 1.5-6.9:1, model 2.0-6.1:1 over the wheel) - AA is
// unreachable there for pure hue-wheel coloring; that is an inherent limit,
// and the remedy is a theme-aware palette (BACKLOG [B28]), not another
// lightness guess. The sub-row model span overrides its dim opacity so the
// tint, not alpha, carries the distinction. Plain hsl() (comma syntax) - no
// color-mix / oklch dependency on the host's Chromium version.
//
// Honest limits of the hash approach: the golden angle spreads names
// QUASI-uniformly on average, but individual close names can land within a
// few degrees of each other (measured: "test" vs "writer" = 3.3) and, with
// unbounded names, two names can share a hue outright. That is the price of
// stateless determinism; a stored palette would only make such collisions
// discrete instead of near-miss. Do not oversell the spread as a guarantee.
//
// Pure on purpose (no node builtins), same contract as lib/format.js: the
// Desktop GUI bundle inlines it via Vite, the TUI can reuse it later (same
// hash -> the same color on both surfaces), and the unit gate imports it
// directly. A per-process Map caches the rendered css string: panel rows
// re-render often and hashing on every pass is waste.

/**
 * @typedef {"agent" | "model"} NameColorKind
 */

// The kind bands. Agents pop (saturated), models recede (muted) - a subagent
// row reads "who did this" first and "on what model" second. Lightness is
// mid-range for BOTH kinds: it is the only hsl region that stays readable on
// a light and a dark background at once (see the header comment). The gui
// sub-row model span overrides its dim opacity when this color is applied -
// the tint, not alpha, carries the distinction.
const KIND_BANDS = Object.freeze({
  agent: Object.freeze({ s: 68, l: 56 }),
  model: Object.freeze({ s: 45, l: 54 }),
});

/** Fallback for missing names ("sub", "unknown model"): a neutral gray in the
 * kind's own lightness band, so an unnamed row never inherits a color that a
 * real name could also carry. */
const NEUTRAL_S = 0;

// The cache is keyed by (kind, name) only and stays correct precisely because
// KIND_BANDS above is a frozen constant: same key -> same band -> same css.
// If the bands ever become theme-aware (a BACKLOG idea), the cache MUST be
// invalidated per theme or keyed by it.
const cssCache = new Map();

/**
 * FNV-1a, 32-bit. Deterministic across processes and platforms (no
 * locale/random seeding), unlike String#hashCode tricks.
 * @param {string} str
 * @returns {number} unsigned 32-bit
 */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    // Math.imul keeps it in 32 bits; >>>0 makes it unsigned.
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * The hue for a (name, kind) pair: 0..360, one golden-angle turn per unit of
 * hash. Deterministic; the same name always lands on the same hue. Returns
 * NULL for a missing name - 0 would be a valid hue (red), and a future TUI
 * caller must not read "red" out of an empty name (nameColorCss already
 * renders missing names as neutral gray).
 * @param {string | null | undefined} name
 * @param {NameColorKind} kind
 * @returns {number | null} hue in [0, 360), or null for a missing name
 */
export function nameHue(name, kind = "agent") {
  if (typeof name !== "string" || name.length === 0) return null;
  const raw = fnv1a(`${kind}\0${name}`);
  // raw < 2^32, so raw * 137.508 < 2^53 - exact enough in float, then fold.
  return (raw * 137.508) % 360;
}

/**
 * The css color for a name: `hsl(h, s%, l%)`. Missing/empty names get a
 * neutral gray in the kind's lightness band. Cached per (kind, name) - the
 * cache never changes results, only skips recomputation.
 * @param {string | null | undefined} name
 * @param {NameColorKind} kind
 * @returns {string}
 */
export function nameColorCss(name, kind = "agent") {
  // Object.hasOwn, not truthiness: KIND_BANDS is a plain object, so
  // KIND_BANDS["constructor"] would resolve along the prototype chain and
  // yield a function -> `hsl(h, undefined%, undefined%)` for a hostile kind.
  const band = Object.hasOwn(KIND_BANDS, kind) ? KIND_BANDS[kind] : KIND_BANDS.agent;
  const key = `${kind}\0${typeof name === "string" ? name : ""}`;
  const hit = cssCache.get(key);
  if (hit !== undefined) return hit;
  const neutral = typeof name !== "string" || name.length === 0;
  const h = neutral ? 0 : Math.round(nameHue(name, kind) * 10) / 10;
  const s = neutral ? NEUTRAL_S : band.s;
  const css = `hsl(${h}, ${s}%, ${band.l}%)`;
  cssCache.set(key, css);
  return css;
}

/**
 * Harness-only: drop the css cache (test/prepublish.mjs re-determinism after
 * a clear). Never call from panel code.
 * @returns {void}
 */
export function clearNameColorCacheForTests() {
  cssCache.clear();
}
