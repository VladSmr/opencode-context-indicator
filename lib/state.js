// lib/state.js
//
// Filesystem layer for the context-indicator plugin: the log / state / event /
// dedup paths, the best-effort state lock, the atomic temp+rename writers, the
// TUI state bridge (writeStateFile), the state.json reader, and the claimed
// final-summary log. It reads the in-memory caches from ./cache.js and the model
// limits from ./limits.js (a call-time-only import cycle). Extracted 1:1 (code
// + WHY comments) from index.js.

import {
  appendFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimOnce } from "./dedup.js";
import {
  finitePos,
  isHookMeasuredEntry,
  isHookSource,
  isSafeSessionKey,
  oneLine,
  safeCount,
  safeCountOrNull,
  safeMedia,
  safeReclaim,
  safeSaneOrNull,
  safeSnapshot,
  safeToolOutByTool,
  sameSnapshot,
  sumCategories,
} from "./estimate.js";
import {
  breakdownForModel,
  sessionAgentCache,
  sessionParentCache,
  sessionStartedAt,
  STATE_MAX_BYTES,
  STATE_MAX_ENTRIES,
} from "./cache.js";
import { getModelLimit, getUsableContext } from "./limits.js";

const MAX_FINAL_SUMMARIES = 50; // bound the in-memory final-summary log

// --- DEBUG instrumentation (behaviour probing on Desktop) ---
// When true, every incoming event.type is appended to %TEMP%\context-events.log
// (full JSON payload for session.error, sessionID for session.compacted).
// The file is truncated once it exceeds ~1MB. Flip to false to disable.
const DEBUG_EVENTS = false;
const EVENT_LOG_MAX_BYTES = 1024 * 1024; // ~1MB truncate threshold

// Human-readable live log. Overridable via env for test isolation (same
// contract as STATE_FILE); in production the env is never set.
const LOG_FILE =
  process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE ||
  join(tmpdir(), "context-breakdown.log");

// Machine-readable snapshot consumed by the optional TUI sidebar (./tui.ts,
// package entry "./tui"). Written next to each log update — same moment, same
// data. See writeStateFile() below.
// State file path — overridable via env for test isolation.
// In production the env is never set, so behaviour is unchanged.
// In tests: export OPENCODE_CONTEXT_INDICATOR_STATE_FILE=/tmp/test-state.json
// and the harness writes a controlled seed; no live file is touched.
const STATE_FILE =
  process.env.OPENCODE_CONTEXT_INDICATOR_STATE_FILE ||
  join(tmpdir(), "opencode-context-indicator-state.json");

// Separate tap log for raw events (written only when DEBUG_EVENTS is true).
const EVENT_LOG_FILE = join(tmpdir(), "context-events.log");

// Cross-instance dedup markers for the context-indicator (see ./lib/dedup.js).
// Used for final summaries / compacted / error notes: the live snapshot itself
// is an idempotent rewrite and needs no claim. Overridable via env for test
// isolation (same contract as STATE_FILE); in production the env is never set.
const DEDUP_DIR =
  process.env.OPENCODE_CONTEXT_INDICATOR_DEDUP_DIR ||
  join(tmpdir(), "context-indicator.dedup");

// ---------------------------------------------------------------------------
// State-file locking (best-effort) + atomic rename.
// ---------------------------------------------------------------------------
// The state file is a SHARED read-merge-write target: Desktop, the TUI sidebar
// and every loaded plugin instance may write it concurrently. A temp+rename is
// atomic, but it does NOT prevent lost updates between the read and the write.
// A short-lived exclusive lock file (`<STATE_FILE>.lock`) serialises the
// read-merge-write critical section. This is best-effort by design: if the lock
// cannot be taken, the write is SKIPPED (the caller keeps its value in memory and
// it lands on the next cycle) rather than risking a torn merge.
//
// Lock ownership: each acquisition writes a random token INTO the lock file and
// only releases while the file still holds that token, so a late release can
// never unlink a lock another instance has since taken. Reclaim of an abandoned
// lock uses an atomic rename, not unlink, so two waiters racing on a stale lock
// cannot delete each other's freshly re-created lock.
//
// Retry budget is deliberately small: this blocks the event loop synchronously
// (Atomics.wait), contention is rare, and 6 x 20 ms caps the worst-case stall at
// ~120 ms — a reasonable trade-off between surviving a transient holder and not
// freezing a plugin tick.
const STATE_LOCK_FILE = `${STATE_FILE}.lock`;
// The log file has the same read-merge-write shape (see writeLog) and needs its
// own lock: sharing the state lock would make every snapshot write contend with
// the state writers for no reason.
const LOG_LOCK_FILE = `${LOG_FILE}.lock`;
const LOCK_MAX_ATTEMPTS = 6;
const LOCK_RETRY_MS = 20;
const LOCK_STALE_MS = 5000; // a lock older than this is presumed abandoned

// Bounded list of final summaries written on session.idle
const finalSummaries = [];

// ---------------------------------------------------------------------------
// Logging helpers (all fault-tolerant; never throw into the caller).
// ---------------------------------------------------------------------------

function logErr(msg, err) {
  try {
    // Bound/sanitise the message (untrusted values are interpolated into it);
    // keep structured objects untouched so their diagnostics survive.
    const detail =
      err === undefined || err === null
        ? ""
        : err instanceof Error
          ? oneLine(err.message)
          : typeof err === "string"
            ? oneLine(err)
            : err;
    console.error(`[context-indicator] ${oneLine(msg)}:`, detail);
  } catch {
    /* ignore */
  }
}

const FINAL_SUMMARY_MARKER = "\n## final summaries\n";
const LIVE_MARKER = "\n## live snapshot\n";
// Line cap for the persisted summary section. `MAX_FINAL_SUMMARIES` bounds the
// in-memory BLOCKS; the merged on-disk section is capped by lines (blocks are
// dropped oldest-first) so a burst of notes cannot grow the file forever.
const MAX_FINAL_SUMMARY_LINES = 400;

// Build the full file content: header + live snapshot + final summaries.
function renderFile(liveLines, summaryBlocks) {
  const lines = [];
  lines.push(
    "# context-breakdown.log",
    `# generated ${new Date().toISOString()} by context-indicator plugin`,
    "# estimates: unicode heuristic (cyrillic 2.5, CJK 1.5, other 4 chars/token) — estimate, not a tokenizer",
    "# live snapshot is rewritten; final summaries are preserved (bounded)",
    "",
    "## live snapshot",
    ...liveLines,
    "",
    "## final summaries",
  );
  if (!summaryBlocks || summaryBlocks.length === 0) {
    lines.push("(none yet)");
  } else {
    for (const s of summaryBlocks) lines.push(s);
  }
  return lines.join("\n") + "\n";
}

// Every summary block starts with its own `[<ISO timestamp>]` header line (all
// callers of pushFinalSummary do). Splitting the persisted section on that
// marker recovers the BLOCK structure: de-duplicating line-by-line would delete
// the repeated table separator / header rows of a second command block and
// corrupt the persisted table, and it would drop the blank lines that
// separate the sections inside a block.
const SUMMARY_BLOCK_START = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function splitSummaryBlocks(lines) {
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    if (line === "(none yet)") continue;
    if (cur === null || SUMMARY_BLOCK_START.test(line)) {
      if (cur !== null) blocks.push(cur.join("\n").trimEnd());
      cur = [line];
    } else {
      cur.push(line);
    }
  }
  if (cur !== null) blocks.push(cur.join("\n").trimEnd());
  return blocks.filter((b) => b.trim().length > 0);
}

// The log file is SHARED by every plugin instance while `finalSummaries` and
// `lastLiveLines` are per-process. Recover both sections from disk so a write
// from one instance neither drops a note another instance just appended nor
// blanks a fresher live snapshot with its own stale copy. Best-effort: any
// read/parse failure yields empty sections and the caller keeps its own data.
function readPersistedLog() {
  try {
    const text = readFileSync(LOG_FILE, "utf8");
    const at = text.indexOf(FINAL_SUMMARY_MARKER);
    const head = at < 0 ? text : text.slice(0, at);
    const liveAt = head.indexOf(LIVE_MARKER);
    const liveLines =
      liveAt < 0
        ? []
        : head
            .slice(liveAt + LIVE_MARKER.length)
            .split("\n")
            .filter((l) => l.length > 0);
    const summaryBlocks =
      at < 0
        ? []
        : splitSummaryBlocks(
            text.slice(at + FINAL_SUMMARY_MARKER.length).split("\n"),
          );
    return { liveLines, summaryBlocks };
  } catch {
    return { liveLines: [], summaryBlocks: [] };
  }
}

