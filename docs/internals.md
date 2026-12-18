# Internals and host notes

Background for the behaviours summarized in the [README](../README.md). This
file is shipped in the package as documentation; it is not required reading for
using the plugin.

## `/context-diff` delivery (`resume`)

`ctx.session.synthetic({ sessionID, text, description, resume })` durably
*admits* the message to the session **inbox**; the `resume` flag only gates
whether the session is woken (opencode `Session.synthetic`:
`if (resume !== false) wake(session)`):

| `resume` | Effect |
| --- | --- |
| `false` | durable inbox notice; **no** LLM request; session context unchanged. A synthetic message is rendered as a compact **Notice chip** whose label is `description ?? text` (the client row-builder maps `synthetic` to Notice) - so the chip shows the description, **not** the table. |
| `true` | the same inbox item **plus** a wake -> a real agent turn runs. The model sees the payload as input and its answer is a **normal assistant message**, rendered in full. |

The command uses `resume:true` with the payload wrapped in an explicit
`<context-diff>` tag, data first and one trailing "reply with only the content
above" line. A real agent turn runs and the model renders the tagged content as
a normal assistant message - the only way the content is visible in the Desktop
(the chip only shows `description`).

**Historical E2E note (Desktop 2.0.19, local model `llama3.2:latest`, `build`
agent).** `resume:true` behaved as designed: the synthetic item was drained into
`/message` and a turn ran; the assistant message contained the payload verbatim
(the trailing `_..._` note line was dropped by the model). Because `resume:true`
runs a **real agent turn with tools**, the model may additionally emit tool
calls - in the E2E it attempted one stray `edit` (harmless: the path did not
exist). Treat `/context-diff` as *"ask the agent to show the numbers"*, not as a
pure UI action.

**Failure path.** If `ctx.session.synthetic` throws, the command logs an
actionable error and the payload is preserved in `context-breakdown.log` (the
final-summaries section) while the plugin instance lives - there is no other
delivery channel in this runtime (no `noReply`/`prompt` option exists).

**Instruction echo.** Delivery is an agent turn: the model renders the payload,
and with the previous instruction wording it occasionally echoed the
instruction line itself. The instruction now delimits the payload with an
explicit `<context-diff>` tag, data first, and one short "reply with only the
content above" line last - an unambiguous payload boundary instead of a leading
"reproduce exactly" phrasing. The tail is a single clause on purpose (the
earlier four-clause version gave the model more text to paraphrase back), and a
unit check keeps it tag-free, single-line and at most 60 characters. Residual
risk: a model may still add light commentary or include the tag itself. Removing
the echo entirely would need a no-turn render channel, which this host does not
have: a `resume:false` notice renders only the `description` chip, not the
table.

## Family collection

The family collection shared by the Desktop panel RPC and the unit harness
discovers subagents by walking the **parentID chain persisted in `state.json`**
(breadth-first from the current session, every level - subagents of subagents
included). `state.json` is the only source: each entry is keyed by its own
`sessionID` and carries the `parentID` recorded when it was written, so the
chain is root-consistent and entries of *other* sessions are unreachable. A
`seen` set guards against cycles and double-listing. Subagents that already
finished stay listed while their `state.json` entry exists.

**Phantom sessions are hidden.** A session registered via `session.created`
but with no served step (no tokens in any category, `ctx = 0`, `input = 0`) -
e.g. an E2E/test registration or an agent ping without a turn - is skipped.
Traversal still descends through such a node so real grandchildren behind it are
found. The footer's `N subagent session(s)` counts only non-phantom rows.

**Budget and provenance.** Collection is parallel (root + all descendants) under
a single wall-clock deadline of 3.5 s, with each per-session live lookup capped
at 3 s - so a collection takes roughly the per-session cap (not the sum), rather
than N x 3 s for N subagents. Per session the data is resolved as: live
breakdown cache -> `state.json` snapshot -> a bounded `session.context()`
fallback. A session left with no category data (no cache/snapshot and the
fallback failed or ran out of budget) is tagged `no-data`; `ctx` / `model` /
`updatedAt` still come from `state.json` / the live lookup, while its category
cells stay `n/a`.

**Transient model-registry miss.** If the serving instance's `ctx.model.list()`
returns no usable limits (freshly loaded instance, provider not yet registered,
malformed payload), the window is recovered from the `state.json` snapshot
instead of degrading the `ctx` column to `?`; limits are also seeded from the
snapshot at startup, and the retry backs off (30 s -> 5 min, capped). A known
`usable`/`limit`/`agent` is never overwritten with `null` when another instance
rewrites the snapshot.

**Deleted sessions are dropped immediately.** A `session.deleted` event removes
the session's `state.json` entry - and every entry under it in the `parentID`
chain - instead of waiting for the 7-day tombstone prune, so the row leaves the
`/cx` picker and the Desktop panel at once. The removed IDs are remembered in a
bounded `TombstoneStore` (own 512-slot budget, 7-day TTL, refresh-on-re-add), so
a late idle/step write - or a child that was still running when its parent was
deleted - cannot recreate the row, while a tombstone can never pin a slot
forever or hide a live id indefinitely. A state lock that is busy at delete time
queues the removal for the next write instead of losing it. The 7-day tombstone
remains as the backstop for sessions that vanish without an event.

## V2 recursive family aggregation (B19)

The V2 `subagents` line in the log file and the `/cx` panel extends the BFS
discovery with **full recursive aggregation** and **per-child breakdown**:

