# Changelog

Notable user-facing changes per release. Dates are commit days (UTC).
The package also ships a dual V1/V2 plugin — see the README for the surface
matrix; everything below concerns the V2 path unless stated otherwise.

## 2.2.0 - 2026-12-18

- **GUI fix: the pill's click popover is a `renderMenu` ui tree (Desktop
  2.6.3).** The 2.6.3 runtime declares `ComposerPillView.rows` in its ambient
  types but never builds a popover from it (verified against the installed
  binary: no `view.rows` read anywhere near the pill code; the host's own
  bundled goal plugin renders its pill menu through `renderMenu`). The
  rows-based menu was a silent no-op - clicking the pill did nothing. The
  popover is now the plugin's own ui tree: two buttons ("Open context panel" /
  "Hide usage pill") running the same shared actions as the `+` menu item and
  /pill.

- **GUI fix: unwrap the family RPC reply envelope (Desktop 2.6.3).** The
  host's VM bridge stopped unwrapping the wire body's `{ output }` wrapper:
  `Server.RpcAsync` now resolves to
  `{ ok, status, json: { output: payload }, text }`, and reading `json` as
  the payload yielded empty rows - the panel stayed on "No measurement yet"
  and the pill never appeared although the server served correct data
  (proven by a temporary in-VM dump probe, stripped before release).
  `fetchFamily` now unwraps the `{ output }` wrapper when it is recognizably
  present and falls back to the raw body, so 2.6.1- and 2.6.3-generation
  bridges both work.

- **Desktop GUI part migrated to the Psychoscript plugin format (OI-2).**
  The host stopped loading prebuilt GUI bundles with Desktop 2.6.0: it now
  loads GUI plugins from a manifest plus sources through its plugin VM. The
  `./gui-experimental` export therefore ships `gui/plugin.toml` (id
  `context-indicator`, contract `1.20`, `server-write` capability, one
  declared global `pill` store) and the plain CommonJS entry `gui/init.js`
  with three local port copies of the lib modules the VM cannot require
  (`lib/*.js` are ESM). Removed entirely: the vite build (`build:gui`,
  `vite.gui.config.mjs`), the `dist/gui-experimental.cjs` artifact and the
  frozen `types/legacy-gui/` copies - nothing to build on install anymore.
  Contract `1.20` loads on Desktop 2.6.0 and 2.6.1 (a newer minor only
  warns). The first load (and every later change of a plugin file) asks for
  a one-time trust/Enable confirmation - the price of shipping sources.

- **Desktop rendering adjustments forced by the plugin VM.** The VM has no
  SVG renderer, so the rings view's per-category donut arcs shrank to one
  `ui.progressCircle` per card over the category legend (donut-weighted
  stroke), the header carries an indicator ring in both views (explicit
  size/stroke, as the host's own Context-tab ring passes), and the bars
  view's proportional fill strips are back as `grow`-split `ui.box`
  track-and-fill segments (the contract's `${number}%` widths are dead in
  the 2.6.3 runtime - binary-verified: no percent parser, no host-plugin
  use; the label/value/share rows keep the numbers). The panel wears the
  legacy structure: the model id and the ctx numbers split left/right in a
  semibold header, the section headers pin their controls to the right edge,
  the value column sits between the label and the strip, the rings legend
  reads dot + ink label, Family total lives in a rounded surface card and
  the family categories render as wrapping rounded chips. The same round
  fixed the
  geometry those rounds left broken: every spanning row now declares
  `w: "full"` (a VM row hugs its content, so `justify: "between"` and the
  strips' `grow` silently did nothing - nothing was pinned to the right
  edge), the `?` and rings/bars switches are underlined, the ring arcs wear
  the dominant category's color instead of the grey default, the rings view
  gives every subagent card its own mini ring, the subagent value rows align
  across cards (share/subtree at the right edge) with a depth indent, and
  the subagent list lives in a bounded scroll viewport with the Show-more
  controls pinned outside it (a tall family used to clip the tail and the
  controls below the fold). The next screenshot pass drove corrections: the
  ring's `strokeWidth` is in the ring's own size-independent units (10 at
  104pt painted a filled pie), so the big ring and the mini rings keep the
  host's indicator ratio (3) - a real donut with a hole; the donut gains the
  legacy center readout (`ctx` over "% of window", pinned over the hole);
  the list viewport stops sticking to the bottom (the log default opened the
  list at its END and clipped the first card against the top edge); the bars
  strips thicken to 6pt. A wider screenshot diff against the old Electron
  panel then fixed the remaining geometry: the bars cluster is
  right-aligned like the legacy table ([strip][value][%] on the edge, all
  free space left of the strip, fixed-width track split by share), the
  Family card's values sit on the right edge (the inner row needed its own
  `w: "full"` - a stretching box alone is not enough for the between-split),
  the per-subagent category chips are boxed like the family chips instead of
  a bare letter+value run, and the donut's center readout rebuilt as a
  full-dial pinned block whose lines center their own glyphs (`textAlign`,
  the contract's text-level alignment - no container-justify chain left to
  hug); the second line is just the percent, since the `N% of window`
  wording was wider than the ring's hole and ran under the band. The ring
  itself stopped being a two-color stand-in: the dial now stacks several
  same-size rings (each with a fully transparent `#RRGGBBAA` track - a legal
  hex form) wearing one category's color and a CUMULATIVE arc each, so every
  band segment reads in its own category's color over a neutral rim, like
  the legacy donut's segments. The `?` and rings/bars switches are
  underlined for real through `ui.rich` segments (the underline prop exists
  on rich segments; plain `ui.text` silently drops it); the center readout
  is raised above the ring stack and set closer to the legacy type scale.
  An interim correction had moved the dial's layers into pinned boxes (plain
  box children FLOW - the rings rendered side by side and overflowed over
  the legend). This release settled the layering against the live dial with
  a second proof (the rim emitted last still greyed the whole dial - the
  host paints the LAST child on top): the shared dial helper emits the
  neutral rim FIRST and the cumulative arcs largest-to-smallest, so each
  band segment reads in its own category's color over the rim's remainder
  sliver. The same helper now drives the subagent cards' MINI donuts - the
  rings card rebuilt to the legacy layout (mini category donut with the
  session's ctx in its hole, agent name with the window share on the right
  edge, the model and the legacy "s"/"l" stamps, on a real surface-1 card;
  the chips stay in the bars view). The category chips breathe (gap 4 -> 7,
  pad 3 -> 4), the Show more / Show all / Collapse / Expand-branches
  controls became boxed buttons (surface-2, radius 6, padding - bare text
  blended into the row), the center number wears `weight: "semibold"`
  (weight is a contract prop; only the typeface family is a host ceiling),
  and the media bars row's residual detail moved into the value's tooltip -
  the long "(1 items, ~63.8 kB)" text pushed the right-aligned strip
  cluster out of alignment with the other rows. An earlier round closed the
  remaining
  gap to the legacy panel (screenshot-vs-screenshot): the rings legend
  values sat right after the labels because the wrappers hugged (third bite
  of the hug rule - the wrapping row and column now carry `w: "full"`, so
  every value/share lands on the panel's right edge); the subagent rings
  cards became FIXED-WIDTH tiles (340pt, three per row like the legacy
  panel) in a wrapping grid like the
  legacy's, with the share at the tile's own edge (the L-badge and the
  subtree "all N" stay in the bars view; the branch caret stays); the
  rings legend lists all nine categories always, zeros included, like the
  legacy legend; the donut's center second line is the legacy "N% of
  window" wording again (fits at the smaller size); the aggregate row
  right-aligns "input ... tok hit ...%" like the legacy's; and the header
  indicator ring is gone - the legacy header carries no icon next to the
  model name (the 0..1 regression trap moved from the retired header ring
  to the dial's largest cumulative arc in the gate). The next screenshot
  pass closed the last visible gaps to the legacy panel: the donut
  gained the legacy's dark separators between its category segments (thin
  background-colored arcs one gap-step past each boundary, sandwiched
  between the two cumulative arcs they separate - the VM's arcs always
  start at 12 o'clock, so the gap travels as a layer); the rings legend's
  value and share columns came back on-screen (the legend column had
  `w: "full"` - panel-wide - so the dial pushed its right edge past the
  panel's border and clipped exactly the numbers the legacy shows per
  category; it takes the row's remainder now, the fourth bite of the hug
  rule); the rings tiles pack three per row at the owner's panel width; and
  the donut center's "N% of window" line dropped to size 8 so it clears the
  band at high occupancy (95% live). The follow-up pass slimmed the dial's
  colored band to the legacy weight - stroke 1.5, the host's own compact
  ratio, ~9% of the dial's diameter (~9.7pt at 104, ~4pt at the minis; the
  previous 3 drew it twice that thick, the live 16.jpg comparison measured
  ~7px of band on a ~78px donut) - and aligned the tiles' s/l stamp rows:
  the letter, the date and the clock time sit in fixed-width columns now,
  so both rows' dates and times line up vertically (a proportional font
  gave "s" and "l" different widths and slid every date apart). The last
  round restored the legacy's parent link on nested subagent cards - the dim
  hook-arrow line "↳ under <parent>" as its own line between the model and
  the stamps, rings view only, verbatim from the pre-VM panel (recovered
  from git history: glyph, wording, order and the depth >= 2 gate) - and it
  is CLICKABLE again in the form the VM allows: the old line jumped
  (scrolled) to the parent's card, which the plugin VM cannot do, so a
  click FLASHES the parent card's fill (surface-hover) for about a second -
  the momentary state lives in memory, every build past its deadline
  renders the card normally, the 1.5s panel poll turns it off even without
  timers, and a setTimeout, when the VM provides one, fires the clearing
  refresh exactly. The rings tiles also dropped the per-depth indent - it
  made the mini donuts' left edges wander between tiles (the grid flattens
  the tree; every tile's content starts at the same x now). The collapse
  caret stays on parent cards only - the legacy drew
  no arrow on childless cards.
  The panel prints its build in the footer
  ("vm x.y.z") so a stale Enable is visible at a glance; the deterministic
  agent/model/category colors
  now serialize as `#RRGGBB` hex through the host's `ui.hex()`; and the pill
  visibility store is written immediately on toggle instead of deferring
  same-tick writes (2.1.4's deferred-store anchor described the old bundle's
  host bridge, not the VM - the gate now asserts the actual behavior: the
  next state is computed before the write, no read-back).

