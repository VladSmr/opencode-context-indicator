// lib/category-color.js
//
// Fixed color for each of the nine context categories in the Desktop panel
// [B29]: one category = one color EVERYWHERE (the root table rows, the compact
// chips under subagent rows, the family-totals line) so the eye learns the
// mapping once. Unlike agents/models (unbounded -> hash, lib/name-color.js),
// the category set is closed and known, so a HAND-PICKED palette beats any
// hash: hues are semantically nudged (user=blue input, assistant=green reply,
// reasoning=violet thinking, toolArgs=orange call arguments, toolOut=teal
// returned output, system=pink boilerplate, toolSchemas=olive static
// definitions, media=cool violet attachments) and spaced >= 30 degrees apart
// (T78 pins that), which a hash could never guarantee for a fixed set. Media
// (2.1.3 owner rework) takes hue 240 - the only >= 30-degree band left in the
// closed set, sitting between user-blue (210) and reasoning-violet (275);
// the violet/magenta family the row semantically belongs to is fully occupied
// by reasoning (275) and system (330).
//
// Lightness is mid-range and chosen FOR the dark Desktop theme (see the
// measured WCAG discussion in lib/name-color.js - on a light theme pure
// hue colors cannot hold AA; same inherent limit applies here). `other` and
// any unknown key fall back to a neutral gray: an unrecognized category (a
// future host adding one) must degrade to readable, not to a wrong hue.
//
// Pure, no imports - same contract as lib/name-color.js: the GUI bundle
// inlines it via Vite, the TUI can reuse it later (same palette on both
// surfaces), and the unit gate imports it directly. A per-process Map caches
// the css string; safe because PALETTE is deeply frozen (see name-color.js
// for the cache/band-coupling note).

const PALETTE = Object.freeze({
  user: Object.freeze({ h: 210, s: 60, l: 62 }),
  assistant: Object.freeze({ h: 140, s: 50, l: 60 }),
  reasoning: Object.freeze({ h: 275, s: 50, l: 64 }),
  toolArgs: Object.freeze({ h: 25, s: 65, l: 58 }),
  toolOut: Object.freeze({ h: 175, s: 50, l: 60 }),
  system: Object.freeze({ h: 330, s: 45, l: 62 }),
  toolSchemas: Object.freeze({ h: 90, s: 40, l: 62 }),
  // 2.1.3 owner rework: media joins as the 9th category. Hue 240 is the only
  // band >= 30 degrees from every chromatic neighbor (210/275 bracket it
  // exactly); slightly lighter than the others so it reads distinct from the
  // two violets it sits between.
  media: Object.freeze({ h: 240, s: 55, l: 66 }),
  other: Object.freeze({ h: 0, s: 0, l: 58 }),
});

const cssCache = new Map();

/**
 * The css color for a category key: `hsl(h, s%, l%)`. Unknown or missing
 * keys get the neutral gray of `other`. Cached per key - the cache never
 * changes results, only skips recomputation.
 * @param {string | null | undefined} cat
 * @returns {string}
 */
export function categoryColorCss(cat) {
  const key = typeof cat === "string" ? cat : "";
  const hit = cssCache.get(key);
  if (hit !== undefined) return hit;
  // Object.hasOwn, not truthiness - the prototype-chain trap from
  // name-color.js applies here just the same ("constructor" is not a color).
  const band = Object.hasOwn(PALETTE, key) ? PALETTE[key] : PALETTE.other;
  const css = `hsl(${band.h}, ${band.s}%, ${band.l}%)`;
  cssCache.set(key, css);
  return css;
}

/**
 * Harness-only: drop the css cache (test/prepublish.mjs re-determinism after
 * a clear). Never call from panel code.
 * @returns {void}
 */
export function clearCategoryColorCacheForTests() {
  cssCache.clear();
}
