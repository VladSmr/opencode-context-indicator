/**
 * context-indicator.js
 *
 * Context-size indicator + per-category breakdown for opencode.
 *
 * ---------------------------------------------------------------------------
 * TWO MODES (dual-format plugin)
 * ---------------------------------------------------------------------------
 *
 * V1 (opencode >= 1.18.29) — `server()` (preserved unchanged from the original
 * plugin; NOT active on Desktop v2, but kept so the classic runtime keeps
 * working):
 *   - throttled real-time TOAST after each assistant message:
 *
 *       ctx 12.3k / 131k (9%) · r 1.2k · c 3.4k
 *
 *     r = reasoning tokens, c = cache.read tokens (only when nonzero); cost is
 *     appended ONLY when the model config carries explicit pricing (custom
 *     providers usually omit it -> no cost noise). Metric = the native window
 *     usage: tokens.total when the host ships it, else input + output +
 *     reasoning + cache.read + cache.write (see lib/estimate.js tokenCountOf).
 *   - toast signals: session.error, session.compacted, message.part.updated
 *     (compaction / retry parts), assistant info.error;
 *   - [main]/[sub] attribution via Session.parentID;
 *   - subagent per-child ratios via client.session.children + messages;
 *   - model limits via client.config.providers(), fallback config() hook
 *     (every provider in the config: <providerID>.models[<modelID>].limit).
 *
 * V2 (opencode >= 2.0.16, OpenCode Desktop) — `setup(ctx)`:
 *   - NO TOASTS. The Desktop v2 plugin API exposes no TUI/toast channel
 *     (issue #49380); a Desktop-extension API that would enable toasts is
 *     still a PR (#47948). So the V2 path intentionally drops toast output
 *     and delivers the SAME information through the breakdown log below.
 *     TODO: restore the realtime toast once the Desktop-extension API ships.
 *   - the NICHE of the V2 path is the per-category context breakdown in
 *       %TEMP%\context-breakdown.log   (os.tmpdir()/context-breakdown.log)
 *     - live snapshot (rewritten, atomic temp+rename) and
 *     - final summaries on run end (session.idle or
 *       session.execution.succeeded, first wins; in-memory bounded list,
 *       persisted by rewriting the file);
 *     categories: user / assistant / reasoning / tool(args only) / system
 *       prompt / tool schemas / other(= input - sum of estimates) + subagents.
 *
 *   V2 sources (verified against @opencode/plugin 2.6.4 / @opencode/schema):
 *     - ctx.session.hook("context", cb)
 *         SessionContext = { sessionID, model: {providerID,id,variant?},
 *           system: SystemPart[] (mut), messages: Message[] (mut),
 *           tools: Record<name,{description,input:JsonSchema}>, options,
 *           agent }. Fires right before a model request, carrying the FINAL
 *           messages + assembled system prompt + the tool schemas. We only
 *           READ it (never mutate). This is the 1:1 replacement of V1's
 *           experimental.chat.messages.transform + system.transform, and it
 *           even gives tool schemas explicitly (V1 had to call client.tool.list)
 *           — so the "tool schemas" category is more accurate here than in V1.
 *     - ctx.event.subscribe() -> session.created (data.parentID for [sub]
 *         tracking + data.model), session.idle /
 *         session.execution.succeeded (data.sessionID; both finalize the
 *         run - the persist is deduped per run, first signal wins) /
 *         session.deleted / session.compacted (data.sessionID),
 *         session.execution.started (re-arms the run-end persist mark),
 *         session.step.ended
 *         (data.tokens {input,output,reasoning,cache:{read,write}}, data.cost,
 *         data.finish), session.step.failed / session.execution.failed /
 *         session.execution.interrupted (notes).
 *     - ctx.model.list() -> { data: ModelInfo[] } with limit.context per model
 *         (the V2 replacement for client.config.providers()).
 *
 *   V2 subagents: the V2 SessionDomain has NO children/messages API (only
 *   create/get/.../context). So child sessions are tracked from
 *   session.created (parentID) and their token totals accumulated from
 *   session.step.ended (keyed by the child's own sessionID). This is
 *   event-driven and does not need the removed API.
 *
 *   V2 slash command (added 1.1.0, verified against the live Desktop 2.0.19
 *   plugin runtime; the two sibling commands were removed in 1.9.0 because the
 *   TUI /cx panel and the Desktop panel tab cover the same numbers):
 *     - /context-diff - the previous distinct measurement (ctx + per-category
 *       deltas) vs the current one, main session only, cache + state.json only.
 *       Delivered with resume:true under a <context-diff> tag, so the model
 *       echoes the delta into the transcript as a normal assistant message.
 *     - ctx.command.transform(editor => editor.add({ name, description,
 *         execute })) - registers a slash command; `execute` receives the
 *       invocation { sessionID, prompt:{text,files,agents,skills}, delivery }.
 *     - ctx.session.synthetic({ sessionID, text, description?, resume? }) -
 *       durably ADMITS a synthetic message to the session INBOX. `resume` only
 *       gates whether the session is woken (Session.synthetic:
 *       `if (resume !== false) wake(session)`): resume:true starts an agent turn
 *       (grows session context), resume:false leaves a durable notice without
 *       running the agent loop. A synthetic message is always shown as a compact
 *       Notice chip whose label is `description ?? text` (client row-builder:
 *       `synthetic` -> Notice), which is exactly why the command uses
 *       resume:true: the model answer, not the chip, carries the payload.
 *     - session list = the parentID chain persisted in state.json (BFS from the
 *       root; see collectDescendantSessionIDs). state.json is the ONLY source:
 *       every entry is keyed by its own sessionID and carries the parentID
 *       recorded at write time, so the chain is root-consistent — entries of
 *       OTHER roots are unreachable. Finished / deleted subagents stay listed
 *       while their state.json entry exists. Module-scope maps persist across
 *       requests for the lifetime of a plugin INSTANCE; PluginSupervisor
 *       (re)activates the plugin on start / config or file change / every 24h —
 *       NOT per request — so an in-memory index would be cold for sessions
 *       created before the current instance loaded, which is exactly why
 *       discovery uses the durable state.json instead.
 *     - All logic stays in module scope: the handlers need the in-memory maps.
 *       The V1 server() path is intentionally untouched (commands are V2-only).
 *
 * ---------------------------------------------------------------------------
 * TUI STATE BRIDGE (optional sidebar)
 * ---------------------------------------------------------------------------
 *
 *   Every live/final log write ALSO rewrites
 *     %TEMP%\opencode-context-indicator-state.json   (os.tmpdir())
 *   — a machine-readable { sessionID: { model, providerID, ctx, usable,
 *     reserve, limit, categories{...}, updatedAt } } snapshot consumed by the
 *   optional TUI sidebar in ./tui.ts (package entry "./tui"). Written atomically
 *   (temp + rename), keyed by session, bounded to MAX_TRACKED_SESSIONS, and
 *   strictly additive: any failure is swallowed and never affects the log.
 *
 * ---------------------------------------------------------------------------
 * SHARED DESIGN
 * ---------------------------------------------------------------------------
 *
 *   - Metric: the native window usage — tokens.total when the host ships it,
 *     else input + output + reasoning + cache.read + cache.write — compared against the
 *     model's compaction ceiling (opencode calculateCeiling, released 2.x):
 *     window = min(input, context) when both are known, else input || context;
 *     reserve = max(15% of window, 16k when window >= 32k);
 *     usable = window - reserve. Percentages are NOT
 *     clamped at 100% - exceeding the ceiling must stay visible.
 *   - Category estimates use a unicode-aware heuristic (see estimateTokens):
 *     Cyrillic ~2.5 chars/token, CJK ~1.5, latin/ASCII ~4. These are ESTIMATES,
 *     not a tokenizer; "other" is the residual input − sum of estimates.
 *   - Fault tolerant: ANY failure in breakdown/file/subagent code is caught and
 *     logged — it must never break the main path.
 *   - Does NOT touch opencode-token-monitor (token_stats / token_history /
 *     token_export keep working unchanged).
 *
 * Cross-instance behaviour: OpenCode loads one plugin instance per location and
 * mirrors the public event stream to every instance. The live snapshot is an
 * idempotent full-file rewrite (written atomically via temp+rename), so
 * concurrent writers cannot corrupt it. Final summaries, however, would be
 * emitted once per instance; they are therefore claimed exactly-once through
 * ./lib/dedup.js (claimOnce("final:<eventID>")). The MESSAGE transform hook /
 * context hook is per served request; breakdown estimates are process-local and
 * rebuilt on the next request.
 *
 * DEBUG_EVENTS: when true, every incoming event.type is appended to
 * %TEMP%\context-events.log (full JSON payload for session.error, sessionID
 * for session.compacted; file truncated at ~1MB). Flip to false to disable.
 */

