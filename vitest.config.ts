import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

// Load .env so live tests get E2B_API_KEY without exporting it manually.
function loadEnvFile(path: string): Record<string, string> {
  try {
    return Object.fromEntries(
      readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#") && l.includes("="))
        .map((l) => {
          const idx = l.indexOf("=");
          // Strip surrounding quotes so this parser agrees with
          // process.loadEnvFile() about the same .env file.
          const value = l.slice(idx + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
          return [l.slice(0, idx).trim(), value];
        }),
    );
  } catch {
    return {};
  }
}

export default defineConfig({
  test: {
    // Silence request/lifecycle logs during tests (override by exporting
    // LOG_LEVEL before running vitest).
    env: { LOG_LEVEL: process.env.LOG_LEVEL ?? "silent", ...loadEnvFile(resolve(__dirname, ".env")) },
    // Generous: each live test cold-starts a fresh e2b sandbox.
    testTimeout: 240_000,
    hookTimeout: 60_000,
    // Live tests each spin up real sandboxes; run serially to bound the number
    // of concurrent sandboxes (and stay clear of rate limits).
    fileParallelism: false,
  },
});
