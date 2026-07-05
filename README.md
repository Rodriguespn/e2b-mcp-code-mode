# e2b MCP Code Mode

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives an agent **two tools instead of dozens** for driving [e2b](https://e2b.dev): the agent writes JavaScript, and that JavaScript runs **inside an e2b sandbox** with the e2b SDK available — so the agent composes whole workflows (create sandboxes, run commands, move files, manage templates) in a single call rather than round-tripping one typed tool per API operation.

This is the **[Code Mode](https://developers.cloudflare.com/agents/tools/codemode/)** pattern: LLMs are better at writing code that calls an API than at emitting a long series of individual tool calls, and keeping intermediate data inside the  sandbox keeps it out of the model's context. Here the twist is that the sandbox we execute in is *itself* an e2b sandbox — e2b is both the tool being driven and the execution substrate.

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

Call `e2b_execute_code` with:

```js
const sbx = await Sandbox.create('base', { timeoutMs: 60_000 })
try {
  const res = await sbx.commands.run('node --version')
  return { node: res.stdout.trim() }
} finally {
  await sbx.kill()
}
```

You get back `{ "node": "v20.9.0" }` — produced by code the agent wrote, run in a sandbox, driving a *second* sandbox.

---

## The two tools

| Tool | Purpose | In scope inside your code |
| --- | --- | --- |
| `e2b_search_sdk` | Explore the e2b SDK's TypeScript API by writing JS against its `.d.ts`. Network-isolated. | `dts` (the SDK declaration file as a string) | | `e2b_execute_code` | Run JS that drives the e2b SDK. | `Sandbox`, `e2b` (full module), `require`, Node built-ins, `E2B_API_KEY` env |

Both take a single `code` string and must `return` a JSON-serializable value. `console.log` output comes back separately as `stdout`. Use `e2b_search_sdk` first when unsure of a method or option name — it reads the exact SDK version `e2b_execute_code` runs against.

---

## Configuration

All optional except the caller's bearer token.

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind address (loopback enables DNS-rebinding protection) |
| `E2B_TEMPLATE` | `base` | e2b template sandboxes boot from (must have Node + npm, be secure-mode compatible) |
| `E2B_EXEC_TIMEOUT_MS` | `120000` | Per-call budget for agent code; the host sandbox TTL clamps above it |
| `E2B_API_KEY` | — | Only used by local tooling/tests; HTTP callers send it as the bearer token |
| `LOG_LEVEL` | `info` | `trace`/`debug`/`info`/`warn`/`error`/`fatal`/`silent` |
| `LOG_FORMAT` | `json` | `json` (structured) or `pretty` (dev) |
| `MCP_DEBUG_ENDPOINT` | `true` | Set `false` to disable `GET /debug/endpoints` |

## Observability

- **Structured logs** via [pino](https://getpino.io) to stderr: one line per HTTP
  request (method, path, status, `responseTime`, `req.id`; 4xx→warn, 5xx→error)
  plus lifecycle events — host-sandbox create/reuse/evict/kill and per-tool
  `invoked`/`completed` lines carrying the `reqId`, redacted key, duration, and
  `sandboxesCreated`/`calledEndpoints` counts. Use `LOG_FORMAT=pretty` locally,
  `json` in production. Credentials are never logged (API keys are redacted).
- **`GET /debug/endpoints`** — a no-auth JSON listing of every route (method,
  path, auth, description), the MCP tool names, and a small status block
  (version, pid, uptime, log level). No secrets. Disable with
  `MCP_DEBUG_ENDPOINT=false`.

  ```bash
  curl -s localhost:3000/debug/endpoints | jq
  ```

### Faster cold starts (optional custom template)

On first use per key, the server `npm install`s the e2b SDK into a reused "host" sandbox (~10–15 s once). To skip it, bake a template with Node + the SDK preinstalled:

```bash
pnpm template   # writes e2b.Dockerfile and prints the CLI commands
```

Then set `E2B_TEMPLATE=e2b-code-mode-host`.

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
