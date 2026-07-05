/**
 * Sandbox plumbing for the code-mode MCP server.
 *
 * Two kinds of sandbox are used:
 *
 *  - search sandbox: ephemeral, created per call, ALL egress denied. It only
 *    reads the e2b SDK's bundled .d.ts, so it never needs the network.
 *
 *  - host sandbox: a reused sandbox with the `e2b` npm package installed and
 *    E2B_API_KEY in its environment. Agent-written code executes here and
 *    drives the e2b SDK to create/manage *other* sandboxes. Egress is denied
 *    except for e2b's control plane, e2b sandbox domains (envd), and the npm
 *    registry (needed once, to install the SDK). Reuse amortizes the npm
 *    install cold-start across tool calls; the sandbox auto-expires after its
 *    idle window and is recreated on demand. Hosts are pooled PER API KEY —
 *    a host created for key A never serves code authenticating as key B.
 *
 * Output discipline: everything produced inside a sandbox (result file,
 * stdout, stderr) is size-capped BEFORE it is transferred into this process
 * (runner-side result cap + `head -c` reads), so agent code cannot OOM the
 * server by returning or printing gigabytes.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { CommandExitError, Sandbox } from "e2b";
import { log, redactToken } from "./log.js";

const require_ = createRequire(import.meta.url);

// Pin the SDK version installed inside the host sandbox to the version this
// server itself depends on, so `search` results (from our local .d.ts) always
// describe the API that `execute` code actually runs against.
const E2B_SDK_VERSION: string = (
  require_("e2b/package.json") as { version: string }
).version;

// The e2b template sandboxes boot from. It must include Node.js + npm and be
// compatible with secured access (the SDK default since v2). The public "base"
// template satisfies both — do NOT use "code-interpreter" (its envd is too old
// for secure mode). Point E2B_TEMPLATE at a custom template with the e2b
// package preinstalled (see scripts/create-template.ts) to skip the npm
// install on host-sandbox cold start.
function getTemplate(): string {
  return process.env.E2B_TEMPLATE ?? "base";
}

const SANDBOX_HOME = "/home/user";

// How long an idle host sandbox stays alive. Refreshed on every execute call.
const HOST_TIMEOUT_MS = 5 * 60_000;
// Per-call budget for the agent's code (it may create sandboxes, which takes
// seconds each). Overridable for slow workloads.
function getExecTimeoutMs(): number {
  const raw = Number(process.env.E2B_EXEC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
}
// The host sandbox must always outlive the longest execute call, or the SDK
// kills it mid-run (a TimeoutError that loses all output) — so the sandbox
// TTL is clamped to the exec budget plus margin.
function hostTtlMs(): number {
  return Math.max(HOST_TIMEOUT_MS, getExecTimeoutMs() + 30_000);
}
const SEARCH_TIMEOUT_MS = 60_000;
const NPM_INSTALL_TIMEOUT_MS = 180_000;

// Size caps. The runner truncates its own result before writing it, and the
// server reads files/streams through `head -c`, so nothing unbounded ever
// crosses into server memory.
const MAX_RESULT_CHARS = 400_000; // runner-side cap on the result payload
const MAX_RESULT_READ_BYTES = 500_000; // server-side belt-and-braces on the file read
const MAX_STREAM_READ_BYTES = 20_000; // per stdout/stderr

// Egress allowlist for the host sandbox. Domain filtering works on 443 (SNI),
// which covers all three: the control plane (Sandbox.create/kill/list), the
// per-sandbox envd endpoints (commands/files of nested sandboxes, served under
// e2b's sandbox domains), and the npm registry for the one-time SDK install.
//
// Note this is defense-in-depth, not an exfiltration boundary: nested
// sandboxes created by agent code get their own (default-open) egress, so
// data CAN leave through them. The hard boundary is the e2b API key's scope.
const HOST_ALLOWED_EGRESS = [
  "api.e2b.dev",
  "*.e2b.dev",
  "*.e2b.app",
  "registry.npmjs.org",
];

/**
 * Resolve the e2b API key for a request: the HTTP bearer token. The env
 * fallback exists for in-process use (tests); the HTTP transport rejects
 * unauthenticated requests before tool handlers run.
 */
export function resolveApiKey(explicit?: string): string {
  const key = explicit || process.env.E2B_API_KEY;
  if (!key) {
    throw new Error(
      "No e2b API key. Send it as `Authorization: Bearer e2b_...`. Get a key at https://e2b.dev/dashboard?tab=keys.",
    );
  }
  return key;
}

