// lib/v2.js
//
// The V2 (opencode >= 2.0.16 / Desktop) path: the context hook estimator and
// handler, the bounded session.context fallback, the event-driven subagent
// roll-up, the live log assembly, and handleV2Event. No toasts on this path
// (the Desktop exposes no TUI channel). Extracted 1:1 (code + WHY comments)
// from index.js.

import {
  breakdownCategories,
  computeReclaim,
  contentFingerprint,
  estJson,
  estimateTokens,
  extractToolTarget,
  fmt,
  isHookMeasuredEntry,
  isHookSource,
  isSafeSessionKey,
  oneLine,
  safeCategories,
  safeMedia,
  safeReclaim,
  safeSaneOrNull,
  safeToolOutByTool,
  sumCategories,
  tokenCountOf,
  TOOL_OUT_MAX_KEYS,
  withTimeout,
} from "./estimate.js";
import { mediaDetail } from "./format.js";
import {
  BREAKDOWN_THROTTLE_MS,
  breakdownCache,
  breakdownForModel,
  clearChildSubagentTracking,
  clearSessionTracking,
  ERROR_TOAST_DEDUP_MS,
  lastBdWrite,
  lastKnownCtx,
  lastKnownCtxCache,
  lastCompactionHookAt,
  lastKnownCacheRead,
  lastKnownCacheReadCache,
  lastKnownCacheWrite,
  lastKnownCacheWriteCache,
  lastKnownCacheInput,
  lastKnownCacheInputCache,
  cacheHitRate,
  cacheHitRateLabel,
  promptTotalOf,
  lastKnownInput,
  lastKnownInputCache,
  lastKnownModel,
  lastKnownModelCache,
  lastKnownProvider,
  lastKnownProviderCache,
  lastKnownReasoning,
  lastKnownReasoningCache,
  MAX_TRACKED_SESSIONS,
  RecencyMap,
  runEndHandledCache,
  RUN_END_DEDUP_MS,
  sessionAgentCache,
  sessionParentCache,
  sessionTotals,
  toolSchemasBySession,
  TOOL_SCHEMA_TTL_MS,
  touchSessionParent,
  v2ContextFetchTimes,
} from "./cache.js";
import {
  ensureModelLimits,
  getModelLimit,
  getUsableContext,
} from "./limits.js";
import { locationDirectory } from "./config.js";
import {
  collectDescendantSessionIDs,
  debugEvent,
  isEmptyStateEntry,
  logErr,
  pruneSessionState,
  pushFinalSummary,
  readStateSnapshot,
  writeLog,
  writeStateFile,
} from "./state.js";
import { eventClaimKey, pruneMap } from "./dedup.js";

const V2_CONTEXT_FETCH_THROTTLE_MS = 5000; // min gap between fallback fetches
// Background fallback requests are fire-and-forget (see the callers in the
// event handlers): cap each at 3s so a slow/hung client cannot pin resources.
const V2_FALLBACK_TIMEOUT_MS = 3000;

// Window within which a `session.compacted` EVENT is considered already handled
// by the preceding `compaction` HOOK: if the hook marked the entry recently, the
// event only logs + clears tracking instead of re-persisting the snapshot.
const COMPACTION_HOOK_FALLBACK_MS = 60000;

// V2 cumulative session usage (host `session.usage.updated`): sessionID ->
// { tokens, cost, at }. This is the session's LIFETIME total (prompt incl. cache
// + output + reasoning), not the current window fill, so it survives compaction.
// Kept in memory so a throttled write still lands with the next step/idle write;
// persisted into state.json via writeStateFile's lifetime opts.
const sessionLifetime = new RecencyMap();
// Min gap between lifetime-triggered state writes for one session. The host may
// emit usage updates more than once per turn; the persisted value is absolute,
// so a skipped write loses nothing (the in-memory cache carries it to the next
// step/idle write and the following usage update past the throttle).
const LIFETIME_WRITE_THROTTLE_MS = 2000;
const lastLifetimeWriteAt = new RecencyMap();
// B17: min gap between two EST writes for one session. The context hook runs
// before every request; without this a session that never completes a step (a
// provider that reports no usage, or repeated aborts) would rewrite the whole
// shared state file under the lock on every request. The first write is
// immediate (empty map); later ones coalesce to this gap. Once a provider-exact
// step sets lastKnownCtx>0 the est path stops entirely.
const EST_WRITE_THROTTLE_MS = 1500;
const lastEstWriteAt = new RecencyMap();

// Lifetime figures to fold into a writeStateFile() call for `sid`, or {} when
// nothing was reported yet (writeStateFile then inherits the persisted value).
function lifetimeOpts(sid) {
  const v = sessionLifetime.get(sid);
  if (!v) return {};
  return {
    lifetimeTokens: v.tokens,
    lifetimeCost: v.cost == null ? undefined : v.cost,
  };
}

// Estimate the per-category breakdown directly from a V2 SessionContext.
// `context.messages` are @opencode/ai Message objects:
//   { role, content: [ {type:"text",text} | {type:"media"} |
//                      {type:"tool-call",input} | {type:"tool-result",result} |
//                      {type:"reasoning",text} | ... ] }
// `context.system` are SystemPart[] { type:"text", text }.
// `context.tools` is Record<name, { description, input: JsonSchema }>.
// Tool RESULTS are counted into the toolOut category (the payload the model
// sees back: webfetch pages, file reads, command output); tool call ARGS are
// counted separately. Since host 2.3.0 a `task` result is only the subagent
// session ID - the child reports back on its own idle, so subagent content
// lands in the child session, not in a heavy parent toolOut row. Every
// returned *Chars value is a TOKEN estimate (unicode heuristic).
//
// `sessionID` is optional; when given, the tool-schema estimate is cached
// per-session (see toolSchemasBySession) and reused while the cheap fingerprint
// is unchanged and the TTL has not elapsed — so the expensive estJson pass over
// every schema does not run on every single model request.
// Cheap structural fingerprint of the tool schema map: count + total description
// length + number of schema property keys + two O(n) charCode checksums (mod
// 0xFFFFFF) over every description and over the PARAMETER names
// (input.properties keys). The checksums widen the fingerprint so two different
// schemas that happen to share the same length/key counts do not collide into a
// wrong cache hit — without paying for full JSON.stringify (the whole point of
// the cache).
function toolsFingerprint(tools) {
  if (!tools || typeof tools !== "object") return "none";
  let n = 0;
  let descLen = 0;
  let propKeys = 0;
  let descHash = 0;
  let keyHash = 0;
  for (const t of Object.values(tools)) {
    n++;
    const d = t?.description;
    if (typeof d === "string") {
      descLen += d.length;
      for (let i = 0; i < d.length; i++) {
        descHash = (descHash + d.charCodeAt(i)) & 0xffffff;
      }
    }
    const input = t?.input;
    if (input && typeof input === "object") {
      const props = input.properties;
      // Hash the PARAMETER names (input.properties keys) when present — a
      // property rename that keeps the same count/description must change the
      // fingerprint, or the TTL cache would serve a stale schema estimate.
      // Fall back to the top-level schema keys for schemas without `properties`.
      const nameSource =
        props && typeof props === "object"
          ? Object.keys(props)
          : Object.keys(input);
      propKeys += nameSource.length;
      for (const k of nameSource) {
        for (let i = 0; i < k.length; i++) {
          keyHash = (keyHash + k.charCodeAt(i)) & 0xffffff;
        }
      }
    }
  }
  return `${n}:${descLen}:${propKeys}:${descHash}:${keyHash}`;
}

// Token estimate for one ToolResultPart (@opencode/ai schema/messages.d.ts):
//   result: {type:"text",value} | {type:"json",value} | {type:"error",value}
//         | {type:"content",value:[{type:"text",text}|{type:"file",uri,mime}]}
// json / error payloads and non-string text values go through estJson; string
// values through the char estimator. `content` file items are URI references,
// not inline bytes — deliberately skipped (a data-URL base64 blob is consumed
// by the model as media tokens, not as text the char heuristic can price).
// Since 2.1.3 those file items are COUNTED (as media items, not tokens) by
// mediaOf() below, and the residual they inflate is attributed to the `media`
// category (the residual partition).
function toolResultChars(p) {
  const r = p?.result;
  if (!r || typeof r !== "object") return 0;
  if (r.type === "content" && Array.isArray(r.value)) {
    let n = 0;
    for (const item of r.value) {
      if (item?.type === "text") n += estimateTokens(item.text);
    }
    return n;
  }
  if (r.type === "text" && typeof r.value === "string") {
    return estimateTokens(r.value);
  }
  return estJson(r.value); // json | error | unexpected shapes
}

