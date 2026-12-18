// gui/init.js
//
// The Desktop GUI part (`./gui-experimental`) as a Psychoscript plugin
// (backlog OI-2, 2.1.5). OpenCode Desktop 2.6+ loads this folder through
// plugin.toml: the VM runs CommonJS only, provides no DOM/Solid/Node, and
// calls every render callback synchronously. This file replaces the legacy
// Electron .cjs bundle (gui/*.tsx + vite build), which the host refuses to
// execute since Desktop 2.6.0.
//
// `setup` runs once per window and contributes the side-panel tab, the two
// palette/slash commands, the two `+` menu entries and the composer pill.
// Data flows one way: the window has no filesystem access, so every number
// comes from the server part through the RPC contract in lib/rpc.js
// (Server.RpcAsync("context-indicator", "family", { sessionID }) ->
// POST /api/rpc/context-indicator/family). The reply envelope is
// host-dependent: Desktop 2.6.3 wraps the payload as
// { ok, status, json: { output: payload }, text } while older bridges put the
// payload into json directly - fetchFamily unwraps { output } when present.
// Rows are normalized with
// gui-format.js (the lib/rpc.js key list) before any render sees them.
//
// Reactivity: render callbacks must be SYNCHRONOUS, so the panel pushes
// state changes through ctx.CreateSignal() versions - a signal fire bumps
// its Version(), the render's view.Memo(key, version, build) rebuilds only
// when that version string changes, and an unchanged frame costs no script
// call. The composer pill is re-shown by the host after every signal fire.
//
// What deliberately did NOT survive the migration (SVG/CSS is gone from the
// VM): the donut arcs (lib/donut.js) shrink to a ui.progressCircle for the
// root plus text rows everywhere; the bars' proportional fill strips become
// plain label/value/share rows; the "jump to card + flash" animation becomes
// a no-op (everything is already listed in one column). Formats, thresholds,
// sort modes, collapse, pagination, tails and the honest n/a wordings are
// ported 1:1 - the gate (h) smoke pins them.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const format = require("./gui-format.js");
const nameColor = require("./gui-name-color.js");
const categoryColor = require("./gui-category-color.js");

const { fmt, num } = format;

const PANEL_ID = "context";
const ICON = "window-analytics";
const TITLE = "Context";
// The panel polls the routed session faster than the pill: the pill is visible
// in every session while the panel is only read when its tab is open. Two
// loops, as in the legacy bundle.
const PANEL_POLL_MS = 1500;
const PILL_POLL_MS = 5000;
// B22: the pill tones are anchored to the COMPACTION TRIGGER like the TUI
// capsule (lib/tui-data.js COMPACTION_*_LEFT_PERCENT = 25/10): they mean
// "approaching compaction" - warning when <= 25% of the usable window is LEFT,
// danger at <= 10% (boundary inclusive). lib/tui-data.js is a node module the
// VM cannot require, so the two numbers are MIRRORED here on purpose; a
// divergence would read as a bug.
const PILL_WARN_LEFT_PERCENT = 25;
const PILL_DANGER_LEFT_PERCENT = 10;

// Order matters: the biggest movers (system prompt and tool schemas are fixed
// cost, the conversation grows) read top-down like the TUI panel.
const CATEGORIES = [
  ["system", "System"],
  ["toolSchemas", "Tool schemas"],
  ["user", "User"],
  ["assistant", "Assistant"],
  ["reasoning", "Reasoning"],
  ["toolArgs", "Tool args"],
  ["toolOut", "Tool output"],
  ["media", "Media"],
  ["other", "Other"],
];

// One-line meanings for the in-panel help block (the essence of
// docs/basics.md): a user must not have to leave the panel to learn what a
// category counts. Kept short - the side region is narrow.
const CAT_HELP = {
  system: "system prompt (host + agent instructions)",
  toolSchemas: "definitions of the tools the model can call",
  user: "your messages, pasted code and files (tool results have their own row)",
  assistant: "the model's visible replies",
  reasoning: "the model's hidden thinking",
  toolArgs: "JSON arguments sent with tool calls",
  toolOut: "what tools returned - files, command output",
  media: "residual attributed to detected attachments (images/files); never token-estimated provider-side",
  other: "the residual when nothing was detected (0 when attachments were - it goes to Media then)",
};

// Short category labels for the compact lines under a subagent row and under
// the family total - the same letters the TUI log uses (u/a/r/t).
const CAT_SHORT = [
  ["system", "s"],
  ["toolSchemas", "ts"],
  ["user", "u"],
  ["assistant", "a"],
  ["reasoning", "r"],
  ["toolArgs", "t"],
  ["toolOut", "to"],
  ["media", "m"],
  ["other", "o"],
];

// The per-row category line, split into label/value pairs so the value can be
// rendered brighter than its label. Only measured categories, so a session
// without reasoning does not print a zero it never had. `key` rides along so
// the renderer can pull the category's stable palette color.
function catParts(row) {
  return CAT_SHORT.filter((pair) => (num(row[pair[0]]) || 0) > 0).map((pair) => ({
    key: pair[0],
    label: pair[1],
    value: fmt(row[pair[0]] || 0),
  }));
}

// A category that measured zero costs a row and says nothing: zero rows are
// dropped, but the full nine-row layout is kept when NOTHING is measured, so
// a freshly created session does not collapse into an empty block.
function visibleCategories(row) {
  const shown = CATEGORIES.filter((pair) => (num(row[pair[0]]) || 0) > 0);
  return shown.length > 0 ? shown : CATEGORIES;
}

// The rings LEGEND list (2.1.3 owner rework): Media is a true 9th category,
// so the legend lists it even at 0 ("Media 0"). Every other zero category
// keeps the "only measured rows" rule above; Media is inserted at its fixed
// position (before Other) when the filter dropped it.
function legendCategories(row) {
  const shown = visibleCategories(row);
  if (shown.some((pair) => pair[0] === "media")) return shown;
  const media = CATEGORIES.find((pair) => pair[0] === "media");
  if (!media) return shown;
  const at = shown.findIndex((pair) => pair[0] === "other");
  if (at === -1) return shown.concat([media]);
  return shown.slice(0, at).concat([media], shown.slice(at));
}

// "provider/model" for the header TOOLTIP; the visible header stays the bare
// model id.
function modelLabel(row) {
  const model = row.modelID || "unknown model";
  return row.providerID ? `${row.providerID}/${model}` : model;
}

// The muted "(n items, ~X kB)" detail for the Media category row; empty
// string when there is no media. The fields are optional on the wire (an
// older server does not emit them); normalizeRow already flattened them to 0.
function residualMediaDetail(row) {
  return format.mediaDetail(num(row.mediaItems), num(row.mediaBytes));
}

// Date + time for the measurement/start/last labels: a HH:MM:SS alone cannot
// tell a session measured or started today from one from last week. Visible
// text is MM-DD HH:MM:SS (year omitted to fit the narrow column); the tooltip
// carries the full YYYY-MM-DD HH:MM:SS. Deterministic LOCAL time, built from
// the Date getters instead of toLocaleTimeString(): the latter follows the
// host locale (AM/PM, dotted separators, seconds dropped) and made the
// pill/panel text differ from the TUI sidebar on the same machine.
function stamp(iso) {
  if (!iso) return "?";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "?";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return "?";
  }
}

function fullStamp(iso) {
  if (!iso) return "?";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "?";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return "?";
  }
}

function percent(part, total) {
  if (!total || total <= 0) return "";
  return `${((part / total) * 100).toFixed(0)}%`;
}

// The sort cycle: tree -> size -> start -> recent -> tree. Labels stay short
// because the control sits in a narrow header row.
const SORT_MODES = ["tree", "size", "start", "recent"];

function sortLabel(mode) {
  return mode === "tree"
    ? "tree"
    : mode === "size"
      ? "by size"
      : mode === "start"
        ? "by start"
        : "by last reply";
}

function nextSort(mode) {
  const at = SORT_MODES.indexOf(mode);
  return SORT_MODES[(at + 1) % SORT_MODES.length];
}