- **The composer pill is the plugin's chat button.** The psychoscript host
  curates side-region tabs per user: a panel opens via the side region's
  `+` menu, the New tab view or `/cx`, and the host restores opened tabs on
  restart - nothing pins the panel automatically. The always-visible usage
  capsule therefore opens a two-button popover on click through
  `renderMenu`, the plugin's own ui tree (the 2.6.3 runtime declares
  `ComposerPillView.rows` in its types but never builds a popover from it -
  binary-verified): "Open context panel" runs the same `Layout.OpenPanel`
  the `+` menu item and `/cx` run, and "Hide usage pill" runs the same
  toggle as the `+` menu item and `/pill`. Gate (h) drives the renderMenu
  tree - two buttons, the open one pressed - and the T102 source pin counts
  two lazy `run:` toggle entries plus the popover's `onPress` one.

- **Publish gates rebuilt around the format.** New gate (g) validates the
  manifest against the shipped `plugin.schema.json` (required fields,
  patterns, enum-only `capabilities`, `[[stores]]` shape), pins the manifest
  version to `package.json`'s and the contract to `1.20`, requires the
  panel's footer build marker (`vm x.y.z`) to pin `package.json` too,
  requires the declared stores to match the `Store.Value` names `init.js`
  opens, scans
  every `gui/*.js` as CommonJS-only with each `require()` inside the VM
  allowlist, and compares `gui-format.js`'s `ROW_PROPERTIES` with
  `lib/rpc.js`'s `DESKTOP_ROW_KEYS`. Gate (h) now loads the REAL
  `gui/init.js` through a wrapped require (host modules stubbed, the local
  `./` port copies running as shipped) and runs `setup()` against a fake
  window context: all six contributions, the panel render version-tracking
  its signal and re-keying on a session switch, the pill's `80% ctx` label
  and warning tone, the `/pill` and + menu toggle flipping the persisted
  store both ways with the 5 s poll following, `Disposing` stopping every
  poll, and a restart with the store hidden registering everything, rendering
  nothing and starting no timer. The smoke also RUNS the render body now: a
  render pass over canned family data builds a non-empty node tree through
  real ui constructors, and the rings switch emits a `ui.progressCircle` with
  a percentage inside its contract range ("How full, 0 to 100" per the shipped
  host types). And it pins the panel session-switch race: a response still in
  flight for the OLD session discards itself whole (no row writes, no flag or
  signal changes) while the switch re-fetches for the new session immediately.
  An optional psychoscript in-VM structural
  probe (CJS entry parse + allowlisted require) runs on Node >= 24 and skips
  with a printed notice below it (CI runs Node 24, where the probe executes;
  below Node 24 gate (g)'s static scan covers that path).

- Unit harness: 241 checks on Node < 24, 243 on Node >= 24 (231 unit + 7
  manifest/parity gate (g) + 3 render/race runtime-smoke checks; the
  psychoscript in-VM probe adds 2 more on Node >= 24).

- **Gate fix: the Node >= 24 psychoscript in-VM probe actually runs now.**
  The probe was written against an imagined API - `Runtime.execute` was
  called without `await` (the real `execute` is async and a failed run
  RESOLVES as `{ ok: false, error }`), `globals`/`modules`/`translate` were
  passed to `execute` although the real API only accepts them on
  `Runtime.make`, and the miniature relied on a program-function round-trip
  the documented value-crossing model does not support - so on the first
  Node 24 run both checks failed (`defineWindow not reached: []`,
  `require("fs") did not throw`). It had never executed before: every local
  run is Node 22, where the part skips. The probe is rewritten against the
  real 0.20.0 API (host globals via `Host.fn`, the setup callback asserted
  as the source text it crosses as, a bare-runtime leg proving module
  resolution is host-only - an unprovided specifier fails with a resolution
  diagnostic - and a hosted leg proving the host map rejects a built-in)
  plus a readable hard failure when the import or a run itself throws. The
  green smoke marker now prints only when both checks actually passed.
  Verified by execution on Node 22 (241) and Node 24.24.0 (243, probe
  executing; Node 24 obtained one-off via `npm install --no-save node@24`
  and pruned before release).

- **Host pin: `@opencode/plugin` 2.6.4 (Desktop 2.6.4, released 2026-12-18).**
  Pack diff vs 2.6.3: `dist/` (the server + TUI plugin API) is byte-identical;
  only the `gui-experimental/` surface moved (plus the package's own
  manifest/README metadata) - the manifest schema is contract **1.22**
  (entry/app may be `.ts`/`.tsx` - zero-build TS/JSX authoring, new
  `server-rpc`/`shaders` capabilities, new `ui.*` widget type aliases:
  canvas/chart/table/tree/tabs/slider/collapsible/progressBar - all additive).
  The shipped manifest keeps contract `1.20` (a newer minor only warns) and
  capability `server-write` (the new `server-rpc` is a narrower grant also
  satisfied by it, so the family RPC needs nothing new). The 2.6.4 authoring
  tsconfig defaults to `strict`, so the gui typecheck pins `strict: false`
  explicitly - the checking semantics stay at the 2.6.3-template level.
  `@opentui/*` stays 0.9.18 and the compaction constants are unchanged
  (drift strict green).

## 2.1.4 - 2026-12-17

- **Known issue, fixed in 2.2.0: the Desktop GUI part (side panel, composer
  pill, `/pill`) does not load on Desktop 2.6.0+** - the host stopped
  executing the prebuilt Electron `.cjs` bundle this release ships. The
  server part and the TUI surfaces are unaffected; see the compatibility
  matrix in the README. 2.2.0 ships the Psychoscript manifest form for
  Desktop 2.6.0+.

- **Host alignment: opencode 2.6.1 / OpenTUI 0.9.18.** Dev dependencies
  track the released host (`@opencode/plugin` 2.6.1, `@opentui/*` 0.9.18);
  the host removed the `./gui` exports in 2.6.0, so the legacy GUI preset and
  host types are vendored under `types/legacy-gui/` (FROZEN, verbatim from
  2.5.1) feeding both the gui typecheck and the `build:gui` vite preset; the
  provided-module list inside is frozen at 2.5.1 and must be re-verified on
  host bumps until the GUI migration (backlog OI-2). The e2e harness resolves
  the plugin CLI through the 2.6.0 flat install root (Rune Desktop layout).

- **`experimental.step` turn-boundary invalidation (OI-3).** The new host
  session hook fires before every model step; on the first step of a new
  user turn the plugin now drops the in-memory prompt-cache trio (read/write
  figures and the full-prompt anchor move together) for that session, so the
  live surfaces and the persisted state immediately stop pairing the fresh
  prompt with the previous turn's cache figures: a following step that
  reports no cache inherits the previous anchor (n/a) instead of re-anchoring
  the old pair to the new prompt (the exact-equality hit-rate guard stays;
  the boundary is now explicit and immediate). The last-known input display
  is deliberately untouched, later steps and post-compaction refires are
  no-ops, and nothing is persisted or logged per step. Registration is
  defensive: older hosts accept the unknown hook name and simply never fire
  it (silently inert, no behavior change); a host that rejects the
  registration is logged once and setup continues unchanged.

- **Desktop panel: cross-session aggregate with cache hit rate (upstream
  request #58024).** Below the family view the panel shows one compact
  "All sessions (N)" line aggregating every measured session of the whole
  snapshot (all roots, not just the open family; shown even while the open
  session has no measurement yet): the summed input tokens, the prompt-cache
  hit rate derived from the persisted pair anchors of the pair-reporting
  sessions only, and the cumulative lifetime total. Honesty rules: no valid
  cache pair renders `hit n/a`, no reported lifetime renders `lifetime not
  reported` - never a fabricated 0%. The aggregate rides the existing panel
  poll response as an additive optional RPC field (`cross`); older GUI
  bundles keep working.

- **Pill toggle proven order-independent against deferred store writes.**
  The GUI runtime smoke now drives the toggle twice within one tick against
  a store stub whose update() defers the write to a microtask: both
  computed nexts apply in call order and the visibility application used
  the computed value, not a read-back of the still-stale store.

- Unit harness: 231 checks (T112a-c `experimental.step` boundary +
  setup-survival, T113-T115 cross-session aggregate, T116 the whole-trio
  boundary regression: boundary -> silent step -> write keeps the previous
  anchor).

## 2.1.3 - 2026-12-15

- **Media is a true 9th category (2.1.3).** Sessions with images or
  file attachments used to show a huge, unexplained `other` row: media is
  consumed as provider-priced media tokens, which the char heuristic never
  prices, so all of it landed in the residual. **2.1.3** detects media and
  attributes the residual to a real `media` category row: `media 5.6k
  (3 items, ~1.2 MB) (= input - sum of text estimates; media tokens are priced
  provider-side)` plus a plain `other 0` in the breakdown log, a fixed
  `media` row with a muted detail in the sidebar, a `media` row in
  `/context-diff`, and a `Media` row in the Desktop panel (bars, ring segment,
  legend - `Media 0` stays listed while a zero value renders no arc). The
  media NUMBER is the residual attributed to those parts - it includes the
  estimation error and is never a provider-exact media figure; the plugin
  never token-estimates media itself (byte-based math would be wrong by
  orders of magnitude). Media-free sessions read `other N (= input - sum of
  estimates)` byte-identically to 2.1.2, the calibration line still adds up
  (the partition sums back to the one residual), and legacy state entries
  without the media cell read 0.

- **Same-millisecond FINAL notes no longer collapse (2.1.3).** The log
  merge dedups summary blocks by whole-block identity - the timestamped
  header is the identity - so two re-armed run ends of one session stamped
  in the same millisecond (fast machine, throttled state write between
  them) dropped the second note silently. `pushFinalSummary` now stamps
  monotonic per process, so the second note advances by 1 ms and every
  re-armed run keeps its own FINAL summary.

## 2.1.2 - 2026-12-14

- **The Desktop usage pill can be toggled (issue #1).** A + menu item
  ("Usage pill") and a `/pill` slash command ("Toggle usage pill") run one
  shared toggle action: the pill above the composer appears or disappears
  instantly, and a hidden pill also stops its 5 s background poll. The choice
  persists across Desktop restarts (a persisted global store; the pill is
  visible by default). Desktop-only — the TUI composer capsule keeps
  rendering; the side panel / `/cx`, `/context-diff` and the logs are
  untouched. Moving the pill is not supported — the position is fixed by the
  host composer slot.

## 2.1.1 - 2026-12-14

- **One run-end summary per run (Round 15).** `session.idle` and
  `session.execution.succeeded` both finalize a run's state.json entry and log
  its FINAL note, so a run that emits both events wrote the entry twice. The
  first run-end now persists and a 60-second dedup mark suppresses the twin
  event; a new `session.step.ended` or `session.execution.started` clears the
  mark, and a mark older than the window no longer suppresses. The idle cache
  sweep is not deduplicated — it still runs on every idle.

- **Background children survive the root idle sweep (B10).** The idle payload
  names the subagents still running in the background; the sweep now spares
  those children and their whole subtree (parent attribution + roll-up totals)
  instead of wiping every descendant of the idle root. An absent or empty
  payload keeps the full sweep, and `session.deleted` still sweeps everything.

- **Distance to compaction (B20).** The `/cx` compact line, the sidebar and the
  Desktop panel now also show how far the session is from the compaction
  trigger — the share of the usable window still left: the `/cx` line appends
  `- ~46.0k left (23%)`, the sidebar and the Desktop meta row print the full
  `~46.0k to compaction (23%)`. Hidden when the usable window is unknown.

- **Pill tones anchored to the compaction trigger (B22).** The composer
  capsule and the Desktop pill used to turn amber at 65% of the usable window
  used and red at 85%. They now mean "approaching compaction": amber when 25%
  or less of the window is LEFT, red at 10% or less (boundary inclusive). The
  displayed percentage and the `(est)` marker are unchanged; only the tone
  thresholds moved.

- **Host alignment: `@opencode/plugin` devDependency 2.5.0 -> 2.5.1** (types
  only, no runtime dependency; npm published 2.5.1 after the 2.1.0 alignment
  note). `drift-watch --strict` is clean against host 2.5.1.

## 2.1.0 - 2026-12-10

Ships the 2.0.9 work below (B17 estimate, Round 9 model guard, host
alignment to 2.5.0 — never published separately) plus the following.

- **Tombstones no longer pin map slots (B6), and a re-added id is no longer
  stuck in its old FIFO slot (B5).** `prunedSessions` / `pendingPruneRoots`
  moved from plain insertion-order `Set`s to a bounded `TombstoneStore`: its
  own cap, a TTL tied to the 7-day state.json tombstone window, refresh-on-
  re-add (delete + re-insert moves the id to the tail with a fresh expiry), and
  expiry on read. A deleted session can no longer occupy one of the 512 slots
  forever and starve live ids, while a re-queued root lives as long as the
  on-disk tombstone it mirrors.

- **Cheaper refused estimate writes (nit-1).** An estimated (pre-first-step)
  write now checks the mtime-cached shared snapshot BEFORE acquiring the state
  lock: when a real (non-est) entry already exists, the write returns without a
  locked read. The authoritative guard under the lock is unchanged.

- **Stale marker wins over the estimate marker (nit-2).** `updatedCell` prints
  ` *` for a stale (pre-compaction) row even when it is also flagged `est`.
  A stale row carries a REAL pre-compaction measurement, so labelling it
  `(est)` was wrong; the legend now advertises ` e` only for rows that actually
  render it (est and not stale).

- **No phantom compaction note (nit-3).** A `session.compacted` event on a
  never-measured / est-only session already skipped the state write; it no
  longer logs a bogus `COMPACTED ... 0/0` final-summary line either.

- **Host re-verified: opencode 2.5.1.** The Desktop 2.5.1 update is a follow-up
  to 2.5.0 (no GitHub release notes; 64 commits, the large majority test-flake and
  timer cleanup). Nothing plugin-facing moved: its `workspaces.catalog` still pins
  `@opentui/*` 0.9.13, `packages/plugin` differs only in the version field and one
  icon-name file (no code change), and `compaction.ts` / `model-request.ts` are
  byte-identical to 2.5.0. So the OpenTUI pin, the devDependency
  `@opencode/plugin` 2.5.0 (still the latest on npm; 2.5.1 is not published) and
  the compaction ceiling (reserve = max(15%, 16k), output cap 256k) all remain
  correct - no code or dependency change.

- **Verified, no code change needed:** the cache-trio pairing gate (`cacheInput
  === input` before printing a hit rate; a silently changed `input` no longer
  mixes with an old cache report) and the `preCompaction` block in the redacted
  export are already implemented and covered (T73Y/T73F, T14c).

## 2.0.9 - 2026-12-09

- **Estimated indicator from the first message (B17).** Before the first step
  completes there is no provider-reported usage, so the pill / sidebar / `/cx`
  showed nothing between "message sent" and "first reply". The context hook now
  writes an ESTIMATED entry (the same char heuristic as the categories) as soon
  as a request is assembled, so a number appears immediately. It is labelled
  `(est)` on every surface (TUI composer, sidebar header, `/cx` header + per-row
  marker, Desktop panel header and composer pill) and the first provider-exact
  step replaces it. The estimate is the LOWEST provenance tier: it never
  overwrites an entry another instance measured exactly, it never rotates the
  `/context-diff` baseline, and a no-op compaction on an est-only session does
  not stamp a fake "stale" badge.

- **Compaction no longer trusts a rogue hook model (Round 9).** On opencode
  hosts <= 2.4.5 the compaction hook could be stamped with a model different
  from the session's (#68836, fixed upstream in 2.4.6). Because that model
  drives the percentage denominator, the hook now keeps a model/provider already
  learned from a real step/context measurement and only adopts the hook's
  identity when nothing is known yet (a background compaction job that ran no
  step). Correct percentages on old hosts, no change on current ones.

- **Host alignment: opencode 2.5.0.** DevDependency pin `@opencode/plugin`
  2.4.6 -> 2.5.0 (types only; no runtime dependency). 2.5.0 has NO breaking
  plugin-API change: the `@opencode/plugin` type surface is byte-identical to
  2.4.6 (only the bundled `@opencode/*` versions and the `@opencode/theme` peer
  moved), and `@opencode/schema` added only the experimental `mcp_apps` flag plus
  MCP-app config - the `session.usage.*` payloads, the compaction ceiling
  (reserve = max(15%, 16k), output cap 256k) and the JS TUI surface (OpenTUI
  stays 0.9.13, slots unchanged) are all unchanged. The one plugin-facing change
  (2.5.0) is a stricter `plugin.use` policy (#69172) that affects git/url plugin
  sources. `drift-watch --strict` is clean against 2.5.0.

## 2.0.8 - 2026-12-07

- **Cumulative session token total (lifetime).** `ctx` is the current window
  fill, so after a compaction it legitimately drops - there was no figure for
  "how many tokens did this session burn in total". The V2 path now reads the
  host's `session.usage.updated` event (the session's running totals, NOT a
  per-step delta) and persists `lifetimeTokens` = full prompt (input + cache
  read/write) + output + reasoning, plus `lifetimeCost`, per session. It never
  resets on compaction or a restart. `/cx` prints a `lifetime ... across N` line
  plus a hint that it never resets on compaction, for the family; the Desktop
  panel shows a `Lifetime` row and
  the root session's own figure in the header meta. The figure is inherited by
  writes that do not carry it and only ever grows (an out-of-order mirror write
  cannot move it backwards).

## 2.0.7 - 2026-12-06

- **Colored agent/model names in the Desktop panel (B28).** Every agent and
  model name gets a stable, deterministic color: an FNV-1a hash of the name
  spread across the hue wheel by the golden angle, with separate salted
  spaces for agents and models (the same name colors identically everywhere,
  different names land far apart) and mid-lightness bands tuned for both
  themes. Empty or unknown names stay neutral gray. The hash is pure — no
  state, no randomness — so colors survive restarts and match across the
  header, subagent rows and tooltips.
- **Fixed category palette (B29).** The eight context categories now have a
  hand-picked palette (neighboring hues >= 30 degrees apart, wrap-aware) used
  consistently across the Desktop panel: table labels and bars, subagent
  category chips, family totals. Palette colors always render at full
  strength — nothing sits under a group opacity, which previously crushed
  tinted text to unreadable contrast. The bars' neutral track no longer dims
  the colored fill either.
- **Context rings (B27, Desktop).** The Categories section gains a
  `rings / bars` toggle, remembered in localStorage. The rings view replaces
  the table with a picture: the root session shows a donut with its total and
  window % in the hole and the category legend (name, value, share) beside
  it, while every subagent card carries a ring with the session's own total
  in the hole next to the agent name, the model (always shown - the root's
  model is not in a card here), the ctx and the start/last times; the
  category chips and the family line stay in the bars view. The rings cards
  pack into a grid (3-4 per row on a wide panel) with a printed
  `under <parent>` line replacing the tree indent (clicking that line
  scrolls to the parent card and flashes it - it never opens a session); the
  model gets its own wrapping line and the times print as compact
  `s HH:MM:SS` / `l HH:MM:SS` labels (full value in the tooltip). A grid packs
  rows, so the rings view shows three cap-sized pages of the family up front
  (grandchildren are not left behind a `+N more`). All four row
  sorts work in both views. Arcs come from the same eight category numbers the
  bars table shows (pure segment math with honest edges: unmeasured
  categories draw nothing, a lone category owns the full circle), tooltips
  name each arc with the legend's wording, and an empty session renders a
  plain track with a "no data yet" hint.
- **Plugin basics doc.** `docs/basics.md` ships in the package: a one-page
  primer on what is measured, what each category means (user = your message
  text; tool results live in `toolOut`), how to read the panel, rings, `/cx`
  and the breakdown log. Linked from the README, and the Desktop panel gains
  a `?` toggle beside the view switch that expands the same category table in
  place - the basics are one click away inside opencode.
- **Honest `start` times.** Entries measured before 2.0.4 carry no start
  stamp; the Desktop panel used to show last-activity in their place, which
  made `start` and `last` look identical. It now renders `~HH:MM:SS` (the
  tilde marks the last-activity fallback, with a tooltip) while the server
  pins each session's real creation time from the host — one `session.get`
  per session — so the next poll replaces the fallback with the actual start.
- **`/cx` live estimate for unmeasured sessions.** Opening the panel on a
  session with no persisted measurement (never measured this run, or aged out
  of the bounded state file) no longer dead-ends on `no data yet`: it
  aggregates the in-process message measurement into the server's buckets and
  prints `live ~N tokens / M msgs`, a best-effort `~P% of ~L window (est)`
  from a same-model entry, and the top contributors. The `system` and
  tool-schema buckets appear only after the first measured request. Pure
  `sumContributorKinds` helper (lib/contributors.js), unit-tested (T80a); the
  bare empty state remains for sessions with no messages at all.
- **State retention raised 10x.** `STATE_MAX_ENTRIES` 1024 -> 10240 and
  `STATE_MAX_BYTES` 2 MB -> 20 MB (whole-family eviction unchanged). Ordinary
  project histories are no longer evicted by the subagent churn this plugin
  writes, so a real session like an older orchestrator no longer drops out of
  `/cx` between runs. Both caps are the plugin's own constants (the file is a
  plugin artifact, not an opencode limit). Trade-off: the file is re-read and
  parsed once per second per instance, so a large file costs more; watch the
  poll cost if histories grow huge.
- **Subagent subtree totals in parentheses.** A subagent that spawned its own
  subagents lists each child as a separate row with its own window, so the
  parent's own `ctx` under-reported the branch. A parent row now prints the
  whole subtree sum next to its own value - `own(all <ctx>)` in the TUI `/cx`
  table, and `(all <ctx>)` in the Desktop (inline after the own value/percentage
  in the bars view, on its own muted line in the rings cards so the agent name
  is not squeezed) -
  with a tooltip (Desktop) / legend line (TUI) spelling out own vs descendants.
  Pure `ctxCell` helper (lib/tui-data.js), unit-tested (T80b); the same
  `subtreeTotals` rollup that already backed the Desktop line now feeds the TUI.
- **Dates on `start`/`last`.** The per-subagent start/last stamps showed only
  `HH:MM:SS`, so a session from last week looked like one from today. They now
  print `MM-DD HH:MM:SS` (the tooltip keeps the full `YYYY-MM-DD HH:MM:SS`);
  rings cards keep the one-letter `s`/`l` labels. Deterministic local time, no
  locale dependence.

## 2.0.6 - 2026-12-06

- **Host alignment: opencode 2.4.5 / OpenTUI 0.9.13.** DevDependency pins
  `@opencode/plugin` 2.4.4 -> 2.4.5 and `@opentui/*` 0.9.12 -> 0.9.13; the
  compaction contract and the wire `tokens` shape verified against the
  released 2.4.5 core are unchanged — what changed is this plugin's reading
  of the token shape (see the semantics fix below).
- **Cache hit rate in `/cx` (B21).** The prompt-cache line now ends with
  `hit N%` — `cacheRead / input` over the last request's provider-reported
  trio, e.g. `prompt cache read=12.0k write=1.1k (hit 27%; provider-reported)`.
  The denominator is the full prompt — the plugin normalises the host's wire
  usage first (`input = nonCached + cacheRead + cacheWrite`), so the cache
  fields are not added to it again; a provider that reports no cache tokens
  keeps its `n/a`
  line, and a rate is only printed when the trio provably belongs to the
  displayed request — the pair moves together with the full prompt it was
  measured against, so a provider that went silent, a stale summary pair
  against a newer input and entries written by older versions all stay `n/a`
  instead of pinning a percentage. An unmeasured session never shows a
  fabricated percentage. The
  report payload carries the same rate as `cacheHit`, and the TUI panel's
  compact cache line shows `r X / w Y (hit N%)` (provenance moved to `/cx` and
  the docs to keep the 57-column budget).
- **Wire usage semantics corrected (host 2.4.5).** The `tokens` shape carried
  by `session.step.ended` is the host's `TokenUsage.Info`: `input` is
  **non-cached only**, `output` is visible output (reasoning is a separate
  field), and there is no `total`. The plugin now normalises the wire figure
  to the full prompt (`input + cacheRead + cacheWrite`) once, at the
  step.ended ingestion point, so the breakdown header's `input=`, the B25
  calibration `exact=`, the category residual and the B21 denominator all
  describe the same full prompt; on cached prompts they previously collapsed
  (a clamped 100% hit, a shrunk residual). The window-usage fallback
  (`ctx=`) includes `reasoning`, matching the host's own usage sum on hosts
  whose wire carries no `total` (2.4.5). Entries written by older versions
  carry the raw wire figure and no pairing proof — their hit rate reads `n/a`
  and every figure refreshes on the next measurement.
- **Table-vs-input calibration (B25).** A new
  `calibration table=44.1k exact=44.1k (ok)` line in the breakdown log and
  the final/compacted summaries checks that the printed table (every category
  line, including the residual) adds up to the provider-exact input figure
  the header prints. On a live measurement the residual is derived from the
  input, so the pair matches by construction; a drift therefore flags a real
  internal disagreement (a stale snapshot whose residual belongs to another
  request, a mis-summing fallback). Deliberately not a per-category accuracy
  claim: providers never report per-category tokens. Hidden when no breakdown
  exists.
- **Session deep link (B24).** The breakdown log and the final/compacted
  summaries print `open opencode://session/<id>` — the host deep link
  (handled by the Desktop app) opens the session across servers/locations,
  which same-server tab navigation cannot do. Not in the `/cx` panel: a
  `ses_` id cannot fit its width budget.
- **Prompt-cache fallback in the breakdown log.** With no live usage figures
  (a mirror instance, a fresh process after a restart) the log's prompt-cache
  line now borrows the persisted trio from state.json — the same
  live-first-then-persisted contract the report already used — instead of
  downgrading to `n/a`. Borrowing happens only for an instance with no
  request counters of its own; a live step whose provider stayed silent
  prints `n/a` rather than re-using the previous request's pair against new
  input.
- **README: stale v1 screenshot removed.** `docs/sidebar.png` (from the very
  first release, 2026-09-28) no longer matched any shipped surface; the README
  now shows the `/cx` sidebar as an inline text sample built from the panel's
  exact line formats.

## 2.0.5 - 2026-12-03

- **Host alignment: opencode 2.4.4 / OpenTUI 0.9.12.** DevDependency pins
  `@opencode/plugin` 2.4.3 -> 2.4.4 and `@opentui/*` 0.9.9 -> 0.9.12; the
  compaction contract verified against the released 2.4.4 core is unchanged
  (reserve = max(15%, 16k), window = min(input, context), output cap 256k).
- **Collapsing/expanding a subagent branch now visibly changes the list.** The
  tree order was the server's breadth-first walk, so a parent's children sat many
  rows below it (after every sibling) - with the 20-row cap they were already
  hidden, and clicking the caret changed no visible row ("nothing happens"). Tree
  mode is now depth-first: each parent is immediately followed by its whole
  subtree, so the caret hides exactly the rows rendered under it.
- **The whole subagent list can be collapsed.** The `SUBAGENTS (N)` heading now
  carries its own caret: it collapses every descendant at once (the root owns all
  direct children and had no toggle before), and the existing `Expand branches`
  control brings them back.
- **The panel no longer resets on a session re-route.** Its poll, collapse,
  pagination and rows were keyed on the `MountedSession` object; the host replaces
  that object (same session) when it is routed, moved or its shell tab becomes
  known, which tore the poll down and cleared the state so a click could appear
  inert. State is now keyed on the stable session key.
- **Nested branches behind an unmeasured intermediate collapse correctly.** The
  family walk descends through a "phantom" session (registered but never
  measured), so a measured grandchild used to arrive with no visible parent: the
  tree drew it as a top-level row and collapsing its real ancestor hid nothing.
  The server now re-parents each measured row to its nearest measured ancestor and
  sends the true depth, so indentation and collapse stay correct (`depth` is a new
  optional RPC row key).
- **`/cx` shows the category split from BEFORE compaction (B12).** The
  pre-compaction snapshot now carries the same eight categories as the live
  breakdown, printed under the `before compaction` line as
  `before compaction cats: ... (est)` - an estimate of what filled the window at
  the moment it was compacted.
- **E2E Desktop-guard diagnostics (B18).** When the live Desktop PID set changes
  during the isolated run, the test now also prints each process's uptime and file
  version (before and after), so an app self-update / restart can be told apart
  from an external kill before the failure is investigated.

## 2.0.4 - 2026-12-01

- **Subagent rows are readable at a glance and can be sorted by time.** The
  agent name is now a step larger and bolder, the token value is monospaced and
  tabular, and the per-row category line is rendered as small label/value chips
  instead of one dim string, so the breakdown no longer merges into the card
  background. Each row also shows `start HH:MM:SS` and `last HH:MM:SS`.
- **Two new sort modes.** The sort control next to `SUBAGENTS (N)` now cycles
  `tree -> by size -> by start -> by last reply`. `by start` orders by the
  session's first launch (host `session.get` creation time, persisted as
  `startedAt`; the first write this plugin made, `firstSeenAt`, is the durable
  fallback), oldest first. `by last reply` orders by the last measurement /
  response, newest first. Unknown timestamps sort last. The cap, `Show all`,
  `Family total` and `Family cats` work in every mode.
- **`startedAt` / `firstSeenAt` on the state entry.** `startedAt` is captured
  from the host session during enrichment and never moves once set;
  `firstSeenAt` is stamped on the first write. Both are persisted without
  clobbering a known value with null. No other schema change; the Desktop RPC
  row gained `startedAt` as the single **optional** key, so a new window still
  works against an older server during an upgrade.
- **Branches collapse and the list pages.** Every row that owns descendants
  gets a caret; collapsing hides that branch's descendants in every sort mode
  while the toggled row and the root stay visible. `Show N more` adds one
  cap-sized page per click, and `Show all` / `Collapse` still lift or drop the
  cap. Rows keep a stable identity across the 1.5 s poll, so a 100+ row family
  is no longer torn down and rebuilt on every poll. A parent whose subtree holds
  more than one session shows `family <ctx> · N sessions`, the summed `ctx` of
  that session and everything below it (self-inclusive, cycle-safe; each
  subagent has its own window).
- **`preCompaction` in the redacted export (B13).** The redacted JSON export now
  passes the pre-compaction snapshot through as numbers plus provenance only
  (`ctx`, `input`, `reasoning`, `cacheRead`, `cacheWrite`, `denom`,
  `capturedAt`, `source`); message text can never reach it.
- **Internals.** Removed the dead descendant walk in the V2 aggregation and
  consolidated the duplicate state lookup; the borrow path now prefers the
  entry's own `usable` over a leftover `preCompaction.denom` from an earlier
  compaction (that denom belongs to a different window); the Desktop RPC output
  schemas allow additional properties so a newer server cannot make an older
  window fail validation. New tests T66-T69 cover subtree totals, collapse
  visibility, the borrow denom priority and the cold event-borrow branch.

## 2.0.3 - 2026-12-01

- **Subagents of subagents read as a tree in the Desktop tab.** The list already
  contained the whole descendant family (the server walks `parentID`
  recursively), but it was flat and sorted by size, so a grandchild was
  indistinguishable from a direct child. Every row is now indented by its depth,
  rows below the first level carry an `L2`/`L3` marker, and the tooltip names the
  parent. A **by size / tree** toggle sits next to the `SUBAGENTS (N)` title:
  tree is the default (parents before children), by size keeps the heaviest-first
  order. The cap, `Family total`, `Family cats` and `Show all` work in both
  modes. `familyDepth()` is a pure helper in `lib/format.js` and is covered by
  T63 (root/child/grandchild, orphan, cycle, depth cap). No state.json or RPC
  change.

## 2.0.2 - 2026-12-01

- **The Desktop panel owns its scrollbar and reads as one hierarchy.** The side
  region gives the panel a fixed height and does not scroll it, so the root now
  scrolls (`height: 100%`, `overflow-y: auto`) - a family of 100+ rows was
  clipped with no way to reach the rest. Values use a monospace/tabular face,
  section titles are uppercase and letterspaced, subagent rows are cards, and
  the family total is a distinct block, so categories no longer merge into one
  wall of text. (2.0.1 shipped the subagent list rework below but not this
  layout pass.)

## 2.0.1 - 2026-12-01

- **The Desktop subagent list is no longer a dead end (2.0.0 follow-up).** A
  family with more than 20 children showed a static `+N more` line that could
  not be opened: the hidden rows counted in the family total but were
  unreachable. The Desktop tab now offers **Show all (N)** / **Collapse**, so
  every measured session in the family can be inspected. Each subagent row also
  carries its own **category line** (`u 1.2k · a 3.4k · r 900 · t 450`) from the
  data already on the RPC row, the family total gains a summed **Family cats**
  line (descendants only, like the TUI log), and clicking a subagent row
  **opens that session's tab**
  (`ctx.tabs.open`), so its own breakdown is one click away. The TUI `/cx` tail
  gained a `[s: all sessions]` hint pointing at the existing `s` family-session
  picker.
- **`OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS`** sets the visible-row cap for
  both surfaces (default 20; `0` hides every child row, a large value shows the
  whole family). The server reads it and sends the effective value over the
  Desktop RPC, so the window honours it without a rebuild. No state.json change.

## 2.0.0 - 2026-11-30

- **Before-compaction numbers are no longer lost (B9).** After an automatic or
  manual compaction, `/cx` and the Desktop panel now also show the context size
  that existed BEFORE the last compaction ("before compaction: X (Y%)"),
  alongside the post-compaction numbers. The compaction hook persists the
  instance's own pre-compaction counters as the primary capture; a mirrored
  instance whose trailing event arrives without the hook falls back to its own
  mirrored counters, and an instance with neither borrows the persisted
  measurement. A session that was never measured shows nothing (no fake
  baselines), a newer compaction replaces the previous "before" value, and
  subagent child sessions are snapshotted exactly like main ones. The
  percentage uses the usable window captured together with the snapshot (model
  switches cannot re-base it) and is omitted when the window is unknown; a
  model switch drops a foreign snapshot.
- **The subagent family in `/cx` is recursive and per-child (B19).** The
  subagent block previously aggregated direct children only; it now walks the
  whole family (grandchildren, great-grandchildren) from the shared state
  snapshot, with depth (3) and family-size (64) caps and honest truncation
  notes. In `/cx` each **direct** child gets its own row (up to 20), with model,
  context % and its category split; the Desktop panel gives every descendant
  its own row. Family category sums and a combined total (parent +
  family) are shown, and the worst-context-% figure is now computed across the
  entire family, not just direct children. The panel caps displayed rows but
  always computes totals over all family members.
- **Host alignment: opencode 2.4.3 (`@opencode/plugin` types 2.4.3).** A
  patch-release alignment: the OpenTUI catalog is unchanged (0.9.9), and the
  compaction contract verified against the released 2.4.3 core is unchanged
  (`RESERVE_SHARE` 0.15, `RESERVE_MIN` 16_000, the `2 * RESERVE_MIN` gate, the
  `min(input, context)` window cap, `OUTPUT_TOKEN_MAX` 256_000), so every
  displayed percentage keeps matching what the host acts on. Nothing on the
  surface this plugin observes changed in the 2.4.3 extension notes. One direct
  devDependency pin (`@opencode/plugin` 2.4.2 -> 2.4.3), version-mention
  comments and docs only. The lock resync also pulled in six unrelated dev-only
  tree bumps (undici, ws, tar, ip-address, lru-cache, brace-expansion; undici
  is a minor, the rest are patches) - the package ships no runtime
  dependencies, so none of them reaches users; listed here so the lock diff
  matches the release note.

(Both features are additive; 2.0.0 marks the milestone, there are no user-
facing breaking changes and the V1 entry point is untouched.)

## 1.10.2 - 2026-11-26

- **Host alignment: opencode 2.4.2 / OpenTUI 0.9.9.** The devDependency pins
  (`@opentui/solid`, `@opentui/core`, `@opencode/plugin` types) now match the
  released host catalog, so the TUI surfaces are typed against the renderer a
  2.4.2 install ships. Verified against the released 2.4.2 core: the compaction
  ceiling is unchanged (`RESERVE_SHARE` 0.15, `RESERVE_MIN` 16_000, the
  `2 * RESERVE_MIN` gate, the `min(input, context)` window cap), so every
  displayed percentage keeps matching what the host acts on. No plugin logic
  changed - pins, type-surface comments and docs only.
- **e2e Check A no longer races a slow TUI boot.** The isolated-load check
  used to kill the TUI 2.5 s after the plugin-load line and then looked for
  the live-surfaces stamp; a host boot that reached the plugin's setup()
  later than that (observed twice right after the 2.4.2 update) failed the
  check even though the plugin was healthy. The check now stops early only
  when the stamp itself appears, and otherwise gives the TUI up to 12 s of
  life before the kill (the 45 s boot timeout still bounds a silently hung
  pty); a failing check also writes the full pty buffer to
  `%TEMP%/oci-e2e-checka-pty.log` so a crash stack is no longer truncated
  away by the console tail.

## 1.10.1 - 2026-11-25

- **A far-future timestamp can no longer pin a session family against
  eviction.** A clock that jumped back after being ahead (or a hand-edited /
  poisoned state file) could leave an `updatedAt` years in the future: such a
  row never grows older than the 7-day tombstone window and, as the newest
  row of its family, kept the whole family alive forever. The prune pass now
  rewrites far-future rows (more than a minute ahead) to "now" and logs the
  clamp, so the row lives one normal window and then ages out with its
  family. Small clock skews are left alone - they cannot matter inside the
  window. A clamped row's age display (the TUI/Desktop snapshot time) shows
  the clamp moment afterwards, which is accepted for a row whose timestamp
  was already corrupt.
- **The trailing `session.compacted` note claim now uses the shared
  event-bound key helper** (the same tiers as the idle FINAL notes: event id,
  then event timestamp, then a short 5 s per-session bucket instead of a
  minute bucket). Two distinct compactions of one session inside one minute
  are no longer silently collapsed when the host sends no event identity.
- **The in-memory map cap stays at 256 - now documented.** The session maps
  are caches over the shared state file (which stays authoritative and
  bounded at 1024 entries), so a miss is self-healing; the rationale lives
  next to the constant instead of in someone's head.

## 1.10.0 - 2026-11-23

- **No more duplicate FINAL log notes when instances straddle a minute
  boundary.** The exactly-once claim behind the idle (FINAL) notes in
  `context-breakdown.log` is now bound to the event itself - the host's event
  id first, then any event timestamp - instead of a per-minute
  processing-time bucket. Two plugin instances that mirror the same event
  stream can no longer build different claim keys for one logical event just
  because their processing times fell on different sides of a minute boundary.
  For events that carry no identity at all the fallback bucket shrinks from
  60 s to 5 s on the V2 path (V1 already used 5 s and now also gains the
  id/timestamp tiers, with its id-tier key scoped per session), which also
  makes it far less likely that two distinct idles inside one window suppress
  each other's note. Error notes deliberately keep their per-minute throttle:
  identical errors of one session still produce at most one note per minute,
  as before.
- **Docs: subagent reports are not parent `toolOut` rows.** Since opencode
  2.3.0 a `task` tool result carries only the subagent's session ID - the
  child reports back on its own idle - so subagent content is tracked per
  child session (the `subagents` rollup, the `/cx` family view), not as a
  heavy parent tool result. README wording and one code comment now say that;
  the measurement code itself was already role- and tool-agnostic and needed
  no change.

## 1.9.7 - 2026-11-23

- **Works with opencode 2.4.1 / OpenTUI 0.9.4.** Verified against the released
  2.4.1 host: nothing on the surface this plugin observes changed, so every
  displayed number keeps its meaning. The OpenTUI devDependencies follow the
  host catalog (0.9.4); the sidebar is rendered by the host's OpenTUI runtime,
  and the package ships no OpenTUI copy of its own.

## 1.9.6 - 2026-11-18

- **Works with opencode 2.3.2.** Verified against the released 2.3.2 host:
  nothing on the surface this plugin observes changed, so every displayed number
  keeps its meaning. OpenTUI stays pinned at 0.8.4 - npm now publishes 0.9.2,
  but the 2.3.2 host still resolves 0.8.4, and following npm would put the
  plugin on a different OpenTUI generation than the runtime that renders it.
- **A compaction started by a process that only compacts now leaves a trace.**
  The `compaction` hook used to mark the entry stale only from its per-instance
  counters, which are filled when a step finishes. A process that only compacts -
  `oc run "/compact"` in its own process, and since opencode 2.3.1 the background
  compaction that is now on by default - has none, so it wrote nothing; if it
  then exited before the trailing `session.compacted` event, the compaction left
  no trace at all (the row kept looking fresh, and the log had no note; observed
  on 2.3.2). The hook now borrows that session's last measured numbers from the
  shared state file instead. It never zeroes an entry and never invents one: a
  no-op compaction on a session that has never measured anything still writes
  nothing.
- Percentages are unchanged: the compaction ceiling is the same in 2.3.2
  (`reserve=max(15%, 16000)`, `window=min(input, context)`, `outputMax=256000`).

## 1.9.5 - 2026-11-16

- **In-memory caches are LRU by last write, not FIFO.** The capped per-instance
  maps (live breakdown, tool schemas, the per-session tool-schema TTL cache, the
  subagent roll-up and every `lastKnown*` value) now move a re-written key to the
  tail, so `pruneMap()` drops the coldest entry instead of the one that happened
  to be inserted first. Previously a session reporting on every step could be
  evicted ahead of one that had gone idle - most visibly as a missing breakdown
  or panel row for a long-running child once 256 sessions were in flight. The
  parent attribution, captured once at `session.created`, is refreshed on every
  step, so a long-lived root is no longer the first key dropped (that used to
  turn its children into phantom root rows). The cap is RAM-only; `state.json`
  retention is unchanged (still whole-family).

## 1.9.4 - 2026-11-14

- **Works with opencode 2.3.0 / OpenTUI 0.8.4.** The host change was additive on
  the surface this plugin observes, so no runtime change was needed and every
  displayed number keeps its meaning.
- **The compaction ceiling is unchanged in 2.3.0.** The released core still uses
  `reserve=max(15%, 16000)` and `window=min(input, context)`, so every displayed
  percentage keeps its meaning.
- **Background subagents by default (host change, no plugin change needed).**
  opencode 2.3.0 returns a subagent's session ID immediately and lets the child
  report back whenever it goes idle, so a family can keep growing after the
  parent's turn ends. The panel already discovers descendants from the persisted
  `parentID` chain and caps the list at the 20 heaviest rows, so those sessions
  appear as they serve requests and the family total keeps summing every row.

## 1.9.3 - 2026-11-12

- **The family list is capped; the family total is not.** `/cx` and the Desktop
  tab now render the **20 heaviest subagent sessions** and collapse the rest into
  a single tail row, `+125 more - 8.9M (88%)`, that carries the hidden rows'
  summed `ctx` and their share of the family. The root stays the first row and
  never counts against the cap, and the `family total` line still sums **every**
  row - the cap shortens the list, not the arithmetic. One measured family had
  145 subagent sessions and filled several screens.
- **Retention of the shared `state.json` works on families.** The old bound was
  a blind `sort(updatedAt).slice(256)`: it cut single rows, and because the
  `parentID` chain is the only link the readers have, a missing intermediate row
  hid its whole subtree (a measured 146-row family had already lost 7 rows; the
  biggest family was itself cut). The file now keeps up to **1024 entries and
  2 MB**, evicting **whole families** freshest-first: a family is never split, an
  older family never displaces a fresher one, and a single family larger than a
  cap is kept whole and flagged (soft cap). Every write that drops something logs
  `state: evicted N families (...)` with roots, row counts and reason, so the
  loss is visible. The 7-day tombstone prune is family-aware too: a family is
  expired only when its **newest** row is stale, so a resumed child can no longer
  outlive its deleted parent as an orphan "root". Byte accounting counts the key
  and separator of every row, and the writer measures the file it is about to
  write; the row the current write just measured is pinned, so it can never be
  evicted by its own write. The per-instance in-memory maps keep their own
  256-entry cap - that one is RAM only.
- **The V1 subagent rollup walks the whole descendant tree.** `aggregateSubagents`
  (used by the V1 free-text log and the toast attribution) only followed direct
  children, so grandchildren - now the normal shape of a deep family - were
  invisible and the sequential fetch was slow. It is now a two-phase breadth-first
  walk: discovery with a visited set (cycle-safe) bounded to **3 levels** and
  **64 sessions** (counted at discovery, so a deep fan-out cannot exceed the cap),
  then message fetches in waves of **4**. A failing child is isolated (logged,
  walk continues), and a failed `children` call marks the rollup as partial
  (`truncated.error`). The log line gains `depths=` and `truncated=` when
  non-trivial; the toast text is unchanged.

## 1.9.2 — 2026-11-11

- **The family total now sits above the list.** One measured family had 145
  subagent sessions, and a total printed after the last row was several screens
  away - effectively absent. The Desktop tab prints `Family total` before
  `Subagents (N)`, and the TUI `/cx` panel prints its `family total` line above
  the columns header.
- **Sums above a million print as `10.3M`,** not `10328.7k`. `fmt()` gained the
  millions step with a `999_950` boundary, so `999_999` never renders as
  `1000.0k`; this also keeps the TUI line inside the 60-column panel. The V1
  free-text log uses the same formatting.
- **Desktop panel cosmetics.** Category rows measured at zero are hidden (a real
  panel showed `Other 0 0%` under eight fixed rows); the full eight-row layout
  stays when nothing is measured yet. The model header keeps the bare model id
  and moves `provider/model` into its tooltip, and a subagent running a different
  model than the root shows that model next to its agent name.
- **The `/context-diff` instruction is one short clause** ("Reply with only the
  content above."), replacing the four-clause tail that gave the model more text
  to paraphrase back. A visible table still needs a model turn - a
  `resume:false` notice shows only the `description` chip - so the echo risk is
  reduced, not removed.

## 1.9.1 — 2026-11-10

- **Family total row.** The TUI `/cx` panel and the Desktop context tab now print
  the sum of every session's own `ctx` in the family plus the session count
  (`family total 651.6k across 7 sessions`). Each session has its own window, so
  this is a total of tokens used, not one window's occupancy; the per-session
  percentages stay relative to each session's own `usable`. The sum comes from
  one shared helper, so the two surfaces cannot drift.

## 1.9.0 — 2026-11-07

- **`/context` and `/context-breakdown` are removed; `/context-diff` stays.**
  Both removed commands spent a real agent turn (they delivered through
  `resume:true`) merely to make the model echo numbers the plugin already had.
  The categories are rendered by the TUI sidebar (terminal) and by the Desktop
  context tab; the family/cost view and the measured contributors are in the TUI
  `/cx` panel — all from the same `state.json` snapshot, **without** an LLM call.
  `/context-diff` still answers "what changed since the last measurement". The
  dead renderers behind the removed commands (`renderSessionRow`,
  `renderBreakdownTable`, `renderTopSection`, `renderCacheLine`,
  `renderReclaimSection`, `renderToolOutLine`, `shortSummary*`, `sourceTag`,
  `topLabel`, `CONTEXT_BREAKDOWN_RESUME`) are gone; the family collection they
  shared with the Desktop RPC (`collectFamilyReports`) is kept.
- **The "top context consumers" feature is removed entirely.** It belonged to
  `/context-breakdown` alone and had no renderer left: the candidate tracking in
  the context-hook estimator, the `top` field in the persisted snapshot and its
  sanitiser are gone, which also trims work from every measured request. The
  per-tool split, prompt cache and reclaim totals remain visible in the `/cx`
  panel.
- Anything that scripted the removed commands should read
  `opencode-context-indicator-state.json` instead. If a workflow needs the
  commands themselves, pin the previous line (`npm install
  opencode-context-indicator@1.8`); they are documented in the README under
  "Removed in 1.9.0" as deprecated. Delivery of `/context-diff` is unchanged:
  one agent turn, `<context-diff>`-tagged payload.
- **Works with opencode 2.2.7 / OpenTUI 0.8.1.** The host changes were additive
  on the surface this plugin observes, so no runtime change was needed.
- **The compaction ceiling is verified against the released core.** No runtime
  change: the plugin already computes `window = min(input, context)` and
  `reserve = max(floor(window * 0.15), window >= 2 * 16_000 ? 16_000 : 0)`,
  exactly `calculateCeiling()` in opencode 2.2.5 through 2.2.7.
  Merged PR #51271 describes a 10% reserve in its body, but only its reply cap
  shipped (`OUTPUT_TOKEN_MAX = 256_000` in `session/model-request.ts`); the
  trigger stayed at 15%, and the unreleased `v2` branch (10%, and no
  `min(input, context)` cap) is deliberately not mirrored - following a branch
  head would make every displayed percentage wrong.

## 1.8.4 — 2026-11-06

- Maintenance release: tooling, contributor documentation and packaging only.
  No user-facing change.

## 1.8.3 — 2026-11-03

- **A deleted session disappears immediately.** `session.deleted` now removes the
  session's `state.json` entry - and every entry under it in the `parentID` chain -
  instead of leaving it to the 7-day tombstone. The row used to stay in
  `/context-breakdown`, the Desktop tab and the `/cx` picker for up to a week, and
  a phantom row has no step event left for the phantom filter to catch. Removed
  IDs are remembered for the lifetime of the instance (the host never reuses an
  ID), so a late write cannot recreate the row: without that barrier a child that
  was still running when its parent was deleted came back as a phantom ROOT,
  because deleting the parent had already wiped its attribution cache. The same
  barrier covers a child that has no persisted entry yet. A state lock that is
  busy at delete time queues the removal for the next write instead of dropping
  it. The write path follows the same lock/atomic-rename contract as the state
  writer; a missing entry is a no-op and an unsafe key is rejected.
- **The Desktop subagent list is heaviest-first.** A family can hold a dozen
  children and the RPC order is the `parentID` walk, which buried the session
  actually eating the window; the list is now sorted by `ctx` (the polled array is
  copied first, never reordered in place).

## 1.8.2 — 2026-11-03

- **Model-rendered commands no longer echo the instruction.** `/context`,
  `/context-diff` and `/context-breakdown` now deliver the payload FIRST and a
  single short "reply with only the content above" line LAST. Models used to
  quote the leading "Output the content ... exactly, verbatim" sentence into the
  assistant message; with the data first there is nothing to quote before it, and
  the trailing line is the last thing the model reads. The tags stay.
- **The clock no longer follows the host locale.** The `updated` column, the
  sidebar and the Desktop panel print a deterministic local `HH:MM:SS` built from
  the Date getters instead of `toLocaleTimeString()` (AM/PM, dotted separators
  and dropped seconds used to break the column alignment). The column is
  width-bounded, the stale marker (`*`) is appended after fitting so it can never
  be truncated away, the layout keeps one spare column, and the by-tool line and
  the measured contributors carry their unit.
- **The `/cx` panel labels its units and buckets.** Contributors read
  `assistant 21:04 message - 50 tokens (est)` (the previous `asst.text` bucket
  had no label), the by-tool line prints `webfetch 242.1k tokens`, and a stale
  row is marked with ` *` plus one legend line instead of a long suffix.
- **A model switch no longer lags behind.** Breakdown cache entries are tagged
  with the model they were measured for. A cached or persisted split from the
  previous model is dropped instead of being written (or reported) under the new
  one, and the persisted categories are inherited only while model and provider
  stay the same - an empty persisted provider counts as "not known yet", not as a
  switch. The model-dependent aggregates (per-tool output, reclaim, top
  consumers) are gated the same way.
- **Tombstone window shortened to 7 days** (was 30): a `state.json` entry is
  pruned on the next write once it has been untouched for a week, so deleted
  sessions stop lingering until the LRU cap.

## 1.8.1 — 2026-10-31

- **The configured `compaction.buffer` is honoured.** opencode 2.2.5 accepts a
  token count or a percentage (`"compaction": { "buffer": "20%" }`) and applies
  it as the reserve below the window; the plugin API exposes no config object, so
  the plugin now reads the user's own `opencode.jsonc` / `opencode.json` from
  `~/.config/opencode` (or `$XDG_CONFIG_HOME`) and from the project directory,
  project winning over global. The JSONC reader is a small in-file scanner (no
  runtime dependency): comments and trailing commas are tolerated, string values
  containing `//` or `/*` survive. A percentage is converted exactly like core
  (`Math.round(window * pct / 100)`); an out-of-range or unparsable value is
  ignored, and so is a buffer that is not smaller than the window - the 15%
  default stays in that case. `OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER` and an
  explicit argument still win over the config. The lookup is scoped to the
  calling instance's project directory: one server process that hosts several
  locations never applies one project's buffer to another. The "compact at"
  line, the percentages and the sidebar header all follow the configured buffer.
- **A usage capsule inside the TUI composer** (`prompt.footer.status`). The
  percentage is now visible while typing, without opening the sidebar or the
  full-screen `/cx` panel: `38% ctx`, neutral below 65 %, amber from 65 %, red
  from 85 % of the usable window - the same thresholds as the Desktop pill.
  With the host's `showDetails` toggle on it also prints `ctx/usable`; it is
  hidden in shell mode. A host without the slot renders no capsule and keeps
  every other surface.

## 1.8.0 — 2026-10-31

- **The TUI sidebar and the `/cx` panel are live for npm installs too**
  (workaround for upstream anomalyco/opencode#33884). OpenCode skips its
  Solid/Babel JSX transform for any file inside a `node_modules` directory, so a
  JSX-built slot mounted from an npm install rendered once and then froze on
  "no data yet"; 1.7.x avoided that by disabling the surfaces entirely. The TUI
  tree is now built with `jsx()` plus getter props, which needs no transform at
  all: the host rewrites the literal
  `@opentui/solid/jsx-runtime` import to its own in-process module, so the
  surfaces stay reactive from any install path. The npm-path auto-disable and its
  console hint are gone; `file://` installs behave exactly as before.
  - Relative imports of `.ts` files now carry their extension: the host
    decides which files get the runtime rewrite by walking the import graph,
    which never probes extensions. An extensionless import silently kept the
    literal `@opentui/solid` specifier and failed to resolve.
- **No runtime dependencies at all.** `@opentui/solid` moved from
  `dependencies` to `devDependencies` (still pinned to an exact version). A fresh
  install drops from ~28 MB / ~800 files to a 147 KB tarball (27 files, ~419 KB
  unpacked), and the duplicate `@opentui/core` / Babel toolchain (`@babel/core`,
  `babel-plugin-module-resolver`, `babel-preset-solid`, `s-js`, `entities`) no
  longer lands in the opencode cache next to the host's own copy.
- **Baseline: opencode 2.2.5 / OpenTUI 0.8.** The TUI surfaces target OpenTUI
  0.8 (opencode 2.2.3 made OpenTUI 0.8 mandatory for TUI plugins; 2.2.5 is the
  latest release at the time of writing and still ships 0.8.0). `jsx()`/getter
  semantics are unchanged in 0.8 - `spreadExpression` still reads every prop
  inside a `createRenderEffect` - so the JSX-free tree behaves exactly as
  before, and the whole surface was re-verified on a real 2.2.5 host. A host
  that still ships OpenTUI 0.7 (opencode 2.2.0-2.2.2) may not load the TUI
  surfaces.
- **Denominator follows opencode 2.2.5.** The context window used for every
  percentage is now `input && context ? min(input, context) : input || context`,
  mirroring core's `inputWindow()` after #60660: a provider that reports an
  input limit above the context window cannot use it in full, because the
  context also holds the reply. Before this release an input limit above the
  context window was used as-is, which overstated the window (and printed a
  compact-at point the host never reaches). opencode 2.2.5 also accepts a
  percentage `compaction.buffer`; that setting is not visible to plugins, so a
  percentage buffer still shows the default reserve.
- **Docs:** the README no longer describes a `file://`-only live sidebar;
  "Live sidebar" documents the JSX-free design and the size win.

## 1.7.1 — 2026-10-29

- **Fixed: the live log no longer prints `ctx=0` above real categories.** A hook
  breakdown whose instance has no request counters (a mirror that only saw the
  compaction, so `input`/`ctx` are still 0) used to be printed as-is: the header
  contradicted the category lines below it. Such an entry now takes the same
  path as a missing/fallback one and borrows the hook-measured `state.json`
  snapshot whole (categories, counters, residual and a `snapshot=` stamp; a
  snapshot without a timestamp is still marked `snapshot=unknown`). A counter is
  knowledge only when it is positive: a borrowed entry whose own counters are 0,
  or a ctx-only snapshot with no input, prints the unknown counter as `?`, and
  the residual as `n/a (input unknown on this instance)` instead of a fabricated
  `0` (`other = input - sum` needs an input). The same rule now applies to a
  local hook entry that knows `ctx` but not `input`.
- **Fixed: the compaction reserve is 15 % again (1.7.0 regression).** 1.7.0
  switched the denominator to a 10 % share on the strength of an unreleased
  branch head. Every RELEASED host from 2.1.4 through 2.2.2 (2.1.4, 2.2.0,
  2.2.1, 2.2.2) still has `RESERVE_SHARE = 0.15` in
  `packages/core/src/session/compaction.ts` (verified tag by tag), so on those
  hosts 1.7.0 overstated the ceiling and the `compact at` line by ~5 % of the
  window (~26 k tokens at 512 k) and therefore under-reported every `%`. The
  plugin now mirrors `max(floor(window * 0.15), window >= 32_000 ? 16_000 : 0)`
  again; the formula, the 16 k floor and the `2 * RESERVE_MIN` gate are
  unchanged. The documented numbers are back on the 15 % share.

## 1.7.0 — 2026-10-29

Desktop GUI release (experimental): the plugin now has a surface in the
OpenCode Desktop app, not just in the terminal.

- **Desktop side-panel tab.** A new `./gui-experimental` part contributes a
  "Context" tab to the session side region: model, `ctx / usable (percent)`, the
  eight categories as value + bar + share, the measurement time and source tag,
  a stale-after-compaction marker, the compaction reserve, and one line per
  subagent with its own window and percentage. Opened from the `+` menu of the
  side region, the command palette, or the `/cx` slash command.
- **Composer pill.** A small always-on `NN% ctx` capsule above the composer,
  amber from 65 % and red from 85 % of the usable window; clicking it opens the
  tab. It hides itself while the server part is unavailable instead of showing a
  stale number.
- **New public RPC contract (`./rpc`).** A Desktop window has no filesystem
  access, so the panel cannot read `state.json`; the server part now registers
  an RPC contract (id `context-indicator`, method `family`) that returns the root
  session plus every descendant as flat rows, and the GUI polls it through
  `ctx.client.rpc()`. The contract is exported so other plugins and clients can
  read the same data.
- **One family walk instead of two.** `/context-breakdown` and the RPC now share
  one collection path: the descendant walk, the shared wall-clock budget and the
  per-session collection exist once. The RPC uses a 2 s budget (a poll runs
  far more often than a command).
- **Experimental warning.** The host GUI API (`@opencode/plugin/gui`) is marked
  experimental upstream and may change between releases; if it does, the GUI
  part stops loading while the server part, the slash commands and the TUI
  surfaces keep working. The Desktop part cannot be exercised headlessly; it is
  verified manually in a real window.
- **Fixed: hook-measured categories are authoritative in `state.json`.** The
  file is shared by every plugin instance, and the Desktop window's instance
  never serves a model request, so its breakdown is always the client-context
  fallback (no system prompt, no tool schemas). It used to overwrite the
  hook-measured categories milliseconds after the hook wrote them, which is what
  made the panel show `system 0` / `tool schemas 0` / a grossly inflated `other`
  and could blank `user`/`assistant`. Entries now carry their `source`, and only
  a hook breakdown may replace hook numbers (a fallback still fills a session
  that no hook has ever measured). The same rule now applies to the command
  report and to the live log, so all three surfaces agree.
- **Fixed: the stale-after-compaction mark survives a fallback write.** A
  conversation rebuilt from the persisted messages is not a measurement of the
  compacted context; only a fresh hook breakdown clears the mark now, so the
  panel keeps saying "stale after compaction" instead of silently dropping it.
  The compaction hook also marks the entry as "already handled" only when it
  actually persisted a measurement, so a hook instance with a cold cache no
  longer suppresses the fallback and makes a compaction leave no trace at all.
- **Fixed: compaction notes could vanish from the log.** `final summaries` lived
  in per-process memory while the log file is shared, so the next snapshot
  rewrite from another instance wiped a `COMPACTION`/`COMPACTED` note that had
  just been appended. The writer now merges the section already on disk
  (block-level, de-duplicated, bounded) under its own lock, and the live snapshot
  prints a hook-measured `state.json` entry — categories, residual `other` and
  its `ctx`/`input` counters, tagged `snapshot=<updatedAt>` — instead of this
  instance's fallback-shaped view. Repeated compactions of one session are also
  no longer collapsed into a single note when the host omits the event id.
- **Reserve share (claim in 1.7.0 was wrong; corrected in 1.7.1).** This
  release switched the denominator to a 10 % share; no host in the verified
  range 2.1.4 through 2.2.2 used it. `calculateCeiling()` in those tags keeps
  `RESERVE_SHARE = 0.15`, so 1.7.0 overstated the ceiling (and the `compact at`
  line) by ~5 % of the window (~26 k tokens at 512 k) on them and therefore
  under-reported every `%`. The 1.6.0 note that the ceiling was unchanged in
  2.2.0 was right (the formula and the `2 * RESERVE_MIN` gate did stay); the
  share line here was the wrong part.

## 1.6.0 — 2026-10-27

Host alignment release: opencode 2.2.0 moved TUI plugins to OpenTUI 0.7.

- **OpenTUI 0.7.0.** `@opencode/plugin` 2.2.0 declares `@opentui/core` and
  `@opentui/solid` **0.7.0** as peers, and the host release notes state that a
  plugin left on OpenTUI 0.6 no longer installs against it (upstream wording).
  The pinned direct dependency is now `@opentui/solid@0.7.0` (dev pins
  `@opentui/core@0.7.0` and `@opencode/plugin@2.2.0`). None of the 0.7 breaking
  changes apply to this plugin: it renders intrinsic OpenTUI elements and
  registers slots, and defines no custom renderables, native integrations or
  `nativeSceneWorkBudget` options.
- **Host support.** The server-only V2 path is unchanged and still targets
  opencode 2.0.16+. The TUI module now ships compiled against OpenTUI 0.7, so
  the sidebar and the `/cx` panel require **opencode ≥ 2.2.0** and cannot load on
  an older host. Older-host installation was not re-verified for this release.
- **Compaction ceiling unchanged (this note was right; 1.7.0 briefly wrong).**
  `calculateCeiling()` in 2.2.0 is identical
  to 2.1.x, so the `0.15 / 16k / 32k` reserve formula and every `%` denominator
  are unaffected. (2.2.0 changed how a *compaction request* is sized - measured
  prompt instead of characters - not the trigger. 1.7.0 later claimed the share
  had dropped to 10 %; see 1.7.1 - no host in the verified range
  2.1.4-2.2.2 uses it.)

## 1.5.4 — 2026-10-27

Fix-and-hygiene release after a full-project review. No new commands.

- **Subagent roll-up no longer collapses on a child's idle.** `session.idle`
  wiped the child's parent attribution and accumulated totals, so the very next
  live line reported `subagents 0 session(s)` right after any subagent
  finished, even though its parent was still running. V2 now keeps a finished
  child's entries until the parent itself goes idle or is deleted
  (`clearChildSubagentTracking`, breadth-first, so sub-subagents are collected
  too); `/context-breakdown` and `/cx` were never affected (they read
  `state.json`).
- **TUI panel no longer re-measures every message once per second.** The
  measured-contributors memo was keyed on the 1000 ms snapshot tick and the host
  rebuilds the message array on every poll, so the full walk (per-character
  token estimates plus `JSON.stringify` of tool args) ran on the render thread
  every second. It is now keyed on a cheap signature (list length, last message
  id, last message size including tool results and status), so a static session
  costs almost nothing while streaming text and completing tool calls still
  refresh.
- **A summary-only log write keeps the live snapshot.** `pushFinalSummary` used
  to rewrite `context-breakdown.log` with an empty live section, so every idle /
  compaction / command payload blanked it until the next measured write. The
  module now remembers the last rendered snapshot and re-renders it.
- Doc fixes: the log is rewritten atomically rather than "appended" with
  `appendFileSync`, and both its sections are process-local (survive rewrites,
  not a restart); the `state.json` field list now includes `toolOutByTool`,
  `reclaim`, `cacheRead`/`cacheWrite` and `compactedAt`/`compactStale`; "tested
  against opencode" now says 2.1.4 (was a stale v2.0.28).
- Packaging: `docs/` is published, so the README screenshot resolves on the npm
  page.

## 1.5.3 — 2026-10-26

- **Compaction ceiling aligned with opencode 2.1.4.** The plugin now mirrors
  `calculateCeiling()` exactly: the reserve is
  `max(floor(window * 0.15), window >= 2 * 16_000 ? 16_000 : 0)` (the plugin's
  older builds used 10 %; no host in the verified range uses it - the share
  stayed 0.15 there),
  and an override buffer is honored **only while it is smaller than the
  window** — a buffer configured for a larger model is ignored instead of
  leaving zero room. The `compact at` line and the `%` denominator now match the
  host's actual auto-compaction trigger.
- **Top context consumers.** `/context-breakdown` adds a
  `### Top context consumers (main)` section listing the 5 heaviest single items
  still in the assembled request (one tool result, one message, the system
  prompt, one tool-call's args) with their share of `input`. Tool targets are
  shown live; the `state.json` copy (`top`) is path-free, like the waste
  detector.
- **`/context-diff`.** New slash command: the previous distinct measurement vs
  the current one (ctx total + per-category deltas, unchanged rows omitted).
  `state.json` persists a `previous` snapshot; an unchanged / mirror write
  inherits it, so the diff always spans two different observations. Main
  session only, cache + `state.json` only (no RPC), delivered under the
  `<context-diff>` tag with `resume:true` like the other commands.

## 1.5.2 — 2026-10-21

Maintenance release: no runtime behavior change. It aligns with opencode 2.1.2.

## 1.5.1 — 2026-10-19

- **Compaction now handled by the real `compaction` hook.** opencode dispatches
  a `compaction` hook at the start of a compaction request with the same
  pre-compaction payload as the `context` hook. The plugin registers it and
  persists the *true* pre-compaction breakdown at that moment — previously the
  trailing `session.compacted` event re-persisted whatever the last model
  request had left behind. The event is kept as a fallback (hosts/paths where
  the hook does not fire), and a no-op compaction ("Nothing to compact yet")
  writes no stale entry. Same `(stale — compacted)` UX, more accurate numbers.

## 1.5.0 — 2026-10-16

Highlights: two new context-health signals — the **provider-reported prompt
cache** (exact) and a **waste detector** for redundant tool output already in
the context.

- **Prompt cache (provider-reported)**: `session.step.ended` carries
  `tokens.cache.{read,write}` — the provider's EXACT prompt-cache figures. Shown
  as `prompt cache read=X (Y% of input) · write=Z` in `/context-breakdown`
  (a `### Prompt cache` section), `/context`, the `./cx` panel and the live log.
  It is a **subset of `input`**, so it is deliberately **not** added to the
  category sum (no double-count). `n/a` when the provider reports nothing;
  persisted as `cacheRead`/`cacheWrite` and inherited by mirror writes (a
  non-measuring write cannot drop them).
- **Waste detector**: finds tool output already in the context that is redundant
  — the **same target** invoked repeatedly (the same file read twice, the same
  URL fetched again) or **byte-identical output**. Reported as a `### Potential
  reclaim (redundant tool output)` section in `/context-breakdown` (top findings
  with tool + target) plus a `reclaim ~X redundant tool output (N dup)` panel/log
  line. The number is the non-largest member of each duplicate group — an honest
  *"N copies are in context; trimming/compaction could reclaim ~X"*, never "the
  model wasted effort". Findings are **path-free** in the persisted/exported
  form; the estimate is computed on both the hook and the fallback path.
- Legacy `state.json` entries (without the new fields) behave exactly as before.

## 1.4.1 — 2026-10-14

Highlights: the `toolOut` category is now split **by tool name**, and a
`(stale — compacted)` marker tells you when the numbers predate a compaction.

- **Tool results by tool**: `/context-breakdown` (a `### Tool results by tool
  (main)` section) and the `./cx` panel (`tool results by tool` line) split the
  `toolOut` column by tool name (`webfetch`, `read`, `bash`, …) — top-N with a
  `+N more` tail. Aggregated on both the hook and the fallback path from each
  tool part's `name`; names are sanitised and the map is bounded (overflow folds
  into `other tools`). Persisted as `toolOutByTool` in `state.json`.
- **Compaction staleness marker**: opencode's compaction fires no `context`
  hook, so `/context` right after `/compact` used to show stale pre-compaction
  numbers with no hint. Such an entry is now flagged (`compactStale`) and every
  surface (sidebar, panel, `/context`, `/context-breakdown`) shows
  `(stale — compacted)` until the next model request refreshes the breakdown.
- Legacy `state.json` entries (no new fields) behave exactly as before.

## 1.4.0 — 2026-10-13

Highlights: a new **toolOut** category names what used to drown in `other` —
tool results (webfetch pages, file reads, subagent reports) are now measured
separately instead of hiding in the residual bucket.

- New category **toolOut** (tool results). `other` was the residual of every
  uncounted input — in practice dominated by tool outputs (a webfetch-heavy
  session showed ~300k of unexplained "other"). Results are now estimated from
  the context payload (`text` / `json` / `error` / `content` parts) and in the
  fallback path (persisted `state.content`); `other` shrinks to genuinely
  uncounted input (images/media, unknown part types). Legacy `state.json`
  entries without the field normalise to 0.
- `/context`, `/context-breakdown`, the log and the sidebar carry the new
  category (`out` column / line); the panel's contributors note is reworded
  (contributors attribute outputs per tool call, `toolOut` only totals them).
- The npm `description` and `keywords` now describe the current feature set
  (panel, cost, picker) instead of the original "log file + sidebar".
- `/context` and `/context-breakdown` instructions are tag-delimited
  (`<context-summary>` / `<context-breakdown>`): models sometimes echoed the
  instruction line itself into the reply; the tags give an unambiguous payload
  boundary. The human-readable log receives the body only, without the
  instruction block.
- `state.json` hygiene: entries untouched for 30 days are pruned on the next
  write (deleted / abandoned sessions used to linger until the LRU cap).
  Resuming a month-old session re-derives its inherited fields once and
  self-heals on the next event.
- Tested against opencode **2.0.28** (OpenTUI catalog `0.5.17`).

## 1.3.0 — 2026-10-09

Highlights: per-session cost in `/cx` (family-aggregated for the main session),
a searchable family-session picker, and `/cx` reachable from subagent session
views.

- `/cx` panel: new **cost** column (upstream #45417). The main session shows
  the family-aggregated spend, each subagent its own; `-` when the host has no
  cost for a session.
- New panel key `s` — a searchable picker over all family sessions
  (title / model / cost / running marker). `Enter` navigates: root sessions
  focus their tab, subagent sessions switch the route.
- `/cx` now works from **subagent session views**: those views have no prompt
  input, so the command is also in the command palette and bound to
  `<leader>c` (ctrl+x, then c) and `f4`. The panel family is rooted at the
  topmost ancestor, so the whole family is shown, not just the child subtree.
- OpenTUI pinned `0.5.17`; tested against opencode **2.0.26**.

## 1.2.2 — 2026-10-08

- Maintenance release: internal restructuring and test-hardening only. No
  user-facing change.

## 1.2.1 — 2026-10-08

- The panel / percentage denominator now equals **opencode's compaction
  ceiling** (v2.0.23+ `calculateCeiling`: window = `limit.input ||
  limit.context`; reserve = max(10% of the window, 16k when the window is at
  least 32k)) — percentages read as "% to compaction", not "% of the raw
  window" (upstream #51271).
- `state.json`: new `reserve` field; the panel and `/context` show
  `compact at X (N reserve)`.
- OpenTUI pinned `0.5.16`.

## 1.2.0 — 2026-10-04

- New: **zero-LLM `/cx` session panel** — a family table (role / model /
  ctx% / updated) for the current session and all subagent descendants, plus a
  `largest contributors (measured)` section computed from the in-process
  message list (per tool call, with message clock times and bounded previews).
- Redacted export (`e`): no message text, no full session ids, no tool output
  content — written under `%TEMP%/opencode-context-indicator/exports/`.
- Keys: `esc` closes, `r` refreshes, `e` exports.

## 1.1.6 — 2026-10-04

- OpenTUI pinned `0.5.14` (opencode 2.0.21+), optional-peer floor aligned.
- Internal split into modules (no behavior change).

## 1.1.5 — 2026-10-02

- Security hardening: sanitized table metadata, validated `state.json`
  (prototype-poisoning keys dropped), ownership-safe state lock, tmp hygiene.

## 1.1.4 — 2026-10-02

- Fixed a stray `opencode/process` import in the TUI entry (bare `opencode/*`
  specifiers are not bridged at runtime).

## 1.1.3 — 2026-10-01

- Stable context denominator across plugin instances: a transient
  `ctx.model.list()` miss falls back to the shared snapshot instead of
  clobbering persisted windows.

## 1.1.2 — 2026-10-01

- Graceful sidebar/panel disable on npm installs (upstream #33884: `node_modules`
  plugins skip the host Solid transform, so slots would freeze) — a single hint
  is logged instead; `@opentui/solid` is shipped pinned; `file://` install docs.

## 1.1.1 — 2026-10-01

- Fixed `Cannot find package 'react'` when loaded from the npm cache: the
  `@jsxImportSource @opentui/solid` pragma must be the file's first line.

## 1.1.0 — 2026-10-01

- New: `/context` (compact summary) and `/context-breakdown` (full table, main
  + all subagent sessions) slash commands.
- Stable per-model window limits; strict subagent discovery.

## 1.0.0 — 2026-09-30

- Initial release: dual V1/V2 plugin, real-time context indicator, per-category
  token breakdown (system / tool schemas / user / assistant / reasoning / tool
  args / residual), TUI sidebar.
