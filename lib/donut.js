// lib/donut.js
//
// Pure segment math for the Desktop panel's context donuts [B27]: one ring
// per session, each category an arc in the fixed B29 palette. The ring is a
// picture of the SAME numbers the table shows - this module only turns the
// eight category values into arc fractions with small gaps between neighbors.
//
// Everything here is fractions of one full turn (0..1), never degrees or
// pixels: the SVG layer owns the circumference. Pure on purpose (no node
// builtins, no imports), same contract as lib/name-color.js - the unit gate
// imports it directly and the GUI bundle inlines it via Vite.
//
// Honesty rules the math: zero / negative / NaN values are dropped (a
// category the session never had must not draw an arc), a session with no
// measured categories yields NO segments (an empty ring renders as a plain
// track), and a single category owns the full circle with no gaps (a gap on
// a lone full ring reads as a rendering bug).

/**
 * @typedef {Object} DonutItem
 * @property {string} key category key (drives the palette color)
 * @property {number} value measured tokens (non-finite / <= 0 dropped)
 */

/**
 * @typedef {Object} DonutSegment
 * @property {string} key
 * @property {number} frac share of the whole ring, 0..1
 * @property {number} start arc start as a fraction of the ring, 0..1
 * @property {number} arc drawable arc fraction (frac minus half-gaps),
 *   0..1; may be 0 for a vanishing sliver between two gaps
 */

/**
 * Turn measured category values into donut segments.
 * @param {ReadonlyArray<DonutItem>} items
 * @param {{gapFrac?: number}} [opts] gap between neighboring arcs as a
 *   fraction of the full ring (default 0.015, clamped to 1/(2n) so n gaps
 *   can never exceed the ring)
 * @returns {ReadonlyArray<DonutSegment>} empty for no measurable data
 */
export function buildDonutSegments(items, opts = {}) {
  const n = Array.isArray(items) ? items.length : 0;
  if (n === 0) return [];
  let gapFrac = 0.015;
  if (
    typeof opts.gapFrac === "number" &&
    Number.isFinite(opts.gapFrac) &&
    opts.gapFrac >= 0 &&
    opts.gapFrac < 0.5
  ) {
    gapFrac = opts.gapFrac;
  }
  const clean = [];
  let total = 0;
  for (const it of items) {
    const v =
      it && typeof it.value === "number" && Number.isFinite(it.value) && it.value > 0
        ? it.value
        : 0;
    if (v > 0) {
      clean.push({ key: String(it.key), value: v });
      total += v;
    }
  }
  if (total <= 0 || clean.length === 0) return [];
  // A gap exists only BETWEEN arcs: a lone segment owns the full circle.
  const gap = clean.length > 1 ? Math.min(gapFrac, 1 / (2 * clean.length)) : 0;
  const out = [];
  let acc = 0;
  for (const it of clean) {
    const frac = it.value / total;
    const start = acc;
    acc += frac;
    out.push({
      key: it.key,
      frac,
      start,
      arc: Math.max(0, frac - gap),
    });
  }
  return out;
}
