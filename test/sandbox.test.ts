/**
 * Offline unit tests for the credential/admin guard — the security-critical
 * path normalizer + block regex that the api runner injects. No sandbox or
 * API key needed, so these run in every CI.
 */

import { describe, expect, it } from "vitest";
import { BLOCKED_PATH, normalizePath } from "../src/sandbox.js";

const isBlocked = (path: string) => BLOCKED_PATH.test(normalizePath(path));

describe("credential/admin guard", () => {
  it("blocks credential and admin endpoints, including encoded spellings", () => {
    for (const path of [
      "/api-keys",
      "/api-keys/abc",
      "/access-tokens",
      "/teams",
      "/teams/t1/metrics",
      "/admin/teams/t1/api-keys",
      "/admin/teams/t1/api-keys/k1",
      "/%61pi-keys", // percent-encoded /api-keys
      "/TEAMS", // uppercase
      "//access-tokens", // redundant slash
      "/x%2F..%2Fteams", // encoded-slash dot-segment smuggling
      "/api-keys?foo=bar", // query string ignored
    ]) {
      expect(isBlocked(path), path).toBe(true);
    }
  });

  it("allows the legitimate API surface", () => {
    for (const path of [
      "/sandboxes",
      "/v2/sandboxes",
      "/sandboxes/s1/logs",
      "/sandboxes/s1/pause",
      "/templates",
      "/api-keys-lookalike", // segment merely starts with api-keys
      "/health",
    ]) {
      expect(isBlocked(path), path).toBe(false);
    }
  });

  it("normalizePath is idempotent (already at its fixpoint)", () => {
    for (const path of ["/sandboxes", "/teams", "/admin/teams/t1/api-keys"]) {
      const once = normalizePath(path);
      expect(normalizePath(once)).toBe(once);
    }
  });
});
