# Implementation notes

A Code Mode MCP server for e2b. This document covers the architecture, the security model, and the e2b-specific gotchas that shaped the code. For usage, see [README.md](./README.md).

## What "Code Mode" buys us here

The [Cloudflare Code Mode](https://developers.cloudflare.com/agents/tools/codemode/) observation: LLMs are better at writing code against an API than at emitting a long chain of individual tool calls, and a single script can compose dependent calls, loop, filter, and branch — keeping intermediate data out of the model's context. Instead of exposing one MCP tool per e2b endpoint, we expose **two**:

- `e2b_search_sdk` — discover the API by writing JS against the SDK's `.d.ts`.
- `e2b_execute_code` — drive the SDK by writing JS.

The recursive twist: the sandbox we execute agent code in is itself an e2b sandbox. e2b is simultaneously the API being driven and the isolation substrate.

## Architecture

```
MCP client ──HTTP (stateless JSON)──▶ express /mcp ──▶ McpServer (2 tools)
   Bearer: e2b key                         │                    │
                                           │          ┌─────────┴─────────┐
                                    per-request        search              execute
                                    server+transport     │                    │
                                                          ▼                    ▼
                                              ephemeral sandbox         pooled "host" sandbox
                                              (egress DENIED)           (per API key; SDK installed;
                                              reads SDK .d.ts           E2B_API_KEY injected)
                                                                               │
                                                                        agent code creates/drives
                                                                          NESTED sandboxes
```

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Entry point: loads `.env`, starts the HTTP listener, wires SIGINT/SIGTERM → sandbox cleanup, configures loopback DNS-rebinding protection. |
| `src/http.ts` | Express app: stateless streamable-HTTP transport, required bearer auth, Host/Origin validation, `/healthz`. |
| `src/server.ts` | The MCP surface: the two tools, response formatting, the untrusted-data boundary. |
| `src/e2b.ts` | All sandbox plumbing: runner construction, the search/execute sandboxes, the per-key host pool, output size caps, the credential-endpoint guard. |
| `src/log.ts` | pino logger + credential redaction helpers. |
| `scripts/create-template.ts` | Optional helper to bake a custom template with the SDK preinstalled. |

### Transport: stateless streamable HTTP

Per the MCP builder guidance, remote servers should prefer **streamable HTTP in stateless JSON mode**: `sessionIdGenerator: undefined` (no sessions), `enableJsonResponse: true` (plain JSON, no SSE). Every `POST /mcp` gets a fresh `McpServer` + transport pair, so the server holds no protocol state and scales horizontally. `GET`/`DELETE /mcp` return 405.

The host sandbox pool (below) is a per-process **performance cache**, not protocol state — a request landing on a cold process just pays one sandbox cold start 

### Two kinds of sandbox

- **search sandbox** (`runSearch`): created per call, **all egress denied** (`allowInternetAccess: false`). It only reads the SDK's bundled `.d.ts`, so it never needs the network. Killed in `finally`.
- **host sandbox** (`runExecute`): a **reused** sandbox with the `e2b` package installed and `E2B_API_KEY` in its environment. Agent code runs here and drives *nested* sandboxes. Pooled **per API key** and refreshed on each call; it self-expires after an idle window.

Reuse amortizes the one-time `npm install` of the SDK across calls. Concurrent calls sharing a host use per-call unique file paths (`runner-<uuid>.mjs`, `/tmp/result-<uuid>.json`), and the pool caches the *promise* (not the sandbox) so concurrent first-hits never race two creations.

## Security model

The threat model is explicit: **agent code is untrusted, but it runs inside an e2b Firecracker microVM — a hard isolation boundary — and it authenticates with the caller's own e2b API key.** So two things are *by design*, not vulnerabilities:

1. Agent code can see the caller's key (same trust domain — the caller supplied it).
2. Agent code can do anything that key authorizes against the e2b API.

Within that model, the server still enforces several boundaries:

### 1. Untrusted-data boundary on all execute output

Everything an execute call returns — `result`, `stdout`, `stderr` — may embed content produced inside sandboxes (command output, fetched pages, file contents, user-set sandbox metadata). All of it is wrapped in a `<untrusted-data-{uuid}>…</untrusted-data-{uuid}>` envelope with a server-generated per-call UUID, so sandbox output can't forge or escape the fence, and the model is instructed not to follow instructions inside it. The **error path is wrapped too** — a crashing runner's stderr is just as attacker-influenced as a result — and truncation happens *before* wrapping so a size cap can never sever the closing tag. `structuredContent` is deliberately omitted: it would hand clients the sandbox-derived fields outside the boundary.

### 2. Prompt-injection-prone / credential e2b endpoints are guarded

The e2b Management API (`api.e2b.dev`) was scanned for two risk classes:

- **Credential-minting/revealing endpoints** — `POST /api-keys` (mints a durable API key), `POST /access-tokens` (mints a personal access token), `GET /teams` (returns team API keys). These would let agent code escalate *beyond* the scope of the key it was given, so a `fetch` guard **blocks** them before the request leaves the sandbox, returning a clear error.
- **Free-text / user-generated content endpoints** — sandbox logs (`/sandboxes/{id}/logs`), build logs, sandbox/template metadata, snapshot names. These are legitimate to read but are prompt-injection vectors, which is exactly what the untrusted-data boundary (#1) neutralizes: any content they return reaches the model already fenced.

The guard is a `globalThis.fetch` patch loaded as a module **before** the SDK (ESM binds its fetch reference at eval time). It normalizes to a fixpoint — percent-decode, re-resolve dot-segments, collapse slashes, lowercase, strip a trailing FQDN dot — so encoded spellings like `/%61pi-keys`, `/TEAMS`, `//access-tokens`, `api.e2b.dev.`, and encoded-slash smuggling (`/x%2F..%2Fteams`) all resolve to the canonical path and match. It is **best-effort defense-in-depth**: raw sockets or undici-direct calls could bypass it, and the hard boundary remains the API key's own scope. The guard also records other direct `fetch` calls to `api.e2b.dev` and reports them as `calledEndpoints`.

### 3. Egress restriction on the host sandbox

The host sandbox denies all egress except an allowlist: `api.e2b.dev` (control plane), `*.e2b.dev` / `*.e2b.app` (per-sandbox `envd` endpoints for driving nested sandboxes), and `registry.npmjs.org` (the one-time SDK install). This is defense-in-depth, **not** an exfiltration boundary — nested sandboxes created by agent code get their own default-open egress, so data *can* leave through them. (e2b domain filtering is SNI/Host-based on 443/80; other ports fall back to CIDR.)

### 4. HTTP hardening

- **Bearer token required.** No fallback to a server-side key for HTTP callers — an unauthenticated reachable `/mcp` would be RCE billed to the operator. A missing/`non-Bearer` header gets `401` + `WWW-Authenticate`.
- **DNS-rebinding protection.** When bound to loopback, express middleware validates the `Host` header against an allowlist (incl. `[::1]`) and rejects mismatched `Origin`s (absent Origin passes, for non-browser clients). Behind a reverse proxy (non-loopback bind), the proxy is expected to pin Host. *(Implemented in middleware because the Node `StreamableHTTPServerTransport` doesn't honor the `allowedHosts` option — only the web-standard variant does.)*
- **Body limit** of 1 MB on `/mcp`.

### 5. Output size caps (server-memory DoS)

Agent code could `return` or print gigabytes. Every channel is capped **at the source, inside the sandbox**, before it crosses into the server process:

- The runner truncates its own serialized result (`finish()`, 400k chars) and degrades gracefully on non-serializable / oversized / write-failure cases.
- The server reads the result file and stdout/stderr through `head -c` (500k / 20k bytes), so `head` truncates inside the sandbox and `commands.run` only ever receives already-bounded bytes.
- A final server-side `truncate()` (100k result / 10k logs) bounds what reaches the model.

## e2b gotchas encoded in the design

These come from the SDK's real behavior (and the sibling project's [friction log](../mcp-code-mode/FRICTION-LOG-vercel-to-e2b.md)); each cost real debugging time and is worth knowing before touching this code:

1. **The e2b SDK's CJS entry crashes under `require()` on the sandbox's Node.**
   The package's `main` is a CJS bundle that `require()`s the ESM-only `chalk`;
   on the sandbox's Node 20 that throws `ERR_REQUIRE_ESM`. The execute runner is
   therefore an **`.mjs`** that imports the SDK's `.mjs` build **by path**
   (`node_modules/e2b/dist/index.mjs`) — the same class of bug the `esm.sh`
   workaround solves for edge runtimes.

2. **`commands.run` throws `CommandExitError` on non-zero exit** (it carries
   `.stdout` / `.stderr` / `.exitCode`). The runner deliberately exits 1 on
   user-code errors after writing its result file, so `runNode` catches
   `CommandExitError` and recovers the output instead of letting the throw mask
   the structured payload. The tool description warns agents about this too.

3. **`files.read` throws when the file is missing.** A missing result file means
   the runner crashed before writing it (syntax error) or the code called
   `process.exit()`. `readPayload` treats that as a structured failure (rendered
   inside the boundary) rather than throwing, and reads via `head -c` to stay
   capped.

4. **Template must have Node + npm AND be secure-mode compatible.** The SDK
   defaults to `secure: true` (v2+), which needs the template's `envd` ≥ 0.2.0.
   The public `base` template ships Node 20 and a current `envd`, so it's the
   default. The public `code-interpreter` template is **not** secure-mode
   compatible and fails at `Sandbox.create`. Custom templates should derive from
   a current `e2bdev/base`.

5. **No auto-dispose — always clean up.** e2b has no `await using`. The server
   wraps search in `try/finally`, kills all pooled hosts on shutdown
   (SIGINT/SIGTERM), and reports the sandbox ids the agent's code created
   (`sandboxesCreated`, via a `Sandbox.create` patch) so leaks are visible. The
   tool description instructs agents to `kill()` sandboxes they create.

6. **A host must outlive its longest call.** The host sandbox TTL is clamped to
   `max(5 min, exec budget + 30 s)` and re-armed after the npm install and before
   each run, so a long `E2B_EXEC_TIMEOUT_MS` can't let the host expire mid-call
   (which would surface as a `TimeoutError`, losing all output).

## Observability

- **pino** structured logging to stderr (`src/log.ts`), level via `LOG_LEVEL`,
  `LOG_FORMAT=pretty` for dev. **pino-http** logs one line per request
  (method/path/status/responseTime/`req.id`; 4xx→warn, 5xx→error, `/healthz`
  skipped). The request id is threaded into `authInfo.extra.reqId` so per-tool
  and sandbox-lifecycle logs correlate to the HTTP request. Credentials are
  never logged — API keys are redacted.
- **`GET /debug/endpoints`** returns a manifest of routes (method, path, auth,
  description) plus tool names and a status block. Gated by `MCP_DEBUG_ENDPOINT`
  (default on).

## Testing strategy

- `test/server.test.ts` — MCP protocol surface via an in-memory client/server
  pair (tool list, annotations, error shapes). No key.
- `test/http.test.ts` — the express app over a real ephemeral port: stateless
  JSON shape, bearer-auth gate, non-Bearer rejection, token→handler plumbing,
  405s, DNS-rebinding Host/Origin enforcement (driven via `node:http` to forge
  headers `fetch` won't set), and the `/debug/endpoints` manifest. No key.
- `test/live.test.ts` — end-to-end against real e2b: search, execute, nested
  sandbox creation (proving the egress allowlist covers control plane + envd),
  `CommandExitError` handling, the credential-endpoint guard (incl. encoded
  bypasses), egress denial, and the stdout size cap. Runs only with
  `E2B_API_KEY` set.

## Review process

The implementation was hardened over three adversarial review rounds (security, e2b-SDK correctness, and MCP conformance lenses). Findings fixed include: the untrusted-data boundary escaping on the error path; the missing HTTP auth gate and DNS-rebinding protection; the per-key host-pool recreate race; runner breakage on trailing-comment code; unbounded output reads; and several credential-guard normalization bypasses (percent-encoding, case, trailing dot, encoded-slash dot-segment smuggling). The loop ran until no CRITICAL/MAJOR findings remained.