// Atomically rewrite the whole log file (bounded by design). The temp+rename
// makes a READER see either the previous or the new file, never a half-written
// one; the log lock serialises the read-merge-write across instances (without it
// two writers that read the same snapshot can each drop the other's note - the
// exact "compaction note vanished" defect this merge exists to fix).
//
// The last rendered live snapshot is remembered: callers that only add a final
// summary / compaction note pass no live lines, and an empty snapshot section
// after every idle would make the log useless.
let lastLiveLines = [];

function writeLog(liveLines) {
  try {
    const lock = acquireLock(LOG_LOCK_FILE);
    if (lock && !lock.ok) {
      // Another instance is rewriting the file right now; its write already
      // carries the merged section (and our in-memory blocks land on the next
      // cycle). Skipping is cheaper than a torn merge.
      logErr("writeLog skipped (log lock busy)");
      return;
    }
    try {
      const persisted = readPersistedLog();
      const hasFreshLive = Array.isArray(liveLines) && liveLines.length > 0;
      if (hasFreshLive) lastLiveLines = liveLines;
      const live = hasFreshLive
        ? liveLines
        : persisted.liveLines.length > 0
          ? persisted.liveLines
          : lastLiveLines;
      // Blocks, not lines: a repeated markdown table in a second command block
      // must survive verbatim. Identity is the whole block (its timestamped
      // header makes it unique - pushFinalSummary stamps headers monotonic
      // per process, see stampFinalBlock).
      const blocks = persisted.summaryBlocks.slice();
      const seen = new Set(blocks);
      for (const raw of finalSummaries) {
        const block = String(raw).trimEnd();
        if (!block || seen.has(block)) continue;
        seen.add(block);
        blocks.push(block);
      }
      // Line bound: drop the oldest blocks first (never the newest note).
      let totalLines = blocks.reduce((n, b) => n + b.split("\n").length, 0);
      while (blocks.length > 1 && totalLines > MAX_FINAL_SUMMARY_LINES) {
        totalLines -= blocks[0].split("\n").length;
        blocks.shift();
      }
      const content = renderFile(live, blocks);
      // Random temp suffix + exclusive create ("wx"): a predictable name could be
      // pre-created as a symlink for us to follow (CWE-377). "wx" fails instead.
      const tmp = `${LOG_FILE}.${randomBytes(6).toString("hex")}.tmp`;
      // Unlike writeStateFile there is no ensureRegularFile(LOG_FILE) guard: the
      // destination is only ever replaced by rename(2), which swaps the directory
      // entry and never follows a symlink, so a pre-planted link cannot redirect
      // a write. The "wx" temp below already blocks the symlink-attack vector.
      // Create BEFORE the finally-guarded section (mirrors writeStateFile): on an
      // (astronomically unlikely) EEXIST collision with a peer's temp, THEIR file
      // must not be cleaned up by us — the write fails and is logged instead.
      writeFileSync(tmp, content, { encoding: "utf8", flag: "wx" });
      try {
        renameWithRetry(tmp, LOG_FILE);
      } finally {
        // Same hygiene as writeStateFile: a failed rename must not litter %TEMP%
        // with stale `<hex>.tmp` files.
        try {
          if (existsSync(tmp)) unlinkSync(tmp);
        } catch {
          /* ignore */
        }
      }
    } finally {
      if (lock && lock.ok) releaseLock(LOG_LOCK_FILE, lock.token);
    }
  } catch (err) {
    logErr("writeLog failed", err);
  }
}

// Synchronous sleep for the lock retry loop. Atomics.wait is the documented
// non-busy way to block this thread; fall back to a bounded spin if unavailable.
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* bounded spin fallback */
    }
  }
}

// Best-effort: if `path` exists but is NOT a regular file (symlink / FIFO /
// device), remove it so the following create writes a real file instead of
// following the link (CWE-377 / symlink redirection). Never throws.
//
// Residual TOCTOU (lstat here vs. the caller's append/create): accepted. This is
// a defence-in-depth guard, not a sandbox — a local attacker able to write into
// %TEMP% already holds broader powers (they can swap any path this process
// touches). Closing the race would need O_NOFOLLOW-style semantics that the
// callers' appendFileSync/writeFileSync API cannot express, for no real gain.
function ensureRegularFile(path) {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) unlinkSync(path);
  } catch {
    /* missing -> the following create makes a fresh regular file */
  }
}

// True when the lock file exists and looks abandoned (older than LOCK_STALE_MS).
// Callers wrap it in try/catch: ENOENT (lock vanished) lands there and retries.
function isStaleLock(lockPath) {
  return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
}

// Returns `{ ok: true, token }` when the lock was taken (caller MUST release with
// that token), `{ ok: false, token: null }` when it is busy (skip the write), or
// `null` on an unexpected error — fail-open: the caller writes WITHOUT the lock
// and must NOT release (nothing was acquired).
//
// Parameterised by path: the state file and the log file each have their own
// read-merge-write critical section and must not serialise against each other.
function acquireLock(lockPath) {
  const token = randomBytes(8).toString("hex"); // 16 hex chars, per acquisition
  for (let i = 0; i < LOCK_MAX_ATTEMPTS; i++) {
    try {
      // "wx" = exclusive create; fails EEXIST if held, and creates+writes the
      // token in ONE atomic step (no empty-file-then-write gap to race).
      writeFileSync(lockPath, token, { flag: "wx" });
      return { ok: true, token };
    } catch (err) {
      if (err && err.code === "EEXIST") {
        // Held by someone. Reclaim it if it looks abandoned (holder crashed);
        // otherwise wait a little and retry.
        try {
          // Stale check TWICE: a peer may reclaim the stale lock and yet another
          // process re-create a fresh one between our first stat and the rename
          // — renaming then steals a FRESH lock (two holders, torn merge). Two
          // consecutive checks narrow the window to the stat->rename gap
          // (microseconds); the lock stays best-effort: the worst case is a
          // stale single-session entry, self-healed on the next write.
          if (isStaleLock(lockPath) && isStaleLock(lockPath)) {
            // Atomic reclaim: only ONE waiter can rename the stale file away;
            // the loser gets ENOENT and keeps waiting — neither can unlink a
            // lock a peer just re-created.
            const stale = `${lockPath}.stale.${randomBytes(4).toString("hex")}`;
            renameSync(lockPath, stale);
            unlinkSync(stale);
            continue; // retry immediately to claim the now-free lock
          }
        } catch {
          /* vanished / already reclaimed by a peer -> just retry */
        }
        sleepSync(LOCK_RETRY_MS);
      } else {
        // Unexpected error (permissions, tmpdir issue): do not block forever —
        // fail-open so the state file still gets written.
        logErr("lock acquire error (proceeding unlocked)", err);
        return null;
      }
    }
  }
  return { ok: false, token: null }; // busy: could not acquire in the budget
}

// Ownership-safe release: unlink ONLY while the lock still holds OUR token. A
// peer that reclaimed an abandoned lock (or a later acquisition) is left alone.
function releaseLock(lockPath, token) {
  try {
    if (readFileSync(lockPath, "utf8") === token) {
      unlinkSync(lockPath);
    }
  } catch {
    /* already gone / never created -> nothing to release */
  }
}

