/**
 * Runs agent-written JavaScript inside an e2b sandbox — the Code Mode execution
 * boundary, in the shape Cloudflare uses: the agent gets a thin HTTP client over
 * the e2b REST API (not the SDK), and a read-only view of the OpenAPI spec.
 *
 * A fresh sandbox is created per call (there is no SDK to npm-install, so there
 * is nothing to amortize with a warm pool) and killed in `finally`:
 *
 *  - search sandbox: ALL egress denied. Receives the OpenAPI `spec` object.
 *  - api sandbox: egress restricted to the e2b API; the caller's key is injected
 *    as `E2B_API_KEY` and used by the `api.request()` client. `execute_read`
 *    runs it read-only (GET only); `execute_write` allows every method.
 *
 * Output discipline: everything produced inside a sandbox (result file, stdout,
 * stderr) is size-capped BEFORE it crosses into this process (runner-side result
 * cap + `head -c` reads), so agent code cannot OOM the server.
 */

import { randomUUID } from "node:crypto";
import { CommandExitError, Sandbox } from "e2b";
import { log, redactToken } from "./log.js";
import { getSpec } from "./spec.js";

const SANDBOX_HOME = "/home/user";
const API_BASE = "https://api.e2b.dev";
const SEARCH_TIMEOUT_MS = 60_000;
const SANDBOX_TIMEOUT_MARGIN_MS = 30_000; // sandbox must outlive the command

// Size caps. The runner truncates its own result before writing it, and the
// server reads files/streams through `head -c`, so nothing unbounded ever
// crosses into server memory.
const MAX_RESULT_CHARS = 400_000; // runner-side cap on the result payload
const MAX_RESULT_READ_BYTES = 500_000; // server-side belt-and-braces on the file read
const MAX_STREAM_READ_BYTES = 20_000; // per stdout/stderr

function getTemplate(): string {
  return process.env.E2B_TEMPLATE ?? "base";
}

