# opencode-context-indicator

Real-time **context-window usage** for [OpenCode](https://opencode.ai): a
per-category token breakdown of what fills the window (system prompt, tool
schemas, user/assistant text, reasoning, tool arguments, tool results and the
residual "other" bucket). Release notes: [CHANGELOG.md](./CHANGELOG.md); a
one-page primer on reading the numbers (what each category means, what the
rings show) lives in [docs/basics.md](docs/basics.md).

The package ships a **dual V1 + V2 plugin**, an optional TUI module (`./tui`:
live sidebar, composer capsule, zero-LLM `/cx` panel with measured contributors
and redacted export) and an **experimental Desktop GUI part**
(`./gui-experimental`: side-panel tab + composer pill). V2 is tested against
**opencode 2.6.4 / OpenTUI 0.9.18** (and on the 2.2.0-2.2.5 Desktop CLI); V1
against 1.18.29+. **V1 is feature-frozen** (bug fixes only).

### Compatibility matrix

| Surface | Minimum host | Verified on |
| --- | --- | --- |
| V1 breakdown | 1.18.29 | 1.18.29+ |
| V2 server (state, `/context-diff`, RPC) | 2.0.16 | 2.6.4 |
| V2 TUI (sidebar, capsule, `/cx`) | 2.2.3 | 2.6.4 / OpenTUI 0.9.18 |
| V2 Desktop GUI (panel, pill) | 2.6.0 (Psychoscript) | 2.6.0-2.6.4 |

Which plugin release works with which OpenCode host (published releases;
the local 2.1.5-2.1.25 dev train was never published and folded into
2.2.0):

| Plugin release | Works on | Does NOT work on |
| --- | --- | --- |
| **2.2.0** (current) | Server + TUI: hosts >= 2.0.16 (server) / >= 2.2.3 (TUI) - verified on **2.6.1-2.6.4** / OpenTUI 0.9.18 and the 2.2.0-2.2.5 Desktop CLI. Desktop GUI (side panel + pill): Desktop **2.6.0-2.6.4** (Psychoscript manifest, contract 1.20 - a newer contract minor only warns). | Desktop GUI on Desktop **< 2.6.0**: the Psychoscript loader does not exist there, so the side panel and the pill are absent (shipping both GUI forms from one package is upstream issue #70889, still open). The server part, `/context-diff` and the TUI surfaces keep working on those hosts. |
| **<= 2.1.4** | Server + TUI: the same host minimums. Desktop GUI: Desktop **<= 2.5.x** (prebuilt Electron bundle). | Desktop GUI on Desktop **2.6.0+**: the host refuses the legacy `.cjs` bundle - no panel, no pill, only loader warnings in the log. The server part and the TUI surfaces of these releases keep working on 2.6.x. |
| **1.x** | V1 breakdown on hosts **>= 1.18.29** (V1 is feature-frozen). The TUI surfaces (plugin >= 1.8.0) need a host with the matching OpenTUI generation. | V2-only surfaces on hosts older than their minimums (2.0.16 server / 2.2.3 TUI). |

The `/cx` panel (terminal TUI) renders the family view compactly — the
lines below use the panel's exact formats and default 60-column grid (the old
v1 screenshot was dropped: it no longer matched any shipped surface):

```text
Context breakdown — auto 45.2k/104.0k (43%)
family total 71.3k across 2 sessions (sum of windows)
lifetime 3.1M across 2 (root 2.4M + subs)
 lifetime never resets on compaction (unlike ctx)
role            model    ctx         cost    updated
main            auto     45.2k       $0.41   14:32:10
sub             auto     26.1k       $0.12   14:31:58
  prompt cache r 12.0k / w 1.1k (hit 27%)
  compact at 104.0k (20.0k reserve) - ~58.8k left (57%)
  reclaim ~9.8k redundant tool output (3 dup)
largest contributors (measured)
1. user msg_1 message — 4.2k tokens (est)
2. assistant msg_2 message — 3.1k tokens (est)
3. assistant call_7 tool args (bash) — 0.3k tokens (est)
measured != server categories: contributors attribute outputs per tool call; the server's toolOut category only totals them
tool results by tool
read 12.0k tokens · fetch 4.1k tokens
```

---

## What it shows

### Per-category breakdown

For every served request the plugin estimates how the context window is split:

```
[2026-…] session=ses_abc model=… ctx=45.2k/120.0k (37.7%) count=45.2k usable=… limit=… maxOutput=… reserved=… input=44.1k
  user        4.2k (est tokens)
  assistant   3.1k (est tokens)
  reasoning   0.8k (est tokens) (exact 1.2k)
  tool args   0.3k (est tokens, input only)
  tool results 26.6k (est tokens, outputs fed back)
  system      2.1k (est tokens)
  tool schemas 1.4k (est tokens)
  other       5.6k (= input - sum of estimates)
  source      context-hook
  calibration table=44.1k exact=44.1k (ok)
  open        opencode://session/ses_abc
  prompt cache read=12.0k write=1.1k (hit 27%; provider-reported; subset of input)
  reclaim     ~9.8k redundant tool output (3 duplicate(s) — estimate)
  subagents   2 session(s): in=8.1k out=2.3k r=1.0k worst=12% depths=2/0/0 truncated
    60950cde ctx=60.9k (5%) u=400 a=400 r=0 t=0
    +1 more child session(s)
  family cats u=1000 a=1500 r=0 t=500 to=200 s=0 ts=0 o=500
  combined    in=287.1k out=70.0k r=0
```

* Token counts are **estimates** from a unicode-aware heuristic
  (Cyrillic ≈ 2.5, CJK ≈ 1.5, latin/ASCII ≈ 4 chars/token) — not a tokenizer.
  `reasoning` also carries the exact value reported by the model when present.
* `media` and `other` **partition the residual** (`input − sum of estimates`).
  Since **2.1.3** the plugin **detects** media (the host's real
  `{type: "media", media: {source}}` parts — `base64`/`bytes`/`url`/`ref`
  sources — plus the legacy `file`/`image`/`audio`/`video` part kinds, inline
  `data:` URLs and tool-result file items) and reports item count + byte size.
  When a measurement detected media parts, the **whole residual is attributed
  to the `media` category** and `other` reads 0: the char heuristic never
  prices images/files — they are consumed as media tokens, priced
  provider-side — so a residual that reads huge next to attachments is exactly
  those tokens (`media 5.6k (3 items, ~1.2 MB) (= input - sum of text
  estimates; media tokens are priced provider-side)`). The media NUMBER is
  residual-derived — it includes the estimation error and is never a
  provider-exact media figure; the plugin never token-estimates the media
  itself (a byte-based guess would be wrong by orders of magnitude). Without
  detections `media` reads 0 and `other` keeps the residual byte-identically
  to the pre-2.1.3 wording. Both rows always exist; legacy state entries
  without the media cell read 0.
  `ctx` is the native window usage: `tokens.total` when the host
  ships it, else `input + output + reasoning + cache.read + cache.write` (the
  wire `output` is visible output only — reasoning is a separate field, and
  opencode 2.4.5 no longer ships `total`). The wire `input` itself is
  **non-cached only**, so the plugin stores the full prompt
  (`input + cacheRead + cacheWrite`). Percentages are
  **not clamped** at 100% — exceeding the window stays visible.
* `toolOut` names the former blind spot: **tool results** fed back into the
  context (webfetch pages, file reads, command output). `/cx` splits it **by
  tool name** and its *largest contributors* section attributes it **per call**;
  the Desktop panel shows the total only. Since opencode 2.3.0 a `task` result
  is just the subagent's session ID - the child reports back on its own idle,
  so subagent content is tracked per child session (see `subagents` and the
  `/cx` family view), not as a heavy parent `toolOut` row.
* `calibration` (B25, 2.0.6) checks that the printed table **adds up to the
  provider-exact input**: the sum of every category line INCLUDING both
  residual rows (`media` + `other` — the partition sums back to the one
  residual) vs the same `input=` figure the header prints (`calibration
  table=44.1k exact=44.1k (ok)`). On a live measurement the residual is derived
  from the input, so the pair matches by construction — the line earns its
  place by catching a borrowed/stale breakdown whose persisted residual
  belongs to a different request's input, and any mis-summing regression. It
  is deliberately **not** a per-category accuracy claim: providers never
  report per-category tokens, so the chars/4 estimates cannot be calibrated
  against anything but the residual they define. Hidden when no breakdown was
  captured (never a fabricated calibration). Rendered in the breakdown log
  and the final/compacted summaries.
* `open` (B24, 2.0.6) is the host's **deep link** (`opencode://session/<id>`,
  handled by the Desktop app): it opens the session across
  servers/locations — what same-server tab navigation cannot do. Printed
  where the ids live — the breakdown log and the final/compacted summaries,
  not the `/cx` panel (a `ses_` id cannot fit its width budget); per-child
  ids are already printed in the subagent rows.
