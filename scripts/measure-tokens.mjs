/**
 * Token-usage measurement harness. Drives the live MCP server over HTTP for a
 * set of realistic e2b tasks, two ways:
 *   A) SDK approach (this server's intent): search the SDK .d.ts, execute with Sandbox.*
 *   B) OpenAPI + raw HTTP: search the OpenAPI spec, execute with raw fetch()
 * and counts tokens on every model-facing string (search results, the code the
 * model writes, and the results it reads back).
 *
 * Token counts use gpt-tokenizer (o200k_base) as a proxy for Claude tokens —
 * absolute numbers are approximate (±10-20%), but the A-vs-B RATIO is the point
 * and is robust to the exact tokenizer.
 */

import { readFileSync } from "node:fs";
import { encode } from "gpt-tokenizer";

const BASE = "http://127.0.0.1:3000/mcp";
const KEY = process.env.E2B_API_KEY;
if (!KEY) throw new Error("E2B_API_KEY not set");

const tok = (s) => encode(typeof s === "string" ? s : JSON.stringify(s)).length;

let _id = 1;
async function rpc(method, params) {
  const res = await fetch(BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: _id++, method, params }),
  });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${JSON.stringify(json.error)}`);
  return json.result;
}

const callText = (r) => r.content.map((c) => c.text).join("\n");

async function search(code) {
  const r = await rpc("tools/call", { name: "e2b_search_sdk", arguments: { code } });
  return callText(r);
}
async function execute(code) {
  const r = await rpc("tools/call", { name: "e2b_execute_code", arguments: { code } });
  return callText(r);
}

const rows = [];
function record(scenario, approach, parts) {
  const codeTok = tok(parts.code ?? "");
  const searchResTok = tok(parts.searchResult ?? "");
  const execResTok = tok(parts.execResult ?? "");
  rows.push({
    scenario,
    approach,
    searchResultTok: searchResTok,
    codeTok,
    execResultTok: execResTok,
    total: searchResTok + codeTok + execResTok,
  });
}

// ── Static corpus sizes ─────────────────────────────────────────────────────
const dts = readFileSync(
  new URL("../node_modules/e2b/dist/index.d.ts", import.meta.url),
  "utf8",
);
const openapi = readFileSync("/tmp/e2b-openapi.yml", "utf8");
console.log("## Corpus sizes (the full thing, if a naive agent dumped it)");
console.log(`SDK .d.ts:      ${dts.length} chars ≈ ${tok(dts)} tokens`);
console.log(`OpenAPI spec:   ${openapi.length} chars ≈ ${tok(openapi)} tokens`);

// ── Tool schema cost (one-time per session) ─────────────────────────────────
const toolsList = await rpc("tools/list", {});
console.log(`\n## Tool schemas (tools/list, one-time): ${tok(toolsList)} tokens`);

console.log("\n## Running scenarios...\n");

// ── S1: list running sandboxes ───────────────────────────────────────────────
{
  // A) SDK
  const codeA = `const items = await Sandbox.list().nextItems()
return items.map(s => ({ id: s.sandboxId, template: s.templateId, started: s.startedAt }))`;
  const searchA = await search(
    `const i = dts.indexOf('list('); return dts.slice(i-200, i+400)`,
  );
  const execA = await execute(codeA);
  record("S1 list sandboxes", "A: SDK", { searchResult: searchA, code: codeA, execResult: execA });

  // B) raw HTTP over OpenAPI
  const codeB = `const res = await fetch('https://api.e2b.dev/sandboxes', {
  headers: { 'X-API-KEY': process.env.E2B_API_KEY }
})
if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + await res.text())
const data = await res.json()
return data.map(s => ({ id: s.sandboxID, template: s.templateID, started: s.startedAt }))`;
  // search the OpenAPI spec for the GET /sandboxes shape
  const secA = openapi.indexOf("  /sandboxes:");
  const searchB = openapi.slice(secA, secA + 1400);
  const execB = await execute(codeB);
  record("S1 list sandboxes", "B: raw HTTP", { searchResult: searchB, code: codeB, execResult: execB });
}