// Concatenated text of a ToolResultPart payload, for content FINGERPRINTING
// (bounded — the first ~4KB is enough to spot byte-identical outputs). Mirrors
// the shapes handled by toolResultChars; file items are URI references, skipped.
function toolResultText(p) {
  const r = p?.result;
  if (!r || typeof r !== "object") return "";
  if (r.type === "content" && Array.isArray(r.value)) {
    let out = "";
    for (const item of r.value) {
      if (item?.type === "text" && typeof item.text === "string") {
        out += item.text;
        if (out.length > 4096) break;
      }
    }
    return out;
  }
  if (r.type === "text" && typeof r.value === "string") return r.value;
  try {
    return JSON.stringify(r.value);
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Media detection (2.1.3): the residual relabel
// ---------------------------------------------------------------------------

// Part types that ARE media wherever the host puts them. "media" is the REAL
// @opencode/ai MediaPart (`{ type: "media", media: { source: {...} },
// filename? }` - schema/messages.js, the user content union); the rest are
// the media kinds older hosts and synthetic payloads used (file / image /
// audio / video).
const MEDIA_PART_TYPES = new Set(["file", "image", "audio", "video", "media"]);

// Hard cap on counted media items: the message history is untrusted and a
// poisoned payload must not explode the walk (the number is an annotation,
// never a billing figure). safeMedia (lib/estimate.js) clamps the persisted
// figure to the same cap.
const MAX_MEDIA_ITEMS = 4096;

// Base64 payload -> bytes: ASCII whitespace is STRIPPED first (MIME-style
// wrapped base64 would otherwise inflate the length by ~1.3%), then
// floor(len * 3 / 4) - base64 packs 3 bytes into 4 chars (padding ignored: a
// few bytes of over-count on an annotation are acceptable).
function base64Bytes(b64) {
  if (typeof b64 !== "string") return 0;
  const packed = b64.replace(/[\t\n\v\f\r ]/g, "");
  return Math.floor((packed.length * 3) / 4);
}

// Byte size of a data: URL payload: the base64 payload length x 3/4 (the
// `data:...;base64,` header is stripped first; ASCII whitespace inside the
// payload is stripped too - see base64Bytes). URL-safe base64 (- and _)
// keeps one character per unit, so the same math holds; a data URL without a
// base64 marker (percent-encoded payload) has no cheap byte math and fails
// open to 0. Returns 0 for anything that is not a data: URL - remote URIs
// contribute an item but NO bytes (their size is unknown without fetching,
// which the plugin never does).
function dataUrlBytes(ref) {
  if (typeof ref !== "string" || ref.length < 8) return 0;
  if (!/^data:/i.test(ref)) return 0;
  const comma = ref.indexOf(",");
  if (comma < 0) return 0;
  // The header between "data:" and the first comma must declare base64
  // (case-insensitive: hosts differ). Anything else is not length-decodable.
  if (!/;base64/i.test(ref.slice(5, comma))) return 0;
  return base64Bytes(ref.slice(comma + 1));
}

// Legacy inline media on a part or a tool-result content item: a data: URL
// on `url` and/or `uri`. BOTH are read and the larger reading wins - an
// empty-string field must never shadow a measurable one (e.g. a data-URL
// `url` next to a placeholder `uri: ""`).
function legacyDataUrlBytes(p) {
  return Math.max(dataUrlBytes(p?.url), dataUrlBytes(p?.uri));
}

// Byte size of ONE media part. The host's MediaPart nests the payload under
// `media.source` (`{ type: "base64" | "bytes" | "url" | "ref", ... }`);
// legacy/synthetic payloads may inline a data: URL at the top level. Only
// lengths are read - the payload is never copied or fetched.
function mediaPartBytes(p) {
  const src = p?.media?.source;
  if (src && typeof src === "object") {
    if (src.type === "base64") return base64Bytes(src.data);
    if (src.type === "bytes") {
      // In-process the payload can be a typed array (read `byteLength`);
      // its JSON-encoded form is a base64 string (same 3/4 math as the
      // "base64" source); any other array-like falls back to `.length`.
      if (typeof src.data === "string") return base64Bytes(src.data);
      return src.data?.byteLength ?? src.data?.length ?? 0;
    }
    // "url" / "ref" (and anything unknown): item only, 0 bytes - the size
    // is unknown without fetching, which the plugin never does.
    return 0;
  }
  return legacyDataUrlBytes(p);
}

// Is this message part a media ITEM? Lenient on purpose: host part shapes
// vary across versions, so the walk trusts only the fields it reads and
// skips everything else (fail-open: a malformed part is never media, never a
// throw).
function isMediaPart(p) {
  if (!p || typeof p !== "object") return false;
  if (typeof p.type === "string" && MEDIA_PART_TYPES.has(p.type)) return true;
  // A non-media part can still carry inline media: a url/uri string with a
  // data: scheme IS the bytes (hosts that inline images as {type:"text",
  // url:"data:..."} exist in the wild).
  if (typeof p.url === "string" && /^data:/i.test(p.url)) return true;
  if (typeof p.uri === "string" && /^data:/i.test(p.uri)) return true;
  return false;
}

// Walk the measured payload and count the media parts: `{ items, bytes }`,
// both >= 0 integers, items capped at MAX_MEDIA_ITEMS. Pure and read-only;
// every malformed shape is skipped, so the hook can never fail because of a
// poisoned message list.
function mediaOf(context) {
  let items = 0;
  let bytes = 0;
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  for (const msg of messages) {
    if (items >= MAX_MEDIA_ITEMS) break;
    const parts = Array.isArray(msg?.content) ? msg.content : [];
    for (const p of parts) {
      if (items >= MAX_MEDIA_ITEMS) break;
      // Tool-result `content` file items ({type:"file", uri, mime}) are media
      // too - toolResultChars skips them today (URI references, no text to
      // price), so their provider-side tokens land in the residual. Counted
      // role-independently, same as the tool-result text estimate.
      if (p?.type === "tool-result") {
        const r = p?.result;
        if (
          r &&
          typeof r === "object" &&
          r.type === "content" &&
          Array.isArray(r.value)
        ) {
          for (const item of r.value) {
            if (items >= MAX_MEDIA_ITEMS) break;
            if (item && typeof item === "object" && item.type === "file") {
              items += 1;
              bytes += legacyDataUrlBytes(item);
            }
          }
        }
        continue;
      }
      if (isMediaPart(p)) {
        items += 1;
        bytes += mediaPartBytes(p);
      }
    }
  }
  return { items, bytes };
}

// Bound on tool-call instances tracked per request for waste detection (the
// message history is untrusted and a runaway session could be huge).
const MAX_WASTE_INSTANCES = 256;

// Accumulate the per-tool tool-result estimate. Tool names are untrusted
// (host tool ids, plugin-defined tools): unsafe names and any name beyond the
// cap fold into "other tools" so the bucket never becomes a prototype vector
// and the map stays bounded. The sum of the map mirrors the toolOut category.
// The cap is the SHARED TOOL_OUT_MAX_KEYS (lib/estimate.js) so the accumulation
// bound and the persisted/displayed bound can never drift apart.
function addToolOut(map, name, chars) {
  if (!(chars > 0)) return;
  const own = (key) =>
    Object.prototype.hasOwnProperty.call(map, key) ? map[key] : 0;
  const safe =
    isSafeSessionKey(name) && name.length <= 64 ? name : "other tools";
  if (
    safe !== "other tools" &&
    !Object.prototype.hasOwnProperty.call(map, safe) &&
    Object.keys(map).length >= TOOL_OUT_MAX_KEYS
  ) {
    map["other tools"] = own("other tools") + chars;
    return;
  }
  // Own-property probe: a tool named "toString"/"valueOf" must not read an
  // inherited function from the prototype chain.
  map[safe] = own(safe) + chars;
}

function estimateBreakdownFromContext(context, sessionID) {
  let userChars = 0;
  let assistantChars = 0;
  let reasoningChars = 0;
  let toolArgsChars = 0;
  let toolOutChars = 0;
  const toolOutByTool = {};

  const messages = Array.isArray(context?.messages) ? context.messages : [];
  // Waste detection: correlate tool-call (input -> target) with its tool-result
  // (-> tokens + content fingerprint) by call id, over the calls still present
  // in the assembled context.
  const callById = new Map();
  const instances = [];
  for (const msg of messages) {
    const parts = Array.isArray(msg?.content) ? msg.content : [];
    for (const p of parts) {
      // Tool results arrive in dedicated tool-result parts; the message ROLE
      // carrying them varies by host version (user, assistant, or the dedicated
      // "tool" role) — count them role-independently.
      if (p?.type === "tool-result") {
        const chars = toolResultChars(p);
        toolOutChars += chars;
        addToolOut(toolOutByTool, p?.name, chars);
        const call = p?.id != null ? callById.get(p.id) : null;
        const name = p?.name || call?.name || null;
        const target = extractToolTarget(name, call?.input);
        if (chars > 0 && instances.length < MAX_WASTE_INSTANCES) {
          instances.push({
            name,
            target,
            tokens: chars,
            fp: contentFingerprint(toolResultText(p)),
          });
        }
        continue;
      }
      if (msg?.role === "user") {
        if (p?.type === "text") {
          const t = estimateTokens(p.text);
          userChars += t;
        }
      } else if (msg?.role === "assistant") {
        if (p?.type === "text") {
          const t = estimateTokens(p.text);
          assistantChars += t;
        } else if (p?.type === "reasoning") {
          const t = estimateTokens(p.text);
          reasoningChars += t;
        } else if (p?.type === "tool-call") {
          const t = estJson(p.input);
          toolArgsChars += t;
          if (p?.id != null && callById.size < MAX_WASTE_INSTANCES && !callById.has(p.id)) {
            callById.set(p.id, { name: p.name, input: p.input });
          }
        }
      }
    }
  }
  const reclaimRaw = instances.length > 0 ? computeReclaim(instances) : null;
  const reclaim = reclaimRaw && reclaimRaw.tokens > 0 ? reclaimRaw : null;

  let systemChars = 0;
  const system = Array.isArray(context?.system) ? context.system : [];
  for (const s of system) systemChars += estimateTokens(s?.text);

  let toolSchemasChars = 0;
  const tools = context?.tools;
  if (tools && typeof tools === "object") {
    const fp = toolsFingerprint(tools);
    const cached = sessionID ? toolSchemasBySession.get(sessionID) : null;
    if (
      cached &&
      cached.toolsFingerprint === fp &&
      Date.now() - cached.at < TOOL_SCHEMA_TTL_MS
    ) {
      toolSchemasChars = cached.toolSchemasChars; // unchanged schemas -> reuse
    } else {
      for (const t of Object.values(tools)) {
        toolSchemasChars += estimateTokens(t?.description) + estJson(t?.input);
      }
      if (sessionID) {
        toolSchemasBySession.set(sessionID, {
          toolSchemasChars,
          toolsFingerprint: fp,
          at: Date.now(),
        });
        pruneMap(toolSchemasBySession, MAX_TRACKED_SESSIONS);
      }
    }
  }

  const media = mediaOf(context);

  return {
    userChars,
    assistantChars,
    reasoningChars,
    toolArgsChars,
    toolOutChars,
    toolOutByTool,
    systemChars,
    toolSchemasChars,
    reclaim,
    // 2.1.3: media metadata for the residual relabel. The char heuristic
    // deliberately skips media (toolResultChars / the user-part loop price
    // TEXT only), so the provider-side media tokens land in the residual;
    // these counters let every display LABEL that residual honestly. Zero on
    // a media-free payload - the persisted field is then omitted entirely.
    mediaItems: media.items,
    mediaBytes: media.bytes,
  };
}

// V2 context hook handler: capture the final messages / system prompt / tool
// schemas + the request model. READ-ONLY — the context object is never mutated.
//
// `ctx` (the plugin context) is optional and only used to remember which project
// the hook belongs to: the limits path resolves the user's configured
// compaction.buffer per directory, and a process can host several instances.
function onV2Context(context, ctx) {
  try {
    if (!context || typeof context !== "object") return;
    const sid = context.sessionID;
    if (!sid) return;

    const parts = estimateBreakdownFromContext(context, sid);
    // Tag the entry with the model whose payload was measured: a later in-session
    // model switch must not keep showing this split (see breakdownForModel).
    const reqModel = context.model;
    const reqModelID =
      reqModel &&
      typeof reqModel === "object" &&
      typeof reqModel.id === "string" &&
      reqModel.id
        ? reqModel.id
        : "unknown";
    breakdownCache.set(sid, {
      ...parts,
      capturedAt: Date.now(),
      source: "context-hook",
      model: reqModelID,
    });
    pruneMap(breakdownCache, MAX_TRACKED_SESSIONS);

    const model = context.model;
    if (model && typeof model === "object") {
      if (typeof model.id === "string") lastKnownModelCache.set(sid, model.id);
      if (typeof model.providerID === "string") {
        lastKnownProviderCache.set(sid, model.providerID);
      }
      pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
      pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);
    }

    // B17: before the first completed step there is NO provider-reported usage,
    // so the pill / sidebar / /cx show nothing between "message sent" and "first
    // response". Write an ESTIMATED entry from the payload we just measured (the
    // same char heuristic the categories use) so a number appears immediately.
    // It is marked `est` on every surface and the first provider-exact
    // step.ended replaces it. Skipped once THIS instance has exact counters
    // (lastKnownCtx > 0): the real step/idle writes own the entry from then on,
    // and writeStateFile itself refuses to clobber a real (non-est) entry from
    // any instance (B17 guard), so this never races an exact measurement.
    if (!(lastKnownCtx(sid) > 0)) {
      const estTokens =
        (parts.userChars || 0) +
        (parts.assistantChars || 0) +
        (parts.reasoningChars || 0) +
        (parts.toolArgsChars || 0) +
        (parts.toolOutChars || 0) +
        (parts.systemChars || 0) +
        (parts.toolSchemasChars || 0);
      const lastEst = lastEstWriteAt.get(sid) || 0;
      if (estTokens > 0 && Date.now() - lastEst >= EST_WRITE_THROTTLE_MS) {
        const estProvider =
          model && typeof model === "object" && typeof model.providerID === "string"
            ? model.providerID
            : lastKnownProvider(sid);
        writeStateFile(
          sid,
          reqModelID,
          estProvider,
          estTokens,
          estTokens,
          0,
          { est: true, directory: locationDirectory(ctx) },
        );
        // Record the ATTEMPT (even a refused one): a real entry from another
        // instance means there is nothing to add, so retrying every request only
        // burns the state lock.
        lastEstWriteAt.set(sid, Date.now());
        pruneMap(lastEstWriteAt, MAX_TRACKED_SESSIONS);
      }
    }
  } catch (err) {
    logErr("v2 context hook failed", err);
  }
}

// V2 compaction hook handler: opencode dispatches `compaction` at the START of a
// compaction request with the SAME pre-compaction payload as the context hook
// (system / messages / tools / model). We use it to persist the TRUE
// pre-compaction breakdown instead of relying on the `session.compacted` event
// to re-persist whatever a previous request left behind.
//
// The entry is marked stale BY CONSTRUCTION (the context is about to be
// compacted, so the numbers change once the summary lands and the next context
// hook fires). Guard: the hook also fires for a NO-OP compaction ("Nothing to
// compact yet") on a session with no completed request - nothing has ever been
// measured, nothing is persisted, so we only cache and skip the state write (no
// fake stale badge). A no-op on a session that DOES have a persisted entry looks
// identical in the payload, so there the mark is written from that entry: a
// stale badge that clears on the next request is the lesser evil compared to a
// real compaction that leaves no trace.
function onV2Compaction(context, ctx) {
  try {
    if (!context || typeof context !== "object") return;
    const sid = context.sessionID;
    if (!sid) return;
    const directory = locationDirectory(ctx);

    const parts = estimateBreakdownFromContext(context, sid);
    // The compaction payload's `model` is unreliable on hosts <= 2.4.5: the
    // compaction request could be stamped with a DIFFERENT model than the
    // session (anomalyco/opencode#68836, fixed in 2.4.6), and that model drives
    // the denominator (getUsableContext). Never let this hook CLOBBER a model /
    // provider we already learned from a real step or context measurement - only
    // adopt the hook's identity when nothing is known yet (a background
    // compaction job / `oc run "/compact"` that ran no step).
    const model = context.model;
    const hookModelID =
      model &&
      typeof model === "object" &&
      typeof model.id === "string" &&
      model.id
        ? model.id
        : "unknown";
    const hookProviderID =
      model && typeof model === "object" && typeof model.providerID === "string"
        ? model.providerID
        : "";
    const knownModel = lastKnownModel(sid);
    const haveModel =
      lastKnownModelCache.has(sid) && knownModel !== "unknown" && knownModel !== "";
    const knownProvider = lastKnownProvider(sid);
    const haveProvider = lastKnownProviderCache.has(sid) && knownProvider !== "";
    // Tag the split with the model whose payload it describes: the preserved
    // known model when there is one, else this hook's first sighting. On an old
    // host the hook's own tag would be wrong, and breakdownForModel would then
    // refuse to return the split under the session's real model.
    const tagModel = haveModel ? knownModel : hookModelID;
    breakdownCache.set(sid, {
      ...parts,
      capturedAt: Date.now(),
      source: "compaction-hook",
      model: tagModel,
    });
    pruneMap(breakdownCache, MAX_TRACKED_SESSIONS);

    // Record the hook's identity only as a LAST RESORT (nothing known yet), and
    // only BOTH together: filling just half (a provider while the model is still
    // unknown, or vice versa) would make providerCompatible false on the next
    // write and drop the inherited denominator / categories. Keep both or neither.
    if (model && typeof model === "object") {
      if (!haveModel && !haveProvider) {
        if (hookModelID !== "unknown") {
          lastKnownModelCache.set(sid, hookModelID);
        }
        if (hookProviderID) {
          lastKnownProviderCache.set(sid, hookProviderID);
        }
      }
      pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
      pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);
    }

    // The `lastKnown*` counters are per-instance RAM, filled on
    // `session.step.ended`. A compaction request can be served by an instance
    // that never ran a step for this session: a short-lived `oc run "/compact"`
    // process, or the background compaction job opencode 2.3.1+ runs by default.
    // Those counters are empty there, so the write below used to be skipped
    // entirely; if the process then exited before the trailing
    // `session.compacted` event, the compaction left no trace at all - no stale
    // mark, no note (observed on 2.3.2 with `oc run "/compact"` and
    // `--standalone`). The shared state file already carries the last measured
    // numbers for the session, so borrow them: the stale mark then describes the
    // pre-compaction context the UI was showing a moment ago.
    const inMemoryCtx = lastKnownCtx(sid);
    const measuredHere = inMemoryCtx > 0;
    // Guard the shared file like every other read: a poisoned sessionID must
    // never be used as a lookup key (a plain object would just miss, but the
    // mismatch is not worth keeping).
    const persistedRaw =
      measuredHere || !isSafeSessionKey(sid) ? null : readStateSnapshot()[sid];
    // B17: an est-only entry (written by the context hook before any completed
    // step) is NOT a real measurement - a no-op compaction on a fresh session
    // must not borrow it and stamp a fake stale badge. Treat it as absent.
    const persisted =
      persistedRaw && persistedRaw.est === true ? null : persistedRaw;
    const ctxTokens = measuredHere
      ? inMemoryCtx
      : safeSaneOrNull(persisted?.ctx) || 0;
    if (ctxTokens > 0) {
      // Borrow the WHOLE identity from the entry the numbers came from. A
      // half-borrowed write (numbers from the persisted entry of model A, model
      // tag from RAM for model B) would persist A's split under B and, because
      // `sameModelAsPrev` would then be false, also drop the inherited limit.
      const effModel = measuredHere
        ? lastKnownModel(sid)
        : typeof persisted?.model === "string" && persisted.model
          ? persisted.model
          : "unknown";
      const effProvider = measuredHere
        ? lastKnownProvider(sid)
        : typeof persisted?.providerID === "string"
          ? persisted.providerID
          : "";
      const effInput = measuredHere
        ? lastKnownInput(sid)
        : safeSaneOrNull(persisted?.input) || 0;
      const effReasoning = measuredHere
        ? lastKnownReasoning(sid)
        : safeSaneOrNull(persisted?.reasoning) || 0;
      const lines = buildLiveLinesV2(
        sid,
        effModel,
        effProvider,
        effInput,
        ctxTokens,
        effReasoning,
        directory,
      );
      // B9: the hook is the PRIMARY pre-compaction capture. ctxTokens is the
      // last measured context the UI showed a moment ago -- exactly "before
      // the compaction". The trailing session.compacted event is only a
      // fallback for instances that did not see this hook.
      const hookUsable = getUsableContext(
        effProvider,
        effModel,
        undefined,
        directory,
      );
      // B12 (borrow): the persisted split is UNTRUSTED state.json input, so it
      // is normalized (safeCategories -> numbers / nulls) before the converter
      // derives the residual `other` from the borrowed effInput. Raw garbage
      // (a hand-edited string, a negative) must not leak into the snapshot. An
      // empty or all-zero object (categories: {}) is "no split": it stays null
      // instead of claiming every token is `other`.
      const safeCats = safeCategories(
        persisted?.categories && typeof persisted.categories === "object"
          ? persisted.categories
          : {},
      );
      const borrowedCats = sumCategories(safeCats) > 0 ? safeCats : null;
      const wrote = writeStateFile(
        sid,
        effModel,
        effProvider,
        effInput,
        ctxTokens,
        effReasoning,
        {
          compacted: true,
          preCompaction: {
            ctx: ctxTokens,
            input: effInput,
            reasoning: effReasoning,
            // B12: the pre-compaction category split, so /cx can show what ate
            // the window BEFORE the compaction (previously only ctx/input were
            // captured). The split MUST come from the same measurement as ctx:
            // measuredHere -> this instance's own payload (parts + effInput);
            // borrowed -> the persisted entry's categories (its own measurement).
            // Never mix the CURRENT payload's split with a BORROWED ctx/model - a
            // background compaction job / `oc run "/compact"` can use another model
            // and window, so that would print a split describing a different
            // request (the same half-borrowed-write hazard as cacheRead/denom).
            // No persisted split -> null (not fake zeros, which would claim every
            // token is `other`).
            categories: measuredHere
              ? breakdownCategories(parts, effInput)
              : borrowedCats
                ? // 2.1.3: the borrowed split keeps the media attribution - the
                  // items come from the entry's own metadata (the same
                  // measurement the categories were persisted with), so the
                  // snapshot partitions the residual into media/other exactly
                  // like the entry on disk.
                  breakdownCategories(
                    {
                      ...borrowedCats,
                      mediaItems: safeMedia(persisted?.media)?.items ?? 0,
                    },
                    effInput,
                  )
                : null,
            // Borrowed path: the entry's own cache figures belong to the same
            // measurement as the borrowed ctx, so carry them into the snapshot
            // (writeStateFile inherits the top-level counts separately). The
            // pair moves with its own full-prompt figure (cacheInput) either way.
            cacheRead: measuredHere
              ? lastKnownCacheRead(sid)
              : typeof persisted?.cacheRead === "number"
                ? persisted.cacheRead
                : null,
            cacheWrite: measuredHere
              ? lastKnownCacheWrite(sid)
              : typeof persisted?.cacheWrite === "number"
                ? persisted.cacheWrite
                : null,
            cacheInput: measuredHere
              ? lastKnownCacheInput(sid)
              : typeof persisted?.cacheInput === "number"
                ? persisted.cacheInput
                : null,
            // Usable window AT CAPTURE TIME: the percentage denominator for
            // the "before compaction" line (model switches must not re-base it).
            // Borrowed path: ctx comes from the persisted entry, so the entry's
            // own `usable` is the denominator for that SAME measurement. A
            // leftover preCompaction.denom belongs to an EARLIER compaction (a
            // different window) and is only a last resort.
            denom: measuredHere
              ? hookUsable?.usable ?? null
              : typeof persisted?.usable === "number" && persisted.usable > 0
                ? persisted.usable
                : typeof persisted?.preCompaction?.denom === "number"
                  ? persisted.preCompaction.denom
                  : null,
            capturedAt: new Date().toISOString(),
            // Provenance: "compaction-hook" only when these are THIS
            // instance's own counters; a borrowed snapshot is labelled as such.
            source: measuredHere ? "compaction-hook" : "persisted-borrow",
          },
          // Null in the borrowed branch: writeStateFile inherits the persisted
          // prompt-cache figures from that same entry.
          cacheRead: measuredHere ? lastKnownCacheRead(sid) : null,
          cacheWrite: measuredHere ? lastKnownCacheWrite(sid) : null,
          cacheInput: measuredHere ? lastKnownCacheInput(sid) : null,
          // Refresh the persisted lifetime too: a usage.updated write may have
          // been throttled, and after a compaction the current total is exactly
          // what a reader wants to see (it never resets on compaction).
          ...lifetimeOpts(sid),
          directory,
        },
      );
      // Arm the fallback guard for the trailing `session.compacted` event ONLY
      // when this hook actually PERSISTED the measurement (writeStateFile
      // returns false on a busy lock / unsafe key / failed rename). A hook that
      // wrote nothing leaves the entry untouched; arming there would tell the
      // later event "already handled" and the compaction would leave no trace at
      // all - no stale mark, no note ("after compaction nothing happens").
      if (wrote) {
        lastCompactionHookAt.set(sid, Date.now());
        pruneMap(lastCompactionHookAt, MAX_TRACKED_SESSIONS);
      }
      // Claim key derived from the PAYLOAD shape (message count + total
      // estimated chars): identical across plugin instances for the SAME
      // compaction (cross-instance dedup preserved) yet distinct per compaction
      // — a session-only key would log just the first compaction on a session.
      const messages = Array.isArray(context.messages) ? context.messages : [];
      const sig =
        `${messages.length}:` +
        (parts.userChars +
          parts.assistantChars +
          parts.reasoningChars +
          parts.toolArgsChars +
          parts.toolOutChars +
          (parts.systemChars || 0) +
          (parts.toolSchemasChars || 0));
      pushFinalSummary(`compaction-hook:${sid}:${sig}`, [
        `[${new Date().toISOString()}] COMPACTION (hook) session=${sid} — pre-compaction snapshot ${wrote ? "captured" : "estimated only (state write refused)"}`,
        ...lines.slice(1),
      ]);
    }
  } catch (err) {
    logErr("v2 compaction hook failed", err);
  }
}

