# Implementation notes

A Code Mode MCP server for the e2b REST API, modeled on Cloudflare's
[Code Mode](https://blog.cloudflare.com/code-mode-mcp/). This document covers the
architecture, the security model, and the e2b-specific details that shaped the
code. For usage, see [README.md](./README.md).

## What "Code Mode" buys us here

LLMs are better at writing code that calls an API than at emitting a long chain
of individual tool calls, and a single script can compose dependent calls, loop,
filter, and branch — keeping intermediate data out of the model's context.
Instead of one MCP tool per e2b endpoint, we expose **three**:

- `search` — query the e2b OpenAPI `spec` (all `$ref`s resolved) to find endpoints.
- `execute_read` — call the API via `api.request()`, **GET only**.
- `execute_write` — call the API via `api.request()`, any method.

The agent writes an async arrow function; it runs inside an e2b sandbox and talks
to the e2b API through a thin `fetch` wrapper — not the e2b SDK. This mirrors
Cloudflare's `cloudflare.request()`; our one deliberate change is splitting the
single `execute` into read/write so reads can be annotated read-only.

## Architecture

```
MCP client ──HTTP (stateless JSON)──▶ express /mcp ──▶ McpServer (3 tools)
   Bearer: e2b key                         │
                          ┌────────────────┼────────────────┐
                        search        execute_read       execute_write
                          │                └───────┬───────┘
                          ▼                        ▼
                 fresh sandbox            fresh sandbox
                 (egress DENIED)          (egress → api.e2b.dev only;
                 embeds `spec`             E2B_API_KEY injected;
                                           `api.request()` client)
```

A fresh sandbox is created per call and killed in `finally` — there is no SDK to
`npm install`, so there is nothing to amortize with a warm pool.

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Entry point: loads `.env`, starts the HTTP listener, configures loopback DNS-rebinding protection. |
| `src/http.ts` | Express app: stateless streamable-HTTP transport, required bearer auth, Host/Origin validation, `/healthz`, `/debug/endpoints`. |
| `src/server.ts` | The MCP surface: the three tools, response formatting, the untrusted-data boundary. |
| `src/sandbox.ts` | Sandbox plumbing: runner construction, the search/api sandboxes, the injected `api.request()` client, output size caps, the credential/admin guard. |
| `src/spec.ts` | Fetches, `$ref`-resolves, slims, and caches the e2b OpenAPI spec for `search`. |
| `src/log.ts` | pino logger + credential redaction. |

### Transport: stateless streamable HTTP

Per the MCP builder guidance, remote servers should prefer **streamable HTTP in
stateless JSON mode**: `sessionIdGenerator: undefined` (no sessions),
`enableJsonResponse: true` (plain JSON, no SSE). Every `POST /mcp` gets a fresh
`McpServer` + transport pair, so the server holds no protocol state and scales
horizontally. `GET`/`DELETE /mcp` return 405.

### The two sandbox shapes

- **search** (`runSearch`): **all egress denied** (`allowInternetAccess: false`).
  The slimmed OpenAPI spec is embedded as a `spec` object; the agent's read-only
  code queries it. No network needed.
- **api** (`runApi`): egress restricted to `api.e2b.dev` — the only host
  `api.request()` talks to. The caller's key is injected as `E2B_API_KEY` and
  used by the client. `execute_read` runs it read-only (GET); `execute_write`
  allows every method.

Both bake the agent's code into a fresh runner file (`sandbox.files.write`), run
`node runner.cjs`, and read a result file back — never `eval`. The code is placed
on its own lines inside the invoke scaffold so a trailing `// comment` can't
swallow the closing tokens.

## Security model

The threat model: **agent code is untrusted, but it runs inside an e2b
Firecracker microVM — a hard isolation boundary — and authenticates with the
caller's own e2b API key.** So it is *by design* that agent code can use that key
against the e2b API. Within that model, the server enforces:

### 1. Untrusted-data boundary on all execute output

Everything the execute tools return — `result`, `stdout`, `stderr` — may embed
content from the e2b API (logs, metadata, snapshot names). All of it is wrapped
in a `<untrusted-data-{uuid}>…</untrusted-data-{uuid}>` envelope with a
server-generated per-call UUID, so API content can't forge or escape the fence.
The **error path is wrapped too**, and truncation happens *before* wrapping so a
size cap can never sever the closing tag. `structuredContent` is deliberately
omitted — it would hand clients the API-derived fields outside the boundary.

### 2. Read/write split — server-enforced

`execute_read` runs the `api.request()` client with `READ_ONLY = true`; the
client throws on any non-GET method *before* the fetch. It is defense-in-depth,
not just prompt guidance, and is reflected honestly in the tool annotations
(`readOnlyHint` on `search`/`execute_read`, `destructiveHint` on
`execute_write`).

### 3. Credential / admin endpoints are blocked

Some e2b endpoints mint or reveal credentials (`/api-keys`, `/access-tokens`,
`/teams`, and the `/admin/*` surface incl. `/admin/teams/{id}/api-keys`) —
using them would escalate beyond the caller's key. The `api.request()` client
blocks any path whose normalized form contains one of those segments, returning
a clear error before the request leaves the sandbox. The path is normalized to a
fixpoint first (percent-decode, re-resolve dot-segments, collapse slashes,
lowercase) so encoded spellings (`/%61pi-keys`, `/TEAMS`, `//access-tokens`,
`/x%2F..%2Fteams`) all resolve to the canonical form and match. It over-blocks in
the safe direction only. Allowed calls are recorded and returned as
`calledEndpoints`.

### 4. Egress restriction

The api sandbox denies all egress except `api.e2b.dev` (the only host the client
uses); the search sandbox denies all egress. Set at sandbox-create time (e2b
domain filtering is SNI/Host-based on 443/80).

### 5. HTTP hardening

- **Bearer token required.** No fallback to a server-side key for HTTP callers —
  an unauthenticated reachable `/mcp` would be RCE billed to the operator. A
  missing/`non-Bearer` header gets `401` + `WWW-Authenticate`.
- **DNS-rebinding protection.** On a loopback bind, express middleware validates
  the `Host` header against an allowlist (incl. `[::1]`) and rejects mismatched
  `Origin`s (absent Origin passes, for non-browser clients). Behind a reverse
  proxy the proxy is expected to pin Host. *(In middleware because the Node
  `StreamableHTTPServerTransport` doesn't honor `allowedHosts` — only the
  web-standard variant does.)*
- **Body limit** of 1 MB on `/mcp`.

### 6. Output size caps (server-memory DoS)

Every channel is capped **at the source, inside the sandbox**, before it crosses
into the server process:

- The runner truncates its own serialized result (`finish()`, 400k chars) and
  degrades gracefully on non-serializable / oversized / write-failure cases.
- The server reads the result file and stdout/stderr through `head -c`
  (500k / 20k bytes), so truncation happens inside the sandbox.
- A final server-side `truncate()` (100k result / 10k logs) bounds what reaches
  the model.

### Divergence from Cloudflare's model

Cloudflare keeps the API token out of the user isolate entirely (it's injected by
an outbound-fetch proxy). e2b has no equivalent "intercept the sandbox's outbound
fetch from outside" primitive, so we inject `E2B_API_KEY` into the sandbox env —
agent code *can* read it. This is the sole material security divergence; the
trust boundary relies on the sandbox isolation + egress restriction (the key can
only reach `api.e2b.dev` anyway), not on token secrecy.

## e2b specifics encoded in the design

- **`commands.run` throws `CommandExitError` on non-zero exit** (it carries
  `.stdout`/`.stderr`/`.exitCode`). The runner exits 1 on user-code errors after
  writing its result file, so `runNode` catches `CommandExitError` and recovers
  the output instead of letting the throw mask the structured payload.
- **A missing/corrupt result file** means a syntax error killed the runner before
  it wrote, or the code called `process.exit()`. `readPayload` returns a
  structured failure (rendered inside the boundary) rather than throwing.
- **The template needs Node with global `fetch`** (Node ≥ 18) and must be
  secure-mode compatible (SDK `secure: true` since v2 needs `envd` ≥ 0.2.0). The
  public `base` template satisfies both and is the default; `code-interpreter` is
  *not* secure-mode compatible. No `npm install` happens in the sandbox anymore.

## Observability

- **pino** structured logging to stderr (`src/log.ts`), level via `LOG_LEVEL`,
  `LOG_FORMAT=pretty` for dev. **pino-http** logs one line per request
  (method/path/status/responseTime/`req.id`; 4xx→warn, 5xx→error, `/healthz`
  skipped). The request id is threaded into `authInfo.extra.reqId` so the
  per-tool and per-call lifecycle logs correlate to the HTTP request. Credentials
  are never logged — keys are redacted.
- **`GET /debug/endpoints`** returns a manifest of routes (method, path, auth,
  description) plus tool names and a status block. Gated by `MCP_DEBUG_ENDPOINT`.

## Testing strategy

- `test/server.test.ts` — MCP protocol surface via an in-memory client/server
  pair (tool list, annotations, error shapes). No key.
- `test/http.test.ts` — the express app over a real ephemeral port: stateless
  JSON shape, bearer-auth gate, non-Bearer rejection, token→handler plumbing,
  405s, DNS-rebinding Host/Origin enforcement (via `node:http` to forge headers
  `fetch` won't set), and the `/debug/endpoints` manifest. No key.
- `test/live.test.ts` — end-to-end against real e2b: spec search, `execute_read`
  GET + non-GET rejection, trailing-comment tolerance, error/`SyntaxError`
  surfacing inside the boundary, the credential/admin guard (incl. encoded
  bypasses), an `execute_write` create+delete round-trip, egress denial, and the
  stdout size cap. Runs only with `E2B_API_KEY` set.