**State-snapshot BFS.** `aggregateSubagentsV2` calls
`collectDescendantSessionIDs` (lib/state.js — shared with the Desktop panel
RPC) to enumerate the entire descendant tree from the `state.json` snapshot.
This finds sessions created before the current plugin instance loaded, so the
rollup is never incomplete just because of a cold start.

**Caps.** Discovery uses the same limits as the V1 walk:
- `MAX_SUBAGENT_DEPTH = 3` — entries at depth 4 are discovered but dropped;
- `MAX_SUBAGENT_SESSIONS = 64` — counted at discovery (`taken`), so a shared
  child counted twice (diamond pattern) still hits the cap once, matching the
  T47(c2) off-by-one boundary.
Both caps set `truncated` flags (`depth`, `count`, `dropped`) so the log line
prints `depths=N/N/N` and `+N truncated` honestly.

**Category aggregation.** For every descendant with a `state.json` entry,
`safeCategories(entry.categories)` is summed into the `family` bucket:
`user`, `assistant`, `reasoning`, `toolArgs`, `toolOut`, `system`,
`toolSchemas`, `other`. Hook-only fields (`system`, `toolSchemas`) are
`null` when the measuring instance never ran the hook; `null` coerces to `0`
in the sum.

**Per-child rows.** Only **direct children** (depth 1 from the root) get a
per-child row in the log. Each row shows: last-8-chars of the session ID,
`ctx=N` (or `no-data`), the context fill `%`, and the child's own category
split when the entry was measured. Rows are capped at 20 by default
(`MAX_FAMILY_ROWS`, overridable with `OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS`);
the total arithmetic (input/output/reasoning, family categories) sums **every
row regardless of display cap** — the house invariant from B1.

**Worst% over the whole family.** The `worst=` figure is computed over
every descendant at **any depth**, not just direct children. Ratios come from
`sessionTotals` (in-memory, for sessions this instance tracked) and from
`state.json` entries (for descendants tracked by other instances), so a
deep child that hit 99% of its limit is never missed.

**Combined total.** A `combined` line prints `in=N out=N r=N` where the
values are the root session's own `sessionTotals` plus the entire BFS total
— the complete cost of the whole family.

**Phantom sessions.** A session with `ctx = 0`, `input = 0` and all-zero
`categories` does not appear as a row and contributes `0` to every sum,
but traversal still descends through it so real grandchildren behind it are
found (same behaviour as `collectFamily` in lib/tui-data.js).

## Compaction ceiling

The denominator is the **opencode 2.x compaction ceiling**:

```
window  = limit.input && limit.context ? min(limit.input, limit.context)
                                       : limit.input || limit.context
reserve = max(floor(window * 0.15), window >= 2 * 16_000 ? 16_000 : 0)
ceiling = window - reserve
```

This mirrors `calculateCeiling()` in
`packages/core/src/session/compaction.ts`, whose `RESERVE_SHARE` is 0.15 in every
released host from 2.1.4 through 2.6.4 (the merged PR #51271 description
mentions 10%, but the shipped code kept 15%; the reply cap from that PR,
`OUTPUT_TOKEN_MAX = 256_000`, sizes the output and does not move the trigger.
The unreleased `v2` branch has a different share and drops the
`min(input, context)` cap; the plugin follows the release, not the branch).
`node test/drift-watch.mjs` parses the released tag's `compaction.ts` and
`model-request.ts` and fails when this formula changes, so the plugin cannot
silently drift between manual audits.

The compaction HOOK's own `context.model` is unreliable on hosts <= 2.4.5: the
compaction request could be stamped with a different model than the session
(upstream #68836, fixed in 2.4.6). Since the model selects the denominator, the
hook keeps a model/provider already learned from a real step/context measurement
and only adopts the hook's identity when nothing is known yet (a background
compaction job or `oc run "/compact"` that ran no step, where it is the best
available signal). See `onV2Compaction` in `lib/v2.js`.

A `compaction.buffer` configured in opencode itself (a token count or, since
2.2.5, a percentage such as `"20%"`) **is** honoured: the plugin API exposes no
config object, so the plugin reads the user's own `opencode.jsonc` /
`opencode.json` from `~/.config/opencode` (or `$XDG_CONFIG_HOME`) and from the
project directory, project winning over global. A percentage is converted
exactly like core (`Math.round(window * pct / 100)`); a buffer that is **not
smaller than the window** is ignored, exactly like core, so it can never leave
zero room. `OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER` still overrides the
reserve for testing or custom setups (non-negative integer <= 1e9; invalid
values are silently ignored).

The lookup is per plugin instance (`ctx.location.directory`), so a process
hosting several locations never applies one project's buffer to another. One
caveat: the event stream is mirrored to every instance, so if two projects run
in one server process with **different** buffers, the last writer of a session's
state entry wins and that entry may briefly carry the other project's reserve.
Run separate servers when the buffers differ, or rely on the next request from
the owning instance to correct it.

## Compaction hook and the stale mark

opencode dispatches the `compaction` hook at the START of a compaction request
with the same pre-compaction payload the `context` hook sees, so the plugin
persists the true pre-compaction split and marks the entry `compactStale` until
the next model request re-measures it. The trailing `session.compacted` event is
only a fallback for the case where the hook could not persist (no armed mark
within 60 s).

