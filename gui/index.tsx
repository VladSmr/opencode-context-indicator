// gui/index.tsx
//
// The Desktop GUI part (`./gui-experimental`). It runs inside OpenCode Desktop:
// `setup` runs once per app window and contributes the side-panel tab, the
// palette / slash command, the `+` menu entry and the composer pill.
//
// This is an EXPERIMENTAL host API (`@opencode/plugin/gui`, opencode 2.2.0+):
// the export name says so, and the API may change between host releases. The
// file is bundled by Vite into one CommonJS file (vite.gui.config.mjs) because
// the app loads a single prebuilt bundle and provides solid-js, the GUI SDK and
// the client itself.
//
// Nothing here reads the plugin's files or memory: the window has no filesystem
// access, so every number comes from the server part through the RPC contract
// in lib/rpc.js.

import {
  Command,
  ComposerPill,
  MenuItem,
  Panel,
  Plugin,
  Store,
  type Command as CommandItem,
  type MenuItem as MenuItemEntry,
  type Panel as PanelEntry,
  type PanelTab,
  type SessionRef,
} from "@opencode/plugin/gui"
import { Schema } from "effect"
import { createSignal, onCleanup } from "solid-js"
import { DesktopContextRpc } from "../lib/rpc.js"
import type { DesktopFamilyResult } from "../lib/rpc.js"
import { ContextPanel } from "./panel"

const PANEL_ID = "context"
const ICON = "window-analytics"
const TITLE = "Context"
// The pill shows one number and polls slower than the panel: it is visible in
// every session, while the panel is only mounted when its tab is open. The two
// loops are independent on purpose (see POLL_MS in ./panel).
const PILL_POLL_MS = 5000
// B22: the pill tones are anchored to the COMPACTION TRIGGER like the TUI
// capsule (lib/tui-data.js COMPACTION_*_LEFT_PERCENT = 25/10): they mean
// "approaching compaction" - warning when <= 25% of the usable window is LEFT,
// danger at <= 10% (boundary inclusive). The GUI bundle cannot import
// lib/tui-data.js (it is a node module), so the two numbers are MIRRORED here
// on purpose; a divergence would read as a bug.
const PILL_WARN_LEFT_PERCENT = 25
const PILL_DANGER_LEFT_PERCENT = 10

// Cached identity: the host re-renders a tab's label when the object changes.
const TAB: PanelTab = { id: PANEL_ID, title: TITLE }

// The persisted visibility of the usage pill (issue #1 / 2.1.2). The host
// loads declared global stores BEFORE setup and keeps them across Desktop
// restarts, so the toggle survives an app restart. A store schema must be an
// object struct (a bare boolean is not a valid store shape), hence the
// `{ visible }` wrapper around the boolean.
const PillVisibility = Schema.Struct({ visible: Schema.Boolean })

