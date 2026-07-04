# Token efficiency: e2b SDK vs OpenAPI + raw HTTP (code mode)

**Question.** This server runs agent code that drives the **e2b SDK** inside a
sandbox. Would it be more token-efficient to instead have the agent **search the
e2b OpenAPI spec and make raw HTTP requests** through the same `search`/`execute`
code-mode tools?

**Short answer.** No — keep the SDK. For the operations e2b actually exists for
(running commands and file I/O inside a sandbox) the raw-HTTP-over-OpenAPI
approach **cannot do the task at all**, because those go through a per-sandbox
protocol the OpenAPI spec doesn't describe. For the lifecycle operations both
*can* do, the SDK is **1.7×–3.5× cheaper** in per-task tokens. The one apparent
win for raw HTTP is a task it silently failed to accomplish.

---

## Method

- Ran the server locally (stateless HTTP, `node dist/index.js` on :3000) and
  drove it over the real MCP protocol with a bearer token.
- Harness: [`scripts/measure-tokens.mjs`](./scripts/measure-tokens.mjs). Every
  request/response is a real round-trip against live e2b sandboxes.
- Token counts via `gpt-tokenizer` (o200k_base) as a **proxy** for Claude
  tokens: absolute numbers are ±10–20%, but the **A-vs-B ratios** (the actual
  question) are robust to the tokenizer choice.
- Both approaches use the *same* code-mode harness. The only variables are the
  **search corpus** (SDK `.d.ts` vs OpenAPI YAML) and the **execute code** (SDK
  calls vs raw `fetch`). Search slices were hand-optimal for **both** sides, so
  the comparison is like-for-like and generous to raw HTTP.

Measured token cost per task = `search result read` + `code written` +
`execute result read`. (The 936-token tool schema and any npm-install cost are
one-time and identical/irrelevant to the per-task comparison.)

---

## Results

### Per-task token usage (live measurements)

| Scenario | Approach | search result | code | exec result | **total** | B/A |
|---|---|--:|--:|--:|--:|--:|
| **S1** list running sandboxes | A: SDK | 162 | 35 | 147 | **344** | |
| | B: raw HTTP | 312 | 92 | 170 | **574** | **1.67×** |
| **S2** create + set-timeout + kill | A: SDK | 114 | 57 | 131 | **302** | |
| | B: raw HTTP | 590 | 266 | 190 | **1046** | **3.46×** |
| **S3** create + **run a command** + kill | A: SDK | 145 | 64 | 128 | **337** | |
| | B: raw HTTP | — | — | — | **not achievable** | ∞ |

> S3-B is not in the table as a number because **the e2b management OpenAPI spec
> has no endpoint for running a command in a sandbox.** A naive raw-HTTP total
> would look tiny (~96 tokens) only because it never did the work.

### Why S3 (the common case) can't be done with raw HTTP

The management API (`api.e2b.dev`, the OpenAPI spec) covers sandbox
**lifecycle** only:

```
/sandboxes (list/create)   /sandboxes/{id} (get/kill)   /sandboxes/{id}/timeout
/sandboxes/{id}/pause|resume|connect|network|snapshots|logs|metrics
/templates/*  /teams/*  /volumes/*  /api-keys/*  /access-tokens/*
```

There is **no** `run command`, `read file`, or `write file` path. Grepping the
spec for command execution finds only *template build* steps. Running commands
and moving files inside a running sandbox go through the sandbox's own **`envd`
service** (a Connect-RPC protocol on the sandbox's `*.e2b.app` domain) — which
is **not in the OpenAPI spec at all**. The SDK implements that client for you;
raw HTTP would mean reverse-engineering and reimplementing it.

Since "execute code / manipulate files in an isolated VM" *is* the entire point
of e2b, the raw-HTTP approach fails at the majority of real tasks.

### Corpus sizes (if an agent naively dumped the whole thing)

| Corpus | chars | ≈ tokens |
|---|--:|--:|
| SDK `.d.ts` | 316,663 | 68,277 |
| OpenAPI spec | 109,215 | 23,663 |

The OpenAPI spec is ~2.9× smaller. **But this rarely matters in code mode** — the
agent never dumps the corpus; it writes code to slice it. In the measurements
above the *search results* the model actually reads are comparable in size, and
the `.d.ts` is often tighter per lookup because the signature, option types, and
JSDoc live together in one slice (e.g. S2 search: SDK 114 vs OpenAPI 590 tokens,
because the OpenAPI needs two schema sections stitched together).

### Result-verbosity tax (naive `return` of the whole response)

For `list sandboxes` returning everything: raw HTTP = 268 tok vs SDK = 237 tok
(**1.13×**). Modest — the SDK's `SandboxInfo` isn't much leaner than the raw
JSON. Result verbosity is a minor factor; code and discovery cost dominate.

---

## Why the SDK wins on tokens (where both work)

1. **Terser code.** `await Sandbox.create('base', { timeoutMs: 60_000 })` vs a
   `fetch` with method, `X-API-KEY` header, `Content-Type`, JSON body, and an
   `if (!res.ok) throw` guard — *per call*.
2. **Multi-step compounds.** Each extra lifecycle step adds one full `fetch`
   boilerplate block for raw HTTP but ~one line for the SDK, so the gap widens
   with task complexity (S1 1.67× → S2 3.46×).
3. **Discovery is colocated.** One `.d.ts` slice gives signature + option type +
   docs; the OpenAPI often needs the path section *and* referenced schemas.
4. **Correctness overhead.** Raw HTTP pushes status checks, ID assembly
   (`sandboxID-clientID`), and error handling into agent-written code — more
   tokens *and* more ways to get it wrong.

## Where raw HTTP is genuinely competitive

- **Pure lifecycle automation** (list/create/pause/kill/timeout, template and
  team management) — all in the spec, and only ~1.7–3.5× heavier. Viable if you
  *only* ever manage lifecycle and never touch sandbox internals.
- **Smaller worst-case corpus** if you ever did need to load a lot of it at once.
- **No SDK install** in the sandbox (this server pays a one-time ~10–15 s
  npm-install per host — a latency cost, not a token cost).

---

## Recommendation

**Keep the SDK-in-sandbox design.** It is strictly more capable (commands + files
are impossible over the management spec) and 1.7–3.5× more token-efficient on the
lifecycle tasks both can do. The OpenAPI+raw-HTTP alternative would only make
sense for a *lifecycle-only* control-plane tool that never runs code inside
sandboxes — which is not what this server is for.

A reasonable **hybrid**, if desired later: keep the SDK for
commands/files/lifecycle, and let agents drop to raw `fetch` (already available
in `execute`) for the handful of management endpoints the SDK doesn't wrap. The
credential guard already governs that path, and `calledEndpoints` reports it.

---

### Reproduce

```bash
npm run build
echo "E2B_API_KEY=e2b_..." > .env
PORT=3000 node dist/index.js &            # start server
export E2B_API_KEY=e2b_...
node scripts/measure-tokens.mjs           # prints the tables above
```

*Measured 2026-07-04 against e2b SDK 2.31.0 / API `api.e2b.dev`, envd 0.6.6.
Token proxy: gpt-tokenizer o200k_base. Verified: the server's SIGTERM handler
killed the pooled host sandbox on shutdown (0 sandboxes leaked).*
