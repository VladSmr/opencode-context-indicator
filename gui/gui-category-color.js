// gui/gui-category-color.js
//
// CommonJS port of lib/category-color.js for the Psychoscript plugin VM
// (OI-2, 2.1.5) - lib/*.js are ESM and the VM cannot require them. 1:1 copy
// with `module.exports` instead of `export`; the unit gate tests the
// original, so any drift between the two copies is a bug.
//
// Fixed color for each of the nine context categories in the Desktop panel
// [B29]: one category = one color EVERYWHERE (the root table rows, the compact
// chips under subagent rows, the family-totals line) so the eye learns the
// mapping once. Unlike agents/models (unbounded -> hash, gui-name-color.js),
// the category set is closed and known, so a HAND-PICKED palette beats any
// hash: hues are semantically nudged (user=blue input, assistant=green reply,
// reasoning=violet thinking, toolArgs=orange call arguments, toolOut=teal
// returned output, system=pink boilerplate, toolSchemas=olive static
// definitions, media=cool violet attachments) and spaced >= 30 degrees apart
// (T78 pins that), which a hash could never guarantee for a fixed set. Media
// (2.1.3 owner rework) takes hue 240 - the only >= 30-degree band left in the
// closed set, sitting between user-blue (210) and reasoning-violet (275).
//
// Lightness is mid-range and chosen FOR the dark Desktop theme (on a light
// theme pure hue colors cannot hold AA; same inherent limit as in
// gui-name-color.js). `other` and any unknown key fall back to a neutral
// gray: an unrecognized category (a future host adding one) must degrade to
// readable, not to a wrong hue.
//
// Serialization: the plugin VM has no CSS - a UiNode color is a semantic
// token or a #RRGGBB hex - so the palette math serializes to hex
// (hslToHex, the same shape as gui-name-color.js): same hue/saturation/
// lightness values as the lib copy, a different string form.
//
// Pure, no imports. A per-process Map caches the css string; safe because
// PALETTE is deeply frozen.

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

// HSL -> #RRGGBB. Standard hue-chroma math, integer-rounded (same shape as
// gui-name-color.js; the palette hues are whole degrees).
function hslToHex(h, s, l) {
  const sn = s / 100;
  const ln = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = sn * Math.min(ln, 1 - ln);
  const f = (n) =>
    ln - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const channel = (n) =>
    Math.round(255 * f(n))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(0)}${channel(8)}${channel(4)}`;
}

// The css color for a category key: #RRGGBB from the palette. Unknown or
// missing keys get the neutral gray of `other`. Cached per key - the cache
// never changes results, only skips recomputation.
function categoryColorCss(cat) {
  const key = typeof cat === "string" ? cat : "";
  const hit = cssCache.get(key);
  if (hit !== undefined) return hit;
  // Object.hasOwn, not truthiness - the prototype-chain trap ("constructor"
  // is not a color) applies here just the same.
  const band = Object.hasOwn(PALETTE, key) ? PALETTE[key] : PALETTE.other;
  const css = hslToHex(band.h, band.s, band.l);
  cssCache.set(key, css);
  return css;
}

module.exports = { categoryColorCss };