// OI-3 (2.1.4, host 2.6.0): handler for the new "experimental.step" session
// hook. The host fires it before EVERY model step (and again right after a
// compaction inside a step) with `SessionStep { sessionID, first, messages }`,
// where `first` marks the first step since new input started work after the
// session went idle - i.e. a TURN BOUNDARY.
//
// On that boundary the in-memory prompt-cache TRIO for the session is dropped:
// the live surfaces must immediately stop pairing the fresh prompt with the
// PREVIOUS turn's cache figures (lastKnownCacheRead/Write/Input move together;
// see the step.ended ingestion below). The exact-equality guard in
// buildLiveLinesV2 (pairSameRequest) is still necessary, but this makes the
// boundary explicit instead of relying on the displayed input happening to
// differ. Deliberately NOT touched: lastKnownInputCache - the last-known input
// display is meant to persist until the new measurement replaces it.
//
// All THREE maps must be cleared, not just the anchor: a boundary that leaves
// the old read/write behind would make the very next write path see an
// "own pair" (read != null) and anchor the persisted cacheInput to the NEW
// full prompt - fabricating a valid-looking pair out of the previous turn's
// read/write and printing a hit rate from a different request. With the trio
// gone, a silent first step of the new turn yields ownPair === false and the
// write inherits the previous trio with its own anchor (n/a semantics).
//
// `first === false` (subsequent steps of the same turn, and the post-compaction
// refire) is a no-op: step.ended events deliver fresh cache figures and own
// the slot atomically per step. HOT PATH: this fires before every model step,
// so there is no per-step logging and no new state - the delete below is the
// whole effect (a delete shrinks the map, so no pruneMap is needed).
//
// `ctx` is accepted for handler-signature symmetry with onV2Context /
// onV2Compaction (the registration closure already has it); nothing needs it.
function onV2ExperimentalStep(step, ctx) {
  try {
    if (!step || typeof step !== "object") return;
    if (step.first !== true) return;
    const sid = step.sessionID;
    if (!sid) return;
    // The trio moves together, so it is invalidated together (see above).
    lastKnownCacheReadCache.delete(sid);
    lastKnownCacheWriteCache.delete(sid);
    lastKnownCacheInputCache.delete(sid);
  } catch (err) {
    logErr("v2 experimental.step hook failed", err);
  }
}

