#!/usr/bin/env node
/**
 * Entry point: a stateless streamable HTTP MCP server on PORT (default 3000),
 * bound to 127.0.0.1 unless HOST says otherwise. Diagnostics go to stderr.
 */

import { shutdown } from "./e2b.js";
import { createApp } from "./http.js";
import { log } from "./log.js";

// Load .env if present (E2B_TEMPLATE, PORT, ...). Node >= 20.12.
try {
  process.loadEnvFile();
} catch {
  // no .env — fine
}

let exiting = false;
async function exit(code: number): Promise<void> {
  if (exiting) return;
  exiting = true;
  await shutdown(); // kill pooled host sandboxes — e2b has no auto-dispose
  process.exit(code);
}

process.on("SIGINT", () => void exit(0));
process.on("SIGTERM", () => void exit(0));

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST ?? "127.0.0.1";
const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";

// DNS-rebinding protection when serving loopback directly. Behind a reverse
// proxy (non-loopback bind), the proxy is expected to pin the Host header.
const loopbackNames = [
  "127.0.0.1",
  `127.0.0.1:${port}`,
  "localhost",
  `localhost:${port}`,
  "[::1]",
  `[::1]:${port}`,
];
const allowedHosts = isLoopback ? loopbackNames : undefined;
const allowedOrigins = isLoopback ? loopbackNames.map((h) => `http://${h}`) : undefined;

createApp({ allowedHosts, allowedOrigins }).listen(port, host, () => {
  log.info({ url: `http://${host}:${port}/mcp` }, "e2b-mcp-code-mode: streamable HTTP listening");
});