import { makeV1 } from "./lib/v1.js";
import { handleV2Event, onV2Context, onV2Compaction, onV2ExperimentalStep, estimateBreakdownFromContext, estimateBreakdownFromClientMessages, aggregateSubagentsV2, MAX_SUBAGENT_DEPTH, MAX_SUBAGENT_SESSIONS, mediaOf } from "./lib/v2.js";
import { breakdownCategories, computeReclaim, contentFingerprint, estimateTokens, extractToolTarget, isSafeSessionKey, safeCell, safeCategories, safeReclaim, safeSaneOrNull, safeToolOutByTool, sumCategories, toolOutEntries } from "./lib/estimate.js";
import {
  commandContextDiff,
  REPLY_ONLY,
  taggedPayload,
  collectSessionReport,
  renderContextDiff,
} from "./lib/commands.js";
import {
  ensureModelLimits,
  getModelLimit,
  getUsableContext,
  hydrateModelLimitsFromState,
  modelLimits,
  reserveFor,
  resetConfiguredBufferCache,
} from "./lib/limits.js";
import { breakdownCache, breakdownForModel, cacheHitRate, cacheHitRateLabel, lastKnownCacheRead, lastKnownCacheWrite, lastKnownCtxCache, lastKnownInputCache, lastKnownReasoningCache, sessionAgentCache, sessionParentCache, sessionTotals } from "./lib/cache.js";
import { registerDesktopRpc, toDesktopRow } from "./lib/desktop.js";
import {
  collectDescendantSessionIDs,
  logErr,
  pruneSessionState,
  readStateSnapshot,
  writeStateFile,
} from "./lib/state.js";