// ---------------------------------------------------------------------------
// V2 fallback: derive the message-based categories from the session's persisted
// message list when the context hook did NOT populate the cache for this
// session. This happens when the request was served by a DIFFERENT plugin
// instance (the public event stream is mirrored to every instance, but the
// breakdown cache is process-local) or when the hook did not fire at all.
//
// Only user / assistant / reasoning / tool-args / tool-OUT can be derived from
// the persisted SessionMessageInfo[]: the ASSEMBLED system prompt and the tool
// schemas are exclusive to the context hook, so they stay null ("n/a" in the
// sidebar) unless the hook ran. Tool RESULTS are counted from the resolved
// `state.content` (ToolContent[]) of completed / errored tool parts.
function estimateBreakdownFromClientMessages(messages) {
  let userChars = 0;
  let assistantChars = 0;
  let reasoningChars = 0;
  let toolArgsChars = 0;
  let toolOutChars = 0;
  const toolOutByTool = {};
  const instances = [];
  for (const m of messages || []) {
    if (!m || typeof m !== "object") continue;
    if (m.type === "user") {
      const t = estimateTokens(m.text);
      userChars += t;
    } else if (m.type === "assistant") {
      const parts = Array.isArray(m.content) ? m.content : [];
      for (const p of parts) {
        if (p?.type === "text") {
          const t = estimateTokens(p.text);
          assistantChars += t;
        } else if (p?.type === "reasoning") {
          const t = estimateTokens(p.text);
          reasoningChars += t;
        } else if (p?.type === "tool") {
          // state.input is a string while streaming; only count the resolved
          // object (running/completed/error) to avoid partial counts.
          const input = p?.state?.input;
          if (input && typeof input === "object") {
            toolArgsChars += estJson(input);
          }
          // Tool results: completed / errored states carry the payload in
          // state.content (ToolContent[]: {type:"text",text}|{type:"file"}) —
          // NOT state.output (that field does not exist on SessionMessageInfo).
          // Count text items; file items are URI references, skipped (same
          // policy as the hook path).
          const content = p?.state?.content;
          if (Array.isArray(content)) {
            let outChars = 0;
            let text = "";
            for (const item of content) {
              if (item?.type === "text" && typeof item.text === "string") {
                outChars += estimateTokens(item.text);
                if (text.length <= 4096) text += item.text;
              }
            }
            toolOutChars += outChars;
            // The persisted tool part carries its name on `p.name`
            // (SessionMessageAssistantTool.name) — same field as the hook path.
            addToolOut(toolOutByTool, p?.name, outChars);
            const target = extractToolTarget(p?.name, input);
            if (outChars > 0 && instances.length < MAX_WASTE_INSTANCES) {
              instances.push({
                name: p?.name || null,
                target,
                tokens: outChars,
                fp: contentFingerprint(text),
              });
            }
          }
        }
      }
    }
  }
  const reclaimRaw = instances.length > 0 ? computeReclaim(instances) : null;
  const reclaim = reclaimRaw && reclaimRaw.tokens > 0 ? reclaimRaw : null;
  return {
    userChars,
    assistantChars,
    reasoningChars,
    toolArgsChars,
    toolOutChars,
    toolOutByTool,
    systemChars: null,
    toolSchemasChars: null,
    reclaim,
  };
}

// Fill breakdownCache for a session when the context hook has not already done
// so. Throttled, fault-tolerant, READ-ONLY. Hook data always wins.
async function ensureV2Breakdown(ctx, sessionID) {
  if (!sessionID) return;
  const cached = breakdownCache.get(sessionID);
  if (cached && cached.source === "context-hook") return; // hook data wins
  const now = Date.now();
  if (
    now - (v2ContextFetchTimes.get(sessionID) || 0) <
    V2_CONTEXT_FETCH_THROTTLE_MS
  ) {
    return;
  }
  v2ContextFetchTimes.set(sessionID, now);
  pruneMap(v2ContextFetchTimes, MAX_TRACKED_SESSIONS);
  try {
    const res = await withTimeout(
      ctx.session.context({ sessionID }),
      V2_FALLBACK_TIMEOUT_MS,
      "session.context",
    );
    const msgs = Array.isArray(res) ? res : res?.data;
    if (Array.isArray(msgs)) {
      // Re-check AFTER the await: the context hook may have populated the cache
      // while this fetch was in flight — hook data must win and must never be
      // overwritten by a late fallback.
      const latest = breakdownCache.get(sessionID);
      if (!latest || latest.source !== "context-hook") {
        breakdownCache.set(sessionID, {
          ...estimateBreakdownFromClientMessages(msgs),
          capturedAt: Date.now(),
          source: "client-context",
          model: lastKnownModel(sessionID),
        });
        pruneMap(breakdownCache, MAX_TRACKED_SESSIONS);
      }
    }
  } catch (err) {
    logErr("v2 session.context fallback failed", err);
  }
  // Opportunistically resolve the model: Desktop selects it AFTER
  // session.created, so without this (or session.model.selected) a session can
  // stay "unknown" even though its limit is resolvable.
  if (
    !lastKnownModelCache.has(sessionID) ||
    !lastKnownProviderCache.has(sessionID)
  ) {
    try {
      const info = await withTimeout(
        ctx.session.get({ sessionID }),
        V2_FALLBACK_TIMEOUT_MS,
        "session.get",
      );
      const model = info?.model ?? info?.data?.model;
      if (model && typeof model === "object") {
        if (typeof model.id === "string") lastKnownModelCache.set(sessionID, model.id);
        if (typeof model.providerID === "string") {
          lastKnownProviderCache.set(sessionID, model.providerID);
        }
        pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
        pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);
      }
    } catch (err) {
      logErr("v2 session.get model fallback failed", err);
    }
  }
}

// Depth bound: match V1's MAX_SUBAGENT_DEPTH so the same limits apply here.
const MAX_SUBAGENT_DEPTH = 3;
// Count bound: unbounded BFS fans out too many concurrent sessions.
const MAX_SUBAGENT_SESSIONS = 64;

// V2 subagent aggregation: recursive BFS over the state.json snapshot, so a
// session that was created before this plugin instance loaded is found too.
// The snapshot is the ONLY source for the discovery walk; sessionTotals
// provides the per-session in-memory usage; state.json categories add the
// hook-measured per-session breakdown.
//
// Caps mirror V1 (aggregateSubagents): depth + session count, counted at
// DISCOVERY, so a deep fan-out cannot slip past the cap. Phantom sessions
// (all-zero entries) contribute nothing to counts or tokens.
function aggregateSubagentsV2(sessionID) {
  const result = {
    count: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    perChild: [],
    levels: new Array(MAX_SUBAGENT_DEPTH).fill(0),
    truncated: { depth: false, count: false, error: false, dropped: 0 },
    // family categories: summed from state.json entries (all descendants)
    family: {
      user: 0,
      assistant: 0,
      reasoning: 0,
      toolArgs: 0,
      toolOut: 0,
      system: 0,
      toolSchemas: 0,
      media: 0,
      other: 0,
    },
  };

  try {
    const state = readStateSnapshot();

    // visited set for cycle/dedup + cap tracking (same as V1).
    const visited = new Set();
    const queue = [{ id: sessionID, depth: 0 }];
    let taken = 0; // sessions counted at discovery (root excluded)
    let droppedByDepth = 0;
    let droppedByCount = 0;

    // Dedupe for input/output/reasoning totals: a session reached both through
    // the state.json BFS here and through the RAM-only sessionParentCache loop
    // below would otherwise be counted twice.
    const countedTotals = new Set();

    // Index snapshot by parentID once (O(n)) for efficient BFS.
    const byParent = new Map();
    for (const [id, entry] of Object.entries(state)) {
      if (!isSafeSessionKey(id)) continue;
      const pid = entry?.parentID;
      if (!pid) continue;
      let set = byParent.get(pid);
      if (!set) { set = new Set(); byParent.set(pid, set); }
      set.add(id);
    }

    while (queue.length > 0) {
      const { id: curID, depth: curDepth } = queue.shift();
      if (visited.has(curID)) continue;
      visited.add(curID);

      // Aggregate sessionTotals for this session (for subagent totals).
      const t = sessionTotals.get(curID);
      if (t && curID !== sessionID) {
        if (!countedTotals.has(curID)) {
          countedTotals.add(curID);
          result.input += t.input || 0;
          result.output += t.output || 0;
          result.reasoning += t.reasoning || 0;
        }
      }

      // Non-root session: a single state lookup drives the family category
      // sums, the phantom check, the family count and (for direct children)
      // the per-child row, so an id is never looked up twice.
      if (curID !== sessionID) {
        const entry = Object.prototype.hasOwnProperty.call(state, curID)
          ? state[curID]
          : null;
        const cats = entry ? safeCategories(entry.categories || {}) : null;
        if (cats) {
          result.family.user += cats.user || 0;
          result.family.assistant += cats.assistant || 0;
          result.family.reasoning += cats.reasoning || 0;
          result.family.toolArgs += cats.toolArgs || 0;
          result.family.toolOut += cats.toolOut || 0;
          result.family.system += cats.system || 0;
          result.family.toolSchemas += cats.toolSchemas || 0;
          result.family.media += cats.media || 0;
          result.family.other += cats.other || 0;
        }

        // Phantom entries (canonical predicate via state.js) must not appear as
        // rows. Check BEFORE building the per-child row so a zero-token child
        // is neither counted nor rendered -- against the stated "zero rows".
        const isPhantom = entry && isEmptyStateEntry(entry);

        // Count non-root, non-phantom sessions (root excluded per B1).
        if (!isPhantom) {
          result.count++;
          const d1 = curDepth; // 1 = direct children of root
          if (d1 >= 1 && d1 <= MAX_SUBAGENT_DEPTH) {
            result.levels[d1 - 1]++;
          }
        }

        // Build per-child row for the root's direct children only (display cap
        // applies here, but the count/total is over ALL descendants).
        if (curDepth === 1 && !isPhantom) {
          // Only the root's direct children get a per-child row.
          const childInput = t ? (typeof t.ctx === "number" ? t.ctx : 0) : 0;
          const lim = t ? getModelLimit(t.providerID, t.modelID) : null;
          const ratio = lim && childInput > 0 ? childInput / lim : null;
          result.perChild.push({
            id: curID,
            input: childInput,
            limit: lim,
            ratio,
            // Only for children that have a state entry with categories.
            categories: cats
              ? {
                  user: cats.user || 0,
                  assistant: cats.assistant || 0,
                  reasoning: cats.reasoning || 0,
                  toolArgs: cats.toolArgs || 0,
                  toolOut: cats.toolOut || 0,
                  system: cats.system || 0,
                  toolSchemas: cats.toolSchemas || 0,
                  media: cats.media || 0,
                  other: cats.other || 0,
                }
              : null,
            // Also track sessionTotals categories when no state entry exists.
            output: t ? (t.output || 0) : 0,
            reasoning: t ? (t.reasoning || 0) : 0,
          });
        }
      }

      // BFS children of curID.
      const children = byParent.get(curID) || [];
      for (const child of children) {
        if (visited.has(child)) continue;
        // Cap at discovery: mark BEFORE checking so a child shared by two
        // parents is counted once even when dropped.
        if (curDepth + 1 > MAX_SUBAGENT_DEPTH) {
          droppedByDepth++;
          continue;
        }
        if (taken >= MAX_SUBAGENT_SESSIONS) {
          droppedByCount++;
          continue;
        }
        taken++;
        queue.push({ id: child, depth: curDepth + 1 });
      }
    }

    // Subagent input/output/reasoning: only from sessionTotals (in-memory).
    // Root's own totals are NOT included in the subagents total.
    // Counted in the BFS loop above; this loop covers RAM-only children not
    // yet in state.json (e.g. new subagents from a live instance).
    for (const [childID, parentID] of sessionParentCache) {
      if (countedTotals.has(childID)) continue; // already counted via BFS
      if (parentID !== sessionID) continue;
      const t = sessionTotals.get(childID);
      if (t) {
        countedTotals.add(childID);
        result.input += t.input || 0;
        result.output += t.output || 0;
        result.reasoning += t.reasoning || 0;
      }
    }

    result.truncated.depth = droppedByDepth > 0;
    result.truncated.count = droppedByCount > 0;
    result.truncated.dropped = droppedByCount + droppedByDepth;
  } catch (err) {
    logErr("aggregateSubagentsV2 failed", err);
    // Return a minimal result rather than crashing the live log path.
  }

  return result;
}

// Convert a persisted state.json entry into the in-memory breakdown shape so the
// diagnostic log can render categories another instance measured with the
// request hook. Everything here is UNTRUSTED shared-file data: reuse the same
// sanitisers the writer and the command report use, so a poisoned entry cannot
// inject unbounded arrays, negative counts or foreign shapes into the log.
function stateEntryToBreakdown(entry) {
  const c = entry?.categories || {};
  const user = safeSaneOrNull(c.user) ?? 0;
  const assistant = safeSaneOrNull(c.assistant) ?? 0;
  const reasoning = safeSaneOrNull(c.reasoning) ?? 0;
  const toolArgs = safeSaneOrNull(c.toolArgs) ?? 0;
  const toolOut = safeSaneOrNull(c.toolOut) ?? 0;
  // 2.1.3: the persisted media metadata belongs to the SAME measurement as
  // the carried residual (`otherChars`), so it rides along - a borrowed
  // snapshot keeps the honest `media` label instead of flipping back to
  // `other`. Absent / malformed -> no media (safeMedia nulls it).
  const media = safeMedia(entry?.media);
  return {
    userChars: user,
    assistantChars: assistant,
    reasoningChars: reasoning,
    toolArgsChars: toolArgs,
    toolOutChars: toolOut,
    toolOutByTool: safeToolOutByTool(entry?.toolOutByTool),
    systemChars: safeSaneOrNull(c.system),
    toolSchemasChars: safeSaneOrNull(c.toolSchemas),
    reclaim: safeReclaim(entry?.reclaim, false),
    // The entry's residual was computed against the INPUT the hook saw. This
    // instance may have a different `lastKnownInput` (a mirror that only saw the
    // trailing event has 0), so the residual must be carried over instead of
    // recomputed - otherwise the log prints a non-zero breakdown next to
    // "other 0 (= input - sum of estimates)".
    // The residual CELLS (2.1.3 partition): `other` and `media`. The display
    // reconstructs the two residual rows from their SUM (the residual the hook
    // computed against the input IT saw) plus the carried media items - legacy
    // entries carry the whole residual in `other` and read identically. This
    // instance may have a different `lastKnownInput` (a mirror that only saw
    // the trailing event has 0), so the cells must be carried over instead of
    // recomputed - otherwise the log prints a non-zero breakdown next to
    // "other 0 (= input - sum of estimates)".
    otherChars: safeSaneOrNull(c.other),
    mediaChars: safeSaneOrNull(c.media),
    capturedAt: Date.parse(entry?.updatedAt) || 0,
    source: entry?.source || "snapshot",
    mediaItems: media ? media.items : 0,
    mediaBytes: media ? media.bytes : 0,
  };
}

