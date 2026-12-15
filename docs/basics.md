# Context Indicator - the basics

A one-page primer: what the numbers mean, where they come from and how to
read each surface. For internals (state format, host contracts, gates) see
`docs/internals.md`.

## What is measured

Before EVERY model request opencode assembles the full prompt (system
instructions + tool definitions + the whole conversation). The plugin
estimates how many tokens each part takes and writes a per-session snapshot.
Numbers are char-based estimates (~4 characters per token for latin text;
Cyrillic ~2.5, CJK ~1.5) - good enough to see WHAT eats the window; exact
counts exist only at the provider, after a step finishes.

## The categories

| category    | what it is |
|-------------|------------|
| user        | Text of YOUR messages: questions, instructions, pasted code and files. Tool results are NOT here - they have their own row (`toolOut`). |
| assistant   | The model's visible replies. |
| reasoning   | The model's hidden thinking; reasoning models can spend a large share here. |
| toolArgs    | JSON arguments the model sent with its tool calls. |
| toolOut     | What tools returned: file contents, command output. Often the biggest lever - old large results stay in the context until compaction. |
| system      | The system prompt (host + agent instructions). |
| toolSchemas | JSON definitions of the tools the model can call. |
| media       | Detected attachments (images/files) - the residual attributed to them when the measurement saw any (2.1.3), with an item count and an approximate size. The tokens themselves are priced provider-side, never re-estimated. |
| other       | The residual when nothing was detected (0 when attachments were - it goes to `media` then). |

The sum of the categories is the measured prompt. The window shown in
percentages is the USABLE window: the model's stated context limit minus the
reserve kept for its output, so a fully-measured session still reads below
100%.

## Reading the surfaces

- **Desktop panel** - the full picture: this session's total and window %,
  the category table (or rings), and the session family (subagents), each
  with its own window and model. The `rings / bars` toggle shows the same
  numbers as a donut or a table; one shared color legend teaches the palette.
  A `?` button beside the toggle expands this same category table in place,
  so the basics are one click away inside opencode.
- **Rings** - one ring per session, one arc per category, colors matching
  the legend everywhere. The root ring's side legend teaches the palette
  (name, value, share); each subagent card shows a ring with its own total in
  the hole, plus the agent name, the model, the window share and the
  start/last times. The cards pack several per row (a grid), with the printed
  `under <parent>` label replacing the tree indent (click it to scroll to that
  parent's card and flash it; everything stays in this panel). Hover an
  arc for its name and share. A plain gray ring with "no data yet" means the
  session has not been measured yet.
- **TUI** - `/cx` opens the panel in the terminal; the sidebar and the
  composer capsule show the live total while you type, and the sidebar plus
  the panel's compact line add a `~46.0k to compaction (23%)` marker (how much
  of the window is still left; the capsule turns amber/red near that trigger).
  A session that has not
  been measured yet (or aged out of the bounded state file) still shows a
  live estimate in `/cx`, not just "no data yet".
- **`/context-diff`** - the delta vs the previous measurement: what grew or
  shrank since the last request.
- **`%TEMP%\context-breakdown.log`** - the full table after each measurement,
  with a calibration line `table=... exact=... (ok)` (the estimate reconciles
  with the provider's exact input) and an `opencode://session/<id>` link to
  reopen the measured session.

## Small print

- Sessions measured before 2.0.4 carry no start stamp: the panel shows
  `~MM-DD HH:MM:SS` (last activity, the tilde marks the fallback) until the
  session is re-measured.
- When the window fills, opencode compacts (compresses) the history; after a
  compaction the categories drop and the percentage falls. The **lifetime** line
  (`/cx` and the Desktop panel) is the exception: it is the session's CUMULATIVE
  token spend from the host's `session.usage.updated` totals (prompt incl. cache
  + output + reasoning), summed over the whole family, and it does NOT reset on
  compaction.
- State lives in `%TEMP%\opencode-context-indicator-state.json` (one record
  per session, LRU-capped). Deleting it is safe - the plugin rebuilds it on
  the next measurement.
