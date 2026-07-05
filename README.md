# e2b MCP Code Mode

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives an agent **three tools instead of dozens** for driving the [e2b](https://e2b.dev) REST API: the agent writes JavaScript, and that JavaScript runs **inside an e2b sandbox** where it calls the e2b API through a thin `api.request()` HTTP client — composing whole workflows (loop, filter, chain calls) in one shot instead of round-tripping one typed tool per API operation.

This mirrors Cloudflare's **[Code Mode](https://blog.cloudflare.com/code-mode-mcp/)** pattern: LLMs are better at writing code that calls an API than at emitting a long series of individual tool calls, and keeping intermediate data inside the sandbox keeps it out of the model's context. The agent discovers endpoints by querying the e2b OpenAPI `spec` (the `search` tool), then calls them with `api.request()` — split into `execute_read` (GET only) and `execute_write` (state-changing).

---

## Quickstart

### 1. Prerequisites

- Node.js ≥ 20.12
- [pnpm](https://pnpm.io) (the project uses pnpm; `corepack enable` provides it)
- An e2b API key — get one at <https://e2b.dev/dashboard?tab=keys>

### 2. Install and build

```bash
pnpm install
pnpm build
```

### 3. Run the server

```bash
# Development (no build step):
pnpm dev

# Production (after `pnpm build`):
pnpm start
```

The server starts a **stateless streamable-HTTP** MCP endpoint on `http://127.0.0.1:3000/mcp`. It does **not** need an API key of its own — each request carries the caller's e2b key as a bearer token.

### 4. Connect an MCP client

The key travels as `Authorization: Bearer <e2b-key>`. Example `.mcp.json` (this repo ships one):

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

Put your key in `.env` (copy `.env.example`) so `${E2B_API_KEY}` expands and the test suite can run its live tests:

```bash
cp .env.example .env
# edit .env → E2B_API_KEY=e2b_...
```

### 5. Try it

Call `execute_read` with an async arrow function:

```js
async () => {
  const res = await api.request({ method: 'GET', path: '/sandboxes' })
  return { status: res.status, running: res.data.length }
}
```

You get back e.g. `{ "status": 200, "running": 2 }` — produced by code the agent wrote, run in a sandbox that can reach only the e2b API.

---

## The three tools

Each takes a single `code` string — an **async arrow function that returns a value**. `console.log` output comes back separately as `stdout`.

| Tool | Purpose | In scope | Annotation |
| --- | --- | --- | --- |
| `search` | Query the e2b OpenAPI `spec` (all `$ref`s resolved) to find endpoints. Network-isolated. | `spec` | read-only |
| `execute_read` | Call the e2b API via `api.request()` — **GET only**. | `api` | read-only |
| `execute_write` | Call the e2b API via `api.request()` — any method (POST/PUT/PATCH/DELETE). | `api` | destructive |

Use `search` first to find the path and shape of an endpoint, then call it with `execute_read`/`execute_write`. `api.request({ method, path, query?, body?, contentType?, rawBody? })` returns `{ status, ok, data }`.

---

## Configuration

All optional except the caller's bearer token.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind address (loopback enables DNS-rebinding protection) |
| `E2B_TEMPLATE` | `base` | e2b template sandboxes boot from (needs Node with global `fetch`; secure-mode compatible) |
| `E2B_EXEC_TIMEOUT_MS` | `120000` | Per-call budget for the agent's code |
| `E2B_OPENAPI_URL` | e2b infra spec | Override the OpenAPI spec URL the `search` tool loads |
| `E2B_API_KEY` | — | Only used by local tooling/tests; HTTP callers send it as the bearer token |
| `LOG_LEVEL` | `info` | `trace`/`debug`/`info`/`warn`/`error`/`fatal`/`silent` |
| `LOG_FORMAT` | `json` | `json` (structured) or `pretty` (dev) |
| `MCP_DEBUG_ENDPOINT` | `true` | Set `false` to disable `GET /debug/endpoints` |

## Observability

- **Structured logs** via [pino](https://getpino.io) to stderr: one line per HTTP
  request (method, path, status, `responseTime`, `req.id`; 4xx→warn, 5xx→error)
  plus per-call lifecycle lines — `search`/`execute: completed` with the `reqId`,
  redacted key, duration, and `calledEndpoints` count. Use `LOG_FORMAT=pretty`
  locally, `json` in production. Credentials are never logged (keys are redacted).
- **`GET /debug/endpoints`** — a no-auth JSON listing of every route (method,
  path, auth, description), the MCP tool names, and a small status block
  (version, pid, uptime, log level). No secrets. Disable with
  `MCP_DEBUG_ENDPOINT=false`.

  ```bash
  curl -s localhost:3000/debug/endpoints | jq
  ```

---

## Testing

```bash
pnpm test
```

- **Protocol + HTTP tests** (`test/server.test.ts`, `test/http.test.ts`) need no API key — they link an in-memory client/server and drive the express app.
- **Live tests** (`test/live.test.ts`) run only when `E2B_API_KEY` is set; they exercise real sandboxes end to end.

---

See [IMPLEMENTATION.md](./IMPLEMENTATION.md) for architecture, the security
model, and the e2b-specific gotchas that shaped the design.