// V2: assemble the live breakdown lines (no client, no fallback fetch —
// the context hook fills breakdownCache on every request).
//
// `inputTokens` is the FULL prompt: the wire `tokens.input` is non-cached
// only, and the step.ended caller normalises it with the step's cache pair
// (promptTotalOf) before passing it. Summary callers pass the last-known
// lastKnownInput — already normalised for entries written since this
// contract landed.
//
// `stepCache` (optional `{read, write}`): the provider-cache figures of the
// CURRENT step, passed by the session.step.ended caller. Passing them — even
// as nulls — scopes the prompt-cache line to THIS request: a step whose
// provider stayed silent then prints n/a instead of re-using the previous
// step's figures against the new input. Callers that summarise the last
// measurement (compaction hook, compacted/final summaries) omit it and keep
// the last-known figures.
function buildLiveLinesV2(sessionID, modelID, providerID, inputTokens, ctxTokens, reasoningTokens, directory, stepCache = null) {
  const lines = [];
  const ts = new Date().toISOString();
  const limit = getModelLimit(providerID, modelID);
  const usableInfo = getUsableContext(providerID, modelID, undefined, directory);

  // A client-context fallback cannot see the system prompt or the tool schemas:
  // its `other` swallows both and, right after a compaction, it can even read a
  // nearly empty conversation. The log is shared by every instance, so when
  // ANOTHER instance has measured this session with the request hook, that
  // measurement (state.json) is the truthful one to print here - same priority
  // as writeStateFile / collectSessionReport. `!bd` (this instance has no cache
  // entry at all, e.g. it only saw the trailing event) takes the same path.
  // Only the DISPLAY is substituted; the cache itself is left alone.
  //
  // The counters come from the same snapshot on purpose: this instance's
  // input/ctx belong to ITS view (a mirror that only saw the trailing event has
  // 0), and mixing them with the hook's categories made the header contradict
  // the "other = input - sum of estimates" line right below it.
  let bd = breakdownForModel(sessionID, modelID);
  // A breakdown measured for a DIFFERENT model is not this session's split any
  // more: dropping it falls through to the state.json snapshot path below (which
  // is model-consistent) or to the header-only path.
  let snapInputTokens = null;
  let snapCtxTokens = null;
  let snapAt = null;
  let borrowedSnapshot = false;
  // The shared state file is read AT MOST ONCE per build: the borrow branch
  // needs it when the live breakdown is missing/unusable, and the B21 cache
  // fallback needs it when this instance has no live cache figures. Same
  // snapshot, one file read.
  let snapEntryRead = false;
  let snapEntry = null;
  const readSnapEntry = () => {
    if (!snapEntryRead) {
      snapEntryRead = true;
      snapEntry = isSafeSessionKey(sessionID)
        ? readStateSnapshot()[sessionID]
        : null;
    }
    return snapEntry;
  };
  // A hook breakdown whose instance has NO request counters is just as
  // unprintable as a fallback: the categories are measured, but the total this
  // instance knows is 0 (it never completed a step - e.g. a mirror that only
  // saw the compaction hook). Such an entry also takes the state.json path, so
  // the header and the categories come from ONE measurement instead of a
  // `ctx=0` header sitting above non-zero categories.
  const haveLocalCounters =
    (typeof inputTokens === "number" && inputTokens > 0) ||
    (typeof ctxTokens === "number" && ctxTokens > 0);
  if (
    !bd ||
    bd.source === "client-context" ||
    (isHookSource(bd.source) && !haveLocalCounters)
  ) {
    const entry = readSnapEntry();
    if (isHookMeasuredEntry(entry)) {
      bd = stateEntryToBreakdown(entry);
      snapInputTokens = safeSaneOrNull(entry.input);
      snapCtxTokens = safeSaneOrNull(entry.ctx);
      snapAt = typeof entry.updatedAt === "string" ? entry.updatedAt : null;
      borrowedSnapshot = true;
    }
  }
  // The prompt-cache figures THIS build may use: for a step.ended caller the
  // step's own figures (possibly null — the provider stayed silent THIS
  // request); for summary callers the last-known per-session figures.
  const crLive = stepCache
    ? safeSaneOrNull(stepCache.read)
    : lastKnownCacheRead(sessionID);
  const cwLive = stepCache
    ? safeSaneOrNull(stepCache.write)
    : lastKnownCacheWrite(sessionID);
  // B21 (2.0.6) persisted fallback. The displayed pair must describe the SAME
  // request as the displayed input:
  //   - a BORROWED snapshot (borrowedSnapshot: the header's input IS the
  //     entry's input) always renders the entry's own pair — pairing the live
  //     step's figures with a borrowed input would mix two requests;
  //   - otherwise the snapshot pair is allowed only when the denominator
  //     itself is the snapshot's measurement (no own counters at all — a
  //     mirror / fresh process — or the counters were PASSED from the
  //     snapshot: the compaction hook re-printing a persisted measurement)
  //     AND no live pair exists. An instance WITH its own counters but no
  //     provider cache figures prints n/a instead.
  const snapCacheAllowed = !haveLocalCounters || snapInputTokens != null;
  const useSnapCache =
    borrowedSnapshot || (snapCacheAllowed && crLive == null && cwLive == null);
  let snapCacheRead = null;
  let snapCacheWrite = null;
  let snapCacheInput = null;
  if (useSnapCache) {
    const entry = readSnapEntry();
    snapCacheRead = safeSaneOrNull(entry?.cacheRead);
    snapCacheWrite = safeSaneOrNull(entry?.cacheWrite);
    // The full prompt the entry's pair was measured against (moved together
    // with the pair since 2.0.6; null on legacy entries -> no rate).
    snapCacheInput = safeSaneOrNull(entry?.cacheInput);
  }
  const source = bd?.source || "none";
  const rt = typeof reasoningTokens === "number" ? reasoningTokens : 0;
  const effInput = snapInputTokens != null ? snapInputTokens : inputTokens;
  const effCtx = snapCtxTokens != null ? snapCtxTokens : ctxTokens;
  // Only a POSITIVE counter is knowledge. A zero is exactly what the broken
  // case looks like (a state entry written by the trailing-event fallback of a
  // mirror instance carries `ctx: 0, input: 0`), and treating it as "known"
  // would reprint the very `ctx=0` this path exists to avoid.
  const haveSnapCounters =
    (typeof snapInputTokens === "number" && snapInputTokens > 0) ||
    (typeof snapCtxTokens === "number" && snapCtxTokens > 0);
  // Still unknown (no counters here AND no usable hook measurement on disk):
  // print "?" rather than a fabricated 0 that contradicts the categories below.
  const countersKnown = haveLocalCounters || haveSnapCounters;
  // `other = input - sum` needs the input itself; a ctx-only snapshot (the
  // compaction hook knows ctx but a mirror never saw the request) cannot
  // produce an honest residual.
  const inputKnown =
    countersKnown && typeof effInput === "number" && effInput > 0;
  const total = !countersKnown
    ? null
    : typeof effCtx === "number" && effCtx > 0
      ? effCtx
      : effInput;
  const denom =
    usableInfo != null
      ? usableInfo.usable
      : limit != null && limit > 0
        ? limit
        : null;
  const pct =
    denom != null && total != null
      ? ` (${((total / denom) * 100).toFixed(1)}%)`
      : "";
  // The reader must be able to tell a fresh local measurement from a borrowed
  // snapshot (and from how old it is). A snapshot without a timestamp still
  // must not look local.
  const snapNote = borrowedSnapshot
    ? ` snapshot=${snapAt || "unknown"}`
    : "";

  const shownTotal = total != null ? fmt(total) : "?";
  lines.push(
    `[${ts}] session=${sessionID} model=${modelID} ctx=${shownTotal}/${denom != null ? fmt(denom) : "?"}${pct} count=${shownTotal} usable=${usableInfo != null ? fmt(usableInfo.usable) : "?"} limit=${limit != null ? fmt(limit) : "?"} maxOutput=${usableInfo != null ? fmt(usableInfo.maxOutput) : "?"} reserved=${usableInfo != null ? fmt(usableInfo.reserved) : "?"} input=${inputKnown ? fmt(effInput) : "?"}${snapNote}`,
  );

  // Residual partition (2.1.3 owner rework): `media` and `other` are true
  // category cells that split input minus the measured text categories - the
  // WHOLE residual goes to `media` when the measurement detected media parts,
  // else everything stays in `other` (byte-identically to the pre-2.1.3 row).
  // A breakdown taken from state.json carries the cells the HOOK computed
  // against the input IT saw; this instance's `inputTokens` can differ (a
  // mirror that only saw the trailing event has 0), so the carried SUM is used
  // instead and re-partitioned by the carried media items; a live breakdown
  // derives the partition from its own input via the shared normaliser.
  // The metadata itself is sanitized through safeMedia like every surface
  // (state.json and the cache are untrusted) and the detail omits the byte
  // figure when the only detections were remote URIs (size unknown without
  // fetching).
  const media = safeMedia({ items: bd?.mediaItems, bytes: bd?.mediaBytes });
  const mediaItems = media ? media.items : 0;
  const mediaBytes = media ? media.bytes : 0;
  let mediaCell = null;
  let otherCell = null;
  if (inputKnown) {
    if (typeof bd?.otherChars === "number") {
      const carriedResidual =
        (typeof bd?.mediaChars === "number" ? bd.mediaChars : 0) +
        bd.otherChars;
      mediaCell = mediaItems > 0 ? carriedResidual : 0;
      otherCell = carriedResidual - mediaCell;
    } else {
      const split = breakdownCategories(bd, effInput);
      mediaCell = split.media;
      otherCell = split.other;
    }
  }

  if (bd) {
    lines.push(`  user        ${fmt(bd.userChars || 0)} (est tokens)`);
    lines.push(`  assistant   ${fmt(bd.assistantChars || 0)} (est tokens)`);
    const reasoningNote = rt > 0 ? ` (exact ${fmt(rt)})` : "";
    lines.push(`  reasoning   ${fmt(bd.reasoningChars || 0)} (est tokens)${reasoningNote}`);
    lines.push(`  tool args   ${fmt(bd.toolArgsChars || 0)} (est tokens, input only)`);
    lines.push(
      `  tool results ${fmt(bd.toolOutChars || 0)} (est tokens, outputs fed back)`,
    );
    lines.push(
      bd.systemChars != null
        ? `  system      ${fmt(bd.systemChars)} (est tokens)`
        : `  system      n/a (hook did not run)`,
    );
    lines.push(
      bd.toolSchemasChars != null
        ? `  tool schemas ${fmt(bd.toolSchemasChars)} (est tokens)`
        : `  tool schemas n/a`,
    );
  } else {
    lines.push(`  user        n/a (no breakdown captured yet)`);
    lines.push(`  assistant   n/a`);
    lines.push(`  reasoning   n/a`);
    lines.push(`  tool args   n/a`);
    lines.push(`  tool results n/a`);
    lines.push(`  system      n/a (hook did not run)`);
    lines.push(`  tool schemas n/a`);
  }
  // Residual rows (2.1.3 owner rework): `media` is a true 9th category row
  // and `other` keeps its own row - the two PARTITION the residual. With
  // detections the media row carries the residual number plus the items+bytes
  // annotation, and `other` prints a plain 0; without them the single `other`
  // row is byte-identical to 2.1.2. The media NUMBER is residual-derived
  // (input minus the text estimates - it includes the estimation error), so
  // the annotation keeps saying the tokens are priced provider-side, never
  // that the figure is provider-exact.
  if (otherCell == null) {
    lines.push(`  other       n/a (input unknown on this instance)`);
  } else if (mediaItems > 0) {
    lines.push(
      `  media       ${fmt(mediaCell)} ${mediaDetail(mediaItems, mediaBytes)} (= input - sum of text estimates; media tokens are priced provider-side)`,
    );
    lines.push(`  other       0`);
  } else {
    lines.push(`  other       ${fmt(otherCell)} (= input - sum of estimates)`);
  }
  lines.push(`  source      ${source}`);

  // B25 (2.0.6): does the printed table add up to the usage input? tableSum is
  // the sum of EVERY category line above INCLUDING both residual rows (`media`
  // + `other` — the partition sums back to the one residual; the persisted
  // shape carries its own hook-computed cells, the live shape re-derives them
  // from this instance's input), so the check compares exactly what the reader
  // sees.
  // The exact figure is effInput — the provider-exact prompt total — NOT the
  // ctx headline (which can include the response tokens; against it a healthy
  // request would print a constant -output% drift nobody can act on). On a
  // live measurement tableSum IS effInput by construction and the line prints
  // (ok); a drift therefore means a real internal disagreement — a stale
  // snapshot whose persisted residual belongs to another input, a fallback
  // breakdown mis-summing, a formula bug. Deliberately NOT a per-category
  // accuracy claim: providers never report per-category tokens, so the
  // chars/4 estimates cannot be calibrated against anything but the residual
  // they define. Hidden without a breakdown or without an input-derived
  // residual — never a fabricated calibration.
  if (bd && inputKnown && effInput > 0) {
    const tableSum =
      (bd.userChars || 0) +
      (bd.assistantChars || 0) +
      (bd.reasoningChars || 0) +
      (bd.toolArgsChars || 0) +
      (bd.toolOutChars || 0) +
      (bd.systemChars || 0) +
      (bd.toolSchemasChars || 0) +
      (mediaCell || 0) +
      (otherCell || 0);
    const drift = ((tableSum - effInput) / effInput) * 100;
    lines.push(
      `  calibration table=${fmt(tableSum)} exact=${fmt(effInput)}` +
        (Math.abs(drift) < 0.05
          ? ` (ok)`
          : ` (table ${drift >= 0 ? "+" : ""}${drift.toFixed(1)}%)`),
    );
  }

  // B24 (2.0.6): the host deep link (2.4.x, handled by the Desktop app) opens
  // a session across servers/locations — what same-server tab navigation
  // cannot do. It lives where the ids live (this breakdown log and the
  // final/compacted summaries), NOT the /cx panel: a ses_ id cannot fit the
  // panel width budget. Per-child ids are already printed in the subagents
  // rows, so one link per snapshot is enough.
  lines.push(`  open        opencode://session/${sessionID}`);

  // Provider-reported prompt cache (EXACT, not an estimate; a subset of the
  // FULL prompt — never folded into the category sum). Absent when the
  // provider stays silent.
  // B21 (2.0.6): the hit rate is read / input. `input` here is the FULL prompt
  // (wire non-cached input + cache read + write, normalised by promptTotalOf at
  // the step.ended ingestion point — the raw wire `tokens.input` is
  // NON-CACHED ONLY, see cache.js), so the cache fields must NOT be added to
  // the denominator again. effInput is the same figure the `input=` field
  // above prints (snapshot borrow included), so the percentage always matches
  // the numbers on the neighbouring lines. With no
  // usable figures — nothing live, and (without own counters) nothing
  // persisted, or own counters with a provider that stayed silent — it renders
  // "hit n/a", never a guess. crLive/cwLive were resolved above (step figures
  // for a step.ended build, last-known for a summary build); the pair slot is
  // atomic per step, so a summary build's last-known trio always describes one
  // request — and the gate below proves it against the displayed input.
  const cr = useSnapCache ? snapCacheRead : crLive;
  const cw = useSnapCache ? snapCacheWrite : cwLive;
  // Same-measurement gate: the rate is printed only when the pair provably
  // belongs to the request the input figure describes. A live step's pair is
  // the caller's own (or, on a borrowed snapshot, the snapshot's own after the
  // useSnapCache fix); a summary build's last-known pair must carry the input
  // it was measured against (lastKnownCacheInput) equal to the displayed one —
  // a provider that stopped reporting cache keeps the rate at n/a instead of
  // pinning a stale percentage to a newer prompt. Snapshot pairs prove the
  // same via the entry's cacheInput (null on legacy entries -> n/a).
  const pairSameRequest = useSnapCache
    ? snapCacheInput != null && snapCacheInput === effInput
    : stepCache != null
      ? true
      : (() => {
          const lki = lastKnownCacheInput(sessionID);
          return lki != null && lki === effInput;
        })();
  const cacheHit = pairSameRequest ? cacheHitRate(cr, cw, effInput) : null;
  lines.push(
    cr == null && cw == null
      ? `  prompt cache n/a (provider reported no cache tokens)`
      : `  prompt cache read=${fmt(cr || 0)} write=${fmt(cw || 0)} (hit ${cacheHitRateLabel(cacheHit)}; provider-reported; subset of input)`,
  );

  // Redundant tool output already in context (repeated target / identical
  // output). An estimate of what trimming/compaction could reclaim.
  const rcl = bd?.reclaim || null;
  if (rcl && rcl.tokens > 0) {
    lines.push(
      `  reclaim     ~${fmt(rcl.tokens)} redundant tool output (${rcl.count} duplicate(s) — estimate)`,
    );
  }

  // subagents section: recursive family aggregation (B19)
  try {
    const sub = aggregateSubagentsV2(sessionID);
    if (sub.count > 0) {
      // worst% = highest ctx% across the WHOLE family (any depth).
      const allRatios = [];
      // Ratios from sessionTotals (in-memory).
      for (const [id, parentID] of sessionParentCache) {
        if (parentID !== sessionID) continue;
        const t = sessionTotals.get(id);
        if (!t) continue;
        const lim = getModelLimit(t.providerID, t.modelID);
        if (!lim) continue;
        const ctx = typeof t.ctx === "number" ? t.ctx : 0;
        if (ctx > 0) allRatios.push(ctx / lim);
      }
      // Ratios from state.json entries (any depth).
      const state = readStateSnapshot();
      const descendants = collectDescendantSessionIDs(sessionID, state);
      for (const id of descendants) {
        const entry = Object.prototype.hasOwnProperty.call(state, id)
          ? state[id]
          : null;
        if (!entry) continue;
        const entryModel = entry.model || "unknown";
        const entryProvider = entry.providerID || "";
        const lim = getModelLimit(entryProvider, entryModel);
        if (!lim) continue;
        const ctx = typeof entry.ctx === "number" ? entry.ctx : 0;
        if (ctx > 0) allRatios.push(ctx / lim);
      }
      const worst =
        allRatios.length > 0
          ? ` worst=${(Math.max(...allRatios) * 100).toFixed(0)}%`
          : "";

      const lvl = sub.levels || [];
      const trunc = sub.truncated;
      const hasTrunc =
        trunc?.depth || trunc?.count || trunc?.error || (trunc?.dropped ?? 0) > 0;
      const depthStr = hasTrunc
        ? ` depths=${lvl[0] || 0}/${lvl[1] || 0}/${lvl[2] || 0}`
        : "";
      const truncStr = hasTrunc
        ? trunc?.dropped > 0
          ? ` +${trunc.dropped} truncated`
          : " truncated"
        : "";

      lines.push(
        `  subagents   ${sub.count} session(s): in=${fmt(sub.input)} out=${fmt(sub.output)} r=${fmt(sub.reasoning)}${worst}${depthStr}${truncStr}`,
      );

      // Per-child rows for direct children (root is excluded from perChild).
      const MAX_CHILD_ROWS = 20;
      const shown = (sub.perChild || []).slice(0, MAX_CHILD_ROWS);
      const hidden = (sub.perChild || []).slice(MAX_CHILD_ROWS);
      for (const child of shown) {
        // A short SESSION-ID suffix used as the row label (not a model name).
        const sidSuffix = child.id ? child.id.slice(-8) : "?";
        const ctxStr =
          typeof child.input === "number" && child.input > 0
            ? `ctx=${fmt(child.input)}`
            : "no-data";
        const ratioStr =
          typeof child.ratio === "number"
            ? ` (${(child.ratio * 100).toFixed(0)}%)`
            : "";
        // Short categories when available (direct children only).
        const catStr = child.categories
          ? ` u=${fmt(child.categories.user)} a=${fmt(child.categories.assistant)} r=${fmt(child.categories.reasoning)} t=${fmt((child.categories.toolArgs || 0) + (child.categories.toolOut || 0))}`
          : "";
        lines.push(
          `    ${sidSuffix} ${ctxStr}${ratioStr}${catStr}`,
        );
      }
      if (hidden.length > 0) {
        lines.push(`    +${hidden.length} more child session(s)`);
      }

      // Family categories: summed from all descendant state entries.
      const fam = sub.family;
      const famSum =
        (fam.user || 0) +
        (fam.assistant || 0) +
        (fam.reasoning || 0) +
        (fam.toolArgs || 0) +
        (fam.toolOut || 0) +
        (fam.system || 0) +
        (fam.toolSchemas || 0) +
        (fam.media || 0) +
        (fam.other || 0);
      if (famSum > 0) {
        lines.push(
          `  family cats u=${fmt(fam.user)} a=${fmt(fam.assistant)} r=${fmt(fam.reasoning)} t=${fmt(fam.toolArgs)} to=${fmt(fam.toolOut)} s=${fmt(fam.system)} ts=${fmt(fam.toolSchemas)} m=${fmt(fam.media)} o=${fmt(fam.other)}`,
        );
      }

      // Combined total: parent (this session's own live counters) + whole family.
      // Use sessionTotals for the root's own input/output/reasoning.
      const rootTot = sessionTotals.get(sessionID);
      const rootInput = rootTot ? (rootTot.input || 0) : 0;
      const rootOutput = rootTot ? (rootTot.output || 0) : 0;
      const rootReasoning = rootTot ? (rootTot.reasoning || 0) : 0;
      const combinedInput = rootInput + sub.input;
      const combinedOutput = rootOutput + sub.output;
      const combinedReasoning = rootReasoning + sub.reasoning;
      lines.push(
        `  combined    in=${fmt(combinedInput)} out=${fmt(combinedOutput)} r=${fmt(combinedReasoning)}`,
      );
    } else {
      lines.push(`  subagents   0`);
    }
  } catch (err) {
    logErr("v2 subagent aggregation failed", err);
    lines.push(`  subagents   n/a`);
  }

  return lines;
}