The numbers to mark are the per-instance `lastKnown*` counters, which are filled
on `session.step.ended`. A process that **only** compacts never runs a step:
that is `oc run "/compact"` in its own process, and since **opencode 2.3.1** also
the background compaction that runs by default (`compaction.background: false`
turns it off). Such an instance therefore has empty counters; before 1.9.6 it
skipped the write and, if it exited before the trailing event, the compaction
left no trace at all. It now borrows `ctx`/`input`/`reasoning`/model/provider and
the prompt-cache figures from the session's persisted state entry. Nothing is
zeroed and no entry is invented: with no persisted entry either (a genuine no-op
compaction on a session that never measured), the hook still writes nothing.

Because the summary may now be produced in the background, the interval between
"compaction started" and "the next request re-measures" is longer than it used to
be. The plugin does not try to model that window: it keeps showing the
pre-compaction numbers with the stale marker instead of guessing the post-summary
size, and a background summary that is never used still costs tokens in the
host's own accounting.

## Distance to compaction and the tone thresholds (B20/B22, 2.1.1)

The pure helpers live in `lib/format.js`: `compactionLeftOf(ctx, usable)` returns
`{ left, pct }` — the tokens and the whole-percent share of the usable window
still LEFT before the compaction trigger — or `null` when the distance is not
computable (no usable window, negative or non-finite input); `left` clamps at 0
past the trigger. `compactionLeftLabel()` renders it as
`~46.0k to compaction (23%)`. Three surfaces print it: the `/cx` compact line
(`compact at 104.0k (20.0k reserve) - ~58.8k left (57%)` - the line's own
context makes the short "left" form unambiguous, and it keeps the row inside
panelLayout's 60-column grid), a muted
sidebar line between the categories and the `updated` line, and a Desktop
meta row after the `before compaction` block (the sidebar and the Desktop
render the full `to compaction` label). Every surface hides the row
entirely when the distance is not computable — no zero placeholder.

The composer capsule and the Desktop pill are anchored to the same trigger
instead of raw occupancy: the tone reads the LEFT share, warning at
`<= 25%` and danger at `<= 10%` (boundary inclusive; constants
`COMPACTION_WARN_LEFT_PERCENT` / `COMPACTION_DANGER_LEFT_PERCENT` in
`lib/tui-data.js`). The plugin VM cannot import that node module, so
`gui/init.js` mirrors the two numbers (`PILL_WARN_LEFT_PERCENT` /
`PILL_DANGER_LEFT_PERCENT`); the displayed percentage and the `(est)` marker
keep the used share, only the tone moved.

## Run-end persistence and the idle sweep (Round 15 / B10, 2.1.1)

Two host events finalize a run: `session.execution.succeeded` and
`session.idle`. Both used to persist the final state.json entry (cache trio,
lifetime fields, the FINAL summary note), so a run that emitted both wrote
twice. Since 2.1.1 the first run-end persists and marks the session in the
`runEndHandledCache` (`lib/cache.js`); a twin run-end within
`RUN_END_DEDUP_MS` (60 s) persists nothing and logs nothing. The mark clears on
`session.step.ended` and on `session.execution.started` (a new run re-arms the
persist) and expires with the window, so an idle mark older than 60 s still
persists. The mark gates only the write — the idle cache sweep below it runs on
EVERY `session.idle` regardless of the dedup gate.

Two re-armed run ends can also land in the SAME millisecond (a fast machine
plus the throttled state write between them). The log merge dedups summary
blocks by whole-block identity - the timestamped header IS the identity - so
byte-identical same-ms FINAL notes used to collapse and silently drop the
second run's summary (the intermittent T91/T92 flake). Since 2.1.3
`pushFinalSummary` stamps strictly monotonic per process: a note stamped at
or before the previous one advances by 1 ms, so distinct notes of one process
never collide (the cross-instance same-millisecond case remains an accepted
residual, not a regression), and cross-instance same-event duplicates stay
rejected by the on-disk claimOnce (T111 pins this at the log layer).

The idle sweep itself (clearing the per-session `lastKnown*` /
attribution / totals caches for the session and its descendants) is
background-aware since 2.1.1 (B10): the idle payload may name the subagents
STILL RUNNING in the background, and `clearChildSubagentTracking(rootID,
skipSet)` spares those children and their whole subtree — killing a parent's
caches must not sever a background child's attribution and roll-up totals.
An absent or empty payload keeps the full sweep, and `session.deleted` keeps
the full sweep even when it names background children (deletion kills the
subtree).

## The usage pill toggle (2.1.2)

The Desktop pill's visibility (issue #1) is a persisted GLOBAL store: the
manifest declares it (`[[stores]]` name `pill`, the `server-write` capability)
and `gui/init.js` opens it as `Store.Value("pill", { visible: true })`. The
host loads declared global stores BEFORE setup and keeps them in its Storage,
so the choice survives a Desktop restart. The pill is always REGISTERED; its
`show()` reads `pillStore.Get().visible` on every call and returns `undefined`
while hidden or while the pill's measured session differs from the composer's
(`pillSlot.sessionID !== props.sessionId`), and the same visibility drives the
5 s poll through `applyPillVisibility()`: hidden -> `stopPillPoll()` and the
label slot cleared; shown again -> an immediate refresh plus a fresh timer.
One action (`togglePill`) computes the next state, writes it with
`pillStore.Set({ visible: next })` and re-applies the visibility with the
PRE-COMPUTED value (`applyPillVisibility(next)`) - the poll lifecycle never
depends on reading the store back right after writing it (the VM applies
writes immediately; a read-back after a write is not part of the documented
contract). Two entries wrap the action lazily (`run: () => togglePill()`) and
the window stops both polls through `ctx.Disposing.Connect`. The + menu
item ("Usage pill"), the `/pill` slash command ("Toggle usage pill") and the
pill's own click popover all run it - the popover is a `renderMenu` ui tree
whose toggle button binds `onPress: () => togglePill()` (the 2.6.3 runtime
never builds a popover from the types' `rows` field - binary-verified; gate
(h) drives the tree and T102 pins all three lazy bindings). The SDK's + menu
item has no checkmark field, so the current state
rides in the item's muted `detail()` string ("Shown"/"Hidden"). The TUI is
untouched: the composer capsule keeps rendering per data, as in 2.1.1. Moving
the pill is not supported - its position is fixed by the host's composer pill
region, which exposes no alignment API.

## The media category (2.1.3)

A session with image or file attachments used to show a huge, unexplained
`other` row. The reason is structural: the char heuristic prices TEXT only
(`toolResultChars` and the user-part loop deliberately skip media parts), while
the model consumes an image as provider-priced media tokens. All of that spend
landed in the residual, with nothing to explain the number. **2.1.3** makes the
plugin DETECT media and give the residual a real home - never token-estimate
it.

Detection lives in the pure `mediaOf(context)` walk (lib/v2.js, exported for
the harness). A part counts as a media item when its `type` is `media` - the
real `@opencode/ai` `MediaPart`, `{type:"media", media:{source:{type:"base64"|
"bytes"|"url"|"ref"}}}` - or one of the legacy/synthetic kinds `file` /
`image` / `audio` / `video`, or when a `url`/`uri` string carries a `data:`
scheme (hosts that inline images in non-media parts exist in the wild), or
when it is a tool-result `content` file item (`{type:"file"}`) -
`toolResultChars` skips those as URI references, so their tokens are residual
too. Bytes come from `media.source`: `base64` -> `floor(len * 3/4)` over the
ASCII-whitespace-stripped `data`; `bytes` -> `byteLength` (or the same 3/4
math when the JSON-encoded `data` is a base64 string); `url` / `ref` ->
item only, 0 bytes (never fetched). Legacy `data:...;base64,` URLs use the
same math with the header stripped, and a data URL without a base64 marker
fails open to 0. The walk is capped (4096 items), reads only the fields it
knows, skips malformed shapes and never throws - the hook cannot fail because
of a poisoned message list.

The counters ride the breakdown as `mediaItems` / `mediaBytes`. They are
per-MEASUREMENT metadata, exactly like the categories they annotate:
`writeStateFile` persists them as an OPTIONAL `media: {items, bytes}` field on
the entry, and only when `items > 0`. The field follows the same owner as the
numbers it describes: a breakdown that owns the categories owns the media, and
an unmeasured same-model write that INHERITS the categories inherits the media
with them (dropping it would drop the media row to 0 while the media-inflated
residual stayed on screen); a model-rotation write drops it, so a borrowed
entry never acquires foreign media. A snapshot borrowed by another instance
carries both together via `stateEntryToBreakdown`, so the label stays honest.
Legacy entries and media-free sessions have no `media` field at all, and every
reader treats missing / null / malformed as "no media" (`safeMedia` - the ONE
sanitiser for the field, items clamped to the detector cap, bytes to a sane
magnitude).

Display is one PARTITION (2.1.3 owner rework) applied everywhere: `media` is a
TRUE 9th category and `media` + `other` split the SAME residual
(`input - sum of the 7 text categories`). When the measurement detected media
items, the whole residual is attributed to the `media` cell and `other` reads
0; without detections `media` reads 0 and `other` keeps the residual
byte-identically to the pre-2.1.3 wording. `breakdownCategories` derives the
split for the live/derived shapes, `writeStateFile` persists both cells (the
9-key categories object; legacy entries without the media cell read 0), and
the B25 calibration line sums BOTH residual rows - the partition moves the
residual between two cells without changing the total, so `table == exact`
still holds by construction. The media NUMBER is residual-derived: it includes
the estimation error and is never a provider-exact media figure - the
annotation keeps saying the tokens are priced provider-side. The surfaces:
the live breakdown log prints BOTH rows in a media session
(`media 600 (3 items, ~1.2 MB) (= input - sum of text estimates; media tokens
are priced provider-side)` and a plain `other 0`), the TUI sidebar renders a
fixed `media` row plus a muted detail line and keeps the `other` row
(`mediaRowOf` in lib/tui-data.js, recomputed inside the Solid getters so the
annotation follows the entry on the next poll), the `/context-diff` table
gains the `media` row plus a `media: N items` note (media is detected, not
token-estimated), and the Desktop panel shows `Media` as a full category
member - a bars row, a donut segment (a zero value renders no arc) and a
legend entry that lists `Media 0`. The byte figure is omitted everywhere when
nothing was measurable (remote URIs only), and the `~` marks it as an
approximation.

On the wire the categories carry the new `media` cell (REQUIRED - it is part
of the fixed 9-key category object the 2.1.3 server always flattens; the
panel coerces a missing cell to 0 at render time, so an older server's rows
render a plain 0 media row instead of NaN) and the metadata is
flattened to `mediaItems` / `mediaBytes`, which stay OPTIONAL RPC keys (the
T30 three-way gate pins builder/schema/optional set). That optional rule is
about the METADATA keys: a newer window talking to an older server must keep
the whole ROW valid - a hard-required METADATA key would make the panel
reject the row instead of just printing a plain 0 media row. The category
cell itself needs no such tolerance: the render coercion covers it.
`humanBytes` / `mediaDetail` / `mediaRow` live in lib/format.js (pure,
dependency-free) so the GUI bundle, the TUI and the harness share one
implementation.

## Why npm installs stay live

OpenCode skips its Solid/JSX transform for any file inside a `node_modules`
directory (upstream `anomalyco/opencode#33884`), so a JSX-built slot mounted from
an npm install rendered once and then froze on "no data yet". Since **1.8.0** the
package ships **no JSX syntax**. The single file that uses the runtime
`jsx()` helper is `lib/tui-h.ts`; because it has no JSX syntax, the host leaves
its literal `@opentui/solid/jsx-runtime` import alone and rewrites it to its own
in-process module. The package declares **no runtime dependencies**, so nothing
is installed next to it and there is no second Solid/OpenTUI instance to fight
with.

`test/prepublish.mjs` gate (b) rejects any `.tsx`/`.jsx` in the TUI surface, any
`@jsx*` pragma and any import outside the host-bridgeable allowlist; gate (c)
walks the real import graph and fails if a host-bridged module is a production
dependency. `test/e2e-tui.mjs` Check C packs the tarball, extracts it into a
throwaway `node_modules/opencode-context-indicator`, boots an isolated
`--standalone` TUI from there and asserts that a getter-driven probe node
actually re-renders.

## Desktop RPC contract

A Desktop window runs in the plugin VM with no filesystem access, so the
server part registers an **RPC contract** (`lib/rpc.js`, id
`context-indicator`, method `family`) that answers with the root session plus
every descendant; the GUI calls it through the host's `Server.RpcAsync`
channel and the contract is published as the `./rpc` export. Only the
row KEYS are pinned (a literal list, enforced by gate T30); the output schemas
set `additionalProperties: true` so a newer server adding a field cannot make an
older window fail validation, and a freshly added key stays optional on the wire
(`startedAt`, `depth`, `lifetime`, `lifetimeCost`, `est` and the 2.1.3
`mediaItems`/`mediaBytes` today) so a new window keeps working against an older
server. The one 2.1.3 exception is the `media` CATEGORY cell: it joins the
fixed 9-key category object (required, always flattened by a 2.1.3 server),
and the panel coerces an absent cell to 0 at render time - the old-server
tolerance lives in the render, not in the schema.

The panel **polls** every 1.5 s (the pill every 5 s) instead of subscribing to
events: the contract stays one method, a poll costs no provider call (the server
answers from `state.json` plus its in-memory caches once the session has been
measured; a session this instance never observed live costs at most one
`session.get()` per instance, not per poll), and polling recovers by itself when
the desktop app's background server restarts.

The result carries `rows` plus `maxRows` — the effective visible-row cap (the
env override is read server-side, where `process.env` exists; the window has no
`process`). Since 2.1.4 it also carries `cross` — the additive optional
**cross-session aggregate** (upstream request #58024): `sessions` (distinct
measured sessions in the whole snapshot, all roots, not just the open family),
`inputTokens` (their summed full-prompt input), `cacheInputTokens`/`hitRate`
(the persisted pair anchors and the rate, computed over the pair-VALID
sessions only) and `lifetimeTokens` (the cumulative usage totals). The
always-computable fields are required inside `cross`; a figure that cannot be
computed honestly (no valid cache pair, no lifetime reported by any entry) is
OMITTED rather than flattened to 0 - the panel renders `hit n/a` / `lifetime
not reported`, never a fake percentage. The aggregate rides every `family`
answer including the empty early-returns, so a fresh session showing "No
measurement yet" still gets the `All sessions` line; an older server omits the
field and the panel hides the line. The window splits `rows` with that cap and offers **Show N more**
(adds one cap-sized page per click), **Show all** (an explicit huge limit) and
**Collapse** (back to one page), so hidden rows are reachable instead of a dead
`+N more` line. Every row already carries the nine categories, so the panel
renders a compact per-subagent category line and a summed `Family cats` line
(descendants only, matching `/cx`) without touching the wire; clicking a row calls
`ctx.tabs.open({ server, id }, { focus: true })` to show that session. The panel
also indents each row by its depth (root 0, direct child 1, grandchild 2) so the
flat descendant list reads as a tree. Depth prefers the server's resolved `depth`
and only falls back to `familyDepth()` against an older server. Tree order is
depth-first pre-order over `parentID` (siblings in the server's input order,
cycle-safe, the input array not mutated), so each parent is immediately followed
by its subtree and a collapsed branch always hides the rows rendered under it;
the server's BFS order interleaved levels and left a visible caret whose
descendants sat past the cap. The sort control cycles
`tree / by size / by start / by last reply` via `sortFamilyRows()` (unknown
`startedAt`/`updatedAt` sort last); the rings view renders the start/last keys
too, so all four sorts work in both views. The bars view keeps the depth
indent; the rings view lays the cards out in an auto-fill grid (`minmax(200px,
1fr)`, so 3-4 per row on a wide panel) and drops the indent - depth stays
readable via the printed `under <parent>` label (bars keeps the indent and
the `L2`/`L3` badge), and a collapsed parent still removes its descendants
from the rendered list. A rings card keeps the
ring, then the agent name + window share, the model on its own wrapping line,
a printed `under <parent>` link for depth >= 2, and the two times stacked as
one-letter `s`/`l` labels, each as `MM-DD HH:MM:SS` (the date is included, so a
session from another day is distinguishable; the title carries the full
`YYYY-MM-DD`); the full stamp fits a narrow track. Clicking that link scrolls to
the parent's card by id and flashes it briefly; if the parent sits past the
current page cap (a non-tree sort can place a child before its parent) the
same click lifts the cap to "show all" and retries on the next frame. It
never opens a session. Because a grid packs several
cards per visual row, the rings view multiplies the family cap by three
(`ringsPageFactor`) - three cap-sized pages up front, the same page size for
`Show N more` - so deep families are not stacked behind the first page.

**Phantom intermediates are resolved server-side.** The family walk descends
THROUGH a phantom session (one registered but never measured, so it is not
emitted as a row): a measured grandchild therefore arrives with
`parentID = <phantom>`, which is not in the row set. `resolveFamilyTree()` (in
`lib/format.js`, called by `collectFamilyReports`) re-parents each measured row to
its nearest MEASURED ancestor present in the rows and records the TRUE `depth`
(phantom hops counted), so the tree nests it correctly and collapsing the real
ancestor hides it. `depth` is a new **optional** RPC row key (an older server
does not emit it); the wire `parentID` is the resolved nearest measured ancestor.

Each row that owns descendants gets a caret (**▾ / ▸**) that collapses its
branch, and the `SUBAGENTS (N)` heading has one for the root so the whole list can
be collapsed at once: `familyVisibility()` removes the hidden descendants BEFORE
the split and the sort, so a collapsed branch disappears in every sort mode while
the toggled row and the root stay visible (the check runs over the full `rows()`
array, never the rendered page). The poll/reset effect is keyed on
`props.session.key` (via `on`), not the `MountedSession` object: the host replaces
that object with the same key on route/move/tab-known, and re-running the effect
would tear down the poll and clear collapse/pagination. A row whose subtree holds more than one session also shows
`family <ctx> · N sessions` — the summed `ctx` of that session and everything
below it (`subtreeTotals()`), self-inclusive and cycle-safe, since each subagent
has its own window. Rows keep a stable identity across the 1.5 s poll
(`reconcileRows()` reuses the previous object when every field is equal, and the
previous array when nothing changed), so a 100+ row family is not torn down and
rebuilt on every poll.

The TUI panel reads the env directly and prints `[s: all sessions]` next to its
tail (the `s` picker is uncapped).

Since 2.2.0 the GUI part is a **Psychoscript plugin** (backlog OI-2 done): the
host loads it from a manifest - `gui/plugin.toml` (id `context-indicator`,
contract `1.20`, `server-write` capability, one declared `pill` store) plus the
plain CommonJS entry `gui/init.js` and its local `./` port copies of
`lib/format.js`, `lib/name-color.js` and `lib/category-color.js` (`lib/*.js`
are ESM and cannot be `require()`d inside the VM). The VM binds `require()` to
the allowlisted host modules (`@opencode/plugin`, `@opencode/ui`,
`@rune/signal`) and plugin-local `./` files only - no Node built-ins, no
renderer libraries - and gives a window no filesystem access, which is why the
server part exposes the RPC contract instead. There is no build step: what
ships is what the VM parses. The publish gate enforces the format - (g)
validates the manifest against the shipped `plugin.schema.json` (version equal
to `package.json`'s, contract pinned, CJS-only sources, the require allowlist,
`ROW_PROPERTIES` == `DESKTOP_ROW_KEYS`) and (h) runs `setup()` against a fake
window context (see the README gate table). The typecheck (`tsconfig.gui.json`)
uses the authoring config shipped with `@opencode/plugin` (`checkJs` over
`gui/*.js`); the legacy vendored preset/types (`types/legacy-gui/`,
`vite.gui.config.mjs`) are gone.

Host compatibility by plugin release (published releases; the local
2.1.5-2.1.25 dev train was never published and folded into 2.2.0):

| Plugin release | Desktop GUI | Server + TUI |
| --- | --- | --- |
| 2.2.0+ | Psychoscript manifest (contract 1.20): Desktop 2.6.0-2.6.4 (1.20/1.21/1.22 hosts, a newer minor only warns). Dead on Desktop < 2.6.0 - no Psychoscript loader (upstream #70889); only the GUI is lost there. | host >= 2.0.16 (server) / >= 2.2.3 (TUI); verified through 2.6.4 / OpenTUI 0.9.18 |
| <= 2.1.4 | Prebuilt Electron bundle: Desktop <= 2.5.x. Dead on Desktop 2.6.0+ - the host refuses the bundle (loader warnings, no surfaces). | the same minimums, unaffected by the GUI cutoff |
| 1.x | no Desktop GUI part | V1 >= 1.18.29; the TUI surfaces (plugin >= 1.8.0) need the matching OpenTUI generation |

## `state.json` fields

Every entry carries: `sessionID`, `parentID`, `role`, `agent`, `model`,
`providerID`, `ctx`, `input`, `usable` (compaction ceiling), `reserve` (tokens
reserved for compaction), `limit` (context window), `reasoning`,
`categories{user,assistant,reasoning,toolArgs,toolOut,system,toolSchemas,media,other}`
(the 9 canonical cells; `media` + `other` partition the residual - see
"The media category (2.1.3)" above; legacy entries without the `media` cell
read 0),
`media{items,bytes}` (2.1.3: OPTIONAL, written only when the measurement that
owns the categories detected media parts; inherited by an unmeasured same-model
write alongside the categories it annotates, dropped when the model rotates -
see "The media category (2.1.3)" above),
`source` (provenance: `context-hook` / `compaction-hook` (V2) / `transform` /
`system-transform` (V1) / `client-context` / `snapshot` - any hook-family source
wins, a fallback never overwrites it), `est` (B17: `true` while `ctx`/`input` are
a char estimate written by the context hook before the first completed step - the
lowest tier: an est write never overwrites a non-est entry, never rotates the
`/context-diff` baseline, and the first provider-exact write clears it; every
surface prints `(est)`), `toolOutByTool` (per-tool repeated-output
estimate), `reclaim` (duplicate tool output, bounded), `cacheRead`/`cacheWrite`
(provider-reported prompt-cache tokens; the B21 hit rate is `cacheRead / input` —
the plugin normalises the host's WIRE `tokens` to the full prompt first
(`input = nonCached + cacheRead + cacheWrite`; the wire `tokens.input` is
non-cached only per the 2.4.5 `TokenUsage.Info` contract), so the cache fields
are never re-added to the denominator; the entry also carries `cacheInput`, the
full prompt the pair was measured against, and the rate prints only when
`cacheInput === input` — a provider that went silent, a summary pair against a
newer input and legacy entries without the figure all render `n/a`; `n/a` also
when the provider reports no figures or nothing was measured),
`compactedAt`/`compactStale`, `previous`
(previous distinct measurement for `/context-diff`), `preCompaction`, `updatedAt`,
`lifetimeTokens`/`lifetimeCost` (the session's CUMULATIVE token spend and cost -
see "Lifetime totals" below), `lifetimeAt` (when that total was last updated),
`startedAt` (host session creation when a live `session.get` saw it; never moved
once set) and `firstSeenAt` (the first write this plugin made for the session -
the durable fallback for `startedAt`). Neither sort key is clobbered with null by
a later write.

### Lifetime totals (does not reset on compaction)

`ctx` is the CURRENT window fill: a compaction legitimately drops it. A user
asking "how many tokens did this session burn in total" needs a different
number - the cumulative volume the provider processed over the session's whole
lifetime. The host already tracks it: the `session.usage.updated` event carries
the session's running totals (`tokens{input,output,reasoning,cache{read,write}}
+ cost`), cumulative and monotonic, NOT a per-step delta (`session.usage.recorded`
is the per-call durable record; `updated` is the live aggregate). The V2 handler
folds it into `lifetimeTokens = input + output + reasoning + cache.read +
cache.write`, the same "all tokens" figure the host's own usage display uses.

Persistence contract in `writeStateFile`:

- the host figures are ABSOLUTE, so a write that carries no lifetime (a
  step/idle/mirror write) INHERITS the persisted value - it is never clobbered
  with null/0;
- when both a live and a persisted value exist the **max** wins, so an
  out-of-order or duplicated mirror write can never move the total backwards;
- a lifetime-only row (usage reported before the window fill was measured) is
  NOT a phantom: `isEmptyStateEntry` / `isEmptyEntry` / `hasMeasurement` count it
  as a measurement.

The family total is `sumLifetime(rows)` (root + every descendant, including
subagents of subagents): the `/cx` panel prints a `lifetime ... across N` line
plus a `lifetime never resets on compaction (unlike ctx)` hint (kept inside the
60-column panel budget), the Desktop panel a `Lifetime` row plus the root's own figure in
the header meta, and `subtreeTotals` carries `lifetime`/`ownLifetime` per
subtree. Each session keeps its own cumulative total; summing them is the whole
family's spend.

### Live `/cx` estimate for unmeasured sessions

When `/cx` opens on a session with no `state.json` entry (not measured this
run, or evicted by the bounded retention: `STATE_MAX_ENTRIES` 10240 / 20 MB),
the panel does not stop at `no data yet`. It reuses the in-process message
measurement (`measureContributors`), aggregates it with
`sumContributorKinds` (lib/contributors.js) into the same buckets the server
prints, and renders a `live ~N tokens / M msgs` total plus a best-effort
percentage against the biggest usable window of the same model found among the
measured entries (marked `est`). The `system` / `toolSchemas` buckets stay
empty until the first measured request, because they are not in the message
list. Pure and unit-tested (T80a). The bounded retention is our own constant,
not an opencode limit.

Both readers (the TUI `readSnapshot` and the Desktop `readStateSnapshot`) cache
the parsed file by `statSync` `mtimeMs`/`size` and re-parse only when it changes
(another instance's write bumps both), so the once-per-second poll does not
re-parse a large unchanged file; each call still returns a fresh shallow copy so
callers keep a new reference per tick. The copy shares the nested entry objects
(they stay read-only); the parsed tree is held in memory until the next write
replaces it - bounded by the 20 MB cap and cheaper than re-parsing every tick.

### Breakdown-log calibration and deep link (B25/B24, 2.0.6)

Two derived lines in the live breakdown output (both computed in
`buildLiveLinesV2` — the log file and the final/compacted summaries; NOT the
`/cx` panel, whose width budget cannot fit a `ses_` id; nothing new persisted):

- `calibration table=... exact=... (ok | table +N.N%)` — does the printed table
  add up to the provider-exact INPUT figure (the same `input=` the header
  prints)? The sum of every category line INCLUDING the residual `other` vs
  `effInput`; on a live measurement the residual is derived from the input, so
  the line prints `(ok)` by construction — its value is catching a stale or
  persisted breakdown whose residual belongs to a different request's input
  (and any mis-summing regression). Not a per-category accuracy claim —
  providers never report per-category tokens. Hidden without a breakdown.
- `open opencode://session/<id>` — the host deep link (2.4.x, handled by the
  Desktop app) for the session the snapshot describes. Works cross-server (a
  different location's server), which `ctx.tabs.open` (same server, the
  Desktop row click) cannot do.

### `preCompaction` field (B9)

The context snapshot captured immediately before the most recent compaction,
so every surface can show "before compaction: X (Y%)" alongside the current
numbers. The field lives INSIDE the session entry and rotates away with family
eviction (it is not a standalone row): that is intentional — the entry is the
natural scope, and a family eviction is a user-visible signal anyway.

Shape:
```json
{
  "preCompaction": {
    "ctx": 12000,
    "input": 11500,
    "reasoning": 200,
    "categories": { "user": 3000, "assistant": 5000, "reasoning": 200,
                    "toolArgs": 900, "toolOut": 1500, "system": 800,
                    "toolSchemas": 400, "media": 0, "other": 200 },
    "cacheRead": null,
    "cacheWrite": null,
    "cacheInput": null,
    "denom": 500000,
    "capturedAt": "2026-11-30T12:00:00.000Z",
    "source": "compaction-hook"
  }
}
```

`denom` is the usable window AT CAPTURE TIME (the percentage denominator);
legacy entries without it fall back to the current window, and the pair
(`ctx`, `denom`) is snapshotted together so a later model switch cannot
re-base the percentage. A model switch drops a foreign `preCompaction` (the
same rule categories follow). The cache trio follows the same
togetherness rule as the top-level entry: `cacheRead`/`cacheWrite` always
travel with `cacheInput` (the full prompt they were measured against), in
every snapshot shape (hook, event fallback, persisted borrow) and in the
redacted export.

`categories` (B12) is the pre-compaction category split, so `/cx` can show what
filled the window at the moment it was compacted. The primary hook derives it
from the breakdown it just measured (`breakdownCategories(parts, input)`); the
`event-snapshot` fallback derives it from its own breakdown cache; the
`persisted-borrow` path copies the borrowed entry's `categories` (it belongs to
the borrowed `ctx`). It is absent on entries written before 2.0.5 and `null` when
no breakdown was available. It is an estimate like every category, but it
describes a past request, so `/cx` prints it as
`before compaction cats: s ... u ... (est)` under the `before compaction` line.