// Rename with a couple of retries: on Windows renameSync can throw EPERM/EBUSY
// while a reader (the TUI polls every second) or an AV scanner holds the
// destination open. A short backoff lets the handle close.
function renameWithRetry(from, to, attempts = 3, delayMs = 50) {
  for (let i = 0; i < attempts; i++) {
    try {
      renameSync(from, to);
      return true;
    } catch (err) {
      if (i === attempts - 1) {
        logErr(`rename failed after ${attempts} attempts (${to})`, err);
        return false;
      }
      sleepSync(delayMs);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// TUI state bridge (opencode-context-indicator)
// ---------------------------------------------------------------------------
// Persist a tiny machine-readable snapshot of the CURRENT breakdown for one
// session so the optional TUI sidebar (./tui.ts, package entry "./tui") can
// render it without talking to the server. The file is one JSON object keyed by
// sessionID, rewritten atomically (temp + rename) at every log write — same
// moment, same data. Strictly additive: any failure is swallowed and must never
// affect the log / toast / event paths.
// Tombstone window: state.json entries untouched for longer than this are
// pruned during the next write (deleted / abandoned sessions used to linger
// until the LRU cap evicted them). Hygiene, not correctness: consumers are
// family-scoped, and a resurrected session re-measures on its first request.
// 7 days: a tombstone only matters while a sibling/parent poll can still see it.
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

// A far-future updatedAt (a clock that jumped back after being ahead, a
// hand-edited or poisoned state file) would never go stale: its age stays
// negative for the whole tombstone window, and as the family MAXIMUM it pins
// the entire family against eviction forever. Rows more than this far ahead
// are rewritten to "now" during the prune pass (the rewrite persists - the
// pass runs inside the read-merge-write), so the row lives one normal window
// and then ages out with its family. Small skews stay untouched: a row
// seconds ahead cannot matter inside a 7-day window, and clamping those
// would only churn every write.
const FUTURE_UPDATED_AT_TOLERANCE_MS = 60 * 1000;

// Session IDs whose persisted entry was removed by `session.deleted` (or is
// queued for removal because the state lock was busy). The host never reuses an
// ID, so once a session is gone every later write for it must be DROPPED - a
// write would recreate the entry, and after `clearChildSubagentTracking()` there
// is no parent cache left either, so the child came back as a phantom ROOT row
// that lived up to the 7-day tombstone (worse than the old phantom child).
const PRUNED_MAX = 512;

// B6/B5: a tombstone store with its OWN budget and a TTL tied to the state.json
// tombstone window (PRUNE_AFTER_MS), instead of a plain insertion-order Set that
// only evicted on cap overflow. Three properties:
//   - add() DELETES then re-inserts, so a repeated id moves to the tail with a
//     fresh expiry (B5: a re-added root lives longer than older tombstones
//     instead of being stuck in its original FIFO slot);
//   - membership EXPIRES after ttlMs, so a tombstone cannot pin a slot forever
//     (B6: bounded by lifetime, matching the on-disk tombstone it mirrors);
//   - cap overflow still evicts the oldest. A fixed TTL keeps insertion order ==
//     expiry order, so the front is always the next to expire.
// Assumption: the system clock is monotonic over the TTL window. A backwards
// clock step can order a newer expiry before an older one, so prune()'s `break`
// may leave some already-expired ids in the map until the next add/has; this
// over-counts `size` briefly but cannot leak (cap still bounds the map).
class TombstoneStore {
  constructor(max, ttlMs) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.map = new Map(); // id -> expiresAt (insertion order == expiry order)
  }
  add(id) {
    if (typeof id !== "string" || !id) return;
    this.map.delete(id); // move-to-tail on re-add (B5)
    this.map.set(id, Date.now() + this.ttlMs);
    this.prune();
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }
  has(id) {
    const exp = this.map.get(id);
    if (exp === undefined) return false;
    if (Date.now() >= exp) {
      this.map.delete(id);
      return false;
    }
    return true;
  }
  prune() {
    const now = Date.now();
    for (const [id, exp] of this.map) {
      if (now >= exp) this.map.delete(id);
      else break; // insertion order == expiry order
    }
  }
  get size() {
    this.prune();
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  *[Symbol.iterator]() {
    this.prune();
    yield* this.map.keys();
  }
}

const prunedSessions = new TombstoneStore(PRUNED_MAX, PRUNE_AFTER_MS);
// DELETE REQUESTS waiting for a state-file write: the lock was busy when the
// event arrived. Stored as the deleted ROOT id, not as a flat list of entries -
// the subtree is unknown without the file, and the request is replayed under the
// next write's lock (where the snapshot is available) so a busy lock cannot leave
// descendants alive. Same tombstone-store semantics (bounded + TTL).
const pendingPruneRoots = new TombstoneStore(PRUNED_MAX, PRUNE_AFTER_MS);
// Diagnostics: one log line per session that a late write was blocked for. A
// silent drop is impossible to debug in the field, but a line per idle/step
// would flood the log. Log-only dedup, so no TTL is needed - the FIFO cap
// protects the host and the entries are harmless while they live.
const barrierLogged = new Set();

function rememberPruned(id) {
  prunedSessions.add(id);
}

function queuePrune(rootID) {
  pendingPruneRoots.add(rootID);
}

function logBarrierOnce(id) {
  if (barrierLogged.has(id)) return;
  barrierLogged.add(id);
  if (barrierLogged.size > PRUNED_MAX) {
    const oldest = barrierLogged.values().next().value;
    if (oldest !== undefined) barrierLogged.delete(oldest);
  }
  logErr(`writeStateFile dropped for deleted session=${oneLine(id)}`);
}

// `rootID` plus every persisted entry below it in the parentID chain. The index
// is built once (O(n)) instead of rescanning the whole snapshot per visited node:
// the file is user-writable and unbounded on read, and this runs on the event
// loop. `doomed` doubles as the cycle guard.
function subtreeIDs(all, rootID) {
  const childrenByParent = new Map();
  for (const [id, entry] of Object.entries(all)) {
    const parent = entry?.parentID;
    if (typeof parent !== "string") continue;
    const kids = childrenByParent.get(parent);
    if (kids) kids.push(id);
    else childrenByParent.set(parent, [id]);
  }
  const doomed = new Set([rootID]);
  const stack = [rootID];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const child of childrenByParent.get(current) || []) {
      if (doomed.has(child)) continue;
      doomed.add(child);
      stack.push(child);
    }
  }
  return doomed;
}

// Family-aware retention for the shared state file.
//
// The parentID chain is the ONLY link between the rows of one session family
// (root -> subagents -> sub-subagents). collectDescendantSessionIDs() and
// collectFamily() walk that chain, so a missing INTERMEDIATE row hides its whole
// subtree, and a missing root makes the family disappear from /cx and the
// Desktop panel. The previous blind `sort(updatedAt).slice(cap)` cut single rows
// and quietly reduced a measured 146-row family to 139.
//
// Eviction therefore works on FAMILIES:
//   - group each row by its root (walk parentID up; a missing parent makes the
//     topmost existing row the root),
//   - freshness = the newest updatedAt in the family (ISO-8601 UTC sorts as text),
//   - keep the freshest families WHOLE while under BOTH caps,
//   - the freshest family is always kept whole (soft cap: one huge family wins;
//     the file stays bounded by the byte cap for every other case),
//   - stop at the first family that does not fit, so a fresh family is never
//     dropped in favour of an older (smaller) one.
//
// Returns { keep: Set<string>, dropped: [{root, rows, bytes, reason}], oversized }
// where `reason` is "rows" or "bytes" and `oversized` marks a single family that
// alone exceeds a cap and was kept anyway.
//
// Byte accounting: a row occupies `"<sessionID>":<entry>,` in the serialised
// file, so the key and the separator count too. Summing entries only (the first
// version did) under-counted by ~30-40 KB at 1024 rows, i.e. the documented
// byte cap was really "cap + whatever the keys weigh" (that cap is 20 MB now).
function rowBytes(id, entry) {
  try {
    return (
      Buffer.byteLength(JSON.stringify(id), "utf8") +
      1 + // the colon after the key
      Buffer.byteLength(JSON.stringify(entry) || "", "utf8") +
      1 // the separating comma (over-counts the last row by one byte)
    );
  } catch {
    return 0;
  }
}

// Group every row by its family root. The parentID chain is the ONLY link
// between the rows of one session family, so every consumer that removes rows
// (the tombstone prune and the cap-based eviction) has to reason in families.
//
// `rootFor(id)` is a memoised ancestor walk: `chain` collects the visited prefix
// so every node on the way is memoised in one pass (O(n), not O(n * depth)).
// A missing parent makes the topmost existing row the root; a cycle has no root,
// so its lexicographically smallest member keeps the grouping stable.
function groupFamilies(all) {
  const rootOf = new Map();
  const rootFor = (id) => {
    if (rootOf.has(id)) return rootOf.get(id);
    const chain = [];
    const seen = new Set();
    let cur = id;
    while (cur != null) {
      if (rootOf.has(cur)) {
        const known = rootOf.get(cur);
        for (const node of chain) rootOf.set(node, known);
        return known;
      }
      if (seen.has(cur)) break; // parentID cycle
      seen.add(cur);
      chain.push(cur);
      const parent = all[cur]?.parentID;
      cur =
        typeof parent === "string" &&
        Object.prototype.hasOwnProperty.call(all, parent)
          ? parent
          : null;
    }
    // A cycle has no root: pick a canonical member of the CYCLE, not of the
    // whole chain. A node that merely hangs off a cycle (X -> A -> B -> A) is
    // not part of it, and giving X its own "root" would split it from A/B -
    // dropping that family while keeping X would orphan the kept row.
    const root =
      cur == null
        ? chain[chain.length - 1]
        : chain.slice(chain.indexOf(cur)).sort()[0];
    for (const node of chain) rootOf.set(node, root);
    return root;
  };

  const families = new Map();
  for (const id of Object.keys(all || {})) {
    const root = rootFor(id);
    let family = families.get(root);
    if (!family) {
      family = { root, ids: [], bytes: 0, fresh: "" };
      families.set(root, family);
    }
    family.ids.push(id);
    family.bytes += rowBytes(id, all[id]);
    const ts = String(all[id]?.updatedAt || "");
    if (ts > family.fresh) family.fresh = ts; // ISO-8601 UTC, text-comparable
  }
  return { families, rootFor };
}

export function selectStateSurvivors(all, opts = {}) {
  const maxEntries = Number.isFinite(opts.maxEntries)
    ? opts.maxEntries
    : STATE_MAX_ENTRIES;
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : STATE_MAX_BYTES;
  const ids = Object.keys(all || {});
  const totalBytes = Number.isFinite(opts.totalBytes)
    ? opts.totalBytes
    : ids.reduce((n, id) => n + rowBytes(id, all[id]), 0) + 2; // braces
  // Fast path on every normal write: nothing to evict, no grouping walk, no
  // per-row serialisation.
  if (ids.length <= maxEntries && totalBytes <= maxBytes) {
    return { keep: new Set(ids), dropped: [], oversized: null, keptBytes: totalBytes };
  }

  const { families } = groupFamilies(all);
  // Freshest first; size and root are deterministic tie-breakers.
  const order = [...families.values()].sort(
    (a, b) =>
      b.fresh.localeCompare(a.fresh) ||
      b.ids.length - a.ids.length ||
      String(a.root).localeCompare(String(b.root)),
  );
  // The row being written must survive its own write. It is normally already
  // first (its updatedAt is `now`), but a user-editable file may hold a row
  // stamped in the future, and a same-millisecond tie sorts by family size.
  // Without this, the walk can stop before our family and drop the fresh
  // measurement while writeStateFile still reports success.
  const pinned = typeof opts.pinned === "string" ? opts.pinned : null;
  if (pinned != null && order.length > 1) {
    const at = order.findIndex((f) => f.ids.includes(pinned));
    if (at > 0) order.unshift(order.splice(at, 1)[0]);
  }

  const keep = new Set();
  const dropped = [];
  let keptBytes = 0;
  let oversized = null;
  for (let i = 0; i < order.length; i++) {
    const family = order[i];
    const fitsRows = keep.size + family.ids.length <= maxEntries;
    const fitsBytes = keptBytes + family.bytes <= maxBytes;
    if (keep.size > 0 && (!fitsRows || !fitsBytes)) {
      // Older families never get to replace a fresher one: drop the rest, each
      // with the cap it actually hit (the first one is not necessarily the
      // reason for all of them).
      for (const rest of order.slice(i)) {
        dropped.push({
          root: rest.root,
          rows: rest.ids.length,
          bytes: rest.bytes,
          reason:
            keep.size + rest.ids.length > maxEntries ? "rows" : "bytes",
        });
      }
      break;
    }
    if (!fitsRows || !fitsBytes) oversized = { root: family.root, rows: family.ids.length };
    for (const id of family.ids) keep.add(id);
    keptBytes += family.bytes;
  }
  return { keep, dropped, oversized, keptBytes };
}

// Atomic commit of a state snapshot: random temp suffix + exclusive create
// (CWE-377), rename over a regular file only, temp cleanup on failure. Shared by
// the writer and the deleter so the two can never drift apart.
function commitState(all) {
  const tmp = `${STATE_FILE}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(all), { encoding: "utf8", flag: "wx" });
  let renamed = false;
  try {
    ensureRegularFile(STATE_FILE); // never rename over a planted symlink
    renamed = renameWithRetry(tmp, STATE_FILE);
  } finally {
    // A rename that exhausted its retries leaves the temp file behind; drop it
    // so repeated failures cannot litter %TEMP% (best-effort: on a SUCCESSFUL
    // rename the temp is already gone, existsSync filters that).
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* best-effort cleanup */
    }
  }
  return renamed;
}

function writeStateFile(
  sessionID,
  modelID,
  providerID,
  inputTokens,
  ctxTokens,
  reasoningTokens,
  opts,
) {
  try {
    if (!sessionID) return false;
    // A poisoned/odd sessionID ("__proto__", "constructor", …) must never be
    // used as an object key: plain assignment through it would mutate the
    // prototype instead of adding an entry (CWE-1321).
    if (!isSafeSessionKey(sessionID)) {
      logErr(`writeStateFile skipped unsafe session key ${oneLine(sessionID)}`);
      return false;
    }
    // The session was deleted: never recreate its entry. Without this barrier a
    // late idle/step write (or a live child whose parent was just deleted)
    // re-adds the row, and with the parent cache already cleared it lands with
    // `parentID: null` - a phantom ROOT session in the table, the picker and the
    // Desktop tab until the tombstone. Logged once per ID: the check runs on
    // every write for that session and a silent drop would be undebuggable.
    if (prunedSessions.has(sessionID)) {
      logBarrierOnce(sessionID);
      return false;
    }
    // nit-1: cheap pre-check for an ESTIMATED write. If the mtime-cached shared
    // snapshot already holds a real (non-est) entry for this session, there is
    // nothing to add - return before acquiring the state lock (the authoritative
    // guard still runs under the lock below). Keeps a refused est attempt from
    // paying a locked read on every throttled context hook.
    if (opts?.est === true) {
      const cachedEntry = readStateSnapshot()[sessionID];
      if (cachedEntry && cachedEntry.est !== true) return false;
    }
    const lock = acquireLock(STATE_LOCK_FILE);
    // {ok:false} => busy: skip (value stays in memory, lands next cycle), as
    // before. null => unexpected error: fail-open, write WITHOUT the lock and do
    // NOT release (nothing was acquired — releasing could nuke a peer's lock).
    if (lock && !lock.ok) {
      logErr(
        `writeStateFile skipped (state lock busy) session=${oneLine(sessionID)}`,
      );
      return false;
    }
    try {
      const usableInfo = getUsableContext(providerID, modelID, undefined, opts?.directory);
      // Persist the EFFECTIVE window (min(input, context) when both are known,
      // else input || context: the same window the ceiling was derived from),
      // not the raw context window: on a cold instance
      // hydrateModelLimitsFromState seeds context = limit, so a
      // mismatched limit would re-derive a WRONG (too large) ceiling for models
      // where limit.input < limit.context.
      const limit =
        usableInfo != null && usableInfo.limit != null
          ? usableInfo.limit
          : getModelLimit(providerID, modelID);
      const denom =
        usableInfo != null
          ? usableInfo.usable
          : limit != null && limit > 0
            ? limit
            : null;
      const reserve = usableInfo != null ? usableInfo.reserved : null;
      const rawTotal =
        typeof ctxTokens === "number" && ctxTokens > 0
          ? ctxTokens
          : inputTokens || 0;

      // Read the existing file FIRST: when THIS instance has no fresh breakdown
      // (the context hook did not fire here — e.g. the request was served by
      // another plugin instance whose event stream is mirrored to us), keep the
      // values already persisted instead of clobbering them with nulls/zeros.
      let rawAll = {};
      let rawText = "";
      try {
        rawText = readFileSync(STATE_FILE, "utf8");
        rawAll = JSON.parse(rawText);
      } catch {
        rawAll = {}; // missing / empty / corrupt -> start fresh
        rawText = "";
      }
      if (!rawAll || typeof rawAll !== "object" || Array.isArray(rawAll)) {
        rawAll = {};
      }
      // Drop prototype-pollution keys from the shared file so a poisoned
      // snapshot is neither consulted via the prototype chain nor re-persisted.
      let all = {};
      for (const [k, v] of Object.entries(rawAll)) {
        if (isSafeSessionKey(k)) all[k] = v;
      }
      // Tombstone prune, FAMILY-aware: entries untouched for PRUNE_AFTER_MS drop
      // out of the shared file (deleted / abandoned sessions used to linger until
      // the cap). Pruning single rows split families: a stale parent whose child
      // was resumed was removed while the fresh child survived as an orphan
      // "root", invisible to /cx and the Desktop family. A family is pruned only
      // when its NEWEST row is stale, and then all of its rows go together.
      // Unparsable updatedAt -> treated as fresh -> kept.
      {
        const nowMs = Date.now();
        // Clamp far-future updatedAt rows BEFORE the staleness pass (B14):
        // such a row pins its whole family against eviction forever (see
        // FUTURE_UPDATED_AT_TOLERANCE_MS). Rewriting - not deleting - keeps
        // the row alive for one normal window and then lets it age out with
        // its family; the pin is gone by construction.
        const clampedIds = Object.keys(all).filter((id) => {
          const row = all[id];
          // Explicit (not implied by the Date.parse below): a hand-edited file
          // can hold junk values, and the rewrite must never touch them.
          if (!row || typeof row !== "object") return false;
          const ms = Date.parse(row.updatedAt);
          return (
            Number.isFinite(ms) && ms - nowMs > FUTURE_UPDATED_AT_TOLERANCE_MS
          );
        });
        if (clampedIds.length > 0) {
          const clampedAt = new Date(nowMs).toISOString();
          for (const id of clampedIds) all[id].updatedAt = clampedAt;
          const names = clampedIds
            .slice(0, 3)
            .map((id) => oneLine(id))
            .join(", ");
          const more =
            clampedIds.length > 3 ? ` +${clampedIds.length - 3} more` : "";
          logErr(
            `state: clamped ${clampedIds.length} future-updatedAt row(s) (${names}${more})`,
          );
        }
        const isStale = (ts) => {
          const ms = Date.parse(ts);
          return Number.isFinite(ms) && nowMs - ms > PRUNE_AFTER_MS;
        };
        // Cheap pre-scan: no stale row means no family can be stale (freshness
        // is the MAXIMUM updatedAt of the family), so the grouping walk - which
        // serialises every row to size it - is skipped on the common write.
        if (Object.values(all).some((e) => isStale(e?.updatedAt))) {
          for (const family of groupFamilies(all).families.values()) {
            if (!isStale(family.fresh)) continue;
            for (const id of family.ids) delete all[id];
          }
        }
      }
      const prevEntry = Object.prototype.hasOwnProperty.call(all, sessionID)
        ? all[sessionID]
        : null;

      // B17: an ESTIMATED write (ctx/input are a char estimate from the context
      // hook, NOT provider-reported usage) must never clobber an entry another
      // instance has already measured exactly. It only fills the gap before the
      // first completed step, replacing a previous estimate of our own.
      const estWrite = opts?.est === true;
      if (estWrite && prevEntry && prevEntry.est !== true) {
        return false;
      }

      // Resolve the model identity for THIS write. An unmeasured write from a
      // mirror/idle instance may not know the model (its caches were cleared);
      // an unknown model must not overwrite a known one (that would also drop
      // the inherited denominator).
      const effectiveModel =
        modelID && modelID !== "unknown"
          ? modelID
          : prevEntry?.model || "unknown";
      const effectiveProvider =
        providerID ||
        (effectiveModel === prevEntry?.model
          ? prevEntry?.providerID || ""
          : "");
      // Same model AND provider? Only then is a previously persisted denominator
      // meaningful — a session that switched model (or provider, even with the
      // same modelID) must not inherit the old window.
      //
      // An EMPTY provider on either side is "not known yet", not a change: an
      // idle/mirror write carries no provider (its caches were cleared), and a
      // valid split written by another instance under `providerID: ""` must
      // survive the next write that knows the provider. Treating that as a
      // switch would zero the categories and drop the denominator.
      const providerCompatible =
        prevEntry == null ||
        !prevEntry.providerID ||
        !effectiveProvider ||
        prevEntry.providerID === effectiveProvider;
      const sameModelAsPrev =
        prevEntry != null &&
        prevEntry.model === effectiveModel &&
        providerCompatible;

      // A breakdown measured for a DIFFERENT model describes the payload the
      // previous model received: same tokens, but the window and the tool/system
      // share move. Persisting it under the new model shows the old split until
      // the next request re-measures (the reported "categories lag after a model
      // switch"). breakdownForModel drops exactly that case.
      const bd = breakdownForModel(sessionID, effectiveModel);
      // Persisted categories are model-scoped too: after a switch the old split
      // must not seed the new entry (a hook measurement of the OLD model also
      // must not block the fallback from filling the new one).
      const pc = sameModelAsPrev ? prevEntry?.categories || null : null;

      // Which breakdown is allowed to OWN the persisted categories?
      //
      // This file is shared by every plugin instance, and the instance that
      // answers the Desktop RPC (the window's) never serves a model request, so
      // its `breakdownCache` entry is always the client-context fallback rebuilt
      // from the persisted message list. That fallback cannot see the assembled
      // system prompt or the tool schemas, folds their whole mass into `other`,
      // and after a compaction it can even read an empty conversation. Letting
      // it overwrite the hook's measurement — the two writes landed 11 ms apart
      // in the field — produced "system 0 / tool schemas 0 / other inflated" and
      // could blank user/assistant. So: a hook-family source (see
      // isHookSource) always wins; the fallback only fills an entry that no hook
      // has ever measured.
      //
      // Legacy entries (written before `source` was persisted) carry no tag, but
      // only a hook can produce a non-null system / tool-schema estimate.
      const prevHookMeasured = sameModelAsPrev && isHookMeasuredEntry(prevEntry);
      const bdFromHook = bd != null && isHookSource(bd.source);
      const useBd = bd != null && (bdFromHook || !prevHookMeasured);

      // A write with no token figure at all is NOT a measurement: it happens on
      // a mirror instance (the hook/step served another instance, so this
      // process-local lastKnown* caches are empty) or on a plain idle. Such a
      // write must not zero ctx/input and must not rotate the diff baseline.
      // Token counts are absolute, so they inherit from prevEntry regardless of
      // the model (the window-dependent usable/limit stay model-gated below);
      // a first-ever write keeps 0.
      const measured = rawTotal > 0;
      const total = measured
        ? rawTotal
        : prevEntry != null && finitePos(prevEntry.ctx)
          ? prevEntry.ctx
          : 0;
      // FULL prompt (wire non-cached input + cache read + write) — normalised
      // by the step.ended caller; entries written before that normalisation
      // carry the raw wire figure and refresh on the next measurement.
      const effectiveInput = measured
        ? inputTokens || 0
        : safeSaneOrNull(prevEntry?.input) ?? 0;

      // Coerce every persisted category through the safe numeric helpers: the
      // snapshot is untrusted input and must never inject non-numbers.
      const catUser = useBd ? safeCount(bd.userChars) : safeCount(pc?.user);
      const catAssistant = useBd
        ? safeCount(bd.assistantChars)
        : safeCount(pc?.assistant);
      const catReasoning = useBd
        ? safeCount(bd.reasoningChars)
        : safeCount(pc?.reasoning);
      const catToolArgs = useBd
        ? safeCount(bd.toolArgsChars)
        : safeCount(pc?.toolArgs);
      // system / tool schemas are hook-only; a fallback breakdown has them null
      // and must not erase a value the hook already persisted.
      const catSystem =
        useBd && bd.systemChars != null
          ? safeCount(bd.systemChars)
          : safeCountOrNull(pc?.system);
      const catToolSchemas =
        useBd && bd.toolSchemasChars != null
          ? safeCount(bd.toolSchemasChars)
          : safeCountOrNull(pc?.toolSchemas);
      // Tool results are counted by both the hook and the fallback path, so
      // this is a plain counted category (never null): a missing value is 0.
      const catToolOut = useBd
        ? safeCount(bd.toolOutChars)
        : safeCount(pc?.toolOut);

      // Per-tool split of the toolOut category (webfetch / read / bash / …).
      // Untrusted names -> sanitised + bounded. A present breakdown OWNS the
      // split (an empty one means "no tool results now" — do NOT revive a stale
      // peer value); only fall back to the persisted map when this instance has
      // no live breakdown at all AND the model is unchanged (the split describes
      // the previous model's request payload).
      const toolOutByTool = useBd
        ? safeToolOutByTool(bd.toolOutByTool)
        : sameModelAsPrev
          ? safeToolOutByTool(prevEntry?.toolOutByTool)
          : null;

      // Redundant tool output (waste detector). Persisted WITHOUT targets
      // (keepTarget=false): state.json is a local temp file, but keeping it
      // path-free matches the redacted-export policy. A present breakdown owns
      // the value; otherwise inherit the persisted one (model-gated, like the
      // categories it summarises).
      const reclaim = useBd
        ? safeReclaim(bd.reclaim, false)
        : sameModelAsPrev
          ? safeReclaim(prevEntry?.reclaim, false)
          : null;

      // Provider-reported prompt cache (EXACT; a subset of the FULL prompt —
      // never added to the category sum). The pair is ONE measurement: a write
      // that carries any fresh figure replaces the whole trio (a silent half
      // is this request's silence, not the previous request's figure);
      // otherwise (idle / compaction mirror writes) inherit the persisted
      // trio wholesale, including its cacheInput. cacheInput — the full prompt
      // the pair was measured against — is stamped with the writer's input
      // unless the caller carried the pair's own figure. A null/absent
      // cacheInput (legacy entries) means "pairing unproven" — the hit-rate
      // gates on it and renders n/a.
      const ownPair =
        safeSaneOrNull(opts?.cacheRead) != null ||
        safeSaneOrNull(opts?.cacheWrite) != null;
      const cacheRead = ownPair
        ? safeSaneOrNull(opts?.cacheRead)
        : safeSaneOrNull(prevEntry?.cacheRead);
      const cacheWrite = ownPair
        ? safeSaneOrNull(opts?.cacheWrite)
        : safeSaneOrNull(prevEntry?.cacheWrite);
      const cacheInput = ownPair
        ? safeSaneOrNull(opts?.cacheInput) ?? safeCount(inputTokens)
        : safeSaneOrNull(prevEntry?.cacheInput);

      // Compaction staleness: a `session.compacted` write re-persists the
      // pre-compaction numbers (the compaction flow fires no context hook), so
      // the entry is stale BY CONSTRUCTION — even when this instance has no live
      // breakdown to compare against (a mirror instance must not drop the
      // signal). Later writes inherit `compactedAt` and clear the mark only once
      // a FRESH breakdown (bd.capturedAt newer than the compaction) lands.
      const compactedAt = opts?.compacted
        ? new Date().toISOString()
        : typeof prevEntry?.compactedAt === "string"
          ? prevEntry.compactedAt
          : null;
      let compactStale = false;
      if (opts?.compacted === true) {
        compactStale = true;
      } else if (compactedAt) {
        const cMs = Date.parse(compactedAt);
        // Only a breakdown that actually OWNS the categories may clear the
        // mark: a fallback fetch captured after the compaction never measured
        // the new context, so it must not declare the entry fresh.
        const measuredMs =
          useBd && typeof bd.capturedAt === "number" ? bd.capturedAt : NaN;
        if (Number.isFinite(cMs) && Number.isFinite(measuredMs)) {
          compactStale = measuredMs <= cMs;
        } else {
          // No live breakdown here: keep the previous verdict (a peer instance
          // may have measured it).
          compactStale = prevEntry?.compactStale === true;
        }
      }

      // Media metadata (2.1.3): items + bytes detected in the payload the
      // categories were measured from. It rides the SAME owner as the numbers
      // it describes (M1 review fix): a breakdown that owns the categories
      // owns the media; an unmeasured mirror/idle write that INHERITS the
      // categories (model-gated `pc`) inherits the media with them - dropping
      // it here would drop the media row to 0 on the first mirror write while
      // the media-inflated residual stayed on screen. When the model rotates
      // (pc null) the media is dropped too: a borrowed entry must not acquire
      // foreign media. A write whose breakdown cannot see media shapes (the
      // client-context fallback) sanitises to null and honestly reports none.
      // The field is omitted entirely when there is none (the house rule:
      // nothing measured -> no field), so legacy entries and media-free
      // sessions read identically to today.
      const media = useBd
        ? safeMedia({ items: bd.mediaItems, bytes: bd.mediaBytes })
        : pc
          ? safeMedia(prevEntry?.media)
          : null;

      // Residual = input minus every measured TEXT category (shared sum; null
      // system/toolSchemas count as 0), then PARTITIONED (2.1.3 owner rework):
      // `media` is a true 9th category. When the owning measurement detected
      // media items, the WHOLE residual is attributed to `media` and `other`
      // is 0; otherwise `media` is 0 and `other` keeps the residual
      // byte-identically to the pre-2.1.3 behaviour. The media cell rides the
      // same owner as the metadata above (items>0 gates it), so an inherited
      // snapshot keeps both together; the partition always sums back to the
      // residual, so the token total and the B25 calibration are untouched.
      // The media NUMBER is residual-derived (it includes the estimation
      // error) - never a provider-exact media figure.
      const residual = Math.max(
        0,
        safeCount(effectiveInput) -
          sumCategories({
            user: catUser,
            assistant: catAssistant,
            reasoning: catReasoning,
            toolArgs: catToolArgs,
            toolOut: catToolOut,
            system: catSystem,
            toolSchemas: catToolSchemas,
          }),
      );
      const catMedia = media && media.items > 0 ? residual : 0;
      const other = residual - catMedia;
      // One categories object shared by the entry and the diff snapshot, in the
      // SAME key order safeCategories() emits — sameSnapshot() compares JSON.
      const categories = {
        user: catUser,
        assistant: catAssistant,
        reasoning: catReasoning,
        toolArgs: catToolArgs,
        toolOut: catToolOut,
        system: catSystem,
        toolSchemas: catToolSchemas,
        media: catMedia,
        other,
      };
      // Previous DISTINCT measurement for /context-diff. Only a real
      // measurement rotates the baseline; an unchanged or unmeasured (mirror /
      // repeat) write inherits the existing previous, so the diff always spans
      // two different observations.
      const snapshot = {
        model: effectiveModel,
        ctx: total,
        input: effectiveInput,
        categories,
      };
      const prevSelf = safeSnapshot(prevEntry);
      const previous =
        prevEntry == null
          ? null
          : measured && !estWrite && prevEntry.est !== true && prevSelf != null && !sameSnapshot(prevSelf, snapshot)
            ? prevSelf
            : safeSnapshot(prevEntry.previous);
      // Parent link for the family walk (Desktop panel RPC, /cx, tests). Prefer
      // the live cache; fall back to the previously persisted value (backward
      // compatible with snapshots written before parentID existed -> null).
      // role mirrors it.
      const parentID =
        sessionParentCache.has(sessionID)
          ? sessionParentCache.get(sessionID) ?? null
          : prevEntry?.parentID ?? null;
      // preCompaction: the last measured context snapshot BEFORE the most recent
      // compaction. Persisted ONLY when there was actually a measurement (a no-op
      // compaction on a fresh session must NOT produce a fake "before" number —
      // the house rule: nothing measured -> no row/field.
      // Never clobber with null/undefined from a write that does not carry it;
      // only a FRESH snapshot (a new compaction) REPLACES it with fresh values.
      // source: "compaction-hook" = the hook captured this instance's own
      // pre-compaction counters; "event-snapshot" = a mirror fell back to its
      // own mirrored counters on the trailing event; "persisted-borrow" = no
      // counters anywhere, borrowed from the session's existing state entry.
      const preCompaction = opts?.preCompaction
        ? { ...opts.preCompaction }
        : sameModelAsPrev && prevEntry?.preCompaction
          ? prevEntry.preCompaction
          : null;

      const nowIso = new Date().toISOString();
      // Cumulative session usage from the host's `session.usage.updated` event:
      // the TOTAL tokens the provider processed for this session over its whole
      // lifetime - prompt (input + cache read/write) + output + reasoning - plus
      // the reported cost. This is NOT the current window fill: it never resets
      // on compaction, so it answers "how much did this session burn in total".
      // The host figures are absolute and monotonic, so:
      //   - a write that carries no lifetime (step/idle/mirror) INHERITS the
      //     persisted value instead of clobbering it;
      //   - when both are present the max wins, so an out-of-order duplicate can
      //     never move the total backwards.
      // null/undefined = never reported (house rule: nothing measured, no field).
      // A lifetime total is a CUMULATIVE figure and can legitimately exceed the
      // per-measurement sane cap (MAX_SANE_LIMIT), especially with heavy cache
      // reads; clamping (rather than rejecting) keeps a big-but-real total from
      // freezing at the last accepted value. The 1e12 ceiling only guards a
      // poisoned state.json from rendering absurd magnitudes.
      const saneLifetime = (v) =>
        typeof v === "number" && Number.isFinite(v) && v >= 0
          ? Math.min(v, 1e12)
          : null;
      const liveLifetime = saneLifetime(opts?.lifetimeTokens);
      const prevLifetime = saneLifetime(prevEntry?.lifetimeTokens);
      const lifetimeTokens =
        liveLifetime != null || prevLifetime != null
          ? Math.max(liveLifetime ?? 0, prevLifetime ?? 0)
          : null;
      const liveCost = saneLifetime(opts?.lifetimeCost);
      const prevCost = saneLifetime(prevEntry?.lifetimeCost);
      const lifetimeCost =
        liveCost != null || prevCost != null
          ? Math.max(liveCost ?? 0, prevCost ?? 0)
          : null;
      const lifetimeAt =
        liveLifetime != null
          ? nowIso
          : typeof prevEntry?.lifetimeAt === "string"
            ? prevEntry.lifetimeAt
            : null;
      const entry = {
        sessionID,
        parentID,
        role: parentID ? "sub" : "main",
        agent: sessionAgentCache.get(sessionID) || prevEntry?.agent || null,
        model: effectiveModel,
        providerID: effectiveProvider,
        ctx: total,
        input: effectiveInput,
        // Do NOT clobber a known denominator with null: multiple plugin instances
        // share this file and one of them may lack modelLimits (its ctx.model.list
        // returned nothing). Keep the previous model's known value when the live
        // lookup came back empty, so a transient miss never becomes permanent.
        usable:
          denom != null
            ? denom
            : sameModelAsPrev && finitePos(prevEntry.usable)
              ? prevEntry.usable
              : null,
        reserve:
          reserve != null
            ? reserve
            : sameModelAsPrev && finitePos(prevEntry.reserve)
              ? prevEntry.reserve
              : null,
        limit:
          limit != null
            ? limit
            : sameModelAsPrev && finitePos(prevEntry.limit)
              ? prevEntry.limit
              : null,
        reasoning:
          reasoningTokens === undefined
            ? safeCount(prevEntry?.reasoning)
            : safeCount(reasoningTokens),
        // Cumulative lifetime token spend + cost (host `session.usage.updated`).
        // Distinct from `ctx` (current window fill): survives compaction.
        lifetimeTokens,
        lifetimeCost,
        lifetimeAt,
        categories,
        // 2.1.3: media metadata for the residual relabel ({ items, bytes }).
        // Optional by construction - absent when the owning measurement (or
        // the inherited snapshot, see `media` above) saw no media. Readers
        // must treat a missing / null / malformed field as absent.
        ...(media ? { media } : {}),
        // Provenance of the persisted CATEGORIES (never of the token counts):
        // "context-hook" / "compaction-hook" (V2) and "transform" /
        // "system-transform" (V1) = a full payload with the system prompt and
        // the tool schemas; "client-context" / "fallback" = rebuilt from the
        // persisted messages. The next write reads it to decide which source may
        // own the categories - see prevHookMeasured above. An untagged breakdown
        // is treated as a fallback: never claim hook authority by default.
        source: useBd
          ? bd.source || "client-context"
          : prevHookMeasured
            ? prevEntry.source || "context-hook"
            : pc
              ? "snapshot"
              : null,
        // B17: true = ctx/input are a char ESTIMATE from the context hook (no
        // provider usage yet); every surface prints "(est)". A provider-exact
        // step/idle/compaction write sets this false, which also stops further
        // est writes (the guard above rewrites only est->est).
        //
        // The tier tracks the PROVENANCE of the numbers, not the write mode: an
        // UNMEASURED write (measured=false: a mirrored idle / usage.updated with
        // empty caches) merely INHERITS the prior ctx/input, so it must NOT
        // promote a prior estimate to "exact" - otherwise a mirror clears the
        // flag while the number is still a char guess and freezes it.
        est: estWrite || (!measured && prevEntry?.est === true),
        previous,
        toolOutByTool,
        reclaim,
        cacheRead,
        cacheWrite,
        // The FULL prompt the cache pair above was measured against (moved
        // together with the pair). null on entries written before 2.0.6's
        // pairing contract — the hit-rate gates on it and renders n/a.
        cacheInput,
        compactedAt,
        compactStale,
        preCompaction,
        // Sort keys for the Desktop panel. firstSeenAt = the first write this
        // plugin ever made for the session (durable; never moved by later
        // writes). startedAt = the host's session creation time when a live
        // lookup saw it, persisted so a mirror instance keeps it. Neither is
        // ever clobbered with null by a later write.
        firstSeenAt:
          (typeof prevEntry?.firstSeenAt === "string" && prevEntry.firstSeenAt) ||
          nowIso,
        startedAt:
          sessionStartedAt(sessionID) ||
          (typeof prevEntry?.startedAt === "string" ? prevEntry.startedAt : null),
        updatedAt: nowIso,
      };
      all[sessionID] = entry;
      // Bound the file by FAMILY, not by row (see selectStateSurvivors): a blind
      // per-row slice orphans whole subtrees, because the parentID chain is the
      // only link the readers have. Eviction is logged (once per write that
      // drops something) so a silent family loss cannot happen again.
      {
        const selection = selectStateSurvivors(all, {
          // Upper bound of the post-merge file: the raw text read before the
          // prune/merge plus the row being written now. The replaced copy (if
          // any) is still counted, which is conservative, never unsafe, and the
          // cap is therefore never checked one write late.
          totalBytes: Buffer.byteLength(rawText, "utf8") + rowBytes(sessionID, entry),
          // Never evict the row this write just measured (see selectStateSurvivors).
          pinned: sessionID,
        });
        if (selection.dropped.length > 0 || selection.oversized) {
          const parts = [];
          if (selection.dropped.length > 0) {
            const names = selection.dropped
              .slice(0, 3)
              .map((d) => `${oneLine(String(d.root))} (${d.rows} rows, ${d.reason})`)
              .join(", ");
            const more =
              selection.dropped.length > 3 ? ` +${selection.dropped.length - 3} more` : "";
            parts.push(
              `evicted ${selection.dropped.length} famil${selection.dropped.length === 1 ? "y" : "ies"} (${names}${more})`,
            );
          }
          if (selection.oversized) {
            parts.push(
              `family ${oneLine(String(selection.oversized.root))} (${selection.oversized.rows} rows) is larger than the caps and was kept whole`,
            );
          }
          logErr(`state: ${parts.join("; ")}; kept ${selection.keep.size} row(s)`);
        }
        for (const id of Object.keys(all)) {
          if (!selection.keep.has(id)) delete all[id];
        }
      }
      // Replay queued deletes inside THIS write's lock: the snapshot is only
      // readable under it, so a busy lock at delete time cannot leave descendants
      // alive. The requests are kept until the commit SUCCEEDS - clearing the
      // queue before a rename that never happened would drop the delete silently
      // and leave the row to the 7-day tombstone.
      const replaying = pendingPruneRoots.size > 0;
      if (replaying) {
        for (const root of pendingPruneRoots) {
          for (const id of subtreeIDs(all, root)) {
            delete all[id];
            rememberPruned(id);
          }
        }
      }
      const committed = commitState(all);
      if (committed && replaying) pendingPruneRoots.clear();
      return committed;
    } finally {
      // Release ONLY a lock we actually own (lock === null => fail-open, skip).
      if (lock && lock.ok) releaseLock(STATE_LOCK_FILE, lock.token);
    }
  } catch (err) {
    logErr("writeStateFile failed", err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// DEBUG event tap (DEBUG_EVENTS only; fully fault-tolerant — any failure here
// is swallowed and must never affect the main path).
// ---------------------------------------------------------------------------

// Append one line to the event log, truncating it when it grows past ~1MB.
function appendEventLog(line) {
  try {
    // Refuse to follow a symlink planted at the log path before writing to it.
    ensureRegularFile(EVENT_LOG_FILE);
    try {
      const st = statSync(EVENT_LOG_FILE);
      if (st.size > EVENT_LOG_MAX_BYTES) {
        // truncate, keep it bounded (explicit "w": create/replace a regular file)
        writeFileSync(EVENT_LOG_FILE, "", { encoding: "utf8", flag: "w" });
      }
    } catch {
      // file does not exist yet — nothing to truncate
    }
    appendFileSync(EVENT_LOG_FILE, line + "\n", "utf8");
  } catch (err) {
    logErr("appendEventLog failed", err);
  }
}

// Tap every incoming event: timestamp + type. session.error gets the full
// JSON payload, session.compacted gets the sessionID. Never throws.
function debugEvent(event) {
  if (!DEBUG_EVENTS || !event) return;
  try {
    let line = `[${new Date().toISOString()}] ${event.type}`;
    if (event.type === "session.error") {
      try {
        line += ` ${JSON.stringify(event.properties ?? event.data ?? {})}`.slice(
          0,
          4000,
        );
      } catch {
        line += " <unserializable payload>";
      }
    } else if (event.type === "session.compacted") {
      const sid =
        event.properties?.sessionID ?? event.data?.sessionID ?? "?";
      line += ` sessionID=${sid}`;
    }
    appendEventLog(line);
  } catch (err) {
    logErr("debugEvent failed", err);
  }
}

// Read the whole state.json snapshot ({ sessionID: entry }) or {} on any error.
// The file is UNTRUSTED (shared across processes / user-writable): rebuild it
// with a plain object, dropping prototype-pollution keys ("__proto__",
// "constructor", "prototype") so no downstream lookup can hit the prototype.
//
// Cached by statSync mtimeMs/size: the Desktop family RPC re-reads this on every
// poll while the actual file writes are throttled, so parsing the (up to 20 MB)
// file per call would be wasted. A fresh shallow copy is returned so the
// TOP-LEVEL map stays private; the nested entry objects are SHARED and must
// stay read-only (all consumers read; the writer parses its own fresh copy).
// The parsed tree stays resident until the next write replaces it.
let stateSnapshotCache = null; // { mtimeMs, size, value }
function readStateSnapshot() {
  let stat;
  try {
    stat = statSync(STATE_FILE);
  } catch {
    return {};
  }
  let value;
  if (
    stateSnapshotCache &&
    stateSnapshotCache.mtimeMs === stat.mtimeMs &&
    stateSnapshotCache.size === stat.size
  ) {
    value = stateSnapshotCache.value;
  } else {
    value = {};
    try {
      const parsed = JSON.parse(readFileSync(STATE_FILE, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (isSafeSessionKey(k)) out[k] = v;
        }
        value = out;
      }
    } catch {
      value = {};
    }
    stateSnapshotCache = { mtimeMs: stat.mtimeMs, size: stat.size, value };
  }
  return { ...value };
}

// FINAL notes are deduped in writeLog by WHOLE-BLOCK identity, and that
// identity is the timestamped header - ISO with millisecond precision. Two
// distinct run ends of one session can be stamped inside the same
// millisecond (a fast machine plus the throttled state write between them),
// which made the merge silently drop the second, legitimate note - the
// intermittent T91/T92 failure ("the re-armed run-end must persist again").
// Stamp strictly monotonic per process: a note stamped at or before the
// previous one advances by 1 ms, so distinct pushes never collide while a
// re-delivered byte-identical block still dedups. Cross-instance
// same-event duplicates are rejected earlier by the on-disk claimOnce, not
// by byte identity.
let lastFinalStampMs = -1;
function stampFinalBlock(block) {
  const m = /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\]/.exec(block);
  if (!m) return block;
  const parsed = Date.parse(m[0].slice(1, -1));
  // Date.parse can return a finite value beyond the ISO date range
  // (+/- 8.64e15 ms); the toISOString re-render below would throw RangeError
  // and lose the note - fail open instead.
  if (!Number.isFinite(parsed) || Math.abs(parsed) > 8.64e15) return block;
  const ms = parsed > lastFinalStampMs ? parsed : lastFinalStampMs + 1;
  lastFinalStampMs = ms;
  const iso = new Date(ms).toISOString();
  return iso === m[0].slice(1, -1) ? block : `[${iso}]${block.slice(m[0].length)}`;
}

// Append a note to the persisted final-summaries section (claimed once across
// instances). Never throws.
function pushFinalSummary(claimKey, summaryLines) {
  try {
    if (!claimOnce(claimKey, DEDUP_DIR)) return;
    finalSummaries.push(stampFinalBlock(summaryLines.join("\n")));
    if (finalSummaries.length > MAX_FINAL_SUMMARIES) {
      finalSummaries.splice(0, finalSummaries.length - MAX_FINAL_SUMMARIES);
    }
    writeLog([]); // persist final summaries
  } catch (err) {
    logErr("pushFinalSummary failed", err);
  }
}

// Delete one session's entry AND its whole subtree from the shared state file.
//
// `session.deleted` is authoritative, so waiting for the tombstone (7 days) or
// the LRU cap keeps a dead session visible in the Desktop tab and the `/cx`
// picker - and a phantom row has no step event left to be
// filtered out by. The walk follows the persisted parentID chain (the same
// source discovery uses), so a deleted parent takes its descendants with it and
// a deleted child takes its own sub-subagents.
//
// Every removed ID also enters `prunedSessions`: the host never reuses an ID, so
// a later write for it is dropped instead of recreating the row (a live child
// whose parent was deleted would otherwise come back as a phantom ROOT once
// clearChildSubagentTracking() had dropped its parent cache).
//
// Same locking/atomic-write contract as writeStateFile, except busy: the delete
// is QUEUED for the next write (which already holds the lock) rather than lost -
// the tombstone would not remove it for 7 days.
function pruneSessionState(sessionID) {
  try {
    if (!sessionID || !isSafeSessionKey(sessionID)) return false;
    // In-memory descendants first: a child that has not written its first entry
    // yet is invisible to the disk walk below, but it WILL write later - and by
    // then `session.deleted` has already wiped its parent attribution, so it
    // would land as a phantom root. Remember them regardless of the lock.
    const kidsByParent = new Map();
    for (const [childID, parentID] of sessionParentCache) {
      if (typeof parentID !== "string") continue;
      const kids = kidsByParent.get(parentID);
      if (kids) kids.push(childID);
      else kidsByParent.set(parentID, [childID]);
    }
    const inMemory = new Set([sessionID]);
    const pending = [sessionID];
    while (pending.length > 0) {
      const current = pending.pop();
      for (const child of kidsByParent.get(current) || []) {
        if (inMemory.has(child)) continue;
        inMemory.add(child);
        pending.push(child);
      }
    }
    for (const id of inMemory) rememberPruned(id);
    const lock = acquireLock(STATE_LOCK_FILE);
    if (lock && !lock.ok) {
      logErr(`pruneSessionState queued (state lock busy) session=${oneLine(sessionID)}`);
      queuePrune(sessionID); // replayed under the next write's lock, with the subtree
      return false;
    }
    try {
      const all = readStateSnapshot();
      const doomed = subtreeIDs(all, sessionID);
      let removed = 0;
      for (const id of doomed) {
        // Remembered even when nothing was persisted: the write barrier has to
        // cover a session whose entry was already gone (another instance pruned
        // it) and a child that has not written its first entry yet.
        rememberPruned(id);
        if (Object.prototype.hasOwnProperty.call(all, id)) {
          delete all[id];
          removed++;
        }
      }
      if (removed === 0) return false; // nothing persisted (already gone)
      return commitState(all);
    } finally {
      if (lock && lock.ok) releaseLock(STATE_LOCK_FILE, lock.token);
    }
  } catch (err) {
    logErr("pruneSessionState failed", err);
    return false;
  }
}

// A state entry with no measurable content: zero categories (including
// `other`), no ctx/input and no cumulative lifetime total. The canonical phantom
// predicate -- every module that classifies phantoms (BFS discovery, B19
// aggregation) reuses this one so the classification can never diverge.
function isEmptyStateEntry(entry) {
  const sum = sumCategories(entry?.categories);
  const lifetime =
    typeof entry?.lifetimeTokens === "number" && entry.lifetimeTokens > 0
      ? entry.lifetimeTokens
      : 0;
  return (
    sum === 0 &&
    (!entry?.ctx || entry.ctx === 0) &&
    (!entry?.input || entry.input === 0) &&
    // A lifetime total alone (a session that reported usage but whose window
    // fill was never measured here) is still a measurement: showing it beats
    // hiding the only honest figure the session has.
    lifetime === 0
  );
}

// ALL descendant session IDs of `rootID` (breadth-first over the parentID chain
// in the state.json snapshot), de-duplicated. The snapshot is the ONLY source.
// Phantom sessions are skipped from the output but traversal still descends
// through them so real grandchildren behind a phantom parent are found.  `seen`
// guards against cycles (parentID loops) and double-listing.
function collectDescendantSessionIDs(rootID, state) {
  const seen = new Set([rootID]);
  const out = [];
  const queue = [rootID];
  // Index the snapshot by parentID once (O(n)) instead of an O(n) scan per
  // visited node.
  const byParent = new Map();
  for (const [id, entry] of Object.entries(state || {})) {
    if (!isSafeSessionKey(id)) continue; // never index a poisoned key
    const pid = entry?.parentID;
    if (!pid) continue;
    let set = byParent.get(pid);
    if (!set) {
      set = new Set();
      byParent.set(pid, set);
    }
    set.add(id);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const kids = byParent.get(cur);
    if (!kids) continue;
    for (const c of kids) {
      if (!c || seen.has(c)) continue; // cycle + dedup guard
      seen.add(c);
      if (!isEmptyStateEntry(state[c])) out.push(c);
      queue.push(c); // descend through phantom parents too
    }
  }
  return out;
}

export {
  logErr,
  writeLog,
  writeStateFile,
  pruneSessionState,
  debugEvent,
  readStateSnapshot,
  pushFinalSummary,
  collectDescendantSessionIDs,
  isEmptyStateEntry,
  TombstoneStore,
};
