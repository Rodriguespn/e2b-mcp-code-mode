# e2b MCP Code Mode

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives an agent **three tools instead of dozens** for driving the [e2b](https://e2b.dev) REST API. Rather than exposing one typed tool per endpoint, the agent writes a short JavaScript function; that function runs **inside an e2b sandbox** and calls the **e2b** API through a thin `api.request()` HTTP client — so it can loop, filter, and chain calls in a single round-trip.

This is the **[Code Mode](https://blog.cloudflare.com/code-mode-mcp/)** pattern (from Cloudflare): LLMs are better at writing code that calls an API than at emitting a long series of individual tool calls, and keeping the intermediate data inside the sandbox keeps it out of the model's context. The agent first discovers endpoints by querying the e2b OpenAPI spec (the `search` tool), then calls them — split into `execute_read` (GET only) and `execute_write` (state-changing) so reads can be marked read-only.

---

## Quickstart

**Prerequisites:** Node.js ≥ 20.12, [pnpm](https://pnpm.io) (`corepack enable` provides it), and an e2b API key ([dashboard](https://e2b.dev/dashboard?tab=keys)).

```bash
pnpm install
pnpm build
pnpm start          # or: pnpm dev  (no build step)
```

The server starts a **stateless streamable-HTTP** MCP endpoint on `http://127.0.0.1:3000/mcp`. It has no API key of its own — each request carries the caller's e2b key as a bearer token.

Connect an MCP client (the key travels as `Authorization: Bearer <e2b-key>`; this repo ships a `.mcp.json`):

```json
{
  "mcpServers": {
    "e2b-code-mode": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer ${E2B_API_KEY}" }
    }
  }
}
```

Copy `.env.example` to `.env` and set `E2B_API_KEY` so `${E2B_API_KEY}` expands and the live tests can run.

**Try it** — call `execute_read` with an async arrow function:

```js
async () => {
  const res = await api.request({ method: 'GET', path: '/sandboxes' })
  return { status: res.status, running: res.data.length }
}
```

You get back e.g. `{ "status": 200, "running": 2 }` — produced by code the agent wrote, run in a sandbox that can reach only the e2b API. See [`TEST-PROMPT.md`](./TEST-PROMPT.md) for a richer, dashboard-visible demo task.

---

## The three tools

Each takes a single `code` string — an **async arrow function that returns a value**. `console.log` output comes back separately as `stdout`.

| Tool | What it does | In scope | Annotation |
| --- | --- | --- | --- |
| `search` | Query the e2b OpenAPI `spec` (all `$ref`s resolved) to find endpoints and their shapes. Network-isolated. | `spec` | read-only |
| `execute_read` | Call the e2b API via `api.request()` — **GET only**. | `api` | read-only |
| `execute_write` | Call the e2b API via `api.request()` — any method (POST/PUT/PATCH/DELETE). | `api` | destructive |

The workflow is: `search` to find an endpoint's path and request shape, then `execute_read`/`execute_write` to call it. The client is `api.request({ method, path, query?, body?, contentType?, rawBody? })`, which returns `{ status, ok, data }`.

---

## How it works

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

Every `POST /mcp` gets a fresh `McpServer` + transport pair in **stateless JSON mode** (`sessionIdGenerator: undefined`, `enableJsonResponse: true` — no sessions, no SSE), so the server holds no protocol state and scales horizontally; `GET`/`DELETE /mcp` return 405.

Each tool call spins up its own e2b sandbox and kills it in `finally` — there's no SDK to `npm install`, so there's nothing to amortize with a warm pool. There are two sandbox shapes:

- **search** — all egress denied. The slimmed OpenAPI spec is embedded as a `spec` object and the agent's read-only code queries it; no network needed.
- **api** (`execute_read`/`execute_write`) — egress restricted to `api.e2b.dev`, the only host the client talks to. The caller's key is injected as `E2B_API_KEY` and used by `api.request()`. `execute_read` runs the client GET-only; `execute_write` allows every method.

Both bake the agent's code into a fresh runner file (`sandbox.files.write`), run `node runner.cjs`, and read a result file back — never `eval`. The code is placed on its own lines inside the invoke scaffold, so a trailing `// comment` can't swallow the closing tokens.

The source is small and layered by responsibility:

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Entry point: loads `.env`, starts the HTTP listener, configures loopback DNS-rebinding protection. |
| `src/http.ts` | Express app: streamable-HTTP transport, bearer auth, Host/Origin validation, `/healthz`, `/debug/endpoints`. |
| `src/server.ts` | The MCP surface: the three tools, response formatting, the untrusted-data boundary. |
| `src/sandbox.ts` | Sandbox plumbing: runner construction, the two sandbox shapes, the injected `api.request()` client, output caps, the credential/admin guard. |
| `src/spec.ts` | Fetches, `$ref`-resolves, slims, and caches the e2b OpenAPI spec for `search`. |
| `src/log.ts` | pino logger + credential redaction. |

---

## Security model

Agent code is untrusted, but it runs inside an **e2b Firecracker microVM** — a hard isolation boundary — and it authenticates with the caller's *own* e2b API key. So it is *by design* that agent code can use that key against the e2b API. Within that model the server enforces several boundaries:

- **Untrusted-data boundary on all execute output.** Everything the execute tools return (`result`, `stdout`, `stderr`) may embed content from the e2b API — logs, metadata, snapshot names — so all of it is wrapped in a `<untrusted-data-{uuid}>…</untrusted-data-{uuid}>` envelope with a server-generated per-call UUID, and the model is told not to follow instructions inside it. The error path is wrapped too, and truncation happens *before* wrapping so a size cap can never sever the closing tag.

- **Server-enforced read/write split.** `execute_read` runs the client with read-only mode on; it throws on any non-GET method *before* the fetch. This is real enforcement, not just prompt guidance, and the tool annotations reflect it honestly (`readOnlyHint` on `search`/`execute_read`, `destructiveHint` on `execute_write`).

- **Credential/admin endpoints are blocked.** Some e2b endpoints mint or reveal credentials (`/api-keys`, `/access-tokens`, `/teams`, and the `/admin/*` surface incl. `/admin/teams/{id}/api-keys`) — using them would escalate beyond the caller's key. The client blocks any path whose normalized form contains one of those segments. The path is normalized to a fixpoint first (percent-decode, re-resolve dot-segments, collapse slashes, lowercase), so encoded spellings like `/%61pi-keys`, `/TEAMS`, `//access-tokens`, and `/x%2F..%2Fteams` all resolve to the canonical form and match; it only ever over-blocks. Allowed calls are recorded and returned as `calledEndpoints`.

- **Egress restriction.** The api sandbox denies all egress except `api.e2b.dev`; the search sandbox denies everything. Set at sandbox-create time (e2b domain filtering is SNI/Host-based on 443/80).

- **HTTP hardening.** A bearer token is required on `/mcp` (no fallback to a server-side key — an unauthenticated reachable `/mcp` would be RCE billed to the operator); missing/non-Bearer headers get `401` + `WWW-Authenticate`. On a loopback bind, middleware validates the `Host` header against an allowlist (incl. `[::1]`) and rejects mismatched `Origin`s — DNS-rebinding protection, done in middleware because the Node transport doesn't honor `allowedHosts`. Request bodies are capped at 1 MB.

- **Output size caps.** Agent code could `return` or print gigabytes, so every channel is bounded *inside the sandbox* before it reaches the server: the runner truncates its own serialized result (400k chars, degrading gracefully on non-serializable/oversized/write-failure cases), the server reads the result file and stdout/stderr through `head -c` (500k / 20k bytes), and a final server-side truncate (100k result / 10k logs) bounds what reaches the model.

**One deliberate divergence from Cloudflare's model:** Cloudflare keeps the API token out of the user isolate entirely by injecting it at an outbound-fetch proxy. e2b has no equivalent hook, so we inject `E2B_API_KEY` into the sandbox env — agent code *can* read it. The trust boundary therefore rests on sandbox isolation plus the egress restriction (the key can only reach `api.e2b.dev` anyway), not on token secrecy.

---

## Configuration

All optional except the caller's bearer token.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind address (loopback enables DNS-rebinding protection) |
| `E2B_TEMPLATE` | `base` | e2b template the sandboxes boot from (needs Node with global `fetch`; secure-mode compatible) |
| `E2B_EXEC_TIMEOUT_MS` | `120000` | Per-call budget for the agent's code |
| `E2B_OPENAPI_URL` | e2b infra spec | Override the OpenAPI spec URL the `search` tool loads |
| `E2B_API_KEY` | — | Only used by local tooling/tests; HTTP callers send it as the bearer token |
| `LOG_LEVEL` | `info` | `trace`/`debug`/`info`/`warn`/`error`/`fatal`/`silent` |
| `LOG_FORMAT` | `json` | `json` (structured) or `pretty` (dev) |
| `MCP_DEBUG_ENDPOINT` | `true` | Set `false` to disable `GET /debug/endpoints` |

---

## Observability

- **Structured logs** via [pino](https://getpino.io) to stderr: one line per HTTP request (method, path, status, `responseTime`, `req.id`; 4xx→warn, 5xx→error) plus per-call lifecycle lines carrying the `reqId`, redacted key, duration, and `calledEndpoints` count. Use `LOG_FORMAT=pretty` locally. Credentials are never logged.
- **`GET /debug/endpoints`** — a no-auth JSON listing of every route (method, path, auth, description), the tool names, and a small status block (version, pid, uptime, log level). No secrets; disable with `MCP_DEBUG_ENDPOINT=false`.

  ```bash
  curl -s localhost:3000/debug/endpoints | jq
  ```

---

## Testing

```bash
pnpm test
```

- **`test/server.test.ts`** — the MCP surface via an in-memory client/server pair (tool list, annotations, error shapes). No key.
- **`test/http.test.ts`** — the express app over a real ephemeral port: stateless JSON shape, the bearer-auth gate, non-Bearer rejection, token→handler plumbing, 405s, DNS-rebinding enforcement, and the `/debug/endpoints` manifest. No key.
- **`test/live.test.ts`** — end-to-end against real e2b: spec search, `execute_read` GET plus non-GET rejection, trailing-comment tolerance, error/`SyntaxError` surfacing inside the boundary, the credential/admin guard (including encoded bypasses), an `execute_write` create+delete round-trip, egress denial, and the stdout size cap. Runs only when `E2B_API_KEY` is set.