// ---------------------------------------------------------------------------
// Named exports for the prepublish unit harness (test/prepublish.mjs).
// These are module-level const variables that the harness needs to mutate
// (modelLimits, sessionAgentCache, etc.) and functions it needs to call
// directly (hydrateModelLimitsFromState, writeStateFile, etc.).
// The plugin itself works without any of these — they are additive.
// Every name is re-exported from the extracted lib/* modules.
// ---------------------------------------------------------------------------
export {
  modelLimits,
  sessionAgentCache,
  sessionParentCache,
  sessionTotals,
  writeStateFile,
  pruneSessionState,
  collectDescendantSessionIDs,
  hydrateModelLimitsFromState,
  getUsableContext,
  getModelLimit,
  reserveFor,
  resetConfiguredBufferCache,
  collectSessionReport,
  renderContextDiff,
  commandContextDiff,
  REPLY_ONLY,
  taggedPayload,
  ensureModelLimits,
  readStateSnapshot,
  estimateBreakdownFromContext,
  estimateBreakdownFromClientMessages,
  aggregateSubagentsV2,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_SESSIONS,
  mediaOf,
  onV2Context,
  onV2Compaction,
  onV2ExperimentalStep,
  safeToolOutByTool,
  toolOutEntries,
  sumCategories,
  breakdownCategories,
  safeCategories,
  safeCell,
  isSafeSessionKey,
  estimateTokens,
  extractToolTarget,
  contentFingerprint,
  computeReclaim,
  safeReclaim,
  safeSaneOrNull,
  lastKnownCacheRead,
  lastKnownCacheWrite,
  cacheHitRate,
  cacheHitRateLabel,
  lastKnownCtxCache,
  breakdownCache,
  breakdownForModel,
  lastKnownInputCache,
  lastKnownReasoningCache,
  handleV2Event,
  registerDesktopRpc,
  toDesktopRow,
};

// ---------------------------------------------------------------------------
// Entrypoints
// ---------------------------------------------------------------------------