export default Plugin.define({
  stores: {
    pill: Store.global(PillVisibility, { visible: true }),
  },
  setup(ctx) {
    const key = `${ctx.id}:${PANEL_ID}`

    const open = (session?: SessionRef) => {
      const ref = session ?? ctx.sessions.current()
      if (!ref) return
      ctx.layout.open(key, ref, { tab: "select" })
    }

    ctx.add(
      Panel,
      (): PanelEntry => ({
        id: PANEL_ID,
        region: "side",
        // The table needs the wider session minimum the side region offers.
        wide: true,
        // The host renders the strip from what `list` returns. Listing the tab
        // unconditionally would make Close ineffective (the next render adds it
        // back), so the tab is listed only while the host still stores its key -
        // `layout.open` is what puts it there.
        list: (input) => (input.open.includes(PANEL_ID) ? [TAB] : []),
        render: (props) => <ContextPanel session={props.session} />,
        // Narrow windows get a first-class view instead of an unreadable strip.
        mobile: { title: TITLE, order: 1, kind: "tab", icon: ICON },
      }),
    )

    // The `+` menu of the side region: how the tab is discovered without
    // knowing the command.
    ctx.add(
      MenuItem,
      (): MenuItemEntry => ({
        id: PANEL_ID,
        menu: "session.panel",
        title: TITLE,
        icon: ICON,
        description: "Context-window usage",
        run: () => open(),
      }),
    )

    // The pill toggle (issue #1 / 2.1.2): one action shared with the /pill
    // command below. The SDK's + menu item has NO checkmark field, so the
    // current state rides in the muted `description` detail next to the
    // title; the getter is re-read by the host when the menu is listed.
    ctx.add(
      MenuItem,
      (): MenuItemEntry => ({
        id: "usage-pill-toggle",
        menu: "session.panel",
        title: "Usage pill",
        order: 1,
        get description() {
          return ctx.stores.pill.value.visible ? "Shown" : "Hidden"
        },
        run: () => togglePill(),
      }),
    )

    ctx.add(
      Command,
      (): CommandItem => ({
        id: "open",
        title: "Open context panel",
        description: "Context-window usage for this session",
        keywords: "context tokens window panel",
        section: "session",
        // Same shorthand as the TUI panel command.
        slash: { name: "cx" },
        run: () => open(),
      }),
    )

    // The /pill slash command (issue #1 / 2.1.2): the SAME toggle action as
    // the + menu item - one command, not an enable/disable pair.
    ctx.add(
      Command,
      (): CommandItem => ({
        id: "usage-pill-toggle",
        title: "Toggle usage pill",
        description: "Show or hide the context usage pill above the composer",
        keywords: "context usage pill show hide toggle",
        section: "session",
        slash: { name: "pill" },
        run: () => togglePill(),
      }),
    )

    // The usage capsule above the composer: the Desktop counterpart of the
    // TUI sidebar, for the case where the side region is closed. It is ALWAYS
    // registered; the persisted store decides whether it renders (issue #1 /
    // 2.1.2). Hiding it also stops the poll - no wasted RPC for a pill nobody
    // sees - and toggling it back restarts the poll. The store change is
    // applied by the explicit toggle handler (`togglePill`, shared by the +
    // menu item and /pill) rather than a reactive effect: the visibility is
    // static config flipped by exactly one action, and the explicit handler
    // keeps the poll lifecycle deterministic and easy to assert.
    const [pill, setPill] = createSignal<
      { sessionID: string; label: string; tone?: "warning" | "danger" } | undefined
    >(undefined)

    let pillTimer: ReturnType<typeof setInterval> | undefined

    const refreshPill = async () => {
      const session = ctx.sessions.current()
      if (!session) {
        setPill(undefined)
        return
      }
      try {
        const result = (await ctx.client
          .rpc(DesktopContextRpc)
          .family({ sessionID: session.id })) as DesktopFamilyResult | undefined
        const root = result?.rows?.[0]
        if (!root || root.usable <= 0) {
          setPill(undefined)
          return
        }
        const share = (root.ctx / root.usable) * 100
        // B22: the tone reads the distance to the compaction trigger (the
        // share of the usable window still LEFT); the label keeps the used
        // percentage. Mirrors composerStatus() in lib/tui-data.js.
        const leftPct = ((root.usable - root.ctx) / root.usable) * 100
        setPill({
          sessionID: session.id,
          label: `${share.toFixed(0)}% ctx${root.est ? " (est)" : ""}`,
          tone:
            leftPct <= PILL_DANGER_LEFT_PERCENT
              ? "danger"
              : leftPct <= PILL_WARN_LEFT_PERCENT
                ? "warning"
                : undefined,
        })
      } catch {
        // No server part / restarting server: no pill rather than a stale number.
        setPill(undefined)
      }
    }

    const stopPillPoll = () => {
      if (pillTimer !== undefined) {
        clearInterval(pillTimer)
        pillTimer = undefined
      }
    }

    // Applies a visibility to BOTH the render and the poll: hidden -> no pill
    // and no timer; visible -> an immediate refresh plus the poll. The state
    // arrives as a parameter on purpose: the toggle must not depend on reading
    // the store back right after writing it - the host applies the write in
    // call order, and a read-back right after is not part of the contract.
    const applyPillVisibility = (visible: boolean) => {
      if (!visible) {
        stopPillPoll()
        setPill(undefined)
        return
      }
      if (pillTimer === undefined) {
        void refreshPill()
        pillTimer = setInterval(() => void refreshPill(), PILL_POLL_MS)
      }
    }

    // One toggle action for both entries: flip the persisted store, then
    // apply the new value. The next state is computed BEFORE the write and
    // passed to applyPillVisibility explicitly (no read-back dependency), and
    // the write keeps update() so rapid toggles compose in call order.
    // Persisting is the host's job (it stores declared global stores), so the
    // flip survives a Desktop restart. Both entries wrap this as
    // `run: () => togglePill()` - a bare `run: togglePill` would dereference
    // this const while the object literal is built, and the host's first
    // factory run is not contractually deferred past setup, so the reference
    // must stay lazy like the other run handlers.
    const togglePill = () => {
      const next = !ctx.stores.pill.value.visible
      ctx.stores.pill.update((draft) => {
        draft.visible = next
      })
      applyPillVisibility(next)
    }

    // Start in the stored state: a restart with the pill hidden registers
    // everything but polls nothing. This read is safe here: the host loads
    // every declared global store BEFORE setup, so value is never undefined.
    applyPillVisibility(ctx.stores.pill.value.visible)
    onCleanup(stopPillPoll)

    ctx.add(ComposerPill, () => ({
      id: "usage",
      show: ({ session }) => {
        // The store is read on every render: the host tracks it reactively,
        // so a toggle re-renders the pill immediately - no reload needed.
        if (!ctx.stores.pill.value.visible) return undefined
        const current = pill()
        if (!current || current.sessionID !== session.id) return undefined
        return {
          label: current.label,
          icon: ICON,
          tone: current.tone,
          title: "Context window usage",
          run: () => open(session),
        }
      },
    }))
  },
})