// ── e2b SDK type declarations (the `search` corpus) ──────────────────────────

let dtsCache: string | null = null;

/** The e2b SDK's rolled-up .d.ts — a single self-contained file. */
export function loadDts(): string {
  if (dtsCache) return dtsCache;
  const pkgPath = require_.resolve("e2b/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { types: string };
  dtsCache = readFileSync(join(dirname(pkgPath), pkg.types), "utf8");
  return dtsCache;
}

// ── Runner sources ────────────────────────────────────────────────────────────
//
// Both runners write their outcome to a per-call result FILE instead of stdout,
// so `console.log` in agent code can't corrupt the structured payload — stdout
// and stderr are captured separately (redirected to files, read back capped)
// and returned to the agent as logs. On user-code errors the runner still
// exits 1 (with the payload already written).
//
// The agent's code is interpolated on its own lines (never inline) so a
// trailing `// comment` can't swallow the IIFE's closing tokens.

// Shared by both runners: serialize a payload with a hard size cap, then
// write it, degrading gracefully if serialization or the write itself fails.
function finishFnSource(resultPath: string): string {
  return `
const RESULT_PATH = ${JSON.stringify(resultPath)}
const MAX_RESULT_CHARS = ${MAX_RESULT_CHARS}
function finish(payload) {
  let json
  try {
    json = JSON.stringify(payload)
  } catch (err) {
    payload = { ok: false, error: 'Result is not JSON-serializable: ' + (err && err.message), sandboxesCreated: payload.sandboxesCreated, calledEndpoints: payload.calledEndpoints }
    json = JSON.stringify(payload)
  }
  if (json.length > MAX_RESULT_CHARS) {
    let head
    try { head = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result) } catch { head = '' }
    json = JSON.stringify({
      ok: payload.ok,
      error: payload.error,
      result: head.slice(0, MAX_RESULT_CHARS) + ' …[truncated — return a smaller value; filter/slice inside your code]',
      resultTruncated: true,
      sandboxesCreated: payload.sandboxesCreated,
      calledEndpoints: payload.calledEndpoints,
    })
  }
  try {
    fs.writeFileSync(RESULT_PATH, json)
  } catch (err) {
    try { process.stderr.write('runner: failed to write result file: ' + (err && err.message)) } catch {}
  }
}
`;
}

function buildSearchRunner(code: string, resultPath: string): string {
  return `
'use strict'
const fs = require('fs')
const dts = fs.readFileSync('${SANDBOX_HOME}/api.d.ts', 'utf8')
${finishFnSource(resultPath)}
;(async () => {
  try {
    const result = await (async () => {
${code}
    })()
    finish({ ok: true, result: result === undefined ? null : result })
  } catch (err) {
    finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
    process.exitCode = 1
  }
})()
`.trimStart();
}

// Control-plane guard, as a standalone module the runner imports BEFORE the
// e2b SDK — ESM modules evaluate in import order, and the SDK binds its fetch
// reference at module-eval time, so the global must already be patched when
// it loads. The guard blocks api.e2b.dev endpoints that mint or reveal e2b
// credentials beyond the key this code already holds (POST /api-keys mints a
// durable new API key, POST /access-tokens mints a personal access token,
// GET /teams returns team API keys), and records other direct control-plane
// calls for the tool result. Scope: the SDK has NO methods for the blocked
// endpoints, and the realistic way agent code reaches them is global fetch —
// which this intercepts. SDK-internal calls ride undici directly and are
// neither blocked (not needed) nor recorded. Best-effort by design: raw
// sockets could bypass it; the hard boundary is the API key's own scope.
function buildFetchGuard(): string {
  return `
const _blockedApiPaths = /^\\/(api-keys|access-tokens|teams)(\\/|$)/
export const calls = []
const _origFetch = globalThis.fetch

// Normalize a raw URL path until it stops changing (bounded): percent-decode,
// re-resolve dot-segments (decoding can SURFACE new ones — %2F..%2F — that
// new URL() resolved only on the raw form), collapse slashes. Iterating to a
// fixpoint over-blocks at worst, which is the fail-safe direction.
function _normalizePath(rawPath) {
  let p = rawPath
  for (let i = 0; i < 3; i++) {
    let d = p
    try { d = decodeURIComponent(d) } catch {}
    // Collapse slashes and force a single leading slash BEFORE resolving, so a
    // '//x' path isn't parsed as a protocol-relative authority.
    d = '/' + d.replace(/^\\/+/, '').replace(/\\/{2,}/g, '/')
    // Resolve dot-segments on the concatenated absolute URL (string form, so
    // the leading '/' stays part of the path, never an authority).
    try { d = new URL('http://x' + d).pathname } catch {}
    if (d === p) break
    p = d
  }
  return p.toLowerCase()
}

globalThis.fetch = (input, init) => {
  let url = null
  try {
    url = new URL(typeof input === 'string' ? input : input && input.url ? input.url : String(input))
  } catch {}
  // Normalize before matching so equivalent spellings can't slip past the
  // block: strip a trailing FQDN dot, lowercase the host, fixpoint-normalize
  // the path.
  const host = url ? url.hostname.replace(/\\.$/, '').toLowerCase() : ''
  if (url && host === 'api.e2b.dev') {
    const pathname = _normalizePath(url.pathname)
    if (_blockedApiPaths.test(pathname)) {
      return Promise.reject(new Error('Blocked in code mode: ' + pathname + ' mints or reveals e2b credentials (API keys / access tokens / team keys). Manage credentials in the e2b dashboard instead.'))
    }
    const method = ((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase()
    if (calls.length < 100) calls.push(method + ' ' + pathname)
  }
  return _origFetch(input, init)
}
`.trimStart();
}

// The execute runner is an ESM module (.mjs) that imports e2b's .mjs build by
// path. Loading the package by name would resolve its CJS entry (`main`), which
// require()s the ESM-only chalk and crashes on the sandbox's Node 20 — the
// same class of bug the esm.sh workaround solves for edge runtimes.
function buildExecuteRunner(code: string, resultPath: string, guardPath: string): string {
  return `
import { calls as _calls } from '${guardPath}'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import * as e2b from '${SANDBOX_HOME}/node_modules/e2b/dist/index.mjs'

// Agent code may use require() for Node built-ins.
const require = createRequire(import.meta.url)
const { Sandbox } = e2b

// Track every sandbox the agent's code creates so the tool result can report
// them — anything left running keeps billing until its timeout elapses.
const _created = []
const _origCreate = Sandbox.create.bind(Sandbox)
Sandbox.create = (...args) =>
  _origCreate(...args).then((sbx) => { _created.push(sbx.sandboxId); return sbx })
${finishFnSource(resultPath)}
;(async () => {
  try {
    const result = await (async () => {
${code}
    })()
    finish({ ok: true, result: result === undefined ? null : result, sandboxesCreated: _created, calledEndpoints: _calls })
  } catch (err) {
    finish({ ok: false, error: err instanceof Error ? err.message : String(err), sandboxesCreated: _created, calledEndpoints: _calls })
    process.exitCode = 1
  }
})()
`.trimStart();
}

// ── Running node inside a sandbox ─────────────────────────────────────────────

interface RunOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

// Run the runner with stdout/stderr redirected to files, then read them back
// capped with `head -c` — agent code printing gigabytes never reaches server
// memory. e2b's commands.run throws CommandExitError on a non-zero exit code,
// but our runners deliberately exit 1 on user-code errors; recover instead of
// letting the throw mask the result.
async function runNode(
  sandbox: Sandbox,
  runnerPath: string,
  runId: string,
  timeoutMs: number,
): Promise<RunOutput> {
  const outPath = `/tmp/out-${runId}`;
  const errPath = `/tmp/err-${runId}`;
  let exitCode = 0;
  try {
    const res = await sandbox.commands.run(
      `node ${runnerPath} > ${outPath} 2> ${errPath}`,
      { cwd: SANDBOX_HOME, timeoutMs },
    );
    exitCode = res.exitCode;
  } catch (err) {
    if (!(err instanceof CommandExitError)) throw err;
    exitCode = err.exitCode;
  }
  const [out, errOut] = await Promise.all([
    sandbox.commands.run(`head -c ${MAX_STREAM_READ_BYTES} ${outPath} || true`),
    sandbox.commands.run(`head -c ${MAX_STREAM_READ_BYTES} ${errPath} || true`),
  ]);
  return { stdout: out.stdout, stderr: errOut.stdout, exitCode };
}

interface RunnerPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  resultTruncated?: boolean;
  sandboxesCreated?: string[];
  calledEndpoints?: string[];
}

