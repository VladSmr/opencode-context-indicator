// gui/gui-name-color.js
//
// CommonJS port of lib/name-color.js for the Psychoscript plugin VM (OI-2,
// 2.1.5) - lib/*.js are ESM and the VM cannot require them. 1:1 copy with
// `module.exports` instead of `export`; the unit gate tests the original, so
// any drift between the two copies is a bug.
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
// (name, kind) - a stored name->index map would need eviction and
// cross-instance coordination for no additional benefit.
//
// The two kinds hash in SEPARATE spaces (the kind is part of the hashed
// string) and render in different saturation/lightness bands, so an agent and
// a model that share a name never collide, and the two families read as
// different at a glance: agents are saturated, models are muted.
//
// Lightness sits mid-range on purpose: the panel inherits the Desktop theme's
// foreground and can sit on a dark or a light background - and no single hsl
// lightness hits WCAG 4.5:1 on BOTH; hue-wheel coloring cannot manage it at
// all. The bands are chosen FOR the (dark-by-default) Desktop theme; on a
// light theme absolute hue colors fall below AA on the warm/yellow side -
// that is an inherent limit of hue-wheel coloring, not a bug. Serialization:
// the plugin VM has no CSS - a UiNode color is a semantic token or a
// #RRGGBB hex (type Color = SemanticToken | HexColor) - so the band math
// below serializes to hex (hslToHex): same hue/saturation/lightness values
// as the lib copy, a different string form.
//
// Pure on purpose (no node builtins). A per-process Map caches the rendered
// css string: panel rows re-render often and hashing on every pass is waste.

// The kind bands. Agents pop (saturated), models recede (muted) - a subagent
// row reads "who did this" first and "on what model" second.
const KIND_BANDS = Object.freeze({
  agent: Object.freeze({ s: 68, l: 56 }),
  model: Object.freeze({ s: 45, l: 54 }),
});

// Fallback for missing names ("sub", "unknown model"): a neutral gray in the
// kind's own lightness band, so an unnamed row never inherits a color that a
// real name could also carry.
const NEUTRAL_S = 0;

// The cache is keyed by (kind, name) only and stays correct precisely because
// KIND_BANDS above is a frozen constant: same key -> same band -> same css.
const cssCache = new Map();

// FNV-1a, 32-bit. Deterministic across processes and platforms (no
// locale/random seeding), unlike String#hashCode tricks.
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    // Math.imul keeps it in 32 bits; >>>0 makes it unsigned.
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// The hue for a (name, kind) pair: 0..360, one golden-angle turn per unit of
// hash. Deterministic; the same name always lands on the same hue. Returns
// NULL for a missing name - 0 would be a valid hue (red), and a caller must
// not read "red" out of an empty name (nameColorCss renders missing names as
// neutral gray).
function nameHue(name, kind) {
  if (typeof name !== "string" || name.length === 0) return null;
  const raw = fnv1a(`${kind || "agent"}\0${name}`);
  // raw < 2^32, so raw * 137.508 < 2^53 - exact enough in float, then fold.
  return (raw * 137.508) % 360;
}

// HSL -> #RRGGBB. Standard hue-chroma math, integer-rounded; the fractional
// hue from nameHue (one golden-angle turn per hash step) is exact enough in
// float and needs no rounding before the conversion.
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

// The css color for a name: #RRGGBB from the kind's band. Missing/empty
// names get a neutral gray in the kind's lightness band. Cached per
// (kind, name) - the cache never changes results, only skips recomputation.
function nameColorCss(name, kind) {
  const band = Object.hasOwn(KIND_BANDS, kind) ? KIND_BANDS[kind] : KIND_BANDS.agent;
  const key = `${kind || "agent"}\0${typeof name === "string" ? name : ""}`;
  const hit = cssCache.get(key);
  if (hit !== undefined) return hit;
  const neutral = typeof name !== "string" || name.length === 0;
  const hue = neutral ? 0 : nameHue(name, kind);
  const h = neutral ? 0 : Math.round(hue * 10) / 10;
  const s = neutral ? NEUTRAL_S : band.s;
  const css = hslToHex(h, s, band.l);
  cssCache.set(key, css);
  return css;
}

module.exports = { nameHue, nameColorCss };
