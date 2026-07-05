---
name: e2b-docs
description: "Use when doing ANY task involving e2b (e2b.dev) sandboxes. Triggers: creating or running code-execution environments; executing untrusted or agent/LLM-generated code; isolated sandboxes, code interpreters, throwaway cloud VMs; the e2b SDK (`e2b`, `@e2b/code-interpreter`) or `@e2b/cli`; sandbox lifecycle, commands, filesystem, templates, network/firewall, or running e2b in Deno / edge / serverless runtimes. This skill keeps its source of truth in the live e2b docs rather than inlining steps — reach for it whenever e2b comes up, even if the user doesn't name it."
metadata:
  author: e2b
  version: "0.1.0"
---

# e2b

e2b runs code in isolated Firecracker microVMs. You drive it from a thin SDK/CLI:
create a sandbox, run shell commands or code, read/write files, restrict the
network, and tear it down. It's the standard tool for executing untrusted or
agent-generated code and building code interpreters.

## Core Principles

**1. e2b changes frequently — verify against the current docs before implementing.**
Do not rely on training data for e2b APIs. Method names, option names, defaults
(e.g. `secure`, `timeoutMs`, template behavior), and CLI commands change between
SDK versions. Look up the relevant topic using the documentation access methods
below *before* writing non-trivial code, and note the SDK version you're targeting.

**2. Verify your work.**
After creating a sandbox or a template, run something inside it (e.g. a trivial
`echo` / `node --version` command) to confirm it booted and behaves as expected.
A change without verification is incomplete.

**3. Recover from errors, don't loop.**
If an approach fails 2-3 times, stop and reconsider — read the actual error, check
the docs, and confirm your assumptions (template contents, network rules, API key).
Retrying the same `create()` won't fix a template or auth problem.

**4. Always clean up — there is no auto-dispose.**
e2b has no `await using` equivalent. Wrap work in `try/finally` and call
`sandbox.kill()`, otherwise you leak running VMs and keep getting billed until the
`timeoutMs` elapses. Keep `timeoutMs` modest for short tasks; extend it deliberately
with `setTimeout` when needed.

## Accessing e2b Documentation

Before implementing any e2b feature, find the relevant documentation. Use these
methods in priority order:

1. **Fetch the docs index** → `https://e2b.dev/docs/llms.txt` (a lightweight list of
   every page). Scan it for the topic you need, then open the linked page.
2. **Fetch any docs page as markdown** by appending `.md` to its path — e.g.
   `https://e2b.dev/docs/quickstart.md`, `https://e2b.dev/docs/sandbox.md`.
3. **Web search** for e2b-specific topics when you don't know which page to read.

Key jump-off points (fetch the `.md` for current details — don't quote from memory):

- **Getting started / API key** → `https://e2b.dev/docs/quickstart.md`,
  dashboard keys at `https://e2b.dev/dashboard?tab=keys`
- **Sandbox lifecycle, commands, filesystem** → `https://e2b.dev/docs/sandbox.md`
- **Network / firewall (allow/deny egress)** → `https://e2b.dev/docs/sandbox/internet-access.md`
- **Templates (custom warm-start images)** → `https://e2b.dev/docs/template/defining-template.md`
- **CLI** → `https://e2b.dev/docs/cli` (and `e2b <command> --help`)
- **API reference** → `https://e2b.dev/docs/api-reference/…`
- **GitHub** → `https://github.com/e2b-dev/E2B` (SDK + CLI),
  `https://github.com/e2b-dev/infra` (self-hosting)

## Authentication & Setup

e2b uses a single `E2B_API_KEY`. Get it from the dashboard, store it in the project
`.env` (and your secret manager for deploys); the SDK reads it from the environment
automatically. Install the SDK (`e2b`, or `@e2b/code-interpreter` if you need the
stateful `runCode()` REPL) and the CLI (`@e2b/cli`) per the quickstart. For exact,
current install/auth commands, read `https://e2b.dev/docs/quickstart.md` — don't
guess flags.

> Note: the older, separate `E2B_ACCESS_TOKEN` is deprecated (superseded by
> `E2B_API_KEY` for both SDK and CLI). If a user hits access-token errors, have them
> upgrade the CLI and switch to `E2B_API_KEY`.

## e2b CLI

Discover commands via `--help` — never guess; the structure changes between versions.

```bash
e2b --help                    # top-level commands
e2b <group> --help            # e.g. e2b template --help, e2b sandbox --help
```

Common groups: `auth` (login/logout), `template` (init/build/list — build custom
images), `sandbox` (list/kill/connect). See `https://e2b.dev/docs/cli`.

## Known gotchas

These cost real debugging time and aren't front-and-center in the docs. Confirm the
current behavior against the docs, but keep them in mind:

- **`commands.run` throws on a non-zero exit code** (it raises `CommandExitError`,
  which carries `.exitCode`/`.stdout`/`.stderr`) — it does not hand you a result to
  inspect for failure. If a command can exit non-zero on purpose and you still want
  its output, catch `CommandExitError` or run it with `background: true` and inspect
  the handle.

- **The template must contain the runtime your commands need, and be compatible with
  secured access.** Recent SDKs default to `secure: true`, which requires a template
  built with a current `envd`. Some older public templates fail to create under
  secure mode (`400: Template is not compatible with secured access`). Don't reach
  for a heavier template just to get a language runtime, and don't disable `secure`
  to work around it — pick or build a compatible template. Check the docs and
  `e2b template list`.

- **Egress restriction is a create-time firewall, not a Docker/iptables chore.** Use
  the SDK's network options (deny-all, or deny-all + an allowlist of hosts/CIDRs).
  Domain filtering works on HTTP:80 (Host) and TLS:443 (SNI); other ports fall back
  to CIDR. A *blocked* TCP connection can still look "connected" from inside the
  sandbox — verify blocking at the application layer (HTTP/TLS response), not by
  whether the socket opened. See the internet-access doc for exact option names.

- **Running e2b in Deno / edge / serverless runtimes:** importing the SDK via a bare
  `npm:` specifier can fail at load time (a CJS entry that `require()`s an ESM-only
  dependency — e.g. `Expected to resolve main module, got Import instead`). It
  type-checks but fails at runtime. Importing the SDK through an ESM-bundling CDN
  (e.g. `https://esm.sh/e2b@<version>`, version pinned) resolves it. In edge runtimes
  also pass the API key explicitly (read it from the runtime's env accessor) since
  the SDK's env auto-read may not fire.

## Limits, pricing, self-hosting

Tiers, session length, concurrency, and per-second billing change over time — read
`https://e2b.dev/pricing` and `https://e2b.dev/docs` rather than quoting figures.
e2b is open source and self-hostable (`github.com/e2b-dev/infra`) if the managed
cloud isn't an option.