export default {
  // V2 definition (equivalent to Plugin.define({ id, setup }) — `define` is
  // an identity helper, so it is inlined to avoid a package dependency).
  id: "context-indicator",
  async setup(ctx) {
    const registrations = [];

    try {
      registrations.push(
        await ctx.session.hook("context", (context) => onV2Context(context, ctx)),
      );
    } catch (err) {
      logErr("v2 context hook registration failed", err);
    }

    // The compaction request carries the same pre-compaction context payload as
    // the context hook. Registering it lets us persist the TRUE pre-compaction
    // breakdown (see onV2Compaction); the `session.compacted` event then only
    // acts as a fallback. A registration failure is non-fatal — the event path
    // still marks the entry stale.
    try {
      registrations.push(
        await ctx.session.hook("compaction", (context) => onV2Compaction(context, ctx)),
      );
    } catch (err) {
      logErr("v2 compaction hook registration failed", err);
    }

    // OI-3 (host 2.6.0): "experimental.step" fires before every model step;
    // the first step of a new user turn drops the in-memory prompt-cache trio
    // (see onV2ExperimentalStep). DEFENSIVE: older hosts (pre-2.6.0) do not
    // know the name - they ACCEPT the registration and simply never fire the
    // callback, so the hook stays silently inert there (no behavior change).
    // The try/catch remains a cheap guard for hosts that REJECT unknown
    // names: such a failure is logged once and setup continues exactly as
    // before (every other hook below is still registered; nothing changes).
    try {
      registrations.push(
        await ctx.session.hook("experimental.step", (step) => onV2ExperimentalStep(step, ctx)),
      );
    } catch (err) {
      logErr("v2 experimental.step hook registration failed", err);
    }

    // The model registry is captured asynchronously through ensureModelLimits
    // (ctx.model.list(), rank 3) — the authoritative source that carries the
    // user's merged config overrides. ctx.model.transform fires synchronously
    // on every catalog rebuild BEFORE ctx.model.list completes and carries the
    // generic Model.Info defaults (context:200000, output:32000) for provider-
    // declared models before overrides are applied; writing it to modelLimits
    // would flip the denominator from the configured window to the generic
    // default on every catalog rebuild (observed: a configured window flipping
    // to the generic 200k default), so the transform is not used for limit
    // population.

    // Seed limits from the shared snapshot FIRST: another instance may already
    // have resolved them, so a cold start never shows "?" denominators.
    hydrateModelLimitsFromState();

    // Fire-and-forget prefetch of effective model limits.
    ensureModelLimits(ctx).catch((err) =>
      logErr("model limits prefetch failed", err),
    );

    // One V2 slash command (/context-diff): the delta vs the previous
    // measurement. The full breakdown is not a command any more - the TUI /cx
    // panel and the Desktop panel tab show it without spending an agent turn.
    // Guarded: older 2.0.x builds may lack ctx.command / ctx.session.synthetic -
    // registering a command whose handler cannot deliver would fail silently.
    try {
      const canCommand =
        ctx.command && typeof ctx.command.transform === "function";
      const canSynthetic =
        !!ctx.session && typeof ctx.session.synthetic === "function";
      if (canCommand && canSynthetic) {
        registrations.push(
          await ctx.command.transform((editor) => {
            try {
              editor.add({
                name: "context-diff",
                description:
                  "What changed in the context since the previous measurement (main session)",
                execute: (invocation) =>
                  commandContextDiff(ctx, invocation, { name: "context-diff" }),
              });
            } catch (err) {
              logErr("v2 command transform failed", err);
            }
          }),
        );
      } else {
        logErr(
          `context commands not registered (command=${canCommand}, synthetic=${canSynthetic})`,
        );
      }
    } catch (err) {
      logErr("v2 command transform registration failed", err);
    }

    // Desktop GUI data channel (experimental GUI plugins, opencode 2.2.0+).
    // The GUI part ships as ./gui-experimental and calls this contract through
    // ctx.client.rpc(); without it the panel has no data, so the registration is
    // non-fatal and the TUI / slash commands keep working either way.
    const desktopRpc = await registerDesktopRpc(ctx);
    if (desktopRpc) registrations.push(desktopRpc);

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
        })) {
          try {
            await handleV2Event(ctx, event);
          } catch (err) {
            logErr("v2 event handler failed", err);
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          logErr("v2 event stream failed", err);
        }
      }
    })();

    return () => {
      controller.abort();
      for (const r of registrations) {
        try {
          r?.dispose?.();
        } catch {
          /* ignore */
        }
      }
    };
  },

  // V1 entrypoint retained for OpenCode >= 1.18.29.
  async server({ client }) {
    return makeV1(client);
  },
};