// Stable row identity across polls. The RPC builds fresh objects every 1.5 s;
// reusing the previous object when every field is identical keeps view.Memo
// caches warm and skips node rebuilds for a family that did not change.
function sameRow(a, b) {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const key of ka) if (a[key] !== b[key]) return false;
  return true;
}

function reconcileRows(prev, next) {
  if (prev.length === 0) return next;
  const byId = new Map();
  for (const row of prev) byId.set(row.sessionID, row);
  let changed = prev.length !== next.length;
  const out = next.map((row) => {
    const old = byId.get(row.sessionID);
    if (old && sameRow(old, row)) return old;
    changed = true;
    return row;
  });
  if (!changed && out.every((row, i) => row === prev[i])) return prev;
  return out;
}

// ---------------------------------------------------------------------------
// Small ui helpers. The VM has no JSX in a .js file, so every node is a
// ui.* call. Colors come from the two palette ports; dim text uses the
// theme's semantic tokens so the panel follows the Desktop theme.
// ---------------------------------------------------------------------------

/** @type {UiTextProps} */
const dim = { color: "text-weak" };

function textNode(content, props) {
  return ui.text(content, props || undefined);
}

// The two palettes serialize to #RRGGBB (the host's Color takes a semantic
// token or a hex literal); ui.hex() hands the string over as a HexColor.
const catColor = (key) => ui.hex(categoryColor.categoryColorCss(key));
const agentColor = (name) => ui.hex(nameColor.nameColorCss(name, "agent"));
const modelColor = (name) => ui.hex(nameColor.nameColorCss(name, "model"));

// The build marker the panel prints in its footer ("vm x.y.z"): the owner's
// per-bump trust check - the panel's own text proves which build is actually
// rendering (a stale Enable keeps showing the old number).
const GUI_VERSION = "2.2.0";

// (dominantCatColor retired in 2.2.0: the header indicator ring and the
// single-color card rings are gone - every dial now stacks per-category
// arcs via dialLayers, so there is no single-color ring left to color.)

// A pressable row: ui.box carries onPress (UiTextProps has none). The @type
// annotation keeps the literals narrow ("button" stays a Role, not a widened
// string) - checkJs checks these object shapes.
function pressable(content, title, onPress, extra, textExtra) {
  /** @type {UiBoxProps} */
  const props = { role: "button", label: title, help: title, onPress: onPress };
  if (extra) Object.assign(props, extra);
  // A string/number becomes a plain text node; a prebuilt node (e.g. a
  // ui.rich label with an underlined segment) passes through as-is -
  // ui.text drops the underline prop (it only exists on rich segments).
  const label =
    typeof content === "string" || typeof content === "number"
      ? textNode(content, textExtra)
      : content;
  return ui.box(props, [label]);
}