`source` distinguishes the capture path:
- `"compaction-hook"`: the compaction HOOK persisted the instance's own
  pre-compaction counters (the last measured context the UI was showing a
  moment ago). This is the PRIMARY path — every hook-handled compaction
  refreshes the snapshot.
- `"event-snapshot"`: the trailing `session.compacted` event fired on an
  instance that did not handle the hook (mirror / host gap); its own
  pre-compaction counters (mirrored `step.ended`) became the snapshot. A
  `ctx.session.context` read is never used here: by the time the event fires
  the request context already contains the compaction summary.
- `"persisted-borrow"`: no counters on this instance (e.g. a short-lived
  `oc run "/compact"` process, or the background compaction job), so the hook
  path itself borrowed the numbers from the session's existing state entry;
  the trailing event can borrow the same way. `ctx` and `denom` always come
  from that one entry (never the current window), and nothing is zeroed or
  invented. The borrowed `ctx` is the entry's last measured context, so its
  denominator is the entry's OWN `usable` (the window when that context was
  measured). A leftover `preCompaction.denom` from an earlier compaction is a
  different window and only a last resort when `usable` is unknown.

Capture is guarded by the "nothing measured -> no field" house rule: a genuine
no-op compaction on a session that has never been measured writes nothing
(and no entry at all). The `/cx` line is omitted when `preCompaction` is absent.