// Pure wire->plugin token ingestion for one `session.step.ended` payload
// (exported for the test harness). Returns the sanitised figures every
// downstream consumer speaks:
//   - wireInput: the RAW wire `tokens.input` (non-cached only; kept for the
//     sessionTotals "processed" metric, which must not re-count cache hits);
//   - fullInput: the FULL prompt = wire input + cacheRead + cacheWrite
//     (promptTotalOf). The WIRE `tokens.input` is NON-CACHED ONLY (2.4.5
//     host: the mapper assigns `input: nonCachedInputTokens`; the internal
//     `Usage.inputTokens` that IS inclusive never reaches this event), so
//     everything downstream — lastKnown caches, buildLiveLinesV2, state.json,
//     the reports — is fed fullInput. A provider that reports no cache
//     figures makes the wire input the full prompt itself;
//   - output / reasoning / ctx (tokenCountOf: total when the host ships it,
//     else input + output + reasoning + read + write);
//   - cacheRead / cacheWrite: sanitised (NaN/negative/absent -> null).
function ingestStepTokens(data) {
  const t = data?.tokens || {};
  const wireInput = typeof t.input === "number" ? t.input : 0;
  const output = typeof t.output === "number" ? t.output : 0;
  const reasoning = typeof t.reasoning === "number" ? t.reasoning : 0;
  const ctx = tokenCountOf(t);
  const cacheRead = safeSaneOrNull(t.cache?.read ?? t.cacheRead);
  const cacheWrite = safeSaneOrNull(t.cache?.write ?? t.cacheWrite);
  return {
    wireInput,
    output,
    reasoning,
    ctx,
    cacheRead,
    cacheWrite,
    fullInput: promptTotalOf(wireInput, cacheRead, cacheWrite),
  };
}