module.exports = plugin.defineWindow(function setup(ctx) {
  const Server = ctx.GetService("Server");
  const Store = ctx.GetService("Store");
  const Sessions = ctx.GetService("Sessions");
  const Tabs = ctx.GetService("Tabs");
  const Layout = ctx.GetService("Layout");

  // The persisted visibility of the usage pill (issue #1 / 2.1.2). The host
  // loads declared global stores BEFORE setup and keeps them across Desktop
  // restarts, so the toggle survives an app restart. The store shape is the
  // `{ visible }` wrapper (declared in plugin.toml [[stores]]).
  const pillStore = Store.Value("pill", { visible: true });

  // Version signals: every state change the render reads fires one, and the
  // memo version strings below key off their Version() counters.
  const panelSignal = ctx.CreateSignal();
  const pillSignal = ctx.CreateSignal();

  // --- panel state (per window; per-session parts reset on session switch) --
  let panelSessionID = "";
  let panelRows = [];
  let panelCross = null;
  let panelError = "";
  let panelLoaded = false;
  let panelMaxRows = format.maxFamilyRows();
  let panelExpanded = false;
  let panelExtraPages = 0;
  let panelCollapsed = new Set();

  // The click-to-flash parent link's state: the card id to highlight and the
  // wall-clock instant the highlight ends. In-memory per instance (cosmetic).
  // The panel poll re-renders at least every PANEL_POLL_MS, so the highlight
  // dies on the first build past `until` even if the VM offers no timers;
  // renderPanel clears the expired entry at the top of every build.
  const cardFlash = { id: null, until: 0 };
  let panelSortMode = "tree";
  // Bars table vs the rings view. localStorage does not exist in the VM; the
  // choice lives for the window's lifetime and rides hot reloads via
  // BindHotState (a restart starts at bars, the readable default).
  let catView = "bars";
  let helpOpen = false;

  let panelTimer;
  let panelPending = false;
  let pillTimer;
  let pillPending = false;
  // The legacy bundle kept exactly ONE measured pill slot for the routed
  // session ("a pill must not describe a session it did not measure").
  let pillSlot = undefined;

  const connections = [];

  // --- data fetching --------------------------------------------------------
  const fetchFamily = async (sessionID) => {
    const response = await Server.RpcAsync("context-indicator", "family", {
      sessionID: sessionID,
    });
    if (!response || !response.ok) {
      const detail = response && response.error ? response.error : "no answer";
      throw new Error(detail);
    }
    // Host 2.6.3 stopped unwrapping the wire body's { output } wrapper: the
    // reply is now { ok, status, json: { output: payload }, text } (a raw
    // dump from the VM proved the shape). Older bridges put the payload into
    // response.json directly. Unwrap the wrapper when it is recognizably
    // present - both host generations keep working.
    const body = response.json;
    if (
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      body.output &&
      typeof body.output === "object" &&
      !Array.isArray(body.output) &&
      (Array.isArray(body.output.rows) ||
        (body.output.cross && typeof body.output.cross === "object"))
    ) {
      return body.output;
    }
    return body;
  };

  const refreshPanel = async (sessionID) => {
    if (!sessionID || panelPending) return;
    panelPending = true;
    let result;
    let fetchError;
    try {
      result = await fetchFamily(sessionID);
    } catch (err) {
      fetchError = err;
    }
    // M1 race guard: the panel session may have switched while the fetch was
    // in flight. The switch resets the state and re-arms fetching for the new
    // session (resetPanelSession), so a late response for the OLD session
    // must discard itself ENTIRELY: no row writes, no pending/loaded flips,
    // no signal fire - the switch owns the flags now. The identity check
    // mirrors the poll tick's own (the selected panel session, falling back
    // to the routed one), so the very first fetch - spawned before
    // resetPanelSession has ever run - still commits.
    if (sessionID !== (panelSessionID || routedSessionID())) return;
    try {
      if (fetchError) {
        throw fetchError;
      }
      const incoming = (Array.isArray(result && result.rows) ? result.rows : [])
        .map((row) => format.normalizeRow(row))
        .filter(Boolean);
      panelRows = reconcileRows(panelRows, incoming);
      // XS-1: the aggregate rides the same response (additive optional field
      // - an older server omits it and the line stays hidden).
      panelCross = (result && result.cross) || null;
      if (result && typeof result.maxRows === "number" && result.maxRows >= 0) {
        panelMaxRows = Math.floor(result.maxRows);
      }
      panelError = "";
    } catch (err) {
      // A missing server part, an older plugin build or a restarting server
      // all land here: keep the last rows, show the reason above.
      panelError = err && err.message ? err.message : String(err);
    } finally {
      panelPending = false;
      panelLoaded = true;
      panelSignal.Fire();
    }
  };

  const resetPanelSession = (sessionID) => {
    panelSessionID = sessionID;
    // M1: re-arm fetching for the new session NOW - the spawn right after
    // this reset must actually fetch instead of bouncing off a pending flag
    // left set by an in-flight fetch for the previous session.
    panelPending = false;
    panelRows = [];
    panelCross = null;
    panelError = "";
    panelLoaded = false;
    panelExpanded = false;
    panelExtraPages = 0;
    panelCollapsed = new Set();
    panelMaxRows = format.maxFamilyRows();
  };

  const routedSessionID = () => {
    try {
      const session = Sessions.Routed();
      return session && session.id ? session.id : "";
    } catch {
      return "";
    }
  };

  const refreshPill = async () => {
    const sessionID = routedSessionID();
    if (!sessionID) {
      pillSlot = undefined;
      pillSignal.Fire();
      return;
    }
    if (pillPending) return;
    pillPending = true;
    try {
      const result = await fetchFamily(sessionID);
      const rows = Array.isArray(result && result.rows) ? result.rows : [];
      const root = rows.length > 0 ? format.normalizeRow(rows[0]) : null;
      if (!root || root.usable <= 0) {
        pillSlot = undefined;
        pillSignal.Fire();
        return;
      }
      const share = (root.ctx / root.usable) * 100;
      // B22: the tone reads the distance to the compaction trigger (the
      // share of the usable window still LEFT); the label keeps the used
      // percentage. Mirrors composerStatus() in lib/tui-data.js.
      const leftPct = ((root.usable - root.ctx) / root.usable) * 100;
      pillSlot = {
        sessionID: sessionID,
        label: `${share.toFixed(0)}% ctx${root.est ? " (est)" : ""}`,
        tone:
          leftPct <= PILL_DANGER_LEFT_PERCENT
            ? "danger"
            : leftPct <= PILL_WARN_LEFT_PERCENT
              ? "warning"
              : undefined,
      };
    } catch {
      // No server part / restarting server: no pill rather than a stale number.
      pillSlot = undefined;
    } finally {
      pillPending = false;
      pillSignal.Fire();
    }
  };

  // Server events (session.* writes) refresh both loops between ticks: the
  // polls stay as the fallback, the events kill the latency.
  try {
    connections.push(
      Server.OnEvent("session.").Connect(() => {
        task.spawn(() => refreshPanel(panelSessionID || routedSessionID()));
        task.spawn(() => refreshPill());
      }),
    );
  } catch {
    /* an OnEvent-less host still has the polls */
  }

  // --- poll lifecycles -------------------------------------------------------
  const stopPanelPoll = () => {
    if (panelTimer !== undefined) {
      clearInterval(panelTimer);
      panelTimer = undefined;
    }
  };

  const startPanelPoll = () => {
    if (panelTimer !== undefined) return;
    const id = routedSessionID() || panelSessionID;
    if (id) task.spawn(() => refreshPanel(id));
    panelTimer = setInterval(() => {
      const current = panelSessionID || routedSessionID();
      if (current) task.spawn(() => refreshPanel(current));
    }, PANEL_POLL_MS);
  };

  const stopPillPoll = () => {
    if (pillTimer !== undefined) {
      clearInterval(pillTimer);
      pillTimer = undefined;
    }
  };

  // Applies a visibility to BOTH the render and the poll: hidden -> no pill
  // and no timer; visible -> an immediate refresh plus the poll. The state
  // arrives as a parameter on purpose: the toggle must not depend on reading
  // the store back right after writing it - the host applies the write in
  // call order, and a read-back right after is not part of the contract.
  const applyPillVisibility = (visible) => {
    if (!visible) {
      stopPillPoll();
      pillSlot = undefined;
      pillSignal.Fire();
      return;
    }
    if (pillTimer === undefined) {
      task.spawn(() => refreshPill());
      pillTimer = setInterval(() => task.spawn(() => refreshPill()), PILL_POLL_MS);
    }
  };

  // One toggle action for both entries: flip the persisted store, then apply
  // the new value. The next state is computed BEFORE the write and passed to
  // applyPillVisibility explicitly (no read-back dependency). The VM's
  // StoreValue has Set (no update-mutate form); Set with a fresh object
  // composes in call order exactly like the legacy update() did.
  const togglePill = () => {
    const next = !pillStore.Get().visible;
    pillStore.Set({ visible: next });
    applyPillVisibility(next);
  };

  // Start in the stored state: a restart with the pill hidden registers
  // everything but polls nothing. This read is safe here: the host loads
  // every declared global store BEFORE setup, so Get() never throws.
  applyPillVisibility(pillStore.Get().visible);

  // The panels' catView choice rides hot reloads; nothing else needs saving.
  try {
    ctx.BindHotState(
      () => ({ catView: catView }),
      (state) => {
        if (state && (state.catView === "bars" || state.catView === "rings")) {
          catView = state.catView;
        }
      },
    );
  } catch {
    /* hot-state is optional */
  }

  // Teardown: stop both polls and drop the event connection. The host
  // disconnects every connection after this signal anyway; clearing the
  // timers here keeps a disposed window from firing one more RPC.
  connections.push(
    ctx.Disposing.Connect(() => {
      stopPanelPoll();
      stopPillPoll();
      pillSlot = undefined;
    }),
  );

  // --- actions ---------------------------------------------------------------
  const openPanel = () => {
    try {
      Layout.OpenPanel(PANEL_ID);
    } catch {
      /* the panel tab opens on the next layout pass at worst */
    }
  };

  // Open a subagent's own session tab, as clicking it in the session list
  // does. Warn once per window: a host without Tabs should not flood the
  // console when a user clicks several rows.
  let warnedTabApi = false;
  const openSession = (row) => {
    try {
      Tabs.Open({ sessionId: row.sessionID, focus: true });
    } catch (err) {
      if (!warnedTabApi) {
        warnedTabApi = true;
        try {
          console.warn(
            "[context-indicator] Tabs.Open is unavailable: subagent rows cannot open their session",
            err,
          );
        } catch {
          /* console is best-effort */
        }
      }
    }
  };

  const toggleRoot = () => {
    const rootRow = panelRows[0];
    if (!rootRow) return;
    const rootID = rootRow.sessionID;
    panelCollapsed = panelCollapsed.has(rootID) ? new Set() : new Set([rootID]);
    panelSignal.Fire();
  };

  const toggleCollapsed = (sessionID) => {
    const wasCollapsed = panelCollapsed.has(sessionID);
    const next = new Set(panelCollapsed);
    if (wasCollapsed) next.delete(sessionID);
    else next.add(sessionID);
    panelCollapsed = next;
    // Expanding a branch whose children sit past the visible page would
    // change no row (the original "nothing happens" report): grow the page
    // once so the rows the caret promises are actually shown. DFS keeps
    // ordinary branches adjacent, so this only fires at the page boundary.
    if (wasCollapsed) {
      const shownIDs = new Set(listShown().map((r) => r.sessionID));
      const kids = childMap().get(sessionID) || [];
      if (kids.length > 0 && !kids.some((kid) => shownIDs.has(kid))) {
        panelExtraPages += 1;
      }
    }
    panelSignal.Fire();
  };

  // --- derived panel data (pure reads of the state above) --------------------

  const rootRow = () => panelRows[0];

  // Collapse hides a branch's descendants in EVERY sort mode: filter first,
  // then order, then cap. `limit` is the cap (optionally one page at a time,
  // or lifted entirely by "Show all"), so the total, the tail and the
  // controls never disagree.
  const visibility = () => format.familyVisibility(panelRows, panelCollapsed);
  const pageSize = () => Math.max(1, panelMaxRows);
  // The rings column packs narrower rows, so the same cap would hide more of
  // a tall family below the fold; rings shows three pages up front. The bars
  // view keeps the server's cap untouched. (The legacy rings grid factor.)
  const ringsPageFactor = 3;
  const visibleLimit = () =>
    panelExpanded
      ? Number.MAX_SAFE_INTEGER
      : (panelMaxRows + panelExtraPages * pageSize()) *
        (catView === "rings" ? ringsPageFactor : 1);
  const listShown = () => {
    const limit = visibleLimit();
    const visible = visibility().visible;
    if (panelSortMode === "size") {
      const split = format.splitFamily(visible, limit);
      return split.shown;
    }
    const kids = format.sortFamilyRows(visible.slice(1), panelSortMode);
    return kids.slice(0, limit);
  };
  const listHidden = () => {
    const limit = visibleLimit();
    const visible = visibility().visible;
    if (panelSortMode === "size") {
      return format.splitFamily(visible, limit).hidden;
    }
    const kids = format.sortFamilyRows(visible.slice(1), panelSortMode);
    return kids.slice(limit);
  };

  const childCount = () => Math.max(0, panelRows.length - 1);
  const canExpand = () =>
    listHidden().length > 0 ||
    panelExpanded ||
    panelExtraPages > 0 ||
    visibility().hidden > 0;

  const childMap = () => {
    const map = new Map();
    for (const row of panelRows) {
      const pid = row.parentID;
      if (!pid || pid === row.sessionID) continue;
      const kids = map.get(pid);
      if (kids) kids.push(row.sessionID);
      else map.set(pid, [row.sessionID]);
    }
    return map;
  };
  const childCountOf = (sessionID) => {
    const kids = childMap().get(sessionID);
    return kids ? kids.length : 0;
  };

  const subtrees = () => format.subtreeTotals(panelRows);
  const subtreeOf = (sessionID) => subtrees().get(sessionID);

  // Depth per session. Prefer the server's resolved depth (it counts phantom
  // intermediate hops the client cannot see); fall back to a walk over the
  // wire rows when talking to an older server that does not emit it.
  const depths = () => {
    const map = new Map();
    for (const row of panelRows) {
      const d =
        typeof row.depth === "number" && row.depth >= 0
          ? row.depth
          : format.familyDepth(panelRows, row.sessionID);
      map.set(row.sessionID, d);
    }
    return map;
  };
  const depthOf = (sessionID) => {
    const d = depths().get(sessionID);
    return d || 0;
  };
  const parentLabel = (row) => {
    const parent = panelRows.find((r) => r.sessionID === row.parentID);
    return parent ? parent.agent || "session" : "root";
  };

  // Whole family: every session's own context usage added up. Labelled in the
  // UI as a sum across windows, because each subagent has its own window.
  const familyTotal = () => format.sumCtx(panelRows);
  // Cumulative lifetime spend across the whole family (all tokens, survives
  // compaction) - distinct from the window sum above.
  const familyLifetime = () => format.sumLifetime(panelRows);

  // XS-1 (2.1.4, upstream request #58024): cross-session aggregate over every
  // session the plugin measured for the whole state.json snapshot. The line
  // renders only when the snapshot measured at least one session. The honest
  // wordings mirror the TUI panel's muted n/a: a figure the server could not
  // compute is absent on the wire and renders "n/a" / "not reported" - never
  // a fabricated 0%.
  const crossVisible = () => {
    const stats = panelCross;
    return stats && num(stats.sessions) > 0 ? stats : null;
  };
  const crossHitLabel = () => {
    const rate = panelCross ? panelCross.hitRate : undefined;
    return rate != null ? `hit ${Math.round(rate * 100)}%` : "hit n/a";
  };
  const crossLifetimeLabel = () => {
    const total = panelCross ? panelCross.lifetimeTokens : undefined;
    return total != null ? `lifetime ${fmt(total)} tok` : "lifetime not reported";
  };

  // Tail summary for the "+N more" row when some children are hidden.
  const tail = () => format.familyTail(listHidden(), familyTotal());

  // Whole family's category sum, the same "family cats" line the TUI log
  // prints: DESCENDANTS only (the root's own categories are already the nine
  // rows above).
  const familyCatParts = () => {
    const totals = {
      system: 0,
      toolSchemas: 0,
      user: 0,
      assistant: 0,
      reasoning: 0,
      toolArgs: 0,
      toolOut: 0,
      media: 0,
      other: 0,
    };
    for (const row of panelRows.slice(1)) {
      for (const pair of CAT_SHORT) {
        totals[pair[0]] += num(row[pair[0]]);
      }
    }
    return catParts(totals);
  };

  // --- render ----------------------------------------------------------------

  const mutedText = (content, help) => {
    const props = Object.assign({}, dim);
    if (help) props.help = help;
    return ui.text(content, props);
  };

  const categoryBarRow = (pair, row) => {
    const value = num(row[pair[0]]);
    const detail =
      pair[0] === "media" && residualMediaDetail(row) !== ""
        ? residualMediaDetail(row)
        : "";
    const label = ui.text(pair[1], {
      color: catColor(pair[0]),
      // The fixed label column: every track starts at the same x (the
      // legacy table's alignment).
      w: 96,
      truncate: true,
      help:
        pair[0] === "media" && detail
          ? "Media detected in the measured payload (items + bytes). The media number is the residual attributed to those parts - media tokens themselves are priced provider-side, never re-estimated."
          : undefined,
    });
    // The legacy Electron panel drew the proportional fill strips with CSS.
    // The VM has no CSS, and the contract's `${number}%` UiSize is DEAD in
    // the runtime (binary-verified: no percent parser anywhere in the host
    // and no host plugin ever passes a percent width), so the split rides
    // the host's own flex mechanism instead: `grow` shares. The track is a
    // surface-3 row (the palette's control-track token; container fill is
    // what the host's own 1pt dividers use), and the colored segment and
    // the clear rest split the free space at the category's share of the
    // context.
    const share =
      row.ctx > 0 ? Math.min(100, Math.max(0, (value / row.ctx) * 100)) : 0;
    // The legacy cluster: the strip does NOT span the middle - it sits in a
    // right-aligned [strip][value][%] group with all the free space to the
    // LEFT of it. The spacer is a box (grow on text leaves is not trusted);
    // the track is fixed-width and the colored segment splits it by share.
    const strip = ui.row({ w: 130, h: 6, minW: 0, fill: "surface-3" }, [
      ui.box({ h: 6, grow: share, minW: 0, fill: catColor(pair[0]) }),
      ui.box({ h: 6, grow: 100 - share, minW: 0 }),
    ]);
    // The media residual detail ("(1 items, ~63.8 kB)") rode in the value
    // column and pushed the right-aligned strip cluster out of alignment
    // with the other rows (live 13.png) - it lives in the value's tooltip
    // now; every row's strip starts at the same x again.
    const children = [
      label,
      ui.box({ grow: 1, minW: 0 }),
      strip,
      ui.text(fmt(value), {
        w: 52,
        truncate: true,
        help: detail ? `media residual ${detail}` : undefined,
      }),
      ui.text(percent(value, row.ctx), dim, { w: 34, truncate: true }),
    ];
    return ui.row({ gap: 8, w: "full", align: "center" }, children);
  };

  const ringsLegendRow = (pair, row) => {
    const value = num(row[pair[0]]);
    // The legacy legend's shape: a colored dot, the label in the base ink
    // (the label column grows, pushing the value/share to the right edge),
    // then the same fixed value/share columns as the bars table.
    return ui.row({ gap: 8, align: "center", w: "full" }, [
      ui.box({ w: 8, h: 8, radius: 4, fill: catColor(pair[0]) }),
      ui.text(pair[1], { grow: 1, minW: 0, truncate: true }),
      ui.text(fmt(value), { w: 52, truncate: true }),
      ui.text(percent(value, row.ctx), dim, { w: 34, truncate: true }),
    ]);
  };

  const helpBlock = () => {
    const lines = [
      mutedText(
        "Estimates (~4 chars/token latin; Cyrillic ~2.5), measured before every model request.",
      ),
    ];
    for (const pair of CATEGORIES) {
      lines.push(
        ui.row({ gap: 6 }, [
          ui.text(pair[1], { color: catColor(pair[0]) }),
          ui.text(` - ${CAT_HELP[pair[0]]}`, dim),
        ]),
      );
    }
    lines.push(mutedText("Window % is usable: the limit minus the output reserve."));
    return ui.col({ gap: 2 }, lines);
  };

  // The stacked dial, shared by the root donut and the rings cards' minis:
  // per-category cumulative arcs pinned over one another (the VM has no SVG
  // and no multi-segment widget). Paint law LIVE-PROVEN on the owner's dial
  // (14.png): the host paints the LAST child on top - the neutral rim
  // emitted last covered the whole dial grey. So the rim goes FIRST (the
  // deepest layer)
  // and the cumulative arcs follow from the LARGEST to the SMALLEST: every
  // later arc paints over the ones below it, the smallest cumulative lands
  // on top, and each band segment reads in its own category's color; the
  // rim keeps only the rounding-remainder sliver, like the legacy's
  // unlabeled rest. Tracks are fully transparent (#RRGGBBAA is a legal hex
  // form). The stroke is in the ring's OWN units (10 at 104pt rendered a
  // filled pie); 1.5 - the host's own compact ratio - measures the legacy
  // band: the 16.jpg donut's colored band is ~9% of its diameter (~9.7pt at
  // 104, ~4pt at the 44 minis); the previous 3 drew it twice that thick.
  const DIAL_STROKE = 1.5;
  const dialLayers = (row, size, label, help) => {
    const segs = [];
    let cum = 0;
    for (const pair of legendCategories(row)) {
      const share =
        row.ctx > 0 ? Math.min(100, (num(row[pair[0]]) / row.ctx) * 100) : 0;
      if (share <= 0) continue;
      cum = Math.min(100, cum + share);
      segs.push({ key: pair[0], cum });
    }
    const pin = (circle) =>
      ui.box({ pin: { top: 0, left: 0 }, w: size, h: size }, [circle]);
    // The legacy donut's dark separators: between neighboring segments the
    // legacy dial shows a thin background-colored gap. The VM's arcs always
    // start at 12 o'clock (no start-angle prop), so a gap AT a boundary can
    // only be drawn as a dark cumulative arc one gap-step PAST the boundary,
    // emitted AFTER the larger arc (it shows over that arc's tail) and
    // BEFORE the smaller one (which paints back over everything below its
    // own edge). The gap is a fixed slice of arc LENGTH, so its percentage
    // share scales with 1/size (114/size is ~3px of band at any diameter).
    // Sub-gap slivers keep their color - a separator would swallow them.
    const gap = 114 / size;
    const layers = [
      pin(
        ui.progressCircle({
          percentage: 100,
          size,
          strokeWidth: DIAL_STROKE,
          track: "surface-4",
          progress: "surface-4",
          label,
          help,
        }),
      ),
    ];
    for (let i = segs.length - 1; i >= 0; i--) {
      if (i < segs.length - 1 && segs[i + 1].cum - segs[i].cum > gap * 2) {
        layers.push(
          pin(
            ui.progressCircle({
              percentage: Math.min(100, segs[i].cum + gap),
              size,
              strokeWidth: DIAL_STROKE,
              track: ui.hex("#00000000"),
              progress: "bg-base",
            }),
          ),
        );
      }
      layers.push(
        pin(
          ui.progressCircle({
            percentage: segs[i].cum,
            size,
            strokeWidth: DIAL_STROKE,
            track: ui.hex("#00000000"),
            progress: catColor(segs[i].key),
          }),
        ),
      );
    }
    return layers;
  };

  // The legacy rings card's mini donut (7.jpg): the same stacked layers at
  // card scale, the session's ctx alone in the hole (the legacy mini prints
  // no percent - the share sits on the name row's right edge).
  const miniDial = (child) =>
    ui.box(
      { w: 44, h: 44 },
      [
        ...dialLayers(child, 44, `context breakdown, total ${fmt(child.ctx)}`),
        ui.box(
          { pin: { top: 16, left: 0, right: 0 }, w: 44, raise: true },
          [
            ui.text(fmt(child.ctx), {
              size: 9,
              weight: "semibold",
              textAlign: "center",
              w: "full",
            }),
          ],
        ),
      ],
    );

  // The legacy tile's stamp rows (16.jpg): the letter, the date and the
  // clock time sit in FIXED-width columns, so the "s" and "l" rows' dates
  // and times align vertically. A proportional font gives "s" and "l"
  // different widths - the plain concatenated strings slid every date after
  // them apart (live 17.png). stamp() prints "MM-DD HH:MM:SS"; the split is
  // safe ("?" degrades to "? / --:--:--").
  const stampCols = (letter, iso, fallback, help) => {
    const parts = String(stamp(iso)).split(" ");
    return ui.row({ gap: 0 }, [
      ui.text(letter, Object.assign({}, dim, { size: 10, w: 9 })),
      ui.text(
        `${fallback ? "~" : ""}${parts[0]}`,
        Object.assign({}, dim, { size: 10, w: 33 }),
      ),
      ui.text(
        parts.length > 1 ? parts.slice(1).join(" ") : "--:--:--",
        Object.assign({}, dim, { size: 10, truncate: true, help }),
      ),
    ]);
  };

  const subagentRow = (child) => {
    const depth = depthOf(child.sessionID);
    const kids = childCountOf(child.sessionID);
    const isCollapsed = panelCollapsed.has(child.sessionID);
    const parts = [];

    // The name row: caret (only sessions with children - the legacy drew no
    // arrow on childless cards), depth badge and the colored agent name.
    // The "under <parent>" link is NOT here: the pre-VM panel printed it as
    // its OWN line on the card (see the rings branch below).
    const nameParts = [];
    if (kids > 0) {
      nameParts.push(
        pressable(
          isCollapsed ? "\u25B8" : "\u25BE",
          isCollapsed ? "Expand this branch" : "Collapse this branch",
          () => toggleCollapsed(child.sessionID),
        ),
      );
    }
    // The depth badge is a BARS-view extra: the compact rings tile has no
    // room for it (the legacy tile carries none).
    if (depth >= 2 && catView !== "rings") {
      nameParts.push(ui.text(`L${depth}`, dim));
    }
    nameParts.push(
      ui.text(child.agent || "sub", {
        color: agentColor(child.agent),
        help: modelLabel(child),
      }),
    );

    if (catView === "rings") {
      // THE LEGACY RINGS TILE (16.jpg): a compact fixed-width card in a
      // wrapping grid - not a full-width row (the middle was dead space and
      // the share sat on the PANEL edge instead of the card's). Tile content
      // = the legacy card: mini donut with the ctx in its hole, agent name
      // with the window share on the tile's right edge, the model, the s/l
      // stamps. The tree extras (L-badge, "all N") stay in the bars view;
      // the caret stays - 76 sessions need the branch collapse. No chips -
      // the donut IS the tile's category read.
      if (child.usable > 0) {
        parts.push(
          ui.row({ gap: 8, align: "center" }, [
            miniDial(child),
            ui.col({ gap: 1, grow: 1, minW: 0 }, [
              ui.row({ gap: 4, w: "full", justify: "between" }, [
                ui.row({ gap: 4, grow: 1, minW: 0 }, nameParts),
                ui.text(percent(child.ctx, child.usable), dim),
              ]),
              child.modelID
                ? ui.text(child.modelID, {
                    color: modelColor(child.modelID),
                    size: 11,
                    truncate: true,
                  })
                : null,
              // [B27] The grid has no indent, so the parent link is spelled
              // out on the card itself (the tooltip alone was too easy to
              // miss) - the pre-VM panel's hook-arrow line, restored
              // verbatim from git (49fc48d): its OWN line between the model
              // and the stamps, "↳ under <parent>", rings view only (the
              // bars card carries the indent + the L-badge instead).
              // Depth-1 sessions sit under the root - the legacy card prints
              // no link for them. The old line jumped to the parent's card;
              // the plugin VM has no scroll-to-card, so a click FLASHES the
              // parent card's fill for about a second instead (the poll
              // re-render past the deadline turns it off; a setTimeout, if
              // the VM provides one, fires the clearing refresh exactly).
              ...(depth >= 2
                ? [
                    pressable(
                      `\u21B3 under ${parentLabel(child)}`,
                      `Highlight the ${parentLabel(child)} card (parent session ${child.parentID})`,
                      () => {
                        cardFlash.id = child.parentID;
                        cardFlash.until = Date.now() + 1100;
                        if (typeof setTimeout === "function") {
                          setTimeout(() => {
                            if (
                              cardFlash.id !== null &&
                              Date.now() >= cardFlash.until
                            ) {
                              cardFlash.id = null;
                              const current =
                                panelSessionID || routedSessionID();
                              if (current) {
                                task.spawn(() => refreshPanel(current));
                              }
                            }
                          }, 1200);
                        }
                      },
                      undefined,
                      { color: "text-weak", size: 10, truncate: true },
                    ),
                  ]
                : []),
              // The legacy-aligned s/l rows: letter, date and time in fixed
              // columns (stampCols, above) - the dates and the clock times
              // line up between the rows like the legacy tile's.
              stampCols(
                "s",
                child.startedAt || child.updatedAt,
                !child.startedAt,
                child.startedAt
                  ? `start ${fullStamp(child.startedAt)}`
                  : `start ~${fullStamp(child.updatedAt)} (no first-write stamp - entry written by an older plugin build; showing last activity instead)`,
              ),
              stampCols(
                "l",
                child.updatedAt,
                false,
                `last ${fullStamp(child.updatedAt)}`,
              ),
            ]),
          ]),
        );
      } else {
        // No usable window measured: the tile degrades to the name and the
        // stamps (the donut needs a denominator).
        parts.push(ui.col({ gap: 1 }, [...nameParts, mutedText("no window")]));
      }
    } else {
      parts.push(ui.row({ gap: 4 }, nameParts));

      // The value row stretches the card's full width with the share (and the
      // subtree total) at the right edge, so the numbers align across cards.
      const rightParts = [];
      if (child.usable > 0) {
        rightParts.push(ui.text(percent(child.ctx, child.usable), dim));
      }
      const subtree = subtreeOf(child.sessionID);
      if (subtree && subtree.sessions > 1) {
        rightParts.push(
          ui.text(`all ${fmt(subtree.ctx)}`, {
            help: `own ${fmt(child.ctx)} + ${subtree.sessions - 1} descendant session(s) = ${fmt(subtree.ctx)} total (each session has its own window)`,
          }),
        );
      }
      parts.push(
        ui.row({ gap: 6, w: "full", justify: "between" }, [
          ui.text(fmt(child.ctx), {}),
          ui.row({ gap: 6 }, rightParts),
        ]),
      );

      // Per-row category chips (measured categories only) - boxed like the
      // family chips; the bare letter+value run read as one unreadable blob.
      const chips = catParts(child);
      if (chips.length > 0) {
        parts.push(
          ui.row(
            // Chip spacing: gap 4 read as "too close together" (live note) -
            // the boxed chips breathe at 7.
            { gap: 7, wrap: true },
            chips.map((part) =>
              ui.row({ gap: 4, pad: 4, radius: 6, fill: "surface-2" }, [
                ui.text(part.label, { color: catColor(part.key), size: 11 }),
                ui.text(part.value, { size: 11 }),
              ]),
            ),
          ),
        );
      }

      // Start / last times. Entries written before 2.0.4 carry no startedAt
      // and are only re-stamped when that session is measured again - old
      // subagent sessions never are. A tilde marks the honest fallback: last
      // activity, not a known start. Both labels carry the DATE (MM-DD
      // HH:MM:SS visible, full YYYY-MM-DD in the title) so a session from
      // last week is not confused with a HH:MM:SS today.
      parts.push(
        ui.row({ gap: 8 }, [
          ui.text(
            `start ${child.startedAt ? stamp(child.startedAt) : `~${stamp(child.updatedAt)}`}`,
            {
              help: child.startedAt
                ? `start ${fullStamp(child.startedAt)}`
                : `start ~${fullStamp(child.updatedAt)} (no first-write stamp - entry written by an older plugin build; showing last activity instead)`,
            },
          ),
          ui.text(`last ${stamp(child.updatedAt)}`, {
            help: `last ${fullStamp(child.updatedAt)}`,
          }),
        ]),
      );
    }

    // The whole card opens the session; the inner caret and the under-link
    // stop at their own handlers (each pressable is its own box, so no
    // bubbling exists). The bars card indents by depth, so the tree reads as
    // a tree; the rings card is a REAL card (surface fill, radius, padding)
    // like the legacy's. A card whose session is the flash target wears the
    // hover fill for the moment the under-link's flash is live.
    const flashing =
      cardFlash.id === child.sessionID && Date.now() < cardFlash.until;
    const cardProps = /** @type {UiBoxProps} */ ({
      key: `sub-${child.sessionID}`,
      role: "button",
      label: `Open session ${child.sessionID}`,
      help: `Open session ${child.sessionID} \u00B7 depth ${depth} \u00B7 under ${parentLabel(child)}`,
      onPress: () => openSession(child),
      pl: (depth - 1) * 10,
    });
    if (flashing) {
      cardProps.fill = "surface-hover";
    }
    if (catView === "rings") {
      // The rings tile is a REAL card (surface fill, radius, padding) with a
      // FIXED width - the legacy grid tile (16.jpg): compact cards wrap onto
      // as many lines as the panel fits, and the share sits at the TILE's
      // right edge, not the panel's. 340pt packs THREE tiles per row at the
      // owner's panel width (the legacy panel shows three; the 200pt tile
      // packed five). NO depth indent: the grid flattens the tree, and a
      // per-depth padding made the mini donuts' left edges wander between
      // tiles (live note) - every tile's content starts at the same x.
      cardProps.fill = flashing ? "surface-hover" : "surface-1";
      cardProps.radius = 8;
      cardProps.pad = 8;
      cardProps.w = 340;
      cardProps.pl = 8;
    }
    return ui.col(cardProps, parts);
  };

  const renderPanel = () => {
    const children = [];

    // The click-to-flash highlight is momentary: a build that starts past
    // the flash's deadline renders the card normally again.
    if (cardFlash.id !== null && Date.now() >= cardFlash.until) {
      cardFlash.id = null;
    }

    if (!panelLoaded) {
      children.push(mutedText("Loading context..."));
      return ui.col({ gap: 10, pad: 12 }, children);
    }
    if (panelError) {
      children.push(mutedText(`Server part unavailable: ${panelError} (retrying)`));
    }
    const row = rootRow();
    if (!row) {
      if (!panelError) {
        children.push(
          mutedText(
            "No measurement yet. Send a prompt in this session and the numbers appear here.",
          ),
        );
      }
    } else {
      // Header: the colored model id on the left, the ctx-over-usable
      // numbers right-aligned (semibold) - exactly the legacy header (16.jpg
      // has no indicator icon next to the model name; the occupancy numbers
      // on the right carry the at-a-glance share).
      const headerLeft = [
        ui.text(row.modelID || "unknown model", {
          color: modelColor(row.modelID),
          size: 15,
          weight: "semibold",
          help: modelLabel(row),
        }),
      ];
      children.push(
        ui.row({ gap: 8, justify: "between", w: "full" }, [
          ui.row({ gap: 8 }, headerLeft),
          ui.text(
            `${fmt(row.ctx)}${row.usable > 0 ? ` / ${fmt(row.usable)} (${percent(row.ctx, row.usable)})` : ""}${row.est ? " (est)" : ""}`,
            { weight: "semibold" },
          ),
        ]),
      );

      // Categories header + the B30 help toggle on the left, the rings/bars
      // switch pinned to the right edge (the legacy section header's split).
      // The row must stretch (w: "full"): a row hugs its content by default,
      // and a hugging row cannot push its last child anywhere.
      children.push(
        ui.row({ gap: 8, justify: "between", w: "full" }, [
          ui.row({ gap: 6 }, [
            ui.text("CATEGORIES", dim),
            pressable(
              // underline lives on rich SEGMENTS (ui.text drops it) - the
              // legacy header's underlined affordances.
              ui.rich([{ text: "?", underline: true }], { color: "text-weak" }),
              "What do the categories mean?",
              () => {
                helpOpen = !helpOpen;
                panelSignal.Fire();
              },
            ),
          ]),
          pressable(
            ui.rich(
              [
                {
                  text: catView === "bars" ? "\u25CB rings" : "\u25AE bars",
                  underline: true,
                },
              ],
              {},
            ),
            catView === "bars"
              ? "Switch to context rings (donut per session)"
              : "Switch to the bars table",
            () => {
              catView = catView === "bars" ? "rings" : "bars";
              panelSignal.Fire();
            },
          ),
        ]),
      );
      if (helpOpen) children.push(helpBlock());

      if (catView === "rings") {
        // The legacy donut's read: per-category segments via the shared
        // stacked-dial helper (dialLayers, above - rim first, cumulative
        // arcs largest-to-smallest, per the live paint-law proof).
        const legend = [];
        // The legacy legend lists ALL NINE categories always (16.jpg), zeros
        // included; the dial's arcs still cover measured categories only.
        for (const pair of CATEGORIES) {
          legend.push(ringsLegendRow(pair, row));
        }
        const layers = dialLayers(
          row,
          104,
          `context breakdown, total ${fmt(row.ctx)}`,
          row.usable > 0
            ? `${fmt(row.ctx)} - ${percent(row.ctx, row.usable)} of the usable window`
            : `${fmt(row.ctx)}`,
        );
        // The legacy donut's center readout, pinned over the hole and raised
        // above the ring stack (raise beats the paint order; the block is
        // over-determined to a full 104 span and the lines center their own
        // glyphs with textAlign - no justify chain to hug).
        const center = ui.box(
          {
            pin: { top: 36, left: 0, right: 0 },
            w: 104,
            raise: true,
          },
          [
            ui.col({ gap: 1, w: "full" }, [
              ui.text(fmt(row.ctx), {
                size: 14,
                // Weight IS a contract prop (FontWeight: regular..bold) -
                // only the typeface family is a host ceiling.
                weight: "semibold",
                textAlign: "center",
                w: "full",
              }),
              // "of window" is back (the legacy center's wording). At size 9
              // the line spanned the whole hole and at high occupancy (95%,
              // live 17.png) touched the band on both sides; size 8 keeps
              // the wording with air around it at any percentage.
              ui.text(
                row.usable > 0
                  ? `${percent(row.ctx, row.usable)} of window`
                  : "no window",
                { textAlign: "center", size: 8, w: "full", color: "text-weak" },
              ),
            ]),
          ],
        );
        const dial = ui.box({ w: 104, h: 104 }, [...layers, center]);
        // The legend's rows are full-width with the label on grow, but the
        // wrappers must actually HAND them width: the row spans the panel
        // (w: full) and the legend column takes the REMAINDER after the
        // dial. FOURTH bite of the hug rule: w: "full" on the column made it
        // panel-wide, so dial + gap pushed its right edge - where the value
        // and share columns sit - past the panel's border, and the legacy's
        // per-category sizes and percents were clipped off-screen (live
        // 17.png). grow: 1 + minW: 0 = the rest of the row.
        children.push(
          ui.row({ gap: 12, w: "full" }, [
            dial,
            ui.col({ gap: 2, grow: 1, minW: 0 }, legend),
          ]),
        );
      } else {
        // Bars table (as always; the proportional fill strips are a CSS
        // artifact the VM cannot draw - the label/value/share rows carry the
        // same numbers).
        const rowsOut = [];
        for (const pair of visibleCategories(row)) {
          rowsOut.push(categoryBarRow(pair, row));
        }
        children.push(ui.col({ gap: 2 }, rowsOut));
      }

      // Meta row: stamp, source, stale marker, reserve, pre-compaction
      // snapshot, distance to compaction, lifetime.
      const meta = [ui.text(stamp(row.updatedAt), dim), ui.text(row.source || "none", dim)];
      if (row.stale) meta.push(ui.text("stale after compaction", dim));
      if (row.reserve > 0) meta.push(ui.text(`reserve ${fmt(row.reserve)}`, dim));
      if (row.preCtx > 0) {
        meta.push(
          ui.text(
            `before compaction ${fmt(row.preCtx)}${row.preDenom > 0 ? ` (${Math.round((row.preCtx / row.preDenom) * 100)}%)` : ""}`,
            dim,
          ),
        );
      }
      const left = format.compactionLeftLabel(row.ctx, row.usable);
      if (left != null) {
        meta.push(
          ui.text(left, {
            help: "Distance to the compaction trigger: the usable window (limit minus the output reserve) minus the current context, with the share of the window still left.",
          }),
        );
      }
      if (num(row.lifetime) > 0) {
        meta.push(
          ui.text(`lifetime ${fmt(row.lifetime)}`, {
            help: "Cumulative tokens this session burned over its whole lifetime (prompt incl. cache + output + reasoning). Survives compaction.",
          }),
        );
      }
      children.push(ui.row({ gap: 10 }, meta));

      // The family section: total, lifetime, subagent tree with sort /
      // collapse / pagination and the +N more tail.
      if (childCount() > 0) {
        const familyParts = [];
        familyParts.push(
          ui.box({ fill: "surface-1", radius: 8, pad: 10, w: "full" }, [
            // w: "full" here too: the stretching box alone is not enough -
            // its child row hugs its content and the between-split no-ops.
            ui.row({ gap: 8, justify: "between", w: "full" }, [
              ui.text("Family total", {
                weight: "semibold",
                help: "Sum of each session's own context usage (every session has its own window)",
              }),
              ui.row({ gap: 8 }, [
                ui.text(fmt(familyTotal()), { weight: "semibold" }),
                ui.text(`${panelRows.length} sessions`, dim),
              ]),
            ]),
          ]),
        );
        if (familyLifetime() > 0) {
          familyParts.push(
            ui.row({ gap: 8 }, [
              ui.text("Lifetime", {
                help: "Cumulative tokens the whole family burned over every session's lifetime (prompt incl. cache + output + reasoning). Does not reset on compaction.",
              }),
              ui.text(fmt(familyLifetime()), {}),
              ui.text("all tokens", dim),
            ]),
          );
        }

        // Section title row: the root's collapse caret + the sort toggle.
        const titleParts = [];
        const rootID = rootRow() ? rootRow().sessionID : "";
        if (rootID) {
          titleParts.push(
            pressable(
              panelCollapsed.has(rootID) ? "\u25B8" : "\u25BE",
              panelCollapsed.has(rootID)
                ? "Expand every subagent"
                : "Collapse every subagent",
              () => toggleRoot(),
            ),
          );
        }
        titleParts.push(ui.text(`SUBAGENTS (${childCount()})`, dim));
        familyParts.push(
          ui.row({ gap: 8, justify: "between", w: "full" }, [
            ui.row({ gap: 6 }, titleParts),
            pressable(
              sortLabel(panelSortMode),
              "Sort: tree (parents first) / by size / by first start / by last reply",
              () => {
                panelSortMode = nextSort(panelSortMode);
                panelSignal.Fire();
              },
            ),
          ]),
        );

        // Family cats: DESCENDANTS only (the root's own categories are the
        // nine rows above), the same line the TUI log prints.
        const catChips = familyCatParts();
        if (catChips.length > 0) {
          // The legacy chip row: rounded surface chips with the colored
          // abbreviation + the value, wrapping onto more lines.
          const chips = catChips.map((part) =>
            ui.row({ gap: 4, pad: 4, radius: 6, fill: "surface-2" }, [
              ui.text(part.label, { color: catColor(part.key), size: 11 }),
              ui.text(part.value, { size: 11 }),
            ]),
          );
          familyParts.push(
            ui.col({ gap: 4 }, [
              ui.text("Family cats", dim),
              ui.row({ gap: 7, wrap: true }, chips),
            ]),
          );
        }

        // The head (total card, lifetime, title, chips) renders as before;
        // the ROW LIST goes into a bounded scroll viewport - a tall family
        // used to clip below the fold and hide the tail AND the Show-more
        // controls with it. The controls stay outside the viewport, pinned
        // under it, reachable without scrolling.
        children.push(ui.col({ gap: 4 }, familyParts));
        const shown = listShown();
        const cards = [];
        for (const child of shown) cards.push(subagentRow(child));
        const collapsedHidden = visibility().hidden;
        const listChildren = [];
        if (cards.length > 0) {
          listChildren.push(
            // Rings: the legacy GRID - fixed-width tiles wrapping onto as
            // many lines as the panel fits (16.jpg). Bars: the full-width
            // stacked rows the owner signed off on. Both inside the same
            // bounded viewport.
            catView === "rings"
              ? ui.row({ gap: 6, wrap: true, w: "full" }, cards)
              : ui.col({ gap: 4 }, cards),
          );
        }
        if (collapsedHidden > 0) {
          listChildren.push(
            mutedText(`${collapsedHidden} hidden in collapsed branches`),
          );
        }
        const hidden = listHidden();
        const tailInfo = tail();
        if (hidden.length > 0) {
          listChildren.push(
            ui.row({ gap: 8 }, [
              ui.text(`+${tailInfo.count} more`, dim),
              ui.text(
                `${fmt(tailInfo.hiddenCtx)}${tailInfo.percent === null ? "" : ` (${tailInfo.percent}%)`}`,
                {},
              ),
            ]),
          );
        }
        if (listChildren.length > 0) {
          children.push(
            // stickBottom: false - this viewport is a TABLE, not a log: the
            // default stick-to-bottom opened the list at its END and clipped
            // the first card against the top edge (live screenshot).
            ui.col(
              { gap: 4, scrollY: true, maxH: 460, stickBottom: false },
              listChildren,
            ),
          );
        }

        // The controls: Show N more / Show all / Collapse / Expand branches.
        // Each is a BOXED button (surface-2 chip fill + radius + padding) -
        // bare underlined-less text blended into the row (live note).
        const controlButton = { fill: "surface-2", radius: 6, pad: 4, px: 9 };
        if (canExpand()) {
          const controls = [];
          if (hidden.length > 0) {
            controls.push(
              pressable(
                `Show ${pageSize()} more (${hidden.length})`,
                `Show ${pageSize()} more rows`,
                () => {
                  panelExtraPages += 1;
                  panelSignal.Fire();
                },
                controlButton,
              ),
            );
            controls.push(
              pressable(
                `Show all (${childCount()})`,
                "Show every subagent row",
                () => {
                  panelExpanded = true;
                  panelSignal.Fire();
                },
                controlButton,
              ),
            );
          }
          if (panelExpanded || panelExtraPages > 0) {
            controls.push(
              pressable(
                "Collapse",
                "Back to the visible-row cap",
                () => {
                  panelExpanded = false;
                  panelExtraPages = 0;
                  panelSignal.Fire();
                },
                controlButton,
              ),
            );
          }
          if (collapsedHidden > 0) {
            controls.push(
              pressable(
                "Expand branches",
                "Expand every collapsed branch",
                () => {
                  panelCollapsed = new Set();
                  panelSignal.Fire();
                },
                controlButton,
              ),
            );
          }
          children.push(ui.row({ gap: 6, w: "full" }, controls));
        }
      }
    }

    // XS-1: the aggregate renders OUTSIDE the root Show - visible on
    // "No measurement yet" too (parity with 2.1.4).
    const cross = crossVisible();
    if (cross) {
      children.push(
        ui.col({ gap: 2 }, [
          // The legacy aggregate row: the label on the left, the input and
          // the hit rate on the RIGHT edge (16.jpg) - a between-split on a
          // full-width row.
          ui.row({ gap: 8, w: "full", justify: "between" }, [
            ui.text(`All sessions (${cross.sessions})`, {
              help: "Every session this plugin measured across the whole snapshot (all roots and projects), not just the open family. Each session has its own window - this is a sum of token volumes, not one occupancy figure. The hit rate is the persisted prompt-cache share of the measured prompt.",
            }),
            ui.row({ gap: 8 }, [
              ui.text(`input ${fmt(num(cross.inputTokens))} tok`, {}),
              ui.text(crossHitLabel(), {
                help:
                  cross.hitRate != null
                    ? "Prompt-cache hit rate across sessions with a reported cache pair."
                    : "No session in the snapshot reported a cache pair for its current prompt.",
              }),
            ]),
          ]),
          ui.text(crossLifetimeLabel(), {
            help: "Cumulative tokens across all sessions' lifetimes (prompt incl. cache + output + reasoning), from the host's session.usage.updated totals. Hidden behind 'not reported' until at least one session reports one.",
          }),
        ]),
      );
    }

    // The build marker in the footer: the panel's own text proves which
    // version is actually rendering (the per-bump trust check).
    children.push(ui.text(`vm ${GUI_VERSION}`, dim));

    return ui.col({ gap: 10, pad: 12 }, children);
  };

  // --- contributions ----------------------------------------------------------

  ctx.AddPanel({
    id: PANEL_ID,
    title: TITLE,
    description: "Context-window usage for this session",
    icon: ICON,
    // The table needs the wider session minimum the side region offers.
    wide: true,
    // Narrow windows get a first-class view instead of an unreadable strip.
    mobile: { title: TITLE, order: 1, kind: "tab", icon: ICON },
    render(view, props) {
      // One poll per window, started on the first render (the panel is only
      // read while its tab exists - polling before that would burn RPC for
      // nobody). The pill keeps its own loop.
      startPanelPoll();
      // A session switch resets the per-session state, then fetches. The
      // reset is synchronous; the fetch rides a task.
      if (props.sessionId !== panelSessionID) {
        resetPanelSession(props.sessionId);
        task.spawn(() => refreshPanel(props.sessionId));
      }
      // Every state change the tree reads fires panelSignal; the version
      // string keys the memo rebuild (and pins the session, so a stale
      // version from the previous session can never reuse nodes).
      return view.Memo(
        "panel",
        `${props.sessionId}|${panelSignal.Version()}`,
        renderPanel,
      );
    },
  });

  // The `+` menu of the side region: how the tab is discovered without
  // knowing the command.
  ctx.AddMenuItem({
    menu: "session.panel",
    id: PANEL_ID,
    title: TITLE,
    icon: ICON,
    description: "Context-window usage",
    run: () => openPanel(),
  });

  // The pill toggle (issue #1 / 2.1.2): one action shared with the /pill
  // command below. The + menu item has NO checkmark field, so the current
  // state rides the muted `detail` line; the host re-reads it whenever it
  // lists the menu.
  ctx.AddMenuItem({
    menu: "session.panel",
    id: "usage-pill-toggle",
    title: "Usage pill",
    order: 1,
    description: "Toggles the context usage pill above the composer",
    detail: () => (pillStore.Get().visible ? "Shown" : "Hidden"),
    run: () => togglePill(),
  });

  ctx.AddCommand({
    id: "open",
    title: "Open context panel",
    description: "Context-window usage for this session",
    keywords: "context tokens window panel",
    // Same shorthand as the TUI panel command.
    slash: { name: "cx" },
    run: () => openPanel(),
  });

  // The /pill slash command (issue #1 / 2.1.2): the SAME toggle action as
  // the + menu item - one command, not an enable/disable pair.
  ctx.AddCommand({
    id: "usage-pill-toggle",
    title: "Toggle usage pill",
    description: "Show or hide the context usage pill above the composer",
    keywords: "context usage pill show hide toggle",
    slash: { name: "pill" },
    run: () => togglePill(),
  });

  // The usage capsule above the composer: the Desktop counterpart of the TUI
  // sidebar, for the case where the side region is closed. It is ALWAYS
  // registered; the persisted store decides whether it renders (issue #1 /
  // 2.1.2). Hiding it also stops the poll - no wasted RPC for a pill nobody
  // sees - and toggling it back restarts the poll.
  //
  // The capsule is also the plugin's always-visible chat button: the
  // psychoscript host curates panel tabs per user (a panel becomes a tab via
  // the side region's + menu, the New tab view or /cx, and the host restores
  // it from there on restarts) - nothing pins our tab automatically. The
  // click popover is the plugin's own ui tree via renderMenu: the 2.6.3
  // runtime declares ComposerPillView.rows in its ambient types but never
  // builds a popover from it (verified against the installed binary - no
  // view.rows read anywhere near the pill code; the host's own bundled goal
  // plugin renders its pill menu through renderMenu), so a rows-based menu
  // would be a silent no-op.
  ctx.AddComposerPill({
    id: "usage",
    show(props) {
      // The store is read on every render: the host re-calls show() after
      // each signal fire, so a toggle updates the pill at once - no reload.
      if (!pillStore.Get().visible) return undefined;
      const current = pillSlot;
      if (!current || current.sessionID !== props.sessionId) return undefined;
      return {
        label: current.label,
        icon: ICON,
        tone: current.tone,
        title: "Context window usage",
      };
    },
    // The two-button popover (open the panel / flip the pill). The host owns
    // the popover's frame; everything inside is ours. The same shared actions
    // the + menu item and /pill run - both through lazy wrappers.
    renderMenu: (view, props) =>
      ui.col({ gap: 2 }, [
        ui.button({
          key: "open",
          text: "Open context panel",
          icon: ICON,
          onPress: () => openPanel(),
        }),
        ui.button({
          key: "toggle",
          // The label reads the store's CURRENT side at menu-build time (the
          // same read show() does): normally the menu only exists while the
          // pill is visible (show() returns undefined otherwise), so this is
          // the HIDE side - but if a popover frame ever outlives a capsule
          // hidden from the + menu or /pill, the press still does what the
          // label says (show it back).
          text: pillStore.Get().visible ? "Hide usage pill" : "Show usage pill",
          onPress: () => togglePill(),
        }),
      ]),
  });
});
