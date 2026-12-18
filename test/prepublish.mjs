/**
 * prepublish.mjs - fast gate (<30 s) run automatically by `npm publish`.
 *
 * Checks performed:
 *   (a) tarball composition (base files + lib/ + docs/ + gui/, no dev artifacts)
 *   (b) TUI sources are JSX-free (no .tsx, no pragma) and import only modules
 *       the opencode TUI loader bridges (keeps npm installs live, #33884)
 *   (c) resolve chain - host-bridged modules resolve, local imports exist, and
 *       none of them is a production dependency (no duplicate instance)
 *   (d) unit-harness T1-T116, T57l, T80a-b, T85b (231 checks; gate (g) adds 7
 *       manifest/parity checks and the (h) smoke 3 render/race checks - 241
 *       total on Node < 24, 243 on Node >= 24 where the psychoscript in-VM
 *       probe (H9/H10) also runs) for the limit/agent/state/command/
 *       Desktop-RPC fixes, the family list cap, family-aware retention (incl. a
 *       randomized invariant test and a 120-step merge/evict soak), the
 *       recursive V1 subagent walk (caps, diamond, waves, failures) and the V2
 *       recursive family aggregation (B19: multi-level BFS, depth/session caps,
 *       truncation flags, cycle guards, phantom filter, family category sums,
 *       per-child rows, whole-family worst%, session-cap dedup) plus the
 *       usage pill toggle (2.1.2): persisted-store source pins (T102-T105)
 *   (e) corporate-identifier scan (lib/, gui/, test/ and the published surface)
 *   (f) non-English scan - no non-ASCII letters (any language other than
 *       English) anywhere in the published surface or the test tree
 *   (g) Psychoscript GUI plugin manifest: gui/plugin.toml satisfies the
 *       shipped plugin.schema.json (fields, patterns, capabilities, stores),
 *       its version equals package.json's, gui/*.js stay CommonJS-only and
 *       every require() stays inside the plugin VM's allowlist; the port
 *       copies' row list matches lib/rpc.js's DESKTOP_ROW_KEYS
 *   (h) Desktop GUI runtime smoke: gui/init.js runs under a wrapped require
 *       (host modules stubbed, local ./ port copies REAL) against a fake
 *       WindowContext - setup() registers panel/menu items/commands/pill, the
 *       panel render version-tracks its signal, the render body builds a
 *       non-empty node tree through real ui constructors (the rings switch
 *       emits a progressCircle inside its 0..100 contract range), the pill
 *       renders "80% ctx" (warning tone at 20% left), /pill and the + menu
 *       item flip the persisted store both ways (the poll follows, no
 *       read-back), a restart with the store hidden starts no poll, Disposing
 *       stops both polls, and a response still in flight for the OLD session
 *       discards itself whole while the switch re-fetches for the new one;
 *       plus the real psychoscript VM (Node >= 24) parses the CJS entry
 *       shape, lands its host calls and exercises the host-side require
 *       allowlist end to end (skipped with a notice on older Node)
 *
 * Skip with:  npm publish --ignore-scripts
 *             (useful for testing the pack output without running checks)
 */

import { execSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync, existsSync, readdirSync, mkdirSync, rmSync, statSync } from "node:fs";
import { transformSync } from "esbuild";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

// repoRoot = parent of the test/ directory (where package.json lives)
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const importScan = createRequire(import.meta.url)("./lib/import-scan.cjs");

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
// Temp artifacts of THIS harness run, all under %TEMP%. Registered on `exit`
// so a failing run (`fatal` -> process.exit) cleans up too: otherwise the dedup
// markers and the redirected XDG root pile up exactly on the runs that fail.
// `force: true` makes the cleanup idempotent, so the tail call is harmless.
const TEMP_ARTIFACTS = [
  join(tmpdir(), "oci-prepublish-state.json"),
  join(tmpdir(), "oci-prepublish-state.json.lock"),
  join(tmpdir(), "oci-prepublish-log.log"),
  join(tmpdir(), "oci-prepublish-log.log.lock"),
  join(tmpdir(), "oci-prepublish-dedup"),
  join(tmpdir(), `oci-prepublish-xdg-${process.pid}`),
];
const cleanupTempArtifacts = () => {
  for (const p of TEMP_ARTIFACTS) {
    try { rmSync(p, { recursive: true, force: true }); } catch { /* ok */ }
  }
};

const fatal = (msg) => { console.error(`\n[prepublish FAILED] ${msg}`); process.exit(1); };
process.on("exit", cleanupTempArtifacts);
const pass  = (msg) => console.log(`  ✓ ${msg}`);

// ---------------------------------------------------------------------------
// (a) tarball composition - verified by package.json "files" field, which
// is npm's authoritative source.  No platform-specific command capture needed.
// ---------------------------------------------------------------------------
console.log("\n(a) Tarball composition...");
const pkgMeta = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const declaredFiles = pkgMeta.files || [];
// Expand any directory-wildcard entries to their expected member(s).
// e.g. "lib/" -> every regular file under lib/; "docs/" -> the shipped
// host-notes doc (and any future screenshot). The base published set is
// LICENSE, README.md, index.js, package.json, tui.ts, CHANGELOG.md (6 files);
// the lib/ and
// docs/ member counts are computed from the directories so module splits and
// added docs are reflected automatically instead of needing a hardcoded
// number.
// Base files in `files[]` outside lib/ (index.js, package.json, tui.ts,
// README.md, CHANGELOG.md, LICENSE).
const BASE_MEMBER_COUNT = 6;
const fileMembers = new Set(["LICENSE","README.md","index.js","package.json","tui.ts"]);
let libMemberCount = 0;
let docsMemberCount = 0;
let guiMemberCount = 0;
// Never part of the package: OS metadata a file manager leaves in the build
// output directory.
const DIST_METADATA = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
declaredFiles.forEach((f) => {
  if (f === "lib/") {
    const libAbs = join(repoRoot, "lib");
    if (!existsSync(libAbs)) {
      fatal(`package.json declares "lib/" but ${libAbs} is missing`);
    }
    for (const ent of readdirSync(libAbs, { withFileTypes: true })) {
      if (ent.isFile()) {
        fileMembers.add(`lib/${ent.name}`);
        libMemberCount++;
      }
    }
  } else if (f === "docs/") {
    const docsAbs = join(repoRoot, "docs");
    if (!existsSync(docsAbs)) {
      fatal(`package.json declares "docs/" but ${docsAbs} is missing`);
    }
    for (const ent of readdirSync(docsAbs, { withFileTypes: true })) {
      // Directories and symlinks are rejected, not skipped: `npm pack` would
      // still copy their contents while the depth-1 member count stayed valid,
      // so a nested draft/log/env file would ride along unnoticed.
      if (!ent.isFile()) {
        fatal(`unexpected non-file entry in docs/: ${ent.name}`);
      }
      // Allowlist, not an open wildcard: docs/ ships byte-for-byte to npm, so
      // a stray draft/log/env file must fail the gate instead of riding along.
      // Images are (future) screenshots; `internals.md` is the shipped
      // host-notes doc; `basics.md` is the shipped user primer. The v1-era
      // README screenshot was removed in 2.0.6 (replaced by an inline text
      // sample in the README itself).
      if (
        !/\.(png|jpe?g|gif|webp|svg)$/i.test(ent.name) &&
        ent.name !== "internals.md" &&
        ent.name !== "basics.md"
      ) {
        fatal(`unexpected non-image file in docs/: ${ent.name}`);
      }
      fileMembers.add(`docs/${ent.name}`);
      docsMemberCount++;
    }
  } else if (f === "gui/") {
    // The Psychoscript plugin (2.2.0): SOURCES ship directly - plugin.toml,
    // the init.js entry and its local ./ port copies. There is no build step
    // left to go stale (the legacy dist/ bundle is gone), so the allowlist
    // guards the folder's shape instead of an artifact's freshness.
    const guiAbs = join(repoRoot, "gui");
    if (!existsSync(guiAbs)) {
      fatal(`package.json declares "gui/" but ${guiAbs} is missing`);
    }
    for (const ent of readdirSync(guiAbs, { withFileTypes: true })) {
      if (!ent.isFile()) fatal(`unexpected non-file entry in gui/: ${ent.name}`);
      // OS metadata can land anywhere without anyone noticing (Finder's
      // .DS_Store, Explorer's Thumbs.db/desktop.ini). It is not ours to ship.
      if (DIST_METADATA.has(ent.name)) continue;
      if (
        ent.name !== "plugin.toml" &&
        ent.name !== "init.js" &&
        !/^gui-[a-z-]+\.js$/.test(ent.name)
      ) {
        fatal(`unexpected file in gui/: ${ent.name} (plugin.toml, init.js and the gui-*.js port copies belong there)`);
      }
      fileMembers.add(`gui/${ent.name}`);
      guiMemberCount++;
    }
    if (guiMemberCount < 4) {
      fatal(`gui/ is incomplete (${guiMemberCount} files) - plugin.toml, init.js and the three gui-*.js ports are required`);
    }
  } else if (!f.endsWith("/")) {
    fileMembers.add(f);
  }
  // Other directory wildcards are not used in this repo.
});
const expectedMembers = BASE_MEMBER_COUNT + libMemberCount + docsMemberCount + guiMemberCount;
if (fileMembers.size !== expectedMembers) {
  fatal(`expected ${expectedMembers} tarball members, got ${fileMembers.size}: ${[...fileMembers].join(", ")}`);
}
const bad = [...fileMembers].filter(
  (f) => f.includes("node_modules") || f.includes("test/") ||
         f.includes("tsconfig") || f.includes(".git"),
);
if (bad.length) fatal(`package.json files includes dev/test artifacts: ${bad.join(", ")}`);

// Every published export must point at a file that is actually packed. An
// export target outside `files[]` stays in the tarball only by luck (or not at
// all) and then resolves to nothing for consumers, without any npm warning.
const exportTargets = Object.values(pkgMeta.exports || {})
  .flatMap((value) =>
    typeof value === "string" ? [value] : Object.values(value || {}),
  )
  .filter((value) => typeof value === "string")
  .map((value) => value.replace(/^\.\//, ""));
const missingExports = exportTargets.filter((t) => !fileMembers.has(t));
if (missingExports.length) {
  fatal(`package.json exports target unpacked files: ${missingExports.join(", ")}`);
}
pass(`tarball: ${[...fileMembers].join(", ")} (${fileMembers.size} members, no dev artifacts)`);

// ---------------------------------------------------------------------------
// (b) TUI sources - no JSX, no pragma, host-bridgeable imports
//
// OpenCode installs npm plugins inside a `node_modules` tree, where the host
// SKIPS the Solid/Babel JSX transform (sourceFilter in
// @opentui/solid/scripts/solid-plugin.js; upstream anomalyco/opencode#33884).
// A JSX file in that position is compiled by Bun's plain transform instead and
// then needs `@opentui/solid` installed next to it just to resolve the emitted
// jsx-runtime import; the mounted slot renders once and freezes. The fix is
// structural: the package ships NO JSX at all and builds every tree with
// jsx() + getter props (lib/tui-h.ts), so the host's runtime-module rewrite of
// the literal `@opentui/solid/jsx-runtime` import keeps the surfaces live for
// npm installs too. These checks keep that invariant enforceable:
//   - no .tsx/.jsx file anywhere in the TUI surface (package root + lib/),
//   - every TUI source parses with esbuild loader "ts" (JSX syntax fails),
//   - no `@jsx*` pragma anywhere (only a JSX file would need one),
//   - imports stay inside the host-bridgeable allowlist,
//   - no react/jsx-runtime in the output.
//
// Uses the esbuild PROGRAMMATIC API (transformSync), never `node <cli-bin>`.
// The API resolves the native binary from `@esbuild/<platform>` and spawns it
// as an executable with correct platform semantics (ELF/exe), identically on
// Windows and Linux. The old code ran `node node_modules/esbuild/bin/esbuild`,
// which works on Windows (JS shim) but fails on Linux where that path is the
// native ELF binary - node then parses it as JS and throws
// `SyntaxError: Invalid or unexpected token`.
// ---------------------------------------------------------------------------
console.log("\n(b) TUI sources: no JSX, no pragma, host-bridgeable imports...");

// The import rules are shared with gate (c) (test/lib/import-scan.cjs) so the
// two gates cannot drift apart on what "an import the host can provide" means.
const {
  isBuiltin,
  isRelative,
  isHostBridged,
  hasFileExtension,
  importSpecifiersOf,
} = importScan;
const isAllowedImport = (spec) =>
  isBuiltin(spec) || isRelative(spec) || isHostBridged(spec);

const jsxSources = [];
for (const dir of ["", "lib"]) {
  const abs = dir ? join(repoRoot, dir) : repoRoot;
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    if (/\.(?:tsx|jsx)$/.test(ent.name)) {
      jsxSources.push(dir ? `${dir}/${ent.name}` : ent.name);
    }
  }
}
if (jsxSources.length) {
  fatal(
    `JSX source file(s) in the TUI surface: ${jsxSources.join(", ")}. ` +
      `OpenCode skips the Solid transform under node_modules (#33884), so a JSX ` +
      `file freezes the npm-installed sidebar. Build the tree with ` +
      `jsx()/getter props from lib/tui-h.ts instead.`,
  );
}

const tuiSources = [
  "tui.ts",
  ...readdirSync(join(repoRoot, "lib"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
    .sort()
    .map((f) => join("lib", f)),
];
let checked = 0;
let jsxRuntimeImports = 0;
for (const rel of tuiSources) {
  const source = readFileSync(join(repoRoot, rel), "utf8");

  // A `@jsx*` pragma only makes sense in a JSX file; here it is a regression
  // marker (and would drag @opentui/solid back into production dependencies).
  // The leading `*` covers the classic multi-line docblock form
  // (`/*` on one line, ` * @jsxImportSource ...` on the next), which Bun still
  // sees as a pragma in the first comment of the file.
  const lines = source.split("\n");
  const pragmaAt = lines.findIndex((line) =>
    /^\s*(?:\*|\/\*+|\/\/)+\s*@jsx/.test(line),
  );
  if (pragmaAt >= 0) {
    fatal(
      `${rel}:${pragmaAt + 1}: JSX pragma found - the TUI surface must stay ` +
        `JSX-free (see lib/tui-h.ts)`,
    );
  }

  let transpiled;
  try {
    // loader "ts" (NOT "tsx"): JSX syntax is a hard error here, which is
    // exactly the invariant that keeps npm installs live.
    transpiled = transformSync(source, { loader: "ts", format: "esm" }).code;
  } catch (e) {
    fatal(
      `${rel}: not valid JSX-free TypeScript: ` +
        `${((e && e.message) || String(e)).slice(0, 300)}`,
    );
  }
  if (transpiled.includes("react/jsx-runtime")) {
    fatal(`${rel}: transpiled output contains react/jsx-runtime`);
  }

  for (const spec of importSpecifiersOf(source)) {
    if (!isAllowedImport(spec)) {
      fatal(
        `${rel}: import "${spec}" is not bridged by the opencode TUI loader. ` +
          `Allowed: node:*, bun:*, relative paths, @opencode/plugin/tui, ` +
          `@opentui/solid*, solid-js[/store].`,
      );
    }
    // The host walks the import graph with import.meta.resolve(specifier,
    // importer), which never probes extensions: an extensionless relative
    // import is not followed, so that file is left WITHOUT the runtime-module
    // rewrite loader and the npm install fails with
    // `Cannot find package '@opentui/solid'` (found exactly this way in
    // test/e2e-tui.mjs Check C).
    if (isRelative(spec) && !hasFileExtension(spec)) {
      fatal(
        `${rel}: relative import "${spec}" has no file extension - the host ` +
          `rewrite walk does not resolve extensionless imports, so that file ` +
          `would keep a literal jsx-runtime import and break npm installs. ` +
          `Write "${spec}.ts" (or .js).`,
      );
    }
    if (spec === "@opentui/solid/jsx-runtime") jsxRuntimeImports++;
  }
  checked++;
}
if (jsxRuntimeImports === 0) {
  fatal(
    `no static "@opentui/solid/jsx-runtime" import in any TUI source - ` +
      `lib/tui-h.ts must import it literally so the host can rewrite it`,
  );
}
pass(
  `${checked} JSX-free TUI source(s) parsed with loader "ts"; ` +
    `imports bridged, ${jsxRuntimeImports} literal jsx-runtime import(s), react absent`,
);

// ---------------------------------------------------------------------------
// (c) resolve chain - what the TUI sources import, and where it comes from
//
// The TUI surface must get @opentui/solid/jsx-runtime, solid-js and
// @opencode/plugin/tui from the HOST (one shared instance each) and every
// other import from node builtins or a file we ship. resolve-bridge.cjs walks
// the actual sources, so a new import cannot silently escape the gate.
// ---------------------------------------------------------------------------
console.log("\n(c) resolve chain - host-bridged modules + local imports...");
{
  // FIX Critical: execSync has NO { args } option - use spawnSync.
  // resolve-bridge.cjs is self-contained (uses CJS __dirname internally).
  const bridgeScript = join(repoRoot, "test", "resolve-bridge.cjs");
  const r = spawnSync(process.execPath, [bridgeScript], {
    cwd: repoRoot, encoding: "utf8",
  });
  // r.status === 0 means all required packages resolved.
  // r.stderr may contain FAILED lines even when status === 0.
  const out = (r.stdout || "") + (r.stderr || "");
  const failedLines = out.split("\n").filter((l) => l.startsWith("FAILED "));
  if (r.status !== 0 || failedLines.length > 0) {
    if (failedLines.length > 0) {
      failedLines.forEach((l) => console.error("  ", l));
      fatal(`resolve chain failed:\n  ${failedLines.join("\n  ")}`);
    }
    fatal(`resolve-bridge.cjs failed (exit ${r.status}): ${out.slice(0, 200)}`);
  }
  console.log(`  ✓ every TUI import resolves (host-bridged or shipped file)`);
  console.log(`  ✓ no host-bridged module in production dependencies`);
}

// ---------------------------------------------------------------------------
// (d) unit harness T1—T12 + T13+ (contributors.js extraction)
// ---------------------------------------------------------------------------
console.log("\n(d) Unit harness T1—T12 + T13+...");

// FIX Major 3 (env-gate): use an ISOLATED state file - never touch the live
// <tmpdir>/opencode-context-indicator-state.json.  Both index.js and tui.ts
// honour OPENCODE_CONTEXT_INDICATOR_STATE_FILE.  We write the seed BEFORE
// import so hydrateModelLimitsFromState() finds it at parse time.
// No backup/restore of the live file is needed.
const HARNESS_STATE = join(tmpdir(), "oci-prepublish-state.json");

// Seed data - must yield >= 4 valid model-limit entries for T1.
// NOTE: seed usable/limit may be OLD persisted values (some written with a
// different reserve share). hydrateModelLimitsFromState() only reads `limit` and
// re-derives the ceiling with the CURRENT formula, so a seed is accepted when
// its `usable <= limit` (otherwise the entry is dropped, see ses_T11); the
// derived usable is then window - reserve with reserve = max(15% of window, 16k
// when window >= 32k).
const seedState = {
  ses_MAIN: {
    sessionID:"ses_MAIN",parentID:null,role:"main",agent:"orchestrator",
    model:"model-alpha",providerID:"test-provider",ctx:279312,input:279000,
    usable:445645,limit:524288,reasoning:0,
    // persisted value only: a cold write inherits it; a live lookup re-derives
    // window=524288, reserve=max(78643,16000)=78643, usable=445645
    categories:{user:1000,assistant:1000,reasoning:0,toolArgs:0,system:1000,toolSchemas:1000,other:1000},
    updatedAt:"2026-09-29T18:51:54.013Z",
  },
  ses_OLDAGENT: {
    sessionID:"ses_OLDAGENT",parentID:"ses_MAIN",role:"sub",agent:"code_critic",
    model:"model-beta",providerID:"test-provider",ctx:60950,input:60000,
    usable:891290,limit:1048576,reasoning:0,
    // derived ceiling: window=1048576, reserve=157286, usable=891290
    categories:{user:100,assistant:100,reasoning:0,toolArgs:0,system:null,toolSchemas:null,other:100},
    updatedAt:"2026-09-29T17:25:10.535Z",
  },
  ses_T7: {
    sessionID:"ses_T7",parentID:null,role:"main",agent:null,
    model:"model-gamma",providerID:"test-provider",ctx:50000,input:50000,
    usable:170000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, reserve=max(30000,16000)=30000, usable=170000
    categories:{user:100,assistant:100,reasoning:0,toolArgs:0,system:100,toolSchemas:100,other:100},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  ses_T8: {
    sessionID:"ses_T8",parentID:null,role:"main",agent:null,
    model:"model-theta",providerID:"provA",ctx:10,input:10,
    usable:189,limit:222,reasoning:0,
    // derived ceiling: window=222, reserve=floor(222*0.15)=33, usable=189
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  ses_T9_OLD: {
    sessionID:"ses_T9_OLD",parentID:null,role:"main",agent:null,
    model:"model-delta",providerID:"test-provider",ctx:1,input:1,
    usable:170000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, reserve=30000, usable=170000 (seed stays)
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T10:00:00.000Z",
  },
  ses_T9_NEW: {
    sessionID:"ses_T9_NEW",parentID:null,role:"main",agent:null,
    model:"model-delta",providerID:"test-provider",ctx:1,input:1,
    usable:891290,limit:1048576,reasoning:0,
    // derived ceiling: window=1048576, reserve=157286, usable=891290 (freshest wins)
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  ses_T10_A: {
    sessionID:"ses_T10_A",parentID:null,role:"main",agent:null,
    model:"model-epsilon",providerID:"test-provider",ctx:1,input:1,
    usable:170000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, reserve=30000, usable=170000 (seed stays)
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T10:00:00.000Z",
  },
  ses_T10_B: {
    sessionID:"ses_T10_B",parentID:null,role:"main",agent:null,
    model:"model-epsilon",providerID:"test-provider",ctx:1,input:1,
    usable:170000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, reserve=30000, usable=170000 (freshest)
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  ses_T11: {
    sessionID:"ses_T11",parentID:null,role:"main",agent:null,
    model:"model-zeta",providerID:"test-provider",ctx:1,input:1,
    usable:300000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, usable=170000; seed 300000 > limit -> filtered
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  ses_T12: {
    sessionID:"ses_T12",parentID:null,role:"main",agent:null,
    model:"model-eta",providerID:"test-provider",ctx:1,input:1,
    usable:425000,limit:500000,reasoning:0,
    // derived ceiling: window=500000, reserve=75000, usable=425000 (seed <= limit)
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T18:00:00.000Z",
  },
  // Extra sessions: 5 valid models (alpha,beta,gamma,theta,delta) — T1's >=4
  ses_EXT_A: {
    sessionID:"ses_EXT_A",parentID:null,role:"main",agent:"code_critic",
    model:"Claude-3.5-Sonnet",providerID:"anthropic",ctx:200000,input:199000,
    usable:170000,limit:200000,reasoning:0,
    // derived ceiling: window=200000, reserve=30000, usable=170000
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T12:00:00.000Z",
  },
  ses_EXT_B: {
    sessionID:"ses_EXT_B",parentID:null,role:"main",agent:null,
    model:"gemini-2.5-Pro",providerID:"google",ctx:1048576,input:1048000,
    usable:891290,limit:1048576,reasoning:0,
    // derived ceiling: window=1048576, reserve=157286, usable=891290
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:"2026-09-29T15:30:00.000Z",
  },
  // T17 (tombstone prune): dates computed at seed time so the test is immune
  // to suite aging. Unique model names - these entries must never win the
  // freshest-wins limit seeding for a model another test asserts on.
  ses_T17_OLD: {
    sessionID:"ses_T17_OLD",parentID:null,role:"main",agent:null,
    model:"model-tombstone-old",providerID:"test-provider",ctx:1,input:1,
    usable:170000,limit:200000,reasoning:0,
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:new Date(Date.now() - 40 * 86400e3).toISOString(),
  },
  ses_T17_FRESH: {
    sessionID:"ses_T17_FRESH",parentID:null,role:"main",agent:null,
    model:"model-tombstone-fresh",providerID:"test-provider",ctx:1,input:1,
    usable:170000,limit:200000,reasoning:0,
    categories:{user:1,assistant:1,reasoning:0,toolArgs:0,system:1,toolSchemas:1,other:1},
    updatedAt:new Date(Date.now() - 1 * 86400e3).toISOString(),
  },
};

// Age-immunity refresh: the state.js tombstone prune (PRUNE_AFTER_MS = 7
// days) would eventually eat the hardcoded 2026-09-29 seed dates and break
// the suite. Re-stamp every seeded entry (except the T17 pair, which manages
// its own dates) to ~2 days ago, preserving the original relative ordering
// - T9_OLD/T9_NEW and T10_A/T10_B freshest-wins semantics stay intact.
{
  const exempt = new Set(["ses_T17_OLD", "ses_T17_FRESH"]);
  const stampable = Object.entries(seedState)
    .filter(([k, v]) => !exempt.has(k) && Number.isFinite(Date.parse(v.updatedAt)))
    .sort((a, b) => Date.parse(a[1].updatedAt) - Date.parse(b[1].updatedAt));
  const base = Date.now() - 2 * 86400e3;
  stampable.forEach(([k, v], i) => {
    seedState[k].updatedAt = new Date(base + i * 60000).toISOString();
  });
}

writeFileSync(HARNESS_STATE, JSON.stringify(seedState), "utf8");
process.env.OPENCODE_CONTEXT_INDICATOR_STATE_FILE = HARNESS_STATE;
// Same isolation for the human-readable log: idle/compacted handlers rewrite
// it, so point them at a throwaway file instead of the user's real one.
process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE = join(tmpdir(), "oci-prepublish-log.log");
// And the cross-instance dedup markers: claimOnce writes tiny marker files with
// a 24h TTL, so without this the harness would leave them in the user's dir.
process.env.OPENCODE_CONTEXT_INDICATOR_DEDUP_DIR = join(tmpdir(), "oci-prepublish-dedup");
// The exit handler below wipes this directory, but a KILLED run (Ctrl-C)
// leaves its markers behind; stale fixed-key markers (T50, T89-T101, T111)
// would then suppress the next run's pushes. Wipe at startup as well.
rmSync(join(tmpdir(), "oci-prepublish-dedup"), { recursive: true, force: true });
// The limits path now also honours the user's configured `compaction.buffer`.
// Point the global lookup at an empty throwaway tree BEFORE importing index.js
// so a developer's own config can never change the expected 15% reserves
// (T7/T16/T25/T37). T38 overrides this again and restores it afterwards.
process.env.XDG_CONFIG_HOME = join(tmpdir(), `oci-prepublish-xdg-${process.pid}`);

const mod  = await import(pathToFileURL(join(repoRoot, "index.js")).href);
const read = () => JSON.parse(readFileSync(HARNESS_STATE, "utf8"));

const capture = (fn) => {
  const logs = [], errs = [];
  const ol = console.log, oe = console.error;
  console.log = (...a) => logs.push(a.map(String).join(" "));
  console.error = (...a) => errs.push(a.map(String).join(" "));
  try { return { result: fn(), logs, errs }; }
  finally { console.log = ol; console.error = oe; }
};
const quietErr = (fn) => {
  const errs = [];
  const oe = console.error;
  console.error = (...a) => errs.push(a.map(String).join(" "));
  try { fn(); } finally { console.error = oe; }
  return errs;
};

let failed = 0;
let ranChecks = 0; // auto-counted: the hardcoded totals drifted from reality
const check = (name, fn) => {
  ranChecks++;
  try { fn(); console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg || "assertion failed"); };
// busy-wait: enough for the 5ms clock-tick gate inside session.compacted to
// see the lastCompactionHookAt gap.  Used by B9 tests (T52–T55).
const wait = (ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) {} };

const mockCtx = { session: { get: async () => ({}), context: async () => ({data: null}) } };

// T1
mod.modelLimits.clear();
const cap1 = capture(() => mod.hydrateModelLimitsFromState());
check("T1 hydrate seeds modelLimits from state.json", () => {
  assert(cap1.result >= 4, `got ${cap1.result}`);
  assert(mod.getUsableContext("test-provider","model-alpha")?.usable > 0);
});

// T2
mod.modelLimits.clear(); mod.sessionAgentCache.clear(); mod.sessionParentCache.clear();
const e2 = quietErr(() => mod.writeStateFile("ses_MAIN","model-alpha","test-provider",279000,279312,0));
check("T2 writeStateFile preserves usable/limit/agent (cold)", () => {
  assert(e2.length === 0);
  const e = read().ses_MAIN;
  // modelLimits is empty here, so the denominator is INHERITED from the seeded
  // entry (same model as prev): usable=445645, limit=524288, agent kept.
  assert(e.ctx === 279312 && e.usable === 445645 && e.limit === 524288 && e.agent === "orchestrator");
});

// T3
mod.modelLimits.clear(); mod.sessionAgentCache.clear(); mod.sessionParentCache.clear();
const e3 = quietErr(() => mod.writeStateFile("ses_OLDAGENT","model-beta","test-provider",60000,60950,0));
check("T3 writeStateFile preserves sub agent + parentID", () => {
  assert(e3.length === 0);
  const e = read().ses_OLDAGENT;
  assert(e.agent === "code_critic" && e.parentID === "ses_MAIN" && e.role === "sub");
});

// T4
mod.modelLimits.clear(); mod.sessionAgentCache.clear(); mod.sessionParentCache.clear();
// Re-seed so getUsableContext produces usable+reserve for the compact-at line.
capture(() => mod.hydrateModelLimitsFromState());
const state1 = read();
const repMain = await mod.collectSessionReport(mockCtx,"ses_MAIN",state1,Date.now()+2000);
check("T4 main report keeps the denominator from state", () => {
  // Derived: usable=445645; ctx=279312; pct=279312/445645=63%
  assert(repMain.usable === 445645);
  assert(repMain.ctxTokens === 279312);
  assert(Math.round((repMain.ctxTokens / repMain.usable) * 100) === 63);
});

// T4b
check("T4b report carries the compact-at reserve", () => {
  // window 512k -> reserve=max(floor(0.15*524288),16000)=78643
  assert(repMain.reserve === 78643, `reserve ${repMain.reserve}`);
});

// T5
const repSub = await mod.collectSessionReport(mockCtx,"ses_OLDAGENT",state1,Date.now()+2000);
check("T5 old record keeps the agent attribution", () => {
  assert(repSub.agent === "code_critic");
  assert(repSub.parentID === "ses_MAIN");
  assert(repSub.categories.user === 100, `user ${repSub.categories.user}`);
});

// T6
mod.modelLimits.clear();
const errsT6 = [], logsT6 = [];
const ol6 = console.log, oe6 = console.error;
console.log = (...a) => logsT6.push(a.map(String).join(" "));
console.error = (...a) => errsT6.push(a.map(String).join(" "));
try { await mod.ensureModelLimits({model:{list:async()=>[]}}); }
finally { console.log = ol6; console.error = oe6; }
check("T6 ensureModelLimits([]) logs reason + hydrates", () => {
  assert(errsT6.some((l)=>l.includes("yielded 0 usable limits")));
  assert(mod.getUsableContext("test-provider","model-alpha")?.usable > 0);
});

// T7
mod.modelLimits.clear(); mod.sessionAgentCache.clear(); mod.sessionParentCache.clear();
capture(() => mod.hydrateModelLimitsFromState());
const state2 = read();
const repT7 = await mod.collectSessionReport(mockCtx,"ses_T7",state2,Date.now()+2000);
check("T7 denominator == entry.limit window (new formula, not old usable-as-window)", () => {
  // Seed: limit=200000, usable=170000. Derived: window=200000, reserve=max(30000,16000)=30000, usable=170000
  // (The old formula would have double-reserved; the derived ceiling ignores the seed usable)
  assert(mod.getUsableContext("test-provider","model-gamma")?.usable === 170000);
  assert(repT7.usable === 170000, `got ${repT7.usable}`);
  // reserve should be 30000 (15% of 200000, which exceeds 16000)
  assert(mod.getUsableContext("test-provider","model-gamma")?.reserved === 30000);
});

// T8
mod.modelLimits.clear(); mod.sessionAgentCache.clear(); mod.sessionParentCache.clear();
const e8 = quietErr(() => mod.writeStateFile("ses_T8","model-theta","provB",1,2,0));
check("T8 provider change does not inherit usable/limit", () => {
  assert(e8.length === 0);
  const e = read().ses_T8;
  assert(e.providerID === "provB" && e.usable == null && e.limit == null);
});

// T9
mod.modelLimits.clear();
const cap9 = capture(() => mod.hydrateModelLimitsFromState());
check("T9 stale 170k vs fresh 891290 -> freshest wins", () => {
  // derived: window=1048576, reserve=max(157286,16000)=157286, usable=891290
  assert(mod.getUsableContext("test-provider","model-delta")?.usable === 891290);
  assert(cap9.logs.some((l)=>l.includes("model-delta")&&l.includes("891290")));
  assert(cap9.errs.some((l)=>l.includes("spread")&&l.includes("model-delta")));
});

// T10
mod.modelLimits.clear();
const cap10 = capture(() => mod.hydrateModelLimitsFromState());
check("T10 uniform candidates -> 170k, no spread warning", () => {
  // derived: window=200000, reserve=30000, usable=170000
  assert(mod.getUsableContext("test-provider","model-epsilon")?.usable === 170000);
  assert(!cap10.errs.some((l)=>l.includes("model-epsilon")));
});

// T11: usable > limit (300k/200k) - impossible, dropped.
mod.modelLimits.clear();
capture(() => mod.hydrateModelLimitsFromState());
check("T11 usable > limit is dropped", () => {
  assert(mod.getUsableContext("test-provider","model-zeta") == null);
  assert(!mod.modelLimits.has("test-provider:model-zeta"));
});

// T12: usable < limit (425k/500k) - LEGITIMATE, seeded.
mod.modelLimits.clear();
const cap12 = capture(() => mod.hydrateModelLimitsFromState());
check("T12 usable < limit is LEGITIMATE, seeded", () => {
  // derived: window=500000, reserve=75000, usable=425000 (seed usable <= limit)
  assert(mod.getUsableContext("test-provider","model-eta")?.usable === 425000);
  assert(cap12.logs.some((l)=>l.includes("model-eta")&&l.includes("425000")));
});

if (failed) fatal(`${failed} unit test(s) failed`);
pass(`all ${ranChecks} unit checks passed`);

// ---------------------------------------------------------------------------
// T13+ - lib/contributors.js pure-helper tests + new formula cases
// ---------------------------------------------------------------------------

// Import the new lib/contributors.js helpers directly (plain ESM, no TS).
const contrib = await import(pathToFileURL(join(repoRoot, "lib", "contributors.js")).href);

check("T13 measureContributors: empty input returns []", () => {
  assert(Array.isArray(contrib.measureContributors([])));
  assert(contrib.measureContributors([]).length === 0);
});

check("T13a measureContributors: ordering by tokens desc", () => {
  const msgs = [
    { type: "user", text: "a".repeat(100) }, // ~25 tokens
    { type: "assistant", content: [{ type: "text", text: "b".repeat(400) }] }, // ~100 tokens
    { type: "assistant", content: [{ type: "reasoning", text: "c".repeat(200) }] }, // ~80 tokens
  ];
  const result = contrib.measureContributors(msgs);
  assert(result.length > 0);
  assert(result[0].tokensEstimate >= result[1].tokensEstimate);
});

check("T13b measureContributors: per-tool-call granularity with tool name", () => {
  const msgs = [
    { type: "assistant", content: [
      { type: "tool", name: "bash", state: { input: { cmd: "ls" } } },
      { type: "tool", name: "read", state: { input: { path: "a.js" } } },
    ]},
  ];
  const result = contrib.measureContributors(msgs);
  const tools = result.filter((c) => c.kind === "asst.tool");
  assert(tools.length === 2, `expected 2 tool parts, got ${tools.length}`);
  assert(tools.some((c) => c.tool === "bash"), "tool name bash missing");
  assert(tools.some((c) => c.tool === "read"), "tool name read missing");
  // raw args JSON: no preview
  const bashPart = tools.find((c) => c.tool === "bash");
  assert(bashPart?.preview === "", "bash preview should be empty string");
});

check("T13c measureContributors: reasoning parts", () => {
  const msgs = [
    { type: "assistant", content: [
      { type: "reasoning", text: "thinking step one about the problem" },
      { type: "text", text: "Here is the answer." },
    ]},
  ];
  const result = contrib.measureContributors(msgs);
  const rsn = result.find((c) => c.kind === "asst.rsn");
  assert(rsn != null, "reasoning contributor missing");
  assert(rsn.tokensEstimate > 0);
});

check("T13d measureContributors: tool result outputs counted", () => {
  const msgs = [
    { type: "assistant", content: [
      { type: "tool", name: "bash", state: { input: { cmd: "pwd" }, content: [{ type: "text", text: "/home/user" }] } },
    ]},
  ];
  const result = contrib.measureContributors(msgs);
  const result2 = result.find((c) => c.kind === "asst.result");
  assert(result2 != null, "tool result contributor missing");
  assert(result2.tool === "bash");
});

check("T13e measureContributors: HH:MM ref from message time.created", () => {
  // Use a fixed timestamp: 2026-10-08 14:25:30 UTC
  const msgs = [
    { type: "assistant", content: [{ type: "text", text: "hello world" }], time: { created: 1728395130000 } },
  ];
  const result = contrib.measureContributors(msgs);
  // Timezone-dependent - just check the format (HH:MM, 2 digits each)
  assert(/^\d{2}:\d{2}$/.test(result[0]?.ref || ""), `expected HH:MM, got ${result[0]?.ref}`);
});

check("T13f measureContributors: preview bounded (26 chars, surrogate-safe)", () => {
  // Two boundary cases for the 26-code-point preview bound.
  // Case 1: the emoji sits exactly AT the cut (25 a's + emoji + filler). A
  // code-point-safe truncation drops it WHOLE (25 cps + "~"); a naive
  // UTF-16-unit slice would leave a lone high surrogate.
  const atCut = [
    { type: "assistant", content: [{ type: "text", text: "a".repeat(25) + "\u{1F600}" + "b".repeat(50) }] },
  ];
  const p1 = contrib.measureContributors(atCut)[0]?.preview || "";
  assert([...p1].length <= 26, `preview too long: ${[...p1].length} cps`);
  const noLone = (s) =>
    [...s].every((c) => c.codePointAt(0) < 0xd800 || c.codePointAt(0) > 0xdfff);
  assert(noLone(p1), "preview contains a broken surrogate pair (at-cut case)");
  // Case 2: the emoji sits INSIDE the kept window and must survive whole.
  const inside = [
    { type: "assistant", content: [{ type: "text", text: "x" + "\u{1F600}" + "a".repeat(50) }] },
  ];
  const p2 = contrib.measureContributors(inside)[0]?.preview || "";
  assert([...p2].length <= 26, `preview too long: ${[...p2].length} cps`);
  assert(noLone(p2), "preview contains a broken surrogate pair (inside case)");
  assert(
    [...p2].some((c) => c.codePointAt(0) === 0x1f600),
    "preview lost the emoji that fits inside the kept window",
  );
});

check("T13g measureContributors: top-5 cutoff", () => {
  const msgs = [];
  for (let i = 0; i < 10; i++) {
    msgs.push({ type: "assistant", content: [{ type: "text", text: `x`.repeat(i * 100) }] });
  }
  const result = contrib.measureContributors(msgs);
  // measureContributors itself returns all, top-5 is a display concern.
  // Verify result is sorted desc.
  for (let i = 1; i < result.length; i++) {
    assert(result[i - 1].tokensEstimate >= result[i].tokensEstimate);
  }
});

check("T13h measureContributors: robustness against junk entries", () => {
  const msgs = [null, 42, { type: "user" }, { type: "assistant", text: "hi" }, "not an object", { type: "assistant", content: null }];
  // Must not throw
  const result = contrib.measureContributors(msgs);
  assert(Array.isArray(result));
});

check("T80a sumContributorKinds: buckets + total for the panel live estimate", () => {
  const list = [
    { kind: "user.text", tokensEstimate: 10 },
    { kind: "user.text", tokensEstimate: 1 },
    { kind: "asst.text", tokensEstimate: 20 },
    { kind: "asst.rsn", tokensEstimate: 30 },
    { kind: "asst.tool", tokensEstimate: 40 },
    { kind: "asst.result", tokensEstimate: 50 },
    { kind: "future.kind", tokensEstimate: 5 },
    { kind: "asst.text", tokensEstimate: -9 },
    { kind: "asst.text", tokensEstimate: "nope" },
    null,
    42,
  ];
  const s = contrib.sumContributorKinds(list);
  assert(s.user === 11, "user bucket sums valid rows only");
  assert(s.assistant === 20, "assistant bucket ignores negative/non-numeric");
  assert(s.reasoning === 30, "reasoning bucket");
  assert(s.toolArgs === 40, "tool args bucket");
  assert(s.toolOut === 50, "tool out bucket");
  assert(s.total === 156, "total includes unknown kinds, skips invalid rows");
  const empty = contrib.sumContributorKinds(null);
  assert(empty.total === 0 && empty.user === 0, "non-array input yields zeros");
});

check("T14 buildRedactedPayload: no preview text, no full session id, no tool output content", () => {
  const now = new Date("2026-10-08T14:25:30.123Z");
  const sessionID = "ses_testABCDEF";
  const root = { model: "your-model", providerID: "your-provider", ctx: 100000, usable: 170000, limit: 200000, updatedAt: "2026-10-08T14:25:00.000Z" };
  const rows = [root, { model: "sub-model", ctx: 50000, usable: 90000, limit: 100000, updatedAt: "2026-10-08T14:20:00.000Z" }];
  const contributors = [
    { kind: "asst.text", ref: "14:25", chars: 200, tokensEstimate: 50, tool: "", preview: "SENSITIVE DATA" },
    { kind: "asst.result", ref: "14:25", chars: 500, tokensEstimate: 125, tool: "bash", preview: "user@host:~$ ls /etc/passwd" },
  ];
  const payload = contrib.buildRedactedPayload({ sessionID, root, rows, contributors, now, panelDenom: contrib.panelDenom, panelRole: contrib.panelRole, num: (v) => v || 0 });
  const json = JSON.stringify(payload);
  // NO preview text
  assert(!json.includes("SENSITIVE DATA"), "payload must not contain preview text");
  // NO tool output content
  assert(!json.includes("passwd"), "payload must not contain tool output");
  // NO full session id (only id8...)
  assert(!json.includes("ses_testABCDEF"), "payload must not contain full session id");
  assert(json.includes("ses_test..."), "payload must contain id8-prefixed id");
  // contributors must have no preview field
  assert(!payload.contributors[0].hasOwnProperty("preview"), "contributor must not have preview");
  assert(!payload.contributors[1].hasOwnProperty("preview"), "contributor must not have preview");
});

check("T14c buildRedactedPayload: preCompaction is numbers + provenance only (B13)", () => {
  const now = new Date("2026-12-02T10:00:00.000Z");
  const root = {
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 1000,
    usable: 170000,
    limit: 200000,
    updatedAt: "2026-12-02T09:59:00.000Z",
    preCompaction: {
      ctx: 150000,
      input: 145000,
      reasoning: 4000,
      cacheRead: 1200,
      cacheWrite: 300,
      denom: 170000,
      capturedAt: "2026-12-02T09:50:00.000Z",
      source: "compaction-hook",
      note: "SENSITIVE PREVIEW",
      categories: { user: 10 },
    },
  };
  const payload = contrib.buildRedactedPayload({
    sessionID: "ses_pre",
    root,
    rows: [root],
    contributors: [],
    now,
    panelDenom: contrib.panelDenom,
    panelRole: contrib.panelRole,
    num: (v) => v || 0,
  });
  const pre = payload.family[0].preCompaction;
  assert(pre && pre.ctx === 150000 && pre.input === 145000, "preCompaction numbers pass through");
  assert(pre.denom === 170000 && pre.reasoning === 4000, "denom/reasoning pass through");
  assert(pre.source === "compaction-hook", "source tag passes through");
  assert(pre.capturedAt === "2026-12-02T09:50:00.000Z", "capturedAt passes through");
  assert(!("note" in pre) && !("categories" in pre), "unknown/text keys must not pass through");
  assert(!JSON.stringify(payload).includes("SENSITIVE PREVIEW"), "no preview text leaks via preCompaction");
  const noPre = contrib.buildRedactedPayload({
    sessionID: "ses_pre2",
    root: { ...root, preCompaction: null },
    rows: [{ ...root, preCompaction: null }],
    contributors: [],
    now,
    panelDenom: contrib.panelDenom,
    panelRole: contrib.panelRole,
    num: (v) => v || 0,
  });
  assert(noPre.family[0].preCompaction === null, "a session without a snapshot exports null");
});

check("T14a buildRedactedPayload: pct rounding", () => {
  const now = new Date();
  const root = { model: "m", ctx: 33333, usable: 100000, limit: 200000, updatedAt: "2026-10-08T00:00:00.000Z" };
  const payload = contrib.buildRedactedPayload({ sessionID: "s", root, rows: [root], contributors: [], now, panelDenom: contrib.panelDenom, panelRole: contrib.panelRole, num: (v) => v || 0 });
  assert(payload.family[0].pct === Math.round(33333 / 100000 * 100), `got ${payload.family[0].pct}`);
});

check("T14b buildRedactedPayload: family role mapping (positional main)", () => {
  const now = new Date();
  const rows = [
    { model: "main-model", ctx: 100, usable: 170000, limit: 200000, updatedAt: "2026-10-08T00:00:00.000Z" },
    { model: "sub-model", ctx: 50, usable: 170000, limit: 200000, updatedAt: "2026-10-08T00:01:00.000Z" },
  ];
  const payload = contrib.buildRedactedPayload({ sessionID: "s", root: rows[0], rows, contributors: [], now, panelDenom: contrib.panelDenom, panelRole: contrib.panelRole, num: (v) => v || 0 });
  assert(payload.family[0].role === "main", `root should be main, got ${payload.family[0].role}`);
  assert(payload.family[1].role === "sub", `child should be sub, got ${payload.family[1].role}`);
});

check("T15 exportFileName: exact pattern", () => {
  // exportFileName uses LOCAL time (getHours/getMinutes/getSeconds on the Date).
  // Use local time: create a Date for 2026-10-08 14:25:30.123 in local timezone.
  // On systems where local = UTC+3 (e.g. Moscow), this becomes 2026-10-08T17:25:30.123 local.
  // We construct the date from its epoch ms so the local interpretation is deterministic.
  const localDate = new Date();
  localDate.setFullYear(2026, 9, 8); // month is 0-indexed
  localDate.setHours(14, 25, 30, 123);
  const name = contrib.exportFileName("ses_abcdefgh", localDate);
  // id8 = first 8 chars of "ses_abcdefgh" = "ses_abcd"; local date encoded
  assert(name.startsWith("context-ses_abcd-20261008-"), `got ${name}`);
  assert(name.endsWith(".json"), `got ${name}`);
  // The timestamp part is the only variable (timezone-dependent), so check format
  assert(/\.json$/.test(name));
  // id8 must be exactly 8 chars
  const idPart = name.split("-")[1];
  assert(idPart === "ses_abcd", `id8 should be ses_abcd, got ${idPart}`);
});

check("T15a exportFileName: id8 truncation", () => {
  const now = new Date("2026-10-08T14:25:30.123Z");
  const name = contrib.exportFileName("averylongsessionidstringhere", now);
  assert(name.includes("context-averylon-"), `got ${name}`);
  assert(!name.includes("averylongsessionidstringhere"), "full session id leaked");
});

check("T16 new formula: window 200000 -> usable 170000 reserve 30000", () => {
  // 200000 >= 32000, so reserve = max(30000, 16000) = 30000 (core: 15%)
  assert(mod.getUsableContext("test-provider","model-gamma")?.usable === 170000, "window=200000: usable should be 170000");
  assert(mod.getUsableContext("test-provider","model-gamma")?.reserved === 30000, "reserve should be 30000");
});

check("T16a new formula: window 100000 -> reserve 16000 (min beats 15%)", () => {
  // floor(100000 * 0.15) = 15000 < 16000 -> RESERVE_MIN wins
  const r = mod.reserveFor(100000, undefined);
  assert(r === 16000, `window=100000: reserve should be 16000, got ${r}`);
});

check("T16b new formula: window 24000 -> reserve 3600", () => {
  // 24000 < 2 * RESERVE_MIN, so no floor: floor(24000 * 0.15) = 3600
  const r = mod.reserveFor(24000, undefined);
  assert(r === 3600, `window=24000: reserve should be 3600, got ${r}`);
});

check("T16c new formula: window 30000 -> reserve 4500", () => {
  // 30000 < 32000, so no floor: floor(30000 * 0.15) = 4500
  const r = mod.reserveFor(30000, undefined);
  assert(r === 4500, `window=30000: reserve should be 4500, got ${r}`);
});

check("T16c2 new formula: window 32000 -> reserve 16000 (threshold)", () => {
  // 32000 === 2 * RESERVE_MIN -> floor = RESERVE_MIN
  assert(mod.reserveFor(32000, undefined) === 16000);
  assert(mod.reserveFor(31999, undefined) === 4799);
});

check("T16d reserve: window 120000 -> 18000 (share beats floor)", () => {
  // reserveFor(120000) = max(18000, 16000) = 18000
  const r = mod.reserveFor(120000, undefined);
  assert(r === 18000, `window=120000: reserve should be 18000, got ${r}`);
  assert(mod.getUsableContext("test-provider","model-gamma")?.limit === 200000, "window is the seeded context");
});

check("T16e new formula: unknown limits -> null", () => {
  assert(mod.getUsableContext("nonexistent-provider","nonexistent-model") == null);
});

check("T16f new formula: hydrated seed no double-reserve", () => {
  // Seed ses_T7: usable=170000, limit=200000.
  // The seed is re-derived from the raw window: 200000 - 30000 = 170000.
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  const info = mod.getUsableContext("test-provider","model-gamma");
  assert(info?.usable === 170000, `hydrated usable should be 170000, got ${info?.usable}`);
  assert(info?.reserved === 30000, `hydrated reserve should be 30000, got ${info?.reserved}`);
});

check("T16g reserveFor: bufferOverride takes precedence", () => {
  const r = mod.reserveFor(200000, 5000);
  assert(r === 5000, `bufferOverride=5000: reserve should be 5000, got ${r}`);
});

check("T16h reserveFor: invalid bufferOverride falls through to formula", () => {
  const r1 = mod.reserveFor(200000, -1);
  assert(r1 === 30000, `negative bufferOverride should be ignored, got ${r1}`);
  const r2 = mod.reserveFor(200000, 1e10);
  assert(r2 === 30000, `>1e9 bufferOverride should be ignored, got ${r2}`);
  const r3 = mod.reserveFor(200000, NaN);
  assert(r3 === 30000, `NaN bufferOverride should be ignored, got ${r3}`);
  const r4 = mod.reserveFor(200000, "not a number");
  assert(r4 === 30000, `string bufferOverride should be ignored, got ${r4}`);
  // Valid: 0 is accepted (zero reserve), and any value < window is honored.
  assert(mod.reserveFor(200000, 0) === 0);
  assert(mod.reserveFor(200000, 199999) === 199999);
});

check("T16h2 reserveFor: buffer >= window is ignored (core semantics)", () => {
  // A buffer configured for a larger model must not leave zero room.
  assert(mod.reserveFor(200000, 200000) === 30000);
  assert(mod.reserveFor(200000, 250000) === 30000);
  assert(mod.reserveFor(50000, 50000) === 16000);
  // getUsableContext must apply the same guard to the env override.
  const prev = process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
  process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER = "250000";
  try {
    const info = mod.getUsableContext("test-provider", "model-gamma");
    assert(info?.usable === 170000, `ignored oversized env buffer, got ${info?.usable}`);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
    else process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER = prev;
  }
});

check("T16i reserveFor: non-finite window returns null", () => {
  assert(mod.reserveFor(0, undefined) == null);
  assert(mod.reserveFor(-100, undefined) == null);
  assert(mod.reserveFor(NaN, undefined) == null);
  assert(mod.reserveFor(Infinity, undefined) == null);
  assert(mod.reserveFor(null, undefined) == null);
  assert(mod.reserveFor(undefined, undefined) == null);
});

check("T17 state tombstone prune: month-old entries drop, fresh survive", () => {
  // Isolation: earlier writeStateFile calls in this suite (T2/T3/T8) may have
  // already pruned ses_T17_OLD via their own writes - re-seed the pair so this
  // check proves the prune on its own write, not a leftover from an earlier
  // one. Dates were computed at seed time (40d / 1d ago).
  const cur = read();
  cur.ses_T17_OLD = seedState.ses_T17_OLD;
  cur.ses_T17_FRESH = seedState.ses_T17_FRESH;
  writeFileSync(HARNESS_STATE, JSON.stringify(cur), "utf8");
  mod.writeStateFile("ses_MAIN", "model-alpha", "test-provider", 279000, 279312, 0);
  const snap = read();
  assert(!("ses_T17_OLD" in snap), "40-day-old entry should be pruned");
  assert("ses_T17_FRESH" in snap, "1-day-old entry should survive");
});

// ---------------------------------------------------------------------------
// T51 - far-future updatedAt must not pin a family against eviction forever
// (B14). A clock that jumped back after being ahead (or a poisoned file) can
// leave rows whose updatedAt is years ahead: their age never exceeds the
// 7-day tombstone window, and as the family MAXIMUM such a row keeps the
// whole family alive forever. The prune pass rewrites such rows to "now"
// (persisted), so the row lives one normal window and then ages out with its
// family - the pin is gone by construction, no data dropped on suspicion.
// ---------------------------------------------------------------------------
check("T51 future-updatedAt clamp: pin removed, family evictable again", () => {
  const cur = read();
  // Family of two: a poisoned root far in the future + a month-old child.
  // Before the clamp the root keeps the WHOLE family alive forever. Five more
  // future rows exercise the capped name list ("+N more") in the clamp note;
  // a 30s-ahead row pins the tolerance boundary (small skews must stay
  // untouched), and two non-object junk rows pin the no-throw guarantee.
  cur.ses_T51_ROOT = {
    sessionID: "ses_T51_ROOT", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    updatedAt: "2030-01-01T00:00:00.000Z",
  };
  for (let i = 1; i <= 5; i++) {
    cur[`ses_T51_F${i}`] = {
      sessionID: `ses_T51_F${i}`, parentID: null, role: "main", agent: null,
      model: "model-alpha", providerID: "test-provider",
      updatedAt: "2031-06-01T00:00:00.000Z",
    };
  }
  cur.ses_T51_CHILD = {
    sessionID: "ses_T51_CHILD", parentID: "ses_T51_ROOT", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    updatedAt: new Date(Date.now() - 40 * 86400e3).toISOString(),
  };
  cur.ses_T51_SKEW = {
    sessionID: "ses_T51_SKEW", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    updatedAt: new Date(Date.now() + 30 * 1000).toISOString(),
  };
  cur.ses_T51_PRIM = 5;
  cur.ses_T51_NULL = null;
  writeFileSync(HARNESS_STATE, JSON.stringify(cur), "utf8");
  const capT51 = capture(() =>
    mod.writeStateFile("ses_MAIN", "model-alpha", "test-provider", 279000, 279312, 0),
  );
  const after = read();
  // Six far-future rows clamped to ~now, note logged with the capped list.
  const rootTs = Date.parse(after.ses_T51_ROOT.updatedAt);
  assert(
    rootTs > Date.now() - 60_000 && rootTs <= Date.now() + 1_000,
    `root updatedAt must be clamped to ~now, got ${after.ses_T51_ROOT.updatedAt}`,
  );
  assert(
    Date.parse(after.ses_T51_F5.updatedAt) > Date.now() - 60_000,
    "every far-future row must be clamped",
  );
  assert(
    capT51.errs.join("\n").includes("clamped 6 future-updatedAt row(s)") &&
      capT51.errs.join("\n").includes("+3 more"),
    `clamp note with capped names must be logged, got: ${capT51.errs.join(" | ") || "(nothing)"}`,
  );
  // Inside the tolerance -> untouched: small skews must not churn every write.
  assert(
    after.ses_T51_SKEW.updatedAt === cur.ses_T51_SKEW.updatedAt,
    "a row 30s ahead must stay untouched",
  );
  // Non-object junk entries: neither clamped, nor crashed on, nor renamed.
  assert(
    after.ses_T51_PRIM === 5 && after.ses_T51_NULL === null,
    "non-object entries must survive the clamp pass untouched",
  );
  assert(
    "ses_T51_CHILD" in after,
    "the family stays whole while the clamped row reads as freshly written",
  );
  // Let the clamped rows age (simulate time passing): the family must now
  // evict whole - impossible before the fix, the future row pinned it forever.
  const aged = read();
  aged.ses_T51_ROOT.updatedAt = new Date(Date.now() - 40 * 86400e3).toISOString();
  for (let i = 1; i <= 5; i++) {
    aged[`ses_T51_F${i}`].updatedAt = new Date(Date.now() - 40 * 86400e3).toISOString();
  }
  aged.ses_T51_CHILD.updatedAt = new Date(Date.now() - 40 * 86400e3).toISOString();
  writeFileSync(HARNESS_STATE, JSON.stringify(aged), "utf8");
  mod.writeStateFile("ses_MAIN", "model-alpha", "test-provider", 279000, 279312, 0);
  const fin = read();
  assert(
    !("ses_T51_ROOT" in fin) && !("ses_T51_F3" in fin) && !("ses_T51_CHILD" in fin),
    "the aged family must evict whole once the pin is gone",
  );
  assert(
    "ses_T51_SKEW" in fin && fin.ses_T51_SKEW.updatedAt === cur.ses_T51_SKEW.updatedAt,
    "the small-skew row must survive untouched across passes",
  );
});

// ---------------------------------------------------------------------------
// B9 preCompaction snapshot -- the compaction hook is the PRIMARY capture;
// the trailing session.compacted event is a fallback (own counters, then
// persisted borrow), the "nothing measured -> no field" house rule,
// writeStateFile preservation across subsequent writes, and /cx line rendering.
// Uses wait() (module-level), mockCtx (module-level), read()/writeFileSync().
//
// Quiescence note: check() invokes fn() synchronously and does NOT await async
// bodies, so async checks would keep mutating the shared harness state file
// (T56 rewrites it with raw fixtures) while LATER sections execute -- that race
// dropped T20c's ses_T20C entry mid-window. The whole section therefore runs
// under one top-level await via b9Check(): strictly sequential, the module is
// quiescent again before the harness proceeds.
// ---------------------------------------------------------------------------
const b9Check = (name, fn) => {
  ranChecks++;
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log(`  ✓ ${name}`); })
    .catch((e) => { console.error(`  ✗ ${name}: ${e.message}`); failed++; });
};

// T52 -- event fallback: when this instance did not see the compaction hook,
// its own pre-compaction counters (mirrored step.ended) become the snapshot.
// A ctx.session.context read would be post-compaction here and is therefore
// never used.
await b9Check("T52 event fallback: pre-compaction counters become preCompaction", async () => {
  // Seed a state entry so the session has been measured.
  mod.lastKnownCtxCache.set("ses_B9_T52", 9000);
  mod.lastKnownInputCache.set("ses_B9_T52", 8800);
  mod.lastKnownReasoningCache.set("ses_B9_T52", 100);
  mod.writeStateFile("ses_B9_T52", "model-alpha", "test-provider", 8800, 9000, 100);
  wait(5);
  await mod.handleV2Event(mockCtx, {
    type: "session.compacted",
    id: "evt52",
    data: { sessionID: "ses_B9_T52" },
  });
  const e = read().ses_B9_T52;
  assert(e.preCompaction != null, "preCompaction must be written");
  assert(e.preCompaction.ctx === 9000, `ctx from pre-compaction counters, got ${e.preCompaction.ctx}`);
  assert(e.preCompaction.input === 8800, `input from counters, got ${e.preCompaction.input}`);
  assert(e.preCompaction.reasoning === 100, `reasoning from counters, got ${e.preCompaction.reasoning}`);
  assert(e.preCompaction.source === "event-snapshot", `event fallback source tag, got ${e.preCompaction.source}`);
  assert(typeof e.preCompaction.capturedAt === "string", "capturedAt is an ISO string");
});

// T53 -- no-op guard: a compaction event on a session that has NEVER been measured
// (no in-memory counters AND no persisted entry with ctx > 0) writes NO entry
// and NO preCompaction field -- no fake baseline.
await b9Check("T53 no-op guard: unmeasured session has no preCompaction field", async () => {
  const t53Ctx = {
    session: {
      context: async () => ({ data: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
    },
  };
  // ses_B9_T53 has no state entry at all.
  const snapBefore = read();
  assert(!Object.prototype.hasOwnProperty.call(snapBefore, "ses_B9_T53"), "ses_B9_T53 must not exist yet");
  wait(5);
  await mod.handleV2Event(t53Ctx, {
    type: "session.compacted",
    id: "evt53",
    data: { sessionID: "ses_B9_T53" },
  });
  const e = read().ses_B9_T53;
  assert(!e, "no state entry invented for a completely unmeasured session");
});

// T54 -- writeStateFile preservation: a write with no preCompaction option does
// NOT clobber an existing preCompaction field; only a fresh snapshot replaces it.
check("T54 writeStateFile preserves preCompaction and never clobbers with null", () => {
  // First write: carry in a preCompaction.
  mod.writeStateFile("ses_B9_T54", "model-alpha", "test-provider", 5000, 5000, 0, {
    preCompaction: {
      ctx: 10000,
      input: 9500,
      reasoning: 200,
      cacheRead: null,
      cacheWrite: null,
      capturedAt: new Date().toISOString(),
      source: "compaction-hook",
    },
  });
  const first = read().ses_B9_T54;
  assert(first.preCompaction && first.preCompaction.ctx === 10000, "preCompaction written");

  // Second write: no preCompaction option at all (simulating step.ended / idle
  // write after compaction). The field must survive.
  mod.writeStateFile("ses_B9_T54", "model-alpha", "test-provider", 4800, 4800, 0);
  const second = read().ses_B9_T54;
  assert(second.preCompaction && second.preCompaction.ctx === 10000, "preCompaction preserved after a write with no option");

  // A third write also preserves (writeStateFile uses opts?.preCompaction guard).
  const prevSnapshot = second.preCompaction;
  mod.writeStateFile("ses_B9_T54", "model-alpha", "test-provider", 4700, 4700, 0);
  const third = read().ses_B9_T54;
  assert(third.preCompaction && third.preCompaction.ctx === prevSnapshot.ctx, "still preserved across null-free writes");
});

// T55 -- a newer compaction REPLACES the preCompaction with fresh values and
// a refreshed capturedAt / source (not accumulated, not merged).
await b9Check("T55 newer compaction replaces preCompaction with fresh pre-values", async () => {
  // First compaction: preCompaction shows 10k.
  mod.writeStateFile("ses_B9_T55", "model-alpha", "test-provider", 5000, 5000, 0, {
    preCompaction: {
      ctx: 10000,
      input: 9500,
      reasoning: 0,
      cacheRead: null,
      cacheWrite: null,
      capturedAt: new Date().toISOString(),
      source: "compaction-hook",
    },
  });
  // Session continues, context grows.
  mod.lastKnownCtxCache.set("ses_B9_T55", 12000);
  mod.lastKnownInputCache.set("ses_B9_T55", 11500);
  mod.writeStateFile("ses_B9_T55", "model-alpha", "test-provider", 11500, 12000, 0);
  const preSecond = read().ses_B9_T55;
  assert(preSecond.preCompaction && preSecond.preCompaction.ctx === 10000, "pre-second compaction still has first snapshot");

  // Second compaction: preCompaction shows 12k.
  const t55Ctx = {
    session: {
      context: async () => ({
        data: [
          { role: "user", content: [{ type: "text", text: "x".repeat(40) }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "y".repeat(40) }],
            usage: { totalTokens: 12000, promptTokens: 11000 },
          },
        ],
      }),
    },
  };
  wait(5);
  await mod.handleV2Event(t55Ctx, {
    type: "session.compacted",
    id: "evt55",
    data: { sessionID: "ses_B9_T55" },
  });
  const after = read().ses_B9_T55;
  assert(after.preCompaction && after.preCompaction.ctx === 12000, `replaced with fresh pre-values (12000), got ${after.preCompaction?.ctx}`);
  assert(after.preCompaction.source === "event-snapshot", "event fallback source on second compaction");
  assert(after.preCompaction.capturedAt !== preSecond.preCompaction.capturedAt, "capturedAt refreshed on second compaction");
});

// T56 -- /cx renders the preCompaction line only when the field exists;
// percentage is shown when usable > 0, omitted when the window is unknown.
await b9Check("T56 /cx preCompaction: line only when field exists, % only when limit known", async () => {
  // localFmt mirrors lib/format.js fmt() for use here (formatMod is not
  // imported until T28g, which runs after the B19 block).
  const localFmt = (n) => {
    if (!Number.isFinite(n)) return "0";
    const abs = Math.abs(n);
    if (abs >= 999_950) return `${(n / 1e6).toFixed(1)}M`;
    return abs >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n));
  };

  // Case A: usable > 0 (ses_MAIN is seeded with usable=445645 from model-alpha).
  // Patch its state file entry to carry preCompaction with a capture-time denom
  // (16000). The percentage MUST come from that denom (8000/16000 = 50%), not
  // from the current usable window (8000/445645 ~= 2%): a regression to the
  // current window would miss the 50% assertion.
  const snapA = read();
  snapA.ses_MAIN.preCompaction = {
    ctx: 8000, input: 7800, reasoning: 0, cacheRead: null, cacheWrite: null,
    denom: 16000,
    capturedAt: new Date().toISOString(), source: "compaction-hook",
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(snapA));
  const repA = await mod.collectSessionReport(mockCtx, "ses_MAIN", snapA, 0);
  const usableA = repA.usable || 0;
  assert(usableA > 0, `case A usable must be > 0, got ${usableA}`);
  assert(repA.preCompaction.denom === 16000, `case A denom carried, got ${repA.preCompaction.denom}`);
  const denomA = repA.preCompaction.denom > 0 ? repA.preCompaction.denom : usableA;
  const pctA = Math.round((repA.preCompaction.ctx / denomA) * 100);
  assert(pctA === 50, `case A percentage must use capture-time denom (50%), got ${pctA}%`);
  const lineA = `before compaction: ${localFmt(repA.preCompaction.ctx)} (${pctA}%)`;
  assert(lineA.includes("before compaction"), `case A line: ${lineA}`);
  assert(/\(\d+%/.test(lineA), `case A must have a percentage: ${lineA}`);

  // Case B: usable = 0 (clear modelLimits + use an unknown model entry so
  // finitePos(entry.usable) = false -> usable resolves to 0).
  mod.modelLimits.clear();
  const snapB = read();
  snapB.ses_B9_T56B = {
    sessionID: "ses_B9_T56B", parentID: null, role: "main", agent: null,
    model: "model-b9-unknown", providerID: "prov-b9-unknown",
    ctx: 5000, input: 5000, usable: null, reserve: null,
    categories: { user: 100, assistant: 200, reasoning: 0, toolArgs: 0, system: 50, toolSchemas: 10, other: 0 },
    preCompaction: { ctx: 8000, input: 7800, reasoning: 0, cacheRead: null, cacheWrite: null, capturedAt: new Date().toISOString(), source: "persisted-borrow" },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(snapB));
  const repB = await mod.collectSessionReport(mockCtx, "ses_B9_T56B", snapB, 0);
  const usableB = repB.usable || 0;
  const lineB = usableB > 0
    ? `before compaction: ${localFmt(repB.preCompaction.ctx)} (${Math.round((repB.preCompaction.ctx / usableB) * 100)}%)`
    : `before compaction: ${localFmt(repB.preCompaction.ctx)}`;
  assert(lineB.includes("before compaction"), `case B line: ${lineB}`);
  assert(!/\(\d+%/.test(lineB), `case B must NOT have a percentage when usable=0: ${lineB}`);

  // Case C: no preCompaction field -- collectSessionReport returns null.
  delete snapA.ses_MAIN.preCompaction;
  writeFileSync(HARNESS_STATE, JSON.stringify(snapA));
  const repC = await mod.collectSessionReport(mockCtx, "ses_MAIN", snapA, 0);
  assert(repC.preCompaction == null, `no preCompaction means null, got ${repC.preCompaction}`);
  // TUI panel guard: pre && typeof pre.ctx === "number" && pre.ctx > 0
  const shown = repC.preCompaction && typeof repC.preCompaction.ctx === "number" && repC.preCompaction.ctx > 0;
  assert(!shown, "no preCompaction -> the /cx line must not be shown");

  // Restore the state file so later tests are unaffected.
  writeFileSync(HARNESS_STATE, JSON.stringify(read()));
});

// T58 -- the compaction HOOK is the PRIMARY capture: onV2Compaction persists
// the pre-compaction snapshot from the instance's own counters (the numbers
// the UI showed a moment ago), even though the trailing event is skipped.
mod.lastKnownCtxCache.set("ses_B9_T58", 7000);
mod.lastKnownInputCache.set("ses_B9_T58", 6500);
mod.lastKnownReasoningCache.set("ses_B9_T58", 50);
mod.writeStateFile("ses_B9_T58", "model-alpha", "test-provider", 6500, 7000, 50);
mod.onV2Compaction({
  sessionID: "ses_B9_T58",
  messages: [
    { role: "user", content: [{ type: "text", text: "u".repeat(40) }] },
    { role: "assistant", content: [{ type: "text", text: "a".repeat(40) }] },
  ],
  system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
});
const hookPre58 = read().ses_B9_T58.preCompaction;
check("T58 compaction hook: preCompaction persisted from pre-compaction counters", () => {
  assert(hookPre58 != null, "hook path must persist preCompaction");
  assert(hookPre58.ctx === 7000, `pre ctx from counters, got ${hookPre58?.ctx}`);
  assert(hookPre58.input === 6500, `pre input from counters, got ${hookPre58?.input}`);
  assert(hookPre58.source === "compaction-hook", `source compaction-hook, got ${hookPre58?.source}`);
  assert(typeof hookPre58.capturedAt === "string", "capturedAt is an ISO string");
});

// T59 -- the trailing session.compacted event is a no-op when the hook
// handled the compaction: it must NOT rewrite the hook's snapshot (a post-
// compaction ctx.session.context read would corrupt it).
await b9Check("T59 trailing event after the hook does not overwrite preCompaction", async () => {
  const before = read().ses_B9_T58.preCompaction;
  assert(before != null, "hook snapshot present before the event");
  wait(5);
  await mod.handleV2Event(mockCtx, {
    type: "session.compacted",
    id: "evt59",
    data: { sessionID: "ses_B9_T58" },
  });
  const after = read().ses_B9_T58.preCompaction;
  assert(after && after.ctx === before.ctx, `value unchanged by the handled event, got ${after?.ctx}`);
  assert(after.capturedAt === before.capturedAt, "capturedAt unchanged (no rewrite)");
  assert(after.source === "compaction-hook", `source unchanged, got ${after.source}`);
});

// T60 -- the Desktop row's percentage denominator is the usable window AT
// CAPTURE TIME (preCompaction.denom), not the current one; legacy entries
// without denom fall back to the current usable.
await b9Check("T60 preCompaction percentage uses the capture-time denominator", async () => {
  const cur = read();
  cur.ses_B9_T60 = {
    sessionID: "ses_B9_T60", parentID: null, role: "main", agent: null,
    model: "model-b9-t60", providerID: "prov-b9-t60",
    ctx: 1000, input: 1000, usable: 200000, reserve: null,
    categories: { user: 100, assistant: 200, reasoning: 0, toolArgs: 0, system: 50, toolSchemas: 10, other: 0 },
    preCompaction: {
      ctx: 100000, input: 95000, reasoning: 0, cacheRead: null, cacheWrite: null,
      denom: 500000, capturedAt: new Date().toISOString(), source: "compaction-hook",
    },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const rep = await mod.collectSessionReport(mockCtx, "ses_B9_T60", read(), 0);
  const row = mod.toDesktopRow(rep);
  assert(row.preCtx === 100000, `preCtx carried, got ${row.preCtx}`);
  assert(row.preDenom === 500000, `preDenom from capture time (500000), got ${row.preDenom}`);
  assert(row.preSource === "compaction-hook", `preSource tag, got ${row.preSource}`);
  // Legacy entry without denom: fall back to the current usable window.
  const cur2 = read();
  delete cur2.ses_B9_T60.preCompaction.denom;
  writeFileSync(HARNESS_STATE, JSON.stringify(cur2));
  const rep2 = await mod.collectSessionReport(mockCtx, "ses_B9_T60", read(), 0);
  const row2 = mod.toDesktopRow(rep2);
  assert(row2.preDenom === 200000, `legacy fallback to current usable, got ${row2.preDenom}`);
});

// T61 -- a model switch must not carry a foreign preCompaction (the same rule
// categories follow): a write for another model clears the field.
check("T61 model switch drops a foreign preCompaction", () => {
  mod.writeStateFile("ses_B9_T61", "model-alpha", "test-provider", 5000, 5000, 0, {
    preCompaction: {
      ctx: 10000, input: 9500, reasoning: 0, cacheRead: null, cacheWrite: null,
      denom: null, capturedAt: new Date().toISOString(), source: "compaction-hook",
    },
  });
  assert(read().ses_B9_T61.preCompaction?.ctx === 10000, "seeded on model-alpha");
  mod.writeStateFile("ses_B9_T61", "model-beta", "test-provider", 3000, 3000, 0);
  assert(read().ses_B9_T61.preCompaction == null, "foreign preCompaction must be dropped after a model switch");
});

// ---------------------------------------------------------------------------
// B19: aggregateSubagentsV2 -- recursive family aggregation
// collectDescendantSessionIDs lives in lib/state.js (shared, tested here).
// ---------------------------------------------------------------------------

check("T57 aggregateSubagentsV2: direct children counted and aggregated", () => {
  // ses_MAIN has one child: ses_OLDAGENT (parentID = ses_MAIN, ctx=60950).
  // sessionTotals is empty (no events processed in the harness), so in/out/r
  // come from the BFS over state.json only. Check count + perChild instead.
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  const snap = read();
  const sub = mod.aggregateSubagentsV2("ses_MAIN");
  assert(sub.count >= 1, `ses_MAIN has at least 1 subagent, got ${sub.count}`);
  assert(sub.perChild.length >= 1, `perChild must have at least 1 row, got ${sub.perChild.length}`);
  const child = sub.perChild[0];
  assert(child && typeof child.id === "string", "perChild row has an id");
  assert(Array.isArray(sub.levels) && sub.levels.length === 3, "levels has 3 slots");
  assert(sub.levels[0] >= 1, `depth-1 level >= 1, got ${sub.levels[0]}`);
});

check("T57a aggregateSubagentsV2: empty family returns count=0, no crash", () => {
  const sub = mod.aggregateSubagentsV2("ses_T7");
  assert(typeof sub.count === "number", "count is a number");
  assert(sub.count === 0, `no children -> count 0, got ${sub.count}`);
  assert(Array.isArray(sub.perChild), "perChild is always an array");
  assert(Array.isArray(sub.levels), "levels is always an array");
  assert(sub.perChild.length === 0, "perChild must be empty for a childless root");
  assert(typeof sub.input === "number", "input is always a number");
  assert(typeof sub.output === "number", "output is always a number");
  assert(typeof sub.reasoning === "number", "reasoning is always a number");
});

check("T57b aggregateSubagentsV2: multi-level tree -- grandchild counted, depth in levels", () => {
  const cur = read();
  cur.ses_B19_ROOT = {
    sessionID: "ses_B19_ROOT", parentID: null, role: "main", agent: "orchestrator",
    model: "model-alpha", providerID: "test-provider",
    ctx: 1000, input: 1000, usable: 445645, limit: 524288, reasoning: 0,
    categories: { user: 200, assistant: 200, reasoning: 0, toolArgs: 100, system: 100, toolSchemas: 100, other: 300 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_L1 = {
    sessionID: "ses_B19_L1", parentID: "ses_B19_ROOT", role: "sub", agent: "coder",
    model: "model-beta", providerID: "test-provider",
    ctx: 2000, input: 1950, usable: 891290, limit: 1048576, reasoning: 0,
    categories: { user: 400, assistant: 400, reasoning: 0, toolArgs: 200, system: null, toolSchemas: null, other: 550 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_L2 = {
    sessionID: "ses_B19_L2", parentID: "ses_B19_L1", role: "sub", agent: null,
    model: "model-gamma", providerID: "test-provider",
    ctx: 3000, input: 2900, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 600, assistant: 600, reasoning: 0, toolArgs: 300, system: 100, toolSchemas: 100, other: 200 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_L3 = {
    sessionID: "ses_B19_L3", parentID: "ses_B19_L2", role: "sub", agent: null,
    model: "model-theta", providerID: "provA",
    ctx: 4000, input: 3900, usable: 189, limit: 222, reasoning: 0,
    categories: { user: 800, assistant: 800, reasoning: 0, toolArgs: 400, system: 100, toolSchemas: 100, other: 1800 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  const sub = mod.aggregateSubagentsV2("ses_B19_ROOT");
  assert(sub.count === 3, `3 descendants (L1+L2+L3), got ${sub.count}`);
  assert(sub.levels[0] === 1, `depth-1 level: 1 child, got ${sub.levels[0]}`);
  assert(sub.levels[1] === 1, `depth-2 level: 1 child, got ${sub.levels[1]}`);
  assert(sub.levels[2] === 1, `depth-3 level: 1 child, got ${sub.levels[2]}`);
  // L3 is AT the boundary: included because taken++ happened at discovery.
  assert(sub.count === 3, `3 descendants within MAX_SUBAGENT_DEPTH=3, got ${sub.count}`);
});

check("T57c aggregateSubagentsV2: cap-by-discovery -- depth cap stops at depth+1", () => {
  const cur = read();
  cur.ses_B19_L4 = {
    sessionID: "ses_B19_L4", parentID: "ses_B19_L3", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 5000, input: 4900, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 1000, assistant: 1000, reasoning: 0, toolArgs: 500, system: 100, toolSchemas: 100, other: 1300 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_B19_ROOT");
  assert(sub.count === 3, `depth-4 child dropped, count should be 3, got ${sub.count}`);
  assert(sub.truncated.depth === true, "truncated.depth must be true");
  assert(sub.truncated.dropped >= 1, `at least 1 dropped, got ${sub.truncated.dropped}`);
});

check("T57d aggregateSubagentsV2: session-count cap (MAX_SUBAGENT_SESSIONS=64)", () => {
  const cur = read();
  for (const key of Object.keys(cur)) {
    if (key.startsWith("ses_B19_CAP_")) delete cur[key];
  }
  for (let i = 0; i < 70; i++) {
    cur[`ses_B19_CAP_${i}`] = {
      sessionID: `ses_B19_CAP_${i}`, parentID: "ses_T7", role: "sub", agent: null,
      model: "model-alpha", providerID: "test-provider",
      ctx: 1000 + i, input: 1000 + i, usable: 170000, limit: 200000, reasoning: 0,
      categories: { user: 100, assistant: 100, reasoning: 0, toolArgs: 50, system: 50, toolSchemas: 50, other: 650 },
      updatedAt: new Date().toISOString(),
    };
  }
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_T7");
  assert(sub.count === 64, `64 sessions counted at discovery, got ${sub.count}`);
  assert(sub.truncated.count === true, "truncated.count must be true");
  assert(sub.truncated.dropped >= 6, `at least 6 dropped, got ${sub.truncated.dropped}`);
});

check("T57e aggregateSubagentsV2: cycle in the parentID graph -- guard holds", () => {
  const cur = read();
  cur.ses_B19_CYCLE_A = {
    sessionID: "ses_B19_CYCLE_A", parentID: "ses_B19_CYCLE_B", role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 1000, input: 1000, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 200, assistant: 200, reasoning: 0, toolArgs: 100, system: 100, toolSchemas: 100, other: 300 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_CYCLE_B = {
    sessionID: "ses_B19_CYCLE_B", parentID: "ses_B19_CYCLE_A", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 2000, input: 1950, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 400, assistant: 400, reasoning: 0, toolArgs: 200, system: 100, toolSchemas: 100, other: 750 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_CYCLE_C = {
    sessionID: "ses_B19_CYCLE_C", parentID: "ses_B19_CYCLE_B", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 3000, input: 2950, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 600, assistant: 600, reasoning: 0, toolArgs: 300, system: 100, toolSchemas: 100, other: 1150 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_B19_CYCLE_A");
  // BFS: A(root) -> B -> {A(seen), C}. A excluded as root. B+C counted = 2.
  assert(sub.count === 2, `cycle guard: B+C counted, got ${sub.count} (A=root excluded)`);
  assert(!Number.isNaN(sub.count), "count must not be NaN from infinite loop");
  assert(sub.truncated.count === false, "no session cap hit in this tiny tree");
  assert(sub.truncated.depth === false, "no depth cap hit in this tiny tree");
});

check("T57f aggregateSubagentsV2: phantom entries contribute zero tokens and no rows", () => {
  const cur = read();
  cur.ses_B19_PHANTOM = {
    sessionID: "ses_B19_PHANTOM", parentID: "ses_MAIN", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 0, input: 0, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 0, assistant: 0, reasoning: 0, toolArgs: 0, system: 0, toolSchemas: 0, other: 0 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_REAL = {
    sessionID: "ses_B19_REAL", parentID: "ses_B19_PHANTOM", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 5555, input: 5550, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 1000, assistant: 1000, reasoning: 0, toolArgs: 500, system: 100, toolSchemas: 100, other: 2850 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_MAIN");
  assert(sub.count >= 1, `real grandchild must be counted, got ${sub.count}`);
  assert(sub.family.user >= 0, "family.user must be non-negative");
  assert(sub.family.assistant >= 0, "family.assistant must be non-negative");
  // Phantom child must not appear as a row (zero tokens AND zero rows).
  const phantomRow = sub.perChild.find((c) => c.id === "ses_B19_PHANTOM");
  assert(!phantomRow, "phantom child ses_B19_PHANTOM must have no row in perChild");
});

check("T57g aggregateSubagentsV2: family category sums correct", () => {
  const cur = read();
  cur.ses_B19_FAM = {
    sessionID: "ses_B19_FAM", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 100, input: 100, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 20, assistant: 20, reasoning: 0, toolArgs: 10, system: 10, toolSchemas: 10, other: 30 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_FAM_C1 = {
    sessionID: "ses_B19_FAM_C1", parentID: "ses_B19_FAM", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 100, input: 100, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 30, assistant: 30, reasoning: 0, toolArgs: 15, system: null, toolSchemas: null, other: 25 },
    updatedAt: new Date().toISOString(),
  };
  cur.ses_B19_FAM_C2 = {
    sessionID: "ses_B19_FAM_C2", parentID: "ses_B19_FAM", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 100, input: 100, usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 40, assistant: 40, reasoning: 0, toolArgs: 20, system: null, toolSchemas: null, other: 0 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_B19_FAM");
  assert(sub.family.user === 70, `family.user = 30+40=70, got ${sub.family.user}`);
  assert(sub.family.assistant === 70, `family.assistant = 30+40=70, got ${sub.family.assistant}`);
  assert(sub.family.toolArgs === 35, `family.toolArgs = 15+20=35, got ${sub.family.toolArgs}`);
  assert(sub.family.system === 0, `family.system = 0 (null coerced), got ${sub.family.system}`);
  assert(sub.family.toolSchemas === 0, `family.toolSchemas = 0, got ${sub.family.toolSchemas}`);
  assert(sub.family.other === 25, `family.other = 25+0=25, got ${sub.family.other}`);
});

check("T57h aggregateSubagentsV2: per-child row rendering -- measured vs unmeasured", () => {
  const cur = read();
  cur.ses_B19_MEAS = {
    sessionID: "ses_B19_MEAS", parentID: "ses_MAIN", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 8000, input: 7900, usable: 445645, limit: 524288, reasoning: 0,
    categories: { user: 1000, assistant: 2000, reasoning: 0, toolArgs: 500, system: 500, toolSchemas: 500, other: 3400 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  const sub = mod.aggregateSubagentsV2("ses_MAIN");
  const measRow = sub.perChild.find((c) => c.id === "ses_B19_MEAS");
  assert(measRow, "ses_B19_MEAS must appear in perChild");
  assert(measRow.categories != null, "measured child must have a categories object");
  assert(measRow.categories.user === 1000, `measured user=1000, got ${measRow.categories.user}`);
  assert(measRow.categories.assistant === 2000, `measured assistant=2000, got ${measRow.categories.assistant}`);
});

check("T57i aggregateSubagentsV2: perChild lists each session at most once", () => {
  const sub = mod.aggregateSubagentsV2("ses_MAIN");
  assert(sub.input >= 0, "input is non-negative");
  assert(sub.output >= 0, "output is non-negative");
  assert(sub.reasoning >= 0, "reasoning is non-negative");
  // Rows must be unique: a child reachable through both the state snapshot and
  // the RAM parent index must not be listed (let alone summed) twice.
  const ids = sub.perChild.map((c) => c.sessionID || c.id);
  const seen = new Set();
  for (const id of ids) {
    assert(!seen.has(id), `duplicate perChild row for ${id}`);
    seen.add(id);
  }
});

await b9Check("T57j aggregateSubagentsV2: worst% from WHOLE family wins, via buildLiveLinesV2", async () => {
  const cur = read();
  // Depth-1 child LOW: 100000/524288 = 19%. model-alpha limit.
  cur.ses_B19_WORST = {
    sessionID: "ses_B19_WORST", parentID: "ses_MAIN", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 100000, input: 95000, usable: 445645, limit: 524288, reasoning: 0,
    categories: { user: 20000, assistant: 20000, reasoning: 0, toolArgs: 10000, system: 10000, toolSchemas: 10000, other: 20000 },
    updatedAt: new Date().toISOString(),
  };
  // Depth-2 GRANDCHILD under WORST is the family maximum: 445600/524288 = 85%.
  // A depth-1-only worst calculation would miss it and report 19%.
  cur.ses_B19_LIGHT = {
    sessionID: "ses_B19_LIGHT", parentID: "ses_B19_WORST", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 445600, input: 440000, usable: 445645, limit: 524288, reasoning: 0,
    categories: { user: 100000, assistant: 100000, reasoning: 0, toolArgs: 50000, system: 50000, toolSchemas: 50000, other: 90600 },
    updatedAt: new Date().toISOString(),
  };
  // Another depth-1 child, also low, so depth-1-only would still be 19%.
  cur.ses_B19_DEEPER = {
    sessionID: "ses_B19_DEEPER", parentID: "ses_MAIN", role: "sub", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 100000, input: 95000, usable: 445645, limit: 524288, reasoning: 0,
    categories: { user: 20000, assistant: 20000, reasoning: 0, toolArgs: 10000, system: 10000, toolSchemas: 10000, other: 20000 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  const v2Mod = await import(pathToFileURL(join(repoRoot, "lib", "v2.js")).href);
  const lines = v2Mod.buildLiveLinesV2(
    "ses_MAIN", "model-alpha", "test-provider", 0, 0, 0,
  );
  const subLine = lines.find((l) => l.startsWith("  subagents"));
  assert(subLine, "subagents line must be present");
  assert(subLine.includes("worst="), "subagents line must include worst%");
  const worstMatch = subLine.match(/worst=(\d+)%/);
  assert(worstMatch, `worst% must be numeric in: ${subLine}`);
  const worstPct = parseInt(worstMatch[1], 10);
  // The 85% grandchild (depth 2) must win over every depth-1 child (19%):
  // proof that the worst% scan covers the WHOLE family.
  assert(worstPct >= 80 && worstPct <= 90, `worst% must come from the depth-2 grandchild (~85%), got ${worstPct}%`);
});

check("T57k aggregateSubagentsV2: constants match V1 (MAX_SUBAGENT_DEPTH=3, MAX_SUBAGENT_SESSIONS=64)", () => {
  assert(mod.MAX_SUBAGENT_DEPTH === 3, `MAX_SUBAGENT_DEPTH must be 3, got ${mod.MAX_SUBAGENT_DEPTH}`);
  assert(mod.MAX_SUBAGENT_SESSIONS === 64, `MAX_SUBAGENT_SESSIONS must be 64, got ${mod.MAX_SUBAGENT_SESSIONS}`);
});

check("T57l aggregateSubagentsV2: session capped by MAX_SUBAGENT_SESSIONS is counted exactly once", () => {
  // ses_MAIN already has one child: ses_OLDAGENT (from T57).
  // Add 65 more direct children (ses_CAP_000..ses_CAP_064) -> total 66 children.
  // Cap is MAX_SUBAGENT_SESSIONS=64. The BFS drops children when taken >= 64.
  const cur = read();
  for (let i = 0; i < 65; i++) {
    const id = `ses_CAP_${String(i).padStart(3, "0")}`;
    cur[id] = {
      sessionID: id, parentID: "ses_MAIN", role: "sub", agent: null,
      model: "model-alpha", providerID: "test-provider",
      ctx: 1000 * (i + 1), input: 1000 * (i + 1), usable: 445645, limit: 524288, reasoning: 0,
      categories: {
        user: 200 * (i + 1), assistant: 200 * (i + 1),
        reasoning: 0, toolArgs: 100 * (i + 1), system: 50,
        toolSchemas: 0, other: 350 * (i + 1),
      },
      updatedAt: new Date().toISOString(),
    };
  }
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  // Real dedupe proof: a session known BOTH to the RAM index (sessionParentCache)
  // and to the state.json BFS (ses_OLDAGENT, the existing direct child) must be
  // summed exactly ONCE. A capped-out child (ses_CAP_064) that only the RAM
  // index knows is still summed once (it is never visited by the BFS).
  mod.sessionParentCache.set("ses_OLDAGENT", "ses_MAIN");
  mod.sessionTotals.set("ses_OLDAGENT", { input: 111, output: 222, reasoning: 333 });
  mod.sessionParentCache.set("ses_CAP_064", "ses_MAIN");
  mod.sessionTotals.set("ses_CAP_064", { input: 7, output: 8, reasoning: 9 });
  try {
    const sub = mod.aggregateSubagentsV2("ses_MAIN");
    assert(
      sub.count >= 63 && sub.count <= 64,
      `cap count should be 63-64, got ${sub.count} (cap truncation must work)`,
    );
    assert(sub.truncated.count === true, "session cap must be marked truncated");
    // Double counting would give 111*2 + 7 = 229 (OLDAGENT via both loops).
    assert(sub.input === 118, `OLDAGENT counted once (111) + CAP_064 once (7) = 118, got ${sub.input}`);
    assert(sub.output === 230, `output 222 + 8 = 230, got ${sub.output}`);
    assert(sub.reasoning === 342, `reasoning 333 + 9 = 342, got ${sub.reasoning}`);
  } finally {
    mod.sessionTotals.delete("ses_OLDAGENT");
    mod.sessionTotals.delete("ses_CAP_064");
    mod.sessionParentCache.delete("ses_OLDAGENT");
    mod.sessionParentCache.delete("ses_CAP_064");
  }
});

if (failed) fatal(`${failed} unit test(s) failed`);
pass(`all ${ranChecks} unit checks passed so far (B9 preCompaction + B19 family sections green)`);

const t18ToolResult = (result) => ({
  sessionID: "t18probe",
  messages: [{ role: "user", content: [{ type: "tool-result", name: "probe", result }] }],
  system: [],
  tools: {},
});

check("T18 toolOut: estimator counts text/json/content results, skips file parts", () => {
  const text = mod.estimateBreakdownFromContext(
    t18ToolResult({ type: "text", value: "a".repeat(32) }), null,
  ).toolOutChars;
  assert(text === 8, `32 latin chars should estimate to 8 tokens, got ${text}`);
  const json = mod.estimateBreakdownFromContext(
    t18ToolResult({ type: "json", value: { big: "object" } }), null,
  ).toolOutChars;
  assert(json === 4, `'{"big":"object"}' (16 chars) should estimate to 4, got ${json}`);
  const content = mod.estimateBreakdownFromContext(
    t18ToolResult({
      type: "content",
      value: [{ type: "text", text: "out" }, { type: "file", uri: "file:///x", mime: "text/plain" }],
    }), null,
  ).toolOutChars;
  const textOnly = mod.estimateBreakdownFromContext(
    t18ToolResult({ type: "text", value: "out" }), null,
  ).toolOutChars;
  assert(content === textOnly, "content should count only its text items (file skipped)");
  const fileOnly = mod.estimateBreakdownFromContext(
    t18ToolResult({ type: "content", value: [{ type: "file", uri: "file:///x", mime: "application/pdf" }] }), null,
  ).toolOutChars;
  assert(fileOnly === 0, "file-only result must not be char-estimated");
  // Results also ride in the dedicated "tool" role (host message normalisation):
  // the counter must be role-independent.
  const toolRole = mod.estimateBreakdownFromContext(
    {
      sessionID: "t18probe",
      messages: [{ role: "tool", content: [{ type: "tool-result", name: "probe", result: { type: "text", value: "a".repeat(32) } }] }],
      system: [],
      tools: {},
    },
    null,
  ).toolOutChars;
  assert(toolRole === 8, `role:"tool" results must count too, got ${toolRole}`);
});

check("T18a toolOut: fallback counts persisted tool state.content (SessionMessageInfo shape)", () => {
  // SessionMessageToolStateCompleted carries the payload in state.content
  // (ToolContent[]: {type:"text",text}|{type:"file",uri,mime}) - there is no
  // state.output field on the persisted shape.
  const parts = mod.estimateBreakdownFromClientMessages([
    { type: "assistant", content: [
      {
        type: "tool",
        state: {
          status: "completed",
          input: { cmd: "x" },
          content: [{ type: "text", text: "r".repeat(40) }, { type: "file", uri: "file:///x", mime: "text/plain" }],
        },
      },
    ]},
  ]);
  assert(parts.toolOutChars === 10, `40 latin chars -> 10 tokens, got ${parts.toolOutChars}`);
  assert(parts.systemChars == null && parts.toolSchemasChars == null, "hook-only cells stay null");
  const unresolved = mod.estimateBreakdownFromClientMessages([
    { type: "assistant", content: [{ type: "tool", state: { status: "running", input: { cmd: "x" } } }] },
  ]);
  assert(unresolved.toolOutChars === 0, "no content yet (running) -> 0");
  // Errored tools also carry their payload in state.content (optional there).
  const errored = mod.estimateBreakdownFromClientMessages([
    { type: "assistant", content: [
      {
        type: "tool",
        state: {
          status: "error",
          input: { cmd: "x" },
          error: "boom",
          content: [{ type: "text", text: "e".repeat(20) }],
        },
      },
    ]},
  ]);
  assert(errored.toolOutChars === 5, `20 latin chars -> 5 tokens, got ${errored.toolOutChars}`);
});

check("T18b toolOut: hook -> cache -> state.json category + residual reconciliation", () => {
  mod.onV2Context({
    sessionID: "ses_T18B",
    messages: [
      { role: "user", content: [
        { type: "tool-result", name: "webfetch", result: { type: "text", value: "w".repeat(400) } },
      ]},
    ],
    system: [{ type: "text", text: "sys" }],
    tools: {},
  });
  mod.writeStateFile("ses_T18B", "model-alpha", "test-provider", 1000, 900, 0);
  const e18 = read().ses_T18B;
  assert(e18 && e18.categories.toolOut === 100, `toolOut should persist as 100, got ${e18?.categories?.toolOut}`);
  const c = e18.categories;
  const sum = c.user + c.assistant + c.reasoning + c.toolArgs + (c.toolOut || 0) +
    (c.system || 0) + (c.toolSchemas || 0) + c.other;
  assert(sum === e18.input, `categories + other must reconcile to input (${sum} != ${e18.input})`);
});

check("T18c toolOut: legacy entry without the field normalises to 0", () => {
  const cur = read();
  cur.ses_T18C = {
    sessionID: "ses_T18C", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider", ctx: 100, input: 100,
    usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 1, assistant: 1, reasoning: 0, toolArgs: 1, system: null, toolSchemas: null, other: 97 },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur), "utf8");
  mod.writeStateFile("ses_T18C", "model-alpha", "test-provider", 100, 100, 0);
  const c2 = read().ses_T18C.categories;
  assert(c2.toolOut === 0, `legacy toolOut should normalise to 0, got ${c2.toolOut}`);
  assert(c2.other === 97, `other must stay the legacy residual, got ${c2.other}`);
});

// T19 - compaction staleness marker: a session.compacted write re-persists the
// PRE-compaction snapshot, so the entry must be flagged stale until a fresh
// breakdown (bd.capturedAt newer than the compaction) lands.
const busyWait = (ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) {} };

check("T19 compacted mark: stale until a fresh measurement lands", () => {
  const ctx = (txt) => ({
    sessionID: "ses_T19",
    messages: [{ role: "user", content: [{ type: "text", text: txt }] }],
    system: [],
    tools: {},
  });
  // Initial fresh measurement.
  mod.onV2Context(ctx("hello"));
  mod.writeStateFile("ses_T19", "model-alpha", "test-provider", 500, 500, 0);
  assert(read().ses_T19.compactStale === false, "fresh write is not stale");

  // Compaction write re-persists the stale snapshot -> flagged stale.
  busyWait(5);
  mod.writeStateFile("ses_T19", "model-alpha", "test-provider", 500, 500, 0, { compacted: true });
  const afterCompact = read().ses_T19;
  assert(afterCompact.compactStale === true, "compaction write must flag stale");
  assert(typeof afterCompact.compactedAt === "string", "compactedAt is stamped");

  // A later write from an instance WITHOUT a fresh breakdown keeps the mark.
  mod.writeStateFile("ses_T19", "model-alpha", "test-provider", 500, 500, 0);
  assert(read().ses_T19.compactStale === true, "non-measuring write keeps the mark");

  // A fresh context hook + write clears it.
  busyWait(5);
  mod.onV2Context(ctx("hello again"));
  busyWait(5);
  mod.writeStateFile("ses_T19", "model-alpha", "test-provider", 480, 480, 0);
  assert(read().ses_T19.compactStale === false, "fresh measurement clears the mark");
});

check("T19b compacted mark: stale even without a live breakdown (cross-instance)", () => {
  // A mirror instance with NO bd still re-persists pre-compaction numbers on
  // session.compacted - it must flag stale unconditionally (not fall back to a
  // missing prev verdict). ses_T19B never measured, so its bd is undefined.
  mod.writeStateFile("ses_T19B", "model-alpha", "test-provider", 300, 300, 0, { compacted: true });
  assert(read().ses_T19B.compactStale === true, "compaction write flags stale with no bd");
  // A later non-measuring write (still no bd) keeps the inherited mark.
  mod.writeStateFile("ses_T19B", "model-alpha", "test-provider", 300, 300, 0);
  assert(read().ses_T19B.compactStale === true, "no-bd non-measuring write keeps the mark");
});

const staleReport = await mod.collectSessionReport(mockCtx, "ses_T19B", read(), 0);
check("T19a stale flag reaches the report", () => {
  assert(staleReport.compactStale === true, JSON.stringify(staleReport.compactStale));
});

check("T20 toolOutByTool: hook estimator splits results per tool", () => {
  const parts = mod.estimateBreakdownFromContext({
    sessionID: "ses_T20",
    messages: [
      { role: "user", content: [
        { type: "tool-result", name: "webfetch", result: { type: "text", value: "w".repeat(40) } },
        { type: "tool-result", name: "read", result: { type: "text", value: "r".repeat(20) } },
        { type: "tool-result", name: "webfetch", result: { type: "text", value: "x".repeat(40) } },
      ]},
    ],
    system: [],
    tools: {},
  }, "ses_T20");
  assert(parts.toolOutChars === 25, `total toolOut 25, got ${parts.toolOutChars}`);
  assert(parts.toolOutByTool.webfetch === 20, `webfetch aggregates 20, got ${parts.toolOutByTool.webfetch}`);
  assert(parts.toolOutByTool.read === 5, `read 5, got ${parts.toolOutByTool.read}`);
});

check("T20a toolOutByTool: fallback splits persisted tool parts by name", () => {
  const parts = mod.estimateBreakdownFromClientMessages([
    { type: "assistant", content: [
      { type: "tool", name: "bash", state: { status: "completed", input: { cmd: "x" }, content: [{ type: "text", text: "o".repeat(40) }] } },
    ]},
  ]);
  assert(parts.toolOutByTool.bash === 10, `bash 40 chars -> 10 tokens, got ${parts.toolOutByTool.bash}`);
});

check("T20b toolOutByTool: sanitised + bounded (proto dropped, overflow bucketed)", () => {
  const dirty = JSON.parse('{"__proto__":5,"webfetch":10,"constructor":7,"read":4}');
  const cleanMap = mod.safeToolOutByTool(dirty);
  assert(cleanMap && cleanMap.webfetch === 10 && cleanMap.read === 4, "safe names kept");
  assert(!Object.prototype.hasOwnProperty.call(cleanMap, "__proto__"), "proto key dropped from own keys");
  assert(cleanMap["other tools"] === 12, `unsafe names folded into other tools, got ${cleanMap["other tools"]}`);
  // Bounding: 30 distinct safe names -> 24 kept + "other tools".
  const many = {};
  for (let i = 0; i < 30; i++) many[`t${i}`] = 1;
  const bounded = mod.safeToolOutByTool(many);
  assert(Object.keys(bounded).length === 25, `24 + overflow bucket, got ${Object.keys(bounded).length}`);
  assert(bounded["other tools"] === 6, "overflow summed into the bucket");
});

mod.onV2Context({
  sessionID: "ses_T20C",
  messages: [{ role: "user", content: [
    { type: "tool-result", name: "webfetch", result: { type: "text", value: "w".repeat(400) } },
    { type: "tool-result", name: "read", result: { type: "text", value: "r".repeat(40) } },
  ]}],
  system: [],
  tools: {},
});
mod.writeStateFile("ses_T20C", "model-alpha", "test-provider", 1000, 1000, 0);
// The Desktop RPC (and therefore the panel) reads the report, not state.json.
// Past deadline -> state.json only, no live RPC.
const t20cReport = await mod.collectSessionReport(mockCtx, "ses_T20C", read(), 0);
check("T20c toolOutByTool: persisted end-to-end and carried into the report", () => {
  const e = read().ses_T20C;
  assert(e.toolOutByTool && e.toolOutByTool.webfetch === 100, `webfetch 100 persisted, got ${e.toolOutByTool?.webfetch}`);
  assert(e.toolOutByTool.read === 10, "read 10 persisted");
  assert(t20cReport.toolOutByTool && t20cReport.toolOutByTool.webfetch === 100, "report carries the per-tool split");
  assert(t20cReport.toolOutByTool.read === 10, "report carries read too");
});

check("T21 shared category helpers: sum + residual (both record shapes)", () => {
  // nulls (hook-only system/schemas) count as 0; non-objects -> 0.
  assert(
    mod.sumCategories({ user: 10, assistant: 5, system: null, toolSchemas: null, other: 2 }) === 17,
    "sumCategories skips nulls",
  );
  assert(mod.sumCategories(null) === 0 && mod.sumCategories("x") === 0, "sumCategories(non-object) -> 0");
  // *Chars (cache record) and canonical (state entry) shapes normalise identically.
  const fromChars = mod.breakdownCategories(
    { userChars: 100, assistantChars: 40, toolOutChars: 10, systemChars: null },
    500,
  );
  const fromCanon = mod.breakdownCategories(
    { user: 100, assistant: 40, toolOut: 10, system: null },
    500,
  );
  assert(JSON.stringify(fromChars) === JSON.stringify(fromCanon), "both record shapes normalise identically");
  assert(fromChars.other === 350, `residual = 500 - 150, got ${fromChars.other}`);
  assert(mod.breakdownCategories({ user: 999 }, 10).other === 0, "residual clamps at 0");
});

check("T22 sanitizers + unicode densities (safeCell / isSafeSessionKey / estimateTokens)", () => {
  // safeCell: pipes escaped, backtick neutralised, controls/zero-width collapsed.
  assert(mod.safeCell("a|b") === "a\\|b", `pipe escaped, got ${JSON.stringify(mod.safeCell("a|b"))}`);
  assert(mod.safeCell("a\\b") === "a\\\\b", "backslash doubled");
  assert(mod.safeCell("x`y") === "x'y", "backtick neutralised");
  assert(!/[\u0000-\u001f]/.test(mod.safeCell("a\tb\nc")), "controls collapsed");
  assert(mod.safeCell("\u200bhi") === "hi", "zero-width dropped");
  // Truncation is code-point safe and happens BEFORE escaping: 200 source
  // codepoints -> 63 retained + ellipsis = exactly 64 (no escapes here).
  const capped = mod.safeCell("z".repeat(200));
  assert(capped.length === 64 && capped.endsWith("\u2026"), `cap = 64 chars + ellipsis, got ${capped.length}`);
  // Escape ORDER: `\` first, then `|` - a crafted `a\|b` must not leave a live pipe.
  assert(
    mod.safeCell("a\\|b") === "a" + "\\".repeat(3) + "|" + "b",
    `backslash escaped before pipe, got ${JSON.stringify(mod.safeCell("a\\|b"))}`,
  );
  // isSafeSessionKey: prototype vectors rejected, normal ids accepted.
  assert(
    !mod.isSafeSessionKey("__proto__") &&
      !mod.isSafeSessionKey("constructor") &&
      !mod.isSafeSessionKey("prototype"),
    "prototype vectors rejected",
  );
  assert(!mod.isSafeSessionKey("") && !mod.isSafeSessionKey(42), "empty/non-string rejected");
  assert(mod.isSafeSessionKey("ses_abc"), "normal id accepted");
  // estimateTokens densities: latin /4, cyrillic /2.5, CJK /1.5.
  assert(mod.estimateTokens("a".repeat(40)) === 10, "latin 40 -> 10");
  assert(mod.estimateTokens("\u0430".repeat(25)) === 10, "cyrillic 25 -> 10");
  assert(mod.estimateTokens("\u4e2d".repeat(15)) === 10, "CJK 15 -> 10");
  assert(mod.estimateTokens("") === 0 && mod.estimateTokens(null) === 0, "empty/null -> 0");
});

// T23 - provider-reported prompt cache (EXACT; a subset of input, never a
// category, inherited by mirror writes so a non-measuring write cannot drop it).
check("T23 prompt cache: persisted, inherited, never a category", () => {
  mod.writeStateFile("ses_T23", "model-alpha", "test-provider", 1000, 1000, 0, { cacheRead: 600, cacheWrite: 200 });
  const e = read().ses_T23;
  assert(e.cacheRead === 600 && e.cacheWrite === 200, `cache persisted, got ${e.cacheRead}/${e.cacheWrite}`);
  // A later mirror write without fresh figures must NOT drop them.
  mod.writeStateFile("ses_T23", "model-alpha", "test-provider", 1000, 1000, 0);
  assert(read().ses_T23.cacheRead === 600, "cache inherited by a non-measuring write");
  // A session that never reported cache stays null (not a misleading 0).
  mod.writeStateFile("ses_T23N", "model-alpha", "test-provider", 100, 100, 0);
  assert(read().ses_T23N.cacheRead === null && read().ses_T23N.cacheWrite === null, "absent cache -> null");
  // Cache is a SUBSET of input: it must not enter the category sum.
  const c = read().ses_T23.categories;
  const sum = c.user + c.assistant + c.reasoning + c.toolArgs + (c.toolOut || 0) + (c.system || 0) + (c.toolSchemas || 0) + c.other;
  assert(sum === read().ses_T23.input, `cache must not enter the category sum (${sum})`);
});

const repT23 = await mod.collectSessionReport(mockCtx, "ses_T23", read(), Date.now() + 2000);
check("T23a prompt cache: surfaced in the report", () => {
  assert(mod.lastKnownCacheRead("ses_none") === null, "accessor -> null when unknown");
  assert(repT23.cacheRead === 600 && repT23.cacheWrite === 200, `report carries cache, got ${repT23.cacheRead}/${repT23.cacheWrite}`);
});

check("T23b prompt cache: non-finite / absurd provider values are dropped", () => {
  assert(mod.safeSaneOrNull(600) === 600 && mod.safeSaneOrNull(0) === 0, "valid kept");
  assert(
    mod.safeSaneOrNull(NaN) === null && mod.safeSaneOrNull(-1) === null && mod.safeSaneOrNull(1e15) === null,
    "NaN/negative/absurd -> null",
  );
  mod.writeStateFile("ses_T23S", "model-alpha", "test-provider", 100, 100, 0, { cacheRead: NaN, cacheWrite: -5 });
  assert(read().ses_T23S.cacheRead === null && read().ses_T23S.cacheWrite === null, "poisoned cache -> null");
});

// T73 (B21, 2.0.6) - cache hit-rate = read / input over the FULL prompt. The
// WIRE `tokens` shape (2.4.5 TokenUsage.Info) carries a NON-CACHED input; the
// plugin normalises it to the full prompt (wire input + cacheRead + cacheWrite)
// at the step.ended ingestion point, so plain read/input is the correct rate
// and the double-counting variants ("read / (input + read + write)" /
// "read / (read + input)") would understate it.
check("T73 cacheHitRate: read/input, clamps and n/a edges", () => {
  assert(typeof mod.cacheHitRate === "function" && typeof mod.cacheHitRateLabel === "function", "helpers exported");
  // Subset semantics: 90k cached of a 100k prompt is 90%, not 47%.
  assert(Math.abs(mod.cacheHitRate(90000, 0, 100000) - 0.9) < 1e-9, "read/input on the full prompt");
  assert(Math.abs(mod.cacheHitRate(600, 200, 1000) - 0.6) < 1e-9, "read+write both present");
  // Provider reporting MORE cache than input (contract violation): the
  // denominator grows to the cache sum and the ratio clamps to [0,1].
  assert(mod.cacheHitRate(1000, 0, 500) === 1, "ratio clamped to 1");
  assert(Math.abs(mod.cacheHitRate(30000, 25000, 40000) - 30000 / 55000) < 1e-9, "denominator grows to the cache sum");
  // No cache figures at all -> null (the caller renders n/a, never 0%).
  assert(mod.cacheHitRate(null, null, 1000) === null, "no cache figures -> null");
  // Nothing measured (input unknown/0) -> null: no fabricated percentage.
  assert(mod.cacheHitRate(50, null, 0) === null && mod.cacheHitRate(50, null, null) === null, "unknown input -> null");
  // A write-only provider (reads always 0) is a valid 0, not n/a.
  assert(mod.cacheHitRate(null, 200, 1000) === 0, "write-only provider -> 0");
  // Label: whole percent, null -> n/a (the /cx text and the TUI panel share it).
  assert(mod.cacheHitRateLabel(0.916) === "92%" && mod.cacheHitRateLabel(null) === "n/a", "label formatter");
});

// T73a (B21) - the session report carries cacheHit computed from the SAME trio
// it reports (live lastKnown* first, then the persisted entry). ses_T23 was
// written by T23 with input=1000, cacheRead=600, cacheWrite=200 and this
// process has no live figures for it, so this IS the persisted-fallback path.
// A session with cache figures but NO measured input stays null (computed
// top-level: check() callbacks are synchronous).
mod.writeStateFile("ses_T73X", "model-alpha", "test-provider", 0, 0, 0, { cacheRead: 100, cacheWrite: 0 });
const repT73X = await mod.collectSessionReport(mockCtx, "ses_T73X", read(), Date.now() + 2000);
// Round-2 review nit: the NEGATIVE side of the same-measurement gate in the
// /cx report path. The persisted pair belongs to an OLDER request (its
// cacheInput=1000) while the entry's displayed input is 1500 -> the rate must
// stay null (the raw figures still report; the stale percentage must not).
mod.writeStateFile("ses_T73Y", "model-alpha", "test-provider", 1500, 1500, 0, {
  cacheRead: 600,
  cacheWrite: 200,
  cacheInput: 1000,
});
const repT73Y = await mod.collectSessionReport(mockCtx, "ses_T73Y", read(), Date.now() + 2000);
check("T73a cache hit-rate: report field, persisted fallback denominator", () => {
  assert(Math.abs(repT23.cacheHit - 0.6) < 1e-9, `report cacheHit from entry trio, got ${repT23.cacheHit}`);
  assert(repT23.inputTokens === 1000, "denominator mirrors the report's own inputTokens");
  assert(repT73X.cacheHit === null, `no measured input -> null, got ${repT73X.cacheHit}`);
  assert(
    repT73Y.cacheHit === null,
    `pair from an older request (cacheInput 1000 vs input 1500) -> null, got ${repT73Y.cacheHit}`,
  );
});

// T73b (B21) - the /cx text line renders the hit rate from the live trio and
// keeps the n/a branch for providers that never reported cache. The maps come
// straight from lib/cache.js (the SAME module instance v2.js and index.js
// import), because index.js does not re-export the read/write maps.
const v2ModT73 = await import(pathToFileURL(join(repoRoot, "lib", "v2.js")).href);
const cacheModT73 = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);
check("T73b buildLiveLinesV2: hit in the cache line, n/a branch intact", () => {
  cacheModT73.lastKnownInputCache.set("ses_T73L", 1000);
  cacheModT73.lastKnownCtxCache.set("ses_T73L", 1000);
  cacheModT73.lastKnownCacheReadCache.set("ses_T73L", 600);
  cacheModT73.lastKnownCacheWriteCache.set("ses_T73L", 200);
  // The pair's own full-prompt figure (moved together with the pair) — the
  // same-measurement gate requires it to equal the displayed input.
  cacheModT73.lastKnownCacheInputCache.set("ses_T73L", 1000);
  try {
    const lines = v2ModT73.buildLiveLinesV2("ses_T73L", "model-alpha", "test-provider", 1000, 1000, 0);
    const cacheLine = lines.find((l) => l.includes("prompt cache"));
    assert(!!cacheLine && cacheLine.includes("hit 60%"), `hit rendered, got: ${cacheLine}`);
    assert(cacheLine.includes("provider-reported"), "provenance tail kept");
    // A NEWER input the pair was NOT measured against (the provider went
    // silent after a cache-reporting request) keeps the rate at n/a — the
    // figures still print, the stale percentage must not.
    cacheModT73.lastKnownInputCache.set("ses_T73L", 1500);
    const stale = v2ModT73
      .buildLiveLinesV2("ses_T73L", "model-alpha", "test-provider", 1500, 1500, 0)
      .find((l) => l.includes("prompt cache"));
    assert(
      !!stale && stale.includes("read=600") && stale.includes("hit n/a"),
      `stale pair renders n/a, got: ${stale}`,
    );
    // No cache figures -> the n/a branch survives unchanged.
    cacheModT73.lastKnownInputCache.set("ses_T73N", 1000);
    cacheModT73.lastKnownCtxCache.set("ses_T73N", 1000);
    const lines2 = v2ModT73.buildLiveLinesV2("ses_T73N", "model-alpha", "test-provider", 1000, 1000, 0);
    assert(lines2.some((l) => l.includes("prompt cache n/a")), "n/a branch kept");
    // B21 persisted fallback: with NO live cache figures the line borrows the
    // trio from the shared state.json (the /cx report contract). ses_T73F is
    // written here as a hook-measured entry with a cache trio; the build below
    // has no live figures for it (0 counters), so the snapshot must fill both
    // the line and the hit-rate denominator (600 / 1000 = 60%).
    cacheModT73.breakdownCache.set("ses_T73F", {
      userChars: 100,
      assistantChars: 100,
      reasoningChars: 0,
      toolArgsChars: 0,
      toolOutChars: 0,
      toolOutByTool: {},
      systemChars: 100,
      toolSchemasChars: 50,
      reclaim: null,
      capturedAt: Date.now(),
      source: "context-hook",
    });
    mod.writeStateFile("ses_T73F", "model-alpha", "test-provider", 1000, 1000, 0, {
      cacheRead: 600,
      cacheWrite: 200,
    });
    cacheModT73.breakdownCache.delete("ses_T73F");
    const fb = v2ModT73
      .buildLiveLinesV2("ses_T73F", "model-alpha", "test-provider", 0, 0, 0)
      .find((l) => l.includes("prompt cache"));
    assert(!!fb && fb.includes("hit 60%"), `persisted trio fallback, got: ${fb}`);
    // Same persisted trio, but a caller that passes BORROWED counters (the
    // compaction hook re-printing the persisted measurement in a fresh
    // process): the args look non-zero, yet the input itself came from the
    // snapshot, so the pair and the denominator still describe ONE measurement
    // and the fallback must fire (a too-strict counter gate printed n/a here).
    const borrowed = v2ModT73
      .buildLiveLinesV2("ses_T73F", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("prompt cache"));
    assert(
      !!borrowed && borrowed.includes("hit 60%"),
      `borrowed-counters build keeps the persisted trio, got: ${borrowed}`,
    );
  } finally {
    for (const sid of ["ses_T73L", "ses_T73N"]) {
      cacheModT73.lastKnownInputCache.delete(sid);
      cacheModT73.lastKnownCtxCache.delete(sid);
      cacheModT73.lastKnownCacheReadCache.delete(sid);
      cacheModT73.lastKnownCacheWriteCache.delete(sid);
      cacheModT73.lastKnownCacheInputCache.delete(sid);
    }
  }
});

// T73c (B21, 2.0.6 review) - the step.ended caller passes THIS step's cache
// figures explicitly, so a provider that went silent on one step prints n/a
// instead of re-using the previous step's pair against the new input. The
// summary callers (no stepCache) keep the last-known figures by contract.
check("T73c buildLiveLinesV2: stepCache scopes the cache line to the current step", () => {
  cacheModT73.lastKnownInputCache.set("ses_T73M", 1000);
  cacheModT73.lastKnownCtxCache.set("ses_T73M", 1000);
  // Previous step's figures linger in the per-session maps (only non-null
  // figures are recorded, so a silent step leaves them stale).
  cacheModT73.lastKnownCacheReadCache.set("ses_T73M", 600);
  cacheModT73.lastKnownCacheWriteCache.set("ses_T73M", 200);
  cacheModT73.lastKnownCacheInputCache.set("ses_T73M", 1000);
  try {
    // A summary build (no stepCache) keeps the last-known pair: 600/1000.
    const summary = v2ModT73
      .buildLiveLinesV2("ses_T73M", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("prompt cache"));
    assert(!!summary && summary.includes("hit 60%"), `summary keeps last-known, got: ${summary}`);
    // The step build with THIS step's figures absent must print n/a - mixing
    // the stale pair with the new input is exactly the regression this pins.
    const silent = v2ModT73
      .buildLiveLinesV2(
        "ses_T73M",
        "model-alpha",
        "test-provider",
        1000,
        1000,
        0,
        undefined,
        { read: null, write: null },
      )
      .find((l) => l.includes("prompt cache"));
    assert(!!silent && silent.includes("prompt cache n/a"), `silent step prints n/a, got: ${silent}`);
    // A step WITH figures uses exactly those, not the map's stale pair.
    const stepped = v2ModT73
      .buildLiveLinesV2(
        "ses_T73M",
        "model-alpha",
        "test-provider",
        1000,
        1000,
        0,
        undefined,
        { read: 300, write: 100 },
      )
      .find((l) => l.includes("prompt cache"));
    assert(
      !!stepped &&
        stepped.includes("read=300") &&
        stepped.includes("write=100") &&
        stepped.includes("hit 30%"),
      `step figures win over the map, got: ${stepped}`,
    );
    // T73d (B21 review): a BORROWED snapshot (the header's input is the
    // entry's) renders the SNAPSHOT's own pair even when a live stepCache is
    // present — pairing this step's figures with a borrowed input would mix
    // two requests. ses_T73B2: hook-measured entry (the breakdownCache seeding
    // is what stamps the entry's hook provenance), input 2000, trio 1000/500
    // (cacheInput stamped = 2000 by the writer); the build is called with a
    // foreign input 3000 and a fresh step pair 300/0.
    cacheModT73.breakdownCache.set("ses_T73B2", {
      userChars: 100,
      assistantChars: 100,
      reasoningChars: 0,
      toolArgsChars: 0,
      toolOutChars: 0,
      toolOutByTool: {},
      systemChars: 100,
      toolSchemasChars: 50,
      reclaim: null,
      capturedAt: Date.now(),
      source: "context-hook",
    });
    mod.writeStateFile("ses_T73B2", "model-alpha", "test-provider", 2000, 2000, 0, {
      cacheRead: 1000,
      cacheWrite: 500,
    });
    cacheModT73.breakdownCache.delete("ses_T73B2");
    const borrowed2 = v2ModT73
      .buildLiveLinesV2(
        "ses_T73B2",
        "model-alpha",
        "test-provider",
        3000,
        3000,
        0,
        undefined,
        { read: 300, write: 0 },
      )
      .find((l) => l.includes("prompt cache"));
    assert(
      !!borrowed2 &&
        borrowed2.includes("read=1.0k") &&
        borrowed2.includes("write=500") &&
        borrowed2.includes("hit 50%"),
      `borrowed snapshot keeps its own pair, got: ${borrowed2}`,
    );
    assert(!borrowed2.includes("hit 10%"), "no mixed read/new-input rate");
    assert(!borrowed2.includes("read=300"), "no mixed step figures either");
  } finally {
    cacheModT73.lastKnownInputCache.delete("ses_T73M");
    cacheModT73.lastKnownCtxCache.delete("ses_T73M");
    cacheModT73.lastKnownCacheReadCache.delete("ses_T73M");
    cacheModT73.lastKnownCacheWriteCache.delete("ses_T73M");
    cacheModT73.lastKnownCacheInputCache.delete("ses_T73M");
    cacheModT73.breakdownCache.delete("ses_T73B2");
  }
});

// T74 (B25, 2.0.6) - calibration: does the PRINTED table (every category line
// INCLUDING the residual `other`) add up to the provider-exact PROMPT figure
// (effInput)? The live-shape breakdown carries NO otherChars - the residual is
// re-derived from input - so a live measurement prints (ok) BY CONSTRUCTION,
// even when the ctx headline differs from the input (the headline may include
// response tokens; calibrating against it would print a constant -output%
// nobody can act on). The exact figure is the usage input, so a drift means a
// real internal disagreement: a stale snapshot whose persisted residual
// belongs to another input, or a mis-summing fallback. Hidden without a
// breakdown (never a fabricated calibration).
check("T74 buildLiveLinesV2: calibration table vs exact (ok / drift / hidden)", () => {
  const liveShape = () => ({
    model: "model-alpha",
    userChars: 400,
    assistantChars: 300,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    systemChars: 250,
    toolSchemasChars: null,
    capturedAt: new Date().toISOString(),
    source: "context-hook",
  });
  cacheModT73.breakdownCache.set("ses_T74", liveShape());
  cacheModT73.breakdownCache.set("ses_T74X", liveShape());
  // Snapshot shapes: the hook persisted its OWN residual. otherChars 50
  // belongs to THIS input (950 + 50 = 1000 -> ok); 150 belongs to another
  // request (950 + 150 = 1100 vs exact 1000 -> a +10% drift).
  cacheModT73.breakdownCache.set("ses_T74S", { ...liveShape(), otherChars: 50 });
  cacheModT73.breakdownCache.set("ses_T74D", { ...liveShape(), otherChars: 150 });
  try {
    const ok = v2ModT73
      .buildLiveLinesV2("ses_T74", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("calibration"));
    assert(!!ok, "calibration present with a breakdown");
    assert(ok.includes("table=1.0k") && ok.includes("exact=1.0k"), `table adds up: ${ok}`);
    assert(ok.includes("(ok)"), `live measurement prints (ok), got: ${ok}`);
    // The ctx headline (1100 - e.g. a total that includes output tokens) must
    // NOT move the calibration: its exact figure is the usage input.
    const ctxIgnore = v2ModT73
      .buildLiveLinesV2("ses_T74X", "model-alpha", "test-provider", 1000, 1100, 0)
      .find((l) => l.includes("calibration"));
    assert(!!ctxIgnore && ctxIgnore.includes("(ok)"), `headline ctx must not shift the calibration: ${ctxIgnore}`);
    // A consistent persisted residual counts once (950 + 50 = 1000 -> ok).
    const snap = v2ModT73
      .buildLiveLinesV2("ses_T74S", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("calibration"));
    assert(!!snap && snap.includes("(ok)"), `consistent snapshot residual: ${snap}`);
    // A stale/mismatched persisted residual (another request's other) shows as
    // a signed one-decimal drift against THIS input.
    const drift = v2ModT73
      .buildLiveLinesV2("ses_T74D", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("calibration"));
    assert(
      drift.includes("table=1.1k") && drift.includes("exact=1.0k"),
      `drift numbers: ${drift}`,
    );
    assert(drift.includes("(table +10.0%)"), `signed drift: ${drift}`);
    // No breakdown -> the line is hidden entirely.
    const none = v2ModT73.buildLiveLinesV2("ses_T74N", "model-alpha", "test-provider", 1000, 1000, 0);
    assert(!none.some((l) => l.includes("calibration")), "no breakdown -> no calibration line");
  } finally {
    for (const sid of ["ses_T74", "ses_T74X", "ses_T74S", "ses_T74D"]) {
      cacheModT73.breakdownCache.delete(sid);
    }
  }
});

// T75 (B24, 2.0.6) - the copyable host deep link for the root session
// (cross-server navigation that ctx.tabs.open cannot do).
check("T75 buildLiveLinesV2: opencode://session/<id> link line", () => {
  const lines = v2ModT73.buildLiveLinesV2("ses_T75", "model-alpha", "test-provider", 100, 100, 0);
  const link = lines.find((l) => l.includes("opencode://session/ses_T75"));
  assert(!!link && link.trimStart().startsWith("open"), `deep link line: ${link}`);
});

// T76 (2.0.6 host alignment) - the WIRE `tokens` shape (TokenUsage.Info on
// session.step.ended, verified against the released 2.4.5 binary) carries a
// NON-CACHED `input` and no `total`; the plugin normalises to the FULL prompt
// (input + cache read + write) at the step.ended ingestion point and its
// window-usage fallback (tokenCountOf) includes `reasoning` (the same sum the
// host's own usage displays compute). Pins the normalisation ARITHMETIC; the
// wire SHAPE itself is pinned by drift-watch + e2e Check B against the
// released host, not by these pure-function sums.
const cacheModT76 = await import(
  pathToFileURL(join(repoRoot, "lib", "cache.js")).href
);
const estModT76 = await import(
  pathToFileURL(join(repoRoot, "lib", "estimate.js")).href
);
check("T76 promptTotalOf + tokenCountOf: wire->full prompt normalisation", () => {
  // Full prompt = non-cached input + cache read + write (the B21 denominator).
  assert(
    cacheModT76.promptTotalOf(1000, 600, 200) === 1800,
    "input + read + write",
  );
  // A provider with no cache figures makes the wire input the full prompt.
  assert(
    cacheModT76.promptTotalOf(1000, null, null) === 1000,
    "no cache figures -> wire input alone",
  );
  assert(
    cacheModT76.promptTotalOf(0, 500, 0) === 500 && cacheModT76.promptTotalOf(null, null, null) === 0,
    "absent/zero-safe",
  );
  // Window usage: 2.4.5 wire has no `total`, the fallback sum includes
  // reasoning (the wire `output` is visible output only).
  assert(
    estModT76.tokenCountOf({ input: 100, output: 50, reasoning: 70, cache: { read: 200, write: 25 } }) === 445,
    "input + output + reasoning + read + write",
  );
  // Legacy shapes keep working (nested cache, flat cache fields, total wins).
  assert(
    estModT76.tokenCountOf({ total: 999, input: 1 }) === 999,
    "legacy total still wins",
  );
  assert(
    estModT76.tokenCountOf({ input: 10, output: 5, cacheRead: 20, cacheWrite: 5 }) === 40,
    "flat cache fallbacks",
  );
});

// T76b (2.0.6 review) - the CONTRACT side T76 cannot see: a synthetic
// session.step.ended payload in the exact 2.4.5 wire shape, pushed through the
// exported pure ingestion (the same function the live event handler calls).
// Asserts the wire/non-cached input is normalised to the full prompt, the
// sanitised pair survives, and the window-usage sum includes reasoning.
const v2ModT76 = await import(pathToFileURL(join(repoRoot, "lib", "v2.js")).href);
check("T76b ingestStepTokens: 2.4.5 wire shape -> full prompt figures", () => {
  const s = v2ModT76.ingestStepTokens({
    sessionID: "ses_T76b",
    tokens: { input: 1000, output: 120, reasoning: 70, cache: { read: 600, write: 200 } },
  });
  assert(s.wireInput === 1000, `raw wire input kept for the processed metric: ${s.wireInput}`);
  assert(s.fullInput === 1800, `full prompt = wire input + read + write: ${s.fullInput}`);
  assert(s.ctx === 1000 + 120 + 70 + 600 + 200, `window usage includes reasoning: ${s.ctx}`);
  assert(s.cacheRead === 600 && s.cacheWrite === 200, "sanitised pair survives");
  assert(s.output === 120 && s.reasoning === 70, "output/reasoning passthrough");
  // A provider that reports nothing cache-shaped: the wire input IS the full
  // prompt (and no pair -> the hit rate stays n/a downstream).
  const bare = v2ModT76.ingestStepTokens({
    sessionID: "ses_T76b",
    tokens: { input: 1000, output: 10 },
  });
  assert(bare.fullInput === 1000 && bare.cacheRead === null && bare.cacheWrite === null, "no cache figures -> full prompt = wire input, pair null");
  // Garbage in the cache fields never reaches a denominator/percentage.
  const junk = v2ModT76.ingestStepTokens({
    sessionID: "ses_T76b",
    tokens: { input: 500, output: 10, cache: { read: NaN, write: -5 } },
  });
  assert(junk.cacheRead === null && junk.cacheWrite === null && junk.fullInput === 500, `NaN/negative cache sanitised: ${JSON.stringify(junk)}`);
});

// T77 (B28, 2.0.7) - stable name->color hashing for the Desktop panel: the
// same agent/model name always renders the same color (deterministic FNV-1a +
// golden angle, NO stored state), agent and model hash in separate salted
// spaces and render in different s/l bands, and missing names get a neutral
// gray. Pins the exact vectors so an accidental algorithm change (a new salt,
// a different angle) fails loudly instead of silently recoloring every user's
// panel after an upgrade.
const ncModT77 = await import(
  pathToFileURL(join(repoRoot, "lib", "name-color.js")).href
);
check("T77 nameColorCss: deterministic per (name, kind), separated spaces", () => {
  // Determinism: same inputs, same css - across calls and after a cache clear.
  const first = ncModT77.nameColorCss("build", "agent");
  assert(first === ncModT77.nameColorCss("build", "agent"), "repeat call is stable");
  ncModT77.clearNameColorCacheForTests();
  assert(ncModT77.nameColorCss("build", "agent") === first, "recomputed after a cache clear is identical");
  // Pinned vectors (FNV-1a + golden angle + kind bands): a silent algorithm
  // change would recolor every name in every user's panel. Hue is pinned
  // exactly; the band's saturation is pinned (the "agents saturated / models
  // muted" contract) but lightness is matched with a regex, so a pure
  // contrast tweak of the bands must not break the algorithmic pin.
  assert(Math.abs(ncModT77.nameHue("build", "agent") - 41.256) < 0.001, `agent hue pinned, got ${ncModT77.nameHue("build", "agent")}`);
  assert(Math.abs(ncModT77.nameHue("build", "model") - 136.536) < 0.001, `model hue pinned, got ${ncModT77.nameHue("build", "model")}`);
  assert(/^hsl\(41\.3, 68%, \d+(?:\.\d+)?%\)$/.test(first), `agent css pin (hue + s), got ${first}`);
  const modelCss = ncModT77.nameColorCss("build", "model");
  assert(/^hsl\(136\.5, 45%, \d+(?:\.\d+)?%\)$/.test(modelCss), `model css pin (hue + s), got ${modelCss}`);
  // Separate hash spaces: an agent and a model sharing a name never share a
  // hue (the kind is part of the hashed string).
  assert(ncModT77.nameHue("build", "agent") !== ncModT77.nameHue("build", "model"), "kinds never collide on one name");
  // Hue is always a valid degree.
  const h = ncModT77.nameHue("some-agent", "agent");
  assert(h >= 0 && h < 360 && Number.isFinite(h), `hue in [0,360): ${h}`);
  // Missing names -> neutral gray in the kind's own lightness band (an
  // unnamed row must not inherit a hue a real name could also carry).
  // nameHue() itself must return null (not a valid-looking hue) for them.
  assert(ncModT77.nameHue("", "agent") === null && ncModT77.nameHue(undefined, "model") === null, "nameHue: missing name -> null");
  assert(/^hsl\(0, 0%, \d+(?:\.\d+)?%\)$/.test(ncModT77.nameColorCss(undefined, "agent")), `undefined agent -> gray, got ${ncModT77.nameColorCss(undefined, "agent")}`);
  assert(/^hsl\(0, 0%, \d+(?:\.\d+)?%\)$/.test(ncModT77.nameColorCss("", "model")), `empty model -> gray, got ${ncModT77.nameColorCss("", "model")}`);
  assert(ncModT77.nameColorCss(null, "agent") === ncModT77.nameColorCss(undefined, "agent"), "null and undefined agree");
  // An unknown kind falls back to the agent's s/l BAND (never crashes the
  // panel render; callers pass literals today). The hue is still derived from
  // the kind string it was given - the fallback is about the band, not about
  // pretending the kind was "agent".
  const unknown = ncModT77.nameColorCss("build", "zzz");
  assert(/^hsl\([\d.]+, 68%, \d+(?:\.\d+)?%\)$/.test(unknown), `unknown kind -> agent band (s=68), got ${unknown}`);
  assert(unknown !== first, "unknown kind keeps its own hue inside the agent band");
  // Spread: 40 arbitrary names must not clump - at least 10 distinct 15-degree
  // buckets (measured: 15). Deterministic given the fixed name list.
  const buckets = new Set();
  for (let i = 0; i < 40; i++) buckets.add(Math.floor(ncModT77.nameHue(`e${i}`, "agent") / 15));
  assert(buckets.size >= 10, `hue spread across 40 names: ${buckets.size} buckets`);
});

// T78 (B29, 2.0.7) - fixed per-category palette for the Desktop panel: one
// category = one color everywhere (root table, subagent chips, family line).
// The set is closed, so unlike T77 there is no hash - the palette is
// hand-picked, and the pins below protect the exact chosen values: a tweak
// here is a conscious re-color of every user's panel and should fail loudly
// (this pin is intentionally stricter than T77's hue-only pin - there is no
// algorithm to protect separately, the values ARE the design).
const ccModT78 = await import(
  pathToFileURL(join(repoRoot, "lib", "category-color.js")).href
);
check("T78 categoryColorCss: palette pinned, hues spaced, gray fallback", () => {
  const CATS = ["system", "toolSchemas", "user", "assistant", "reasoning", "toolArgs", "toolOut", "media", "other"];
  const PINNED = {
    user: "hsl(210, 60%, 62%)",
    assistant: "hsl(140, 50%, 60%)",
    reasoning: "hsl(275, 50%, 64%)",
    toolArgs: "hsl(25, 65%, 58%)",
    toolOut: "hsl(175, 50%, 60%)",
    system: "hsl(330, 45%, 62%)",
    toolSchemas: "hsl(90, 40%, 62%)",
    media: "hsl(240, 55%, 66%)",
    other: "hsl(0, 0%, 58%)",
  };
  const css = {};
  for (const c of CATS) {
    css[c] = ccModT78.categoryColorCss(c);
    assert(css[c] === PINNED[c], `${c} pinned, got ${css[c]}`);
  }
  // Nine categories -> nine distinct colors (no accidental collision).
  assert(new Set(Object.values(css)).size === 9, `9 distinct palette colors, got ${new Set(Object.values(css)).size}`);
  // The seven chromatic hues stay >= 30 degrees apart (wrap-aware), so the
  // palette never asks the eye to separate neighbors a hash could have picked.
  // Hue is parsed from the MODULE's css values (not from the PINNED table):
  // the check must guard the palette itself, not a second copy of it.
  const hueOf = (c) => {
    const m = css[c].match(/^hsl\((\d+(?:\.\d+)?), /);
    if (!m) throw new Error(`unparseable css for ${c}: ${css[c]}`);
    return parseFloat(m[1]);
  };
  const chroma = CATS.filter((c) => c !== "other");
  for (let i = 0; i < chroma.length; i++) {
    for (let j = i + 1; j < chroma.length; j++) {
      const d = Math.abs(hueOf(chroma[i]) - hueOf(chroma[j]));
      const dist = Math.min(d, 360 - d);
      assert(dist >= 30, `hue gap ${chroma[i]}/${chroma[j]} = ${dist} < 30`);
    }
  }
  // Unknown/missing keys degrade to the neutral gray of `other` - a future
  // host category must render readable, never a wrong hue.
  assert(ccModT78.categoryColorCss("nope") === PINNED.other, "unknown -> other gray");
  assert(ccModT78.categoryColorCss(undefined) === PINNED.other, "undefined -> other gray");
  assert(/^hsl\(0, 0%, \d+(?:\.\d+)?%\)$/.test(ccModT78.categoryColorCss(null)), `null -> gray, got ${ccModT78.categoryColorCss(null)}`);
  // Determinism holds across a cache clear (T77's re-determinism contract).
  const first = ccModT78.categoryColorCss("user");
  ccModT78.clearCategoryColorCacheForTests();
  assert(ccModT78.categoryColorCss("user") === first, "stable after cache clear");
});

// T79 (B27, 2.0.7) - donut segment math behind the Desktop context rings: the
// ring is a picture of the SAME nine category numbers the table shows, so
// the math must be a lossless, order-stable, gap-aware turn-to-fractions
// mapping with honest edges (no data -> no segments; a lone category owns the
// full circle with NO gap - a gap on a single full ring reads as a bug).
const dmModT79 = await import(pathToFileURL(join(repoRoot, "lib", "donut.js")).href);
check("T79 buildDonutSegments: fractions, order, gap edges, hostile input", () => {

  // Fractions follow the input order and sum to exactly 1 (last end == 1).
  const segs = dmModT79.buildDonutSegments([
    { key: "user", value: 50 },
    { key: "assistant", value: 30 },
    { key: "reasoning", value: 20 },
  ]);
  assert(segs.length === 3, `3 segments, got ${segs.length}`);
  assert(
    segs.map((s) => s.key).join(",") === "user,assistant,reasoning",
    "input order preserved",
  );
  const fracs = segs.map((s) => s.frac);
  assert(
    Math.abs(fracs[0] - 0.5) < 1e-12 && Math.abs(fracs[1] - 0.3) < 1e-12 && Math.abs(fracs[2] - 0.2) < 1e-12,
    `fractions 0.5/0.3/0.2, got ${fracs.join("/")}`,
  );
  const last = segs[segs.length - 1];
  assert(Math.abs(last.start + last.frac - 1) < 1e-12, "arcs tile the full ring");
  // Gaps: n-1 boundaries, each arc shrinks by the gap; arcs never overlap and
  // never go negative even for slivers.
  const withGap = dmModT79.buildDonutSegments([
    { key: "a", value: 1 },
    { key: "b", value: 1 },
    { key: "c", value: 1 },
    { key: "d", value: 1 },
  ]);
  assert(withGap.every((s) => s.arc >= 0 && s.arc <= s.frac), "arc in [0, frac]");
  const gap = withGap[0].frac - withGap[0].arc;
  assert(gap > 0 && Math.abs(gap - 0.015) < 1e-12, `default gap 0.015, got ${gap}`);
  // A lone segment owns the FULL circle with no gap.
  const lone = dmModT79.buildDonutSegments([{ key: "user", value: 999 }]);
  assert(lone.length === 1 && lone[0].frac === 1 && lone[0].arc === 1, "single category = full ring, no gap");
  // Hostile values (NaN, negative, zero, missing key) are dropped, not clamped
  // into fake arcs; nothing measurable -> NO segments at all.
  const hostile = dmModT79.buildDonutSegments([
    { key: "user", value: Number.NaN },
    { key: "assistant", value: -5 },
    { key: "reasoning", value: 0 },
    { key: "toolArgs", value: 40 },
  ]);
  assert(hostile.length === 1 && hostile[0].key === "toolArgs" && hostile[0].frac === 1, "only the measurable value survives");
  assert(dmModT79.buildDonutSegments([{ key: "user", value: 0 }]).length === 0, "all-zero -> no segments");
  assert(dmModT79.buildDonutSegments([]).length === 0, "empty input -> no segments");
  assert(dmModT79.buildDonutSegments("nope").length === 0, "non-array -> no segments");
  assert(dmModT79.buildDonutSegments(null).length === 0, "null -> no segments");
  // The gap never eats the ring: with the default gap, n arcs + n gaps <= 1.
  const eight = dmModT79.buildDonutSegments(
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((k) => ({ key: k, value: 1 })),
  );
  const totalArc = eight.reduce((acc, s) => acc + s.arc, 0) + eight.length * (eight[0].frac - eight[0].arc);
  assert(Math.abs(totalArc - 1) < 1e-9, `arcs + gaps tile the ring, got ${totalArc}`);
  // An oversized gapFrac is clamped so 8 gaps can never exceed the ring.
  const bigGap = dmModT79.buildDonutSegments(
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((k) => ({ key: k, value: 1 })),
    { gapFrac: 0.4 },
  );
  assert(bigGap.every((s) => s.arc >= 0), "clamped gap keeps arcs non-negative");
  // The clamp pin: beyond 1/(2n) the gap is capped at EXACTLY 1/(2n).
  const clamped = dmModT79.buildDonutSegments(
    ["a", "b", "c", "d"].map((k) => ({ key: k, value: 1 })),
    { gapFrac: 0.4 },
  );
  const clampedGap = clamped[0].frac - clamped[0].arc;
  assert(Math.abs(clampedGap - 1 / 8) < 1e-12, `gap clamped to 1/(2n) = 0.125, got ${clampedGap}`);
  // A sliver smaller than the gap collapses to arc 0 (the component draws it
  // as a sub-pixel nothing) - the documented edge behind Math.max(0.0001, .).
  const sliver = dmModT79.buildDonutSegments(
    Array.from({ length: 8 }, (_, i) => ({ key: `k${i}`, value: i === 0 ? 0.00001 : 1 })),
  );
  assert(sliver[0].arc === 0, `sliver (frac < gap) collapses to arc 0, got ${sliver[0].arc}`);
  assert(sliver.slice(1).every((s) => s.arc > 0), "the other segments keep drawable arcs");
  // Pure: same input, same output.
  const again = dmModT79.buildDonutSegments([
    { key: "user", value: 50 },
    { key: "assistant", value: 30 },
    { key: "reasoning", value: 20 },
  ]);
  assert(JSON.stringify(again) === JSON.stringify(segs), "pure function, stable output");
});

// T80 (B27 follow-up, 2.0.7) - the startedAt enrichment branch in
// collectSessionReport: a session measured by ANOTHER instance carries no
// startedAt, and without this branch the Desktop "start" degraded to the
// ~last-activity fallback. Exactly ONE session.get must pin the host creation
// time; a repeat poll must not re-fetch (enrichAttempted); a ctx without
// session.get keeps the old semantics (no call, no throw, no invented start).
// b9Check, not check: the body is async (the harness does not await check()).
await b9Check("T80 startedAt enrichment: one live lookup, guarded session.get", async () => {
  const cacheT80 = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);
  const id = "ses_T80";
  cacheT80.clearSessionTracking(id);
  // A legacy entry: agent+model present (the old branches stay false), no
  // startedAt/firstSeenAt - the ONLY way to learn the start is the new branch.
  const seed = read();
  seed[id] = {
    sessionID: id,
    agent: "orchestrator",
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 500,
    input: 480,
    updatedAt: "2026-12-01T09:00:00.000Z",
  };
  // A SECOND legacy id for the guard block below: it must never share an id
  // with the first call - after the first collectSessionReport this id sits in
  // enrichAttempted, and needEnrich would short-circuit BEFORE the guard,
  // making the guard assertion pass for the wrong reason.
  seed.ses_T80B = {
    sessionID: "ses_T80B",
    agent: "orchestrator",
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 300,
    input: 280,
    updatedAt: "2026-12-01T09:30:00.000Z",
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(seed), "utf8");
  let gets = 0;
  const ctxT80 = {
    session: {
      get: async () => {
        gets++;
        return { data: { time: { created: Date.UTC(2026, 11, 1, 10, 0, 0) } } };
      },
      context: async () => ({ data: null }),
    },
  };
  // The deadline is ABSOLUTE (Date.now() + budgetMs, as collectFamilyReports
  // builds it): a small raw number would mean "budget exhausted in 1970".
  const deadlineT80 = Date.now() + 5_000;
  const rep = await mod.collectSessionReport(ctxT80, id, read(), deadlineT80);
  assert(
    rep.startedAt === "2026-12-01T10:00:00.000Z",
    `host creation pinned as startedAt, got ${rep.startedAt}`,
  );
  assert(gets === 1, `exactly one live lookup, got ${gets}`);
  const rep2 = await mod.collectSessionReport(ctxT80, id, read(), deadlineT80);
  assert(gets === 1, `repeat poll does not re-fetch (enrichAttempted), got ${gets}`);
  assert(
    rep2.startedAt === "2026-12-01T10:00:00.000Z",
    `persisted/cached start survives the repeat, got ${rep2.startedAt}`,
  );
  // A ctx without session.get, on a FRESH id (never seen by enrichAttempted):
  // no live call, no throw - and the report must NOT invent a start (the
  // ~last-activity fallback stays a display concern). A fresh id is required:
  // after the calls above, "ses_T80" sits in enrichAttempted and needEnrich
  // would short-circuit BEFORE the guard, passing for the wrong reason.
  cacheT80.clearSessionTracking(id);
  cacheT80.clearSessionTracking("ses_T80B");
  const bare = await mod.collectSessionReport(
    { session: { context: async () => ({ data: null }) } },
    "ses_T80B",
    read(),
    deadlineT80,
  );
  assert(gets === 1, "no session.get -> no live call");
  assert(bare.startedAt === null || bare.startedAt === undefined, `no invented start, got ${bare.startedAt}`);
});

// T24 - waste detector: redundant tool output already in context (repeated
// target / identical output). Persisted PATH-FREE; surfaced in the breakdown.
check("T24 computeReclaim: repeated target / identical content / union", () => {
  const byTarget = mod.computeReclaim([
    { name: "read", target: "a.ts", tokens: 100, fp: "p1" },
    { name: "read", target: "a.ts", tokens: 40, fp: "p2" },
  ]);
  assert(byTarget.tokens === 40 && byTarget.count === 1, `keep largest, reclaim the rest: ${JSON.stringify(byTarget)}`);
  const byContent = mod.computeReclaim([
    { name: "bash", target: "cmd1", tokens: 50, fp: "same" },
    { name: "bash", target: "cmd2", tokens: 30, fp: "same" },
  ]);
  assert(byContent.tokens === 30 && byContent.count === 1, `identical output detected: ${JSON.stringify(byContent)}`);
  const union = mod.computeReclaim([
    { name: "read", target: "a.ts", tokens: 100, fp: "same" },
    { name: "read", target: "a.ts", tokens: 60, fp: "same" },
    { name: "read", target: "a.ts", tokens: 20, fp: "same" },
  ]);
  assert(union.tokens === 80 && union.count === 2, `union not double-counted: ${JSON.stringify(union)}`);
  assert(
    union.findings.reduce((a, f) => a + f.tokens, 0) === union.tokens,
    `findings must never sum above the total: ${JSON.stringify(union.findings)}`,
  );
  assert(mod.computeReclaim([{ name: "read", target: "a.ts", tokens: 10, fp: "x" }]).tokens === 0, "single instance -> 0");
  assert(mod.computeReclaim(null).tokens === 0, "null-safe");
});

check("T24a extractToolTarget + contentFingerprint", () => {
  assert(mod.extractToolTarget("read", { filePath: "src/a.ts" }) === "src/a.ts", "read filePath");
  assert(mod.extractToolTarget("webfetch", { url: "https://x/y" }) === "https://x/y", "webfetch url");
  assert(mod.extractToolTarget("bash", { command: "ls   -la" }) === "ls -la", "bash command collapsed");
  assert(mod.extractToolTarget("mystery", { foo: "first", bar: "second" }) === "first", "generic first string");
  assert(mod.extractToolTarget("read", null) === null && mod.extractToolTarget("read", {}) === null, "non-object/empty -> null");
  assert(mod.contentFingerprint("x".repeat(400)) === mod.contentFingerprint("x".repeat(400)), "same content -> same fp");
  assert(mod.contentFingerprint("a") !== mod.contentFingerprint("b"), "different content -> different fp");
  assert(mod.contentFingerprint("") === "", "empty -> empty fp");
});

check("T24b hook estimator: repeated tool result via call-id correlation", () => {
  const parts = mod.estimateBreakdownFromContext({
    sessionID: "ses_T24",
    messages: [
      { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", input: { filePath: "a.ts" } }] },
      { role: "user", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "r".repeat(400) } }] },
      { role: "assistant", content: [{ type: "tool-call", id: "c2", name: "read", input: { filePath: "a.ts" } }] },
      { role: "user", content: [{ type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "r".repeat(400) } }] },
    ],
    system: [],
    tools: {},
  }, "ses_T24");
  // 400 latin chars -> 100 tokens each; identical target+content -> reclaim 100.
  assert(parts.toolOutChars === 200, `toolOut total 200, got ${parts.toolOutChars}`);
  assert(parts.reclaim && parts.reclaim.tokens === 100 && parts.reclaim.count === 1, `reclaim 100/1, got ${JSON.stringify(parts.reclaim)}`);
});

mod.onV2Context({
  sessionID: "ses_T24C",
  messages: [
    { role: "assistant", content: [{ type: "tool-call", id: "c1", name: "read", input: { filePath: "secret/path.ts" } }] },
    { role: "user", content: [{ type: "tool-result", id: "c1", name: "read", result: { type: "text", value: "r".repeat(400) } }] },
    { role: "assistant", content: [{ type: "tool-call", id: "c2", name: "read", input: { filePath: "secret/path.ts" } }] },
    { role: "user", content: [{ type: "tool-result", id: "c2", name: "read", result: { type: "text", value: "r".repeat(400) } }] },
  ],
  system: [],
  tools: {},
});
mod.writeStateFile("ses_T24C", "model-alpha", "test-provider", 1000, 1000, 0);
const t24cReport = await mod.collectSessionReport(mockCtx, "ses_T24C", read(), 0);
check("T24c waste persisted path-free and carried into the report", () => {
  const e = read().ses_T24C;
  assert(e.reclaim && e.reclaim.tokens === 100, `reclaim persisted, got ${JSON.stringify(e.reclaim)}`);
  const findings = e.reclaim.findings || [];
  assert(findings.length >= 1, "at least one finding");
  for (const f of findings) {
    assert(!Object.prototype.hasOwnProperty.call(f, "target"), "persisted findings are path-free (no target)");
  }
  // The Desktop RPC reads the report: the reclaim total must survive the trip.
  assert(t24cReport.reclaim && t24cReport.reclaim.tokens === 100, `report reclaim, got ${JSON.stringify(t24cReport.reclaim)}`);
  assert(t24cReport.reclaim.count === e.reclaim.count, "report reclaim count matches the snapshot");
});

// T25 - compaction HOOK: the EXACT pre-compaction snapshot is persisted (and
// flagged stale) the moment opencode dispatches the compaction request, instead
// of relying on the trailing session.compacted event to re-persist whatever a
// previous request left behind.
const t25Err = quietErr(() => {
  mod.lastKnownCtxCache.set("ses_T25", 8000);
  mod.lastKnownInputCache.set("ses_T25", 8000);
  mod.lastKnownReasoningCache.set("ses_T25", 0);
  // A prior (smaller) context-hook measurement must NOT win over the hook.
  mod.onV2Context({
    sessionID: "ses_T25",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    system: [],
    tools: {},
  });
  mod.writeStateFile("ses_T25", "model-alpha", "test-provider", 8000, 8000, 0);
  // The compaction request carries the FULL pre-compaction history.
  mod.onV2Compaction({
    sessionID: "ses_T25",
    messages: [
      { role: "user", content: [{ type: "text", text: "u".repeat(400) }] },
      { role: "assistant", content: [{ type: "text", text: "a".repeat(400) }] },
    ],
    system: [],
    tools: {},
    model: { id: "model-alpha", providerID: "test-provider" },
  });
});
const t25 = read().ses_T25;
check("T25 compaction hook: exact pre-compaction snapshot + stale mark", () => {
  assert(t25Err.length === 0, `no errors: ${t25Err.join(" | ")}`);
  // 400 latin chars -> 100 tokens each; the hook payload owns the snapshot.
  assert(t25.categories.user === 100 && t25.categories.assistant === 100, `hook payload owns the snapshot: ${JSON.stringify(t25.categories)}`);
  assert(t25.compactStale === true, "compaction hook flags the entry stale");
  assert(typeof t25.compactedAt === "string", "compactedAt is stamped by the hook");
});

// T25a - a NO-OP compaction ("Nothing to compact yet", no measured context) must
// not fake a stale badge.
const t25aErr = quietErr(() => {
  mod.lastKnownCtxCache.delete("ses_T25N");
  mod.onV2Compaction({
    sessionID: "ses_T25N",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    system: [],
    tools: {},
  });
});
check("T25a compaction hook: no-op (no measured context) writes no stale entry", () => {
  assert(t25aErr.length === 0, `no errors: ${t25aErr.join(" | ")}`);
  assert(!read().ses_T25N, "no state entry written for a no-op compaction");
});

// T25b - the session.compacted event is a FALLBACK: skipped when the hook
// already handled the write, and still marks stale when it did not.
mod.lastKnownCtxCache.set("ses_T25C", 5000);
mod.lastKnownInputCache.set("ses_T25C", 5000);
mod.writeStateFile("ses_T25C", "model-alpha", "test-provider", 5000, 5000, 0);
mod.onV2Compaction({
  sessionID: "ses_T25C",
  messages: [
    { role: "user", content: [{ type: "text", text: "u".repeat(40) }] },
    { role: "assistant", content: [{ type: "text", text: "a".repeat(40) }] },
  ],
  system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
});
const afterHookAt25 = read().ses_T25C.updatedAt;
busyWait(5);
await mod.handleV2Event(mockCtx, { type: "session.compacted", id: "evt25c", data: { sessionID: "ses_T25C" } });
const skipped25 = read().ses_T25C.updatedAt === afterHookAt25;
mod.lastKnownCtxCache.set("ses_T25D", 5000);
mod.lastKnownInputCache.set("ses_T25D", 5000);
mod.writeStateFile("ses_T25D", "model-alpha", "test-provider", 5000, 5000, 0);
const beforeEvent25 = read().ses_T25D.updatedAt;
busyWait(5);
await mod.handleV2Event(mockCtx, { type: "session.compacted", id: "evt25d", data: { sessionID: "ses_T25D" } });
const fallback25 = read().ses_T25D;
check("T25b session.compacted event: skipped after the hook, fallback otherwise", () => {
  assert(skipped25, "event did not rewrite the entry the hook just handled");
  assert(fallback25.compactStale === true && fallback25.updatedAt !== beforeEvent25, "event fallback writes + flags stale");
});

// T25c - a compaction served by an instance with COLD counters (a short-lived
// `oc run "/compact"` process, or the background compaction job opencode 2.3.1+
// runs by default) must still leave a trace. Those counters are per-instance RAM
// filled on `session.step.ended`, so a process that only compacts never has
// them; the numbers come from the shared state file instead. The guard still
// protects the healthy entry: ctx is never zeroed and no entry is invented. The
// borrowed write counts as a measurement for the /context-diff baseline (that is
// the point: the diff then spans "before compaction" -> "after"), so only the
// zeroing/invention guarantees are pinned here.
mod.writeStateFile("ses_T25E", "model-alpha", "test-provider", 5000, 5000, 0);
mod.lastKnownCtxCache.delete("ses_T25E");
mod.lastKnownInputCache.delete("ses_T25E");
const t25cErr = quietErr(() => mod.onV2Compaction({
  sessionID: "ses_T25E",
  messages: [
    { role: "user", content: [{ type: "text", text: "u".repeat(40) }] },
    { role: "assistant", content: [{ type: "text", text: "a".repeat(40) }] },
  ],
  system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
}));
const t25c = read().ses_T25E;
// The hook persisted the mark, so the trailing event must defer to it. Pause
// first: without it the event could land inside the same millisecond and the
// updatedAt comparison would pass even with the arming guard removed.
busyWait(5);
await mod.handleV2Event(mockCtx, {
  type: "session.compacted",
  id: "evt25e",
  data: { sessionID: "ses_T25E" },
});
const t25cAfterEvent = read().ses_T25E;
check("T25c compaction hook: cold counters borrow the persisted ctx, never zero it", () => {
  assert(t25cErr.length === 0, `no errors: ${t25cErr.join(" | ")}`);
  assert(t25c.ctx === 5000, `ctx preserved, got ${t25c.ctx}`);
  assert(t25c.model === "model-alpha", `identity borrowed from the entry, got ${t25c.model}`);
  assert(
    t25c.compactStale === true && !!t25c.compactedAt,
    "a cold instance still records the compaction (no longer relies on the event)",
  );
  assert(
    t25cAfterEvent.updatedAt === t25c.updatedAt,
    "the trailing session.compacted event defers to the hook that persisted",
  );
});

// T25c2 - the no-op guard is unchanged: with NOTHING measured in RAM and NO
// persisted entry, the hook writes nothing (no fake stale badge, no phantom row).
const t25c2Err = quietErr(() => {
  mod.lastKnownCtxCache.delete("ses_T25G");
  mod.lastKnownInputCache.delete("ses_T25G");
  mod.onV2Compaction({
    sessionID: "ses_T25G",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    system: [], tools: {},
  });
});
check("T25c2 compaction hook: cold counters and no persisted entry write nothing", () => {
  assert(t25c2Err.length === 0, `no errors: ${t25c2Err.join(" | ")}`);
  assert(!read().ses_T25G, "no state entry invented for an unmeasured session");
});

// T68 - the borrow-branch priority: a cold hook borrows ctx from the persisted
// entry, so its OWN usable window is the denominator for that same measurement.
// A leftover preCompaction.denom is from an EARLIER compaction (potentially a
// different window) and must lose to usable. Provenance stays "persisted-borrow".
const seedH = read();
seedH.ses_T25H = {
  sessionID: "ses_T25H", parentID: null, role: "main", agent: null,
  model: "model-alpha", providerID: "test-provider",
  ctx: 5000, input: 4500, reasoning: 0,
  usable: 5000, limit: 8000, reserve: 3000,
  categories: { user: 0, assistant: 0, reasoning: 0, toolArgs: 0, toolOut: 0, system: 0, toolSchemas: 0, other: 0 },
  source: "context-hook",
  updatedAt: new Date().toISOString(),
  preCompaction: {
    ctx: 4000, input: 3600, reasoning: 0, cacheRead: null, cacheWrite: null,
    denom: 9999, capturedAt: new Date(Date.now() - 10_000).toISOString(), source: "compaction-hook",
  },
};
writeFileSync(HARNESS_STATE, JSON.stringify(seedH), "utf8");
mod.lastKnownCtxCache.delete("ses_T25H");
mod.lastKnownInputCache.delete("ses_T25H");
mod.lastKnownReasoningCache.delete("ses_T25H");
const t68Err = quietErr(() => mod.onV2Compaction({
  sessionID: "ses_T25H",
  messages: [{ role: "user", content: [{ type: "text", text: "u".repeat(40) }] }],
  system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
}));
check("T68 hook borrow: persisted usable wins over a stale preCompaction.denom", () => {
  assert(t68Err.length === 0, `no errors: ${t68Err.join(" | ")}`);
  const e = read().ses_T25H;
  assert(e.preCompaction && e.preCompaction.source === "persisted-borrow", "borrowed snapshot is tagged persisted-borrow");
  assert(e.preCompaction.ctx === 5000, `ctx borrowed from the entry, got ${e.preCompaction.ctx}`);
  assert(
    e.preCompaction.denom === 5000,
    `denom must be the entry's own usable (5000), not the stale 9999, got ${e.preCompaction.denom}`,
  );
});

// T69 - M1: the COLD event-borrow branch (session.compacted on an instance with
// no counters but a persisted entry) is now covered: it reuses the entry's ctx
// and its own usable as denom, and is tagged persisted-borrow.
const seedI = read();
seedI.ses_T25I = {
  sessionID: "ses_T25I", parentID: null, role: "main", agent: null,
  model: "model-alpha", providerID: "test-provider",
  ctx: 6000, input: 5500, reasoning: 0,
  usable: 7000, limit: 10000, reserve: 3000,
  categories: { user: 0, assistant: 0, reasoning: 0, toolArgs: 0, toolOut: 0, system: 0, toolSchemas: 0, other: 0 },
  source: "context-hook",
  updatedAt: new Date().toISOString(),
  preCompaction: {
    ctx: 5200, input: 5000, reasoning: 0, cacheRead: null, cacheWrite: null,
    denom: 12345, capturedAt: new Date(Date.now() - 20_000).toISOString(), source: "compaction-hook",
  },
};
writeFileSync(HARNESS_STATE, JSON.stringify(seedI), "utf8");
mod.lastKnownCtxCache.delete("ses_T25I");
mod.lastKnownInputCache.delete("ses_T25I");
mod.lastKnownReasoningCache.delete("ses_T25I");
await mod.handleV2Event(mockCtx, { type: "session.compacted", id: "evt25i", data: { sessionID: "ses_T25I" } });
check("T69 cold event-borrow: persisted ctx + own usable denom, persisted-borrow tag", () => {
  const e = read().ses_T25I;
  assert(e.preCompaction && e.preCompaction.source === "persisted-borrow", `source must be persisted-borrow, got ${e.preCompaction && e.preCompaction.source}`);
  assert(e.preCompaction.ctx === 6000, `ctx borrowed from the entry, got ${e.preCompaction.ctx}`);
  assert(
    e.preCompaction.denom === 7000,
    `denom must be the entry's own usable (7000), not the stale 12345, got ${e.preCompaction.denom}`,
  );
});

// T25d - the arming guard itself: the compaction hook fires on EVERY instance
// but its state write can legitimately FAIL (another instance holds the state
// lock, an unsafe key, a failed rename). In that case the hook persisted
// nothing, so the trailing `session.compacted` event must still do the fallback
// write. Simulated by holding the state lock across the hook call - the only
// way to make writeStateFile return false while ctxTokens > 0.
mod.writeStateFile("ses_T25F", "model-alpha", "test-provider", 4000, 4000, 0);
// The compaction hook resolves the numbers from the per-instance counters first
// and only then from state.json. Seed them so this test exercises the IN-MEMORY
// branch (the arming guard below), not the persisted-entry fallback.
mod.lastKnownCtxCache.set("ses_T25F", 4000);
mod.lastKnownInputCache.set("ses_T25F", 4000);
const t25dLockFile = `${HARNESS_STATE}.lock`;
writeFileSync(t25dLockFile, "held-by-peer", "utf8");
const t25dErr = quietErr(() => mod.onV2Compaction({
  sessionID: "ses_T25F",
  messages: [
    { role: "user", content: [{ type: "text", text: "u".repeat(60) }] },
    { role: "assistant", content: [{ type: "text", text: "a".repeat(60) }] },
  ],
  system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
}));
const t25dBlocked = read().ses_T25F;
try { unlinkSync(t25dLockFile); } catch { /* already gone */ }
await mod.handleV2Event(mockCtx, {
  type: "session.compacted",
  id: "evt25f",
  data: { sessionID: "ses_T25F" },
});
const t25dAfterEvent = read().ses_T25F;
check("T25d compaction hook that could not persist does not arm the guard", () => {
  // The busy lock is EXPECTED (that is the whole point) - the write path logs it.
  // Anything else captured here means an unexpected failure path.
  assert(
    t25dErr.every((m) => m.includes("lock busy")),
    `only the busy-lock message is expected: ${t25dErr.join(" | ")}`,
  );
  assert(
    t25dErr.length > 0,
    "the state write was expected to be refused (lock held by a peer)",
  );
  assert(
    t25dBlocked.ctx === 4000 && t25dBlocked.compactStale === false,
    `busy lock: entry untouched, got ctx=${t25dBlocked.ctx} stale=${t25dBlocked.compactStale}`,
  );
  assert(
    t25dAfterEvent.compactStale === true && !!t25dAfterEvent.compactedAt,
    "the event fallback must still record the compaction (no silent no-op)",
  );
});

// ---- T26-T28: compaction reserve, /context-diff ----

const cacheMod = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);

check("T26 reserve mirrors core v2 calculateCeiling (15% share, 16k floor, 32k gate)", () => {
  const cases = [
    [200000, 30000], // 15% share wins
    [524288, 78643],
    [1048576, 157286],
    [100000, 16000], // 15% = 15000 < floor
    [32000, 16000], // 2 * RESERVE_MIN gate: floor applies exactly here
    [160000, 24000], // above the gate: 15% share beats the floor
    [31999, 4799], // one below the gate: share only, no floor
    [1000, 150], // tiny window: share only
    [1, 0],
  ];
  for (const [win, want] of cases) {
    const got = mod.reserveFor(win, undefined);
    assert(got === want, `window=${win}: reserve ${got} !== ${want}`);
  }
});

// T28 - /context-diff: previous distinct measurement, inherited on repeats.
cacheMod.breakdownCache.delete("ses_DIFF");
quietErr(() => mod.writeStateFile("ses_DIFF", "model-gamma", "test-provider", 1000, 1000, 0));
const t28First = read().ses_DIFF;
cacheMod.breakdownCache.set("ses_DIFF", {
  ...mod.estimateBreakdownFromContext({
    messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(4000) }] }],
    system: [],
    tools: {},
  }, null),
  capturedAt: Date.now(),
  source: "context-hook",
});
quietErr(() => mod.writeStateFile("ses_DIFF", "model-gamma", "test-provider", 2000, 2000, 0));
const t28Second = read().ses_DIFF;
check("T28 diff: previous holds the replaced measurement; repeat writes inherit it", () => {
  assert(t28First.previous == null, "first measurement has no previous");
  assert(t28Second.previous && t28Second.previous.ctx === 1000, JSON.stringify(t28Second.previous));
  assert(t28Second.previous.categories.user === 0);
  quietErr(() => mod.writeStateFile("ses_DIFF", "model-gamma", "test-provider", 2000, 2000, 0));
  assert(
    JSON.stringify(read().ses_DIFF.previous) === JSON.stringify(t28Second.previous),
    "an unchanged repeat write must not shift `previous`",
  );
});

const t28Report = await mod.collectSessionReport(mockCtx, "ses_DIFF", read(), 0);
const t28Diff = mod.renderContextDiff(t28Report);
check("T28a diff: renders total + category deltas", () => {
  assert(t28Diff.includes("total 1.0k -> 2.0k"), t28Diff);
  assert(t28Diff.includes("(+1.0k tokens, +100%)"), t28Diff);
  assert(t28Diff.includes("| user | 0 | 1.0k | +1.0k |"), t28Diff);
  assert(t28Diff.includes("previous "), t28Diff);
});

check("T28f diff: a model switch shows the window change only", () => {
  const now = new Date().toISOString();
  const diff = mod.renderContextDiff({
    modelID: "model-delta",
    providerID: "test-provider",
    ctxTokens: 3000,
    usable: 10000,
    categories: { user: 100, assistant: 200 },
    updatedAt: now,
    previous: {
      model: "model-gamma",
      ctx: 1000,
      input: 1000,
      categories: { user: 10, assistant: 20 },
      updatedAt: now,
    },
  });
  assert(diff.includes("model model-gamma -> model-delta"), diff);
  assert(diff.includes("not comparable across models"), diff);
  assert(!diff.includes("| user |"), "cross-model category rows must be omitted");
  assert(diff.includes("total 1.0k -> 3.0k"), diff);
});

const formatMod = await import(pathToFileURL(join(repoRoot, "lib", "format.js")).href);
// The TUI panel imports the helper through lib/tui-data.js, whose hand-written
// .d.ts would keep tsc green even if the runtime re-export disappeared.
const tuiDataMod = await import(pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href);
// lib/estimate.js keeps a local copy of fmt() for the V1 free-text lines (it
// cannot import lib/format.js in the V1 path). Compare them on the values that
// matter, so the two copies cannot drift apart silently.
const estimateFmtMod = await import(pathToFileURL(join(repoRoot, "lib", "estimate.js")).href);
check("T28g family total: sums each session's own ctx, ignores bad values", () => {
  assert(formatMod.sumCtx([{ ctx: 100 }, { ctx: 250 }]) === 350, "sums rows");
  assert(
    formatMod.sumCtx([{ ctx: 100 }, { ctx: -5 }, { ctx: NaN }, { ctx: "9" }, null]) === 100,
    "ignores negative / non-finite / non-numeric / null rows",
  );
  assert(formatMod.sumCtx(null) === 0, "null -> 0");
  assert(tuiDataMod.sumCtx === formatMod.sumCtx, "tui-data must re-export the shared helper");

  // A family can hold hundreds of sessions (145 measured once). Both surfaces
  // must print the total ABOVE the list, otherwise it is never seen. The TUI
  // panel is not rendered by any gate, so pin the order in its source - anchored
  // on the real render calls, since a bare "totalLine()" also matches the
  // comment above the tree.
  const tuiPanelSrc = readFileSync(join(repoRoot, "lib", "tui-panel.ts"), "utf8");
  const tuiTotalAt = tuiPanelSrc.indexOf("mutedText(() => totalLine())");
  const tuiColsAt = tuiPanelSrc.indexOf("mutedText(() => columns())");
  assert(tuiTotalAt > 0 && tuiColsAt > 0, "the TUI panel must render totalLine() and columns()");
  assert(tuiTotalAt < tuiColsAt, "the TUI family total must render above the columns header");

  // Big families: 10.3M must not print as "10328.7k" (unreadable and too wide).
  assert(formatMod.fmt(940) === "940", "sub-thousand stays exact");
  assert(formatMod.fmt(12846) === "12.8k", "thousands use k");
  assert(formatMod.fmt(999_949) === "999.9k", "just under a million stays in k");
  assert(formatMod.fmt(999_950) === "1.0M", "the million boundary rounds up, not to 1000.0k");
  assert(formatMod.fmt(10_328_656) === "10.3M", "family sums use M");
  // The k/M steps are chosen on the MAGNITUDE, so a signed value keeps its sign
  // and still compacts: pin it, because every caller is a token count today and
  // a silent contract flip would only surface on a negative delta.
  assert(formatMod.fmt(-1500) === "-1.5k", "negative values keep the sign and compact");
  assert(formatMod.fmt(999.4) === "999", "sub-thousand values are rounded");

  // The V1 copy in lib/estimate.js must produce the same strings.
  for (const v of [0, 1, 940, 999.4, 1000, 12846, 999_949, 999_950, 10_328_656, -1500, NaN]) {
    assert(
      estimateFmtMod.fmt(v) === formatMod.fmt(v),
      `estimate.js fmt(${String(v)}) = ${estimateFmtMod.fmt(v)} but format.js = ${formatMod.fmt(v)}`,
    );
  }
});

// T66 - subtreeTotals() (2.0.4 Desktop): per-subtree token sum so a parent that
// spawned its own subagents does not under-report the family it owns. Each
// session has its own window, so the sum is informational and self-inclusive.
check("T66 subtreeTotals: per-subtree sum, self included, cycle-safe", () => {
  const rows = [
    { sessionID: "ses_r", parentID: null, ctx: 100 },
    { sessionID: "ses_a", parentID: "ses_r", ctx: 50 },
    { sessionID: "ses_b", parentID: "ses_a", ctx: 30 },
    { sessionID: "ses_c", parentID: "ses_r", ctx: 10 },
  ];
  const t = formatMod.subtreeTotals(rows);
  assert(t.get("ses_r").ctx === 190 && t.get("ses_r").sessions === 4, "root subtree sums every descendant");
  assert(t.get("ses_a").ctx === 80 && t.get("ses_a").sessions === 2, "mid subtree sums itself + child");
  assert(t.get("ses_b").ctx === 30 && t.get("ses_b").sessions === 1, "leaf subtree is itself");
  assert(t.get("ses_r").own === 100, "own is the session's own ctx");
  // Bad ctx (negative / missing) clamps to 0.
  const bad = formatMod.subtreeTotals([{ sessionID: "ses_z", parentID: null, ctx: -5 }]);
  assert(bad.get("ses_z").ctx === 0, "negative ctx clamps to 0");
  // A parentID cycle never hangs and keeps every value finite.
  const cyc = formatMod.subtreeTotals([
    { sessionID: "ses_x", parentID: "ses_y", ctx: 5 },
    { sessionID: "ses_y", parentID: "ses_x", ctx: 7 },
  ]);
  assert(
    cyc.size === 2 && Number.isFinite(cyc.get("ses_x").ctx) && Number.isFinite(cyc.get("ses_y").ctx),
    "cycle is safe",
  );
  // Self-parent is a single-node subtree (no double count).
  const self = formatMod.subtreeTotals([{ sessionID: "ses_s", parentID: "ses_s", ctx: 9 }]);
  assert(self.get("ses_s").ctx === 9 && self.get("ses_s").sessions === 1, "self-parent counted once");
  assert(formatMod.subtreeTotals(null).size === 0, "null -> empty map");
});

// T80b - ctxCell() (2.0.7 TUI): a row that owns a subtree prints own(all) so the
// separate child rows do not under-report the branch; a leaf keeps own (pct).
check("T80b ctxCell: subtree total in parentheses, leaf keeps own (pct)", () => {
  // A parent with descendants: own ctx + the subtree's summed ctx in parens.
  assert(
    tuiDataMod.ctxCell(12000, { ctx: 49000, sessions: 3 }, 200000) === "12k(49k)",
    `parent cell must show own(all), got ${tuiDataMod.ctxCell(12000, { ctx: 49000, sessions: 3 }, 200000)}`,
  );
  // A leaf (sessions === 1) keeps the single-window percentage.
  assert(
    tuiDataMod.ctxCell(12000, { ctx: 12000, sessions: 1 }, 200000) === "12.0k (6%)",
    "leaf must keep own (pct)",
  );
  // No subtree info at all behaves like a leaf.
  assert(tuiDataMod.ctxCell(12000, undefined, 0) === "12.0k", "no denom -> bare own");
  // A zero-ctx descendant still counts as a subtree (sessions drives the choice),
  // and the parenthetical never dips below own.
  assert(
    tuiDataMod.ctxCell(800, { ctx: 0, sessions: 2 }, 0) === "800(800)",
    "zero-ctx subtree still annotates and never under-counts own",
  );
  assert(
    tuiDataMod.ctxCell(999_500, { ctx: 999_600, sessions: 2 }, 0) === "1M(1M)",
    "the 999_500..999_949 band must print 1M, not a bogus 1000k",
  );
  assert(tuiDataMod.ctxCell(-5, null, 0) === "0", "negative own clamps to 0");
});

// T81 - cumulative lifetime spend (2.0.8): writeStateFile persists the host's
// cumulative `session.usage.updated` figure, inherits it on a write that carries
// none (step/idle/mirror), and never moves it backwards from an out-of-order
// duplicate. It is independent of `ctx` (which a compaction resets).
check("T81 writeStateFile: lifetime tokens persist, inherit and stay monotonic", () => {
  const sid = "ses_LIFETIME";
  quietErr(() =>
    mod.writeStateFile(sid, "model-alpha", "test-provider", undefined, undefined, undefined, {
      lifetimeTokens: 5000,
      lifetimeCost: 0.25,
    }),
  );
  let e = read()[sid];
  assert(
    e && e.lifetimeTokens === 5000 && e.lifetimeCost === 0.25,
    `first write: ${JSON.stringify(e && { t: e.lifetimeTokens, c: e.lifetimeCost })}`,
  );
  assert(typeof e.lifetimeAt === "string", "lifetimeAt stamped");
  // A write with no lifetime (a step/idle/mirror) inherits it and still updates
  // ctx independently.
  const ctxBefore = e.ctx;
  quietErr(() => mod.writeStateFile(sid, "model-alpha", "test-provider", 1000, 1200, 0));
  e = read()[sid];
  assert(e.lifetimeTokens === 5000, `inherited: ${e.lifetimeTokens}`);
  assert(e.ctx === 1200 && ctxBefore === 0, `ctx updated independently: ${e.ctx}`);
  // An out-of-order duplicate with a smaller total must not move it backwards.
  quietErr(() =>
    mod.writeStateFile(sid, "model-alpha", "test-provider", undefined, undefined, undefined, {
      lifetimeTokens: 3000,
    }),
  );
  e = read()[sid];
  assert(e.lifetimeTokens === 5000, `monotonic: ${e.lifetimeTokens}`);
  // A larger total wins.
  quietErr(() =>
    mod.writeStateFile(sid, "model-alpha", "test-provider", undefined, undefined, undefined, {
      lifetimeTokens: 9000,
    }),
  );
  e = read()[sid];
  assert(e.lifetimeTokens === 9000, `growth: ${e.lifetimeTokens}`);
});

// T82 - sumLifetime() + subtreeTotals(): cumulative lifetime spend sums across
// the whole family and every subtree, independent of the window fill (`ctx`),
// with junk rows ignored (state.json is untrusted).
check("T82 sumLifetime + subtreeTotals: lifetime sums across the family", () => {
  const rows = [
    { sessionID: "r", parentID: null, ctx: 100, lifetimeTokens: 1000 },
    { sessionID: "a", parentID: "r", ctx: 50, lifetimeTokens: 400 },
    { sessionID: "b", parentID: "a", ctx: 20, lifetimeTokens: 100 },
  ];
  assert(formatMod.sumLifetime(rows) === 1500, `sum ${formatMod.sumLifetime(rows)}`);
  assert(
    formatMod.sumLifetime([{ lifetimeTokens: -5 }, { lifetimeTokens: "x" }, null]) === 0,
    "junk/negative rows ignored",
  );
  const m = formatMod.subtreeTotals(rows);
  assert(
    m.get("r").lifetime === 1500 && m.get("r").ownLifetime === 1000,
    `root subtree lifetime ${m.get("r").lifetime}`,
  );
  assert(m.get("a").lifetime === 500 && m.get("b").lifetime === 100, "nested subtree lifetime");
  // ctx/sessions keep their old meaning: subtree window fill, not lifetime.
  assert(m.get("r").ctx === 170 && m.get("r").sessions === 3, "ctx/sessions unchanged");
});

// T83 - the `session.usage.updated` HANDLER (not just writeStateFile): the host
// cumulative total is persisted, the cost is sanitised, and the write does NOT
// claw back the measured ctx/input/reasoning from the prior step.
check("T83 usage.updated handler: lifetime written, measured fields preserved", () => {
  const sid = "ses_LIFETIME_EVENT";
  const t83Ctx = { session: { get: async () => null, context: async () => null } };
  quietErr(() => mod.writeStateFile(sid, "model-alpha", "test-provider", 4000, 4200, 700));
  const before = read()[sid];
  assert(
    before.ctx === 4200 && before.input === 4000 && before.reasoning === 700,
    `seed measured: ${JSON.stringify({ c: before.ctx, i: before.input, r: before.reasoning })}`,
  );
  void mod.handleV2Event(t83Ctx, {
    type: "session.usage.updated",
    data: {
      sessionID: sid,
      cost: 0.5,
      tokens: {
        input: 3000,
        output: 900,
        reasoning: 100,
        cache: { read: 1000, write: 200 },
      },
    },
  });
  const e = read()[sid];
  assert(e.lifetimeTokens === 5200, `lifetime ${e.lifetimeTokens}`);
  assert(e.lifetimeCost === 0.5, `cost ${e.lifetimeCost}`);
  assert(
    e.ctx === 4200 && e.input === 4000 && e.reasoning === 700,
    `measured fields preserved: ${JSON.stringify({ c: e.ctx, i: e.input, r: e.reasoning })}`,
  );
});

// T84 - Round 9 TODO A: the compaction hook's `model` is unreliable on hosts
// <= 2.4.5 (anomalyco/opencode#68836). It must NOT overwrite a model already
// learned from a real step/context measurement - that model drives the
// denominator (getUsableContext), so a rogue hook model would break the %.
check("T84 compaction hook: does not clobber a known model with a rogue hook model", () => {
  const sid = "ses_T84";
  mod.modelLimits.set("test-provider:model-alpha", { context: 200000, input: 0, output: 32000 });
  mod.modelLimits.set("test-provider:model-rogue", { context: 100000, input: 0, output: 16000 });
  // A real measurement already ran: counters + a known model from the context hook.
  mod.lastKnownCtxCache.set(sid, 4000);
  mod.lastKnownInputCache.set(sid, 4000);
  mod.lastKnownReasoningCache.set(sid, 0);
  quietErr(() =>
    mod.onV2Context({
      sessionID: sid,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      system: [],
      tools: {},
      model: { id: "model-alpha", providerID: "test-provider" },
    }),
  );
  // The compaction payload carries a DIFFERENT model (the old-host bug).
  const t84Err = quietErr(() =>
    mod.onV2Compaction({
      sessionID: sid,
      messages: [{ role: "user", content: [{ type: "text", text: "u".repeat(40) }] }],
      system: [],
      tools: {},
      model: { id: "model-rogue", providerID: "test-provider" },
    }),
  );
  const e = read()[sid];
  const want = mod.getUsableContext("test-provider", "model-alpha");
  assert(t84Err.length === 0, `no errors: ${t84Err.join(" | ")}`);
  assert(e && e.model === "model-alpha", `known model preserved, got ${e && e.model}`);
  assert(
    e.usable === want.usable,
    `denominator stays model-alpha, got ${e.usable} want ${want.usable}`,
  );
  mod.modelLimits.delete("test-provider:model-alpha");
  mod.modelLimits.delete("test-provider:model-rogue");
});

// T85 - B17: the context hook writes an ESTIMATED entry before the first
// completed step (marked est), the first provider-exact write replaces it (est
// cleared), an est write never clobbers a real entry, and an est-only entry
// never lets a no-op compaction stamp a fake stale badge.
check("T85 B17 est write: appears first, exact replaces it, no fake stale", () => {
  const sid = "ses_T85";
  mod.modelLimits.set("test-provider:model-alpha", { context: 200000, input: 0, output: 32000 });
  mod.lastKnownCtxCache.delete(sid);
  mod.lastKnownInputCache.delete(sid);
  mod.lastKnownReasoningCache.delete(sid);
  const payload = {
    sessionID: sid,
    messages: [
      { role: "user", content: [{ type: "text", text: "u".repeat(400) }] },
      { role: "assistant", content: [{ type: "text", text: "a".repeat(400) }] },
    ],
    system: [],
    tools: {},
    model: { id: "model-alpha", providerID: "test-provider" },
  };
  // No exact counters yet -> the context hook writes an est entry.
  quietErr(() => mod.onV2Context(payload));
  let e = read()[sid];
  assert(e && e.est === true, `est entry written, got ${e && e.est}`);
  assert(e.ctx > 0 && e.input > 0, `est numerator present: ${e && e.ctx}`);
  // A provider-exact write replaces the estimate and clears the flag.
  quietErr(() => mod.writeStateFile(sid, "model-alpha", "test-provider", 1000, 1000, 0));
  e = read()[sid];
  assert(e.est === false && e.ctx === 1000, `exact replaces est: est=${e.est} ctx=${e.ctx}`);
  // A later est write must be refused (a real entry now exists).
  quietErr(() => mod.onV2Context(payload));
  e = read()[sid];
  assert(
    e.est === false && e.ctx === 1000,
    `est never clobbers a real entry: est=${e.est} ctx=${e.ctx}`,
  );
  // Fresh session with an EST-ONLY entry: a no-op compaction must not stamp stale.
  const sid2 = "ses_T85N";
  mod.lastKnownCtxCache.delete(sid2);
  quietErr(() => mod.onV2Context({ ...payload, sessionID: sid2 }));
  const estBefore = read()[sid2];
  assert(estBefore && estBefore.est === true, "second session is est");
  quietErr(() =>
    mod.onV2Compaction({
      sessionID: sid2,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      system: [],
      tools: {},
    }),
  );
  const after = read()[sid2];
  assert(
    after && after.compactStale !== true,
    `no fake stale on est-only: ${after && after.compactStale}`,
  );
  mod.modelLimits.delete("test-provider:model-alpha");
});

// T85b - the trailing `session.compacted` EVENT (fallback path, no hook) must
// ALSO ignore an est-only entry: no fake stale and no invented "before
// compaction" baseline for a session that was never really measured.
await b9Check("T85b session.compacted fallback ignores an est-only entry", async () => {
  const sid = "ses_T85E";
  mod.lastKnownCtxCache.delete(sid);
  mod.lastKnownInputCache.delete(sid);
  mod.lastKnownReasoningCache.delete(sid);
  mod.modelLimits.set("test-provider:model-alpha", { context: 200000, input: 0, output: 32000 });
  quietErr(() =>
    mod.onV2Context({
      sessionID: sid,
      messages: [{ role: "user", content: [{ type: "text", text: "u".repeat(400) }] }],
      system: [],
      tools: {},
      model: { id: "model-alpha", providerID: "test-provider" },
    }),
  );
  const est = read()[sid];
  assert(est && est.est === true, "est entry seeded");
  // No hook ran; the event fallback must not borrow the estimate.
  await mod.handleV2Event(mockCtx, {
    type: "session.compacted",
    id: "evtT85E",
    data: { sessionID: sid },
  });
  const after = read()[sid];
  assert(
    after && after.compactStale !== true,
    `no fake stale from the event: ${after && after.compactStale}`,
  );
  assert(!after?.preCompaction, `no invented preCompaction: ${JSON.stringify(after?.preCompaction)}`);
  // nit-3: a no-op compaction of a never-measured session writes nothing, so it
  // must not append a bogus "COMPACTED ... 0/0" final-summary note either.
  let logText = "";
  try {
    logText = readFileSync(process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE, "utf8");
  } catch {
    /* log may not exist yet - absence is fine */
  }
  assert(
    !logText.includes(`COMPACTED session=${sid}`),
    "a no-op est-only compaction must not log a COMPACTED summary",
  );
  mod.modelLimits.delete("test-provider:model-alpha");
});

// T67 - familyVisibility() (2.0.4 Desktop): collapsing a branch hides its
// DESCENDANTS in every sort mode while the toggled row and the root stay
// visible. The panel filters first and sorts after, so this is mode-agnostic.
check("T67 familyVisibility: collapse hides descendants only, root always visible", () => {
  const rows = [
    { sessionID: "ses_r", parentID: null },
    { sessionID: "ses_a", parentID: "ses_r" },
    { sessionID: "ses_b", parentID: "ses_a" },
    { sessionID: "ses_c", parentID: "ses_r" },
  ];
  const none = formatMod.familyVisibility(rows, new Set());
  assert(none.visible.length === 4 && none.hidden === 0, "no collapse -> every row visible");
  const vis = formatMod.familyVisibility(rows, new Set(["ses_a"]));
  assert(vis.visible.length === 3 && vis.hidden === 1, "collapse hides descendants, keeps the toggled row");
  assert(
    vis.visible.map((r) => r.sessionID).join(",") === "ses_r,ses_a,ses_c",
    `expected root, ses_a, ses_c; got ${vis.visible.map((r) => r.sessionID).join(",")}`,
  );
  assert(vis.visible.some((r) => r.sessionID === "ses_a"), "the collapsed row itself stays visible");
  const rootVis = formatMod.familyVisibility(rows, new Set(["ses_r"]));
  assert(
    rootVis.visible.length === 1 && rootVis.visible[0].sessionID === "ses_r" && rootVis.hidden === 3,
    "root collapse keeps the root, hides all descendants",
  );
  assert(rows.length === 4, "input rows are not mutated");
  const arr = formatMod.familyVisibility(rows, ["ses_a"]);
  assert(arr.hidden === 1, "collapsed array accepted");
});

cacheMod.breakdownCache.delete("ses_DIFF_FRESH");
quietErr(() => mod.writeStateFile("ses_DIFF_FRESH", "model-gamma", "test-provider", 500, 500, 0));
const t28FreshReport = await mod.collectSessionReport(mockCtx, "ses_DIFF_FRESH", read(), 0);
check("T28b diff: no previous measurement is reported honestly", () => {
  const diff = mod.renderContextDiff(t28FreshReport);
  assert(diff.includes("No previous measurement yet"), diff);
});

// T28c - a mirror/idle write with no token figure (all lastKnown* caches empty
// in THIS instance) must inherit the previous same-model numbers and must not
// rotate the diff baseline.
cacheMod.breakdownCache.delete("ses_DIFF");
quietErr(() => mod.writeStateFile("ses_DIFF", "model-gamma", "test-provider", 0, 0, 0));
const t28Unmeasured = read().ses_DIFF;
check("T28c unmeasured write keeps ctx/input and the previous baseline", () => {
  assert(t28Unmeasured.ctx === 2000, `ctx preserved, got ${t28Unmeasured.ctx}`);
  assert(t28Unmeasured.input === 2000, `input preserved, got ${t28Unmeasured.input}`);
  assert(
    JSON.stringify(t28Unmeasured.previous) === JSON.stringify(t28Second.previous),
    "previous must not rotate on an unmeasured write",
  );
});

// T28e - the same on an instance that does not even know the model (caches
// cleared after idle): an unknown model must not overwrite the known identity
// or drop the counters.
quietErr(() => mod.writeStateFile("ses_DIFF", "unknown", "", 0, 0, 0));
const t28Unknown = read().ses_DIFF;
check("T28e unmeasured unknown-model write keeps identity + counters", () => {
  assert(t28Unknown.model === "model-gamma", `model preserved, got ${t28Unknown.model}`);
  assert(t28Unknown.providerID === "test-provider", `provider preserved, got ${t28Unknown.providerID}`);
  assert(t28Unknown.ctx === 2000 && t28Unknown.input === 2000);
  assert(
    JSON.stringify(t28Unknown.previous) === JSON.stringify(t28Second.previous),
    "previous must not rotate when the model is unknown",
  );
});

check("T28d diff: a null category renders n/a, not a fake gain", () => {
  const diff = mod.renderContextDiff({
    modelID: "m",
    ctxTokens: 100,
    inputTokens: 100,
    usable: null,
    updatedAt: "2026-10-08T14:30:00.000Z",
    categories: {
      user: 10, assistant: 0, reasoning: 0, toolArgs: 0,
      toolOut: 0, system: 5, toolSchemas: null, other: 0,
    },
    previous: {
      model: "m",
      ctx: 50,
      input: 50,
      updatedAt: null,
      categories: {
        user: 10, assistant: 0, reasoning: 0, toolArgs: 0,
        toolOut: 0, system: null, toolSchemas: null, other: 0,
      },
    },
  });
  assert(diff.includes("| system | n/a | 5 | n/a |"), diff);
});

// T29 - a finishing subagent must not disappear from the parent's live roll-up
// (regression: session.idle wiped sessionParentCache/sessionTotals for the
// child, so every idle child dropped the parent's "subagents N session(s)" to
// zero until the parent's own idle swept the set).
const t29Ctx = {
  session: {
    get: async () => null,
    context: async () => null,
  },
};
// handleV2Event's lifecycle branches (created / step.ended / idle) run fully
// synchronously before their first await, so the assertions can stay sync.
check("T29 subagent roll-up survives a child idle, swept by the parent idle", () => {
  const { sessionParentCache, sessionTotals } = cacheMod;
  sessionParentCache.delete("ses_KID");
  sessionParentCache.delete("ses_ROOTKID");
  sessionTotals.delete("ses_KID");

  void mod.handleV2Event(t29Ctx, { type: "session.created", data: { sessionID: "ses_ROOTKID" } });
  void mod.handleV2Event(t29Ctx, {
    type: "session.created",
    data: { sessionID: "ses_KID", parentID: "ses_ROOTKID" },
  });
  void mod.handleV2Event(t29Ctx, {
    type: "session.step.ended",
    data: { sessionID: "ses_KID", tokens: { input: 300, output: 20, reasoning: 5 } },
  });
  assert(sessionTotals.get("ses_KID")?.input === 300, "child totals accumulated");

  // A long-lived ROOT must protect its once-captured attribution: without the
  // touch inside the step handler the LRU cap would drop the root first and its
  // children would later be classified as orphan roots. Throttle the live
  // breakdown write first so this assertion never touches the shared state file.
  cacheMod.lastBdWrite.set("ses_ROOTKID", Date.now());
  void mod.handleV2Event(t29Ctx, {
    type: "session.step.ended",
    data: { sessionID: "ses_ROOTKID", tokens: { input: 10, output: 0, reasoning: 0 } },
  });
  assert(
    [...sessionParentCache.keys()].pop() === "ses_ROOTKID",
    `a stepping root must refresh its attribution: ${[...sessionParentCache.keys()].join(",")}`,
  );
  cacheMod.lastBdWrite.delete("ses_ROOTKID");

  void mod.handleV2Event(t29Ctx, { type: "session.idle", data: { sessionID: "ses_KID" } });
  assert(
    sessionParentCache.get("ses_KID") === "ses_ROOTKID",
    "child attribution survives the child's own idle",
  );
  assert(sessionTotals.get("ses_KID")?.input === 300, "child totals survive the child's own idle");
  assert(!mod.lastKnownInputCache.has("ses_KID"), "per-session last-known caches are still wiped");

  // Grand-child: only a recursive sweep can collect it once the child is gone.
  void mod.handleV2Event(t29Ctx, {
    type: "session.created",
    data: { sessionID: "ses_GRANDKID", parentID: "ses_KID" },
  });
  void mod.handleV2Event(t29Ctx, { type: "session.deleted", data: { sessionID: "ses_KID" } });
  assert(!sessionParentCache.has("ses_GRANDKID"), "deleting a child sweeps its sub-subagents");
  assert(!sessionParentCache.has("ses_KID"), "the deleted child is gone");

  // Re-seed a child + grandchild for the parent-idle sweep.
  void mod.handleV2Event(t29Ctx, {
    type: "session.created",
    data: { sessionID: "ses_KID2", parentID: "ses_ROOTKID" },
  });
  void mod.handleV2Event(t29Ctx, {
    type: "session.created",
    data: { sessionID: "ses_GRANDKID2", parentID: "ses_KID2" },
  });
  void mod.handleV2Event(t29Ctx, { type: "session.idle", data: { sessionID: "ses_ROOTKID" } });
  assert(!sessionParentCache.has("ses_KID2"), "parent idle sweeps the child attribution");
  assert(!sessionTotals.has("ses_KID2"), "parent idle sweeps the child totals");
  assert(!sessionParentCache.has("ses_GRANDKID2"), "parent idle sweeps grandchildren too");
});

// T30 - the Desktop RPC wire row must match on all three sides: the JSON Schema
// the GUI validates against (lib/rpc.js), the key list that schema exports, and
// the object the server builds (lib/desktop.js toDesktopRow). This check owns a
// LITERAL key list on purpose: comparing the schema with DESKTOP_ROW_KEYS alone
// would be a tautology (both come from the same object), and a field added only
// to the schema or only to the builder would silently arrive as undefined in
// the panel.
const DESKTOP_ROW_KEYS_EXPECTED = [
  "agent", "assistant", "ctx", "depth", "est", "input", "lifetime", "lifetimeCost", "media", "mediaBytes", "mediaItems",
  "modelID", "other", "parentID", "preCtx", "preDenom", "preSource", "providerID", "reasoning", "reserve",
  "sessionID", "source", "startedAt", "stale", "system", "toolArgs", "toolOut", "toolSchemas",
  "updatedAt", "usable", "user",
].sort();
// 2.1.3: the media metadata rides the same optional set as the other
// upgrade-window keys (an older server does not emit it; the builder still
// always does, flattened to 0).
const DESKTOP_ROW_OPTIONAL_EXPECTED = ["depth", "est", "lifetime", "lifetimeCost", "mediaBytes", "mediaItems", "startedAt"];
const rpcMod = await import(pathToFileURL(join(repoRoot, "lib", "rpc.js")).href);
check("T30 desktop RPC row schema matches the server row builder", () => {
  const schema =
    rpcMod.DesktopContextRpc.methods.family.output.properties.rows.items;
  const schemaKeys = Object.keys(schema.properties).sort();
  assert(
    schemaKeys.join(",") === DESKTOP_ROW_KEYS_EXPECTED.join(","),
    `schema keys drifted: ${schemaKeys.join(",")} vs expected ${DESKTOP_ROW_KEYS_EXPECTED.join(",")}`,
  );
  assert(
    [...rpcMod.DESKTOP_ROW_KEYS].sort().join(",") === schemaKeys.join(","),
    "DESKTOP_ROW_KEYS must list exactly the schema properties",
  );
  assert(
    schema.required.slice().sort().join(",") ===
      schemaKeys
        .filter((key) => !DESKTOP_ROW_OPTIONAL_EXPECTED.includes(key))
        .join(","),
    `every row property except ${DESKTOP_ROW_OPTIONAL_EXPECTED.join("/")} must be required`,
  );
  for (const optionalKey of DESKTOP_ROW_OPTIONAL_EXPECTED) {
    assert(
      !schema.required.includes(optionalKey) &&
        Object.prototype.hasOwnProperty.call(schema.properties, optionalKey),
      `${optionalKey} must be optional (an older server does not emit it)`,
    );
  }
  const row = mod.toDesktopRow({
    sessionID: "ses_DESKTOP",
    parentID: null,
    agent: null,
    modelID: "model-alpha",
    providerID: "test-provider",
    ctxTokens: 10,
    inputTokens: 9,
    usable: null,
    reserve: null,
    categories: { user: 3 },
    source: "snapshot",
    updatedAt: null,
    compactStale: undefined,
  });
  assert(
    Object.keys(row).sort().join(",") === schemaKeys.join(","),
    `builder/schema key mismatch: ${Object.keys(row).sort().join(",")}`,
  );
  assert(row.parentID === "" && row.agent === "", "absent ids flatten to empty strings");
  assert(row.depth === 0, "absent depth flattens to 0");
  assert(row.usable === 0 && row.reserve === 0, "unknown windows flatten to 0");
  assert(row.assistant === 0 && row.other === 0, "absent categories flatten to 0");
  assert(row.updatedAt === "" && row.stale === false, "absent time / stale flag flatten");
  assert(row.lifetime === 0 && row.lifetimeCost === 0, "absent lifetime flattens to 0");
  assert(row.mediaItems === 0 && row.mediaBytes === 0, "absent media flattens to 0 (the builder always emits the optional-on-the-wire keys)");
  assert(row.user === 3 && row.ctx === 10, "present values survive");
});

// T31 - the Desktop data path registers and answers. This is the wiring the GUI
// depends on: registerDesktopRpc -> collectFamilyReports -> toDesktopRow. The
// host itself cannot be exercised here, so the check drives the handler with a
// fake plugin context and a seeded state file (the harness's isolated one).
const t31Seed = { ...mod.readStateSnapshot() };
const t31Entry = (id, parentID, ctxTokens, agent) => ({
  sessionID: id,
  parentID,
  role: parentID ? "sub" : "primary",
  agent,
  model: "model-alpha",
  providerID: "test-provider",
  ctx: ctxTokens,
  input: ctxTokens,
  usable: 84000,
  reserve: 16000,
  categories: {
    user: 40,
    assistant: 20,
    reasoning: 10,
    toolArgs: 5,
    toolOut: 3,
    system: 30,
    toolSchemas: 25,
    other: 1,
  },
  updatedAt: new Date().toISOString(),
});
t31Seed.ses_GUIROOT = t31Entry("ses_GUIROOT", undefined, 2000, null);
t31Seed.ses_GUIKID = t31Entry("ses_GUIKID", "ses_GUIROOT", 800, "explore");
writeFileSync(HARNESS_STATE, JSON.stringify(t31Seed));

const t31Rpc = { handlers: null, definition: null };
// Live lookups are counted so a regression back to "session.get() on every
// poll" cannot pass: the Desktop panel polls this path.
const t31Live = { get: 0, context: 0 };
await mod.registerDesktopRpc({
  rpc: {
    register: async (definition, handlers) => {
      t31Rpc.definition = definition;
      t31Rpc.handlers = handlers;
      return { dispose: async () => {} };
    },
  },
  session: {
    get: async () => {
      t31Live.get++;
      return null;
    },
    context: async () => {
      t31Live.context++;
      return null;
    },
  },
});
const t31Answer = await t31Rpc.handlers.family({ sessionID: "ses_GUIROOT" });
const t31LiveFirst = t31Live.get + t31Live.context;
const t31Poll = await t31Rpc.handlers.family({ sessionID: "ses_GUIROOT" });
const t31LiveSecond = t31Live.get + t31Live.context - t31LiveFirst;
const t31Empty = await t31Rpc.handlers.family({});
// A session this plugin has never measured must not come back as a row of
// zeros: the GUI turns an empty list into "No measurement yet".
const t31Unknown = await t31Rpc.handlers.family({ sessionID: "ses_NEVERSEEN" });
check("T31 desktop RPC registers and answers with the session family", () => {
  assert(t31Rpc.definition?.id === "context-indicator", "contract id");
  assert(typeof t31Rpc.handlers.family === "function", "family handler registered");
  assert(t31Answer.rows.length === 2, `expected 2 rows, got ${t31Answer.rows.length}`);
  const [rootRow, kidRow] = t31Answer.rows;
  assert(rootRow.sessionID === "ses_GUIROOT", "root row first");
  assert(rootRow.parentID === "", "root has no parent id");
  assert(kidRow.sessionID === "ses_GUIKID", "child row follows");
  assert(kidRow.parentID === "ses_GUIROOT", "child keeps its parent link");
  assert(kidRow.agent === "explore", "child agent survives");
  assert(rootRow.user === 40 && rootRow.system === 30, "categories survive");
  assert(rootRow.usable > 0, "usable window resolved");
  assert(t31Empty.rows.length === 0, "a missing sessionID answers with no rows");
  assert(
    typeof t31Answer.maxRows === "number" && t31Answer.maxRows >= 0,
    `the family result must carry the effective row cap (got ${t31Answer.maxRows})`,
  );
  assert(
    t31Answer.maxRows === formatMod.maxFamilyRows(),
    `the server must send the env-effective cap (${t31Answer.maxRows} != ${formatMod.maxFamilyRows()})`,
  );
  assert(
    t31Unknown.rows.length === 0,
    "an unmeasured session answers with no rows, not a zero row",
  );
  assert(t31Poll.rows.length === 2, "a repeated poll answers the same family");
  assert(
    t31LiveSecond === 0,
    `a poll must not re-issue live lookups (${t31LiveSecond} call(s) on the second poll)`,
  );
});

// T32 - a client-context fallback record (rebuilt from persisted messages: no
// system prompt, no tool schemas) must never shadow the hook-measured categories
// in state.json. It used to: a second plugin instance (the Desktop window's,
// which answers the RPC without ever running the request hook) showed system 0,
// tool schemas 0 and their whole mass folded into `other`. Hook data still wins.
const t32State = { ...mod.readStateSnapshot() };
t32State.ses_SNAPSHOT = {
  sessionID: "ses_SNAPSHOT",
  model: "model-alpha",
  providerID: "test-provider",
  agent: "orchestrator",
  ctx: 1000,
  input: 1000,
  usable: 84000,
  categories: {
    user: 100,
    assistant: 50,
    reasoning: 10,
    toolArgs: 20,
    toolOut: 30,
    system: 400,
    toolSchemas: 200,
    other: 190,
  },
  updatedAt: new Date().toISOString(),
};
writeFileSync(HARNESS_STATE, JSON.stringify(t32State));
const t32Ctx = { session: { get: async () => null, context: async () => null } };
mod.breakdownCache.set("ses_SNAPSHOT", {
  userChars: 200,
  assistantChars: 100,
  reasoningChars: 20,
  toolArgsChars: 40,
  toolOutChars: 60,
  toolOutByTool: {},
  systemChars: null,
  toolSchemasChars: null,
  reclaim: null,
  capturedAt: Date.now(),
  source: "client-context",
});
const t32Fallback = await mod.collectSessionReport(
  t32Ctx,
  "ses_SNAPSHOT",
  t32State,
  Date.now() + 2000,
);
mod.breakdownCache.set("ses_SNAPSHOT", {
  userChars: 200,
  assistantChars: 100,
  reasoningChars: 20,
  toolArgsChars: 40,
  toolOutChars: 60,
  toolOutByTool: {},
  systemChars: 2000,
  toolSchemasChars: 1000,
  reclaim: null,
  capturedAt: Date.now(),
  source: "context-hook",
});
const t32Hook = await mod.collectSessionReport(
  t32Ctx,
  "ses_SNAPSHOT",
  t32State,
  Date.now() + 2000,
);
mod.breakdownCache.delete("ses_SNAPSHOT");
check("T32 client-context fallback never shadows hook-measured categories", () => {
  assert(
    t32Fallback.source === "snapshot",
    `expected the snapshot source, got ${t32Fallback.source}`,
  );
  assert(
    t32Fallback.categories.system === 400 &&
      t32Fallback.categories.toolSchemas === 200,
    `system/tool schemas must come from the snapshot, got ${t32Fallback.categories.system}/${t32Fallback.categories.toolSchemas}`,
  );
  assert(
    t32Fallback.categories.other === 190,
    `other must not be inflated by the fallback, got ${t32Fallback.categories.other}`,
  );
  assert(t32Hook.source === "context-hook", `hook source, got ${t32Hook.source}`);
  assert(
    t32Hook.categories.system === 2000,
    `hook categories must still win, got ${t32Hook.categories.system}`,
  );
});

// T33 - the SHARED state file is written by several plugin instances. The
// Desktop window's instance never serves a request, so its breakdown is always
// the client-context fallback; it used to overwrite the hook-measured categories
// (two writes landed 11 ms apart in the field), which is what made the panel show
// "system 0 / tool schemas 0 / other inflated" and could blank user/assistant.
// It also cleared the post-compaction stale mark without ever measuring the new
// context. Hook data must own the entry.
{
  const t33Id = "ses_T33";
  mod.breakdownCache.set(t33Id, {
    userChars: 100,
    assistantChars: 50,
    reasoningChars: 10,
    toolArgsChars: 20,
    toolOutChars: 30,
    toolOutByTool: { read: 30 },
    systemChars: 400,
    toolSchemasChars: 200,
    reclaim: null,
    capturedAt: Date.now(),
    source: "context-hook",
  });
  mod.writeStateFile(t33Id, "model-alpha", "test-provider", 1000, 1000, 0);
  const t33Hook = read()[t33Id];
  // Same session, mirror instance: fallback captured LATER, so a capturedAt
  // comparison alone would let it win.
  mod.breakdownCache.set(t33Id, {
    userChars: 0,
    assistantChars: 0,
    reasoningChars: 5,
    toolArgsChars: 7,
    toolOutChars: 11,
    toolOutByTool: { bash: 11 },
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now() + 5000,
    source: "client-context",
  });
  mod.writeStateFile(t33Id, "model-alpha", "test-provider", 1000, 1000, 0);
  const t33AfterFallback = read()[t33Id];
  // Compaction mark, then ANOTHER fallback write: the stale badge must survive.
  mod.writeStateFile(t33Id, "model-alpha", "test-provider", 1000, 1000, 0, {
    compacted: true,
  });
  mod.writeStateFile(t33Id, "model-alpha", "test-provider", 1000, 1000, 0);
  const t33Stale = read()[t33Id];
  // A session no hook ever measured keeps the fallback numbers (better than none).
  const t33FallbackOnly = "ses_T33F";
  mod.breakdownCache.set(t33FallbackOnly, {
    userChars: 20,
    assistantChars: 10,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "client-context",
  });
  mod.writeStateFile(t33FallbackOnly, "model-alpha", "test-provider", 500, 500, 0);
  const t33Only = read()[t33FallbackOnly];
  mod.breakdownCache.delete(t33Id);
  mod.breakdownCache.delete(t33FallbackOnly);
  check("T33 client-context write never clobbers hook categories or the stale mark", () => {
    assert(t33Hook.source === "context-hook", `hook source, got ${t33Hook.source}`);
    assert(
      t33AfterFallback.categories.user === 100 &&
        t33AfterFallback.categories.assistant === 50 &&
        t33AfterFallback.categories.system === 400 &&
        t33AfterFallback.categories.toolSchemas === 200 &&
        t33AfterFallback.categories.toolOut === 30,
      `hook categories must survive the fallback write, got ${JSON.stringify(t33AfterFallback.categories)}`,
    );
    assert(
      t33AfterFallback.categories.other === 190,
      `other must stay 1000-810=190, got ${t33AfterFallback.categories.other}`,
    );
    assert(
      t33AfterFallback.source === "context-hook",
      `source must stay context-hook, got ${t33AfterFallback.source}`,
    );
    assert(
      t33Stale.compactStale === true,
      "a fallback write must not clear the post-compaction stale mark",
    );
    assert(
      t33Only.categories.user === 20 && t33Only.source === "client-context",
      `fallback-only session keeps its own numbers, got ${JSON.stringify(t33Only.categories)}/${t33Only.source}`,
    );
  });
}

// T34 - the log file is shared but `finalSummaries` is per-process: a snapshot
// rewrite from a different instance used to drop the notes the others had just
// appended (a compaction was recorded in state.json while its COMPACTION note
// vanished from the log). The persisted section must be merged, once.
{
  const stateMod = await import(
    pathToFileURL(join(repoRoot, "lib", "state.js")).href
  );
  const logPath = join(tmpdir(), "oci-prepublish-log.log");
  const oldNote = "[2026-01-01T00:00:00.000Z] COMPACTED session=ses_T34 (auto)";
  writeFileSync(
    logPath,
    [
      "# context-breakdown.log",
      "",
      "## live snapshot",
      "stale line",
      "",
      "## final summaries",
      oldNote,
      "",
    ].join("\n"),
    "utf8",
  );
  stateMod.writeLog(["[new] live snapshot line"]);
  const afterFirst = readFileSync(logPath, "utf8");
  stateMod.writeLog(["[new] live snapshot line"]);
  const afterSecond = readFileSync(logPath, "utf8");
  check("T34 final summaries merge across instances (no wipe, no duplicates)", () => {
    assert(afterFirst.includes(oldNote), "persisted summary line was wiped");
    assert(afterFirst.includes("[new] live snapshot line"), "live snapshot not written");
    assert(
      afterSecond.split(oldNote).length - 1 === 1,
      "merged summary line is duplicated",
    );
  });
}

// T35 - the hook-vs-fallback authority rule must cover every hook-family
// source, not just the V2 context hook: the compaction hook measures the SAME
// request payload (system prompt + tool schemas), the V1 transform hooks do too,
// and a legacy entry written before `source` existed is provable by a non-null
// system / tool-schema estimate. The live log must also print the hook-measured
// state.json entry when THIS instance has no cache entry at all (or only a
// fallback one) instead of a fallback-shaped snapshot.
{
  const v2Mod = await import(pathToFileURL(join(repoRoot, "lib", "v2.js")).href);
  const estimateMod = await import(
    pathToFileURL(join(repoRoot, "lib", "estimate.js")).href
  );
  // The authority set itself: only a source that measured the assembled payload
  // may own the categories. "fallback" (V1 session.messages) and
  // "client-context" (V2) are rebuilds and must never win.
  const hookSources = [
    "context-hook",
    "compaction-hook",
    "transform",
    "system-transform",
  ];
  const nonHookSources = ["fallback", "client-context", "snapshot", null, ""];
  check("T35 isHookSource classifies the authority set", () => {
    for (const s of hookSources) {
      assert(estimateMod.isHookSource(s), `${s} must be hook-family`);
    }
    for (const s of nonHookSources) {
      assert(!estimateMod.isHookSource(s), `${String(s)} must not be hook-family`);
    }
  });

  // (1) compaction-hook owns the categories over a later fallback write.
  const t35Id = "ses_T35";
  mod.breakdownCache.set(t35Id, {
    userChars: 120,
    assistantChars: 60,
    reasoningChars: 10,
    toolArgsChars: 20,
    toolOutChars: 40,
    toolOutByTool: { read: 40 },
    systemChars: 300,
    toolSchemasChars: 100,
    reclaim: null,
    capturedAt: Date.now(),
    source: "compaction-hook",
  });
  mod.writeStateFile(t35Id, "model-alpha", "test-provider", 900, 900, 0);
  mod.breakdownCache.set(t35Id, {
    userChars: 0,
    assistantChars: 0,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now() + 5000,
    source: "client-context",
  });
  mod.writeStateFile(t35Id, "model-alpha", "test-provider", 900, 900, 0);
  const t35Comp = read()[t35Id];

  // (2) V1 transform is hook-family as well.
  const t35V1 = "ses_T35V1";
  mod.breakdownCache.set(t35V1, {
    userChars: 70,
    assistantChars: 30,
    reasoningChars: 0,
    toolArgsChars: 10,
    toolOutChars: 5,
    toolOutByTool: {},
    systemChars: 250,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "transform",
  });
  mod.writeStateFile(t35V1, "model-alpha", "test-provider", 800, 800, 0);
  mod.breakdownCache.set(t35V1, {
    userChars: 0,
    assistantChars: 0,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now() + 5000,
    source: "client-context",
  });
  mod.writeStateFile(t35V1, "model-alpha", "test-provider", 800, 800, 0);
  const t35V1After = read()[t35V1];
  // Restore a hook-shaped cache entry (slightly different user count) so the log
  // test can prove the cache is printed as-is, not the state snapshot.
  mod.breakdownCache.set(t35V1, {
    userChars: 71,
    assistantChars: 30,
    reasoningChars: 0,
    toolArgsChars: 10,
    toolOutChars: 5,
    toolOutByTool: {},
    systemChars: 250,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "transform",
  });

  // (3) legacy entry: no `source`, but a hook-only system estimate.
  const t35Legacy = "ses_T35L";
  const t35LegacyEntry = {
    sessionID: t35Legacy,
    parentID: null,
    role: "main",
    agent: null,
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 700,
    input: 700,
    usable: 1000,
    reserve: 100,
    limit: 1000,
    reasoning: 0,
    categories: {
      user: 90,
      assistant: 40,
      reasoning: 0,
      toolArgs: 10,
      toolOut: 0,
      system: 180,
      toolSchemas: 60,
      other: 320,
    },
    updatedAt: new Date().toISOString(),
  };
  {
    const all = read();
    all[t35Legacy] = t35LegacyEntry;
    writeFileSync(HARNESS_STATE, JSON.stringify(all), "utf8");
  }
  mod.breakdownCache.set(t35Legacy, {
    userChars: 0,
    assistantChars: 0,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now() + 5000,
    source: "client-context",
  });
  mod.writeStateFile(t35Legacy, "model-alpha", "test-provider", 700, 700, 0);
  const t35LegacyAfter = read()[t35Legacy];
  mod.breakdownCache.delete(t35Legacy);

  // (4) live log: a fallback cache entry (or none) is replaced by the
  // hook-measured state.json entry; a hook cache entry is printed as-is.
  mod.breakdownCache.set(t35Id, {
    userChars: 0,
    assistantChars: 0,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "client-context",
  });
  const t35LogFallback = v2Mod
    .buildLiveLinesV2(t35Id, "model-alpha", "test-provider", 0, 900, 0)
    .join("\n");
  mod.breakdownCache.delete(t35Id);
  const t35LogEmpty = v2Mod
    .buildLiveLinesV2(t35Id, "model-alpha", "test-provider", 0, 900, 0)
    .join("\n");
  const t35LogHook = v2Mod
    .buildLiveLinesV2(t35V1, "model-alpha", "test-provider", 800, 800, 0)
    .join("\n");
  mod.breakdownCache.delete(t35V1);

  check("T35 hook-family authority: compaction-hook, V1 transform, legacy entries", () => {
    assert(
      t35Comp.categories.system === 300 &&
        t35Comp.categories.toolSchemas === 100 &&
        t35Comp.categories.user === 120 &&
        t35Comp.source === "compaction-hook",
      `compaction-hook categories must survive a fallback write, got ${JSON.stringify(t35Comp.categories)}/${t35Comp.source}`,
    );
    assert(
      t35V1After.categories.system === 250 &&
        t35V1After.categories.user === 70 &&
        t35V1After.source === "transform",
      `V1 transform entry must survive a fallback write, got ${JSON.stringify(t35V1After.categories)}/${t35V1After.source}`,
    );
    // NOTE: `system`/`toolSchemas` alone would also pass on a regression - the
    // writer inherits null-ish fields from prevEntry. `user` (a fallback-owned
    // category) and the persisted `source` are the discriminating assertions.
    assert(
      t35LegacyAfter.categories.user === 90,
      `legacy hook-measured entry must not be blanked, got ${JSON.stringify(t35LegacyAfter.categories)}`,
    );
    assert(
      t35LegacyAfter.categories.system === 180 &&
        t35LegacyAfter.categories.toolSchemas === 60 &&
        t35LegacyAfter.source === "context-hook",
      `legacy entry must be re-tagged as hook-measured, got ${JSON.stringify(t35LegacyAfter.categories)}/${t35LegacyAfter.source}`,
    );
  });

  check("T35 live log prefers the hook-measured state entry over a fallback", () => {
    for (const [label, text] of [
      ["client-context cache", t35LogFallback],
      ["no cache entry", t35LogEmpty],
    ]) {
      assert(
        text.includes("system      300 (est tokens)"),
        `${label}: system must come from state.json, got:\n${text}`,
      );
      assert(
        text.includes("user        120 (est tokens)"),
        `${label}: user must come from state.json, got:\n${text}`,
      );
      assert(
        text.includes("source      compaction-hook"),
        `${label}: source tag must be the hook one, got:\n${text}`,
      );
      // The residual must be the HOOK's (900 - 650 = 250), not recomputed
      // against this instance's input (0 here, i.e. a mirror that never saw the
      // request: recomputation would print 0). The header counters must come
      // from the same snapshot, otherwise "other = input - sum" contradicts
      // `input=0` right above it.
      assert(
        text.includes("other       250"),
        `${label}: residual must come from the state entry, got:\n${text}`,
      );
      assert(
        text.includes("input=900 snapshot="),
        `${label}: header must borrow the snapshot counters, got:\n${text}`,
      );
    }
    assert(
      t35LogHook.includes("system      250 (est tokens)") &&
        t35LogHook.includes("user        71 (est tokens)"),
      `a hook cache entry must be printed as-is, got:\n${t35LogHook}`,
    );
  });

  // (5) the V1 hooks themselves, not just the classifier: system.transform on
  // top of a `fallback` cache record must re-tag the entry as hook-family (the
  // M1 regression - a fallback tag with a non-null system estimate would let the
  // next fallback overwrite the hook numbers).
  const v1Mod = await import(pathToFileURL(join(repoRoot, "lib", "v1.js")).href);
  const t35V1HookId = "ses_T35V1H";
  mod.breakdownCache.set(t35V1HookId, {
    userChars: 50,
    assistantChars: 20,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now() - 1000,
    source: "fallback",
  });
  const t35V1Plugin = v1Mod.makeV1({
    config: { providers: async () => [] },
  });
  t35V1Plugin["experimental.chat.system.transform"](
    { sessionID: t35V1HookId },
    { system: ["s".repeat(400)] },
  );
  const t35V1HookEntry = mod.breakdownCache.get(t35V1HookId);

  check("T35 V1 system.transform re-tags a fallback record as hook-family", () => {
    assert(
      t35V1HookEntry.source === "system-transform",
      `source must be hook-family, got ${t35V1HookEntry.source}`,
    );
    assert(
      typeof t35V1HookEntry.systemChars === "number" &&
        t35V1HookEntry.systemChars > 0,
      `system estimate must be recorded, got ${t35V1HookEntry.systemChars}`,
    );
    assert(
      t35V1HookEntry.userChars === 50,
      `the fallback categories must be preserved, got ${t35V1HookEntry.userChars}`,
    );
    assert(
      estimateMod.isHookMeasuredEntry({
        categories: { system: t35V1HookEntry.systemChars },
        source: t35V1HookEntry.source,
      }) === true,
      "the merged record must be hook-measured (a later fallback cannot overwrite it)",
    );
  });

  // (6) A hook cache entry whose instance has NO request counters. The categories
  // are real, but `input`/`ctx` are 0 because this instance never completed a
  // step (a mirror that only saw the compaction). Printing `ctx=0` above real
  // categories is worse than useless: the state.json measurement is borrowed
  // whole, and when there is none the header says "?" instead of a fake 0.
  const t36NoState = "ses_T36b_nostate";
  mod.modelLimits.clear();
  capture(() => mod.hydrateModelLimitsFromState());
  mod.breakdownCache.delete(t35Id);
  mod.breakdownCache.set(t35Id, {
    userChars: 120,
    assistantChars: 80,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: 300,
    toolSchemasChars: 100,
    reclaim: null,
    capturedAt: Date.now(),
    source: "context-hook",
  });
  const t36Borrowed = v2Mod
    .buildLiveLinesV2(t35Id, "model-alpha", "test-provider", 0, 0, 0)
    .join("\n");
  mod.breakdownCache.delete(t35Id);

  mod.breakdownCache.set(t36NoState, {
    userChars: 60,
    assistantChars: 40,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "compaction-hook",
  });
  const t36Unknown = v2Mod
    .buildLiveLinesV2(t36NoState, "model-alpha", "test-provider", 0, 0, 0)
    .join("\n");
  mod.breakdownCache.delete(t36NoState);

  // A state entry CAN exist while its counters are 0 (the trailing-event
  // fallback of a mirror writes one without a positive ctx gate). A zero is
  // "unknown", not knowledge: the header must still say "?", and the residual
  // must not be pulled from `other: 0` computed against input 0.
  const t36ZeroSnap = "ses_T36d_zerosnap";
  const t36ZeroState = read();
  t36ZeroState[t36ZeroSnap] = {
    sessionID: t36ZeroSnap,
    parentID: null,
    role: "main",
    agent: null,
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 0,
    input: 0,
    usable: null,
    limit: null,
    reasoning: 0,
    categories: {
      user: 61,
      assistant: 41,
      reasoning: 0,
      toolArgs: 0,
      system: null,
      toolSchemas: null,
      other: 0,
    },
    source: "compaction-hook",
    updatedAt: "2026-10-29T17:00:00.000Z",
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(t36ZeroState), "utf8");
  mod.breakdownCache.set(t36ZeroSnap, {
    userChars: 62,
    assistantChars: 42,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "compaction-hook",
  });
  const t36Zero = v2Mod
    .buildLiveLinesV2(t36ZeroSnap, "model-alpha", "test-provider", 0, 0, 0)
    .join("\n");
  mod.breakdownCache.delete(t36ZeroSnap);
  delete t36ZeroState[t36ZeroSnap];
  writeFileSync(HARNESS_STATE, JSON.stringify(t36ZeroState), "utf8");

  // A ctx-only snapshot: the compaction hook knows the context size but a
  // mirror instance never saw the request, so `input` is genuinely unknown and
  // the residual (`other = input - sum`) must not be printed from a 0 input.
  const t36CtxOnly = "ses_T36e_ctxonly";
  const t36CtxState = read();
  t36CtxState[t36CtxOnly] = {
    sessionID: t36CtxOnly,
    parentID: null,
    role: "main",
    agent: null,
    model: "model-alpha",
    providerID: "test-provider",
    ctx: 500,
    input: 0,
    usable: null,
    limit: null,
    reasoning: 0,
    categories: {
      user: 80,
      assistant: 20,
      reasoning: 0,
      toolArgs: 0,
      system: null,
      toolSchemas: null,
      other: 0,
    },
    source: "compaction-hook",
    updatedAt: "2026-10-29T17:05:00.000Z",
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(t36CtxState), "utf8");
  mod.breakdownCache.set(t36CtxOnly, {
    userChars: 81,
    assistantChars: 21,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: null,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "compaction-hook",
  });
  const t36Ctx = v2Mod
    .buildLiveLinesV2(t36CtxOnly, "model-alpha", "test-provider", 0, 0, 0)
    .join("\n");
  mod.breakdownCache.delete(t36CtxOnly);
  delete t36CtxState[t36CtxOnly];
  writeFileSync(HARNESS_STATE, JSON.stringify(t36CtxState), "utf8");

  // Regression guard: with counters present nothing is borrowed (and the
  // residual is recomputed against the local input, no snapshot tag).
  const t36LocalId = "ses_T36c_local";
  mod.breakdownCache.set(t36LocalId, {
    userChars: 100,
    assistantChars: 60,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: 250,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: Date.now(),
    source: "transform",
  });
  const t36Local = v2Mod
    .buildLiveLinesV2(t36LocalId, "model-alpha", "test-provider", 800, 800, 0)
    .join("\n");
  mod.breakdownCache.delete(t36LocalId);

  check("T36 live log: a hook entry without counters borrows the snapshot or says unknown", () => {
    assert(
      t36Borrowed.includes("input=900 snapshot=") &&
        t36Borrowed.includes("other       250"),
      `a counter-less hook cache must borrow the whole snapshot, got:\n${t36Borrowed}`,
    );
    // The cache says assistant 80, the snapshot 60: only a whole-entry borrow
    // prints 60. Asserting just the counters would also pass a header-only fix.
    assert(
      t36Borrowed.includes("assistant   60 (est tokens)") &&
        !t36Borrowed.includes("assistant   80"),
      `the categories must come from the snapshot too, got:\n${t36Borrowed}`,
    );
    assert(
      !/\bctx=0\b/.test(t36Borrowed) && !/\bcount=0\b/.test(t36Borrowed),
      `the header must not print 0 next to real categories, got:\n${t36Borrowed}`,
    );
    assert(
      t36Unknown.includes("ctx=?/") && t36Unknown.includes("input=?"),
      `without a snapshot the counters must be unknown, got:\n${t36Unknown}`,
    );
    assert(
      t36Unknown.includes("other       n/a (input unknown on this instance)"),
      `the residual must not be fabricated, got:\n${t36Unknown}`,
    );
    assert(
      t36Unknown.includes("user        60 (est tokens)") &&
        t36Unknown.includes("source      compaction-hook"),
      `the local (measured) categories must still be printed, got:\n${t36Unknown}`,
    );
    assert(
      t36Zero.includes("ctx=?/") &&
        t36Zero.includes("input=?") &&
        t36Zero.includes("other       n/a (input unknown on this instance)") &&
        !/\bctx=0\b/.test(t36Zero) &&
        !/\bcount=0\b/.test(t36Zero) &&
        !t36Zero.includes("other       0"),
      `a zero-counter snapshot is still unknown, got:\n${t36Zero}`,
    );
    assert(
      t36Zero.includes("snapshot=2026-10-29T17:00:00.000Z"),
      `a borrowed zero-counter entry must still be stamped, got:\n${t36Zero}`,
    );
    assert(
      t36Ctx.includes("count=500") &&
        t36Ctx.includes("input=?") &&
        t36Ctx.includes("other       n/a (input unknown on this instance)") &&
        !t36Ctx.includes("other       0"),
      `a ctx-only snapshot keeps the window but not a fake input/residual, got:\n${t36Ctx}`,
    );
    assert(
      t36Local.includes("input=800") &&
        !t36Local.includes("snapshot=") &&
        t36Local.includes("other       390"),
      `a local measurement with counters must stay local, got:\n${t36Local}`,
    );
  });
}

// T37 - the denominator rule from opencode 2.2.5 (#60660). Core's inputWindow()
// is `input && context ? min(input, context) : input || context`: a provider
// that reports an input limit ABOVE the context window cannot use it in full,
// because the context also holds the reply. Before 2.2.5 the plugin used
// `input || context`, which overstated the window (and printed a compact-at
// point the host never reaches). These records are seeded directly so the rule
// is covered even if the state fixture changes.
{
  const t37Seed = (modelID, rec) =>
    mod.modelLimits.set(`test-provider:${modelID}`, rec);
  const t37Keys = [];
  try {
    t37Seed("model-window-cap", { context: 200000, input: 300000 });
    t37Keys.push("test-provider:model-window-cap");
    t37Seed("model-input-smaller", { context: 200000, input: 100000 });
    t37Keys.push("test-provider:model-input-smaller");
    t37Seed("model-input-only", { context: 0, input: 200000 });
    t37Keys.push("test-provider:model-input-only");
    t37Seed("model-context-only", { context: 200000, input: 0 });
    t37Keys.push("test-provider:model-context-only");
    t37Seed("model-window-equal", { context: 200000, input: 200000 });
    t37Keys.push("test-provider:model-window-equal");

    check("T37 min(input, context): an input limit above the context window is capped", () => {
      const info = mod.getUsableContext("test-provider", "model-window-cap");
      // input alone would give window 300000 -> reserve 45000 -> usable 255000;
      // the host caps at 200000 -> reserve 30000 -> usable 170000.
      assert(info?.limit === 200000, `window must be min(300000, 200000), got ${info?.limit}`);
      assert(info?.reserved === 30000, `reserve must be 15% of the capped window, got ${info?.reserved}`);
      assert(info?.usable === 170000, `usable must be 170000, got ${info?.usable}`);
    });

    check("T37 min(input, context): a smaller input limit still wins", () => {
      const info = mod.getUsableContext("test-provider", "model-input-smaller");
      assert(info?.limit === 100000, `window must be min(100000, 200000), got ${info?.limit}`);
      // 100000 < 2 * 16000, so the floor applies: 100000 - 16000.
      assert(info?.reserved === 16000, `reserve must be RESERVE_MIN, got ${info?.reserved}`);
      assert(info?.usable === 84000, `usable must be 84000, got ${info?.usable}`);
    });

    check("T37 min(input, context): single-sided limits are unchanged", () => {
      const inputOnly = mod.getUsableContext("test-provider", "model-input-only");
      assert(
        inputOnly?.limit === 200000 && inputOnly?.usable === 170000,
        `input-only must still use 200000, got ${inputOnly?.limit}/${inputOnly?.usable}`,
      );
      const contextOnly = mod.getUsableContext("test-provider", "model-context-only");
      assert(
        contextOnly?.limit === 200000 && contextOnly?.usable === 170000,
        `context-only must still use 200000, got ${contextOnly?.limit}/${contextOnly?.usable}`,
      );
      const equal = mod.getUsableContext("test-provider", "model-window-equal");
      assert(
        equal?.limit === 200000 && equal?.usable === 170000,
        `equal limits must be 200000, got ${equal?.limit}/${equal?.usable}`,
      );
    });

    check("T37 min(input, context): the buffer override applies to the capped window", () => {
      const info = mod.getUsableContext("test-provider", "model-window-cap", 50000);
      // The cap happens first; 50000 < 200000 so the override replaces the share.
      assert(info?.limit === 200000, `window must stay capped, got ${info?.limit}`);
      assert(info?.reserved === 50000, `override must replace the reserve, got ${info?.reserved}`);
      assert(info?.usable === 150000, `usable must be 200000 - 50000, got ${info?.usable}`);
    });
  } finally {
    for (const key of t37Keys) mod.modelLimits.delete(key);
  }
}

// ---------------------------------------------------------------------------
// T38 - configured compaction.buffer (opencode 2.2.5+).
//
// The plugin API exposes no config object, so lib/config.js reads the user's
// own JSONC/JSON file. Covered here: the comment stripper (string-aware), the
// percent/token conversion, the project-over-global precedence, and the wiring
// into getUsableContext (an explicit argument and the env var still win).
// Everything runs against a throwaway XDG_CONFIG_HOME; the live user config is
// never touched.
// ---------------------------------------------------------------------------
{
  const configMod = await import(
    pathToFileURL(join(repoRoot, "lib", "config.js")).href
  );
  const savedXdg = process.env.XDG_CONFIG_HOME;
  const savedEnvBuffer = process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
  const cfgRoot = join(tmpdir(), `oci-t38-${process.pid}-${Date.now()}`);
  const globalDir = join(cfgRoot, "opencode");
  const projectDir = join(globalDir, "project-fixture");
  const writeCfg = (dir, name, body) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), body, "utf8");
  };
  const resetAll = () => {
    configMod.resetConfigCache();
    mod.resetConfiguredBufferCache();
  };
  try {
    delete process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
    // Same directory as the project fixture keeps the walk deterministic: it is
    // a subdirectory of the global dir, which the resolver never scans.
    writeCfg(projectDir, "opencode.jsonc", "{}");
    process.env.XDG_CONFIG_HOME = cfgRoot;

    check("T38 stripJsonc: comments outside strings, strings with // and /* survive", () => {
      const text = [
        "{",
        '  // line comment',
        '  "a": "http://x/*y*/", // trailing',
        "  /* block",
        '     comment */ "b": 1,',
        "}",
      ].join("\n");
      const parsed = JSON.parse(configMod.stripJsonc(text));
      assert(
        parsed.a === "http://x/*y*/" && parsed.b === 1,
        `stripper damaged a string value: ${JSON.stringify(parsed)}`,
      );
    });

    check("T38 stripJsonc: trailing commas are tolerated, string values untouched", () => {
      const parsed = JSON.parse(configMod.stripJsonc('{"a":[1,2,],"b":2,}'));
      assert(parsed.a.length === 2 && parsed.b === 2, "trailing commas not removed");
      // A comma directly before `}` INSIDE a string must not be dropped.
      const str = JSON.parse(configMod.stripJsonc('{"cmd":"x,}","n":1}'));
      assert(str.cmd === "x,}", `a string value was rewritten: ${JSON.stringify(str.cmd)}`);
    });

    check("T38 bufferTokens: percentages and token counts", () => {
      assert(configMod.bufferTokens(200000, "20%") === 40000, "20% of 200000 must be 40000");
      assert(configMod.bufferTokens(200000, "12.5%") === 25000, "12.5% must round to 25000");
      assert(configMod.bufferTokens(200000, "99%") === 198000, "99% must be 198000");
      assert(configMod.bufferTokens(200000, 30000) === 30000, "a token count passes through");
    });

    check("T38 bufferTokens: invalid shapes are ignored, like core", () => {
      for (const bad of ["0%", "100%", "120%", "abc", " 20%", "20", -1, 1.5, 5e9, 1.5e300, null, {}]) {
        assert(
          configMod.bufferTokens(200000, bad) === undefined,
          `must reject ${String(bad)}`,
        );
      }
    });

    check("T38 resolveCompactionBuffer: project beats global, per-file JSONC", () => {
      writeCfg(globalDir, "opencode.jsonc", '{\n  // global\n  "compaction": { "buffer": "10%" },\n}\n');
      resetAll();
      let resolved = configMod.resolveCompactionBuffer();
      assert(resolved.value === "10%", `global buffer expected, got ${String(resolved.value)}`);
      writeCfg(projectDir, "opencode.jsonc", '{ "compaction": { "buffer": 30000 } }');
      resolved = configMod.resolveCompactionBuffer(projectDir);
      assert(resolved.value === 30000, `project buffer must win, got ${String(resolved.value)}`);
      // A project file WITHOUT a buffer must not shadow the global setting.
      writeCfg(projectDir, "opencode.jsonc", '{ "model": "model-alpha" }');
      resolved = configMod.resolveCompactionBuffer(projectDir);
      assert(resolved.value === "10%", `global must survive an unrelated project file, got ${String(resolved.value)}`);
    });

    check("T38 getUsableContext applies the configured percentage buffer", () => {
      mod.modelLimits.set("test-provider:model-configured", { context: 200000, input: 0, output: 32000 });
      writeCfg(globalDir, "opencode.jsonc", '{ "compaction": { "buffer": "20%" } }');
      resetAll();
      const info = mod.getUsableContext("test-provider", "model-configured");
      assert(info?.reserved === 40000, `reserve must be 20% of 200000, got ${info?.reserved}`);
      assert(info?.usable === 160000, `usable must be 160000, got ${info?.usable}`);
    });

    check("T38 getUsableContext: project buffer and env override win in order", () => {
      mod.modelLimits.set("test-provider:model-configured", { context: 200000, input: 0, output: 32000 });
      writeCfg(globalDir, "opencode.jsonc", '{ "compaction": { "buffer": "20%" } }');
      writeCfg(projectDir, "opencode.jsonc", '{ "compaction": { "buffer": 50000 } }');
      resetAll();
      let info = mod.getUsableContext("test-provider", "model-configured", undefined, projectDir);
      assert(info?.reserved === 50000, `project buffer must win over global, got ${info?.reserved}`);
      process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER = "30000";
      info = mod.getUsableContext("test-provider", "model-configured", undefined, projectDir);
      assert(info?.reserved === 30000, `env must win over the config, got ${info?.reserved}`);
      delete process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
      info = mod.getUsableContext("test-provider", "model-configured", 10000, projectDir);
      assert(info?.reserved === 10000, `an explicit argument must win, got ${info?.reserved}`);
    });

    // One server process can host several plugin instances (one per location).
    // The buffer cache is keyed by directory, so two projects must never see
    // each other's `compaction.buffer` in the same second.
    check("T38 two projects do not leak buffers into each other", () => {
      mod.modelLimits.set("test-provider:model-configured", { context: 200000, input: 0, output: 32000 });
      const otherDir = join(cfgRoot, "other-project");
      writeCfg(globalDir, "opencode.jsonc", '{ "compaction": { "buffer": "20%" } }');
      writeCfg(projectDir, "opencode.jsonc", '{ "compaction": { "buffer": 50000 } }');
      writeCfg(otherDir, "opencode.jsonc", '{ "compaction": { "buffer": "10%" } }');
      resetAll();
      const a = mod.getUsableContext("test-provider", "model-configured", undefined, projectDir);
      const b = mod.getUsableContext("test-provider", "model-configured", undefined, otherDir);
      const again = mod.getUsableContext("test-provider", "model-configured", undefined, projectDir);
      assert(a?.reserved === 50000, `project A must keep its own buffer, got ${a?.reserved}`);
      assert(b?.reserved === 20000, `project B must use 10%, got ${b?.reserved}`);
      assert(again?.reserved === 50000, `project A must not inherit B's buffer, got ${again?.reserved}`);
      const globalOnly = mod.getUsableContext("test-provider", "model-configured");
      assert(globalOnly?.reserved === 40000, `no directory must mean global only, got ${globalOnly?.reserved}`);
    });

    check("T38 a buffer >= the window falls back to the default share", () => {
      mod.modelLimits.set("test-provider:model-configured", { context: 200000, input: 0, output: 32000 });
      writeCfg(globalDir, "opencode.jsonc", '{ "compaction": { "buffer": 200000 } }');
      resetAll();
      const info = mod.getUsableContext("test-provider", "model-configured");
      assert(info?.reserved === 30000, `a >= window buffer must be ignored, got ${info?.reserved}`);
    });
  } finally {
    mod.modelLimits.delete("test-provider:model-configured");
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedEnvBuffer === undefined) delete process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER;
    else process.env.OPENCODE_CONTEXT_INDICATOR_COMPACT_BUFFER = savedEnvBuffer;
    resetAll();
    try {
      rmSync(cfgRoot, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup of the throwaway config tree */
    }
  }
}

// ---------------------------------------------------------------------------
// T39 - the TUI composer capsule (`prompt.footer.status`): thresholds and the
// null cases, shared with the Desktop pill. B22 (2.1.1): the tones are anchored
// to the COMPACTION TRIGGER - the share of the usable window still LEFT
// (<= 25% warning, <= 10% danger, boundary inclusive), not the raw occupancy.
// ---------------------------------------------------------------------------
{
  const dataMod = await import(
    pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href
  );

  check("T39 composerStatus: no window -> no capsule", () => {
    assert(dataMod.composerStatus(null) === null, "null entry must be null");
    assert(dataMod.composerStatus({}) === null, "an entry without counters must be null");
    assert(dataMod.composerStatus({ ctx: 1000, usable: 0 }) === null, "usable 0 must be null");
    assert(dataMod.composerStatus({ ctx: 1000, usable: null }) === null, "null usable must be null");
  });

  check("T39 composerStatus: label and compaction-left thresholds (B22)", () => {
    const calm = dataMod.composerStatus({ ctx: 90000, usable: 200000 });
    assert(calm.label === "45% ctx", `label must be 45% ctx, got ${calm?.label}`);
    // 55% of the window left: far from compaction -> neutral.
    assert(calm.tone === undefined, `55% left must stay neutral, got ${calm?.tone}`);
    // Boundary inclusive: exactly 25% left (75% used) is the FIRST warning.
    const warn = dataMod.composerStatus({ ctx: 150000, usable: 200000 });
    assert(warn.label === "75% ctx" && warn.tone === "warning", `25% left must be amber, got ${warn?.label}/${warn?.tone}`);
    // Just above the warning boundary (25.5% left) stays neutral.
    const above = dataMod.composerStatus({ ctx: 149000, usable: 200000 });
    assert(above.tone === undefined, `25.5% left must stay neutral, got ${above?.tone}`);
    // Between the boundaries (15% left) is amber, not red.
    const mid = dataMod.composerStatus({ ctx: 170000, usable: 200000 });
    assert(mid.label === "85% ctx" && mid.tone === "warning", `15% left must be amber, got ${mid?.label}/${mid?.tone}`);
    // Boundary inclusive: exactly 10% left (90% used) is the FIRST danger.
    const danger = dataMod.composerStatus({ ctx: 180000, usable: 200000 });
    assert(danger.label === "90% ctx" && danger.tone === "danger", `10% left must be red, got ${danger?.label}/${danger?.tone}`);
    // Past the usable window: 0 (clamped) left -> danger, label stays honest.
    const over = dataMod.composerStatus({ ctx: 240000, usable: 200000 });
    assert(over.percent === 120 && over.tone === "danger", `120% must stay honest and red, got ${over?.percent}/${over?.tone}`);
  });

  check("T39 composerStatus: rounding matches the displayed percent", () => {
    const edge = dataMod.composerStatus({ ctx: 169200, usable: 200000 }); // 84.6% used
    assert(edge.percent === 85, `84.6% must round to 85, got ${edge?.percent}`);
    // The tone compares the RAW left share (like the Desktop pill): 15.4% left
    // is warning even though the used share in the label rounds to 85%.
    assert(edge.tone === "warning", `15.4% left must stay warning, got ${edge?.tone}`);
  });
}

// ---------------------------------------------------------------------------
// T40 - model-rendered payloads: data FIRST, one trailing imperative. Models
// used to echo the leading "Output the content ... exactly, verbatim" sentence
// into the answer; the instruction must not sit before the data any more.
// ---------------------------------------------------------------------------
{
  const tuiData = await import(
    pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href
  );

  check("T40 taggedPayload: data first, single instruction last", () => {
    const body = "Context 10.0k / 100.0k (10%)\nmodel-alpha . 12:00:00\ncompact at 90.0k";
    const tag = "context-diff";
    const text = mod.taggedPayload(tag, body);
    assert(text.startsWith(`<${tag}>\n`), `${tag}: payload must open the message`);
    assert(text.includes(body), `${tag}: body lost`);
    assert(text.trimEnd().endsWith(mod.REPLY_ONLY), `${tag}: instruction must be the last line`);
    assert(
      text.indexOf(mod.REPLY_ONLY) === text.lastIndexOf(mod.REPLY_ONLY),
      `${tag}: the instruction must appear exactly once`,
    );
    assert(
      text.indexOf(mod.REPLY_ONLY) > text.indexOf(`</${tag}>`),
      `${tag}: the instruction must come AFTER the closing tag`,
    );
    assert(
      text.indexOf(mod.REPLY_ONLY) !== 0,
      `${tag}: nothing may precede the payload`,
    );
    // The imperative must not name the tags or the body: it is the last thing the
    // model reads, and a mention of the tags invites it to echo them. Shorter is
    // better for the same reason - the tail is the easiest thing to paraphrase.
    assert(!/<context-|verbatim/i.test(mod.REPLY_ONLY), "instruction must stay tag-free and short");
    assert(mod.REPLY_ONLY.split("\n").length === 1, "instruction must be one line");
    assert(mod.REPLY_ONLY.length <= 60, `instruction must stay short (${mod.REPLY_ONLY.length} chars)`);
  });

  check("T40 updatedAt: locale-independent HH:MM:SS", () => {
    const iso = "2026-09-29T18:51:54.013Z";
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, "0");
    const expected = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const got = tuiData.updatedAt(iso);
    assert(/^\d{2}:\d{2}:\d{2}$/.test(got), `expected HH:MM:SS, got ${got}`);
    assert(got === expected, `local time mismatch: ${got} != ${expected}`);
    // A fixed width regardless of the host locale (no AM/PM, no dotted form).
    assert(tuiData.updatedAt("2026-09-29T05:06:07.000Z").length === 8, "6h7m7s must still be 8 chars");
    assert(tuiData.updatedAt("") === "?" && tuiData.updatedAt("not-a-date") === "?");
  });

  check("T40 updatedCell: the stale marker survives the width", () => {
    const iso = "2026-09-29T18:51:54.013Z";
    const full = tuiData.updatedCell(iso, false, 10);
    assert(full.length === 10, `fresh cell must fill 10 columns, got ${full.length}`);
    assert(!full.includes("*"), `a fresh row must carry no marker: ${full}`);
    const stale = tuiData.updatedCell(iso, true, 10);
    assert(stale.length === 10, `a stale cell must stay inside the width, got ${stale.length}`);
    assert(stale.endsWith(" *"), `the stale marker must survive: ${stale}`);
    assert(/\d{2}:\d{2}:\d{2}/.test(stale), `the time must not be truncated at 10 columns: ${stale}`);
    // Narrower column: the marker still wins over the time tail (fit() would
    // otherwise cut exactly the marker off and leave a legend with no owner).
    const narrow = tuiData.updatedCell(iso, true, 8);
    assert(narrow.length === 8, `narrow cell must fill 8 columns, got ${narrow.length}`);
    assert(narrow.endsWith(" *"), `narrow stale marker lost: ${narrow}`);
    // B17: the " e" est marker survives the width too (same 2-char budget).
    const est = tuiData.updatedCell(iso, false, 10, true);
    assert(est.length === 10, `est cell must fill 10 columns, got ${est.length}`);
    assert(est.endsWith(" e"), `est marker must survive: ${est}`);
    const estNarrow = tuiData.updatedCell(iso, false, 8, true);
    assert(estNarrow.length === 8, `narrow est cell must fill 8 columns, got ${estNarrow.length}`);
    assert(estNarrow.endsWith(" e"), `narrow est marker lost: ${estNarrow}`);
  });

  check("T86 updatedCell: stale wins over est (a stale row IS measured)", () => {
    const iso = "2026-09-29T18:51:54.013Z";
    const both = tuiData.updatedCell(iso, true, 10, true);
    assert(both.length === 10, `cell must fill 10 columns, got ${both.length}`);
    assert(both.endsWith(" *"), `a stale+est row must show the stale marker: ${both}`);
    assert(!both.endsWith(" e"), `est must not override stale: ${both}`);
  });

  check("T40 contributorLine: unit + readable bucket label", () => {
    const msg = contrib.contributorLine(
      { kind: "asst.text", ref: "14:25", chars: 200, tokensEstimate: 50, tool: "", preview: "" },
      1,
    );
    assert(msg.includes("assistant 14:25 message"), msg);
    assert(msg.endsWith("50 tokens (est)"), `a bare number must carry its unit: ${msg}`);
    const res = contrib.contributorLine(
      { kind: "asst.result", ref: "14:26", chars: 5000, tokensEstimate: 1250, tool: "bash", preview: "" },
      2,
    );
    assert(res.includes("tool result (bash)"), res);
    assert(res.includes("1.3k tokens (est)"), `k-formatted value must carry its unit: ${res}`);
  });
}

// ---------------------------------------------------------------------------
// T41 - a MODEL SWITCH inside one session must not keep reporting the previous
// model's category split: cache reads are model-scoped and the persisted split
// is only inherited while model + provider stay the same.
// ---------------------------------------------------------------------------
{
  check("T41 breakdownForModel: cache reads are model-scoped", () => {
    mod.breakdownCache.set("ses_T41", { userChars: 10, source: "context-hook", model: "model-alpha" });
    assert(mod.breakdownForModel("ses_T41", "model-alpha") !== null, "same model must be served");
    assert(mod.breakdownForModel("ses_T41", "model-beta") === null, "another model must not be served");
    assert(mod.breakdownForModel("ses_T41", "unknown") !== null, "an unknown reader keeps the data");
    mod.breakdownCache.set("ses_T41", { userChars: 10, source: "context-hook" });
    assert(mod.breakdownForModel("ses_T41", "model-beta") !== null, "an untagged legacy entry is tolerated");
    mod.breakdownCache.delete("ses_T41");
    assert(mod.breakdownForModel("ses_T41", "model-alpha") === null, "a missing entry is null");
  });

  const t41Base = {
    sessionID: "ses_T41W", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider", ctx: 1000, input: 1000,
    usable: 170000, limit: 200000, reasoning: 0,
    categories: { user: 11, assistant: 12, reasoning: 0, toolArgs: 0, toolOut: 0, system: 13, toolSchemas: 14, other: 950 },
    source: "context-hook", updatedAt: new Date().toISOString(),
  };
  const t41Bd = (model, over) => ({
    userChars: 500, assistantChars: 40, reasoningChars: 0, toolArgsChars: 0,
    toolOutChars: 0, toolOutByTool: {}, systemChars: 100, toolSchemasChars: 100,
    reclaim: null, capturedAt: Date.now(), source: "context-hook", model,
    ...over,
  });
  writeFileSync(HARNESS_STATE, JSON.stringify({ ses_T41W: t41Base }), "utf8");

  check("T41 writeStateFile: another model's breakdown is not persisted", () => {
    mod.breakdownCache.set(
      "ses_T41W",
      t41Bd("model-beta", { userChars: 9999, assistantChars: 9999, systemChars: null, toolSchemasChars: null }),
    );
    capture(() => mod.writeStateFile("ses_T41W", "model-alpha", "test-provider", 1000, 1000, 0));
    const e = read().ses_T41W;
    assert(e.categories.user === 11, `a model-beta split landed on model-alpha (user=${e.categories.user})`);
    mod.breakdownCache.delete("ses_T41W");
  });

  check("T41 writeStateFile: an unknown provider is not a model switch", () => {
    // A mirror/idle write may persist `providerID: ""` for the same model; the
    // next write that knows the provider must keep the split, not zero it.
    const cur = read();
    cur.ses_T41P = { ...t41Base, sessionID: "ses_T41P", providerID: "" };
    writeFileSync(HARNESS_STATE, JSON.stringify(cur), "utf8");
    capture(() => mod.writeStateFile("ses_T41P", "model-alpha", "test-provider", 1000, 1000, 0));
    const e = read().ses_T41P;
    assert(e.providerID === "test-provider", `provider not learned: ${String(e.providerID)}`);
    assert(e.categories.user === 11, `learning the provider zeroed the split (user=${e.categories.user})`);
    assert(typeof e.usable === "number" && e.usable > 0, `learning the provider dropped the denominator (${String(e.usable)})`);
  });

  check("T41 writeStateFile: a switch uses the new model's split only", () => {
    mod.breakdownCache.set("ses_T41W", t41Bd("model-gamma"));
    capture(() => mod.writeStateFile("ses_T41W", "model-gamma", "test-provider", 2000, 2000, 0));
    let e = read().ses_T41W;
    assert(e.model === "model-gamma", `model not switched: ${e.model}`);
    assert(e.categories.user === 500, `the new model's split must win, got user=${e.categories.user}`);
    // No live breakdown for the NEXT switch: the old split must not be revived.
    mod.breakdownCache.delete("ses_T41W");
    capture(() => mod.writeStateFile("ses_T41W", "model-delta", "test-provider", 3000, 3000, 0));
    e = read().ses_T41W;
    assert(e.model === "model-delta", `model not switched: ${e.model}`);
    assert(e.categories.user === 0, `a switch without a breakdown revived the old split (user=${e.categories.user})`);
    assert(e.categories.system === null, `system must be unknown, not inherited (got ${e.categories.system})`);
  });
}

// ---------------------------------------------------------------------------
// T42 - the panel row layout: growing the `updated` cell (so the stale marker
// always fits) must not push the row past the panel width. The original defect
// was exactly that: updW 8 -> 10 without taking the columns from anywhere, so
// the host clipped the right edge and the marker disappeared again.
// ---------------------------------------------------------------------------
{
  const tuiData = await import(
    pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href
  );
  check("T42 panelLayout: the row keeps the safe column at every width", () => {
    // Sweep, not samples: the safe column used to vanish exactly where the
    // model floor bound (w=60..62 were exact fits), which the sampled points
    // 60/72/80/100/120 could not distinguish from "fine".
    for (let w = 57; w <= 140; w++) {
      const L = tuiData.panelLayout(w);
      const total =
        L.roleW + L.modelW + L.ctxW + L.costW + L.updW + 4 * L.gutter.length;
      assert(
        total <= w - 1,
        `w=${w}: columns sum to ${total}, no safe column (panel is ${w})`,
      );
      assert(total >= w - 3, `w=${w}: layout wastes ${w - total} columns`);
      assert(L.gutter.length === 2, `w=${w}: gutter must stay 2 columns`);
      assert(L.modelW >= 8, `w=${w}: model cell below its 8-column floor`);
      assert(L.roleW >= 12, `w=${w}: role cell below its 12-column floor`);
      assert(L.updW === 10 || L.updW === 8, `w=${w}: unexpected updated width ${L.updW}`);
    }
    // Narrow panel: the updated cell gives up the stale marker's 2 columns
    // instead of pushing the row off the panel.
    assert(tuiData.panelLayout(60).updW === 8, "w=60 must use the 8-column time cell");
    assert(tuiData.panelLayout(72).updW === 10, "w=72 must fit HH:MM:SS + ' *'");
    // The role cell is what pays for the safe column once both floors bind.
    assert(tuiData.panelLayout(60).roleW === 15, "w=60: role must give back 1 column");
    // Undefined/zero width falls back to the 60-column default.
    const fallback = tuiData.panelLayout(undefined);
    assert(fallback.updW === 8 && fallback.modelW === 8, "default layout drifted");
  });
}

// ---------------------------------------------------------------------------
// T43 - `session.deleted` purges the persisted entry (and its subtree). Waiting
// for the 7-day tombstone left dead sessions in the breakdown table, the Desktop
// tab and the /cx picker, and a phantom row has no step left to be filtered by.
// ---------------------------------------------------------------------------
{
  const readRaw = () => JSON.parse(readFileSync(HARNESS_STATE, "utf8"));

  check("T43 pruneSessionState: a deleted session takes its subtree, not its peers", () => {
    writeFileSync(
      HARNESS_STATE,
      JSON.stringify({
        ses_T43root: { sessionID: "ses_T43root", parentID: null, ctx: 10 },
        ses_T43a: { sessionID: "ses_T43a", parentID: "ses_T43root", ctx: 20 },
        ses_T43b: { sessionID: "ses_T43b", parentID: "ses_T43a", ctx: 30 },
        ses_T43peer: { sessionID: "ses_T43peer", parentID: null, ctx: 40 },
      }),
      "utf8",
    );
    assert(mod.pruneSessionState("ses_T43root") === true, "prune must report a write");
    const after = readRaw();
    assert(
      !("ses_T43root" in after) && !("ses_T43a" in after) && !("ses_T43b" in after),
      `subtree survived: ${Object.keys(after).join(",")}`,
    );
    assert(after.ses_T43peer?.ctx === 40, "an unrelated session must survive");
  });

  check("T43 pruneSessionState: unknown and unsafe keys change nothing", () => {
    const before = readFileSync(HARNESS_STATE, "utf8");
    assert(mod.pruneSessionState("ses_T43missing") === false, "a missing session must report no write");
    assert(mod.pruneSessionState("__proto__") === false, "an unsafe key must be rejected");
    assert(readFileSync(HARNESS_STATE, "utf8") === before, "state.json must be untouched");
  });

  check("T43 a deleted child cannot be recreated by a late write", () => {
    // The deleted session's own idle/step may still arrive (or a child may still
    // be running): without the write barrier the row came back - as a ROOT, since
    // the parent cache was cleared too.
    const iso = new Date().toISOString();
    writeFileSync(
      HARNESS_STATE,
      JSON.stringify({
        ses_T43x: { sessionID: "ses_T43x", parentID: null, ctx: 10, updatedAt: iso },
        ses_T43y: { sessionID: "ses_T43y", parentID: "ses_T43x", ctx: 20, updatedAt: iso },
      }),
      "utf8",
    );
    assert(mod.pruneSessionState("ses_T43x") === true, "prune must report a write");
    assert(
      mod.writeStateFile("ses_T43y", "model-alpha", "test-provider", 500, 500, 0) === false,
      "a write for a pruned child must be dropped",
    );
    assert(!("ses_T43y" in readRaw()), "the pruned child was recreated");
  });

  check("T43 an in-memory child of a deleted session is blocked too", () => {
    // A child that has no persisted entry yet is invisible to the disk walk; the
    // in-memory parent cache is the only place it exists before its first write.
    mod.sessionParentCache.set("ses_T43m", "ses_T43p");
    assert(mod.pruneSessionState("ses_T43p") === false, "nothing persisted -> no write");
    assert(
      mod.writeStateFile("ses_T43m", "model-alpha", "test-provider", 700, 700, 0) === false,
      "an unpersisted child of a deleted session must not land as a root",
    );
    assert(!("ses_T43m" in readRaw()), "the unpersisted child was written anyway");
    mod.sessionParentCache.delete("ses_T43m");
  });

  check("T43 a busy lock queues the whole subtree for the next write", () => {
    // The lock file is what makes `pruneSessionState` defer: it cannot read the
    // snapshot, so it must queue the ROOT (the subtree is resolved later under
    // the next write's lock), not a flat id it cannot compute.
    const iso = new Date().toISOString();
    writeFileSync(
      HARNESS_STATE,
      JSON.stringify({
        ses_T43q: { sessionID: "ses_T43q", parentID: null, ctx: 10, updatedAt: iso },
        ses_T43qc: { sessionID: "ses_T43qc", parentID: "ses_T43q", ctx: 20, updatedAt: iso },
        ses_T43keeper: { sessionID: "ses_T43keeper", parentID: null, ctx: 30, updatedAt: iso },
      }),
      "utf8",
    );
    const lockFile = `${HARNESS_STATE}.lock`;
    writeFileSync(lockFile, "busy", "utf8");
    try {
      assert(mod.pruneSessionState("ses_T43q") === false, "a busy lock must defer the delete");
      assert("ses_T43q" in readRaw(), "nothing may be deleted without the lock");
    } finally {
      unlinkSync(lockFile);
    }
    // Any later write replays the queued root and its subtree, under its lock.
    assert(
      mod.writeStateFile("ses_T43keeper", "model-alpha", "test-provider", 900, 900, 0) === true,
      "the replaying write must succeed",
    );
    const after = readRaw();
    assert(!("ses_T43q" in after) && !("ses_T43qc" in after), `queued subtree survived: ${Object.keys(after)}`);
    assert(after.ses_T43keeper?.ctx === 900, "the unrelated session must be written");
    // The replay also armed the barrier for the queued subtree.
    assert(
      mod.writeStateFile("ses_T43qc", "model-alpha", "test-provider", 1000, 1000, 0) === false,
      "a replayed child must be behind the barrier",
    );
  });
}

// T44 - the auto-compaction ceiling mirrors the RELEASED core, not PR text or a
// branch head: reserve = max(floor(window * 0.15), window >= 2 * 16_000 ? 16_000
// : 0). The 200k case is the discriminator: the unreleased `v2` branch (and the
// PR #51271 description) would give 20_000 there, i.e. a compact-at point 10k
// above what the shipped host acts on. Offline, so the daily drift-watch is not
// the only guard.
{
  check("T44 compaction ceiling matches released core (15% / 16k / 2x gate)", () => {
    assert(mod.reserveFor(200000) === 30000, `200k window: ${mod.reserveFor(200000)} != 30000`);
    assert(mod.reserveFor(100000) === 16000, `100k window: ${mod.reserveFor(100000)} != 16000`);
    // Exactly at the gate: floor(32000 * 0.15) = 4800, the floor lifts it to 16k.
    assert(mod.reserveFor(32000) === 16000, `32k window: ${mod.reserveFor(32000)} != 16000`);
    // One token below the gate: the share only (floor(31999 * 0.15) = 4799).
    assert(mod.reserveFor(31999) === 4799, `31999 window: ${mod.reserveFor(31999)} != 4799`);
    // A buffer replaces the whole reserve only while it leaves room.
    assert(mod.reserveFor(200000, 50000) === 50000, "an override must replace the share");
    assert(mod.reserveFor(200000, 200000) === 30000, "a buffer >= window must be ignored");
    assert(mod.reserveFor(0) === null, "a non-positive window must be unmeasurable");
  });
}

// ---------------------------------------------------------------------------
// T45 - family list cap (B1). A measured family held 145 subagent sessions, so
// both surfaces rendered several screens of rows. Both now render the heaviest
// MAX_FAMILY_ROWS children plus ONE tail line, while the pinned total row keeps
// summing EVERY row - the cap must never skew the total it sits above.
// ---------------------------------------------------------------------------
{
  const rootRow = { sessionID: "ses_T45root", ctx: 4000 };
  // 25 children, ctx 100..2500: the heaviest five are the LAST ones in walk
  // order, which is exactly the ordering bug the old list had.
  const kids = Array.from({ length: 25 }, (_, i) => ({
    sessionID: `ses_T45c${i}`,
    ctx: (i + 1) * 100,
  }));
  const family = [rootRow, ...kids];

  check("T45 splitFamily: heaviest children, root not counted, total preserved", () => {
    assert(formatMod.MAX_FAMILY_ROWS === 20, `row cap drifted to ${formatMod.MAX_FAMILY_ROWS}`);
    const split = formatMod.splitFamily(family);
    assert(split.root === rootRow, "the root must stay the first row");
    assert(split.shown.length === 20, `shown ${split.shown.length} != 20`);
    assert(split.hidden.length === 5, `hidden ${split.hidden.length} != 5`);
    assert(split.shown[0].ctx === 2500, "children must be sorted heaviest-first");
    for (let i = 1; i < split.shown.length; i++) {
      assert(split.shown[i - 1].ctx >= split.shown[i].ctx, "shown rows must stay sorted");
    }
    assert(
      split.hidden.every((r) => r.ctx <= 600),
      `the hidden rows are not the lightest: ${split.hidden.map((r) => r.ctx).join(",")}`,
    );
    // 100 + 200 + 300 + 400 + 500
    assert(split.hiddenCtx === 1500, `hiddenCtx ${split.hiddenCtx} != 1500`);
    assert(
      formatMod.sumCtx(family) ===
        formatMod.sumCtx([split.root]) + formatMod.sumCtx(split.shown) + split.hiddenCtx,
      "the cap must not lose a row from the family total",
    );
    // Degenerate inputs: the panel renders whatever the state file hands it.
    assert(formatMod.splitFamily(family, 0).shown.length === 0, "limit 0 shows no children");
    assert(formatMod.splitFamily(family, 0).hidden.length === 25, "limit 0 hides every child");
    assert(formatMod.splitFamily(family, 99).hidden.length === 0, "a limit above the family hides nothing");
    assert(formatMod.splitFamily([]).root === null, "an empty family has no root");
    assert(formatMod.splitFamily(null).shown.length === 0, "a non-array family renders nothing");
    const solo = formatMod.splitFamily([rootRow]);
    assert(
      solo.root === rootRow && solo.shown.length === 0 && solo.hidden.length === 0,
      "a family with no children must render the root alone",
    );
    // The TUI imports the helper through lib/tui-data.js, whose hand-written
    // .d.ts would hide a missing runtime re-export: pin identity, not just type.
    assert(tuiDataMod.splitFamily === formatMod.splitFamily, "tui-data must re-export splitFamily");
    assert(tuiDataMod.MAX_FAMILY_ROWS === formatMod.MAX_FAMILY_ROWS, "tui-data must re-export the cap");
    assert(tuiDataMod.familyTail === formatMod.familyTail, "tui-data must re-export familyTail");
  });

  check("T45 familyTail: one canonical tail for both surfaces", () => {
    // Both surfaces print the SAME builder's output, so pin the exact string the
    // user sees and its worst-case width: every row the shared state file may
    // hold minus the root and the shown rows, a millions-scale sum, 100%.
    const hidden = Array.from(
      { length: cacheMod.STATE_MAX_ENTRIES - 1 - formatMod.MAX_FAMILY_ROWS },
      () => ({ ctx: 1000 }),
    );
    const total = 1000 * hidden.length; // all rows hidden, one window each
    const worst = formatMod.familyTail(hidden, total);
    assert(worst.count === hidden.length, `count ${worst.count} != ${hidden.length}`);
    assert(worst.hiddenCtx === total, `hiddenCtx ${worst.hiddenCtx} != ${total}`);
    assert(worst.percent === 100, `percent ${worst.percent} != 100`);
    assert(
      worst.text.startsWith(`+${hidden.length} more - `),
      `tail must start with the count: "${worst.text}"`,
    );
    assert(worst.text.endsWith(" (100%)"), `tail must end with the share: "${worst.text}"`);
    assert(worst.text.length <= 60, `the tail is ${worst.text.length} columns at the default 60: "${worst.text}"`);
    // The TUI appends " [s: all sessions]" when the host has the picker. The
    // composed line is what the user sees, so it must still fit the 60-column
    // panel: 43 columns in the worst case today.
    const hint = " [s: all sessions]";
    assert(
      (worst.text + hint).length <= 60,
      `the tail plus the picker hint is ${(worst.text + hint).length} columns: "${worst.text}${hint}"`,
    );
    // The tail of the real split above keeps the hidden sum and the family share.
    const split = formatMod.splitFamily(family);
    const tail = formatMod.familyTail(split.hidden, formatMod.sumCtx(family));
    assert(tail.count === 5 && tail.hiddenCtx === 1500, `real tail ${JSON.stringify(tail)}`);
    assert(tail.text === `+5 more - ${formatMod.fmt(1500)} (${tail.percent}%)`, `real tail text "${tail.text}"`);
    // No usable denominator -> no "(NaN%)" and no fake "0%".
    const noTotal = formatMod.familyTail([{ ctx: 200 }, { ctx: 100 }], 0);
    assert(noTotal.percent === null, `percent ${noTotal.percent} for a zero total`);
    assert(!noTotal.text.includes("%"), `a zero total must not print a share: "${noTotal.text}"`);
    assert(formatMod.familyTail([], 0).text === "+0 more - 0", "an empty tail still reads cleanly");
  });
}

// T62 - visible-row cap: MAX_FAMILY_ROWS is the default, the env override is
// honoured (so both surfaces lift the cap without a rebuild), the root is never
// capped, and an explicit huge limit (the Desktop "Show all" path) hides
// nothing.
check("T62 maxFamilyRows: env override caps the family list", () => {
  const key = "OPENCODE_CONTEXT_INDICATOR_MAX_FAMILY_ROWS";
  const prev = process.env[key];
  try {
    delete process.env[key];
    assert(
      formatMod.maxFamilyRows() === 20,
      `default must be 20, got ${formatMod.maxFamilyRows()}`,
    );
    const fam = [{ sessionID: "ses_T62ROOT", ctx: 5000 }];
    for (let i = 0; i < 6; i++) {
      fam.push({ sessionID: `ses_T62_${i}`, ctx: 1000 - i });
    }
    assert(formatMod.splitFamily(fam).shown.length === 6, "default: all 6 children shown");
    process.env[key] = "2";
    assert(formatMod.maxFamilyRows() === 2, "env 2 is honoured");
    const two = formatMod.splitFamily(fam);
    assert(two.shown.length === 2 && two.hidden.length === 4, "env cap keeps 2, hides 4");
    assert(two.root.sessionID === "ses_T62ROOT", "the root is never capped");
    process.env[key] = "garbage";
    assert(formatMod.maxFamilyRows() === 20, "invalid env falls back to 20");
    process.env[key] = "-3";
    assert(formatMod.maxFamilyRows() === 20, "negative env falls back to 20");
    process.env[key] = "0";
    const zero = formatMod.splitFamily(fam);
    assert(zero.shown.length === 0 && zero.hidden.length === 6, "0 hides every child");
    assert(
      formatMod.splitFamily(fam, Number.MAX_SAFE_INTEGER).hidden.length === 0,
      "a huge limit (the Show all path) hides nothing",
    );
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
});

// T63 - family tree depth: the Desktop indents by edges from the root, so a
// direct child is 1 and a grandchild is 2. The walk must survive a cycle, an
// orphan and a missing parent (the panel polls a state file, not a promise).
check("T63 familyDepth: root 0, child 1, grandchild 2, cycle-safe", () => {
  const fam = [
    { sessionID: "ses_T63ROOT", parentID: null },
    { sessionID: "ses_T63A", parentID: "ses_T63ROOT", agent: "build" },
    { sessionID: "ses_T63B", parentID: "ses_T63A", agent: "explore" },
    { sessionID: "ses_T63C", parentID: "ses_T63B" },
    { sessionID: "ses_T63ORPHAN", parentID: "ses_T63MISSING" },
  ];
  assert(formatMod.familyDepth(fam, "ses_T63ROOT") === 0, "root is depth 0");
  assert(formatMod.familyDepth(fam, "ses_T63A") === 1, "direct child is depth 1");
  assert(formatMod.familyDepth(fam, "ses_T63B") === 2, "grandchild is depth 2");
  assert(formatMod.familyDepth(fam, "ses_T63C") === 3, "great-grandchild is depth 3");
  assert(
    formatMod.familyDepth(fam, "ses_T63ORPHAN") === 1,
    "an orphan still counts its one known edge",
  );
  assert(formatMod.familyDepth(fam, "ses_T63UNKNOWN") === 0, "an unknown id answers 0");
  // Old-server fallback (no wire depth): a grandchild behind a phantom
  // intermediate under-counts by the phantom hop - the documented transient
  // cosmetic of a mixed-version install (see the familyDepth contract comment).
  const withPhantom = [
    { sessionID: "ses_T63ROOT", parentID: null },
    { sessionID: "ses_T63G", parentID: "ses_T63PHANTOM" },
  ];
  assert(
    formatMod.familyDepth(withPhantom, "ses_T63G") === 1,
    "the fallback counts only edges present in rows (the phantom hop is not guessed)",
  );
  // A cycle must not hang or recurse forever: A -> B -> A.
  const cyc = [
    { sessionID: "ses_T63X" },
    { sessionID: "ses_T63Y", parentID: "ses_T63Z" },
    { sessionID: "ses_T63Z", parentID: "ses_T63Y" },
  ];
  const d = formatMod.familyDepth(cyc, "ses_T63Y");
  assert(d >= 1 && d <= 32, `a cycle must stay bounded, got ${d}`);
  assert(formatMod.familyDepth([], "ses_ANY") === 0, "an empty family answers 0");
  assert(formatMod.familyDepth(null, "ses_ANY") === 0, "a non-array family answers 0");
  assert(
    formatMod.familyDepth(fam, "ses_T63A", 1) === 1,
    "maxDepth caps the walk",
  );
});

// T64 - family sort modes: tree keeps the input order when no row carries a
// parentID (a flat set has no nesting to apply), size falls back to
// splitFamily's heaviest-first, start sorts by first launch (oldest first),
// recent by last reply (newest first). Unknown timestamps go last in both time
// modes and the input array is never mutated.
check("T64 sortFamilyRows: start/recent order, unknown last, input untouched", () => {
  const rows = [
    { sessionID: "ses_T64A", ctx: 10, startedAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-01T10:05:00.000Z" },
    { sessionID: "ses_T64B", ctx: 900, startedAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T12:00:00.000Z" },
    { sessionID: "ses_T64C", ctx: 50, startedAt: "", updatedAt: "" },
  ];
  const ids = (list) => list.map((r) => r.sessionID);
  assert(
    ids(formatMod.sortFamilyRows(rows, "tree")).join(",") === "ses_T64A,ses_T64B,ses_T64C",
    "a flat set with no parentID keeps the input order",
  );
  assert(
    ids(formatMod.sortFamilyRows(rows, "start")).join(",") === "ses_T64B,ses_T64A,ses_T64C",
    "start sorts oldest first and pushes the unknown last",
  );
  assert(
    ids(formatMod.sortFamilyRows(rows, "recent")).join(",") === "ses_T64B,ses_T64A,ses_T64C",
    "recent sorts newest first and pushes the unknown last",
  );
  assert(
    ids(formatMod.sortFamilyRows(rows, "size")).join(",") === "ses_T64A,ses_T64B,ses_T64C",
    "size is not re-sorted here (splitFamily owns it)",
  );
  assert(rows[0].sessionID === "ses_T64A", "the input array is not mutated");
  assert(formatMod.sortFamilyRows(null, "start").length === 0, "a non-array is safe");
  const both = [
    { sessionID: "ses_X", startedAt: "not a date", updatedAt: "not a date" },
    { sessionID: "ses_Y", startedAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z" },
  ];
  assert(
    ids(formatMod.sortFamilyRows(both, "start"))[0] === "ses_Y",
    "an unparsable timestamp counts as unknown",
  );
});

// T70 - tree mode nests each row directly under its parent (depth-first), so a
// collapsed branch hides the rows rendered right below it. The server's BFS
// order interleaved levels, which left visible carets whose children sat past
// the display cap: expanding them changed nothing. Sibling order stays the input
// order, the root's children (parent not in the slice) are top-level, and a
// parentID cycle never drops a row.
check("T70 sortFamilyRows(tree): depth-first nesting, cycle-safe, input untouched", () => {
  const ids = (list) => list.map((r) => r.sessionID).join(",");
  const nested = [
    { sessionID: "ses_P1", parentID: "ses_root" },
    { sessionID: "ses_P2", parentID: "ses_root" },
    { sessionID: "ses_C1", parentID: "ses_P1" },
    { sessionID: "ses_G1", parentID: "ses_C1" },
    { sessionID: "ses_C2", parentID: "ses_P2" },
  ];
  assert(
    ids(formatMod.sortFamilyRows(nested, "tree")) ===
      "ses_P1,ses_C1,ses_G1,ses_P2,ses_C2",
    "tree follows each parent with its whole subtree, siblings in input order",
  );
  assert(nested[0].sessionID === "ses_P1" && nested.length === 5, "input not mutated / no rows lost");
  // A row with no sessionID (the wire can flatten a bad report to "") must be
  // emitted once, not appended a second time by the cycle sweep.
  const noID = [{ agent: "no-id", ctx: 1 }, ...nested];
  const noIDOrder = formatMod.sortFamilyRows(noID, "tree");
  assert(
    noIDOrder.length === 6 && noIDOrder.filter((r) => r.agent === "no-id").length === 1,
    `an id-less row is emitted exactly once, got ${noIDOrder.length}`,
  );
  // A self-parent and a two-node cycle must all survive, appended after the top.
  const cyclic = [
    { sessionID: "ses_T", parentID: "ses_root" },
    { sessionID: "ses_X", parentID: "ses_Y" },
    { sessionID: "ses_Y", parentID: "ses_X" },
    { sessionID: "ses_S", parentID: "ses_S" },
  ];
  const cyc = formatMod.sortFamilyRows(cyclic, "tree");
  assert(cyc.length === 4, `a parentID cycle must keep every row, got ${cyc.length}`);
  assert(cyc[0].sessionID === "ses_T", "a real top-level row leads the tree");
  // Depth of a nested row still reads from the full row set (the panel indents
  // with it), and the collapsed parent hides exactly its subtree.
  const full = [{ sessionID: "ses_root", parentID: null }, ...nested];
  assert(formatMod.familyDepth(full, "ses_G1") === 3, "grandchild depth is 3");
  const vis = formatMod.familyVisibility(full, new Set(["ses_P1"]));
  assert(
    ids(vis.visible) === "ses_root,ses_P1,ses_P2,ses_C2" && vis.hidden === 2,
    `collapsing P1 hides C1 and G1; got ${ids(vis.visible)}`,
  );
});

// T71 - phantom-collapse: the family walk descends THROUGH a phantom (an
// intermediate session with no measurement), so a measured grandchild arrives
// with parentID = the phantom that is NOT in the row set. resolveFamilyTree
// re-parents it to its nearest measured ancestor and records the true depth, so
// the Desktop tree draws it nested and collapsing the ancestor hides it (the
// reported "a subagent's collapse does nothing" for nested branches).
await b9Check("T71 resolveFamilyTree: grandchild behind a phantom is re-parented + hidden on collapse", async () => {
  const state = {
    ses_root: { sessionID: "ses_root", parentID: null },
    ses_phantom: { sessionID: "ses_phantom", parentID: "ses_root" },
    ses_grand: { sessionID: "ses_grand", parentID: "ses_phantom" },
    ses_direct: { sessionID: "ses_direct", parentID: "ses_root" },
  };
  const reports = [
    { sessionID: "ses_root", parentID: null },
    { sessionID: "ses_grand", parentID: "ses_phantom" },
    { sessionID: "ses_direct", parentID: "ses_root" },
  ];
  formatMod.resolveFamilyTree(reports, state, "ses_root");
  const byId = new Map(reports.map((r) => [r.sessionID, r]));
  assert(
    byId.get("ses_root").depth === 0 && byId.get("ses_root").parentID === "",
    "root depth 0 and no parent",
  );
  assert(
    byId.get("ses_grand").parentID === "ses_root",
    "grandchild re-parented to its nearest measured ancestor",
  );
  assert(
    byId.get("ses_grand").depth === 2,
    `phantom hop counted in the depth (got ${byId.get("ses_grand").depth})`,
  );
  assert(
    byId.get("ses_direct").parentID === "ses_root" && byId.get("ses_direct").depth === 1,
    "a direct child keeps depth 1",
  );
  const vis = formatMod.familyVisibility(reports, new Set(["ses_root"]));
  assert(vis.hidden === 2, `collapsing the root hides both descendants (got ${vis.hidden})`);
  const row = mod.toDesktopRow(byId.get("ses_grand"));
  assert(row.depth === 2 && row.parentID === "ses_root", "toDesktopRow carries the resolved depth/parent");
  // An unreachable orphan still lands under the root instead of floating on top.
  const orphan = [
    { sessionID: "ses_root", parentID: null },
    { sessionID: "ses_orph", parentID: "ses_nowhere" },
  ];
  formatMod.resolveFamilyTree(
    orphan,
    { ses_orph: { sessionID: "ses_orph", parentID: "ses_orph" } },
    "ses_root",
  );
  assert(orphan[1].parentID === "ses_root", "an unreachable orphan lands under the root");
  // A SELF-parent (typical merged/garbage state.json) must not resolve to
  // itself: the contract is "nearest measured ANCESTOR", and a self link would
  // make the branch uncollapsible.
  const selfp = [
    { sessionID: "ses_root", parentID: null },
    { sessionID: "ses_self", parentID: "ses_self" },
  ];
  formatMod.resolveFamilyTree(
    selfp,
    { ses_self: { sessionID: "ses_self", parentID: "ses_self" } },
    "ses_root",
  );
  assert(
    selfp[1].parentID === "ses_root" && selfp[1].depth === 1,
    `a self-parented row lands under the root at depth 1 (got ${selfp[1].parentID}/${selfp[1].depth})`,
  );
  // Depth is clamped to the shared cap so indentation cannot run away on a
  // pathological chain (the familyDepth() fallback clamps at the same value).
  assert(formatMod.FAMILY_DEPTH_CAP === 32, "the shared depth cap is 32");
  const chain = [{ sessionID: "ses_root", parentID: null }];
  const chainState = { ses_root: { sessionID: "ses_root", parentID: null } };
  let prev = "ses_root";
  for (let i = 0; i < 40; i++) {
    const id = `ses_c${i}`;
    chain.push({ sessionID: id, parentID: prev });
    chainState[id] = { sessionID: id, parentID: prev };
    prev = id;
  }
  formatMod.resolveFamilyTree(chain, chainState, "ses_root");
  const deepest = chain[chain.length - 1];
  assert(
    deepest.depth === formatMod.FAMILY_DEPTH_CAP,
    `depth clamps at the cap (got ${deepest.depth})`,
  );

  // End-to-end through the wired collector (not just the pure resolver): a
  // root -> phantom -> measured grandchild chain in the isolated state file must
  // come back with the grandchild re-parented to the root at depth 2.
  const t71Before = read();
  const t71State = { ...t71Before };
  const t71Entry = (id, parentID, ctxTokens) => ({
    sessionID: id,
    parentID,
    role: parentID ? "sub" : "main",
    agent: null,
    model: "model-alpha",
    providerID: "test-provider",
    ctx: ctxTokens,
    input: ctxTokens,
    usable: 84000,
    reserve: 16000,
    categories: {
      user: 1, assistant: 1, reasoning: 0, toolArgs: 0,
      toolOut: 0, system: 1, toolSchemas: 1, other: 0,
    },
    updatedAt: new Date().toISOString(),
  });
  t71State.ses_PH_ROOT = t71Entry("ses_PH_ROOT", undefined, 1000);
  // The phantom: present in the parentID chain but with no measurement, so it is
  // never emitted as a row while the walk still descends through it.
  t71State.ses_PH_MID = {
    sessionID: "ses_PH_MID",
    parentID: "ses_PH_ROOT",
    model: "model-alpha",
    providerID: "test-provider",
  };
  t71State.ses_PH_KID = t71Entry("ses_PH_KID", "ses_PH_MID", 500);
  writeFileSync(HARNESS_STATE, JSON.stringify(t71State));
  // collectFamilyReports is not re-exported from index.js; import the module the
  // Desktop RPC uses directly (ESM shares the same instance as index.js).
  const commandsMod = await import(
    pathToFileURL(join(repoRoot, "lib", "commands.js")).href
  );
  const fam = await commandsMod.collectFamilyReports(mockCtx, "ses_PH_ROOT", 0);
  writeFileSync(HARNESS_STATE, JSON.stringify(t71Before));
  assert(fam.children.length === 1, `only the measured grandchild is emitted (got ${fam.children.length})`);
  assert(fam.children[0].sessionID === "ses_PH_KID", "the measured grandchild is the emitted row");
  assert(fam.children[0].parentID === "ses_PH_ROOT", "collectFamilyReports re-parents it to the measured root");
  assert(fam.children[0].depth === 2, `collectFamilyReports records the true depth (got ${fam.children[0].depth})`);
});

// T72 - B12: the pre-compaction snapshot carries the category split (previously
// only ctx/input were captured), and the report surfaces it for /cx.
await b9Check("T72 preCompaction carries the category split end to end", async () => {
  const cats = {
    user: 120, assistant: 80, reasoning: 40, toolArgs: 10,
    toolOut: 30, system: 50, toolSchemas: 20, other: 5,
  };
  mod.writeStateFile("ses_B12", "model-alpha", "test-provider", 5000, 5000, 0, {
    preCompaction: {
      ctx: 9000,
      input: 8800,
      reasoning: 40,
      categories: cats,
      capturedAt: new Date().toISOString(),
      source: "compaction-hook",
    },
  });
  const e = read().ses_B12;
  assert(e.preCompaction && e.preCompaction.categories, "categories persisted in preCompaction");
  assert(e.preCompaction.categories.user === 120, "a category value survives the write");
  const rep = await mod.collectSessionReport(mockCtx, "ses_B12", read(), 0);
  assert(
    rep.preCompaction && rep.preCompaction.categories && rep.preCompaction.categories.user === 120,
    "the report surfaces the pre-compaction categories for /cx",
  );

  // Borrow path: an instance that never measured the session (no in-memory
  // counters) must reuse the PERSISTED entry's category split with the borrowed
  // ctx - never mix the current payload's split (here a fat 800-char payload)
  // with a borrowed ctx/model. That mixture is the half-borrowed-write hazard.
  const cur = read();
  cur.ses_B12b = {
    sessionID: "ses_B12b", parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 4600, input: 4400, usable: 200000, reserve: null,
    categories: {
      user: 2000, assistant: 1800, reasoning: 0, toolArgs: 100,
      toolOut: 300, system: 100, toolSchemas: 100, other: 0,
    },
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(cur));
  mod.onV2Compaction({
    sessionID: "ses_B12b",
    messages: [
      { role: "user", content: [{ type: "text", text: "x".repeat(400) }] },
      { role: "assistant", content: [{ type: "text", text: "y".repeat(400) }] },
    ],
    system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
  });
  const borrowed = read().ses_B12b;
  assert(
    borrowed.preCompaction && borrowed.preCompaction.categories,
    "the borrow path persists a preCompaction with categories",
  );
  assert(
    borrowed.preCompaction.categories.user === 2000,
    `the borrowed split is the persisted entry's own (got user=${borrowed.preCompaction.categories.user})`,
  );
  assert(
    borrowed.preCompaction.ctx === 4600,
    "the borrowed ctx still comes from the persisted entry",
  );

  // Shape safety: the persisted split is UNTRUSTED state.json input. Garbage
  // values (a string where a number belongs) and an empty object both mean
  // "no split" -> null, never fake zeros claiming every token is `other`.
  const dirty = read();
  const dirtyEntry = (id, categories) => ({
    sessionID: id, parentID: null, role: "main", agent: null,
    model: "model-alpha", providerID: "test-provider",
    ctx: 4600, input: 4400, usable: 200000, reserve: null,
    categories,
    updatedAt: new Date().toISOString(),
  });
  dirty.ses_B12c = dirtyEntry("ses_B12c", { user: "2000", assistant: -5 });
  dirty.ses_B12d = dirtyEntry("ses_B12d", {});
  writeFileSync(HARNESS_STATE, JSON.stringify(dirty));
  const dirtyPayload = {
    messages: [
      { role: "user", content: [{ type: "text", text: "z".repeat(200) }] },
    ],
    system: [], tools: {}, model: { id: "model-alpha", providerID: "test-provider" },
  };
  mod.onV2Compaction({ sessionID: "ses_B12c", ...dirtyPayload });
  mod.onV2Compaction({ sessionID: "ses_B12d", ...dirtyPayload });
  assert(
    read().ses_B12c.preCompaction.categories == null,
    "a non-numeric persisted split normalizes to null",
  );
  assert(
    read().ses_B12d.preCompaction.categories == null,
    "an empty persisted split object stays null",
  );
});

// T65 - the two sort keys survive the shared state file: startedAt is the
// EARLIEST host creation time, firstSeenAt is stamped once and never rewritten,
// and neither is clobbered by a write made from an instance without the cache.
// The report cascade is cache -> entry.startedAt -> entry.firstSeenAt.
await b9Check("T65 startedAt/firstSeenAt: earliest start, first-write stamp, no null clobber", async () => {
  const cacheT65 = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);
  const id = "ses_T65";
  cacheT65.clearSessionTracking(id);
  cacheT65.setSessionStarted(id, "2026-12-01T10:00:00.000Z");
  cacheT65.setSessionStarted(id, "2026-12-01T11:00:00.000Z");
  assert(
    cacheT65.sessionStartedAt(id) === "2026-12-01T10:00:00.000Z",
    "the earliest start wins",
  );
  mod.writeStateFile(id, "model-alpha", "test-provider", 1000, 1100, 0);
  const first = read()[id];
  assert(first.startedAt === "2026-12-01T10:00:00.000Z", `persisted startedAt, got ${first.startedAt}`);
  assert(typeof first.firstSeenAt === "string" && first.firstSeenAt !== "", "firstSeenAt stamped");
  const seen = first.firstSeenAt;

  // Simulate another plugin instance: no in-memory cache for this session.
  cacheT65.clearSessionTracking(id);
  assert(cacheT65.sessionStartedAt(id) == null, "clearSessionTracking drops the start cache");
  mod.writeStateFile(id, "model-alpha", "test-provider", 1200, 1300, 0);
  const second = read()[id];
  assert(second.firstSeenAt === seen, "firstSeenAt is never rewritten");
  assert(
    second.startedAt === "2026-12-01T10:00:00.000Z",
    "a write without the cache keeps the persisted startedAt",
  );

  // A raw entry (another instance / an older build) keeps its startedAt even
  // when this instance has no cache value at all.
  const snap = read();
  snap.ses_T65B = {
    ...snap.ses_T65,
    sessionID: "ses_T65B",
    startedAt: "2026-11-30T09:00:00.000Z",
    firstSeenAt: "2026-11-30T09:00:05.000Z",
    ctx: 500,
    input: 480,
  };
  writeFileSync(HARNESS_STATE, JSON.stringify(snap), "utf8");
  mod.writeStateFile("ses_T65B", "model-alpha", "test-provider", 520, 540, 0);
  const raw = read().ses_T65B;
  assert(raw.startedAt === "2026-11-30T09:00:00.000Z", "raw startedAt is not clobbered");
  assert(raw.firstSeenAt === "2026-11-30T09:00:05.000Z", "raw firstSeenAt is not clobbered");

  // Report cascade: cache first, then the persisted keys.
  cacheT65.setSessionStarted("ses_T65B", "2026-11-29T08:00:00.000Z");
  const withCache = await mod.collectSessionReport(mockCtx, "ses_T65B", read(), 0);
  assert(
    withCache.startedAt === "2026-11-29T08:00:00.000Z",
    `cache wins in the report, got ${withCache.startedAt}`,
  );
  cacheT65.clearSessionTracking("ses_T65B");
  const fromEntry = await mod.collectSessionReport(mockCtx, "ses_T65B", read(), 0);
  assert(
    fromEntry.startedAt === "2026-11-30T09:00:00.000Z",
    `entry.startedAt is the fallback, got ${fromEntry.startedAt}`,
  );
  const snap2 = read();
  delete snap2.ses_T65B.startedAt;
  writeFileSync(HARNESS_STATE, JSON.stringify(snap2), "utf8");
  const fromFirstSeen = await mod.collectSessionReport(mockCtx, "ses_T65B", read(), 0);
  assert(
    fromFirstSeen.startedAt === "2026-11-30T09:00:05.000Z",
    `firstSeenAt is the last fallback, got ${fromFirstSeen.startedAt}`,
  );

  // The cap is part of the fix: without pruneMap() in setSessionStarted the map
  // grows with every enriched session. Fill past the cap and assert it holds.
  cacheT65.clearSessionTracking(id);
  cacheT65.clearSessionTracking("ses_T65B");
  cacheT65.sessionStartedCache.clear();
  for (let i = 0; i < cacheT65.MAX_TRACKED_SESSIONS + 40; i++) {
    cacheT65.setSessionStarted(`ses_T65CAP${i}`, "2026-12-01T00:00:00.000Z");
  }
  assert(
    cacheT65.sessionStartedCache.size === cacheT65.MAX_TRACKED_SESSIONS,
    `startedAt cache must stay capped, got ${cacheT65.sessionStartedCache.size}`,
  );
  cacheT65.sessionStartedCache.clear();
});

// ---------------------------------------------------------------------------
// T46 - state.json retention (B2). The old blind `sort(updatedAt).slice(256)`
// cut SINGLE rows, and a missing intermediate row hides its whole subtree from
// the parentID walk, while a missing root drops the family from /cx and the
// Desktop panel. Retention is now family-aware: whole families, freshest first,
// bounded by rows (STATE_MAX_ENTRIES) and bytes (STATE_MAX_BYTES).
// ---------------------------------------------------------------------------
{
  const stateMod = await import(pathToFileURL(join(repoRoot, "lib", "state.js")).href);
  // Timestamps are relative to now: the writer prunes entries untouched for
  // PRUNE_AFTER_MS (7 days) before it evicts anything, so a fixed calendar date
  // would make the integration seed vanish for the wrong reason.
  const nowMs = Date.now();
  const iso = (offsetSec) => new Date(nowMs + offsetSec * 1000).toISOString();
  // A chain family: row 0 is the root, every other row points at its predecessor
  // (the shape a deep subagent tree writes).
  const mkChain = (rootId, n, baseSec) => {
    const out = {};
    for (let i = 0; i < n; i++) {
      const id = `${rootId}_${i}`;
      out[id] = {
        sessionID: id,
        parentID: i === 0 ? null : `${rootId}_${i - 1}`,
        updatedAt: iso(baseSec + i),
        ctx: 100 + i,
      };
    }
    return out;
  };
  const bytesOf = (entry) => Buffer.byteLength(JSON.stringify(entry), "utf8");
  // Bytes a family occupies in the serialised file, on the implementation's
  // basis: `"<id>":<entry>,` per row (key, colon, entry, comma). Summing entries
  // only - the first version of this test - is exactly the under-count the byte
  // cap had, so the test must not use it. The two outer braces belong to the
  // file, not to a family: the writer passes `Buffer.byteLength(rawText)` which
  // includes them, and `selectStateSurvivors` compares family sums against that.
  const familyBytes = (fam) =>
    Object.keys(fam).reduce(
      (n, id) => n + Buffer.byteLength(JSON.stringify(id), "utf8") + 1 + bytesOf(fam[id]) + 1,
      0,
    );

  check("T46 selectStateSurvivors: a measured-size family is kept or dropped whole", () => {
    // Two 146-row families = 292 rows. The 1.9.x 256-row slice silently deleted
    // rows from the MIDDLE of one of them.
    const all = { ...mkChain("ses_T46a", 146, 0), ...mkChain("ses_T46b", 146, 10_000) };
    // Under the real caps nothing is evicted (and this is the fast path).
    const kept = stateMod.selectStateSurvivors(all);
    assert(kept.keep.size === 292, `kept ${kept.keep.size} of 292 rows`);
    assert(kept.dropped.length === 0, `dropped ${JSON.stringify(kept.dropped)}`);
    assert(kept.oversized === null, "nothing is oversized here");
    // Force the GROUPING path (a row cap the pair cannot satisfy): the freshest
    // family must survive all 146 rows and the older one must go as a unit - a
    // per-row slice would keep 200 mixed rows instead.
    const capped = stateMod.selectStateSurvivors(all, { maxEntries: 200, maxBytes: 1e9 });
    assert(capped.keep.size === 146, `grouped cap kept ${capped.keep.size} rows, expected 146`);
    assert(
      [...capped.keep].every((id) => id.startsWith("ses_T46b_")),
      "the freshest family must be the survivor",
    );
    assert(
      capped.dropped.length === 1 && capped.dropped[0].rows === 146 && capped.dropped[0].reason === "rows",
      `bad grouped drop ${JSON.stringify(capped.dropped)}`,
    );
  });

  check("T46 selectStateSurvivors: eviction takes whole families, freshest first", () => {
    const all = { ...mkChain("ses_T46c", 3, 0), ...mkChain("ses_T46d", 3, 5_000), ...mkChain("ses_T46e", 3, 9_000) };
    const kept = stateMod.selectStateSurvivors(all, { maxEntries: 4, maxBytes: 1e9 });
    const keptIds = [...kept.keep].sort();
    assert(
      keptIds.join(",") === ["ses_T46e_0", "ses_T46e_1", "ses_T46e_2"].join(","),
      `the freshest family must be kept whole, got ${keptIds.join(",")}`,
    );
    // Never split: an older family is dropped as a unit, and the walk never
    // resumes later (an older family cannot replace a fresher one).
    assert(kept.dropped.length === 2, `dropped ${kept.dropped.length} families, expected 2`);
    for (const d of kept.dropped) {
      assert(d.rows === 3 && d.reason === "rows", `bad drop record ${JSON.stringify(d)}`);
    }
  });

  check("T46 selectStateSurvivors: byte cap and the oversized single family", () => {
    const famA = mkChain("ses_T46f", 3, 9_000); // freshest
    const famB = mkChain("ses_T46g", 3, 0);
    const bytesA = familyBytes(famA);
    const all = { ...famA, ...famB };
    // A fits exactly, B does not: B is dropped for BYTES, A is not oversized.
    const exact = stateMod.selectStateSurvivors(all, { maxEntries: 1024, maxBytes: bytesA });
    assert(exact.keep.size === 3, `kept ${exact.keep.size} rows under the byte cap`);
    assert(exact.keptBytes === bytesA, `keptBytes ${exact.keptBytes} != ${bytesA}`);
    assert(exact.oversized === null, "a family that fits must not be flagged oversized");
    assert(
      exact.dropped.length === 1 && exact.dropped[0].reason === "bytes" && exact.dropped[0].root === "ses_T46g_0",
      `bad byte drop ${JSON.stringify(exact.dropped)}`,
    );
    // A alone is larger than the cap: kept WHOLE anyway (soft cap - a split
    // family is worse than a large file) and flagged, so the write can log it.
    const over = stateMod.selectStateSurvivors(all, { maxEntries: 1024, maxBytes: bytesA - 1 });
    assert(over.keep.size === 3, "the freshest family must be kept even when oversized");
    assert(over.oversized?.root === "ses_T46f_0", `oversized ${JSON.stringify(over.oversized)}`);
    assert(over.dropped.every((d) => d.reason === "bytes"), "the rest is dropped for bytes");
    // The cap is a FAMILY budget, not a row budget: 3 real rows cost more than
    // their entry JSON (keys + separators), so a cap equal to the entries-only
    // sum must drop A as oversized. This is the regression the under-count hid.
    const entriesOnly = Object.values(famA).reduce((n, e) => n + bytesOf(e), 0);
    const under = stateMod.selectStateSurvivors(all, { maxEntries: 1024, maxBytes: entriesOnly });
    assert(
      under.keep.size === 3 && under.oversized?.root === "ses_T46f_0",
      `an entries-only cap must not fit the family: ${JSON.stringify(under.oversized)}`,
    );
  });

  check("T46 selectStateSurvivors: a missing parent row is not an orphan split", () => {
    // state.json is shared and pruned independently: a family whose root row is
    // gone must still be grouped by its topmost EXISTING row, or the surviving
    // rows look like unrelated roots and the cap can split them.
    const all = {
      ses_T46p_child: { parentID: "ses_T46p_gone", updatedAt: iso(9_000), ctx: 10 },
      ses_T46p_grand: { parentID: "ses_T46p_child", updatedAt: iso(9_002), ctx: 20 },
      // Fresher than the CHILD (but older than the grandchild): a per-row slice
      // would keep {grand, q_0} and orphan the child, so this fixture tells the
      // family walk apart from the old row-at-a-time behaviour.
      ses_T46q_0: { parentID: null, updatedAt: iso(9_001), ctx: 30 },
    };
    const kept = stateMod.selectStateSurvivors(all, { maxEntries: 2, maxBytes: 1e9 });
    assert(
      [...kept.keep].sort().join(",") === "ses_T46p_child,ses_T46p_grand",
      `a family with a missing root must stay whole, got ${[...kept.keep].join(",")}`,
    );
    // The drop record names the topmost existing row, not the missing id.
    assert(
      kept.dropped.length === 1 && kept.dropped[0].root === "ses_T46q_0",
      `bad drop ${JSON.stringify(kept.dropped)}`,
    );
    // A missing-root chain is still ONE family when it fits: nothing is dropped.
    const fits = stateMod.selectStateSurvivors(all, { maxEntries: 1024, maxBytes: 1e9 });
    assert(fits.keep.size === 3 && fits.dropped.length === 0, "nothing fits-to-drop here");
  });

  check("T46 selectStateSurvivors: a node hanging off a cycle shares its family", () => {
    // A cycle has no root; the canonical member must be taken from the CYCLE, not
    // from the whole ancestor chain. Otherwise a node that merely points INTO the
    // cycle (and sorts before its members) becomes its own "root": the cap can
    // then drop the cycle family and keep that node, leaving a dangling parentID.
    const all = {
      ses_T46cyc_0leaf: { parentID: "ses_T46cyc_a", updatedAt: iso(9_000) },
      ses_T46cyc_a: { parentID: "ses_T46cyc_b", updatedAt: iso(0) },
      ses_T46cyc_b: { parentID: "ses_T46cyc_a", updatedAt: iso(0) },
    };
    const kept = stateMod.selectStateSurvivors(all, { maxEntries: 2, maxBytes: 1e9 });
    assert(
      kept.keep.size === 3 && kept.dropped.length === 0,
      `cycle + hanging node must be one family, kept ${[...kept.keep].join(",")} dropped ${JSON.stringify(kept.dropped)}`,
    );
    assert(kept.oversized?.rows === 3, "the single family is kept whole past the row cap");
  });

  check("T46 selectStateSurvivors: the row being written is pinned", () => {
    // state.json is user-writable: a row stamped in the future outranks `now` in
    // the freshness order. The writer must still persist the measurement it just
    // took, or it reports success while dropping its own row.
    const all = {
      ses_T46pin_future: { parentID: null, updatedAt: iso(86_400) },
      ses_T46pin_live: { parentID: null, updatedAt: iso(0) },
    };
    const noPin = stateMod.selectStateSurvivors(all, { maxEntries: 1, maxBytes: 1e9 });
    assert(
      noPin.keep.has("ses_T46pin_future") && !noPin.keep.has("ses_T46pin_live"),
      "without a pin the future row wins the single slot",
    );
    const pin = stateMod.selectStateSurvivors(all, {
      maxEntries: 1,
      maxBytes: 1e9,
      pinned: "ses_T46pin_live",
    });
    assert(
      pin.keep.has("ses_T46pin_live") && !pin.keep.has("ses_T46pin_future"),
      `the pinned row must survive: kept ${[...pin.keep].join(",")}`,
    );
  });

  check("T46 writer: a stale family is pruned whole, not row by row", () => {
    // The tombstone prune used to delete rows by their own updatedAt, so a stale
    // parent with one resumed (fresh) child was deleted while the child survived
    // as a fake root - the same orphan the cap eviction must never create. A
    // family goes only when its NEWEST row is stale, and then all of it goes.
    const stale = mkChain("ses_T46stale", 3, -(10 * 24 * 3600)); // 10 days old
    const resumed = mkChain("ses_T46mix", 2, -(9 * 24 * 3600));
    resumed["ses_T46mix_1"].updatedAt = iso(60); // the child was resumed: fresh
    const seed = { ...stale, ...resumed };
    writeFileSync(HARNESS_STATE, JSON.stringify(seed), "utf8");
    const errs = quietErr(() => {
      mod.writeStateFile("ses_T46prune", "model-alpha", "test-provider", 100, 100, 0);
    });
    const after = JSON.parse(readFileSync(HARNESS_STATE, "utf8"));
    assert(
      ["ses_T46stale_0", "ses_T46stale_1", "ses_T46stale_2"].every((id) => !(id in after)),
      "the stale family must be pruned as a unit",
    );
    assert(
      "ses_T46mix_0" in after && "ses_T46mix_1" in after,
      "a family with one fresh row must survive the prune whole",
    );
    assert("ses_T46prune" in after, "the live row must be persisted");
    // Pruning is a silent operation by design (it is expiry, not eviction), but
    // it must never delete a row of a family that is still alive.
    assert(errs.every((l) => !l.includes("evicted")), `unexpected eviction: ${errs.join(" | ")}`);
  });

  check("T46 writer: the byte cap is enforced on the merged file", () => {
    // Three families of two rows each; every row is padded to ~0.2x the byte
    // cap, so two families fit (~0.8x) and three do not (~1.2x). The row cap is
    // far away, so the writer must evict on BYTES - and it must measure the file
    // it is about to write (raw text + the row being written), not the entries
    // alone.
    const pad = "x".repeat(Math.floor(cacheMod.STATE_MAX_BYTES * 0.2));
    const famOld = mkChain("ses_T46bOld", 2, -10_800);
    const famMid = mkChain("ses_T46bMid", 2, -7_200);
    const famNew = mkChain("ses_T46bNew", 2, -3_600);
    for (const row of [...Object.values(famOld), ...Object.values(famMid), ...Object.values(famNew)]) {
      row.pad = pad;
    }
    const seed = { ...famOld, ...famMid, ...famNew };
    writeFileSync(HARNESS_STATE, JSON.stringify(seed), "utf8");
    const errs = quietErr(() => {
      mod.writeStateFile("ses_T46bWrite", "model-alpha", "test-provider", 100, 100, 0);
    });
    const after = JSON.parse(readFileSync(HARNESS_STATE, "utf8"));
    assert("ses_T46bWrite" in after, "the live row must be persisted");
    assert(
      Object.keys(famNew).every((id) => id in after) && Object.keys(famMid).every((id) => id in after),
      "the two freshest families must survive whole",
    );
    assert(
      Object.keys(famOld).every((id) => !(id in after)),
      "the oldest family must be evicted as a unit under the byte cap",
    );
    assert(
      errs.some((l) => l.includes("evicted 1 family") && l.includes(", bytes)")),
      `the eviction must be logged with its reason, got: ${errs.join(" | ")}`,
    );
  });

  check("T46 selectStateSurvivors: a parentID cycle terminates and stays whole", () => {
    // state.json is user-writable: a cycle must not hang the write.
    const all = {
      cyc_a: { parentID: "cyc_b", updatedAt: iso(9_000) },
      cyc_b: { parentID: "cyc_a", updatedAt: iso(9_000) },
      old_root: { parentID: null, updatedAt: iso(0) },
    };
    const kept = stateMod.selectStateSurvivors(all, { maxEntries: 2, maxBytes: 1e9 });
    assert(
      [...kept.keep].sort().join(",") === "cyc_a,cyc_b",
      `a cycle must be kept as one group, got ${[...kept.keep].join(",")}`,
    );
    assert(kept.dropped.length === 1 && kept.dropped[0].root === "old_root", "the older row must go");
  });

  check("T46 writer: a >cap seed is trimmed without orphaning a subtree", () => {
    // Two equal families sized so each alone fits the row cap but both together
    // exceed it, then one live write: the file is over the row cap, so the
    // oldest family must be evicted ENTIRELY and the survivors must still form a
    // closed parentID chain.
    const per = Math.floor(cacheMod.STATE_MAX_ENTRIES * 0.55);
    const seed = { ...mkChain("ses_T46old", per, -7200), ...mkChain("ses_T46new", per, -3600) };
    writeFileSync(HARNESS_STATE, JSON.stringify(seed), "utf8");
    let wrote = null;
    const errs = quietErr(() => {
      wrote = mod.writeStateFile("ses_T46write", "model-alpha", "test-provider", 100, 100, 0);
    });
    assert(wrote === true, "the write must succeed");
    assert(
      errs.some((l) => l.includes("evicted 1 family")),
      `the eviction must be logged, got: ${errs.join(" | ")}`,
    );
    const after = JSON.parse(readFileSync(HARNESS_STATE, "utf8"));
    const ids = Object.keys(after);
    assert(ids.length === per + 1, `kept ${ids.length} rows, expected 1 live + ${per} newest`);
    assert("ses_T46write" in after, "the live row must be persisted");
    assert(
      Object.keys(seed)
        .filter((k) => k.startsWith("ses_T46new"))
        .every((k) => k in after),
      "the freshest family must survive whole",
    );
    assert(
      Object.keys(seed)
        .filter((k) => k.startsWith("ses_T46old"))
        .every((k) => !(k in after)),
      "the evicted family must be gone as a whole, not row by row",
    );
    const present = new Set(ids);
    for (const [id, entry] of Object.entries(after)) {
      if (entry?.parentID != null) {
        assert(present.has(entry.parentID), `orphan ${id}: parent ${entry.parentID} was evicted`);
      }
    }
  });

  check("T46 selectStateSurvivors: random forests never split a family", () => {
    // Property test over 40 deterministic random forests (seeded LCG, so a
    // failure is reproducible). The contract under test is the invariant, not
    // one hand-picked shape: a row and its existing parent are either both kept
    // or both dropped, and more than one family survives only while the row cap
    // holds. This is what "never split" means for every reader of the file.
    let seed = 0x2f6e2b1;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const rootOf = (all, id) => {
      const seen = new Set();
      let cur = id;
      while (!seen.has(cur)) {
        seen.add(cur);
        const parent = all[cur]?.parentID;
        if (typeof parent !== "string" || !Object.prototype.hasOwnProperty.call(all, parent)) {
          return cur;
        }
        cur = parent;
      }
      return [...seen].sort()[0]; // cycle: same canonical rule as the walk
    };
    for (let round = 0; round < 40; round++) {
      let all = {};
      const familyCount = 1 + Math.floor(rnd() * 5);
      for (let f = 0; f < familyCount; f++) {
        const size = 1 + Math.floor(rnd() * 10);
        let prev = null;
        for (let i = 0; i < size; i++) {
          const id = `pr${round}_${f}_${i}`;
          all[id] = { parentID: prev, updatedAt: iso(Math.floor(rnd() * 1e6)), ctx: 1 + i };
          prev = id;
        }
      }
      // Drop some parents from the input: the topmost existing row becomes a root
      // (a family can be split by an INDEPENDENT prune, and grouping must cope).
      for (const [id, entry] of Object.entries(all)) {
        if (entry.parentID != null && rnd() < 0.2) delete all[entry.parentID];
      }
      const total = Object.keys(all).length;
      const cap = 1 + Math.floor(rnd() * total);
      const kept = stateMod.selectStateSurvivors(all, { maxEntries: cap, maxBytes: 1e9 });

      // 1. Partition: every row is kept or reported as dropped, none vanishes.
      for (const id of Object.keys(all)) {
        const inKeep = kept.keep.has(id);
        const inDrop = kept.dropped.some((d) => d.root === rootOf(all, id));
        assert(inKeep || inDrop, `round ${round}: ${id} is neither kept nor in a dropped family`);
      }
      // 2. Parent closure: a kept row never loses a parent that still exists.
      for (const [id, entry] of Object.entries(all)) {
        if (entry.parentID == null) continue;
        if (!Object.prototype.hasOwnProperty.call(all, entry.parentID)) continue;
        assert(
          kept.keep.has(id) === kept.keep.has(entry.parentID),
          `round ${round}: ${id} and its parent ${entry.parentID} were split`,
        );
      }
      // 3. Caps: over the row cap only a single family may survive (soft cap).
      if (kept.keep.size > cap) {
        const roots = new Set([...kept.keep].map((id) => rootOf(all, id)));
        assert(roots.size === 1, `round ${round}: ${roots.size} families survived a cap of ${cap}`);
      }
    }
  });

  check("T46 writer: 120 merge/evict cycles never orphan a kept row", () => {
    // Soak the actual decision loop, not one snapshot: six families grow a row at
    // a time while a small cap keeps evicting. At EVERY step the survivors must
    // still be closed families and the freshly measured row must be present.
    // A family whose rows were all evicted is re-rooted by the next write (the
    // real host can resume a child of a row the cap already dropped), so the
    // invariant is: a kept row never loses a parent that IS in the file.
    const CAP = 40;
    let all = {};
    for (let f = 0; f < 6; f++) {
      const root = `soak${f}_0`;
      all[root] = { sessionID: root, parentID: null, updatedAt: iso(0), ctx: 1 };
    }
    const newestIn = (map, f) => {
      let best = null;
      let bestTs = "";
      for (const [id, e] of Object.entries(map)) {
        if (!id.startsWith(`soak${f}_`)) continue;
        const ts = String(e.updatedAt || "");
        if (ts > bestTs) {
          bestTs = ts;
          best = id;
        }
      }
      return best;
    };
    for (let step = 1; step <= 120; step++) {
      const f = step % 6;
      const id = `soak${f}_${step}`;
      all[id] = { sessionID: id, parentID: newestIn(all, f), updatedAt: iso(step), ctx: 1 };
      const kept = stateMod.selectStateSurvivors(all, { maxEntries: CAP, maxBytes: 1e9 });
      assert(kept.keep.has(id), `step ${step}: the row just written was evicted`);
      const survivors = {};
      for (const sid of kept.keep) survivors[sid] = all[sid];
      for (const [sid, entry] of Object.entries(survivors)) {
        if (entry.parentID == null) continue;
        assert(
          survivors[entry.parentID] !== undefined,
          `step ${step}: kept row ${sid} lost its parent ${entry.parentID}`,
        );
      }
      assert(
        kept.keep.size <= CAP || new Set([...kept.keep].map((sid) => sid.split("_")[0])).size === 1,
        `step ${step}: ${kept.keep.size} rows over a cap of ${CAP}`,
      );
      all = survivors;
    }
  });
}

// ---------------------------------------------------------------------------
// T47 - recursive V1 subagent rollup (B3). `aggregateSubagents` only followed
// DIRECT children, so a grandchild - now the normal shape of a deep family -
// was invisible, and the sequential fetch grew with the family. It is now a
// bounded breadth-first walk; the caps and the cycle guard are what keep a
// user-writable/host-driven tree from fanning out RPCs forever.
// ---------------------------------------------------------------------------
{
  const v1Mod = await import(pathToFileURL(join(repoRoot, "lib", "v1.js")).href);
  const assistant = (input) => ({
    info: {
      role: "assistant",
      modelID: "model-alpha",
      providerID: "test-provider",
      tokens: { input, output: 10, reasoning: 5 },
    },
  });
  // Minimal stand-in for the V1 client: only the two calls the walk makes.
  // `delayMs` makes `messages` settle asynchronously so a sequential loop and a
  // wave loop can be told apart by the observed in-flight count.
  const mkClient = (tree, opts = {}) => {
    const calls = { children: 0, messages: 0 };
    const flight = { inFlight: 0, maxInFlight: 0 };
    return {
      calls,
      flight,
      session: {
        children: async ({ path: { id } }) => {
          calls.children++;
          if (opts.failChildren?.has(id)) throw new Error(`children ${id}`);
          return (tree[id] || []).map((child) => ({ id: child }));
        },
        messages: async ({ path: { id } }) => {
          calls.messages++;
          flight.inFlight++;
          flight.maxInFlight = Math.max(flight.maxInFlight, flight.inFlight);
          try {
            if (opts.delayMs) await new Promise((resolve) => setTimeout(resolve, opts.delayMs));
            if (opts.failMessages?.has(id)) throw new Error(`messages ${id}`);
            return [assistant(1000)];
          } finally {
            flight.inFlight--;
          }
        },
      },
    };
  };

  // (a) 3-level tree: root -> a,b -> c -> d.
  const treeA = { ses_T47rootA: ["ses_T47a", "ses_T47b"], ses_T47a: ["ses_T47c"], ses_T47c: ["ses_T47d"] };
  const clientA = mkClient(treeA);
  const resA = await v1Mod.aggregateSubagents(clientA, "ses_T47rootA");

  check("T47 aggregateSubagents: walks grandchildren, per-child depth", () => {
    assert(resA.count === 4, `visited ${resA.count} sessions, expected 4 (a, b, c, d)`);
    assert(
      resA.input === 4000 && resA.output === 40 && resA.reasoning === 20,
      `aggregates must sum every visited session: in=${resA.input} out=${resA.output} r=${resA.reasoning}`,
    );
    assert(
      JSON.stringify(resA.levels) === JSON.stringify([2, 1, 1]),
      `levels ${JSON.stringify(resA.levels)} != [2,1,1]`,
    );
    const byId = new Map(resA.perChild.map((c) => [c.id, c]));
    assert(byId.get("ses_T47a")?.depth === 1, "a direct child is depth 1");
    assert(byId.get("ses_T47c")?.depth === 2, "a grandchild is depth 2");
    assert(byId.get("ses_T47d")?.depth === 3, "a great-grandchild is depth 3");
    // Every child, deep or not, reports the SAME per-child fill formula (the
    // last assistant message's overflow count), not a depth-dependent one.
    const fillOf = (id) => byId.get(id)?.input;
    assert(fillOf("ses_T47d") > 0, `a deep child reported no fill: ${fillOf("ses_T47d")}`);
    assert(
      fillOf("ses_T47d") === fillOf("ses_T47a"),
      `per-child fill differs by depth: ${fillOf("ses_T47d")} vs ${fillOf("ses_T47a")}`,
    );
    assert(clientA.calls.messages === 4, `fetched ${clientA.calls.messages} message lists, expected 4`);
    assert(resA.truncated?.depth === false, "a 3-level tree is not truncated");
  });

  // (b) depth cap: a 5-level chain must stop at depth 3.
  const chain = { ses_T47rootB: ["ses_T47n1"], ses_T47n1: ["ses_T47n2"], ses_T47n2: ["ses_T47n3"], ses_T47n3: ["ses_T47n4"], ses_T47n4: ["ses_T47n5"] };
  const resB = await v1Mod.aggregateSubagents(mkClient(chain), "ses_T47rootB");

  // (c) session cap: 80 children, at most 64 sessions.
  const wide = { ses_T47rootC: Array.from({ length: 80 }, (_, i) => `ses_T47w${i}`) };
  const resC = await v1Mod.aggregateSubagents(mkClient(wide), "ses_T47rootC");

  // (c2) the cap counts PROCESSED + QUEUED sessions. A cap that looked only at
  // the queue let a deep fan-out enqueue one session per processed node, so the
  // walk still visited the whole tree; a two-level fan-out is the discriminator.
  const deepWide = {
    ses_T47rootC2: ["ses_T47dwA"],
    ses_T47dwA: Array.from({ length: 70 }, (_, i) => `ses_T47dw${i}`),
  };
  const resC2 = await v1Mod.aggregateSubagents(mkClient(deepWide), "ses_T47rootC2");

  check("T47 aggregateSubagents: depth and session caps are reported", () => {
    assert(resB.count === 3, `depth cap: visited ${resB.count}, expected 3`);
    assert(resB.truncated?.depth === true, "a 5-level chain must report truncation");
    assert(resC.count === 64, `session cap: visited ${resC.count}, expected 64`);
    assert(resC.truncated?.count === true, "80 children must report the session cap");
    assert(resC.truncated?.dropped === 16, `dropped ${resC.truncated?.dropped}, expected 16`);
    // The walk must not fetch messages for sessions it did not take.
    assert(resC.perChild.length === 64, `perChild holds ${resC.perChild.length} rows, expected 64`);
    // Two levels: A (depth 1) + 63 grandchildren = the cap, not 1 + 70.
    assert(resC2.count === 64, `deep fan-out visited ${resC2.count}, expected 64`);
    assert(resC2.truncated?.count === true, "a deep fan-out above the cap must report truncation");
    assert(resC2.truncated?.dropped === 7, `deep fan-out dropped ${resC2.truncated?.dropped}, expected 7`);
    assert(
      JSON.stringify(resC2.levels) === JSON.stringify([1, 63, 0]),
      `deep fan-out levels ${JSON.stringify(resC2.levels)} != [1,63,0]`,
    );
  });

  // (d) cycle: a child that points back at an already visited session.
  const cycle = { ses_T47rootD: ["ses_T47x"], ses_T47x: ["ses_T47rootD", "ses_T47y"], ses_T47y: [] };
  const resD = await v1Mod.aggregateSubagents(mkClient(cycle), "ses_T47rootD");

  // (e) one failing child must not abort the walk.
  const treeE = { ses_T47rootE: ["ses_T47bad", "ses_T47good"], ses_T47good: ["ses_T47deep"] };
  const resE = await v1Mod.aggregateSubagents(
    mkClient(treeE, { failMessages: new Set(["ses_T47bad"]) }),
    "ses_T47rootE",
  );

  // (f) a children() failure at an intermediate level hides everything below it.
  // The rollup is then PARTIAL and must say so; silently reporting a smaller
  // family is the exact failure mode this release fixes.
  const treeF = { ses_T47rootF: ["ses_T47f1"], ses_T47f1: ["ses_T47f2"], ses_T47f2: [] };
  const resF = await v1Mod.aggregateSubagents(
    mkClient(treeF, { failChildren: new Set(["ses_T47f1"]) }),
    "ses_T47rootF",
  );

  // (g) bounded concurrency: 12 children, 5 ms per messages call. A sequential
  // loop never has more than one call in flight; the wave implementation has to
  // reach the documented bound (4) and must never exceed it.
  const wideG = { ses_T47rootG: Array.from({ length: 12 }, (_, i) => `ses_T47g${i}`) };
  const clientG = mkClient(wideG, { delayMs: 5 });
  const resG = await v1Mod.aggregateSubagents(clientG, "ses_T47rootG");

  // (h) diamond: two parents share one child. The child must be visited and
  // counted once, and its tokens must not double-count through both parents.
  const diamond = {
    ses_T47rootH: ["ses_T47hA", "ses_T47hB"],
    ses_T47hA: ["ses_T47hC"],
    ses_T47hB: ["ses_T47hC"],
    ses_T47hC: [],
  };
  const clientH = mkClient(diamond);
  const resH = await v1Mod.aggregateSubagents(clientH, "ses_T47rootH");

  // (i) exact cap boundary: 64 children fit, the 65th must be dropped. A cap
  // that is off by one passes every "wide" test but silently loses a session.
  const atCap = { ses_T47rootI: Array.from({ length: 64 }, (_, i) => `ses_T47i${i}`) };
  const resI = await v1Mod.aggregateSubagents(mkClient(atCap), "ses_T47rootI");
  const overCap = { ses_T47rootJ: Array.from({ length: 65 }, (_, i) => `ses_T47j${i}`) };
  const resJ = await v1Mod.aggregateSubagents(mkClient(overCap), "ses_T47rootJ");

  check("T47 aggregateSubagents: cycle-safe, one failing child does not abort", () => {
    assert(resD.count === 2, `cycle: visited ${resD.count}, expected 2 (x, y)`);
    assert(
      resD.perChild.filter((c) => c.id === "ses_T47rootD").length === 0,
      "the root must never be reported as its own subagent",
    );
    assert(resE.count === 3, `failure: visited ${resE.count}, expected 3`);
    assert(
      resE.perChild.some((c) => c.id === "ses_T47deep"),
      "a grandchild of a healthy sibling must still be aggregated",
    );
    assert(
      !resE.perChild.some((c) => c.id === "ses_T47bad"),
      "a child whose messages failed has no measurements to report",
    );
    assert(resE.input === 2000, `failed child must contribute nothing: in=${resE.input}`);
  });

  check("T47 aggregateSubagents: a children() failure is reported, not hidden", () => {
    // Only f1 is visible; f2 is unreachable because f1.children threw. The
    // rollup is partial, and the toast/log must be able to say so.
    assert(resF.count === 1, `children failure: visited ${resF.count}, expected 1`);
    assert(resF.truncated?.error === true, "a children() failure must set truncated.error");
    assert(resF.truncated?.depth === false && resF.truncated?.count === false, "no cap was hit here");
    assert(resF.perChild.length === 1, "the reachable child is still measured");
    // The flag is part of the result shape on EVERY path (the log reads it).
    assert(resA.truncated?.error === false, "the flag must be present and false on a healthy tree");
  });

  check("T47 aggregateSubagents: message fetches run in bounded waves", () => {
    assert(resG.count === 12, `concurrency tree visited ${resG.count}, expected 12`);
    assert(clientG.calls.messages === 12, `fetched ${clientG.calls.messages} message lists, expected 12`);
    // SUBAGENT_CONCURRENCY is 4: reached (a sequential loop peaks at 1) and not
    // exceeded (an unbounded Promise.all over 12 would peak at 12).
    assert(clientG.flight.maxInFlight === 4, `max in flight ${clientG.flight.maxInFlight}, expected 4`);
    assert(resG.input === 12000, `waves must not lose a record: in=${resG.input}`);
  });

  check("T47 aggregateSubagents: a diamond counts the shared child once", () => {
    // A and B both report C as a child (a resumed branch, or two parents in the
    // host data). A walk without a visited set double-counts C's tokens and
    // reports it twice in perChild, inflating both the total and the family list.
    assert(resH.count === 3, `diamond visited ${resH.count}, expected 3 (A, B, C)`);
    assert(resH.input === 3000, `diamond must sum each session once: in=${resH.input}`);
    const ids = resH.perChild.map((c) => c.id).sort();
    assert(
      ids.join(",") === "ses_T47hA,ses_T47hB,ses_T47hC",
      `diamond perChild ${ids.join(",")}`,
    );
    assert(clientH.calls.messages === 3, `diamond fetched ${clientH.calls.messages} message lists, expected 3`);
    assert(
      JSON.stringify(resH.levels) === JSON.stringify([2, 1, 0]),
      `diamond levels ${JSON.stringify(resH.levels)} != [2,1,0]`,
    );
  });

  check("T47 aggregateSubagents: the session cap boundary is exact", () => {
    // 64 = the cap, 65 = one over. "Wide" tests (80 children) pass with a cap
    // that is off by one in either direction; only the boundary pins it.
    assert(resI.count === 64, `64 children: visited ${resI.count}, expected 64`);
    assert(resI.perChild.length === 64, `64 children: perChild ${resI.perChild.length}`);
    assert(resI.truncated?.count === false, "64 children must not report truncation");
    assert(resI.truncated?.dropped === 0, `64 children dropped ${resI.truncated?.dropped}`);
    assert(resJ.count === 64, `65 children: visited ${resJ.count}, expected 64`);
    assert(resJ.truncated?.count === true, "65 children must report truncation");
    assert(resJ.truncated?.dropped === 1, `65 children dropped ${resJ.truncated?.dropped}, expected 1`);
    assert(resJ.perChild.length === 64, "the dropped child must not be measured");
  });
}

// ---------------------------------------------------------------------------
// T48 - the capped in-process maps are recency-ordered (LRU by last WRITE).
// A plain Map keeps a re-written key in its ORIGINAL slot, so pruneMap() used to
// evict a session that was still reporting ahead of one that had gone idle.
// ---------------------------------------------------------------------------
{
  const cacheMod = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);
  const dedupMod = await import(pathToFileURL(join(repoRoot, "lib", "dedup.js")).href);

  check("T48 recency maps: a re-written key survives the cap", () => {
    // The class itself: set() on an existing key must move it to the tail.
    const m = new cacheMod.RecencyMap();
    m.set("a", 1); m.set("b", 2); m.set("c", 3);
    m.set("a", 10);
    assert([...m.keys()].join(",") === "b,c,a", `order after re-set: ${[...m.keys()].join(",")}`);
    assert(m.get("a") === 10 && m.size === 3, "value and size must be unchanged by the move");

    // pruneMap trims the front, so with recency order the coldest key goes first.
    dedupMod.pruneMap(m, 2);
    assert([...m.keys()].join(",") === "c,a", `after prune: ${[...m.keys()].join(",")}`);
    assert(m.has("a"), "the hot key must survive the cap");

    // Every Map INSTANCE exported by lib/cache.js is a capped map. Derive the
    // list from the module, so a NEW plain `new Map()` cache fails here instead
    // of slipping through a hardcoded list; the literal count is the second half
    // of the pin (adding a cache is a deliberate act, update both).
    const exportedMaps = Object.entries(cacheMod)
      .filter(([, value]) => value instanceof Map)
      .map(([name]) => name);
    assert(
      exportedMaps.length === 24,
      `capped map count ${exportedMaps.length}, expected 24: ${exportedMaps.join(",")}`,
    );
    const plain = exportedMaps.filter((name) => !(cacheMod[name] instanceof cacheMod.RecencyMap));
    assert(plain.length === 0, `not recency-ordered: ${plain.join(",")}`);
    // Consumers still see a Map (iteration, get/set/delete, size).
    assert(cacheMod.breakdownCache instanceof Map, "RecencyMap must stay a Map");

    // Parent attribution is captured ONCE (session.created), so the map would be
    // FIFO for a long-lived root without an explicit recency refresh. The helper
    // must move an existing key to the tail and must never invent one.
    const parents = cacheMod.sessionParentCache;
    const backup = [...parents];
    try {
      parents.clear();
      parents.set("ses_oldroot", null);
      parents.set("ses_leaf", "ses_oldroot");
      cacheMod.touchSessionParent("ses_oldroot");
      assert(
        [...parents.keys()].join(",") === "ses_leaf,ses_oldroot",
        `touch order: ${[...parents.keys()].join(",")}`,
      );
      assert(parents.get("ses_oldroot") === null, "a null parentID must be preserved");
      cacheMod.touchSessionParent("ses_missing");
      assert(!parents.has("ses_missing"), "touch must not invent an entry");
    } finally {
      // Restore the shared map exactly as it was for the checks that follow.
      parents.clear();
      for (const [key, value] of backup) parents.set(key, value);
    }
  });
}

// ---------------------------------------------------------------------------
// T49 - claim keys bind to the EVENT identity, not to the local clock (B4).
// Mirrored plugin instances process the same logical event at slightly
// different times; a processing-time bucket straddling a boundary would hand
// the two instances different keys and let both log the event.
// ---------------------------------------------------------------------------
{
  const dedupMod = await import(pathToFileURL(join(repoRoot, "lib", "dedup.js")).href);

  check("T49 eventClaimKey: event identity first, 5s bucket last resort", () => {
    // Tier 1: ids (the v2 envelope id, then the v1-style properties.id).
    assert(
      dedupMod.eventClaimKey("final", { id: "ev_1" }, "ses_a", "", 0) === "final:ses_a:ev_1",
      "an envelope id must win",
    );
    assert(
      dedupMod.eventClaimKey("final", { properties: { id: "p_1" } }, "ses_a", "", 0) ===
        "final:ses_a:p_1",
      "a properties.id must win",
    );
    // An empty id is not an identity: keeping it would collapse every event of
    // the session onto one key.
    assert(
      dedupMod.eventClaimKey("final", { id: "" }, "ses_a", "", 60_000) ===
        `final:ses_a:${Math.floor(60_000 / dedupMod.EVENT_CLAIM_BUCKET_MS)}`,
      "an empty id must fall through to the bucket",
    );
    // An id equal to the session id is just as useless as an empty one: it
    // would turn the key into a session constant for the whole marker TTL.
    assert(
      dedupMod.eventClaimKey("final", { id: "ses_a" }, "ses_a", "", 60_000) ===
        `final:ses_a:${Math.floor(60_000 / dedupMod.EVENT_CLAIM_BUCKET_MS)}`,
      "an id equal to the session id must fall through to the bucket",
    );
    // Tier 2: timestamps, envelope or payload, string or number, scope-aware.
    assert(
      dedupMod.eventClaimKey("final", { time: "2026-11-23T10:00:00Z" }, "ses_a", "", 0) ===
        "final:ses_a:2026-11-23T10:00:00Z",
      "an envelope time must bind",
    );
    assert(
      dedupMod.eventClaimKey("err", { data: { time: 1732348800000 } }, "ses_a", "Timeout", 0) ===
        "err:ses_a:Timeout:1732348800000",
      "a payload time must bind with the scope part",
    );
    // Tier 3: identity-free event -> deterministic short bucket.
    assert(
      dedupMod.eventClaimKey("final", {}, "ses_a", "", 12_345_678) === "final:ses_a:2469",
      "an identity-free event must use the 5s bucket",
    );
    // A forgotten nowMs must fall back to the clock, never bake NaN into the
    // key (a NaN bucket would be one constant key per session).
    assert(
      /^final:ses_a:\d+$/.test(
        dedupMod.eventClaimKey("final", {}, "ses_a", "", undefined),
      ),
      "a missing nowMs must fall back to the clock, never to NaN",
    );
    // The same event builds the SAME key regardless of the local clock: that is
    // the property that keeps mirrored instances on one marker.
    const ev = { id: "ev_dup" };
    assert(
      dedupMod.eventClaimKey("final", ev, "ses_a", "", 1) ===
        dedupMod.eventClaimKey("final", ev, "ses_a", "", 1_999_999_999_999),
      "the same event must map to one key regardless of the local clock",
    );
  });
}

// ---------------------------------------------------------------------------
// T50 - the cross-instance claim behind those keys: the same logical idle
// claimed by a second instance must lose; a distinct event on the same session
// must still claim. (The dedup-dir env var points at the harness scratch dir
// since the earlier state-file block.)
// ---------------------------------------------------------------------------
{
  const dedupMod = await import(pathToFileURL(join(repoRoot, "lib", "dedup.js")).href);

  check("T50 claimOnce: a second claim of the same idle event loses", () => {
    const dir = process.env.OPENCODE_CONTEXT_INDICATOR_DEDUP_DIR;
    const key = dedupMod.eventClaimKey("final", { id: "ev_t50" }, "ses_t50", "", 0);
    assert(dedupMod.claimOnce(key, dir) === true, "the first claim must win");
    assert(
      dedupMod.claimOnce(key, dir) === false,
      "a second claim of the same event must lose",
    );
    const next = dedupMod.eventClaimKey("final", { id: "ev_t50b" }, "ses_t50", "", 0);
    assert(dedupMod.claimOnce(next, dir) === true, "a distinct event must still claim");
  });
}

// ---------------------------------------------------------------------------
// T87/T88 (2.1.0) - the tombstone store (B6/B5) and the est pre-check (nit-1).
// ---------------------------------------------------------------------------
{
  const stateMod = await import(pathToFileURL(join(repoRoot, "lib", "state.js")).href);

  check("T87 TombstoneStore: re-add refreshes recency, cap evicts the oldest", () => {
    const s = new stateMod.TombstoneStore(2, 60_000);
    s.add("a");
    s.add("b");
    s.add("a"); // B5: re-add moves "a" to the tail instead of keeping its slot
    s.add("c"); // cap overflow must evict "b" (now the oldest), not "a"
    assert(s.has("a") && s.has("c"), `a and c must survive, got ${[...s].join(",")}`);
    assert(!s.has("b"), "b must be the oldest and evicted");
    assert(s.size === 2, `size must stay at the cap, got ${s.size}`);
  });

  check("T87b TombstoneStore: membership expires after the TTL", () => {
    const s = new stateMod.TombstoneStore(10, 0); // expires immediately
    s.add("x");
    assert(!s.has("x"), "an entry past its TTL must not be a tombstone");
    assert(s.size === 0, `expired entries must be pruned, got ${s.size}`);
    const s2 = new stateMod.TombstoneStore(10, 60_000);
    s2.add("y");
    assert(s2.has("y"), "a fresh entry must still be a tombstone");
  });

  check("T88 nit-1: an est write is refused before the lock when a real entry exists", () => {
    // Seed the shared file with a REAL (non-est) measurement for the session.
    writeFileSync(
      HARNESS_STATE,
      JSON.stringify({
        ses_nit1: {
          sessionID: "ses_nit1",
          model: "model-alpha",
          providerID: "test-provider",
          ctx: 100,
          input: 100,
          updatedAt: new Date().toISOString(),
        },
      }),
      "utf8",
    );
    // Hold a FRESH lock: the old code would reach acquireLock, burn its retries
    // and log "state lock busy". The pre-check must return BEFORE that, i.e. the
    // refusal has to be independent of (and faster than) the lock path.
    const lockPath = `${HARNESS_STATE}.lock`;
    writeFileSync(lockPath, "held-by-test", "utf8");
    const logBefore = (() => {
      try {
        return readFileSync(process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE, "utf8");
      } catch {
        return "";
      }
    })();
    let written;
    try {
      written = stateMod.writeStateFile(
        "ses_nit1",
        "model-alpha",
        "test-provider",
        1,
        1,
        0,
        { est: true },
      );
    } finally {
      try { unlinkSync(lockPath); } catch { /* already gone */ }
    }
    assert(written === false, "an est write must be refused before the lock");
    const logAfter = (() => {
      try {
        return readFileSync(process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE, "utf8");
      } catch {
        return "";
      }
    })();
    assert(
      !/state lock busy[^\n]*ses_nit1/.test(logAfter.slice(logBefore.length)),
      "the refusal must happen before acquireLock (no lock-busy log)",
    );
    const entry = read()["ses_nit1"];
    assert(entry && entry.est !== true, "the est flag must not be set on a real row");
    assert(entry.ctx === 100, `the real numbers must survive, got ${entry.ctx}`);
  });

  check("T88b nit-1: an est write is ALLOWED over an existing est entry", () => {
    // The inverse of the guard: an estimate must be refreshable (est -> est).
    // A `=== true` typo in the pre-check would freeze the first estimate forever.
    writeFileSync(
      HARNESS_STATE,
      JSON.stringify({
        ses_nit1b: {
          sessionID: "ses_nit1b",
          model: "model-alpha",
          providerID: "test-provider",
          ctx: 50,
          input: 50,
          est: true,
          updatedAt: new Date().toISOString(),
        },
      }),
      "utf8",
    );
    const written = stateMod.writeStateFile(
      "ses_nit1b",
      "model-alpha",
      "test-provider",
      70,
      70,
      0,
      { est: true },
    );
    assert(written === true, "an est write over an est entry must commit");
    const entry = read()["ses_nit1b"];
    assert(entry && entry.est === true, "the refreshed estimate must keep the est flag");
    assert(entry.ctx === 70, `the estimate must refresh, got ${entry.ctx}`);
  });
}

// ---------------------------------------------------------------------------
// T89-T100 (2.1.1) - Round 15 run-end dedup (session.idle and
// session.execution.succeeded share ONE persist per run), B10 background-child
// sweep protection, B20 compaction-left math + the extended /cx compact line,
// and the B22 compaction-anchored threshold constants.
// Async bodies: check() invokes fn() synchronously and does NOT await, and
// these tests drive handleV2Event + read the shared harness state file, so
// they run strictly sequentially under one top-level await via b9Check()
// (same quiescence rule as the B9 section).
// ---------------------------------------------------------------------------
{
  const cacheModRE = await import(
    pathToFileURL(join(repoRoot, "lib", "cache.js")).href
  );
  const formatModRE = await import(
    pathToFileURL(join(repoRoot, "lib", "format.js")).href
  );
  const tuiDataRE = await import(
    pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href
  );

  // FINAL notes are appended to the harness log; count per session so the
  // assertions are immune to notes other tests logged for other sessions.
  const countFinal = (sid) => {
    try {
      return (
        readFileSync(process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE, "utf8")
          .split(`FINAL session=${sid}`).length - 1
      );
    } catch {
      return 0; // log may not exist yet - absence means zero notes
    }
  };
  // Seed the per-session counters a run-end persist reads (the shape the
  // step.ended handler fills). The cache trio / lifetime figures are seeded
  // only where a check asserts on them.
  const seedCounters = (sid, ctx, input, reasoning) => {
    cacheModRE.lastKnownCtxCache.set(sid, ctx);
    cacheModRE.lastKnownInputCache.set(sid, input);
    cacheModRE.lastKnownReasoningCache.set(sid, reasoning);
  };
  const clearCounters = (sid) => {
    for (const m of [
      cacheModRE.lastKnownCtxCache,
      cacheModRE.lastKnownInputCache,
      cacheModRE.lastKnownReasoningCache,
      cacheModRE.lastKnownCacheReadCache,
      cacheModRE.lastKnownCacheWriteCache,
      cacheModRE.lastKnownCacheInputCache,
      cacheModRE.runEndHandledCache,
    ]) {
      m.delete(sid);
    }
  };

  // T89 - succeeded FIRST, trailing idle: one final write + note.
  await b9Check("T89 run-end dedup: succeeded then idle -> one FINAL note, one state write", async () => {
    const sid = "ses_RE1";
    clearCounters(sid);
    seedCounters(sid, 5200, 5000, 40);
    const before = countFinal(sid);
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re1a",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 1, `succeeded must log exactly one FINAL note, got ${countFinal(sid) - before}`);
    const entry1 = read()[sid];
    assert(entry1 && entry1.ctx === 5200, `succeeded must persist the state entry, got ${entry1 && entry1.ctx}`);
    const stamp1 = entry1.updatedAt;
    wait(15); // a real second write would move updatedAt past stamp1
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_re1b",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 1, "the trailing idle inside the window must not log a second FINAL note");
    const entry2 = read()[sid];
    assert(entry2.updatedAt === stamp1, "the deduped idle must not rewrite the state entry");
    clearCounters(sid);
  });

  // T90 - idle FIRST, trailing succeeded: same single-persist guarantee.
  await b9Check("T90 run-end dedup: idle then succeeded -> one FINAL note, one state write", async () => {
    const sid = "ses_RE2";
    clearCounters(sid);
    seedCounters(sid, 6100, 6000, 50);
    const before = countFinal(sid);
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_re2a",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 1, "idle must log exactly one FINAL note");
    const stamp1 = read()[sid].updatedAt;
    wait(15);
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re2b",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 1, "the trailing succeeded inside the window must not log a second FINAL note");
    assert(read()[sid].updatedAt === stamp1, "the deduped succeeded must not rewrite the state entry");
    clearCounters(sid);
  });

  // T91 - a step.ended between two run-ends starts a NEW run: the mark is
  // cleared and the second run-end persists (and logs) again.
  await b9Check("T91 run-end dedup: a step.ended between two run-ends re-arms the persist", async () => {
    const sid = "ses_RE3";
    clearCounters(sid);
    seedCounters(sid, 7000, 6800, 60);
    const before = countFinal(sid);
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re3a",
      data: { sessionID: sid },
    });
    assert(cacheModRE.runEndHandledCache.has(sid), "the first run-end must set the mark");
    await mod.handleV2Event(mockCtx, {
      type: "session.step.ended",
      data: { sessionID: sid, tokens: { input: 100, output: 5, reasoning: 1 } },
    });
    assert(!cacheModRE.runEndHandledCache.has(sid), "a new step must clear the run-end mark");
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_re3b",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 2, "the re-armed run-end must log its own FINAL note");
    assert(cacheModRE.runEndHandledCache.has(sid), "the second run-end sets the mark again");
    clearCounters(sid);
  });

  // T92 - execution.started re-arms too: covers a run whose step fails without
  // a step.ended (the started branch is the only other run-start signal).
  await b9Check("T92 run-end dedup: an execution.started between two run-ends re-arms too", async () => {
    const sid = "ses_RE4";
    clearCounters(sid);
    seedCounters(sid, 7100, 6900, 60);
    const before = countFinal(sid);
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re4a",
      data: { sessionID: sid },
    });
    assert(cacheModRE.runEndHandledCache.has(sid), "mark set by the first run-end");
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.started",
      id: "evt_re4b",
      data: { sessionID: sid },
    });
    assert(!cacheModRE.runEndHandledCache.has(sid), "a new run start must clear the mark");
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re4c",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 2, "the re-armed run-end must persist again (own FINAL note)");
    clearCounters(sid);
  });

  // T93 - a mark older than RUN_END_DEDUP_MS no longer suppresses: the next
  // run-end persists again. The 60 s are simulated by aging the mark.
  await b9Check("T93 run-end dedup: a mark older than the window re-persists", async () => {
    const sid = "ses_RE5";
    clearCounters(sid);
    seedCounters(sid, 7200, 7000, 60);
    const before = countFinal(sid);
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re5a",
      data: { sessionID: sid },
    });
    const stamp1 = read()[sid].updatedAt;
    // Simulate >60s: age the mark past the window instead of sleeping.
    cacheModRE.runEndHandledCache.set(
      sid,
      Date.now() - cacheModRE.RUN_END_DEDUP_MS - 1,
    );
    wait(15);
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_re5b",
      data: { sessionID: sid },
    });
    assert(countFinal(sid) === before + 2, "an expired mark must re-persist (second FINAL note)");
    assert(read()[sid].updatedAt !== stamp1, "the re-armed idle must rewrite the state entry");
    clearCounters(sid);
  });

  // T94 - a succeeded run-end writes the SAME state shape as idle: the cache
  // trio is carried through and lifetime fields ride along when provided.
  await b9Check("T94 execution.succeeded writes the idle state shape (cache trio + lifetime)", async () => {
    const sid = "ses_RE6";
    clearCounters(sid);
    seedCounters(sid, 5200, 5000, 40);
    cacheModRE.lastKnownCacheReadCache.set(sid, 120);
    cacheModRE.lastKnownCacheWriteCache.set(sid, 30);
    cacheModRE.lastKnownCacheInputCache.set(sid, 5000);
    // Lifetime figures arrive via the host's session.usage.updated event (the
    // only writer of the in-memory lifetime slot); tokenCountOf reads the
    // wire shape { total } (or the input/output/reasoning sum).
    await mod.handleV2Event(mockCtx, {
      type: "session.usage.updated",
      id: "evt_re6u",
      data: { sessionID: sid, tokens: { total: 7000 }, cost: 0.02 },
    });
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re6a",
      data: { sessionID: sid },
    });
    const e = read()[sid];
    assert(e.ctx === 5200 && e.input === 5000, `token counters persisted, got ${e.ctx}/${e.input}`);
    assert(e.cacheRead === 120 && e.cacheWrite === 30, `cache pair persisted, got ${e.cacheRead}/${e.cacheWrite}`);
    assert(e.cacheInput === 5000, `cacheInput pairing stamp persisted, got ${e.cacheInput}`);
    assert(e.lifetimeTokens === 7000, `lifetime tokens survived the run-end write, got ${e.lifetimeTokens}`);
    assert(Math.abs(e.lifetimeCost - 0.02) < 1e-9, `lifetime cost survived, got ${e.lifetimeCost}`);
    clearCounters(sid);
  });

  // --- B10: the root idle sweep must spare background children --------------

  // Seed a root + children (attribution + roll-up totals) the way the created /
  // step events would, without touching the shared state file.
  const seedFamily = (root, kids) => {
    cacheModRE.sessionParentCache.set(root, null);
    for (const k of kids) {
      cacheModRE.sessionParentCache.set(k.id, k.parent || root);
      cacheModRE.sessionTotals.set(k.id, {
        input: 100,
        output: 1,
        reasoning: 0,
        ctx: 101,
        modelID: "model-alpha",
        providerID: "test-provider",
        at: Date.now(),
      });
    }
  };
  const dropFamily = (ids) => {
    for (const id of ids) {
      cacheModRE.sessionParentCache.delete(id);
      cacheModRE.sessionTotals.delete(id);
    }
  };

  // T95 - the idle payload names the still-running background children: they
  // keep their caches AND their whole subtree; a finished child is still swept.
  await b9Check("T95 B10: root idle spares background children and their subtree", async () => {
    const ids = ["ses_B10_ROOT", "ses_B10_BG", "ses_B10_BG2", "ses_B10_DONE", "ses_B10_GK", "ses_B10_GK2"];
    dropFamily(ids);
    seedFamily("ses_B10_ROOT", [
      { id: "ses_B10_BG" }, // still running, named via childSessionID
      { id: "ses_B10_BG2" }, // still running, named via sessionID
      { id: "ses_B10_DONE" }, // finished, not named
      { id: "ses_B10_GK", parent: "ses_B10_BG" }, // finished sub-child of BG
      { id: "ses_B10_GK2", parent: "ses_B10_DONE" },
    ]);
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_b10a",
      data: {
        sessionID: "ses_B10_ROOT",
        background: [
          { kind: "subagent", childSessionID: "ses_B10_BG" },
          { sessionID: "ses_B10_BG2" },
          "garbage",
          42,
          null,
        ],
      },
    });
    assert(
      cacheModRE.sessionParentCache.get("ses_B10_BG") === "ses_B10_ROOT" &&
        cacheModRE.sessionTotals.has("ses_B10_BG"),
      "a background child must keep its attribution and totals",
    );
    assert(
      cacheModRE.sessionParentCache.get("ses_B10_BG2") === "ses_B10_ROOT" &&
        cacheModRE.sessionTotals.has("ses_B10_BG2"),
      "a child named via sessionID must be spared too",
    );
    assert(
      cacheModRE.sessionParentCache.has("ses_B10_GK") &&
        cacheModRE.sessionTotals.has("ses_B10_GK"),
      "the background child's own finished sub-children must survive the sweep",
    );
    assert(
      !cacheModRE.sessionParentCache.has("ses_B10_DONE") &&
        !cacheModRE.sessionTotals.has("ses_B10_DONE"),
      "a finished child is still swept",
    );
    assert(
      !cacheModRE.sessionParentCache.has("ses_B10_GK2") &&
        !cacheModRE.sessionTotals.has("ses_B10_GK2"),
      "the finished child's subtree is swept with it",
    );
    assert(!cacheModRE.sessionParentCache.has("ses_B10_ROOT"), "the root itself is wiped");
    dropFamily(ids);
  });

  // T96 - empty / absent / non-array background (and entries that name
  // nothing) fall back to the FULL sweep.
  await b9Check("T96 B10: empty/absent/malformed background -> full sweep", async () => {
    for (const [tag, background] of [
      ["absent", undefined],
      ["empty", []],
      ["non-array", "nope"],
      ["nameless entries", [null, 5, "x", {}]],
    ]) {
      const root = `ses_B10_${tag.replace(/[^a-zA-Z0-9]/g, "_")}`;
      const kid = `${root}_KID`;
      dropFamily([root, kid]);
      seedFamily(root, [{ id: kid }]);
      const data = { sessionID: root };
      if (background !== undefined) data.background = background;
      await mod.handleV2Event(mockCtx, { type: "session.idle", id: `evt_b10_${tag}`, data });
      assert(
        !cacheModRE.sessionParentCache.has(kid) && !cacheModRE.sessionTotals.has(kid),
        `background ${tag} must sweep the child`,
      );
      dropFamily([root, kid]);
    }
  });

  // T97 - session.deleted keeps the FULL sweep even when the payload names
  // background children: deletion kills the subtree.
  await b9Check("T97 B10: session.deleted sweeps everything, background or not", async () => {
    const ids = ["ses_B10_DEL", "ses_B10_DELBG", "ses_B10_DELGK"];
    dropFamily(ids);
    seedFamily("ses_B10_DEL", [
      { id: "ses_B10_DELBG" },
      { id: "ses_B10_DELGK", parent: "ses_B10_DELBG" },
    ]);
    await mod.handleV2Event(mockCtx, {
      type: "session.deleted",
      id: "evt_b10d",
      data: {
        sessionID: "ses_B10_DEL",
        background: [{ kind: "subagent", childSessionID: "ses_B10_DELBG" }],
      },
    });
    assert(
      !cacheModRE.sessionParentCache.has("ses_B10_DELBG") &&
        !cacheModRE.sessionTotals.has("ses_B10_DELBG") &&
        !cacheModRE.sessionParentCache.has("ses_B10_DELGK"),
      "deletion must sweep the named child and its subtree",
    );
    dropFamily(ids);
  });

  // T101 - Round 15 x B10: the idle sweep lives OUTSIDE the dedup gate. When
  // execution.succeeded arrives FIRST and marks the run, the trailing idle
  // skips the persist - but it must STILL sweep: a root going idle retires its
  // child caches no matter which signal won the persist.
  await b9Check("T101 run-end dedup does not gate the idle sweep (succeeded first)", async () => {
    const ids = ["ses_RE_SW", "ses_RE_SW_KID"];
    dropFamily(ids);
    clearCounters("ses_RE_SW");
    seedCounters("ses_RE_SW", 8100, 8000, 30);
    seedFamily("ses_RE_SW", [{ id: "ses_RE_SW_KID" }]);
    const before = countFinal("ses_RE_SW");
    await mod.handleV2Event(mockCtx, {
      type: "session.execution.succeeded",
      id: "evt_re_swa",
      data: { sessionID: "ses_RE_SW" },
    });
    assert(cacheModRE.runEndHandledCache.has("ses_RE_SW"), "the succeeded run-end must set the mark");
    assert(
      cacheModRE.sessionParentCache.has("ses_RE_SW_KID"),
      "the succeeded-only branch persists and must not sweep the child",
    );
    await mod.handleV2Event(mockCtx, {
      type: "session.idle",
      id: "evt_re_swb",
      data: { sessionID: "ses_RE_SW" },
    });
    assert(countFinal("ses_RE_SW") === before + 1, "the deduped idle must not log a second FINAL note");
    assert(
      !cacheModRE.sessionParentCache.has("ses_RE_SW_KID") &&
        !cacheModRE.sessionTotals.has("ses_RE_SW_KID"),
      "the deduped idle must STILL sweep the child caches (the sweep is outside the dedup gate)",
    );
    assert(!cacheModRE.sessionParentCache.has("ses_RE_SW"), "the root's own tracking is wiped too");
    clearCounters("ses_RE_SW");
    dropFamily(ids);
  });

  // --- B20: distance to the compaction trigger ------------------------------

  check("T98 compactionLeftOf/Label: math, nulls, clamp, rounding (B20)", () => {
    const { compactionLeftOf, compactionLeftLabel } = formatModRE;
    // Basic math: left and the whole-percent share of the usable window.
    const l = compactionLeftOf(154000, 200000);
    assert(l && l.left === 46000 && l.pct === 23, `expected {46000, 23}, got ${JSON.stringify(l)}`);
    assert(
      compactionLeftLabel(154000, 200000) === "~46.0k to compaction (23%)",
      `unexpected label: ${compactionLeftLabel(154000, 200000)}`,
    );
    // Rounding to a whole percent; fmt() renders the compact token figure.
    assert(compactionLeftOf(0, 300000).pct === 100, "a full window left is 100%");
    assert(compactionLeftOf(1, 3).pct === 67, "2/3 left must round to 67%");
    assert(compactionLeftLabel(1, 3) === "~2 to compaction (67%)", `unexpected small label: ${compactionLeftLabel(1, 3)}`);
    // Clamp at 0: past the usable window there is nothing left, never negative.
    const over = compactionLeftOf(250000, 200000);
    assert(over.left === 0 && over.pct === 0, `over-budget must clamp to 0, got ${JSON.stringify(over)}`);
    assert(compactionLeftLabel(250000, 200000) === "~0 to compaction (0%)", "over-budget label reads 0");
    // Nulls: no usable window, negative / non-finite ctx, non-finite usable.
    assert(compactionLeftOf(0, 0) === null, "usable 0 is not a distance");
    assert(compactionLeftOf(100, null) === null, "null usable is not a distance");
    assert(compactionLeftOf(100, undefined) === null, "undefined usable is not a distance");
    assert(compactionLeftOf(-1, 200000) === null, "negative ctx is not a distance");
    assert(compactionLeftOf(NaN, 200000) === null, "NaN ctx is not a distance");
    assert(compactionLeftOf(100, Infinity) === null, "infinite usable is not a distance");
    assert(compactionLeftOf("5", 200000) === null, "a string ctx is not a distance");
    assert(compactionLeftLabel(0, 0) === null, "the label hides when the math is null");
  });

  check("T99 /cx compact line: shared helper, short tail, real width budget (B20)", () => {
    // The panel's row IS this exported helper (lib/tui-panel.ts calls
    // compactLineOf): the pin exercises the REAL composition - compact-at +
    // reserve, then the B20 tail in the SHORT "left" form when the distance
    // is computable (unambiguous in this line's context, and it keeps the
    // worst case inside the grid; the sidebar / Desktop keep the full
    // "to compaction" label - pinned by T98).
    const line = tuiDataRE.compactLineOf({ ctx: 154000, usable: 200000, reserve: 23000 });
    assert(
      line === "  compact at 200.0k (23.0k reserve) - ~46.0k left (23%)",
      `unexpected compact line: ${line}`,
    );
    // panelLayout's default grid is 60 columns - the ceiling is the GRID, not
    // a guess: the worst case is the widest k-range figures (999.9k window +
    // reserve + a 3-digit pct); M-range figures render shorter.
    assert(line.length <= 60, `compact line too wide: ${line.length} cols`);
    const widest = tuiDataRE.compactLineOf({ ctx: 157300, usable: 999900, reserve: 157000 });
    assert(widest.length <= 60, `widest compact line too wide: ${widest.length} cols`);
    const full = tuiDataRE.compactLineOf({ ctx: 0, usable: 999900, reserve: 157000 });
    assert(full.length <= 60, `full-window compact line too wide: ${full.length} cols`);
    // Without a computable distance (no usable window - the num() coercion
    // makes it 0) the line keeps its old shape: the tail is omitted, never
    // a zero placeholder. A missing root renders the same bare line.
    const plain = tuiDataRE.compactLineOf({ ctx: 50000, usable: null, reserve: 0 });
    assert(
      plain === "  compact at 0",
      `no-distance line must stay bare, got: ${plain}`,
    );
    assert(tuiDataRE.compactLineOf(null) === "  compact at 0", "a missing root must render the bare line");
    assert(plain.length <= 36, `bare line too wide: ${plain.length} cols`);
    // No drift: the panel renders through the SHARED helper, and the helper
    // computes the distance via the shared format helper (no second copy).
    const panelSrc = readFileSync(join(repoRoot, "lib", "tui-panel.ts"), "utf8");
    assert(
      panelSrc.includes("compactLineOf("),
      "the /cx panel must render the compact line via the shared compactLineOf",
    );
    const dataSrc = readFileSync(join(repoRoot, "lib", "tui-data.js"), "utf8");
    assert(
      dataSrc.includes("compactionLeftOf("),
      "compactLineOf must compute the distance via the shared compactionLeftOf",
    );
  });

  // --- B22: compaction-anchored pill thresholds ------------------------------

  check("T100 B22 constants exported for the Desktop mirror; label/est unchanged", () => {
    assert(tuiDataRE.COMPACTION_WARN_LEFT_PERCENT === 25, `warn-left must be 25, got ${tuiDataRE.COMPACTION_WARN_LEFT_PERCENT}`);
    assert(tuiDataRE.COMPACTION_DANGER_LEFT_PERCENT === 10, `danger-left must be 10, got ${tuiDataRE.COMPACTION_DANGER_LEFT_PERCENT}`);
    const s = tuiDataRE.composerStatus({ ctx: 5000, usable: 100000, est: true });
    assert(s && s.label === "5% ctx" && s.est === true, `label/est must be unchanged, got ${JSON.stringify(s)}`);
  });
}

// ---------------------------------------------------------------------------
// T102-T105 (2.1.2) - the usage pill TOGGLE (issue #1): a persisted global
// store drives the Desktop pill (show()-gate + poll lifecycle), one toggle
// action shared by the + menu item, the /pill slash command and the pill's
// renderMenu popover, and the TUI
// composer capsule stays UNTOUCHED (always rendered per data, as in 2.1.1).
// These are source pins; the RUNTIME behaviour - instant show()/poll flip on
// the toggle and the store outliving a setup() call (a restart) - is gate
// (h)'s smoke below.
// ---------------------------------------------------------------------------

check("T102 pill toggle (GUI): persisted store, one shared action, show()-gate and poll lifecycle", () => {
  const src = readFileSync(join(repoRoot, "gui", "init.js"), "utf8");
  // The persisted store: the declared { visible } wrapper, visible first.
  assert(
    src.includes('Store.Value("pill", { visible: true })'),
    "the visibility store must be the declared pill store, visible first",
  );
  // Exactly one toggle action, shared by ALL THREE entries; it flips the
  // persisted store and re-applies the visibility to the render and the poll.
  assert(
    (src.match(/const togglePill = \(\) => \{/g) || []).length === 1,
    "togglePill must be defined exactly once",
  );
  assert(
    (src.match(/run: \(\) => togglePill\(\),/g) || []).length === 2,
    "every toggle entry (the + menu item, the /pill slash command) must run" +
      " the same toggle action via a LAZY wrapper - a bare `run: togglePill`" +
      " would dereference the const at registration time",
  );
  assert(
    (src.match(/onPress: \(\) => togglePill\(\)/g) || []).length === 1,
    "the pill's own renderMenu toggle button must run the same shared toggle" +
      " action (also through a lazy wrapper)",
  );
  assert(
    src.includes("pillStore.Set({ visible: next })"),
    "the toggle must flip the persisted store (Set)",
  );
  assert(
    (src.match(/applyPillVisibility\(/g) || []).length === 2,
    "the startup read and the toggle must both apply the visibility (render + poll)",
  );
  assert(
    src.includes("applyPillVisibility(next)"),
    "the toggle must apply the PRE-COMPUTED state, not a read-back after the write",
  );
  // The pill is ALWAYS registered; show() consults the store per render, and
  // a hidden pill stops its poll instead of quietly polling for nobody.
  assert(
    (src.match(/ctx\.AddComposerPill\(/g) || []).length === 1,
    "ComposerPill must be registered exactly once (outside any gate)",
  );
  const showAt = src.indexOf("show(props) {");
  const gateAt = src.indexOf("if (!pillStore.Get().visible) return undefined");
  assert(
    gateAt > showAt && gateAt > 0,
    "the pill's show() must gate on the persisted store before rendering",
  );
  assert(
    src.includes("stopPillPoll();\n      pillSlot = undefined;"),
    "a hidden pill must stop its poll and clear the label",
  );
  assert(
    src.includes("stopPanelPoll();\n      stopPillPoll();"),
    "the polls must be cleaned up with the window (Disposing)",
  );
});

check("T103 pill toggle entries: the + menu item (Usage pill) and the /pill slash command", () => {
  const src = readFileSync(join(repoRoot, "gui", "init.js"), "utf8");
  assert(
    (src.match(/id: "usage-pill-toggle"/g) || []).length === 2,
    "the + menu item and the command must share the usage-pill-toggle id",
  );
  assert(src.includes('title: "Usage pill"'), "the + menu item must be titled Usage pill");
  assert(
    src.includes('title: "Toggle usage pill"'),
    "the command must be titled Toggle usage pill",
  );
  assert(
    src.includes('slash: { name: "pill" }'),
    "the toggle command must be the /pill slash command",
  );
  // The SDK's + menu item has no checkmark field; the state rides in the
  // muted description detail instead.
  assert(
    src.includes('? "Shown" : "Hidden"'),
    "the + menu item must reflect the current state in its description",
  );
});

check("T104 the TUI composer capsule is untouched: no option, no gate, no gui-options module", () => {
  const composer = readFileSync(join(repoRoot, "lib", "tui-composer.ts"), "utf8");
  assert(
    !composer.includes("pillEnabledOf") && !composer.includes("gui-options"),
    "the TUI capsule must not know about the pill toggle (2.1.1 behaviour)",
  );
  assert(
    !existsSync(join(repoRoot, "lib", "gui-options.js")) &&
      !existsSync(join(repoRoot, "lib", "gui-options.d.ts")),
    "the dropped option's module must be deleted from lib/",
  );
});

check("T105 README and CHANGELOG document the toggle, not a config option", () => {
  const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
  assert(readme.includes("Hide the usage pill"), "the README must have the Hide the usage pill section");
  assert(readme.includes("Usage pill"), "the README must name the + menu item");
  assert(readme.includes("/pill"), "the README must document the /pill slash command");
  const lower = readme.toLowerCase();
  assert(
    lower.includes("persist"),
    "the README must say the toggle state persists across Desktop restarts",
  );
  assert(
    lower.includes("desktop-only") || lower.includes("desktop only"),
    "the README must scope the toggle to Desktop",
  );
  assert(
    lower.includes("always"),
    "the README must say the TUI capsule always shows",
  );
  assert(
    !readme.includes("pill.enabled") && !readme.includes('"enabled"'),
    "the README must not document the dropped config option",
  );
  const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
  assert(
    changelog.includes("/pill") && changelog.includes("+ menu"),
    "the CHANGELOG entry must name both toggle entries",
  );
  assert(
    !changelog.includes("pill.enabled"),
    "the CHANGELOG must not document the dropped config option",
  );
});

// T106 (2.1.3) - the mediaOf detection matrix. The residual relabel is only as
// honest as the detector behind it: every part shape the hosts actually ship
// must count (or not) exactly as documented, junk must be skipped (never a
// throw - the hook cannot fail on a poisoned payload), and the cap must hold.
check("T106 mediaOf: the detection matrix (types, data URLs, tool-result files, junk, cap)", () => {
  const m = mod.mediaOf;
  assert(typeof m === "function", "mediaOf exported from index.js");
  // Empty / malformed inputs read as no media, never a throw.
  assert(JSON.stringify(m(null)) === '{"items":0,"bytes":0}', "null context");
  assert(JSON.stringify(m({})) === '{"items":0,"bytes":0}', "no messages");
  assert(JSON.stringify(m({ messages: "junk" })) === '{"items":0,"bytes":0}', "non-array messages");
  assert(
    JSON.stringify(m({ messages: [{ role: "user", content: "plain text" }] })) ===
      '{"items":0,"bytes":0}',
    "string content has no parts to walk",
  );
  // The five media part types count wherever they sit; text never does.
  // "media" is the REAL @opencode/ai MediaPart kind the host ships (the
  // others are the legacy/synthetic aliases).
  const typed = m({
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }, { type: "file" }] },
      {
        role: "assistant",
        content: [{ type: "image" }, { type: "audio" }, { type: "video" }, { type: "media" }],
      },
    ],
  });
  assert(typed.items === 5 && typed.bytes === 0, `typed parts: ${JSON.stringify(typed)}`);
  // Inline data: URLs are the only measurable bytes on the legacy shapes:
  // base64 length x 3/4 (header stripped). "QUJD" is 4 base64 chars = 3 bytes.
  const inline = m({
    messages: [{ role: "user", content: [{ type: "file", url: "data:image/png;base64,QUJD" }] }],
  });
  assert(inline.items === 1 && inline.bytes === 3, `data URL bytes: ${JSON.stringify(inline)}`);
  // THE REAL HOST SHAPE (C1 review fix): @opencode/ai MediaPart - the payload
  // nests under media.source, NOT on the part. A "base64" source measures
  // len*3/4 with ASCII whitespace stripped first (wrapped base64 would
  // otherwise inflate the reading by ~1.3%).
  const hostPart = m({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "media",
            media: { source: { type: "base64", data: "QU\r\nJD " }, info: { mime: "image/png" } },
            filename: "x.png",
          },
        ],
      },
    ],
  });
  assert(hostPart.items === 1 && hostPart.bytes === 3, `host MediaPart base64: ${JSON.stringify(hostPart)}`);
  // A "bytes" source: in-process the data can be a typed array (byteLength);
  // its JSON-encoded form is a base64 string (same 3/4 math).
  const hostBytes = m({
    messages: [
      {
        role: "user",
        content: [
          { type: "media", media: { source: { type: "bytes", data: { byteLength: 11 } } }, filename: "x.bin" },
        ],
      },
    ],
  });
  assert(hostBytes.items === 1 && hostBytes.bytes === 11, `host MediaPart bytes source: ${JSON.stringify(hostBytes)}`);
  const hostBytesB64 = m({
    messages: [
      { role: "user", content: [{ type: "media", media: { source: { type: "bytes", data: "QUJD" } } }] },
    ],
  });
  assert(
    hostBytesB64.items === 1 && hostBytesB64.bytes === 3,
    `host MediaPart bytes-as-base64 string: ${JSON.stringify(hostBytesB64)}`,
  );
  // "url" / "ref" sources: item yes, 0 bytes - the size is unknown without
  // fetching, which the plugin never does.
  const hostUrl = m({
    messages: [
      {
        role: "user",
        content: [
          {
            type: "media",
            media: { source: { type: "url", url: "https://example.invalid/a.png" } },
            filename: "a.png",
          },
        ],
      },
    ],
  });
  assert(hostUrl.items === 1 && hostUrl.bytes === 0, `host MediaPart url source: ${JSON.stringify(hostUrl)}`);
  const hostRef = m({
    messages: [{ role: "user", content: [{ type: "media", media: { source: { type: "ref", ref: "file:///x" } } }] }],
  });
  assert(hostRef.items === 1 && hostRef.bytes === 0, `host MediaPart ref source: ${JSON.stringify(hostRef)}`);
  // Empty-string fields must not shadow a measurable one: BOTH legacy fields
  // are read and the larger reading wins, in either order.
  const shadowUrl = m({
    messages: [{ role: "user", content: [{ type: "file", url: "data:image/png;base64,QUJD", uri: "" }] }],
  });
  assert(shadowUrl.items === 1 && shadowUrl.bytes === 3, `empty uri must not shadow the data URL: ${JSON.stringify(shadowUrl)}`);
  const shadowUri = m({
    messages: [{ role: "user", content: [{ type: "file", url: "", uri: "data:image/png;base64,QUJD" }] }],
  });
  assert(shadowUri.items === 1 && shadowUri.bytes === 3, `empty url must not shadow the data uri: ${JSON.stringify(shadowUri)}`);
  // A data: URL on a NON-media part still counts (hosts inline images in
  // text-typed parts in the wild), via url or uri alike.
  const sneaky = m({
    messages: [
      { role: "user", content: [{ type: "text", text: "x", uri: "data:image/png;base64,QUJDRA=" }] },
    ],
  });
  assert(sneaky.items === 1 && sneaky.bytes === 5, `uri data URL: ${JSON.stringify(sneaky)}`);
  // URL-safe base64 (- and _) keeps one char per unit - same math.
  const urlSafe = m({
    messages: [{ role: "user", content: [{ type: "image", url: "data:image/png;base64,QUJD-_" }] }],
  });
  assert(urlSafe.bytes === 4, `url-safe base64: ${JSON.stringify(urlSafe)}`);
  // A data URL WITHOUT the base64 marker (percent-encoded payload) has no
  // cheap byte math: item yes, bytes fail open to 0.
  const noMarker = m({
    messages: [{ role: "user", content: [{ type: "file", url: "data:text/plain,hello" }] }],
  });
  assert(noMarker.items === 1 && noMarker.bytes === 0, `no base64 marker: ${JSON.stringify(noMarker)}`);
  // Remote URIs: an item, zero bytes - the size is unknown without fetching,
  // which the plugin never does.
  const remote = m({
    messages: [
      {
        role: "user",
        content: [{ type: "image", url: "https://example.invalid/a.png" }],
      },
    ],
  });
  assert(remote.items === 1 && remote.bytes === 0, `remote URI: ${JSON.stringify(remote)}`);
  // Tool-result content file items are media too (toolResultChars skips them,
  // so their tokens are residual); text items inside the same content array
  // are not.
  const toolRes = m({
    messages: [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            result: {
              type: "content",
              value: [
                { type: "file", uri: "data:image/png;base64,QUJD" },
                { type: "text", text: "not media" },
              ],
            },
          },
        ],
      },
    ],
  });
  assert(toolRes.items === 1 && toolRes.bytes === 3, `tool-result file: ${JSON.stringify(toolRes)}`);
  // Junk shapes inside the walk are skipped silently.
  const junk = m({
    messages: [
      { role: "user", content: [null, 42, "str", { type: "image" }, { type: "tool-result", result: 7 }] },
    ],
  });
  assert(junk.items === 1 && junk.bytes === 0, `junk skipped: ${JSON.stringify(junk)}`);
  // The cap: a poisoned payload cannot explode the annotation.
  const capped = m({
    messages: [
      { role: "user", content: Array.from({ length: 5000 }, () => ({ type: "image" })) },
    ],
  });
  assert(capped.items === 4096, `cap: ${JSON.stringify(capped)}`);
});

// T107 (2.1.3) - the shared display units: byte formatting, the muted detail,
// the media-row composition and the Desktop wire flattening. The
// buildLiveLinesV2 wording pins live in T109; this is the reusable layer
// every surface composes from.
const tuiDataModT107 = await import(
  pathToFileURL(join(repoRoot, "lib", "tui-data.js")).href
);
check("T107 media display units: humanBytes / mediaDetail / mediaRow / mediaRowOf / row flatten", () => {
  // humanBytes: kB/MB at one decimal, empty (NOT "~0 B") when nothing is
  // measurable - remote URIs carry no bytes and the renderers omit the size.
  assert(formatMod.humanBytes(0) === "", "0 bytes -> empty");
  assert(formatMod.humanBytes(-5) === "", "negative -> empty");
  assert(formatMod.humanBytes(9) === "9 B", "bytes range");
  assert(formatMod.humanBytes(2048) === "2.0 kB", "kB range");
  assert(formatMod.humanBytes(1258291) === "1.3 MB", "MB range");
  assert(formatMod.humanBytes("junk") === "", "junk -> empty");
  // mediaDetail: the items gate (no items -> empty detail, the row reads as a
  // plain 0), bytes omitted when 0.
  assert(formatMod.mediaDetail(0, 500) === "", "no items -> no detail");
  assert(formatMod.mediaDetail(3, 1258291) === "(3 items, ~1.3 MB)", "items + bytes");
  assert(formatMod.mediaDetail(3, 0) === "(3 items)", "bytes omitted when 0");
  assert(formatMod.mediaDetail("x", 5) === "", "junk items -> no detail");
  // mediaRow: the ONE media-row composition (fixed label, the category cell
  // as the value, the muted annotation only when items exist).
  assert(
    JSON.stringify(formatMod.mediaRow(0, 500, 0)) === '{"label":"media","value":0,"detail":""}',
    "media-free -> plain 0 row",
  );
  assert(
    JSON.stringify(formatMod.mediaRow(2, 2048, 50)) === '{"label":"media","value":50,"detail":"(2 items, ~2.0 kB)"}',
    "media cell + annotation",
  );
  assert(
    formatMod.mediaRow("x", 5, "junk").value === 0 && formatMod.mediaRow("x", 5, "junk").detail === "",
    "junk inputs -> 0 / no detail",
  );
  // mediaRowOf: the sidebar's one composition. The VALUE is the media cell
  // (media and other partition the residual); the detail reacts to the
  // per-measurement metadata through the ONE sanitiser.
  const rowOf = tuiDataModT107.mediaRowOf;
  assert(JSON.stringify(rowOf(null)) === '{"label":"media","value":0,"detail":""}', "null entry");
  assert(
    JSON.stringify(rowOf({ categories: { media: 0, other: 50 } })) === '{"label":"media","value":0,"detail":""}',
    "media-free session -> plain 0 row",
  );
  assert(
    JSON.stringify(rowOf({ categories: { media: 50, other: 0 }, media: { items: 2, bytes: 2048 } })) ===
      '{"label":"media","value":50,"detail":"(2 items, ~2.0 kB)"}',
    "media session -> annotated row",
  );
  assert(
    JSON.stringify(rowOf({ categories: { media: 50 }, media: { items: 3, bytes: 0 } })) ===
      '{"label":"media","value":50,"detail":"(3 items)"}',
    "bytes omitted when unmeasurable",
  );
  assert(JSON.stringify(rowOf({ media: { items: 0, bytes: 500 } })) === '{"label":"media","value":0,"detail":""}', "items gate");
  assert(JSON.stringify(rowOf({ media: "junk" })) === '{"label":"media","value":0,"detail":""}', "malformed media -> absent");
  assert(JSON.stringify(rowOf({ media: { items: -5 } })) === '{"label":"media","value":0,"detail":""}', "negative items -> absent");
  assert(JSON.stringify(rowOf({ media: { items: 9999, bytes: 5 }, categories: { media: 50 } })) === '{"label":"media","value":50,"detail":"(4096 items, ~5 B)"}', "metadata clamped through the cap");
  // Desktop wire flattening: present values survive, absent flatten to 0
  // (T30 pins the key lists; this pins the carried values). 2.1.3 owner
  // rework: the media CATEGORY cell flattens alongside the metadata.
  const withMedia = mod.toDesktopRow({ sessionID: "ses_T107", categories: { media: 50 }, media: { items: 2, bytes: 2048 } });
  assert(withMedia.media === 50, "the media cell flattens onto the row");
  assert(withMedia.mediaItems === 2 && withMedia.mediaBytes === 2048, "media metadata flattens onto the row");
  const noMedia = mod.toDesktopRow({ sessionID: "ses_T107", categories: {} });
  assert(noMedia.media === 0 && noMedia.mediaItems === 0 && noMedia.mediaBytes === 0, "no media flattens to 0");
});

// T108 (2.1.3) - the state round-trip. media follows the SAME owner as the
// categories it annotates (M1 review fix): it persists with the breakdown
// that owns the categories, is omitted entirely when there is none, is
// INHERITED by an unmeasured same-model write alongside the categories
// (dropping it would flicker the label back to `other` while the
// media-inflated residual stayed on screen), is dropped when the model
// rotates (a borrowed entry must not acquire foreign media), and a borrowed
// snapshot carries it so the label stays honest on another instance.
check("T108 writeStateFile: media follows the categories' owner (persist, inherit, drop on rotation), survives a borrow", () => {
  // safeMedia pins: the sanitiser is the single reader-side gate.
  assert(estModT76.safeMedia(null) === null, "null -> null");
  assert(estModT76.safeMedia("junk") === null, "non-object -> null");
  assert(estModT76.safeMedia([1]) === null, "array -> null");
  assert(estModT76.safeMedia({ items: 0, bytes: 9e9 }) === null, "items gate: bytes alone fabricate nothing");
  assert(
    JSON.stringify(estModT76.safeMedia({ items: 2, bytes: 2048 })) === '{"items":2,"bytes":2048}',
    "a well-formed pair survives verbatim",
  );
  assert(
    JSON.stringify(estModT76.safeMedia({ items: 2, bytes: "x" })) === '{"items":2,"bytes":0}',
    "junk bytes fail open to 0 (items is the gate, not bytes)",
  );
  assert(
    estModT76.safeMedia({ items: "3", bytes: 5 }) === null,
    "non-numeric items read as absent (strict, like every sanitiser - no string coercion)",
  );
  // Caps (M2 review fix): clamped, not rejected - aligned with the detector
  // cap (4096) and the sane byte magnitude (1e12, like the lifetime totals).
  assert(
    JSON.stringify(estModT76.safeMedia({ items: 9999, bytes: 5 })) === '{"items":4096,"bytes":5}',
    "items clamped to the detector cap",
  );
  assert(
    JSON.stringify(estModT76.safeMedia({ items: 2, bytes: 2e12 })) === '{"items":2,"bytes":1000000000000}',
    "bytes clamped to the sane magnitude",
  );
  const sid = "ses_MEDIA_RT";
  const liveShape = (extra = {}) => ({
    model: "model-alpha",
    userChars: 400,
    assistantChars: 300,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    toolOutByTool: {},
    systemChars: 250,
    toolSchemasChars: null,
    reclaim: null,
    capturedAt: new Date().toISOString(),
    source: "context-hook",
    ...extra,
  });
  // A measured write with media persists it verbatim.
  cacheMod.breakdownCache.set(sid, liveShape({ mediaItems: 2, mediaBytes: 2048 }));
  quietErr(() => mod.writeStateFile(sid, "model-alpha", "test-provider", 1000, 1000, 0));
  let e = read()[sid];
  assert(
    e && e.media && e.media.items === 2 && e.media.bytes === 2048,
    `media persisted: ${JSON.stringify(e && e.media)}`,
  );
  assert(e.categories.user === 400, "categories measured alongside");
  // 2.1.3 owner rework: the residual PARTITIONS - with detections the whole
  // residual goes to the media cell and other reads 0.
  assert(
    e.categories.media === 50 && e.categories.other === 0,
    `residual partitions into media 50 / other 0, got ${e.categories.media}/${e.categories.other}`,
  );
  // A borrowed snapshot (cache cleared, state only) keeps the honest label:
  // stateEntryToBreakdown carries media WITH the residual it annotates.
  cacheMod.breakdownCache.delete(sid);
  const borrowed = v2ModT73
    .buildLiveLinesV2(sid, "model-alpha", "test-provider", 1000, 1000, 0)
    .find((l) => l.trim().startsWith("media"));
  assert(
    !!borrowed && borrowed.includes("50") && borrowed.includes("(2 items, ~2.0 kB)"),
    `borrowed snapshot keeps the media label: ${borrowed}`,
  );
  // An unmeasured same-model write (mirror/idle: no breakdown) INHERITS the
  // categories AND the media with them (M1 review fix) - the residual on
  // screen is still the media-inflated number, so the label must follow.
  quietErr(() => mod.writeStateFile(sid, "model-alpha", "test-provider", 1200, 1200, 0));
  e = read()[sid];
  assert(e.ctx === 1200, `mirror write landed: ${e.ctx}`);
  assert(e.categories.user === 400, `categories inherited: ${e.categories.user}`);
  assert(
    e.categories.media === 250 && e.categories.other === 0,
    `media attribution inherited (items > 0), cell re-derived from the recomputed residual (input 1200 - 950 text = 250): ${e.categories.media}/${e.categories.other}`,
  );
  assert(
    e.media && e.media.items === 2 && e.media.bytes === 2048,
    `mirror write inherits media with the categories: ${JSON.stringify(e.media)}`,
  );
  // A model-rotation write drops the media (no inherited categories -> no
  // inherited media): a borrowed entry must not acquire foreign media.
  quietErr(() => mod.writeStateFile(sid, "model-beta", "test-provider", 1200, 1200, 0));
  e = read()[sid];
  assert(
    !Object.prototype.hasOwnProperty.call(e, "media"),
    `a model-rotation write must not carry the old model's media: ${JSON.stringify(e.media)}`,
  );
  assert(e.categories.user === 0, "the rotated entry re-measures from zero (pc null)");
  assert(
    e.categories.media === 0,
    `a rotated entry re-measures with media 0 (no inherited items): ${e.categories.media}`,
  );
  // A media-free MEASURED write omits the field entirely (the house rule:
  // nothing measured -> no field; legacy entries read identically).
  const sid0 = "ses_MEDIA_FREE";
  cacheMod.breakdownCache.set(sid0, liveShape());
  quietErr(() => mod.writeStateFile(sid0, "model-alpha", "test-provider", 1000, 1000, 0));
  e = read()[sid0];
  assert(
    !Object.prototype.hasOwnProperty.call(e, "media"),
    "media-free measurement -> no media field",
  );
  assert(
    e.categories.media === 0 && e.categories.other === 50,
    `media-free measurement partitions the whole residual into other: ${e.categories.media}/${e.categories.other}`,
  );
  cacheMod.breakdownCache.delete(sid0);
});

// T109 (2.1.3) - the partition must not move the MATH. `media` and `other`
// split the SAME residual (input - sum of the 7 text categories): a media
// session prints the annotated media row PLUS a plain `other 0`; a media-free
// session keeps the exact pre-2.1.3 `other` wording. The calibration line
// still adds up (the B25 guard sums both residual rows), and all wordings are
// pinned exactly so a silent drift in either direction fails the gate.
check("T109 buildLiveLinesV2: the media/other partition changes the labels, never the number or the calibration", () => {
  const liveShape = (extra = {}) => ({
    model: "model-alpha",
    userChars: 400,
    assistantChars: 300,
    reasoningChars: 0,
    toolArgsChars: 0,
    toolOutChars: 0,
    systemChars: 250,
    toolSchemasChars: null,
    capturedAt: new Date().toISOString(),
    source: "context-hook",
    ...extra,
  });
  // Same measurement, one with media and one without: 950 text + 50 residual
  // against an exact input of 1000.
  cacheModT73.breakdownCache.set("ses_T109M", liveShape({ mediaItems: 2, mediaBytes: 2048 }));
  cacheModT73.breakdownCache.set("ses_T109O", liveShape());
  try {
    const mediaLines = v2ModT73
      .buildLiveLinesV2("ses_T109M", "model-alpha", "test-provider", 1000, 1000, 0)
      .map((l) => l.trim());
    const mediaLine = mediaLines.find((l) => l.startsWith("media"));
    assert(
      !!mediaLine,
      "a media measurement prints the media row",
    );
    assert(
      mediaLine ===
        "media       50 (2 items, ~2.0 kB) (= input - sum of text estimates; media tokens are priced provider-side)",
      `media wording pinned exactly, got: ${mediaLine}`,
    );
    // The partition's zero half: `other` keeps its own row and reads a plain
    // 0 - the residual went to media, the table still names both cells.
    const otherZero = mediaLines.indexOf("other       0");
    assert(otherZero > -1, `a media session prints a plain "other 0" row, got: ${mediaLines.join(" | ")}`);
    assert(
      mediaLines.findIndex((l) => l.startsWith("media")) < otherZero,
      "the media row prints before the other row",
    );
    // The calibration is untouched: the table still sums to the exact input
    // (the partition moves the residual between two cells without adding any).
    const cal = v2ModT73
      .buildLiveLinesV2("ses_T109M", "model-alpha", "test-provider", 1000, 1000, 0)
      .find((l) => l.includes("calibration"));
    assert(
      !!cal && cal.includes("table=1.0k") && cal.includes("exact=1.0k") && cal.includes("(ok)"),
      `calibration unchanged under the partition: ${cal}`,
    );
    // The legacy branch is pinned just as hard: a media-free payload keeps
    // the exact `other` wording and the SAME residual number, with no media
    // row anywhere.
    const freeLines = v2ModT73
      .buildLiveLinesV2("ses_T109O", "model-alpha", "test-provider", 1000, 1000, 0)
      .map((l) => l.trim());
    const otherLine = freeLines.find((l) => l.startsWith("other"));
    assert(
      !!otherLine && otherLine === "other       50 (= input - sum of estimates)",
      `legacy other wording pinned exactly, got: ${otherLine}`,
    );
    assert(
      !freeLines.some((l) => l.startsWith("media")),
      "a media-free payload prints no media row",
    );
  } finally {
    cacheModT73.breakdownCache.delete("ses_T109M");
    cacheModT73.breakdownCache.delete("ses_T109O");
  }
});

// T110 (2.1.3) - the residual partition property: `media` and `other` are two
// cells of ONE residual, so media+other equals the old single residual in
// BOTH branches, and sumCategories counts each token exactly once (the 9th
// cell must not double-count the partitioned residual). Legacy categories
// without the cell read 0 and keep their 8-key sum.
check("T110 breakdownCategories partition + sumCategories counts the residual once", () => {
  // 950 measured against 1000 -> residual 50.
  const base = { userChars: 400, assistantChars: 300, systemChars: 250 };
  const withItems = mod.breakdownCategories({ ...base, mediaItems: 3, mediaBytes: 4096 }, 1000);
  const withoutItems = mod.breakdownCategories({ ...base }, 1000);
  assert(
    withItems.media === 50 && withItems.other === 0,
    `items > 0: the whole residual goes to media, got ${withItems.media}/${withItems.other}`,
  );
  assert(
    withoutItems.media === 0 && withoutItems.other === 50,
    `items == 0: the whole residual stays in other, got ${withoutItems.media}/${withoutItems.other}`,
  );
  assert(
    withItems.media + withItems.other === 50 && withoutItems.media + withoutItems.other === 50,
    "media + other == the old single residual in both branches",
  );
  // The clamp edge: a zero residual with detections stays all-zero (no
  // fabricated media tokens).
  const zeroResidual = mod.breakdownCategories({ ...base, mediaItems: 2 }, 950);
  assert(zeroResidual.media === 0 && zeroResidual.other === 0, "a zero residual partitions to 0/0");
  // sumCategories includes media without double-counting: the 9-key sum
  // equals the measured total, and moving the residual between the two cells
  // never changes it.
  const cats = {
    user: 400,
    assistant: 300,
    reasoning: 0,
    toolArgs: 0,
    toolOut: 0,
    system: 250,
    toolSchemas: null,
    media: 50,
    other: 0,
  };
  const catsFlipped = { ...cats, media: 0, other: 50 };
  assert(mod.sumCategories(cats) === 1000, `sumCategories includes media: ${mod.sumCategories(cats)}`);
  assert(mod.sumCategories(cats) === mod.sumCategories(catsFlipped), "the partition total is branch-independent");
  // Legacy persisted categories (no media cell) read 0 and keep the 8-key sum.
  const legacy = mod.safeCategories({ user: 100, assistant: 200, other: 700 });
  assert(legacy.media === 0, "legacy categories without a media cell read 0");
  assert(mod.sumCategories(legacy) === 1000, "legacy sum unchanged");
});

// T111 (2.1.3) - two FINAL notes stamped inside the SAME ISO millisecond
// must both land. The log merge (writeLog) dedups blocks by WHOLE-BLOCK
// identity - the timestamped header IS the identity - so byte-identical
// same-ms notes collapsed and silently dropped the second run's summary.
// That was the intermittent T91/T92 failure ("the re-armed run-end must
// persist again"): a fast machine plus the throttled state write between
// two re-armed run ends can stamp both headers in one millisecond.
// pushFinalSummary now stamps monotonic per process, so the second note
// advances by 1 ms and both persist. Direct log-layer pin: no event
// plumbing, no timing luck.
const stateModT111 = await import(pathToFileURL(join(repoRoot, "lib", "state.js")).href);
check("T111 pushFinalSummary: same-millisecond FINAL notes both land", () => {
  const sid = "ses_STAMP";
  const notes = () => {
    try {
      return (
        readFileSync(process.env.OPENCODE_CONTEXT_INDICATOR_LOG_FILE, "utf8")
          .split(`FINAL session=${sid}`).length - 1
      );
    } catch {
      return 0; // the log may not exist yet - absence means zero notes
    }
  };
  const before = notes();
  const ms = Date.now();
  const note = [
    `[${new Date(ms).toISOString()}] FINAL session=${sid}`,
    "  in=1.0k exact=1.0k (ok)",
  ];
  // Distinct claim keys (two real run-end events), byte-identical blocks
  // (same session, same counters, same millisecond): exactly what two
  // re-armed run ends produce on a fast machine. The second note must be
  // stamped +1 ms by pushFinalSummary, not dropped by the merge.
  stateModT111.pushFinalSummary(`stamp:${sid}:a`, note);
  stateModT111.pushFinalSummary(`stamp:${sid}:b`, note);
  const after = notes();
  assert(
    after === before + 2,
    `two same-ms FINAL notes must both persist, got ${after - before}`,
  );
});

// T112a/b (2.1.4, OI-3) - the "experimental.step" turn-boundary handler. The
// hook (host 2.6.0, SessionStep { sessionID, first, messages }) fires before
// EVERY model step; only first=true (the first step of a new user turn) acts:
// it drops the in-memory prompt-cache TRIO (read/write/anchor - they move
// together) for the session so the live surfaces immediately stop pairing the
// fresh prompt with the PREVIOUS turn's cache figures. Deleting the anchor
// alone would leave the old read/write in place and let the next write path
// re-anchor them to the new prompt (see T116). lastKnownInputCache (the input
// display) must survive - it is meant to persist until the new measurement
// replaces it. Both tests drive the exported handler directly with wire-shaped
// steps (no host, no events).
const v2ModT112 = await import(pathToFileURL(join(repoRoot, "lib", "v2.js")).href);
const cacheModT112 = await import(pathToFileURL(join(repoRoot, "lib", "cache.js")).href);
const T112_SID = "ses_T112";
check("T112a onV2ExperimentalStep: first=true clears the WHOLE cache trio, keeps the input display", () => {
  // Seed the trio the way the step.ended ingestion leaves it after a turn
  // that reported cache figures: pair + its full-prompt anchor + the display
  // input (the anchor equals the display input while they describe one
  // request - exactly the state a turn boundary interrupts).
  cacheModT112.lastKnownCacheReadCache.set(T112_SID, 600);
  cacheModT112.lastKnownCacheWriteCache.set(T112_SID, 200);
  cacheModT112.lastKnownCacheInputCache.set(T112_SID, 1800);
  cacheModT112.lastKnownInputCache.set(T112_SID, 1800);
  v2ModT112.onV2ExperimentalStep(
    { sessionID: T112_SID, first: true, messages: [{ text: "fresh prompt" }] },
    null,
  );
  assert(
    cacheModT112.lastKnownCacheInput(T112_SID) === null,
    `the pair anchor must be gone at the turn boundary, got ${cacheModT112.lastKnownCacheInput(T112_SID)}`,
  );
  assert(
    cacheModT112.lastKnownCacheInputCache.has(T112_SID) === false,
    "the pair slot itself must be deleted, not just nulled",
  );
  // The read/write figures move WITH the anchor: leaving them behind would
  // let a later write see an "own pair" and re-anchor it to the new prompt.
  assert(
    cacheModT112.lastKnownCacheRead(T112_SID) === null &&
      cacheModT112.lastKnownCacheWrite(T112_SID) === null,
    "read/write must go with the anchor (whole trio), got " +
      `${cacheModT112.lastKnownCacheRead(T112_SID)}/${cacheModT112.lastKnownCacheWrite(T112_SID)}`,
  );
  assert(
    cacheModT112.lastKnownInput(T112_SID) === 1800,
    `the last-known input display must survive the boundary, got ${cacheModT112.lastKnownInput(T112_SID)}`,
  );
});
check("T112b onV2ExperimentalStep: first=false (later step / post-compaction refire) is a no-op", () => {
  cacheModT112.lastKnownCacheReadCache.set(T112_SID, 600);
  cacheModT112.lastKnownCacheWriteCache.set(T112_SID, 200);
  cacheModT112.lastKnownCacheInputCache.set(T112_SID, 1800);
  cacheModT112.lastKnownInputCache.set(T112_SID, 1800);
  v2ModT112.onV2ExperimentalStep({ sessionID: T112_SID, first: false, messages: [] }, null);
  assert(
    cacheModT112.lastKnownCacheInput(T112_SID) === 1800,
    "the pair must survive a non-first step (step.ended owns the slot after it)",
  );
  assert(
    cacheModT112.lastKnownCacheRead(T112_SID) === 600 &&
      cacheModT112.lastKnownCacheWrite(T112_SID) === 200,
    "a non-first step leaves the whole trio alone",
  );
  assert(cacheModT112.lastKnownInput(T112_SID) === 1800, "the input display is untouched too");
  // A missing/foreign payload shape must not throw and must not touch the map.
  v2ModT112.onV2ExperimentalStep(null, null);
  v2ModT112.onV2ExperimentalStep({ sessionID: T112_SID }, null);
  assert(cacheModT112.lastKnownCacheInput(T112_SID) === 1800, "junk steps change nothing");
});

// T112c (2.1.4, OI-3) - the registration is DEFENSIVE. Verified against the
// host sources (packages/core/src/plugin/hooks.ts, 2.5.1 == 2.6.0): register()
// does NOT validate hook names - a pre-2.6.0 host ACCEPTS the registration
// and the callback simply never fires (silently inert, no behavior change).
// What must still hold is the rejecting-host path: a host that THROWS for the
// unknown name must not break setup() - the failure is logged ONCE through
// logErr and setup continues exactly as before (the other hooks registered,
// the event stream started, the dispose returned). Drives the real setup()
// against a stub context whose session.hook rejects only for
// "experimental.step".
{
  const setupHooksT112 = [];
  let subscribedT112 = false;
  const setupCtxT112 = {
    session: {
      hook: async (name) => {
        if (name === "experimental.step") {
          throw new Error("unknown hook: experimental.step");
        }
        setupHooksT112.push(name);
        return { dispose() {} };
      },
    },
    // Ends immediately: setup() starts the stream and this proves it got that
    // far (the registration failure must not stop the setup sequence).
    event: {
      subscribe: async function* () {
        subscribedT112 = true;
      },
    },
    // Keeps the fire-and-forget limits prefetch quiet (it resolves instead of
    // rejecting into logErr after this test's console capture closed).
    model: { list: async () => ({ data: [] }) },
  };
  const errsT112 = [];
  const oeT112 = console.error;
  console.error = (...a) => errsT112.push(a.map(String).join(" "));
  let disposeT112 = null;
  let setupThrewT112 = null;
  try {
    disposeT112 = await mod.default.setup(setupCtxT112);
  } catch (err) {
    setupThrewT112 = err;
  } finally {
    console.error = oeT112;
  }
  // The event-stream IIFE starts on a microtask; let it run so `subscribed`
  // reflects the completed setup sequence.
  await new Promise((resolve) => setImmediate(resolve));
  check("T112c setup survives a host that rejects experimental.step (other hooks still registered)", () => {
    assert(setupThrewT112 == null, `setup must not throw: ${setupThrewT112}`);
    assert(
      setupHooksT112.join(",") === "context,compaction",
      `the regular hooks must still register, got [${setupHooksT112.join(", ")}]`,
    );
    assert(subscribedT112, "setup must continue past the failed registration to the event stream");
    assert(typeof disposeT112 === "function", "setup must still return its dispose");
    const stepErrs = errsT112.filter((l) => l.includes("experimental.step"));
    assert(
      stepErrs.length === 1,
      `the registration failure must log exactly once via logErr, got ${stepErrs.length}: ${JSON.stringify(errsT112)}`,
    );
    disposeT112?.();
  });
}

// T113/T114/T115 (2.1.4, XS-1, upstream request #58024) - the cross-session
// aggregate behind the Desktop panel's "All sessions" line. Pure function over
// the state.json entry list: the same phantom filter the family walk uses,
// the persisted pair anchors only when they are valid, and null (not 0) for
// every figure that cannot be computed honestly.
const dmModT113 = await import(pathToFileURL(join(repoRoot, "lib", "desktop.js")).href);
const rpcModT113 = await import(pathToFileURL(join(repoRoot, "lib", "rpc.js")).href);
const T113_ENTRY = (over) => ({
  sessionID: "ses_XS",
  parentID: null,
  input: 1000,
  ctx: 1200,
  categories: { user: 400, assistant: 300, reasoning: 0, toolArgs: 0, toolOut: 0, system: 200, toolSchemas: 100, media: 0, other: 0 },
  ...over,
});
check("T113 computeCrossSessionStats: phantom filter, distinct sessions, input sums", () => {
  const stats = dmModT113.computeCrossSessionStats([
    // Two measured sessions of one project + one phantom (all-zero) + junk.
    T113_ENTRY({ sessionID: "ses_A" }),
    T113_ENTRY({ sessionID: "ses_B", input: 500, ctx: 600 }),
    // Phantom: no categories, no ctx, no input (the isEmptyStateEntry triple).
    T113_ENTRY({ sessionID: "ses_PHANTOM", input: 0, ctx: 0, categories: {} }),
    // A session that only ever reported a lifetime total is NOT a phantom,
    // but it adds no input (input 0).
    T113_ENTRY({ sessionID: "ses_LIFETIME", input: 0, ctx: 0, categories: {}, lifetimeTokens: 77 }),
    null,
    "junk",
  ]);
  assert(stats.sessions === 3, `3 distinct measured sessions, got ${stats.sessions}`);
  assert(stats.inputTokens === 1500, `input sums over non-phantom entries, got ${stats.inputTokens}`);
  // The empty list and non-list inputs are safe: nothing measured -> zero
  // sessions, and every optional figure stays null (never a fabricated 0).
  const empty = dmModT113.computeCrossSessionStats([]);
  assert(
    empty.sessions === 0 && empty.inputTokens === 0 && empty.cacheInputTokens === null &&
      empty.hitRate === null && empty.lifetimeTokens === null,
    `empty snapshot: ${JSON.stringify(empty)}`,
  );
});
check("T114 computeCrossSessionStats: pair validity gates cacheInputTokens/hitRate", () => {
  // A MIXED population: one valid pair (anchor <= input), one invalid
  // (anchor > input: a legacy or hand-edited entry), one without any anchor
  // (pre-2.0.6 shape), one with a junk anchor and one with a negative input
  // (state.json is untrusted - the sumCtx stance: garbage must not poison
  // the sums or the rate).
  const stats = dmModT113.computeCrossSessionStats([
    T113_ENTRY({ sessionID: "ses_OK", input: 1000, cacheInput: 900 }),
    T113_ENTRY({ sessionID: "ses_OVER", input: 500, cacheInput: 900 }),
    T113_ENTRY({ sessionID: "ses_LEGACY", input: 700 }),
    T113_ENTRY({ sessionID: "ses_NAN", input: 300, cacheInput: "junk" }),
    T113_ENTRY({ sessionID: "ses_NEG", input: -400, ctx: 10, categories: { other: 10 }, cacheInput: -300 }),
  ]);
  assert(stats.cacheInputTokens === 900, `only the valid anchor sums, got ${stats.cacheInputTokens}`);
  assert(
    stats.inputTokens === 2500,
    `unpaired sessions still count into inputTokens, got ${stats.inputTokens}`,
  );
  assert(
    stats.hitRate != null && Math.abs(stats.hitRate - 900 / 1000) < 1e-12,
    `hit rate denominator = prompts of the PAIR-VALID sessions only (the panel promises "across sessions with a reported cache pair"), got ${stats.hitRate}`,
  );
  // No valid pair at all -> both figures null (rendered "hit n/a", never 0%).
  const noPair = dmModT113.computeCrossSessionStats([
    T113_ENTRY({ sessionID: "ses_LEGACY", input: 700 }),
    T113_ENTRY({ sessionID: "ses_OVER", input: 500, cacheInput: 900 }),
  ]);
  assert(
    noPair.cacheInputTokens === null && noPair.hitRate === null,
    `no valid pair -> null/null, got ${JSON.stringify(noPair)}`,
  );
  // Zero input with a valid pair cannot form a rate either (nothing measured).
  const zeroInput = dmModT113.computeCrossSessionStats([
    T113_ENTRY({ sessionID: "ses_ZERO", input: 0, ctx: 5, categories: { other: 5 }, cacheInput: 0 }),
  ]);
  assert(
    zeroInput.cacheInputTokens === 0 && zeroInput.hitRate === null,
    `0/0 is not a rate, got ${JSON.stringify(zeroInput)}`,
  );
});
check("T115 computeCrossSessionStats: lifetime null when unreported, summed when reported", () => {
  // No entry reports a lifetime -> null (the panel renders "not reported").
  const none = dmModT113.computeCrossSessionStats([T113_ENTRY({}), T113_ENTRY({ sessionID: "ses_B" })]);
  assert(none.lifetimeTokens === null, `unreported lifetime must be null, got ${none.lifetimeTokens}`);
  // Reported values sum; a garbage/negative figure is ignored, and a phantom
  // entry never contributes (a phantom has no lifetime by definition - a
  // lifetime-only entry is a measurement, see isEmptyStateEntry).
  const some = dmModT113.computeCrossSessionStats([
    T113_ENTRY({ sessionID: "ses_A", lifetimeTokens: 1200 }),
    T113_ENTRY({ sessionID: "ses_B", lifetimeTokens: 80 }),
    T113_ENTRY({ sessionID: "ses_C", lifetimeTokens: -5 }),
    T113_ENTRY({ sessionID: "ses_D", lifetimeTokens: "junk" }),
    T113_ENTRY({ sessionID: "ses_PHANTOM", input: 0, ctx: 0, categories: {} }),
  ]);
  assert(some.lifetimeTokens === 1280, `reported lifetimes sum, got ${some.lifetimeTokens}`);
  // A lifetime-only session IS measured (it counts as a session) and its
  // total is the only honest figure - it must surface, not be dropped.
  const lifetimeOnly = dmModT113.computeCrossSessionStats([
    T113_ENTRY({ sessionID: "ses_LIFETIME", input: 0, ctx: 0, categories: {}, lifetimeTokens: 77 }),
  ]);
  assert(
    lifetimeOnly.sessions === 1 && lifetimeOnly.lifetimeTokens === 77 &&
      lifetimeOnly.inputTokens === 0,
    `a lifetime-only session is measured, got ${JSON.stringify(lifetimeOnly)}`,
  );
  // The additive RPC contract: cross is optional on the wire (an older server
  // does not emit it) and only the always-computable fields are required.
  const out = rpcModT113.DesktopContextRpc.methods.family.output;
  assert(
    out.properties.cross && out.properties.cross.type === "object",
    "the family output schema must carry the cross aggregate",
  );
  assert(
    !out.required.includes("cross"),
    "cross must stay optional on the wire (older GUI bundles keep working)",
  );
  assert(
    out.properties.cross.required.join(",") === "sessions,inputTokens",
    `only sessions/inputTokens are required inside cross, got [${out.properties.cross.required.join(",")}]`,
  );
  // The file's forward-compat policy (docs/internals.md): output schemas keep
  // additionalProperties TRUE at every level, so a newer server cannot fail
  // an older window's validation by adding a field.
  assert(
    out.properties.cross.additionalProperties === true,
    `cross must tolerate extra fields from a newer server, got ${out.properties.cross.additionalProperties}`,
  );
});

// T116 (2.1.4 fix-round, OI-3) - the turn boundary must invalidate the WHOLE
// cache trio, not only the anchor. Regression chain: turn N reports cache
// (trio filled, persisted with its own anchor) -> the boundary fires ->
// the first step of turn N+1 reports NO cache (the step.ended ingestion
// leaves read/write untouched) -> the throttled live-write and the run-end
// write read the maps exactly as the code does below. With only the anchor
// deleted, the write path would carry the OLD read/write with cacheInput=null,
// state.js would see ownPair===true and anchor cacheInput to the NEW full
// prompt - a "valid" pair of old figures against a different request, and
// every hit-rate surface (TUI panel, Desktop rows, /context-diff,
// cross.hitRate) would print a percentage from the wrong turn. With the trio
// gone, ownPair===false and the write inherits the previous trio with its own
// anchor (n/a semantics). Driven through the exported helpers: the real
// handleV2Event step.ended pipeline for both turns and the real boundary
// handler; the final write replicates the v2 write path's map reads.
const T116_SID = "ses_T116";
const t116Ctx = {}; // step.ended needs no host surface (limits/breakdown are fault-tolerant)
// Turn N: a step that REPORTED cache - the trio is stored and the throttled
// write persists it with its own anchor (first write for this sid: no throttle).
await mod.handleV2Event(t116Ctx, {
  type: "session.step.ended",
  data: {
    sessionID: T116_SID,
    model: { id: "model-alpha", providerID: "test-provider" },
    tokens: { input: 1500, output: 300, cache: { read: 600, write: 200 } },
  },
});
const turnNT116 = read().ses_T116;
const T116_ANCHOR = turnNT116.cacheInput;
// The turn boundary (the real handler).
v2ModT112.onV2ExperimentalStep({ sessionID: T116_SID, first: true }, null);
// Turn N+1, first step: the provider stays SILENT about the cache.
await mod.handleV2Event(t116Ctx, {
  type: "session.step.ended",
  data: { sessionID: T116_SID, tokens: { input: 2000, output: 100 } },
});
// The write replica: the SAME map reads the v2 write path performs
// (throttled live-write lib/v2.js and the run-end write) - via the lib/cache.js
// accessors (index.js re-exports the cache trio; input/ctx live only here).
mod.writeStateFile(
  T116_SID,
  "model-alpha",
  "test-provider",
  cacheModT112.lastKnownInput(T116_SID),
  cacheModT112.lastKnownCtx(T116_SID),
  0,
  {
    cacheRead: cacheModT112.lastKnownCacheRead(T116_SID),
    cacheWrite: cacheModT112.lastKnownCacheWrite(T116_SID),
    cacheInput: cacheModT112.lastKnownCacheInput(T116_SID),
  },
);
check("T116 boundary -> silent step.ended -> writeStateFile: entry.cacheInput stays the PREVIOUS anchor (not the new input)", () => {
  // Precondition: turn N persisted the measured pair anchored to its own
  // full prompt (the state a turn boundary interrupts).
  assert(
    turnNT116.cacheRead === 600 && turnNT116.cacheWrite === 200 &&
      T116_ANCHOR === turnNT116.input,
    `turn N must persist its trio with its own anchor, got ${JSON.stringify(turnNT116)}`,
  );
  // After the boundary + the silent step, the maps hold NOTHING for the
  // session - the whole trio went with the anchor.
  assert(
    cacheModT112.lastKnownCacheRead(T116_SID) === null &&
      cacheModT112.lastKnownCacheWrite(T116_SID) === null &&
      cacheModT112.lastKnownCacheInput(T116_SID) === null,
    "the boundary must leave no read/write/anchor behind (trio, not the anchor alone)",
  );
  // ownPair===false -> the write inherits the persisted previous trio with
  // its own anchor instead of fabricating a pair against the new prompt.
  const e = read().ses_T116;
  assert(
    e.cacheRead === 600 && e.cacheWrite === 200,
    `the previous pair figures must be inherited, got ${e.cacheRead}/${e.cacheWrite}`,
  );
  assert(
    e.cacheInput === T116_ANCHOR,
    `cacheInput must stay the PREVIOUS anchor (${T116_ANCHOR}), got ${e.cacheInput}`,
  );
  assert(
    e.input === 2000 && e.cacheInput !== e.input,
    `the new prompt (2000) must NOT be anchored to the old pair, got input=${e.input} cacheInput=${e.cacheInput}`,
  );
  // Control pin (the state-layer contract the bug exploited): a leftover
  // read/write WOULD be re-anchored to the new prompt - proving this chain
  // catches exactly the bug the trio deletion removes.
  mod.writeStateFile("ses_T116BG", "model-alpha", "test-provider", 2000, 2000, 0, {
    cacheRead: 600,
    cacheWrite: 200,
    cacheInput: null,
  });
  assert(
    read().ses_T116BG.cacheInput === 2000,
    `control: an own read/write re-anchors cacheInput to the new prompt, got ${read().ses_T116BG.cacheInput}`,
  );
});

if (failed) fatal(`${failed} unit test(s) failed`);
pass(`all ${ranChecks} unit checks passed so far (the (g)/(h) GUI checks follow)`);

// ---------------------------------------------------------------------------
// (e) corporate-identifier scan - no employer/vendor-specific names may appear
// in the published surface (index.js, tui.ts, lib/, README.md, package.json)
// or anywhere in the test tree.  The pattern is assembled from string
// fragments so this guard's own source cannot trip the check it performs.
// ---------------------------------------------------------------------------
console.log("\n(e) corporate-identifier scan...");
const FORBIDDEN = new RegExp(
  ["la" + "nit", "d" + "ks", "deep" + "seek"].join("|"),
  "i",
);
const scanFiles = [
  "index.js",
  "tui.ts",
  "README.md",
  "package.json",
  "CHANGELOG.md",
  "docs/internals.md",
  "docs/basics.md",
  "tsconfig.gui.json",
];
for (const dir of ["lib", "test", "gui"]) {
  const abs = join(repoRoot, dir);
  if (!existsSync(abs)) continue;
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    if (ent.isFile()) scanFiles.push(`${dir}/${ent.name}`);
  }
}
// docs/internals.md and docs/basics.md ship in the tarball (gate (a)
// allowlist), so they are scanned above; any other docs/ entry is a binary
// screenshot with no text.

const hits = [];
for (const rel of scanFiles) {
  let text;
  try { text = readFileSync(join(repoRoot, rel), "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (FORBIDDEN.test(line)) hits.push(`${rel}:${i + 1}`);
  });
}
if (hits.length) {
  fatal(`corporate identifier(s) found in repo (${hits.length}): ${hits.join(", ")}`);
}
pass(`no corporate identifiers in ${scanFiles.length} scanned files`);

// ---------------------------------------------------------------------------
// (f) non-English scan. The plugin code and its published surface must contain
// nothing in any language other than English. Implementation: flag any
// non-ASCII LETTER (\p{L} with a code point above U+007F) - this catches
// Cyrillic/CJK/Arabic/etc. words while allowing typographic punctuation
// (em-dash, ellipsis, arrows, checkmarks) that English text legitimately uses.
// The regex uses \u escapes and \p classes only - this source can never trip
// itself (same trick as the corporate-identifier guard above).
// ---------------------------------------------------------------------------
console.log("\n(f) non-English scan...");
const NON_ASCII = /[^\x00-\x7F]/;
const NON_ASCII_LETTER = /\p{L}/u;
const nonEnglishHits = [];
for (const rel of scanFiles) {
  let text;
  try { text = readFileSync(join(repoRoot, rel), "utf8"); } catch { continue; }
  text.split("\n").forEach((line, i) => {
    if (!NON_ASCII.test(line)) return;
    for (const ch of line) {
      if (ch.codePointAt(0) > 0x7f && NON_ASCII_LETTER.test(ch)) {
        nonEnglishHits.push(`${rel}:${i + 1}`);
        break;
      }
    }
  });
}
if (nonEnglishHits.length) {
  fatal(
    `non-English (non-ASCII letter) text found in repo (${nonEnglishHits.length}): ` +
      `${nonEnglishHits.slice(0, 10).join(", ")}${nonEnglishHits.length > 10 ? " ..." : ""}`,
  );
}
pass(`no non-ASCII letters in ${scanFiles.length} scanned files`);

// The lockfile is NOT one of the text-scanned files above: its integrity
// hashes are base64 and would false-positive the corporate regex. But it must
// be valid JSON, or `npm ci` in CI fails with EUSAGE ("no package-lock.json or
// lockfileVersion >= 1") - npm treats an unparseable lock as missing.
try {
  JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
} catch (e) {
  fatal(`package-lock.json is not valid JSON (npm ci will fail): ${e.message}`);
}
pass("package-lock.json is valid JSON");

// ---------------------------------------------------------------------------
// (g) Psychoscript GUI plugin manifest (the ./gui-experimental export)
//
// 2.2.0 ships the plugin as SOURCES: gui/plugin.toml (the manifest the host
// trusts) plus plain CommonJS files the plugin VM loads directly - no build
// step, no artifact to go stale. This gate validates what actually ships:
//   - gui/plugin.toml parses and satisfies the shipped plugin.schema.json
//     (required fields, patterns, enum-only arrays, declared stores);
//   - the manifest version equals package.json's (one version for the repo -
//     any gui/ file change re-triggers the host's trust prompt, so the
//     manifest must move with every release);
//   - the entry and every gui/*.js file are CommonJS-only (no ESM
//     import/export) and every require() stays inside the VM's allowlist:
//     the three host modules plus local ./ files. Node built-ins, bare
//     specifiers and renderer libraries cannot resolve in the VM at all;
//   - the port copies' row list matches lib/rpc.js's DESKTOP_ROW_KEYS, so a
//     wire change fails here instead of rendering undefined labels.
// The one-line TOML reader strips comments greedily, so manifest string
// values must not contain " #"; anything the reader does not understand
// fails the gate instead of passing silently.
// ---------------------------------------------------------------------------
// gui/*.js are CommonJS FOR THE PLUGIN VM, but the repo's package.json sets
// "type": "module" - plain Node would treat them as ESM and their
// module.exports would vanish. The gates load them the way the VM does:
// source-wrapped in a Function with an injected require.
const loadGuiCjs = (absPath, requireFn) => {
  const module_ = { exports: {} };
  new Function("require", "module", "exports", readFileSync(absPath, "utf8"))(
    requireFn || (() => { throw new Error(`unexpected require() from ${absPath}`); }),
    module_,
    module_.exports,
  );
  return module_.exports;
};

console.log("\n(g) Psychoscript GUI plugin manifest...");
{
  const manifestRel = "gui/plugin.toml";
  const manifestAbs = join(repoRoot, manifestRel);
  if (!existsSync(manifestAbs)) {
    fatal(`${manifestRel} is missing - package.json exports "./gui-experimental" at it`);
  }
  const schemaRel = join("node_modules", "@opencode", "plugin", "gui-experimental", "plugin.schema.json");
  const schemaAbs = join(repoRoot, schemaRel);
  if (!existsSync(schemaAbs)) {
    fatal(`${schemaRel} is missing - run npm install first (the schema ships with @opencode/plugin)`);
  }
  const schema = JSON.parse(readFileSync(schemaAbs, "utf8"));

  // Minimal TOML read for THIS manifest's shape: `key = value` lines under
  // `[table]` / `[[array-of-table]]` headers; string / number / boolean /
  // [array] values; # comments.
  const manifestText = readFileSync(manifestAbs, "utf8");
  const tomlFail = (why) => fatal(`${manifestRel} ${why}`);
  const toml = { top: {}, tables: [], arrays: [] };
  let section = toml.top;
  manifestText.split(/\r?\n/).forEach((rawLine, i) => {
    const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
    if (!line) return;
    const header = line.match(/^\[\[(.+)\]\]$/) || line.match(/^\[(.+)\]$/);
    if (header) {
      const name = header[1].trim();
      if (!/^[A-Za-z0-9_-]+$/.test(name)) tomlFail(`line ${i + 1}: unsupported table name "${name}"`);
      const entry = {};
      if (line.startsWith("[[")) toml.arrays.push({ name, entry });
      else toml.tables.push({ name, entry });
      section = entry;
      return;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) tomlFail(`line ${i + 1}: cannot parse "${rawLine.trim()}"`);
    const key = kv[1];
    const value = kv[2].trim();
    // TOML forbids redefining a key: a silent overwrite could hide a
    // merge-edit mistake (two "version" lines - which one ships?).
    // hasOwnProperty, not `!== undefined`: a key named toString/constructor
    // must not false-positive against Object.prototype.
    if (Object.prototype.hasOwnProperty.call(section, key)) {
      tomlFail(`line ${i + 1}: duplicate key "${key}" in this section`);
    }
    try {
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        section[key] = JSON.parse(value); // a basic TOML string parses as JSON here
      } else if (value === "true" || value === "false") {
        section[key] = value === "true";
      } else if (value.startsWith("[") && value.endsWith("]")) {
        const inner = value.slice(1, -1).trim();
        section[key] = inner === "" ? [] : inner.split(",").map((s) => JSON.parse(s.trim()));
      } else if (/^-?\d+(\.\d+)?$/.test(value)) {
        section[key] = Number(value);
      } else {
        tomlFail(`line ${i + 1}: unsupported value for "${key}"`);
      }
    } catch (e) {
      tomlFail(`line ${i + 1}: cannot parse the value of "${key}" (${e.message})`);
    }
  });

  // Schema-driven validation: every present field must satisfy the pattern /
  // enum / array-item rules the SHIPPED schema declares, and every schema-
  // required field must be present. A host schema update therefore tightens
  // this gate without a prepublish edit.
  const schemaFails = [];
  const propSchema = (name) => (schema.properties || {})[name];
  for (const name of schema.required || []) {
    if (toml.top[name] === undefined) schemaFails.push(`missing required field "${name}"`);
  }
  for (const [name, value] of Object.entries(toml.top)) {
    const ps = propSchema(name);
    if (!ps) {
      schemaFails.push(`field "${name}" is not in the schema (additionalProperties: false)`);
      continue;
    }
    if (ps.pattern && !(typeof value === "string" && new RegExp(ps.pattern).test(value))) {
      schemaFails.push(`"${name}" does not match ${ps.pattern}`);
    }
    if (ps.enum && !ps.enum.includes(value)) {
      schemaFails.push(`"${name}" = ${JSON.stringify(value)} is not one of ${JSON.stringify(ps.enum)}`);
    }
    if (ps.type === "array") {
      if (!Array.isArray(value)) {
        schemaFails.push(`"${name}" must be an array`);
        continue;
      }
      if (ps.uniqueItems && new Set(value.map(JSON.stringify)).size !== value.length) {
        schemaFails.push(`"${name}" has duplicate entries`);
      }
      const itemEnum = ps.items && ps.items.enum;
      if (itemEnum) {
        for (const item of value) {
          if (!itemEnum.includes(item)) {
            schemaFails.push(`"${name}" entry ${JSON.stringify(item)} is not one of ${JSON.stringify(itemEnum)}`);
          }
        }
      }
    }
  }
  for (const { name } of toml.tables) {
    schemaFails.push(`unsupported table [${name}]`);
  }
  // [[stores]] entries validate against the schema's stores.items shape.
  const storeItem = (propSchema("stores") || {}).items;
  const storeNames = [];
  for (const { name: tableName, entry } of toml.arrays) {
    if (tableName !== "stores") {
      schemaFails.push(`unsupported array-of-table [[${tableName}]]`);
      continue;
    }
    storeNames.push(entry.name);
    if (!storeItem) continue;
    for (const req of storeItem.required || []) {
      if (entry[req] === undefined) schemaFails.push(`[[stores]] is missing "${req}"`);
    }
    for (const [name, value] of Object.entries(entry)) {
      const ps = (storeItem.properties || {})[name];
      if (!ps) schemaFails.push(`[[stores]] field "${name}" is not in the schema`);
      else if (ps.enum && !ps.enum.includes(value)) {
        schemaFails.push(`[[stores]] "${name}" = ${JSON.stringify(value)} is not one of ${JSON.stringify(ps.enum)}`);
      }
    }
  }
  if (schemaFails.length) {
    fatal(`${manifestRel} does not satisfy the shipped plugin.schema.json:\n  - ${schemaFails.join("\n  - ")}`);
  }
  check("G1 gui/plugin.toml parses and satisfies the shipped plugin.schema.json", () => {
    assert(toml.top.id === "context-indicator", `id = ${JSON.stringify(toml.top.id)}`);
    assert(
      toml.top.contract === "1.20",
      `contract = ${JSON.stringify(toml.top.contract)} (the shipped pin: Desktop 2.6.0 is 1.20, 2.6.1-2.6.3 are 1.21, 2.6.4 is 1.22 - newer minors only warn)`,
    );
    assert(
      Array.isArray(toml.top.capabilities) && toml.top.capabilities.join(",") === "server-write",
      `capabilities = ${JSON.stringify(toml.top.capabilities)}`,
    );
  });
  check("G2 the manifest version equals package.json's version", () => {
    assert(
      toml.top.version === pkgMeta.version,
      `plugin.toml ${JSON.stringify(toml.top.version)} != package.json ${JSON.stringify(pkgMeta.version)}`,
    );
  });
  // The panel prints its build in the footer ("vm x.y.z") - the owner's
  // per-bump trust check. The marker must pin the release version, or a
  // stale Enable renders an old number and every look-report disagrees
  // with the tree.
  check("G2b the panel's footer version marker pins package.json's version", () => {
    const src = readFileSync(join(repoRoot, "gui", "init.js"), "utf8");
    assert(
      src.includes(`const GUI_VERSION = "${pkgMeta.version}"`),
      `gui/init.js GUI_VERSION does not pin package.json ${pkgMeta.version}`,
    );
  });
  // The entry must exist; the schema default is init.js. The declared stores
  // must match what the entry actually opens (Store.Value names) - a renamed
  // store would silently fork into an undeclared one.
  const entryFile = toml.top.entry || "init.js";
  const entryAbs = join(repoRoot, "gui", entryFile);
  check("G3 the manifest entry exists and the declared stores match the Store.Value names", () => {
    assert(existsSync(entryAbs), `gui/${entryFile} is missing`);
    assert(storeNames.length === 1 && storeNames[0] === "pill", `[[stores]] names = ${JSON.stringify(storeNames)}`);
    const opened = [...readFileSync(entryAbs, "utf8").matchAll(/Store\.Value\(\s*"([^"]+)"/g)].map((m) => m[1]);
    assert(
      opened.length === storeNames.length && storeNames.every((n) => opened.includes(n)),
      `init.js opens ${JSON.stringify(opened)} but the manifest declares ${JSON.stringify(storeNames)}`,
    );
  });

  // 2.2.0: Desktop 2.6.3 stopped unwrapping the wire body's { output }
  // wrapper (response.json is now { ok, status, json: { output: payload },
  // text }), which silently emptied every family reply - the panel sat on
  // "No measurement yet" and the pill never rendered while the server served
  // correct data (proven by a temporary in-VM dump probe). The entry must
  // unwrap the envelope, and the live-check diagnostics added while preparing
  // this release (the VM dump probe, the server-side rpcDiag logger, the
  // 3-row wire cap) must never ship.
  check("G6 fetchFamily unwraps the { output } reply envelope and no live-check diagnostics ship", () => {
    const entrySource = readFileSync(entryAbs, "utf8");
    assert(
      entrySource.includes("return body.output;"),
      "gui/init.js fetchFamily must unwrap the { output } envelope (return body.output)",
    );
    assert(
      entrySource.includes("Array.isArray(body.output.rows)"),
      "the unwrap guard must verify body.output.rows before unwrapping",
    );
    for (const marker of ["__vm_diag__", "TEMP DIAGNOSTIC", "STRIP BEFORE RELEASE"]) {
      assert(
        !entrySource.includes(marker),
        `gui/init.js must not carry the live-check marker ${JSON.stringify(marker)}`,
      );
    }
    const desktopSource = readFileSync(join(repoRoot, "lib", "desktop.js"), "utf8");
    for (const marker of ["rpcDiag", "RPC_DIAG_FILE", "context-indicator-rpc.log", "rows.slice(0, 3)"]) {
      assert(
        !desktopSource.includes(marker),
        `lib/desktop.js must not carry the live-check marker ${JSON.stringify(marker)}`,
      );
    }
  });

  // CJS-only + require allowlist over every gui/*.js source (the entry and
  // its local ./ ports). The plugin VM binds require() to @opencode/plugin,
  // @opencode/ui ("@rune/ui"), @rune/signal and plugin-local ./ files - and
  // lib/*.js are ESM, so nothing else can ever resolve there.
  const guiSources = readdirSync(join(repoRoot, "gui"), { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.endsWith(".js"))
    .map((ent) => `gui/${ent.name}`);
  if (guiSources.length === 0) {
    fatal("gui/ ships no .js sources - the entry cannot load");
  }
  const requireFails = [];
  for (const rel of guiSources) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    if (/^\s*import[\s{"']/.test(src) || /^\s*export\s/m.test(src)) {
      requireFails.push(`${rel} is not CommonJS (import/export statement)`);
    }
    if (/\bimport\s*\(/.test(src)) {
      requireFails.push(`${rel} contains a dynamic import() - the VM loads no second chunk`);
    }
    if (/\brequire\.resolve\s*\(/.test(src)) {
      requireFails.push(`${rel} calls require.resolve()`);
    }
    for (const m of src.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[1];
      const local =
        spec.startsWith("./") && !spec.includes("..") && spec.endsWith(".js");
      if (
        spec !== "@opencode/plugin" &&
        spec !== "@opencode/ui" &&
        spec !== "@rune/signal" &&
        !local
      ) {
        requireFails.push(
          `${rel} requires "${spec}" - outside the VM allowlist (@opencode/plugin, @opencode/ui, @rune/signal, ./local .js)`,
        );
      }
    }
  }
  check("G4 gui/*.js are CommonJS-only and every require() stays in the VM allowlist", () => {
    assert(requireFails.length === 0, requireFails.join("; "));
    assert(guiSources.includes(`gui/${entryFile}`), `the entry gui/${entryFile} is not among the scanned sources`);
  });
  // Wire parity: the port copies' row key list must equal lib/rpc.js's
  // DESKTOP_ROW_KEYS (= Object.keys(ROW_PROPERTIES); lib/*.js is ESM and
  // imports the host's rpc module, so parse its source text instead of
  // importing it - the top-level keys of the ROW_PROPERTIES object, in order).
  const rpcSrc = readFileSync(join(repoRoot, "lib", "rpc.js"), "utf8");
  const propsMatch = rpcSrc.match(/const ROW_PROPERTIES\s*=\s*\{([\s\S]*?)\n\}/);
  if (!propsMatch) fatal("lib/rpc.js has no ROW_PROPERTIES object - the wire contract moved?");
  const wireKeys = [...propsMatch[1].matchAll(/^  ([A-Za-z][A-Za-z0-9]*): \{/gm)].map((m) => m[1]);
  if (wireKeys.length === 0) fatal("lib/rpc.js ROW_PROPERTIES parsed to zero keys - the parser is stale");
  const guiFormat = loadGuiCjs(join(repoRoot, "gui", "gui-format.js"));
  check("G5 gui-format.js ROW_PROPERTIES equals lib/rpc.js DESKTOP_ROW_KEYS", () => {
    assert(
      JSON.stringify(guiFormat.ROW_PROPERTIES) === JSON.stringify(wireKeys),
      `gui ${JSON.stringify(guiFormat.ROW_PROPERTIES)} vs wire ${JSON.stringify(wireKeys)}`,
    );
  });
  pass(
    `manifest: gui/plugin.toml (id ${toml.top.id}, version ${toml.top.version} == package.json, contract ${toml.top.contract}, capabilities [${(toml.top.capabilities || []).join(", ")}], store ${storeNames.join(", ")}); ` +
      `${guiSources.length} gui/*.js CJS-only within the VM require allowlist; ROW_PROPERTIES == DESKTOP_ROW_KEYS (${wireKeys.length} keys)`,
  );
}

// ---------------------------------------------------------------------------
// (h) Desktop GUI plugin runtime smoke (gui/init.js under a fake window)
//
// Gate (g) inspects the plugin as TEXT. A regression can still be a runtime
// one: a renamed host member, a wrong contribution shape, or a pill that
// never renders. The plugin VM itself cannot run under plain Node, so this
// gate runs in two parts:
//
//   Part 1 (always): load the REAL gui/init.js through a wrapped require -
//   the three host modules come from stubs, every local ./ specifier
//   resolves to the REAL shipped port copies (gui-format / gui-name-color /
//   gui-category-color) - and run setup() against a fake WindowContext that
//   mirrors the d.ts surface the code calls: GetService(Server / Store /
//   Sessions / Tabs / Layout), CreateSignal, BindHotState, Disposing and the
//   Add* contribution calls.
//
//   Part 2 (Node >= 24 only): the real psychoscript VM parses the CJS entry
//   shape and exercises the host-side require allowlist (a bare runtime
//   resolves no modules; the host map rejects anything outside it and
//   serves the entry's local ./ specifier through the same map).
//   psychoscript 0.20 needs Node >= 24 (it crashes on older runtimes via
//   the Float16Array stdlib), so on Node < 24 the part is SKIPPED with a
//   printed notice - local Node 22 takes that path (CI runs Node 24, where
//   the probe executes), and gate (g)'s static scan covers the same ground
//   below Node 24.
// ---------------------------------------------------------------------------
console.log("\n(h) Desktop GUI plugin runtime smoke...");
{
  const smokeEntry = join(repoRoot, "gui", "init.js");
  if (!existsSync(smokeEntry)) {
    fatal("gui/init.js is missing - the manifest entry cannot load");
  }
  const fail = (msg) => fatal(`(h) ${msg}`);

  // --- ambient capture (the VM's setInterval/clearInterval/task are globals)
  const timers = [];
  const cleared = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const realTask = globalThis.task;
  globalThis.setInterval = (fn, ms) => {
    const handle = { fake: true, ms };
    timers.push(handle);
    return handle; // never fires: the smoke drives the refresh loops itself
  };
  globalThis.clearInterval = (handle) => { cleared.push(handle); };
  // task.spawn starts a job the host schedules; the stub queues it as a
  // microtask and swallows rejects - the smoke asserts on state, not on
  // unhandled-rejection noise.
  globalThis.task = {
    spawn: (fn) => {
      Promise.resolve().then(fn).catch(() => {});
    },
  };
  const restoreGlobals = () => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
    globalThis.task = realTask;
  };
  // Every exit path restores the real globals - including fatal() below,
  // which ends the process.
  process.once("exit", restoreGlobals);

  // --- host service stubs ---------------------------------------------------
  const fakeRows = [
    {
      // 80/100: 20% of the window LEFT -> the warning tone under the B22
      // compaction-anchored thresholds (<= 25% left is amber).
      sessionID: "ses_smoke", parentID: "", agent: "build", modelID: "model-alpha",
      providerID: "test-provider", ctx: 80, input: 70, usable: 100, reserve: 30,
      user: 1, assistant: 1, reasoning: 0, toolArgs: 0, toolOut: 0,
      system: 1, toolSchemas: 1, other: 66, source: "context-hook",
      updatedAt: "2026-01-01T00:00:00.000Z", startedAt: "2026-01-01T00:00:00.000Z",
      stale: false,
    },
  ];
  const rpcCalls = [];
  // The base stub replies in the CURRENT host envelope: 2.6.3 wraps the
  // payload into { output } (the bridge stopped unwrapping it), so every leg
  // below exercises the fetchFamily unwrap path. The dedicated envelope legs
  // after the race window flip rpcReplyJson to the legacy raw-payload shape
  // and to an unrecognized future shape.
  let rpcReplyJson = { output: { rows: fakeRows, maxRows: 20 } };
  const serverStub = {
    RpcAsync: async (pluginId, method, args) => {
      rpcCalls.push({ pluginId, method, args });
      return { ok: true, status: 200, json: rpcReplyJson };
    },
    OnEvent: (prefix) => ({ prefix, Connect: (fn) => eventHandlers.push(fn) }),
  };
  const eventHandlers = [];
  const layoutOpens = [];
  // The store stub mirrors StoreValue { Get / Set / Version / Changed } with
  // state that OUTLIVES a setup() call - which is what a Desktop restart
  // does to a declared global store.
  const makeStoreStub = (initial) => {
    let current = initial;
    let version = 0;
    return {
      Get: () => current,
      Set: (next) => { current = next; version += 1; },
      Version: () => version,
      Changed: () => {},
    };
  };
  const pillStore = makeStoreStub({ visible: true });
  // The routed session id is mutable so the race scenario (below) can switch
  // it the way the host would when the user routes another session.
  let routedId = "ses_smoke";
  const services = {
    Server: serverStub,
    Store: { Value: (name, initial) => (name === "pill" ? pillStore : makeStoreStub(initial)) },
    Sessions: { Routed: () => ({ id: routedId }) },
    Tabs: { Open: () => {} },
    Layout: { OpenPanel: (id) => layoutOpens.push(id) },
  };

  // --- module-level require wrapper ----------------------------------------
  // The plugin VM binds require() to exactly the allowlisted host modules
  // and plugin-local ./ files. The wrapper serves the aliases from stubs and
  // delegates everything else to a real require rooted at gui/init.js - so
  // the local ./ port copies execute AS SHIPPED, not as stubs. The source is
  // wrapped in a Function the way the VM wraps a CJS module; module.exports
  // = defineWindow(setup) is how the entry publishes its half.
  // The ui stub mirrors the host's ui module with real CONSTRUCTOR behavior:
  // every ui.* member builds a fake node carrying its arguments (and records
  // it), so the render body's ~280 lines of ui.* calls actually execute and
  // their output can be asserted on.
  const uiCalls = [];
  const uiStub = new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string") return undefined;
        return (...args) => {
          const node = { type: prop };
          for (const arg of args) {
            if (arg && typeof arg === "object" && !Array.isArray(arg)) Object.assign(node, arg);
            else if (Array.isArray(arg)) node.children = [...(node.children || []), ...arg];
            else node.content = arg; // a bare string first arg (ui.text("..."))
          }
          uiCalls.push(node);
          return node;
        };
      },
    },
  );
  const hostAliases = new Map([
    ["@opencode/plugin", { defineWindow: (setup) => ({ setup }) }],
    ["@opencode/ui", uiStub],
    ["@rune/signal", {}],
  ]);
  const requireForPlugin = (spec) => {
    if (hostAliases.has(spec)) return hostAliases.get(spec);
    // Local ./ port copies: REAL code, loaded the VM way (see loadGuiCjs -
    // Node's own require would misread them as ESM via "type": "module").
    if (spec.startsWith("./") && !spec.includes("..") && spec.endsWith(".js")) {
      return loadGuiCjs(join(repoRoot, "gui", spec.slice(2)));
    }
    throw new Error(`gui/init.js requires "${spec}" - outside the VM allowlist`);
  };
  let plugin;
  try {
    plugin = loadGuiCjs(smokeEntry, requireForPlugin);
  } catch (err) {
    fail(`gui/init.js failed to load: ${err && err.stack ? err.stack : err}`);
  }
  if (!plugin || typeof plugin.setup !== "function") {
    fail("gui/init.js must export { setup } via defineWindow - the entry shape changed");
  }

  // --- fake WindowContext ---------------------------------------------------
  const disposeHandlers = [];
  const makeCtx = (adds) => ({
    GetService: (name) => services[name],
    CreateSignal: () => {
      let version = 0;
      return { Fire: () => { version += 1; }, Version: () => version };
    },
    BindHotState: () => {},
    Disposing: { Connect: (fn) => disposeHandlers.push(fn) },
    AddPanel: (spec) => adds.push({ kind: "Panel", spec }),
    AddMenuItem: (spec) => adds.push({ kind: "MenuItem", spec }),
    AddCommand: (spec) => adds.push({ kind: "Command", spec }),
    AddComposerPill: (spec) => adds.push({ kind: "ComposerPill", spec }),
  });

  // --- window 1: setup() -----------------------------------------------------
  const adds = [];
  try {
    plugin.setup(makeCtx(adds));
  } catch (err) {
    fail(`setup() threw: ${err && err.message ? err.message : err}`);
  }

  // --- registration assertions ---------------------------------------------
  const kinds = adds.map((a) => a.kind);
  if (kinds.join(",") !== "Panel,MenuItem,MenuItem,Command,Command,ComposerPill") {
    fail(
      `setup() registered [${kinds.join(", ")}] - ` +
        "expected Panel, MenuItem (context + pill toggle), Command (cx + /pill), ComposerPill",
    );
  }
  const specOf = (kind, where) => adds.filter((a) => a.kind === kind).map((a) => a.spec)[where];
  const panelSpec = specOf("Panel", 0);
  if (
    panelSpec.id !== "context" ||
    panelSpec.wide !== true ||
    typeof panelSpec.render !== "function" ||
    panelSpec.mobile?.kind !== "tab"
  ) {
    fail(
      `panel spec shape changed: ${JSON.stringify({
        id: panelSpec.id, wide: panelSpec.wide, render: typeof panelSpec.render, mobile: panelSpec.mobile,
      })}`,
    );
  }
  const panelMenu = specOf("MenuItem", 0);
  if (panelMenu.menu !== "session.panel" || panelMenu.id !== "context" || typeof panelMenu.run !== "function") {
    fail(`+ menu entry shape changed: ${JSON.stringify({ menu: panelMenu.menu, id: panelMenu.id })}`);
  }
  const openCommand = adds.map((a) => a.spec).find((s) => s.slash?.name === "cx");
  if (!openCommand || typeof openCommand.run !== "function") {
    fail("the /cx command entry is missing or has no run()");
  }
  // The pill toggle (issue #1 / 2.1.2): a + menu item and a /pill slash
  // command running ONE shared action.
  const toggleMenuItem = adds.map((a) => a.spec).find((s) => s.id === "usage-pill-toggle");
  const pillCommand = adds.map((a) => a.spec).find((s) => s.slash?.name === "pill");
  if (!toggleMenuItem || !pillCommand) {
    fail(
      `the pill toggle entries are missing: menu=${JSON.stringify(toggleMenuItem && toggleMenuItem.id)} ` +
        `command=${JSON.stringify(pillCommand && pillCommand.id)}`,
    );
  }
  if (toggleMenuItem.title !== "Usage pill" || pillCommand.title !== "Toggle usage pill") {
    fail(
      `toggle entry titles changed: menu=${JSON.stringify(toggleMenuItem.title)} ` +
        `command=${JSON.stringify(pillCommand.title)}`,
    );
  }
  // The wire the window talks to: family is fetched from THIS plugin id with
  // the routed session id (the server side, gate d / T30, owns the row shape).
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  // --- panel behaviour -------------------------------------------------------
  // One poll per window starts on the FIRST render; the render keys its tree
  // to `${sessionId}|${signal version}`, so a data change MUST move it. The
  // Memo stub INVOKES the build callback and returns its node tree: the
  // render body (renderPanel's ui.* construction) must actually run here,
  // not be dropped on the floor.
  const memos = [];
  const fakeView = {
    Memo: (key, version, build) => {
      const built = typeof build === "function" ? build() : undefined;
      memos.push({ key, version, built });
      return built;
    },
  };
  panelSpec.render(fakeView, { sessionId: "ses_smoke" });
  if (!timers.some((t) => t.ms === 1500)) {
    fail(`the panel poll (1500 ms) did not start on the first render: ${JSON.stringify(timers.map((t) => t.ms))}`);
  }
  const firstMemo = memos[memos.length - 1];
  if (!firstMemo || firstMemo.key !== "panel" || firstMemo.version !== "ses_smoke|0") {
    fail(`the panel render must key its memo to the session + signal version, got ${JSON.stringify(firstMemo)}`);
  }
  // The first refreshPanel lands as a microtask; its signal fire must move
  // the memo version the NEXT render builds.
  await flush();
  panelSpec.render(fakeView, { sessionId: "ses_smoke" });
  if (memos[memos.length - 1].version === firstMemo.version) {
    fail("a second render must carry a moved version once a refresh fired (the tree would never rebuild)");
  }
  panelSpec.render(fakeView, { sessionId: "ses_other" });
  await flush();
  if (!memos[memos.length - 1].version.startsWith("ses_other|")) {
    fail("a session switch must re-key the memo to the new session");
  }
  if (!rpcCalls.some((c) => c.pluginId === "context-indicator" && c.method === "family" && c.args?.sessionID === "ses_other")) {
    fail(`a session switch must fetch that session's family, got ${JSON.stringify(rpcCalls)}`);
  }

  // --- the render body (the Memo stub above now RUNS it) ----------------------
  // The last build is the ses_other bars tree: a real renderPanel pass over
  // canned family data must produce a non-empty node tree through the ui
  // constructor stubs (a body that silently no-ops would ship an empty tab).
  const lastBuilt = memos[memos.length - 1].built;
  check("H11 the render body builds a non-empty node tree over canned family data", () => {
    assert(Boolean(lastBuilt) && typeof lastBuilt === "object", "the Memo build returned no tree");
    assert(Array.isArray(lastBuilt.children) && lastBuilt.children.length > 0, "the built tree has no children");
    assert(uiCalls.length > 20, `the render body constructed only ${uiCalls.length} ui node(s)`);
  });
  // The rings view: the categories header carries a real pressable switch in
  // the bars tree; pressing it flips the view and the next render must emit
  // the progress circle with a value inside the CONTRACT range - the shipped
  // @opencode/plugin gui-experimental types define UiProgressCircleProps
  // .percentage as "How full, 0 to 100" (0..1 would render an empty ring).
  const viewToggle = uiCalls.find(
    (node) => typeof node.onPress === "function" && node.label === "Switch to context rings (donut per session)",
  );
  if (!viewToggle) {
    fail("the bars tree has no rings/bars switch pressable - the categories header moved?");
  }
  viewToggle.onPress();
  panelSpec.render(fakeView, { sessionId: "ses_other" });
  const circles = uiCalls.filter((node) => node.type === "progressCircle");
  check(
    "H12 ui.progressCircle percentage: inside the contract range 0..100; the stacked dial emits the full-circle neutral rim FIRST and its cumulative category arcs non-increasing after it (the live dial proved the host paints the LAST child on top - the rim must be the deepest layer); the dial's largest cumulative arc is a real percentage share (a 0..1-scaled regression would collapse every arc below 1 - the EXACT-value header-ring trap retired with the ring itself); the dial carries the legacy's dark separator arcs between its category segments",
    () => {
    assert(circles.length > 0, "the rings view rendered no progress circle");
    for (const circle of circles) {
      assert(
        typeof circle.percentage === "number" &&
          Number.isFinite(circle.percentage) &&
          circle.percentage >= 0 &&
          circle.percentage <= 100,
        `progressCircle percentage outside the contract range: ${JSON.stringify(circle.percentage)}`,
      );
    }
    // The dial layers are the size-104 rings; the subagent minis are the
    // size-44 ones.
    const dial = circles.filter((circle) => circle.size === 104);
    // The stacked multi-category dial: uiCalls accumulates both renders
    // (bars + rings). The dial's neutral rim (100) emits FIRST and the
    // cumulative arcs follow from the largest to the smallest - the live
    // dial proved the host paints the LAST child on top (the rim emitted
    // last greyed the whole dial), so the rim must be the deepest layer.
    assert(
      dial.length >= 3,
      `the stacked dial must emit the rim plus the category arcs, got ${dial.length}`,
    );
    assert(
      dial[0].percentage === 100,
      `the dial's first layer must be the full-circle neutral rim, got ${JSON.stringify(dial[0].percentage)}`,
    );
    for (let i = 1; i < dial.length; i++) {
      assert(
        dial[i].percentage <= dial[i - 1].percentage,
        `the dial's cumulative arcs must be non-increasing after the rim: ${dial[i - 1].percentage} -> ${dial[i].percentage}`,
      );
    }
    const maxArc = Math.max(...dial.slice(1).map((circle) => circle.percentage));
    assert(
      maxArc > 10,
      `the dial's largest cumulative arc must be a real percentage share (a 0..1 regression would keep it below 1), got ${maxArc}`,
    );
    // The legacy donut's dark separators: thin background-colored arcs one
    // gap-step past each segment boundary, sandwiched between the two
    // cumulative arcs they separate (emitted after the larger, before the
    // smaller - the smaller repaints over everything below its own edge).
    assert(
      dial.some((circle) => circle.progress === "bg-base"),
      "the dial must carry the legacy's dark separator arcs between its category segments",
    );
  });

  // --- pill behaviour ---------------------------------------------------------
  const pillSpec = adds.find((a) => a.kind === "ComposerPill").spec;
  if (typeof pillSpec.show !== "function" || pillSpec.id !== "usage") {
    fail("composer pill spec shape changed");
  }
  if (timers.filter((t) => t.ms === 5000).length !== 1) {
    fail(`setup with the pill visible must start exactly one 5000 ms poll, got ${JSON.stringify(timers.map((t) => t.ms))}`);
  }
  // refreshPill() was spawned by setup(): let its chain settle, then the
  // pill must describe the routed session's measurement.
  await flush();
  const pill = pillSpec.show({ sessionId: "ses_smoke" });
  if (!pill || pill.label !== "80% ctx") {
    fail(`pill label for 80/100 not "80% ctx": ${JSON.stringify(pill && pill.label)}`);
  }
  if (pill.tone !== "warning") {
    fail(`20% left must be the warning tone, got ${String(pill.tone)}`);
  }
  if ("rows" in pill) {
    fail("the dead ComposerPillView.rows field must not come back - the 2.6.3 runtime never builds a popover from it");
  }
  if (pillSpec.show({ sessionId: "ses_other" }) !== undefined) {
    fail("pill must not describe a session it did not measure");
  }
  // run() of the + menu item opens the panel.
  panelMenu.run();
  if (layoutOpens.length !== 1 || layoutOpens[0] !== "context") {
    fail(`the + menu item must open the context panel: ${JSON.stringify(layoutOpens)}`);
  }

  // The pill is the plugin's always-visible chat button: its click popover is
  // the plugin's own ui tree via renderMenu (the 2.6.3 runtime never builds a
  // popover from ComposerPillView.rows - binary-verified - so renderMenu is
  // the only working path). The menu must offer two buttons: open the panel /
  // flip the pill. Plain fail() ifs like the rest of this section - the
  // counter does not move.
  if (typeof pillSpec.renderMenu !== "function") {
    fail("the pill must build its popover through renderMenu (the 2.6.3 runtime ignores ComposerPillView.rows)");
  }
  const pillMenu = pillSpec.renderMenu(fakeView, {
    sessionId: "ses_smoke",
    directory: "smoke",
  });
  const pillMenuNodes = Array.isArray(pillMenu && pillMenu.children)
    ? pillMenu.children
    : [];
  if (pillMenuNodes.length !== 2) {
    fail(`the pill menu must offer two buttons, got ${JSON.stringify(pillMenu)}`);
  }
  const pillOpenBtn = pillMenuNodes.find(
    (n) => n && n.type === "button" && n.text === "Open context panel",
  );
  const pillToggleBtn = pillMenuNodes.find(
    (n) => n && n.type === "button" && n.text === "Hide usage pill",
  );
  if (!pillOpenBtn || typeof pillOpenBtn.onPress !== "function") {
    fail("the pill menu must offer an open-panel button with an onPress");
  }
  const opensBeforePill = layoutOpens.length;
  pillOpenBtn.onPress();
  if (layoutOpens.length !== opensBeforePill + 1 || layoutOpens[opensBeforePill] !== "context") {
    fail(`the pill's open button must APPEND a panel open: ${JSON.stringify(layoutOpens)}`);
  }
  if (!pillToggleBtn || typeof pillToggleBtn.onPress !== "function") {
    fail("the pill menu must offer a pill-toggle button with an onPress");
  }

  // --- the pill toggle (issue #1 / 2.1.2) --------------------------------------
  // One action, two entries. Flipping must change what show() renders
  // IMMEDIATELY (the host re-calls show() after each signal fire) and
  // start/stop the poll with it - a hidden pill polls for nobody. The next
  // state is computed BEFORE the write and passed to applyPillVisibility
  // explicitly: no read-back dependency.
  pillCommand.run();
  if (pillSpec.show({ sessionId: "ses_smoke" }) !== undefined) {
    fail("after /pill the pill must vanish at once (show() consults the store)");
  }
  if (pillStore.Get().visible !== false) {
    fail("the /pill toggle must persist { visible: false } into the store");
  }
  if (toggleMenuItem.detail() !== "Hidden") {
    fail(`the + menu item must reflect the hidden state, got ${JSON.stringify(toggleMenuItem.detail())}`);
  }
  const timersAfterHide = timers.length;
  toggleMenuItem.run();
  if (timers.length !== timersAfterHide + 1) {
    fail(`showing the pill again must restart its poll, got ${timers.length} timer(s)`);
  }
  if (toggleMenuItem.detail() !== "Shown") {
    fail(`the + menu item must reflect the visible state, got ${JSON.stringify(toggleMenuItem.detail())}`);
  }
  await flush();
  if (pillSpec.show({ sessionId: "ses_smoke" })?.label !== "80% ctx") {
    fail("after toggling the pill back on, it must render its label again");
  }

  // --- teardown -----------------------------------------------------------------
  // Disposing must stop BOTH polls (the panel's and the pill's): a disposed
  // window must not fire one more RPC.
  const timerHandles = [...timers];
  disposeHandlers.forEach((fn) => fn());
  if (cleared.length !== timerHandles.length) {
    fail(`Disposing must stop every poll timer (expected ${timerHandles.length} clears, got ${cleared.length})`);
  }

  // --- restart persistence: the store OUTLIVES setup() ---------------------------
  // A final flip (via /pill) leaves the store hidden. A real restart keeps a
  // declared global store in the host's Storage; the stub mirrors that by
  // outliving the second setup() below.
  pillCommand.run();
  if (pillStore.Get().visible !== false) {
    fail("the final flip must leave the store hidden for the restart scenario");
  }
  const timersBeforeRestart = timers.length;
  const addsRestart = [];
  try {
    plugin.setup(makeCtx(addsRestart));
  } catch (err) {
    fail(`setup() (restart) threw: ${err && err.message ? err.message : err}`);
  }
  const kindsRestart = addsRestart.map((a) => a.kind);
  if (kindsRestart.join(",") !== "Panel,MenuItem,MenuItem,Command,Command,ComposerPill") {
    fail(`a restarted window must still register everything: [${kindsRestart.join(", ")}]`);
  }
  if (timers.length !== timersBeforeRestart) {
    fail(
      `a restart with the pill hidden must not start a poll timer (had ${timersBeforeRestart}, now ${timers.length})`,
    );
  }
  const restartPill = addsRestart.find((a) => a.kind === "ComposerPill").spec;
  if (restartPill.show({ sessionId: "ses_smoke" }) !== undefined) {
    fail("after a restart with the pill hidden, show() must render nothing");
  }
  if (eventHandlers.length !== 2) {
    fail(`each window must subscribe to the server events once, got ${eventHandlers.length} connections`);
  }
  // --- the M1 race: an in-flight response for the OLD session -----------------
  // refreshPanel(A) parks on a deferred RPC; the session switches to B while
  // A is in flight; THEN A's response resolves. The stale response must
  // discard itself ENTIRELY (no row writes, no pending/loaded flips, no
  // signal fire) and the switch must re-fetch for B immediately. The
  // scenario records soft booleans and the counted check below turns them
  // into the verdict, so a violation reports WHICH leg broke.
  const staleRows = [{ ...fakeRows[0], sessionID: "ses_A", modelID: "model-stale-a", ctx: 91 }];
  const raceAdds = [];
  let parkedCall = null;
  let parkNext = false;
  const realRpcAsync = serverStub.RpcAsync;
  serverStub.RpcAsync = async (pluginId, method, args) => {
    if (parkNext) {
      parkNext = false;
      parkedCall = { pluginId, method, args, resolve: null };
      return new Promise((resolve) => { parkedCall.resolve = resolve; });
    }
    return realRpcAsync(pluginId, method, args);
  };
  try {
    plugin.setup(makeCtx(raceAdds));
  } catch (err) {
    serverStub.RpcAsync = realRpcAsync;
    fail(`setup() (race window) threw: ${err && err.message ? err.message : err}`);
  }
  const racePanel = raceAdds.find((a) => a.kind === "Panel").spec;
  await flush(); // settle the race window's own setup-spawned work (hidden pill: no RPC)
  routedId = "ses_A";
  parkNext = true;
  racePanel.render(fakeView, { sessionId: "ses_A" });
  await flush();
  const raceAParked = Boolean(parkedCall) && parkedCall.args?.sessionID === "ses_A";
  // The switch, WHILE A is still parked: reset + an immediate fetch for B.
  routedId = "ses_B";
  racePanel.render(fakeView, { sessionId: "ses_B" });
  await flush();
  const raceRefetched = rpcCalls.some((c) => c.args?.sessionID === "ses_B");
  racePanel.render(fakeView, { sessionId: "ses_B" });
  const versionAfterB = memos[memos.length - 1].version;
  // NOW the stale response resolves - after B's own data already landed.
  if (parkedCall) parkedCall.resolve({ ok: true, status: 200, json: { rows: staleRows, maxRows: 20 } });
  await flush();
  racePanel.render(fakeView, { sessionId: "ses_B" });
  const versionAfterStale = memos[memos.length - 1].version;
  const treeAfterStale = JSON.stringify(memos[memos.length - 1].built || {});
  serverStub.RpcAsync = realRpcAsync;
  check("H13 an in-flight response for the old session never lands after a switch", () => {
    assert(raceAParked, "the first family call never parked - the deferral stub did not engage");
    assert(raceRefetched, "the session switch did not re-fetch for the new session right away");
    assert(
      versionAfterStale === versionAfterB,
      `the stale response moved the panel signal (${versionAfterB} -> ${versionAfterStale}) after being discarded`,
    );
    assert(
      !treeAfterStale.includes("model-stale-a"),
      "B's rendered tree contains the OLD session's rows - the stale response committed",
    );
  });

  // --- reply-envelope legs ---------------------------------------------------
  // The base stub above replies in the CURRENT host envelope ({ output }
  // wrapper), so every leg so far exercised the fetchFamily unwrap. Two more
  // shapes must not regress (plain fail() ifs - the counter does not move):
  // the legacy bridge generation (payload directly in json, host <= 2.6.1)
  // must still commit rows through the pass-through, and an unrecognized
  // future shape must degrade without throwing.
  let envTree = "";
  try {
    rpcReplyJson = { rows: fakeRows, maxRows: 20 };
    racePanel.render(fakeView, { sessionId: "ses_env_legacy" });
    await flush();
    racePanel.render(fakeView, { sessionId: "ses_env_legacy" });
    envTree = JSON.stringify(memos[memos.length - 1].built || {});
  } catch (err) {
    fail(`the legacy envelope leg threw: ${err && err.message ? err.message : err}`);
  }
  if (!envTree.includes("model-alpha")) {
    fail("the legacy bridge shape (payload directly in json) did not commit rows through the fetchFamily pass-through");
  }
  try {
    rpcReplyJson = {};
    racePanel.render(fakeView, { sessionId: "ses_env_future" });
    await flush();
    racePanel.render(fakeView, { sessionId: "ses_env_future" });
  } catch (err) {
    fail(`an unrecognized future envelope shape must degrade without throwing, threw: ${err && err.message ? err.message : err}`);
  }
  rpcReplyJson = { output: { rows: fakeRows, maxRows: 20 } };

  restoreGlobals();
  pass(
    "gui/init.js loads through the wrapped require (host modules stubbed, the local ./ port copies run REAL), " +
      "setup() registers panel/menu items/commands/pill in the contract order, the panel render version-tracks its signal " +
      "and re-keys on a session switch (family RPC follows the routed session), the render body builds a non-empty node " +
      "tree through real ui constructors (the rings switch emits a progressCircle inside its 0..100 contract range), the pill " +
      "renders 80% ctx (warning at 20% left) for the measured session only; /pill and the + menu item flip the persisted store " +
      "both ways (the poll follows, no read-back); Disposing stops every poll; a restart with the store hidden registers " +
      "everything, renders nothing, starts no timer; a response still in flight for the OLD session is discarded " +
      "whole (no rows, no signal fire) while the switch re-fetches for the new session; and the family reply envelope is " +
      "covered at runtime: the current { output } wrapper drives every leg through the fetchFamily unwrap, the legacy " +
      "raw-payload shape still commits rows and an unrecognized shape degrades without throwing",
  );

  // --- part 2: the real psychoscript VM (feature-detected) ----------------------
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!(nodeMajor >= 24)) {
    pass(
      `psychoscript in-VM structural smoke skipped on ${process.version}: psychoscript 0.20 needs Node >= 24 ` +
        "(it crashes on older runtimes via the Float16Array stdlib) - gate (g)'s static require-allowlist " +
        "scan covers this runtime instead",
    );
  } else {
    // Results are collected first and judged after: an import/make/execute
    // failure lands in the catch as one readable gate failure (part 1's
    // pattern) instead of a raw stack that skips the summary, and no check
    // can race the VM - execute() is async and a failed run RESOLVES as
    // { ok: false, error }.
    let recorded, served, setupSource, run, bareRun, rejectedRun;
    try {
      const { Runtime, Host } = await import("psychoscript");
      recorded = [];
      served = [];
      setupSource = "";
      // The entry's CJS shape, miniature, against the REAL VM: require()
      // resolves ONLY through the host-side module map (the bare VM resolves
      // no modules of its own - proven by the bare leg below), the setup
      // callback crosses to the host as its source text (translate.functions
      // "source"), and the program's own host calls land. The pre-2.2.0
      // probe fired its checks before the VM had run and only ever passed
      // because every Node < 24 run skipped the whole part (globals and
      // translate are Runtime.make options; execute() takes none of them).
      const serveModule = (spec) => {
        served.push(spec);
        if (spec === "@opencode/plugin") {
          return {
            defineWindow: Host.fn((fnArgs) => {
              recorded.push("defineWindow");
              setupSource = typeof fnArgs[0] === "string" ? fnArgs[0] : "";
              return { setup: fnArgs[0] };
            }),
          };
        }
        if (spec === "./gui-format.js") {
          return {
            pct: Host.fn((fnArgs) => {
              recorded.push("pct:" + String(fnArgs[0]));
              return fnArgs[0];
            }),
          };
        }
        throw new Error("module not allowlisted: " + spec);
      };
      const probeGlobals = () => ({
        require: Host.fn((args) => serveModule(String(args[0]))),
        recordPanel: Host.fn((fnArgs) => {
          recorded.push(String(fnArgs[0]));
          return null;
        }),
      });
      const vmSource = [
        "const plugin = require('@opencode/plugin');",
        "const fmt = require('./gui-format.js');",
        "plugin.defineWindow(function setup(win) {",
        "  win.addPanel({ id: 'smoke-probe' });",
        "});",
        "fmt.pct('80');",
        "recordPanel('smoke-probe');",
      ].join("\n");
      run = await Runtime.make({ globals: probeGlobals, translate: { functions: "source" } }).execute(vmSource);
      bareRun = await Runtime.make({ globals: () => ({}) }).execute('require("@opencode/plugin")');
      rejectedRun = await Runtime.make({ globals: probeGlobals }).execute('require("fs")');
    } catch (err) {
      fail("psychoscript probe could not run: " + (err && err.message ? err.message : String(err)));
    }
    let probeOk = false;
    check(
      "H9 the real psychoscript VM parses the CJS entry shape (require + defineWindow) and every host call lands",
      () => {
        assert(run.ok, `the program failed inside the VM: ${run.ok ? "" : JSON.stringify(run.error)}`);
        const entryServed = served.filter((s) => s !== "fs");
        assert(
          entryServed[0] === "@opencode/plugin" && entryServed[1] === "./gui-format.js",
          `the host map did not serve the entry's specifiers in order: ${JSON.stringify(served)}`,
        );
        assert(recorded[0] === "defineWindow", `defineWindow not reached: ${JSON.stringify(recorded)}`);
        assert(
          recorded.includes("pct:80"),
          `the host-served local module's function never landed: ${JSON.stringify(recorded)}`,
        );
        assert(
          recorded.includes("smoke-probe"),
          `the program's own host call never landed: ${JSON.stringify(recorded)}`,
        );
        assert(setupSource.includes("addPanel"), "the entry's setup callback did not cross to the host");
        probeOk = true;
      },
    );
    // The VM's module map is HOST-ONLY: require() resolves only what the
    // host binds - a bare runtime fails an unprovided specifier with a
    // resolution diagnostic, and the host's own allowlist rejects anything
    // outside its map (the runtime mirror of gate (g)'s static allowlist
    // scan). Measured on 0.20.0, the bare failure reads 'Error: Cannot
    // import "@opencode/plugin": packages can't be installed here.' - the
    // assert matches the stable prefix so a 0.20.x rewording of the tail
    // cannot break the gate.
    let bareOk = false;
    check(
      "H10 the psychoscript VM resolves require() only through host-provided modules (a bare runtime fails an unprovided specifier; the host map rejects a built-in)",
      () => {
        assert(
          bareRun.ok === false && /Cannot import "@opencode\/plugin"/.test(String(bareRun.error?.message)),
          `a bare runtime did not fail require("@opencode/plugin") on module resolution: ${JSON.stringify(bareRun)}`,
        );
        assert(
          rejectedRun.ok === false && /module not allowlisted: fs/.test(String(rejectedRun.error?.message)),
          `the host map did not reject require("fs"): ${JSON.stringify(rejectedRun)}`,
        );
        bareOk = true;
      },
    );
    if (probeOk && bareOk) {
      pass(`psychoscript in-VM structural smoke green on ${process.version} (CJS entry shape + host-side module map)`);
    }
  }
}











// Cleanup the isolated harness files only - never the live state.json/log. The
// `exit` handler above runs it on a failing run too; this call keeps the
// directories gone even if a later line of this file were to throw.
cleanupTempArtifacts();

if (failed) fatal(`${failed} unit / section check(s) failed`);

console.log(`\n[prepublish OK] All gates passed (${ranChecks} checks).\n`);