// B10: the still-running background children named by an idle payload
// (`event.data.background`, host >= 2.3.0). Collects every non-empty string
// `childSessionID` / `sessionID` from the array's object entries into a Set for
// clearChildSubagentTracking. Entries may be arbitrary shapes and are untrusted,
// so the walk is wrapped: any surprise falls back to NO skip-set (the previous
// full sweep), never to a half-parsed set. Empty / absent / non-array payloads
// return undefined (nothing to protect).
function backgroundSkipSet(data) {
  const skip = new Set();
  try {
    // The read stays INSIDE the try: a getter on data.background that throws
    // (or any other surprise reading the payload) must fall through to the
    // full sweep, never crash the handler.
    const bg = data?.background;
    if (!Array.isArray(bg)) return undefined;
    for (const entry of bg) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.childSessionID === "string" && entry.childSessionID) {
        skip.add(entry.childSessionID);
      }
      if (typeof entry.sessionID === "string" && entry.sessionID) {
        skip.add(entry.sessionID);
      }
    }
  } catch {
    return undefined;
  }
  return skip.size > 0 ? skip : undefined;
}

// Round 15: the run-end persist shared by `session.idle` and
// `session.execution.succeeded` (a Desktop 2.5.1 report captured a run that
// ended with succeeded and never emitted idle). Deduped per run via
// runEndHandledCache, so the FIRST of the two signals within
// RUN_END_DEDUP_MS performs the final state write + FINAL log note exactly
// once; the second becomes a no-op. The mark is cleared by the next
// step.ended / execution.started / session.deleted (a new run re-arms it).
// The cache trio + lifetimeOpts make the write shape-identical to the one the
// step.ended throttle produces. The CHILD SWEEP stays with the idle branch
// only: succeeded carries no `background` field, so sweeping there could wipe
// still-running background children and defeat the B10 skip-set. On hosts that
// never emit idle the in-memory maps simply live until LRU eviction.
function runEndPersist(ctx, sid, event, directory) {
  const now = Date.now();
  const prev = runEndHandledCache.get(sid);
  if (typeof prev === "number" && now - prev < RUN_END_DEDUP_MS) return;
  runEndHandledCache.set(sid, now);
  pruneMap(runEndHandledCache, MAX_TRACKED_SESSIONS);
  try {
    // Fire-and-forget: the client-API fallback must NOT block this
    // instance's event loop (it would delay every other session's events).
    // The result is picked up by a later state write; the 5s throttle bounds
    // the cost. Never rejects.
    void ensureV2Breakdown(ctx, sid).catch(() => {});
    const lines = buildLiveLinesV2(
      sid,
      lastKnownModel(sid),
      lastKnownProvider(sid),
      lastKnownInput(sid),
      lastKnownCtx(sid),
      lastKnownReasoning(sid),
      directory,
    );
    writeStateFile(
      sid,
      lastKnownModel(sid),
      lastKnownProvider(sid),
      lastKnownInput(sid),
      lastKnownCtx(sid),
      lastKnownReasoning(sid),
      {
        cacheRead: lastKnownCacheRead(sid),
        cacheWrite: lastKnownCacheWrite(sid),
        cacheInput: lastKnownCacheInput(sid),
        ...lifetimeOpts(sid),
        directory,
      },
    );
    // Claim key (shared eventClaimKey helper, same strategy as the
    // compaction path and V1): bind to the event identity when the host
    // sends one (id, then any event timestamp) so mirrored instances agree
    // on one key; the short per-session bucket is the last resort for
    // identity-free events. `??` would keep an empty id and collapse every
    // run end to one key (session-only key = only the first run end per 24h
    // dedup TTL logged, an empty id = one summary per process).
    pushFinalSummary(eventClaimKey("final", event, sid, "", now), [
      `[${new Date().toISOString()}] FINAL session=${oneLine(sid)}`,
      ...lines.slice(1),
    ]);
  } catch (err) {
    logErr("v2 run-end summary (idle / execution.succeeded) failed", err);
  }
}