* `prompt cache` is **provider-reported and exact** (`tokens.cache.read` /
  `.write`); it is a *subset* of input, so it is deliberately **not** added to the
  category sum (a cache read means the provider served those tokens from its
  cache, not that they left the window). `n/a` when the provider reports nothing.
* `hit` (B21, 2.0.6) is the **prompt-cache hit rate** of the last request:
  `cacheRead / input`. The host's WIRE `tokens` shape (what
  `session.step.ended` carries) reports a **non-cached** `input`, so the plugin
  normalises it to the full prompt first
  (`input = nonCached + cacheRead + cacheWrite`) and the cache fields are NOT
  added to the denominator again — 90k cached tokens of a 100k prompt print
  90%, not a clamped 100% (a double-counting draft formula considered while
  building this feature would have printed 47%; no hit rate shipped in 2.0.5).
  The rate is computed from the same
  trio that is printed (live usage first, the persisted snapshot after a
  restart) and reads `n/a` unless the pairing is proven: the pair moves
  together with the full prompt it was measured against, and the rate prints
  only against that same input. So `n/a` covers a provider that reports no
  cache figures for the current request (a live step never re-uses the
  previous request's pair against new input), a stale summary pair against a
  newer input, legacy entries without the pairing figure, and anything
  unmeasured.
  The TUI panel shows the same rate in its compact `r / w (hit N%)` line.
* `subagents` (V1 free-text log) rolls up the **whole descendant tree**: BFS, at
  most **3 levels** and **64 sessions** (counted at discovery, so a deep fan-out
  cannot slip past the cap), a visited set for cycles, a failing child isolated,
  and message lists fetched in waves of **4**. The `worst=` figure is the highest
  per-child share of that child's own window; a hit bound or a failed `children`
  call is reported (`depths=`, `truncated=`), so a partial rollup is never
  mistaken for a complete one.
* V2 `subagents` (the log file line below the categories and the `/cx` panel)
  walks the **`state.json` parentID chain** to any depth via BFS, so sessions
  created before the current plugin instance loaded are found. It aggregates
  the same caps (3 levels / 64 sessions, counted at discovery), carries
  truncation flags (`depths=`, `truncated=`), sums **in/out/reasoning** from
  per-session in-memory totals and **category breakdowns** from each
  descendant's `state.json` entry, renders a **per-child row** for each direct
  child (up to 20, then `+N more`), shows a `family cats` line with the sum of
  all descendants' categories, and prints a `combined` line (parent + whole
  family). The `worst=` figure is computed over **every descendant** at any
  depth, not just direct children. Phantom sessions (all-zero entries) do not
  contribute tokens or rows; traversal still descends through them to find
  real grandchildren.
* `reclaim` is the **waste detector**: tool output already in the context that is
  redundant - the **same target** called repeatedly (same file read twice, same
  URL fetched again) or **byte-identical output**. It estimates what trimming
  could reclaim (the non-largest member of each duplicate group) and says
  *"N redundant tool outputs ≈ X tokens"* - never "the model wasted effort".
  Findings are per-session and **path-free** in the persisted/exported form.