/**
 * Read the runner's result file (size-capped). Never throws on sandbox-derived
 * content: a missing/corrupt file becomes a structured failure carrying stderr,
 * which the caller renders INSIDE the untrusted-data boundary.
 */
async function readPayload(
  sandbox: Sandbox,
  resultPath: string,
): Promise<RunnerPayload> {
  let raw = "";
  try {
    const res = await sandbox.commands.run(
      `head -c ${MAX_RESULT_READ_BYTES} ${resultPath} || true`,
    );
    raw = res.stdout;
  } catch {
    // fall through to the missing-result handling below
  }
  if (raw.trim()) {
    try {
      return JSON.parse(raw) as RunnerPayload;
    } catch {
      // corrupt result file — fall through
    }
  }
  // The runner never wrote a (valid) result: a syntax error killed it at
  // parse time, or the code called process.exit() itself. stderr has the
  // diagnosis for the former.
  return {
    ok: false,
    error:
      "No result was produced — the code likely has a syntax error (see stderr) or called process.exit(). " +
      "Return a value instead of exiting.",
  };
}

// ── search ────────────────────────────────────────────────────────────────────

export interface SearchOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  stderr?: string;
}

export async function runSearch(code: string, apiKey: string): Promise<SearchOutcome> {
  const runId = randomUUID();
  const started = performance.now();
  const resultPath = `/tmp/result-${runId}.json`;
  const runnerPath = `${SANDBOX_HOME}/runner-${runId}.cjs`;
  log.debug({ runId, template: getTemplate() }, "search: creating sandbox");
  const sandbox = await Sandbox.create(getTemplate(), {
    apiKey,
    // Leave headroom over the command budget: creation + file writes eat into
    // the sandbox clock, and a sandbox dying first yields a worse error.
    timeoutMs: SEARCH_TIMEOUT_MS + 30_000,
    allowInternetAccess: false, // search never needs the network
  });
  try {
    await sandbox.files.write([
      { path: `${SANDBOX_HOME}/api.d.ts`, data: loadDts() },
      { path: runnerPath, data: buildSearchRunner(code, resultPath) },
    ]);
    const run = await runNode(sandbox, runnerPath, runId, SEARCH_TIMEOUT_MS);
    const payload = await readPayload(sandbox, resultPath);
    log.info(
      { runId, ok: payload.ok, ms: Math.round(performance.now() - started) },
      "search: completed",
    );
    return payload.ok
      ? { ok: true, result: payload.result ?? null }
      : { ok: false, error: payload.error ?? "Unknown sandbox error", stderr: run.stderr };
  } catch (err) {
    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "search: failed",
    );
    throw err;
  } finally {
    await sandbox.kill();
  }
}