// V2 event handler. `event` is a V2Event ({ type, data, ... }).
async function handleV2Event(ctx, event) {
  if (!event || typeof event.type !== "string") return;
  // The instance's project directory scopes the configured compaction.buffer
  // lookup (one process can host several plugin instances, one per location).
  const directory = locationDirectory(ctx);

  // DEBUG tap (fault-tolerant, off via flag).
  debugEvent(event);

  // --- session lifecycle: parent links + model hints ---
  if (event.type === "session.created") {
    const data = event.data || {};
    const sid = data.sessionID;
    if (!sid) return;
    const parentID = data.parentID || null;
    // sessionParentCache is the durable parent link used when WRITING the
    // state.json entry (writeStateFile); discovery itself reads the persisted
    // parentID chain — see collectDescendantSessionIDs.
    sessionParentCache.set(sid, parentID);
    pruneMap(sessionParentCache, MAX_TRACKED_SESSIONS);
    if (typeof data.agent === "string" && data.agent) {
      sessionAgentCache.set(sid, data.agent);
      pruneMap(sessionAgentCache, MAX_TRACKED_SESSIONS);
    }
    if (data.model && typeof data.model === "object") {
      if (typeof data.model.id === "string") lastKnownModelCache.set(sid, data.model.id);
      if (typeof data.model.providerID === "string") {
        lastKnownProviderCache.set(sid, data.model.providerID);
      }
      pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
      pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);
    }
    return;
  }

  // Model chosen after session creation (the normal Desktop flow: the user
  // picks the model in the UI). Without this the session stays "unknown"
  // because session.created carries no model and session.step.ended has no
  // model field.
  if (event.type === "session.model.selected") {
    const d = event.data || {};
    const sid = d.sessionID;
    if (!sid) return;
    if (d.model && typeof d.model === "object") {
      if (typeof d.model.id === "string") lastKnownModelCache.set(sid, d.model.id);
      if (typeof d.model.providerID === "string") {
        lastKnownProviderCache.set(sid, d.model.providerID);
      }
      pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
      pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);
    }
    return;
  }

  // --- cumulative session usage (lifetime token spend) ---
  // `session.usage.updated` carries the session's CUMULATIVE usage - full prompt
  // (input + cache read/write) + output + reasoning, and the cost - as the host
  // aggregates it for the whole session, not a per-step delta. That is exactly
  // the "total tokens this session ever burned" figure: it does not reset on
  // compaction or a restart (the host owns the sum). Persist it so the panels can
  // show it per session and summed across the whole family. Hosts that never emit
  // this event simply keep whatever lifetime writeStateFile already inherited.
  if (event.type === "session.usage.updated") {
    const data = event.data || {};
    const sid = data.sessionID;
    if (!sid) return;
    const lifetimeTokens = tokenCountOf(data.tokens);
    if (!(lifetimeTokens > 0)) return;
    const lifetimeCost =
      typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0
        ? data.cost
        : null;
    // Absolute + monotonic: only a higher total replaces the cached one, but a
    // newer cost is kept even when the token total is unchanged.
    const prev = sessionLifetime.get(sid);
    if (!prev || lifetimeTokens > prev.tokens) {
      sessionLifetime.set(sid, {
        tokens: lifetimeTokens,
        cost: lifetimeCost ?? prev?.cost ?? null,
        at: Date.now(),
      });
    } else if (lifetimeCost != null && lifetimeCost > (prev.cost ?? -1)) {
      prev.cost = lifetimeCost;
      prev.at = Date.now();
    }
    pruneMap(sessionLifetime, MAX_TRACKED_SESSIONS);
    const now = Date.now();
    if (now - (lastLifetimeWriteAt.get(sid) || 0) >= LIFETIME_WRITE_THROTTLE_MS) {
      lastLifetimeWriteAt.set(sid, now);
      pruneMap(lastLifetimeWriteAt, MAX_TRACKED_SESSIONS);
      writeStateFile(
        sid,
        lastKnownModel(sid),
        lastKnownProvider(sid),
        undefined,
        undefined,
        undefined,
        { ...lifetimeOpts(sid), directory },
      );
    }
    return;
  }

  if (event.type === "session.deleted") {
    const sid = event.data?.sessionID;
    if (!sid) return;
    sessionLifetime.delete(sid);
    lastLifetimeWriteAt.delete(sid);
    // Round 15: a deleted session cannot run again, so its run-end mark goes
    // with it (and the sweep below must never be skipped by a stale mark).
    runEndHandledCache.delete(sid);
    pruneMap(runEndHandledCache, MAX_TRACKED_SESSIONS);
    // Discovery reads the persisted parentID chain, so the entry has to go too:
    // clearing the in-memory caches alone leaves the row in state.json until the
    // tombstone (7 days) or the LRU cap drops it, and there is no step event left
    // to filter it out as a phantom.
    pruneSessionState(sid);
    clearSessionTracking(sid);
    // Whatever this session was, its own descendants must go too: a deleted
    // parent takes the whole subtree, and a deleted child takes its own
    // sub-subagents (they would otherwise never be swept).
    clearChildSubagentTracking(sid);
    return;
  }

  if (event.type === "session.compacted") {
    const sid = event.data?.sessionID;
    if (!sid) return;
    try {
      const lines = buildLiveLinesV2(
        sid,
        lastKnownModel(sid),
        lastKnownProvider(sid),
        lastKnownInput(sid),
        lastKnownCtx(sid),
        lastKnownReasoning(sid),
        directory,
      );
      // The `compaction` HOOK already captured + persisted the exact
      // pre-compaction snapshot and marked the entry stale. This event is now a
      // FALLBACK: it re-persists only when the hook did NOT fire recently (host
      // gap, mirror instance, or a compaction path that bypassed the hook).
      // Either way the write re-persists the PRE-compaction numbers and marks
      // the entry stale, so the UI shows them as pre-compaction until the next
      // model request refreshes them.

      // B9 (fallback only): the hook instance already persisted the PRIMARY
      // pre-compaction snapshot above. Reaching a write here means this
      // instance did not handle the hook (mirror / host gap). Prefer THIS
      // instance's own pre-compaction counters (mirrored step.ended) over any
      // ctx.session.context read: by the time this event fires the request
      // context already contains the compaction summary, so a warm read would
      // capture POST-compaction numbers as "before".
      const hookAt = lastCompactionHookAt.get(sid) || 0;
      const handledByHook = Date.now() - hookAt < COMPACTION_HOOK_FALLBACK_MS;
      // nit-3: did THIS handler actually persist a pre-compaction snapshot? A
      // no-op compaction on an est-only session (no real measurement, no write)
      // must not emit a "COMPACTED ... 0/0" final-summary note.
      let recordedFallback = false;
      if (!handledByHook) {
        const rawSnap = readStateSnapshot()[sid];
        // B17: an est-only entry (written by the context hook before any
        // completed step) is NOT a real measurement - a no-op compaction on a
        // fresh session must not borrow it and stamp a fake stale badge or an
        // invented "before compaction" baseline. Treat it as absent (same rule
        // as onV2Compaction).
        const prevSnap = rawSnap && rawSnap.est === true ? null : rawSnap;
        let preCompaction = null;
        const inMemCtx = lastKnownCtx(sid);
        if (typeof inMemCtx === "number" && inMemCtx > 0) {
          const fallbackUsable = getUsableContext(
            lastKnownProvider(sid),
            lastKnownModel(sid),
            undefined,
            directory,
          );
          // B12: carry the category split from this instance's own breakdown
          // cache when it still holds this session's measurement for the model.
          const fallbackBd = breakdownForModel(sid, lastKnownModel(sid));
          preCompaction = {
            ctx: inMemCtx,
            input: lastKnownInput(sid),
            reasoning: lastKnownReasoning(sid),
            categories: fallbackBd
              ? breakdownCategories(fallbackBd, lastKnownInput(sid))
              : null,
            cacheRead: lastKnownCacheRead(sid),
            cacheWrite: lastKnownCacheWrite(sid),
            cacheInput: lastKnownCacheInput(sid),
            denom: fallbackUsable?.usable ?? null,
            capturedAt: new Date().toISOString(),
            source: "event-snapshot",
          };
        }
        // Cold fallback: borrow from the persisted entry (another instance's
        // measurement). The house rule (nothing measured -> no field) holds: a
        // session with ctx=0 in state.json has no measured baseline.
        if (!preCompaction) {
          if (prevSnap && typeof prevSnap.ctx === "number" && prevSnap.ctx > 0) {
            preCompaction = {
              ctx: prevSnap.ctx,
              input:
                typeof prevSnap.input === "number" ? prevSnap.input : null,
              reasoning:
                typeof prevSnap.reasoning === "number"
                  ? prevSnap.reasoning
                  : null,
              // B12: borrow the same entry's category split (it belongs to the
              // borrowed ctx). Absent on legacy entries -> null.
              categories:
                prevSnap.categories && typeof prevSnap.categories === "object"
                  ? prevSnap.categories
                  : null,
              cacheRead:
                typeof prevSnap.cacheRead === "number"
                  ? prevSnap.cacheRead
                  : null,
              cacheWrite:
                typeof prevSnap.cacheWrite === "number"
                  ? prevSnap.cacheWrite
                  : null,
              // The pair moves with its own full-prompt figure — the invariant
              // "no cache pair without its cacheInput proof" holds for every
              // persisted snapshot shape (hook, event fallback, this borrow).
              cacheInput:
                typeof prevSnap.cacheInput === "number"
                  ? prevSnap.cacheInput
                  : null,
              // Keep ctx and denom from the SAME measurement: the entry's own
              // usable window is the denominator for prevSnap.ctx. A leftover
              // preCompaction.denom belongs to an EARLIER compaction (a
              // different window) and is only a last resort. Never fall back to
              // the CURRENT usable here -- after a model switch that window
              // belongs to the new model and would produce a nonsense
              // percentage for the borrowed ctx.
              denom:
                typeof prevSnap.usable === "number" && prevSnap.usable > 0
                  ? prevSnap.usable
                  : typeof prevSnap.preCompaction?.denom === "number"
                    ? prevSnap.preCompaction.denom
                    : null,
              capturedAt: prevSnap.updatedAt || new Date().toISOString(),
              source: "persisted-borrow",
            };
          }
        }
        // B9 no-op guard: a compaction on a session that has NEVER been measured
        // (no preCompaction from either capture variant AND no persisted ctx)
        // must NOT write a state entry with ctx=0. Such a fake "measured with 0
        // tokens" entry would surface as a broken preCompaction baseline and
        // mislead the UI.
        const hasBaseline =
          preCompaction != null ||
          (typeof prevSnap?.ctx === "number" && prevSnap.ctx > 0);
        if (hasBaseline) {
          const wrote = writeStateFile(
            sid,
            lastKnownModel(sid),
            lastKnownProvider(sid),
            lastKnownInput(sid),
            lastKnownCtx(sid),
            lastKnownReasoning(sid),
            {
              compacted: true,
              preCompaction,
              cacheRead: lastKnownCacheRead(sid),
              cacheWrite: lastKnownCacheWrite(sid),
              cacheInput: lastKnownCacheInput(sid),
              ...lifetimeOpts(sid),
              directory,
            },
          );
          // Only a COMMITTED write justifies the "COMPACTED" note: a busy lock,
          // a tombstone barrier or a failed rename leaves state.json untouched,
          // so logging "compaction recorded" would be false (same contract as
          // the hook path, which gates lastCompactionHookAt on `wrote`).
          recordedFallback = wrote === true;
        }
      }
      // Claim key (shared eventClaimKey helper, same tiers as the idle FINAL
      // notes): the event id when the host sends a usable one; otherwise the
      // event's own timestamp; otherwise a short per-session bucket. The
      // session id stays in EVERY tier (the helper includes it): some hosts
      // number ids per session ("1", "2"), so the id only needs to be equal
      // for the SAME event of the SAME session - a session-only key would log
      // just the FIRST compaction and silently drop every later one whenever
      // the host omits the event id. Empty / zero ids are rejected by the
      // helper (not identities), so the `??`-style collapse cannot come back;
      // the 5 s bucket also stops two distinct compactions of one session
      // inside one minute from suppressing each other's note.
      // nit-3: emit the "COMPACTED (auto)" note only when this handler recorded
      // a real pre-compaction snapshot (or the hook already handled it). A no-op
      // compaction of an est-only / never-measured session writes nothing and
      // must not log a bogus 0/0 summary.
      if (handledByHook || recordedFallback) {
        pushFinalSummary(
          eventClaimKey("compacted", event, sid, "", Date.now()),
          [
            `[${new Date().toISOString()}] COMPACTED session=${oneLine(sid)} (auto — the context may have overflowed)`,
            ...lines.slice(1),
          ],
        );
      }
    } catch (err) {
      logErr("v2 session.compacted handling failed", err);
    }
    clearSessionTracking(sid, true);
    return;
  }

  if (event.type === "session.idle") {
    const sid = event.data?.sessionID;
    if (!sid) return;
    // Round 15: the persist part (final write + FINAL note + ensureV2Breakdown)
    // is shared with session.execution.succeeded and deduped per run, so a
    // host that emits BOTH signals for one run writes it exactly once.
    runEndPersist(ctx, sid, event, directory);
    // Children keep their parent attribution + totals while the parent runs:
    // otherwise the very next live line reports "subagents 0" right after a
    // subagent finishes. A root idle sweeps the whole child set instead, minus
    // the background children the payload names (B10): they are still running,
    // so their caches and their whole subtree must survive the sweep.
    // The sweep itself stays UNCONDITIONAL (outside the dedup gate): it must
    // also run when the persist was already done by an earlier succeeded event.
    const parentID = sessionParentCache.get(sid);
    const isSubagent = parentID != null;
    clearSessionTracking(sid, false, isSubagent);
    if (!isSubagent) {
      clearChildSubagentTracking(sid, backgroundSkipSet(event.data));
    }
    return;
  }

  // Round 15: a run can also end with `session.execution.succeeded` (an
  // independent Desktop 2.5.1 report captured a run end with no trailing
  // session.idle). Same persist as idle, deduped through runEndHandledCache;
  // NO child sweep here: this payload carries no `background` field, so a
  // sweep could wipe still-running background children (B10) - the idle event
  // owns the sweep. Numbers themselves are already persisted by step.ended;
  // this only refreshes the final snapshot / note like idle does.
  if (event.type === "session.execution.succeeded") {
    const sid = event.data?.sessionID;
    if (!sid) return;
    runEndPersist(ctx, sid, event, directory);
    return;
  }

  // --- a NEW run started: re-arm the run-end persist mark ---
  // session.execution.started covers a run whose first step never completes
  // (a step failure without step.ended, or a provider that reports nothing):
  // without the delete, the previous run's mark inside RUN_END_DEDUP_MS would
  // swallow this run's end persist. Harmless duplication with step.ended.
  if (event.type === "session.execution.started") {
    const sid = event.data?.sessionID;
    if (!sid) return;
    runEndHandledCache.delete(sid);
    pruneMap(runEndHandledCache, MAX_TRACKED_SESSIONS);
    return;
  }

  // --- finished LLM step: tokens + live breakdown snapshot ---
  if (event.type === "session.step.ended") {
    const data = event.data || {};
    const sid = data.sessionID;
    if (!sid) return;
    // Round 15: a fresh step means a NEW run for this session - clear the
    // run-end mark so the next idle / execution.succeeded persists again.
    runEndHandledCache.delete(sid);
    pruneMap(runEndHandledCache, MAX_TRACKED_SESSIONS);
    // Pure wire->plugin normalisation (exported for the test harness): the
    // FULL prompt, the window usage, the sanitised cache pair.
    const s = ingestStepTokens(data);
    const input = s.wireInput;
    const reasoning = s.reasoning;
    const contextTokens = s.ctx;
    const cacheRead = s.cacheRead;
    const cacheWrite = s.cacheWrite;
    const fullInput = s.fullInput;

    lastKnownInputCache.set(sid, fullInput);
    lastKnownCtxCache.set(sid, contextTokens);
    lastKnownReasoningCache.set(sid, reasoning);
    // Keep the once-captured parent attribution from aging out of the LRU cap
    // while the session is still stepping (a long-lived root must not be the
    // first key dropped). No-op when the parent is not cached yet.
    touchSessionParent(sid);
    if (cacheRead != null || cacheWrite != null) {
      // The pair is ONE measurement: a step that reported any cache figure
      // owns the whole slot — a silent half is THIS step's silence, not the
      // previous request's figure (field-wise retention would mix read/write
      // from different requests under one cacheInput stamp).
      lastKnownCacheReadCache.set(sid, cacheRead);
      lastKnownCacheWriteCache.set(sid, cacheWrite);
      // ...and the full prompt the pair was measured against moves with it —
      // the hit rate is only printed when this equals the displayed input.
      lastKnownCacheInputCache.set(sid, fullInput);
    }
    if (!lastKnownModelCache.has(sid) && data.model) {
      // Some builds put the model on the step payload; harmless when absent.
      if (typeof data.model.id === "string") lastKnownModelCache.set(sid, data.model.id);
      if (typeof data.model.providerID === "string") {
        lastKnownProviderCache.set(sid, data.model.providerID);
      }
    }
    pruneMap(lastKnownInputCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownCtxCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownReasoningCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownCacheReadCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownCacheWriteCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownCacheInputCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownModelCache, MAX_TRACKED_SESSIONS);
    pruneMap(lastKnownProviderCache, MAX_TRACKED_SESSIONS);

    // Accumulate per-session totals for parent subagent roll-up.
    const tot = sessionTotals.get(sid) || {
      input: 0,
      output: 0,
      reasoning: 0,
      ctx: 0,
      modelID: null,
      providerID: "",
      at: 0,
    };
    tot.input += input;
    tot.output += s.output;
    tot.reasoning += reasoning;
    tot.ctx = contextTokens;
    tot.modelID = lastKnownModel(sid);
    tot.providerID = lastKnownProvider(sid);
    tot.at = Date.now();
    sessionTotals.set(sid, tot);
    pruneMap(sessionTotals, MAX_TRACKED_SESSIONS);

    // Ensure limits are available (fault-tolerant; await is cheap after warm).
    try {
      await ensureModelLimits(ctx);
    } catch {
      // ignore — absolute token figures only
    }

    // Make sure a breakdown exists for this session even if the context hook
    // did not fire here (cross-instance mirror / hook gap). Fire-and-forget on
    // purpose: awaiting it would serialize this instance's event handling
    // behind up to the full client timeout. The cached result is written on the
    // NEXT event; the 5s throttle bounds the cost. Never rejects.
    void ensureV2Breakdown(ctx, sid).catch(() => {});

    const now = Date.now();
    const lastWrite = lastBdWrite.get(sid) || 0;
    if (now - lastWrite >= BREAKDOWN_THROTTLE_MS) {
      lastBdWrite.set(sid, now);
      pruneMap(lastBdWrite, MAX_TRACKED_SESSIONS);
      try {
        const lines = buildLiveLinesV2(
          sid,
          lastKnownModel(sid),
          lastKnownProvider(sid),
          // FULL prompt (wire input normalised with this step's cache pair) —
          // the contract every renderer and the state file expect.
          fullInput,
          contextTokens,
          reasoning,
          directory,
          // THIS step's figures (nulls when the provider stayed silent): the
          // cache line must describe this request, not re-use the previous
          // step's pair against the new input.
          { read: cacheRead, write: cacheWrite },
        );
        writeStateFile(
          sid,
          lastKnownModel(sid),
          lastKnownProvider(sid),
          fullInput,
          contextTokens,
          reasoning,
          {
            cacheRead: lastKnownCacheRead(sid),
            cacheWrite: lastKnownCacheWrite(sid),
            // The full prompt the pair above was measured against (moved
            // together with the pair) — state.json entries and the /cx /
            // panel hit-rate gate on this equality.
            cacheInput: lastKnownCacheInput(sid),
            ...lifetimeOpts(sid),
            directory,
          },
        );
        writeLog(lines);
      } catch (err) {
        logErr("v2 live breakdown write failed", err);
      }
    }
    return;
  }

  // --- failed step / execution: persist a claimed one-line note ---
  if (
    event.type === "session.step.failed" ||
    event.type === "session.execution.failed" ||
    event.type === "session.execution.interrupted"
  ) {
    const data = event.data || {};
    // sid / error text come from the event payload (untrusted): collapse newlines
    // so they cannot forge extra rows in the human-readable log (CWE-117).
    const sid = oneLine(data.sessionID || "?");
    const interrupted = event.type === "session.execution.interrupted";
    const err = data.error || {};
    const name = interrupted
      ? "Interrupted"
      : typeof err.type === "string"
        ? oneLine(err.type)
        : "session error";
    const detail = oneLine(err.message || data.reason || "").slice(0, 200);
    // Minute bucket ON PURPOSE (same window as the in-memory error toast
    // dedup): identical errors of one session log at most one note per minute,
    // so a provider retry storm cannot evict FINAL notes from the capped
    // finalSummaries ring. The boundary-duplicate residual of a processing-
    // time bucket is accepted here (rare, cosmetic); the event-bound claim
    // fixed in 1.10.0 covers the idle FINAL notes.
    const bucket = Math.floor(Date.now() / ERROR_TOAST_DEDUP_MS);
    pushFinalSummary(`err:${sid}:${name}:${bucket}`, [
      `[${new Date().toISOString()}] ERROR session=${sid} ${name}${detail ? `: ${detail}` : ""}`,
    ]);
  }
}

export {
  onV2Context,
  onV2Compaction,
  onV2ExperimentalStep,
  handleV2Event,
  estimateBreakdownFromContext,
  estimateBreakdownFromClientMessages,
  aggregateSubagentsV2,
  ingestStepTokens,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_SESSIONS,
  // 2.1.3: the media detector, exported for the harness matrix (the display
  // relabel is pinned through buildLiveLinesV2 instead).
  mediaOf,
  // Harness-only (test/prepublish.mjs): the live-log assembly, so the
  // hook-vs-fallback display rule can be tested without a real opencode runtime.
  buildLiveLinesV2,
  V2_FALLBACK_TIMEOUT_MS,
};