// Per-call budget for the agent's code.
function execTimeoutMs(): number {
  const raw = Number(process.env.E2B_EXEC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
}

/**
 * Resolve the e2b API key: the HTTP bearer token, or the server env for
 * in-process callers (tests). The HTTP transport rejects unauthenticated
 * requests before tool handlers run.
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

// ── Runner sources ──────────────────────────────────────────────────────────
//
// Runners are .cjs modules run as `node runner.cjs`. Agent `code` is an async
// arrow function (Cloudflare's convention); the runner invokes it and writes
// the outcome to a result FILE, so `console.log` can't corrupt the payload —
// stdout/stderr are captured separately and returned as logs.

/** Serialize the outcome with a hard size cap; degrade gracefully on failure. */
function finishFn(resultPath: string): string {
  return `
const RESULT_PATH = ${JSON.stringify(resultPath)}
function finish(payload) {
  let json
  try { json = JSON.stringify(payload) }
  catch (err) { json = JSON.stringify({ ok: false, error: 'Result is not JSON-serializable: ' + (err && err.message), calledEndpoints: payload.calledEndpoints }) }
  if (json.length > ${MAX_RESULT_CHARS}) {
    let head = ''
    try { head = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result) } catch {}
    json = JSON.stringify({ ok: payload.ok, error: payload.error, result: head.slice(0, ${MAX_RESULT_CHARS}) + ' …[truncated — return a smaller value; filter/slice inside your code]', resultTruncated: true, calledEndpoints: payload.calledEndpoints })
  }
  try { fs.writeFileSync(RESULT_PATH, json) }
  catch (err) { try { process.stderr.write('runner: failed to write result: ' + (err && err.message)) } catch {} }
}`;
}

/** Wrap agent code in the invoke/try/finish scaffold shared by both runners. */
function invoke(code: string, extraFinishFields = ""): string {
  // `code` sits on its own lines so a trailing `// comment` (common in
  // generated code) can't swallow the closing `)()`.
  return `
;(async () => {
  try {
    const result = await (
${code}
    )()
    finish({ ok: true, result: result === undefined ? null : result${extraFinishFields} })
  } catch (err) {
    finish({ ok: false, error: err instanceof Error ? err.message : String(err)${extraFinishFields} })
    process.exitCode = 1
  }
})()`;
}

function buildSearchRunner(code: string, specJson: string, resultPath: string): string {
  return `'use strict'
const fs = require('fs')
const spec = ${specJson}
${finishFn(resultPath)}
${invoke(code)}
`;
}

// Endpoints that mint or reveal credentials, or are admin-only — blocked in
// both execute tools. Matched ANYWHERE in the path so nested spellings like
// /admin/teams/{id}/api-keys are covered, not just the top-level routes.
export const BLOCKED_PATH = /(^|\/)(api-keys|access-tokens|teams|admin)(\/|$)/;

/**
 * Normalize a request path to a fixpoint — percent-decode, re-resolve
 * dot-segments, collapse slashes, lowercase — so encoded spellings (`%61pi-keys`,
 * `/x%2F..%2Fteams`, `//access-tokens`, `/TEAMS`) can't slip past BLOCKED_PATH.
 * Exported for unit testing; also injected into the api runner via `.toString()`.
 */
export function normalizePath(path: string): string {
  let p = path.split("?")[0];
  for (let i = 0; i < 3; i++) {
    let d = p;
    try {
      d = decodeURIComponent(d);
    } catch {
      /* keep as-is */
    }
    d = "/" + d.replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    try {
      d = new URL("http://x" + d).pathname;
    } catch {
      /* keep as-is */
    }
    if (d === p) break;
    p = d;
  }
  return p.toLowerCase();
}

function buildApiRunner(code: string, readOnly: boolean, resultPath: string): string {
  // The credential/admin guard is single-sourced from the TS above and injected
  // here so it's identical to what the unit tests exercise.
  return `'use strict'
const fs = require('fs')
const READ_ONLY = ${readOnly}
const TOKEN = process.env.E2B_API_KEY
const _calls = []
const _blocked = ${BLOCKED_PATH.toString()}
const _normalize = ${normalizePath.toString()}

async function request(options) {
  const { method = 'GET', path, query, body, contentType, rawBody } = options || {}
  const verb = String(method).toUpperCase()
  if (READ_ONLY && verb !== 'GET') {
    throw new Error('execute_read only allows GET requests — use execute_write for ' + verb + ' calls.')
  }
  const rawPath = path.split('?')[0]
  if (_blocked.test(_normalize(path))) {
    throw new Error('Blocked in code mode: ' + rawPath + ' is a credential or admin endpoint. Manage credentials in the e2b dashboard.')
  }
  const url = new URL(${JSON.stringify(API_BASE)} + path)
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v))
  const headers = { 'X-API-KEY': TOKEN }
  if (contentType) headers['Content-Type'] = contentType
  else if (body !== undefined && !rawBody) headers['Content-Type'] = 'application/json'
  const reqBody = body === undefined ? undefined : rawBody ? body : JSON.stringify(body)
  if (_calls.length < 100) _calls.push(verb + ' ' + rawPath)
  const res = await fetch(url.toString(), { method: verb, headers, body: reqBody })
  const ct = res.headers.get('content-type') || ''
  let data = null
  if (ct.includes('application/json')) { try { data = await res.json() } catch {} }
  else { data = await res.text() }
  return { status: res.status, ok: res.ok, data }
}
const api = { request }
${finishFn(resultPath)}
${invoke(code, ", calledEndpoints: _calls")}
`;
}

// ── Running node inside a sandbox ─────────────────────────────────────────────

interface RunOutput {
  stdout: string;
  stderr: string;
}

// Redirect stdout/stderr to files, then read them back capped with `head -c` —
// agent code printing gigabytes never reaches server memory. e2b's commands.run
// throws CommandExitError on a non-zero exit; our runner exits 1 on user-code
// errors, so recover instead of letting the throw mask the result.
async function runNode(sandbox: Sandbox, runnerPath: string, runId: string, timeoutMs: number): Promise<RunOutput> {
  const outPath = `/tmp/out-${runId}`;
  const errPath = `/tmp/err-${runId}`;
  try {
    await sandbox.commands.run(`node ${runnerPath} > ${outPath} 2> ${errPath}`, {
      cwd: SANDBOX_HOME,
      timeoutMs,
    });
  } catch (err) {
    if (!(err instanceof CommandExitError)) throw err;
  }
  const [out, errOut] = await Promise.all([
    sandbox.commands.run(`head -c ${MAX_STREAM_READ_BYTES} ${outPath} || true`),
    sandbox.commands.run(`head -c ${MAX_STREAM_READ_BYTES} ${errPath} || true`),
  ]);
  return { stdout: out.stdout, stderr: errOut.stdout };
}

interface RunnerPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  resultTruncated?: boolean;
  calledEndpoints?: string[];
}