// ── execute (host sandbox pool) ───────────────────────────────────────────────

// One host sandbox per API key: different clients bring different keys, and a
// host created with key A must never serve code authenticating as key B (its
// E2B_API_KEY env is baked in at creation).
const hostPool = new Map<string, Promise<Sandbox>>();
const evictionTimers = new Map<string, NodeJS.Timeout>();

// Drop pool entries after their sandbox must have expired, so a server facing
// many distinct keys doesn't grow the map unboundedly. Eviction only forgets
// the handle — the sandbox itself dies by its own timeout.
function scheduleEviction(apiKey: string, entry: Promise<Sandbox>): void {
  const existing = evictionTimers.get(apiKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    if (hostPool.get(apiKey) === entry) {
      hostPool.delete(apiKey);
      log.debug({ key: redactToken(apiKey) }, "host: evicted idle pool entry");
    }
    evictionTimers.delete(apiKey);
  }, hostTtlMs() + 60_000);
  timer.unref?.();
  evictionTimers.set(apiKey, timer);
}

async function createHost(apiKey: string): Promise<Sandbox> {
  const started = performance.now();
  log.info({ template: getTemplate() }, "host: creating sandbox");
  const sandbox = await Sandbox.create(getTemplate(), {
    apiKey,
    timeoutMs: hostTtlMs(),
    network: {
      denyOut: ({ allTraffic }) => [allTraffic],
      allowOut: HOST_ALLOWED_EGRESS,
    },
    // Agent code inside the host sandbox authenticates to e2b with the same
    // key this server uses on the caller's behalf — the SDK reads it from the
    // environment. This is deliberate: same trust domain.
    envs: { E2B_API_KEY: apiKey },
  });
  try {
    // Make the e2b SDK importable from agent code. Skipped when the template
    // already ships it (custom template built via scripts/create-template.ts).
    log.debug({ sandboxId: sandbox.sandboxId }, "host: ensuring e2b SDK is installed");
    await sandbox.commands.run(
      `test -d node_modules/e2b || npm install --no-audit --no-fund --loglevel=error e2b@${E2B_SDK_VERSION}`,
      { cwd: SANDBOX_HOME, timeoutMs: NPM_INSTALL_TIMEOUT_MS },
    );
    // The install may have consumed minutes of the sandbox clock — re-arm it
    // so the first execute call gets its full budget.
    await sandbox.setTimeout(hostTtlMs());
    log.info(
      { sandboxId: sandbox.sandboxId, ms: Math.round(performance.now() - started) },
      "host: ready",
    );
    return sandbox;
  } catch (err) {
    log.error(
      { sandboxId: sandbox.sandboxId, err: err instanceof Error ? err.message : String(err) },
      "host: creation failed",
    );
    await sandbox.kill().catch(() => {});
    throw err;
  }
}

