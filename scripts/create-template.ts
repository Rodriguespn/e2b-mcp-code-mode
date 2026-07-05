/**
 * Optional helper for building a custom e2b template with Node.js and the e2b
 * SDK preinstalled, so the host sandbox skips the runtime `npm install` and
 * cold-starts in ~1s instead of ~15s.
 *
 * e2b templates are built with the CLI, not the SDK. This script scaffolds the
 * template definition and prints the exact commands to run.
 *
 * Usage:
 *   pnpm template               # writes e2b.Dockerfile + prints CLI commands
 *
 * Deriving from a current e2bdev/base keeps the template compatible with
 * secured access (the SDK default since v2) — older public templates like
 * "code-interpreter" are NOT compatible and fail at Sandbox.create.
 */

import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require_ = createRequire(import.meta.url);
const E2B_SDK_VERSION = (require_("e2b/package.json") as { version: string }).version;

const TEMPLATE_NAME = "e2b-code-mode-host";
const DOCKERFILE = "e2b.Dockerfile";

const dockerfile = `FROM e2bdev/base:latest

# Current Node.js LTS — the runner executes \`node runner-<id>.cjs\`.
RUN apt-get update \\
  && apt-get install -y --no-install-recommends curl ca-certificates \\
  && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \\
  && apt-get install -y --no-install-recommends nodejs \\
  && apt-get clean && rm -rf /var/lib/apt/lists/*

# Preinstall the e2b SDK where the runner require()s it from. Pinned to the
# same version the MCP server depends on. Sandboxes run as user "user", so
# the tree must be owned by it.
RUN mkdir -p /home/user/node_modules \\
  && cd /home/user \\
  && npm install --no-audit --no-fund e2b@${E2B_SDK_VERSION} \\
  && chown -R user:user /home/user
`;

writeFileSync(DOCKERFILE, dockerfile);
console.log(`✓ Wrote ${DOCKERFILE}\n`);
console.log("Now build the template with the e2b CLI:\n");
console.log("  pnpm add -g @e2b/cli");
console.log("  export E2B_API_KEY=e2b_...   # or: e2b auth login");
console.log(`  e2b template build -n ${TEMPLATE_NAME} -d ${DOCKERFILE}\n`);
console.log("When the build finishes, point the server at it via .env:\n");
console.log(`  E2B_TEMPLATE=${TEMPLATE_NAME}\n`);