/**
 * Read the runner's result file (size-capped). Never throws on sandbox-derived
 * content: a missing/corrupt file becomes a structured failure, which the caller
 * renders inside the untrusted-data boundary.
 */
async function readPayload(sandbox: Sandbox, resultPath: string): Promise<RunnerPayload> {
  let raw = "";
  try {
    const res = await sandbox.commands.run(`head -c ${MAX_RESULT_READ_BYTES} ${resultPath} || true`);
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
  return {
    ok: false,
    error:
      "No result was produced — the code likely has a syntax error (see stderr) or called process.exit(). " +
      "Return a value from your async function instead of exiting.",
  };
}

// ── Public entry points ───────────────────────────────────────────────────────

export interface SearchOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  stderr?: string;
}

export interface ExecuteOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
  resultTruncated?: boolean;
  calledEndpoints: string[];
  stdout: string;
  stderr: string;
}

/** Run read-only JS against the OpenAPI `spec` object, with no network access. */
export async function runSearch(code: string, apiKey: string): Promise<SearchOutcome> {
  const specJson = await getSpec();
  const runId = randomUUID();
  const started = performance.now();
  const resultPath = `/tmp/result-${runId}.json`;
  const runnerPath = `${SANDBOX_HOME}/search-${runId}.cjs`;
  const sandbox = await Sandbox.create(getTemplate(), {
    apiKey,
    timeoutMs: SEARCH_TIMEOUT_MS + SANDBOX_TIMEOUT_MARGIN_MS,
    allowInternetAccess: false, // search never needs the network
  });
  try {
    await sandbox.files.write(runnerPath, buildSearchRunner(code, specJson, resultPath));
    const run = await runNode(sandbox, runnerPath, runId, SEARCH_TIMEOUT_MS);
    const payload = await readPayload(sandbox, resultPath);
    log.info({ runId, ok: payload.ok, ms: Math.round(performance.now() - started) }, "search: completed");
    return payload.ok
      ? { ok: true, result: payload.result ?? null }
      : { ok: false, error: payload.error ?? "Unknown sandbox error", stderr: run.stderr };
  } finally {
    await sandbox.kill();
  }
}

/** Run JS that drives the e2b REST API via `api.request()`. */
export async function runApi(code: string, apiKey: string, readOnly: boolean): Promise<ExecuteOutcome> {
  const runId = randomUUID();
  const started = performance.now();
  const timeoutMs = execTimeoutMs();
  const resultPath = `/tmp/result-${runId}.json`;
  const runnerPath = `${SANDBOX_HOME}/api-${runId}.cjs`;
  const sandbox = await Sandbox.create(getTemplate(), {
    apiKey,
    timeoutMs: timeoutMs + SANDBOX_TIMEOUT_MARGIN_MS,
    // Egress restricted to the e2b API — the only host api.request() talks to.
    network: { denyOut: ({ allTraffic }) => [allTraffic], allowOut: ["api.e2b.dev"] },
    envs: { E2B_API_KEY: apiKey },
  });
  try {
    await sandbox.files.write(runnerPath, buildApiRunner(code, readOnly, resultPath));
    const run = await runNode(sandbox, runnerPath, runId, timeoutMs);
    const payload = await readPayload(sandbox, resultPath);
    log.info(
      {
        runId,
        key: redactToken(apiKey),
        readOnly,
        ok: payload.ok,
        calledEndpoints: (payload.calledEndpoints ?? []).length,
        ms: Math.round(performance.now() - started),
      },
      "execute: completed",
    );
    return {
      ok: payload.ok,
      result: payload.result ?? null,
      error: payload.ok ? undefined : payload.error ?? "Unknown sandbox error",
      resultTruncated: payload.resultTruncated,
      calledEndpoints: payload.calledEndpoints ?? [],
      stdout: run.stdout,
      stderr: run.stderr,
    };
  } finally {
    await sandbox.kill();
  }
}