// ── S2: create a sandbox, set its timeout, kill it (LIFECYCLE — both can do) ─
{
  // A) SDK
  const codeA = `const sbx = await Sandbox.create('base', { timeoutMs: 60_000 })
try {
  await sbx.setTimeout(120_000)
  return { id: sbx.sandboxId, ok: true }
} finally {
  await sbx.kill()
}`;
  const searchA = await search(
    `const i = dts.indexOf('static create'); return dts.slice(i-100, i+300)`,
  );
  const execA = await execute(codeA);
  record("S2 create+timeout+kill", "A: SDK", { searchResult: searchA, code: codeA, execResult: execA });

  // B) raw HTTP — create, patch timeout, delete
  const codeB = `const key = process.env.E2B_API_KEY
const create = await fetch('https://api.e2b.dev/sandboxes', {
  method: 'POST',
  headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
  body: JSON.stringify({ templateID: 'base', timeout: 60 })
})
if (!create.ok) throw new Error('create: ' + create.status + ' ' + await create.text())
const sbx = await create.json()
const id = sbx.sandboxID + '-' + sbx.clientID
try {
  const to = await fetch('https://api.e2b.dev/sandboxes/' + id + '/timeout', {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout: 120 })
  })
  if (!to.ok) throw new Error('timeout: ' + to.status + ' ' + await to.text())
  return { id, ok: true }
} finally {
  await fetch('https://api.e2b.dev/sandboxes/' + id, {
    method: 'DELETE', headers: { 'X-API-KEY': key }
  })
}`;
  // search OpenAPI: POST /sandboxes body + timeout endpoint
  const p1 = openapi.indexOf("  /sandboxes:");
  const p2 = openapi.indexOf("/timeout:");
  const searchB =
    openapi.slice(p1, p1 + 1800) + "\n...\n" + openapi.slice(p2 - 40, p2 + 900);
  const execB = await execute(codeB);
  record("S2 create+timeout+kill", "B: raw HTTP", { searchResult: searchB, code: codeB, execResult: execB });
}

// ── S3: create a sandbox, RUN A COMMAND in it, kill it ───────────────────────
{
  // A) SDK — trivial
  const codeA = `const sbx = await Sandbox.create('base', { timeoutMs: 60_000 })
try {
  const r = await sbx.commands.run('echo hello && node --version')
  return { stdout: r.stdout.trim(), exitCode: r.exitCode }
} finally {
  await sbx.kill()
}`;
  const searchA = await search(
    `const i = dts.indexOf('commands'); return dts.slice(i, i+500)`,
  );
  const execA = await execute(codeA);
  record("S3 run command in sandbox", "A: SDK", { searchResult: searchA, code: codeA, execResult: execA });

  // B) raw HTTP — the management API has NO command endpoint. Prove it: search
  // the spec, then show that the only path forward is reimplementing envd.
  const hasCommand = /command.*execute in (?:a |the )?sandbox/i.test(openapi);
  const searchB =
    "grep OpenAPI for a run-command-in-sandbox endpoint → NONE. " +
    "The spec's only 'command' fields are template BUILD steps. " +
    "Running commands/files goes through the per-sandbox envd service " +
    "(Connect-RPC on the sandbox's own *.e2b.app domain), which is NOT in " +
    "the OpenAPI spec. Raw HTTP would require reimplementing the envd client.";
  record("S3 run command in sandbox", "B: raw HTTP", {
    searchResult: searchB,
    code: "// NOT ACHIEVABLE over the management OpenAPI spec — see searchResult",
    execResult: `hasCommandEndpoint=${hasCommand}`,
  });
}

// ── Report ───────────────────────────────────────────────────────────────────
console.log("## Per-scenario token usage (search result + code written + exec result)\n");
const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);
console.log(
  pad("scenario", 26) + pad("approach", 14) +
  padl("searchRes", 10) + padl("code", 7) + padl("execRes", 9) + padl("TOTAL", 8),
);
console.log("-".repeat(74));
for (const r of rows) {
  console.log(
    pad(r.scenario, 26) + pad(r.approach, 14) +
    padl(r.searchResultTok, 10) + padl(r.codeTok, 7) +
    padl(r.execResultTok, 9) + padl(r.total, 8),
  );
}

// pairwise totals
console.log("\n## A-vs-B totals per scenario");
const scenarios = [...new Set(rows.map((r) => r.scenario))];
for (const s of scenarios) {
  const a = rows.find((r) => r.scenario === s && r.approach.startsWith("A"));
  const b = rows.find((r) => r.scenario === s && r.approach.startsWith("B"));
  const ratio = b.total ? (b.total / a.total).toFixed(2) : "n/a";
  console.log(`${pad(s, 26)} A=${padl(a.total,5)}  B=${padl(b.total,5)}  B/A=${ratio}x`);
}