A newer compaction **replaces** the field with fresh pre-values. The entry's
`compactStale` flag still governs whether the UI marks the row stale; the two
flags are independent.

The Desktop RPC surfaces `preCompaction.ctx` as `preCtx` and the capture-time
denominator as `preDenom` (both `0` when the field is absent), plus the source
tag as `preSource` (`""` when absent). The GUI renders a single
`before compaction X (Y%)` line in the metadata section when `preCtx > 0`.

## Shared `state.json`

The file is bounded by family, not by row. It keeps at most **10240 entries**
and **20 MB** (a soft size cap; measured rows are ~1.1 KB each), and evicts **whole
families** - the freshest first, never splitting one - because the `parentID`
chain is the only link the readers have: a missing intermediate row hides its
whole subtree from the BFS, and a missing root removes the family from `/cx` and
the Desktop panel entirely. A single family larger than a cap is kept whole
anyway (a split family is worse than a large file) and the next write logs
`state: evicted N families (...)` with the roots, row counts and reason, so a
loss is visible instead of silent.

The 7-day tombstone prune is family-aware on the same principle: a family is
expired only when its **newest** row is stale, so a resumed child cannot outlive
its deleted parent as an orphan root; a node that only points into a `parentID`
cycle belongs to that cycle's family; and the row the current write just
measured is pinned, so the write can never evict its own measurement. Byte
accounting counts the key and separator of every row, and the writer measures
the file it is about to write. The per-instance in-memory maps keep their own
smaller cap (256) and are recency-ordered: a re-written key moves to the tail, so
`pruneMap()` evicts LRU by last write and an actively updated session is never
dropped ahead of an idle one. That cap is RAM only and never touches the file,
and it is deliberately smaller than the file cap: the maps are caches over the
authoritative file, so a miss is self-healing rather than data loss.

Two retention guards keep the family math honest. A far-future `updatedAt` (a
clock that jumped back after being ahead, or a poisoned file) can never age past
the tombstone window, and as a family's newest row it would pin the whole family
against eviction forever: the prune pass rewrites such rows (more than a minute
ahead) to "now" and logs the clamp, so the row lives one normal window and then
ages out with its family. Small clock skews are left alone - they cannot matter
inside a 7-day window. A clamped row's displayed snapshot time becomes the
clamp moment, which is accepted for a row whose timestamp was already corrupt.