/**
 * Get the shared host sandbox for this API key, recreating it if it expired.
 * The promise (not the sandbox) is cached so concurrent tool calls never race
 * two creations; the recreate path re-checks the map so concurrent detections
 * of an expired host converge on a single replacement.
 */
async function getHost(apiKey: string): Promise<Sandbox> {
  const cached = hostPool.get(apiKey);
  if (cached) {
    try {
      const sandbox = await cached;
      if (await sandbox.isRunning()) {
        await sandbox.setTimeout(hostTtlMs()); // refresh the idle window
        scheduleEviction(apiKey, cached);
        log.debug({ key: redactToken(apiKey), sandboxId: sandbox.sandboxId }, "host: reused pooled sandbox");
        return sandbox;
      }
    } catch {
      // fall through and recreate
    }
    // Only remove the entry we found dead — a concurrent caller may already
    // have replaced it with a fresh one.
    if (hostPool.get(apiKey) === cached) hostPool.delete(apiKey);
    const raced = hostPool.get(apiKey);
    if (raced) return raced;
  }
  const created = createHost(apiKey);
  hostPool.set(apiKey, created);
  scheduleEviction(apiKey, created);
  try {
    return await created;
  } catch (err) {
    if (hostPool.get(apiKey) === created) hostPool.delete(apiKey); // don't cache a failed creation
    throw err;
  }
}

export interface ExecuteOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  resultTruncated?: boolean;
  sandboxesCreated: string[];
  calledEndpoints: string[];
  stdout: string;
  stderr: string;
}

export async function runExecute(code: string, apiKey: string): Promise<ExecuteOutcome> {
  const started = performance.now();
  const sandbox = await getHost(apiKey);
  // Per-call unique paths: concurrent execute calls share the host sandbox.
  const runId = randomUUID();
  const runnerPath = `${SANDBOX_HOME}/runner-${runId}.mjs`;
  const guardPath = `${SANDBOX_HOME}/guard-${runId}.mjs`;
  const resultPath = `/tmp/result-${runId}.json`;

  await sandbox.files.write([
    { path: guardPath, data: buildFetchGuard() },
    { path: runnerPath, data: buildExecuteRunner(code, resultPath, guardPath) },
  ]);
  const run = await runNode(sandbox, runnerPath, runId, getExecTimeoutMs());
  const payload = await readPayload(sandbox, resultPath);

  log.info(
    {
      runId,
      key: redactToken(apiKey),
      sandboxId: sandbox.sandboxId,
      ok: payload.ok,
      sandboxesCreated: (payload.sandboxesCreated ?? []).length,
      calledEndpoints: (payload.calledEndpoints ?? []).length,
      ms: Math.round(performance.now() - started),
    },
    "execute: completed",
  );

  // Fire-and-forget cleanup — the host lives on across calls.
  void sandbox.commands
    .run(`rm -f ${runnerPath} ${guardPath} ${resultPath} /tmp/out-${runId} /tmp/err-${runId}`)
    .catch(() => {});

  return {
    ok: payload.ok,
    result: payload.result ?? null,
    error: payload.ok ? undefined : payload.error ?? "Unknown sandbox error",
    resultTruncated: payload.resultTruncated,
    sandboxesCreated: payload.sandboxesCreated ?? [],
    calledEndpoints: payload.calledEndpoints ?? [],
    stdout: run.stdout,
    stderr: run.stderr,
  };
}

/** Kill all pooled host sandboxes. Called on server shutdown. */
export async function shutdown(): Promise<void> {
  const pending = [...hostPool.values()];
  if (pending.length) log.info({ count: pending.length }, "shutdown: killing pooled host sandboxes");
  hostPool.clear();
  for (const timer of evictionTimers.values()) clearTimeout(timer);
  evictionTimers.clear();
  await Promise.all(
    pending.map(async (p) => {
      try {
        const sandbox = await p;
        await sandbox.kill();
      } catch {
        // Best effort — an already-expired sandbox is fine.
      }
    }),
  );
}
