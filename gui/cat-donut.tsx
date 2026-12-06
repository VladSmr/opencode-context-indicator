// gui/cat-donut.tsx
//
// The context donut [B27]: one ring per session, one arc per measured
// category, colors from the fixed B29 palette (lib/category-color.js) so the
// ring reads against the same legend the table teaches. Math lives in
// lib/donut.js (unit-gated); this file is the thin SVG skin on top - a bare
// <circle> per segment with stroke-dasharray arcs, no chart dependency.
//
// Two sizes share the component: the root ring (~104px, total + % in the
// hole) and the per-subagent rings (~48px, the session's own total in the
// hole - the tooltip still carries the per-category numbers). Arcs start at
// 12 o'clock and run clockwise; the underlying track circle is neutral gray
// at a FIXED alpha (never an opacity on an ancestor - the B29 review's group-
// alpha lesson), so segments render at full strength.
//
// Bundled by Vite like the rest of gui/ (no OpenTUI, no pragma). solid-js and
// the host resolve on the GUI side exactly as in panel.tsx.

import { For, type JSX } from "solid-js"
import { buildDonutSegments, type DonutItem } from "../lib/donut.js"
import { categoryColorCss } from "../lib/category-color.js"

export interface CatDonutProps {
  /** Measured categories of ONE session (zero/negative values are dropped by the math). */
  items: ReadonlyArray<DonutItem>
  /** Outer size in px (square). */
  size: number
  /** Arc thickness in px. */
  stroke: number
  /** Center content (root ring only): total + %. */
  center?: JSX.Element
  /** Accessible/tooltip summary, e.g. "user 40%, assistant 35%, ...". */
  label?: string
  /** Human-readable names per category key for the arc tooltips, so a hover
      says "Tool schemas 8%" (the legend's wording) instead of the raw key. */
  labels?: Readonly<Record<string, string>>
}

export function CatDonut(props: CatDonutProps) {
  // Built per render from props: rows re-render often and the math is cheap
  // (8 items, one pass); a memo here would outlive nothing.
  const segments = () => buildDonutSegments(props.items)
  const size = () => Math.max(16, props.size)
  const stroke = () => Math.min(Math.max(2, props.stroke), size() / 4)
  // The circle geometry: r leaves room for the stroke inside the viewBox.
  const r = () => (size() - stroke()) / 2 - 1
  const c = () => size() / 2
  const circ = () => 2 * Math.PI * r()

  return (
    <svg
      width={size()}
      height={size()}
      viewBox={`0 0 ${size()} ${size()}`}
      role="img"
      aria-label={props.label || "context breakdown"}
      style={{ display: "block", "flex-shrink": "0" }}
    >
      {/* Track: a neutral full circle at a fixed alpha (no group opacity -
          the colored arcs on top must render at full strength). */}
      <circle
        cx={c()}
        cy={c()}
        r={r()}
        fill="none"
        stroke="rgba(128,128,128,0.14)"
        stroke-width={stroke()}
      />
      <g transform={`rotate(-90 ${c()} ${c()})`}>
        <For each={segments()}>
          {(seg) => {
            // The math returns fractions; the gap is centered on each
            // boundary by starting half a gap in and drawing frac - gap.
            const gap = seg.frac - seg.arc
            const arc = Math.max(0.0001, seg.arc) * circ()
            const offset = -(seg.start + gap / 2) * circ()
            const pct = Math.round(seg.frac * 100)
            return (
              <circle
                cx={c()}
                cy={c()}
                r={r()}
                fill="none"
                stroke={categoryColorCss(seg.key)}
                stroke-width={stroke()}
                stroke-dasharray={`${arc} ${circ() - arc}`}
                stroke-dashoffset={offset}
              >
                <title>{`${props.labels?.[seg.key] ?? seg.key} ${pct}%`}</title>
              </circle>
            )
          }}
        </For>
      </g>
      {props.center ? (
        // pointer-events: none is REQUIRED: the foreignObject spans the whole
        // square and paints after the arc group, so without it every hover
        // lands on this div and the segments' <title> tooltips never fire.
        <foreignObject
          x={0}
          y={0}
          width={size()}
          height={size()}
          style={{ "pointer-events": "none" }}
        >
          <div
            style={{
              width: "100%",
              height: "100%",
              display: "flex",
              "flex-direction": "column",
              "align-items": "center",
              "justify-content": "center",
              "text-align": "center",
            }}
          >
            {props.center}
          </div>
        </foreignObject>
      ) : null}
    </svg>
  )
}