* The denominator is the **opencode 2.x compaction ceiling**: `window =
  min(input, context)` (or whichever exists), `reserve = max(15% of the window,
  16k)` once the window reaches 32k, ceiling = `window - reserve`. A
  `compaction.buffer` set in opencode itself is honoured (project over global),
  and `OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER` overrides it for tests. Exact
  rationale (#51271, the released 0.15 vs the PR's 10%, the multi-project
  caveat) - [docs/internals.md](docs/internals.md#compaction-ceiling).

### Toast (V1 only)

On OpenCode 1.x, after each assistant message a throttled toast appears:

```
ctx 45.2k / 120.0k (38%) · r 1.2k · c 3.4k
```

`r` = reasoning tokens, `c` = cache-read tokens (both only when nonzero); cost
is appended only when the model config carries explicit pricing.

### TUI sidebar (V2, terminal only)

On the OpenCode 2.x terminal TUI the `./tui` entry renders a compact sidebar
panel with the same breakdown:

```
Context
gpt-4o · 45.2k / 120.0k (38%)
user           4.2k    9%
assistant      3.1k    7%
reasoning      0.8k    2%
tool args      0.3k    1%
tool out      26.6k   59%
system         2.1k    5%
tool schemas   1.4k    3%
media          5.6k   12%
  (3 items, ~1.2 MB)
other            0    0%
~74.8k to compaction (62%)
updated 12:30:01
```

`media` is a fixed category row (2.1.3): it shows the residual attributed to
detected attachments, with a muted `(3 items, ~1.2 MB)` line under it, and
reads 0 in media-free sessions — `other` then carries the residual alone (see
the per-category breakdown above).

Open it with `session.sidebar.toggle` (default `<leader>b`: `Ctrl+X`, then `B`;
remappable through `keybinds`). The plugin **appends** its rows to the host's
sidebar content, so the block can sit below the host's own rows - scroll if it
is not visible. This is the only surface that lists the nine categories; `/cx`
shows the family, cost and contributors instead. Live on **every** install path,
npm included - see [Live sidebar](#live-sidebar).

### TUI composer capsule (V2, terminal only)

The `./tui` entry also fills the `prompt.footer.status` slot, so the same
percentage stays on screen **inside the composer** - no sidebar, no `/cx`:

```
38% ctx
```

It is the terminal counterpart of the Desktop composer pill: both mean
"approaching compaction" - neutral while more than 25 % of the usable window is
left, amber from 25 % left, red from 10 % left (boundary inclusive). With
`showDetails` on
it also prints the raw numbers (`38% ctx 45.2k/120.0k`), and it is hidden in
shell mode (`!` prompt), where the number would describe the previous exchange.
A host without the slot (older 2.0.x) renders no capsule; the rest is unaffected.

### Slash command (V2)

On OpenCode 2.x (Desktop **and** terminal TUI) the plugin registers one slash
command:

| Command | Scope | Delivery | Agent turn? |
| --- | --- | --- | :---: |
| `/context-diff` | **this session only**; previous measurement vs current | `resume:true` - the model echoes the delta table into the transcript | yes |

The full breakdown is **not** a command any more (1.9.0 removed `/context` and
`/context-breakdown`): the terminal TUI renders the nine categories in the
sidebar and the family/cost/contributor view in the `/cx` panel, and the Desktop
renders the categories plus the per-subagent rollup in its own panel tab — all
from the same `state.json` snapshot, **without an LLM call**. Anything that
scripted the removed commands should read
`opencode-context-indicator-state.json` instead.

#### Removed in 1.9.0: `/context` and `/context-breakdown` (deprecated)

> Neither command exists since 1.9.0; the last releases that register them are
> `1.8.x` (`npm install opencode-context-indicator@1.8`, or pin
> `opencode-context-indicator@1.8.4`). They were removed because each spent a
> real agent turn making the model echo numbers the plugin already had. The
> 1.9.0 entry in [CHANGELOG.md](./CHANGELOG.md) lists the old behaviour and the
> replacement for each surface.

#### `/context-diff` — what changed since the previous measurement

`state.json` keeps one `previous` measurement per session: the record that was
**replaced** by the most recent distinct write. `/context-diff` compares it with
the current one and renders only the rows that actually moved:

```
**Context diff** — your-model
total 41.5k -> 45.2k (+3.7k tokens, +9%)

| category | previous | now | delta |
| --- | --- | --- | --- |
| toolOut | 24.7k | 28.4k | +3.7k |

_previous 12:36:16 · current 12:40:11 · tokens are estimates._
```

Collection is instant (cache + `state.json`, no subagent traversal, no RPC) and
delivery uses `resume:true` + a `<context-diff>` tag (see below). An unchanged
(mirror / repeated) write does **not** shift `previous`, so the diff always spans
two different observations. A session with only one measurement reports
`No previous measurement yet`.

Category cells are model-dependent, so when the model changed between the two
observations the command prints the `model A -> B` line and the window change
only, with a note that the categories are not comparable across models.

#### Delivery semantics (`resume`)

`ctx.session.synthetic({ sessionID, text, description, resume })` durably *admits*
the message to the session **inbox**; the `resume` flag only gates whether the
session is woken (opencode `Session.synthetic`:
`if (resume !== false) wake(session)`):

| `resume` | Effect |
| --- | --- |
| `false` | durable inbox notice; **no** LLM request. It renders as a compact **Notice chip** whose label is `description ?? text` — the chip shows the description, **not** the table. |
| `true` | the same inbox item **plus** a wake → a real agent turn runs; the model's answer is a **normal assistant message**, rendered in full. |

The command uses `resume:true` with a `<context-diff>`-tagged payload, because a
`resume:false` notice is the only other channel and it cannot show the table.
Consequences:

* **It runs an agent turn (tools included).** Collection is instant (cache +
  `state.json`, no RPC or traversal), but the session context grows by that
  turn, and the model may add light commentary or echo the tag. The family
  breakdown is not a command at all: `/cx` and the Desktop tab render it with
  **zero** LLM calls.
* If `synthetic` throws, the error is logged and the payload stays in
  `context-breakdown.log` — there is no other delivery channel in this runtime.
* Family traversal (parentID BFS), phantom-row filtering, the 3.5 s collection
  budget, `no-data` tagging, registry-miss recovery and the immediate
  deleted-session purge are internal details:
  [docs/internals.md](docs/internals.md#family-collection).

### TUI session panel (V2, terminal only)

#### TUI panel (/cx) — zero-LLM breakdown

`/cx` opens a full `session.panel` showing the breakdown for the current session
**and its subagent descendants**, from the same `state.json` bridge as the
sidebar. Keys: `/cx` opens, `esc` closes, `r` refreshes, `e` exports a redacted
snapshot, `s` picks a family session.

Every row carries a **cost** column from the host data layer: a main session
shows the **family-aggregated** spend, each subagent its own (no more invisible
subagent spend, upstream #45417). `s` opens a searchable picker (title / model /
cost / running marker); `Enter` navigates - root sessions focus their tab,
subagent sessions switch the route. Above the table, a **`family total`** line
sums each session's own `ctx` and prints the session count (token spend, not one
window's fill), in millions when large (`10.3M`). A **lifetime** line below it
shows the whole family's **cumulative** token spend - every token the provider
processed (prompt incl. cache + output + reasoning) across all sessions over
their entire lifetimes, read from the host's `session.usage.updated` totals - so
it **never resets on compaction** (unlike `ctx`, the current window fill). A row
that owns a subtree with
more than one session replaces the single-window percentage with the whole
branch's summed `ctx` in parentheses, `own(all <ctx>)`, because the child
sessions are separate rows each with its own window (the sum is token spend, not
one window's fill); a one-line legend explains it when any such row is visible.

The list is **capped at the 20 heaviest subagent sessions**; the rest collapse
into one muted tail row, `+125 more - 8.9M (88%)`, carrying
the hidden rows' summed `ctx` and their share. The root is always first and
never counts against the cap; the total still sums **every** row - the cap
shortens the list, never the arithmetic. The nine category rows are **not**
repeated here: they live in the sidebar (and the Desktop panel). The tail ends
with `[s: all sessions]`: the `s` picker opens the **uncapped** family list
(search by title/model, Enter navigates). `OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS`
overrides the cap (default 20; `0` hides every child row).

Works from **subagent session views too** (those views have no prompt input), so
`/cx` is also in the command palette and bound to `<leader>c` / `f4`; the family
is then rooted at the topmost ancestor. **Zero LLM calls**: the panel only reads
local TUI data and the state file, unlike `/context-diff`, which runs an agent
turn to render its table.

The **largest contributors (measured)** section char-counts the in-process
message list: role, message clock time, bucket (`reasoning` / `message` /
`tool args (task)` / `tool result (webfetch)`), token estimate with its unit,
and a one-line preview. Tool calls are measured per call; tool result outputs
are counted here but not by the server's categories, which is why residual
`other` can look large. Top 5, empty state `no messages yet`.

The panel also works on a session with **no persisted measurement** (never
measured this run, or aged out of the bounded state file): instead of a bare
`no data yet` it aggregates the same in-process message measurement into the
server's buckets (user / assistant / reasoning / tool args / tool out), prints
a `live ~N tokens / M msgs` total with a best-effort `~P% of ~L window (est)`
when a window for the same model is known, and lists the top contributors.
The `system` and tool-schema buckets only appear after the first measured
request (they are not in the message list). Nothing is invented - it is the
same estimator the server uses.

Live on every install path (npm and `file://`). The Desktop has no TUI, so it
shows the same numbers in its own tab and offers `/context-diff` for the delta.

#### Export (redacted)

`e` writes a redacted JSON snapshot — no message text, no full session id, no
tool output content — under `%TEMP%/opencode-context-indicator/exports/`
(`$TMPDIR/...` elsewhere), named `context-<id8>-<yyyymmdd-HHMMSSmmm>.json`, and
shows a toast with the file name. It never throws; on failure it logs and shows
an error toast.

---

## Desktop panel (experimental)

OpenCode Desktop has no TUI, so the sidebar above cannot exist there. The
package therefore ships a **GUI part** (`./gui-experimental`) that renders the
same numbers as a Desktop **side-panel tab**, plus a **composer pill** with the
current percentage. 2.2.0 ships it in the **Psychoscript plugin format**: a
`gui/plugin.toml` manifest plus plain CommonJS sources the host's plugin VM
loads directly - no bundle, no build step.

> **Experimental.** The host loads GUI plugins from a manifest since Desktop
> 2.6.0 (it refuses the older prebuilt `.cjs` bundle form). The manifest pins
> contract `1.20` - Desktop 2.6.0 ships contract 1.20, 2.6.1-2.6.3 ship 1.21
> (additive authoring types), 2.6.4 ships 1.22 (.ts/.tsx entries, the
> server-rpc/shaders capabilities, new ui.* widget types - all additive), and
> a 1.20 manifest loads on all of them
> (the same major loads, a newer minor only warns); the export name
> `./gui-experimental` says the API may still change.
> If the host changes it, the GUI part fails to load while the server part,
> the slash command and the TUI surfaces keep working.

### What it shows

**Context tab** (side region): the model, `ctx / usable (percent)`, the nine
categories as value + bar + share, the deterministic `HH:MM:SS` measurement time
(host locale never changes the layout), the `source` tag (`live` / `snapshot` /
`client-context` / `no-data`), a `stale after compaction` marker, the compaction
reserve, a `before compaction X (Y%)` line when a compaction has occurred (B9),
plus a `before compaction cats: ... (est)` line showing the top categories that
filled the window at the compaction moment (B12; estimate like every category),
a `~46.0k to compaction (23%)` meta row when the usable window is known (B20;
the share of the window still LEFT),
then a **`Family total`** row (the sum of every session's own `ctx` plus the
session count - each session has its own window, so this is token spend, not one
window's fill), a **`Lifetime`** row (the family's cumulative token spend from
the host's usage totals - prompt incl. cache + output + reasoning - which
does not reset on compaction), a `lifetime` figure in the header meta for the
root session itself, and one line per subagent with its own window and
percentage. 2.1.3: `Media` is one of the category rows (its own color, a
muted `(3 items, ~1.2 MB)` detail when attachments were detected) — it carries
the residual attributed to those parts and reads 0 in media-free sessions;
the rings legend always lists `Media`, and a zero value just reads 0.
The total sits above the list so it stays visible for hundreds of sessions; the
list itself is capped at **20 rows in the selected order** (the default tree
order keeps the first 20 in a depth-first walk, each parent immediately followed
by its subtree; `by size` keeps the heaviest)
and the rest collapse into a muted `+N more` row showing their summed `ctx` and
share. The rings grid packs 3-4 cards per visual row, so there its first page is
three cap-sized pages (60 rows) - otherwise a tall family's grandchildren would
sit below the fold. **Show N more** adds one cap-sized page per click, **Show all (N)**
expands the list fully (the panel scrolls) and **Collapse** restores the first
page. Any row that owns descendants has a **caret** (`▾` / `▸`) that collapses
its branch: the hidden descendants disappear in every sort mode while the
toggled row and the root stay visible (`Expand branches` restores them; the
`SUBAGENTS (N)` heading has its own caret that collapses the whole list), and a
parent whose subtree holds more than one session prints the subtree's summed
`ctx` in parentheses: inline after its own value/percentage in the bars view
(`own 34% (all <ctx>)`), or on its own muted line in the rings cards (`(all
<ctx>)`, so the agent name is not squeezed). Hover/title spells out the
own/descendant split. Each subagent row carries a
compact **category line** (`u 1.2k · a 3.4k · r 900 · t 450`, the TUI letters),
the total gains a summed **`Family cats`** line (descendants only, same as the
TUI log), and **clicking a subagent row opens that session's tab** - its own
nine-category breakdown is then one click away. The cap honours
`OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS` (the server sends the effective
value over RPC, so the window obeys it without a rebuild); `0` hides every child
row by default and `Show 1 more` advances from there.
The panel owns its scrollbar, so a family of hundreds of rows is reachable. The
subagent list is a **tree**: rows are indented by depth (`L2`, `L3`... for
subagents of subagents) and the sort control next to `SUBAGENTS (N)` cycles
`tree -> by size -> by start -> by last reply` (tree nests each parent directly
above its whole subtree, by size is
heaviest-first, by start is oldest launch first, by last reply is newest
response first; unknown times sort last). The same four sorts work in both
views. The bars view keeps the indented tree, with an `L2`/`L3` badge for
subagents of subagents; the rings view packs the cards into a grid (as many per
row as the width allows - 3-4 on a wide panel) and drops the indent. There
depth is carried by the card tooltip (`depth N . under <parent>`; the plugin
VM has no scroll-to-card, so the tooltip carries the link), each card shows a
single progress circle for the window fill over the category legend - the
per-category donut arcs shrank to it in 2.2.0. Collapsing a parent still hides
its branch.
Ring cards are tight: the model gets its own line and the times print as
`s MM-DD HH:MM:SS` / `l MM-DD HH:MM:SS` (hover for the full year). The agent name is larger than the
breakdown chips beneath it (label + value), and each row prints
`start MM-DD HH:MM:SS` / `last MM-DD HH:MM:SS` (the date is included so a session
from last week is not mistaken for today; hover for the full YYYY-MM-DD). Category
rows with a measured **zero** are omitted (a fresh session keeps the full
nine-row layout). The header tooltip carries `provider/model`; the rings view
prints every subagent's model (with its window share and start/last times),
while the bars view shows the model only when it differs from the root's.

**All sessions** (2.1.4): below the family view one compact aggregate line sums
up every session this plugin has measured in the whole snapshot (all roots, not
just the open family): `All sessions (N)` with the summed input tokens, the
prompt-cache `hit H%` (derived from the persisted pair anchors of the sessions
that reported a cache pair), and the cumulative `lifetime` total underneath.
Honesty rules: without a reported cache pair the rate reads `hit n/a`, and
without any usage totals the line reads `lifetime not reported` - never a
fabricated 0%. The line rides the same poll response (the additive optional
`cross` RPC field), so an older server simply hides it; a fresh session with no
measurement yet still shows it.

**Composer pill**: `38% ctx` above the composer, anchored to the compaction
trigger like the terminal capsule - amber from 25 % of the usable window LEFT,
red from 10 % LEFT (boundary inclusive); clicking it opens a two-row menu
("Open context panel" / "Hide usage pill" - the menu exists only while the
pill is visible; showing it again is the + menu's or /pill's job).

### Opening it

Open it from the side region's `+` menu ("Context"), from the command palette /
`/cx` ("Open context panel"), or by clicking the composer pill and choosing
"Open context panel". The psychoscript host curates side-region tabs per user:
nothing pins the tab automatically, and once opened the host restores it on
the next start.

### Where the numbers come from

A Desktop window runs in the plugin VM with **no filesystem access**, so the
server part exposes an **RPC contract** (id `context-indicator`, method
`family`); the GUI calls it through the host's `Server.RpcAsync` channel. The
same contract is published as the `./rpc` export for other clients:

```js
import { DesktopContextRpc } from "opencode-context-indicator/rpc"
const { rows } = await client.rpc(DesktopContextRpc).family({ sessionID })
```

The panel polls every 1.5 s (the pill every 5 s): a poll costs no provider call,
and polling recovers when the background server restarts. Per-request cost:
[docs/internals.md](docs/internals.md#desktop-rpc-contract).

### Install

The Desktop part loads from the same plugin entry - no configuration is
needed; the usage pill is toggled from the app itself (see
[Hide the usage pill](#hide-the-usage-pill)):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-context-indicator"]
}
```

Restart the app and check **Settings > Extensions**; the plugin must be listed
with its GUI part loaded. The part ships as sources (`plugin.toml` + the
CommonJS entry), so there is nothing to build on install - but the host asks
for a **trust/Enable** confirmation the first time it loads a GUI plugin (and
again after any of its files changes).

### Limits

* **Desktop only.** The TUI has its own surfaces; loading a GUI plugin there does
  nothing.
* **Polling, not push:** up to 1.5 s to appear (5 s for the pill); the numbers are
  the same snapshot the sidebar reads.
* **Verified in the gate + manually.** The publish gate runs `setup()` against a
  fake window context on every run (registrations, pill label and tone, store
  toggle both ways, poll lifecycle, teardown); pixel-level layout still needs a
  real window, so the panel and pill are eyeballed in the app before a release.

---

## Surface matrix

| Surface | Toast | TUI sidebar | TUI panel (/cx) | Desktop panel | Desktop pill | Breakdown log file | Slash commands |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| OpenCode **1.x** — Desktop | ✅ | — | — | — | — | ✅ | — |
| OpenCode **1.x** — TUI | ✅ | — | — | — | — | ✅ | — |
| OpenCode **2.x** — TUI | — | ✅ | ✅ | — | — | ✅ | ✅ |
| OpenCode **2.x** — Desktop | — | — | — | ✅ (exp) | ✅ (exp) | ✅ | ✅ |

Notes — these reflect what the plugin API exposes today:

* **V2 has no server-side toast channel** (`ctx.*` exposes no TUI/toast method,
  `#49380`), so the V2 path delivers through the log file, the TUI sidebar, the
  `/cx` panel and `/context-diff`. The sidebar and the composer capsule are
  TUI-process slots (live on every install path - see
  [Live sidebar](#live-sidebar)); the command works in the TUI **and** Desktop.
* **V1 is toast + log only**: OpenCode 1.x has no command/slot API and no
  `./tui` entry. The Desktop is TUI-less; its V2 surfaces are the log, the
  command and the experimental GUI part (see
  [Desktop panel](#desktop-panel-experimental)).

---

## Log / state file locations

All paths use the OS temp directory (`os.tmpdir()`), i.e. `%TEMP%` on Windows
and `$TMPDIR` (usually `/tmp`) elsewhere:

| File | Purpose |
| --- | --- |
| `context-breakdown.log` | Human-readable live snapshot + bounded final summaries |
| `opencode-context-indicator-state.json` | Machine-readable snapshot consumed by the TUI sidebar, `/cx` and the Desktop panel. Per-entry fields (`sessionID`, `parentID`, `ctx`, `usable`, `limit`, `categories`, `source`, `reclaim`, `cacheRead`/`cacheWrite`, `compactedAt`, `previous`, ...) are listed in [docs/internals.md](docs/internals.md#statejson-fields). |
| `context-events.log` | Raw event tap — **only** when `DEBUG_EVENTS` is flipped to `true` in the source (off by default) |

The state file is **bounded by family, not by row**: at most **10240 entries**
and **20 MB** (soft cap; measured rows are ~1.1 KB), evicting **whole families**
freshest-first - a missing intermediate row hides its subtree from the BFS, so a
split family is a silent data loss. An oversized single family is kept whole and
the eviction is logged (`state: evicted N families (...)`). The 7-day tombstone
prune follows the same rule (a family expires only when its **newest** row is
stale), a `parentID` cycle counts as one family, and the row the current write
just measured is pinned. In-memory maps keep their own recency cap (256) - LRU
by last write, so a session that keeps reporting can never be evicted ahead of an
idle one - and never touch the file. Full mechanics:
[docs/internals.md](docs/internals.md#shared-statejson).

`context-breakdown.log` is **rewritten atomically** (temp file + rename): the live
snapshot is regenerated and summaries (idle), compaction notes and command
payloads are re-rendered from a bounded buffer (last 50 blocks per instance), so
the file never grows and no reader sees a half-written file. Every write merges
the on-disk summary section (de-duplicated, max 400 lines), so notes from another
instance survive; duplicate summaries are suppressed by an atomic claim marker.

---

## Installation

### OpenCode 2.x (V2)

Per the [OpenCode v2 plugin docs](https://opencode.ai/v2/docs/plugins), npm
plugins are listed under the `plugins` (plural) config key. Use the CLI:

```sh
opencode plugin add opencode-context-indicator
```

or add it to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-context-indicator"]
}
```

The `./tui` sidebar entry is loaded automatically alongside the main plugin in
the terminal TUI, on every install method - see [Live sidebar](#live-sidebar).
The same package name also works in a CLI-only `cli.json` for remote servers.

### Live sidebar

The TUI sidebar and the `/cx` panel are **TUI-process slots**, live on every
install path - npm (`opencode plugin add opencode-context-indicator`), `file://`
and the local `plugins/` copy alike.

That used to be false: OpenCode skips its Solid/JSX transform under
`node_modules` (upstream `anomalyco/opencode#33884`), so a JSX-built slot from
npm froze after one render. Since **1.8.0** the package ships **no JSX syntax**
and **no runtime dependencies**; the one `jsx()` helper lives in `lib/tui-h.ts`,
whose literal `@opentui/solid/jsx-runtime` import the host rewrites to its own
in-process module ([details](docs/internals.md#why-npm-installs-stay-live)).

| Install | Desktop | TUI commands | TUI live sidebar | TUI panel (`/cx`) |
| --- | :---: | :---: | :---: | :---: |
| npm | ✅ | ✅ | ✅ live | ✅ live |
| `file://` (any path) | ✅ | ✅ | ✅ live | ✅ live |

`/context-diff` and the breakdown log work on every install regardless. On 1.7.x
and older the npm path was disabled by design; a sidebar stuck on "no data yet"
on 1.8.0+ is a bug - report it with the host version.

### OpenCode 1.x (V1)

Add the package name to the `plugin` array in your `opencode.json`:

```json
{
  "plugin": ["opencode-context-indicator"]
}
```

### Local file (no npm)

Copy `index.js`, the whole `lib/` directory and, for the TUI
surfaces, `tui.ts` into `~/.config/opencode/plugins/`, keeping `lib/` next to the
plugin file so relative imports resolve. A missing module only disables the
surface that imports it; the server part stops loading if one of its own imports
is absent. To use the sidebar locally, point OpenCode at a `file://` copy - it
behaves like an npm install ([Live sidebar](#live-sidebar)).

---

## Requirements

* **Node.js ≥ 18** (Node built-ins only). `@opencode/plugin` is an **optional**
  peer resolved by the host; `index.js` does not import it (the V2 `define`
  helper is inlined).
* **OpenCode ≥ 1.18.29** for V1. **V1 is feature-frozen** (bug fixes only): it
  relies on `experimental.chat.*` hooks, and if those change or stop firing the
  breakdown falls back to throttled `session.messages` fetches.
* **OpenCode ≥ 2.2.3** for V2 with TUI surfaces (verified on **2.6.1-2.6.4** /
  OpenTUI **0.9.18**, and on the 2.2.0-2.2.5 Desktop CLI). Server-only V2 works on
  2.0.16+. The TUI module is typed against
  the host's OpenTUI generation, so older hosts (0.7, 0.6) may not load it.
* **TUI surfaces** resolve `@opentui/core`, `@opentui/solid` and `solid-js` from
  the host, so they are optional peers and the package installs **no runtime
  dependencies**; `@opentui/solid` is a devDependency for local typechecking.
* **Desktop GUI part** (optional, experimental): Desktop 2.6.0+ with Psychoscript
  plugin loading (Desktop 2.6.0 ships contract 1.20; 2.6.1-2.6.3 ship 1.21,
  2.6.4 ships 1.22, and they all still load a 1.20 manifest). The part ships as plain
  CommonJS sources and adds no runtime dependency; without the API the
  export is not loaded and everything else keeps working.
* **opencode 2.5.0 `plugin.use` policy** (only if you use it): 2.5.0 tightened how
  `plugin.use` allow/deny rules resolve npm installs. A plain package name needs no
  change, but a `file://`, `git:`/`github:` or alias source now needs an explicit
  allow rule for that **exact** source - wildcards no longer match git/url sources.
  The package itself is unaffected (it ships no install hook).
* **Developing in a checkout**: `npm install` may print `WARN EBADENGINE` for
  `@opentui/core` (`node >= 26.4.0`) and for `psychoscript` (`node >= 24`; a
  devDependency used only by the publish gate's optional in-VM check, which
  skips below Node 24 - CI runs Node 24, where it executes). Local checkouts
  also run on Node 20/22. The plugin itself runs in the host.

---

## Hide the usage pill

The package ships **no config-file options** (the environment overrides like
`OPENCODE_CONTEXT_INDICATOR_STATE_FILE` below are not plugin options). The
usage pill is toggled from the app itself (Desktop, since 2.1.2):

* the `+` menu of the side region lists a **Usage pill** item, or
* the command palette and the composer offer the **`/pill`** slash command
  ("Toggle usage pill").

Both run the same toggle action: the pill above the composer appears or
disappears immediately (no reload), and a hidden pill also stops its 5 s
background poll. The choice **persists across Desktop restarts**. The pill is
visible by default.

**Desktop-only.** The TUI composer capsule always shows (it duplicates the
TUI's always-visible sidebar). **No placement option.** Moving the pill is not
supported: its position is fixed by the host's composer pill region, which
exposes no alignment API. Otherwise the plugin reads the merged OpenCode
configuration only to *harvest* model limits and explicit pricing (the V1
`config` hook; the V2 model registry).

---

## How it works

The default export is a dual plugin:

* `setup(ctx)` - V2 (OpenCode ≥ 2.0.16): registers `session.hook("context")` and
  `session.hook("compaction")` to capture the final messages / system prompt /
  tool schemas before each model request, subscribes to the event stream, records
  limits from the model registry and registers `/context-diff` via
  `ctx.command.transform`. Read-only: the context is never mutated (the command
  wakes the session via `resume:true` to render the delta).
* `server({ client })` - V1 (OpenCode ≥ 1.18.29): event handler + experimental
  transform hooks + toasts.

Both write the same breakdown log; V2 additionally feeds the sidebar and `/cx`
through `opencode-context-indicator-state.json`. The `./tui` entry renders the
sidebar slot and `session.panel`, with measured contributors and the redacted
export. Every file / estimate / subagent path is fault-tolerant: a failure is
logged and never breaks the main event path.

**Compaction staleness.** The `compaction` hook carries the pre-compaction
payload; the plugin persists that *true* breakdown and flags the entry stale
(`compactStale`), so every surface marks the row (`*` in the TUI panel, `stale
after compaction` in the Desktop) until the next request refreshes it. The
`session.compacted` event remains a fallback; a no-op compaction on a session
that has never measured anything writes nothing. A process that only compacts -
a standalone `oc run "/compact"`, or the background compaction opencode 2.3.1+
runs by default - has no in-memory counters for the session, so the numbers are
borrowed from the persisted entry (never zeroed, and no entry is invented).

This plugin does not touch `opencode-token-monitor` (`token_stats` /
`token_history` / `token_export` keep working unchanged).

---

## Contributing

Issues and PRs are welcome. Keep changes minimal and fault-tolerant: code on the
event / hook path must never throw into the caller.

---

## Development / Testing

### Running tests

```bash
npm run test:prepublish       # fast gate: tarball + JSX-free TUI + resolve + T1-T116 + manifest + GUI smoke gates
npm run test:types            # tsc for the TUI entry AND the Desktop GUI part
npm run test:e2e              # full E2E: load + one "Say OK" round-trip + npm-layout liveness
npm run test:e2e:quick        # load-only, no LLM call (--check-c: npm-layout only)
npm run test:drift            # advisory host-drift warning (also in CI)
npm run test:drift:strict     # release check: fails on ANY host drift
```

`prepublishOnly` runs **all** of it automatically on `npm publish`
(`node test/prepublish.mjs && node test/e2e-tui.mjs --full`) and is skipped with
`--ignore-scripts`. Locally the fast gate takes ~2 s; a warm isolated E2E ~25 s
(cold ~90 s; the E2E is bounded by INIT 45 s + STEP 80 s and a 260 s total
budget), so the full chain is roughly **30 s warm to ~2 min cold**.

### What the gates check

**Fast gate — `test/prepublish.mjs`**

| Step | What | Why |
|---|---|---|
| (a) tarball composition | `package.json` `files[]` expands to the base files plus every `lib/*` module (count asserted dynamically); `docs/` may contain images and the two shipped docs (`internals.md`, `basics.md`) only; `gui/` only the plugin sources (`plugin.toml`, `init.js`, the `gui-*.js` port copies) | no test/node_modules/tsconfig in the tarball, and no published export pointing at nothing |
| (b) JSX-free TUI | no `.tsx`/`.jsx` in the TUI surface (root + `lib/`), every TUI source parses with esbuild `loader:"ts"`, no `@jsx*` pragma, imports stay inside the host-bridgeable allowlist, relative imports carry a file extension | OpenCode skips its Solid transform under `node_modules` (#33884): one JSX file freezes the npm-installed sidebar |
| (c) resolve chain | walks the real TUI import graph (`resolve-bridge.cjs`): every bare specifier is host-bridged, every relative one resolves to a shipped file, and **no host-bridged module is a production dependency** | an accidental runtime dependency, or a bad local import, silently breaks the sidebar |
| (d) unit harness T1-T116, T57l, T80a-b, T85b | **241 checks** on Node < 24, **243** on Node >= 24 (231 unit + 7 manifest/parity + 3 runtime-smoke render/race checks; the psychoscript in-VM probe adds the 2 on Node >= 24) against the extracted lib modules: limits/agent/state, contributors, redacted export, sanitizers, prompt-cache (+ the B21 cache hit-rate formula, its same-measurement pairing gate, clamps and n/a edges), the B25 table-vs-input calibration and the B24 deep-link line, the wire-to-full-prompt normalisation (2.4.5 TokenUsage.Info: non-cached input, no `total`), the stable name->color hash behind the Desktop panel's agent/model colors (B28), the fixed per-category palette behind the Desktop panel's category colors (B29), the donut segment math behind the Desktop context rings (B27) with its one-shot startedAt enrichment and the no-session.get guard (T80), the TUI ctx cell that prints a parent's subtree total as `own(all)` (T80b), the cumulative lifetime token total persisted from the host's `session.usage.updated` (the handler writing it, monotonic, inherited on unmeasured writes) and its family/subtree sums (T81-T83), the Round 9 TODO A compaction-hook model-identity guard for old hosts and the B17 estimated-first-write path with its no-fake-stale and no-phantom-note rules (T84-T85), the bounded tombstone store with its TTL and re-add refresh (B6/B5, T87), the estimate pre-check and stale-over-est marker precedence (nit-1/2, T88/T86), the Round 15 run-end dedup (one persist per run across `session.idle` / `session.execution.succeeded`, re-armed by step.ended/execution.started, expired marks re-persist, succeeded writes the idle state shape, the sweep outside the dedup gate T101, T89-T94), the B10 background-child sweep protection (named children and their subtrees survive a root idle, deleted sessions still sweep everything, T95-T97), the B20 compaction-left math and the extended `/cx` compact line (T98/T99) and the B22 compaction-anchored pill thresholds (T39/T100), waste detector, compaction reserve, diff, subagent rollup, Desktop RPC, panel width budget, deleted-session purge, the released-core ceiling, the family-list cap, per-subtree token totals, branch-collapse visibility, phantom-aware tree resolution (re-parenting a grandchild behind a phantom), the pre-compaction category split, recency-ordered (LRU) in-memory caches, event-bound claim keys, family-aware retention (incl. a randomized 40-forest invariant test, a 120-step merge/evict soak and the future-updatedAt clamp), the recursive V1 walk (caps, diamond/shared child, exact 64/65 boundary, waves, failures) and the V2 recursive family aggregation (multi-level BFS, depth/session caps, truncation flags, cycle guards, phantom filter, family category sums, per-child rows, whole-family worst%, session-cap dedup, borrow denom priority) plus the media category (2.1.3, T106-T110: the real host MediaPart detection incl. base64/bytes/url sources, the residual partition into media/other with the display pins for both rows, the state round-trip with mirror-write inheritance and model-rotation drop, the calibration guard) and the 2.1.4 additions (T112a-c: the `experimental.step` turn-boundary TRIO invalidation incl. a setup that survives a host rejecting the new hook name; T113-T115: the cross-session aggregate behind the Desktop panel's "All sessions" line - phantom filter, pair-validity gate, pair-only hit-rate denominator, honest nulls, additive optional RPC field; T116: the whole-trio boundary regression - boundary -> silent step -> writeStateFile keeps the PREVIOUS anchor instead of re-anchoring the old pair to the new prompt). The full list is in `test/prepublish.mjs` | regressions in modelLimits, writeStateFile, hydrate, contributors, export, categories, compaction reserve, panel layout, cache eviction, retention, claim keys, the cache hit-rate math, the /cx calibration and deep-link lines, the V1/V2 rollup, the B19 family aggregation, the B28 name colors, the B29 category palette, the B27 donut math, the tombstone store, the lifetime totals, the run-end dedup, the background-child sweep, the compaction-left line, the pill thresholds, the media category, the `experimental.step` boundary handling, the cross-session aggregate or the desktop RPC schema |
| (e) corporate-identifier scan | no forbidden identifiers in the published surface (`index.js`, `tui.ts`, `lib/*`, `gui/*`, `README.md`, `CHANGELOG.md`, `docs/internals.md`, `docs/basics.md`, `package.json`, `tsconfig.gui.json`) or the test tree | compliance |
| (f) non-English scan | no non-ASCII letters (`\p{L}` above U+007F) in the same published surface and test tree (`docs/internals.md` and `docs/basics.md` are text-scanned with it) | English-only source rule |
| (g) Psychoscript plugin manifest | `gui/plugin.toml` parses and satisfies the shipped `plugin.schema.json` (required fields, patterns, enum-only `capabilities`, `[[stores]]` shape), its `version` equals `package.json`'s, the contract is pinned to `1.20`, the entry exists and the declared stores match the `Store.Value` names `init.js` opens; every `gui/*.js` is CommonJS-only (no ESM `import`/`export`, no dynamic `import()`, no `require.resolve`) and every `require()` stays in the VM allowlist (`@opencode/plugin`, `@opencode/ui`, `@rune/signal`, `./local .js`); `gui-format.js`'s `ROW_PROPERTIES` equals `lib/rpc.js`'s `DESKTOP_ROW_KEYS` | a manifest the host would reject (bad version/contract/capability/store), an ESM file the VM cannot load, an unresolvable specifier, or a drifted wire key list would break the GUI part at load time |
| (h) Desktop GUI plugin runtime smoke | loads the REAL `gui/init.js` through a wrapped require (the three host modules stubbed, every local `./` specifier resolving to the REAL shipped port copies) and runs `setup()` against a fake window context: all six contributions are registered in order (`Panel`, two `MenuItem`s, two `Command`s, `ComposerPill`), the panel render version-tracks its signal and re-keys on a session switch (the family RPC follows the routed session), the render body builds a non-empty node tree through real ui constructors (pressing the rings switch emits a `ui.progressCircle` with a percentage inside its contract range, 0..100 per the shipped host types), the pill renders `80% ctx` with the warning tone from an 80/100 row for the measured session only; `/pill` and the + menu item flip the persisted store both ways (the pill vanishes or reappears at once, the 5 s poll stops or restarts with it, no read-back), the menu item's detail tracks the state, `Disposing` stops every poll, and a second `setup()` with the store still hidden registers everything, renders nothing and starts no poll timer; a response still in flight for the OLD session discards itself whole (no row writes, no flag or signal changes) while the switch re-fetches for the new session immediately; plus the real psychoscript VM (Node >= 24) parses the CJS entry shape, serves the entry's local `./` specifier through the same host map and rejects an off-allowlist `require` - skipped with a printed notice on Node < 24 (the static scan in (g) covers that runtime; CI runs Node 24, where the probe executes) | a renamed host member, a changed entry shape, a load-order crash, or a stale-response race that shows session A's rows under session B loads fine but renders wrong in the Desktop; text-level checks cannot see it |

**Isolated E2E — `test/e2e-tui.mjs`** (requires the OpenCode CLI)

| Check | What | Why |
|---|---|---|
| A — plugin load | spins a private `opencode --standalone` PTY against an **isolated global config** (`OPENCODE_CONFIG_DIR` → `%TEMP%/oci-e2e-config`, sole plugin entry = this checkout's `file://` URL), then asserts **from the host opencode log** (atomic lines, immune to PTY interleaving) that the plugin loaded and its `entrypoint` is **this checkout's `index.js`** — both fail-closed | catches a plugin that no longer imports cleanly, or an isolated config the host did not honor |
| B — live update | one `opencode run "Say OK" --standalone` round-trip; asserts the LLM answered **and** the isolated `state.json` gained a session with `ctx > 0` | catches a regression in the `session.idle` → `writeStateFile` path |
| C — npm-layout liveness | `npm pack` → extract into a throwaway `node_modules/opencode-context-indicator` → isolated `--standalone` TUI from there; an env-gated probe node (getter-driven `ref`) must produce three different rendered texts | proves the #33884 workaround: the packaged install stays **reactive** from a `node_modules` path, where the host skips the Solid transform |

The E2E is fully **non-invasive** to your running OpenCode Desktop:

- `--standalone` starts a *private* server; `OPENCODE_DB`,
  `OPENCODE_CONTEXT_INDICATOR_STATE_FILE` and `_LOG_FILE` point at throwaway
  files in `%TEMP%` (the live state/log is never read or written), and
  `OPENCODE_DISABLE_PROJECT_CONFIG=1` avoids project-level config;
- Check A writes its own global config (this checkout only, `update: "disable"`);
  Check B reads your real global config **read-only** (the round-trip needs its
  provider/model); Check C uses its own root under `%TEMP%/oci-check-c`;
- only instances the test spawned are killed (`serve --service`, your Desktop
  background service, is never touched), exactly **one** minimal LLM call is
  made, and a Desktop PID snapshot difference **fails** the run;
- a passing run deletes every artifact it created; a failing run keeps them and
  prints their paths as the only evidence. The unit gate does the same for its
  `oci-prepublish-*` files and dedup markers.

The script prints `[e2e] running against ISOLATED opencode instance — your running
sessions are not touched` at start and snapshots the Desktop service/GUI PIDs
before and after the run: a **difference fails** the run (the isolated test must
never restart, kill or close your Desktop), while an unavailable snapshot is
logged and the comparison is skipped. Override the binary with `OPENCODE_CLI`.
The full run needs a model for the one round-trip: set `OPENCODE_E2E_MODEL` to
*your* `provider/model` id (e.g. `OPENCODE_E2E_MODEL=myprovider/some-model`); it
is **required** in full mode and the script exits with an instruction if it is
unset. `--quick` needs no model.

### Manual smoke test (per release)

The gates are exhaustive but synthetic; before publishing, run the plugin
against a **live** host once and eyeball the real surfaces. This checklist is
the canonical one — it matches the shipped surfaces only (the historical
`/context` and `/context-breakdown` commands were **removed in 1.9.0** and must
not creep back into this list):

| Surface | Where | Expect |
| --- | --- | --- |
| Breakdown log (B25/B24) | `%TEMP%/context-breakdown.log` (`$TMPDIR/context-breakdown.log`) after any served request | the per-category table with `calibration table=... exact=... (ok)` on a live request and `open opencode://session/<id>` right below it; `n/a` only where the provider stayed silent |
| Per-model percentages | the same log, a session with subagents | bigger windows print smaller percentages - no inflated numbers |
| `/cx` session panel | terminal TUI, zero LLM calls | family rows, the `r X / w Y (hit N%)` cache line, measured contributors, the redacted export |
| `/context-diff` | TUI or Desktop | the only registered slash command; the delta vs the previous distinct measurement (`No previous measurement yet` on a fresh session) |
| Sidebar + composer capsule | terminal TUI | the nine-category block appends to the host sidebar (`<leader>b`); the `NN% ctx` pill sits in the composer footer |
| Desktop panel | Desktop app | the side-panel tab mirrors the same state (TUI slots do not exist there) |

Anything the docs claim beyond this list is a doc bug: fix the docs, not the
checklist.

### CI

`.github/workflows/ci.yml` runs on every push/PR to `main`, on `workflow_dispatch`,
and on a daily schedule (GitHub auto-parks scheduled workflows after 60 days of
repo inactivity — a push or manual run re-enables them):

1. `tsc --noEmit` and `tsc -p tsconfig.gui.json --noEmit` - typecheck the TUI
   entry (`tui.ts` + `lib/*`) and the Desktop GUI part (`gui/*.js`, checkJs);
2. `test/prepublish.mjs` - gates **(a)-(h)**, 241 checks on Node < 24 and 243
   on Node >= 24 (231 unit + 7 manifest/parity + 3 runtime-smoke render/race
   checks; the psychoscript in-VM probe adds the 2 on Node >= 24), via the esbuild
   **programmatic API** (a Linux bin/esbuild binary cannot be spawned);
3. `test/drift-watch.mjs` - compares the OpenTUI pins and `@opencode/plugin`
   types with the **latest released** opencode. Advisory by default: patch drift
   prints a `::warning::` and exits 0. Only a **breaking** drift fails (a major,
   a `@opencode/plugin` minor, a 0.x `@opentui/*` minor, or a structural host
   change). `npm run test:drift:strict` fails on any drift before a release;
4. `npm audit --omit=dev --audit-level=moderate` - production tree only (the dev
   tree carries advisories inside npm's own CLI packages).

The Node-pty E2E is not run in CI (requires the OpenCode binary) and is skipped
gracefully when the CLI is absent (`[SKIP] opencode CLI not found`). The Desktop
GUI part cannot open a real window headless, but CI runs its full gate set:
typecheck, the manifest + require-allowlist checks and the `setup()` smoke (CI
runs Node 24, so the optional psychoscript in-VM probe executes there; below
Node 24 it skips with a printed notice and the count is 2 checks lower);
pixel-level layout is still verified manually in a real Desktop window before a
release.

---

## License

[MIT](./LICENSE)
