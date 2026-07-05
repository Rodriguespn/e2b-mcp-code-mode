/**
 * Streamable HTTP transport tests — no e2b API key required. The express app
 * listens on an ephemeral port and is exercised with plain fetch, validating
 * the stateless-JSON protocol shape and the bearer-auth gate end to end.
 */

import { request } from "node:http";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/http.js";

let server: Server;
let baseUrl: string;

const FAKE_KEY = "e2b_fake_key_for_protocol_tests";

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${FAKE_KEY}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function initializeBody() {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "vitest-http", version: "1.0" },
    },
  };
}

beforeAll(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address === "string" || !address) throw new Error("no address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(() => {
  server.close();
});

describe("streamable HTTP transport", () => {
  it("initialize returns serverInfo as plain JSON", async () => {
    const res = await post(initializeBody());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    const json = (await res.json()) as {
      result: { serverInfo: { name: string } };
    };
    expect(json.result.serverInfo.name).toBe("e2b-mcp-code-mode");
  });

  it("does not issue session ids (stateless mode)", async () => {
    const res = await post(initializeBody());
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("tools/list works without prior initialize (stateless)", async () => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
    expect(json.result.tools.map((t) => t.name).sort()).toEqual([
      "execute_read",
      "execute_write",
      "search",
    ]);
  });

  it("returns 401 with WWW-Authenticate when Authorization is missing", async () => {
    const res = await post(initializeBody(), { Authorization: "" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toMatch(/Authorization: Bearer/);
  });

  it("returns 401 on a non-Bearer Authorization scheme", async () => {
    const res = await post(initializeBody(), { Authorization: "Basic dXNlcjpwdw==" });
    expect(res.status).toBe(401);
  });

  it("the bearer token reaches tool handlers as the API key", async () => {
    // A fake key must fail INSIDE the tool (e2b auth error) — not with the
    // missing-key message — proving the req.auth → authInfo plumbing works.
    const res = await post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "execute_read", arguments: { code: "async () => 1" } },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(json.result.isError).toBe(true);
    expect(json.result.content[0].text).not.toMatch(/No e2b API key/);
  });

  it("returns 405 on GET /mcp", async () => {
    const res = await fetch(`${baseUrl}/mcp`);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("returns 405 on DELETE /mcp", async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    expect(res.status).toBe(405);
  });

  it("healthz responds without auth", async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
  });

  it("debug endpoint lists available routes", async () => {
    const res = await fetch(`${baseUrl}/debug/endpoints`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      server: { name: string; version: string };
      auth: { mode: string };
      mcpTools: string[];
      endpoints: Array<{ method: string; path: string; auth: string }>;
    };
    expect(json.server.name).toBe("e2b-mcp-code-mode");
    expect(json.auth.mode).toBe("apikey");
    expect(json.mcpTools.sort()).toEqual(["execute_read", "execute_write", "search"]);
    const routes = json.endpoints.map((e) => `${e.method} ${e.path}`);
    expect(routes).toContain("POST /mcp");
    expect(routes).toContain("GET /healthz");
    expect(routes).toContain("GET /debug/endpoints");
    expect(json.endpoints.find((e) => e.method === "POST" && e.path === "/mcp")?.auth).toMatch(
      /e2b API key/i,
    );
  });
});

describe("DNS-rebinding protection", () => {
  let guarded: Server;
  let guardedUrl: string;

  beforeAll(async () => {
    const app = createApp({
      allowedHosts: ["allowed.example"],
      allowedOrigins: ["http://allowed.example"],
    });
    await new Promise<void>((resolve) => {
      guarded = app.listen(0, "127.0.0.1", resolve);
    });
    const address = guarded.address();
    if (typeof address === "string" || !address) throw new Error("no address");
    guardedUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(() => {
    guarded.close();
  });

  // fetch() won't let us forge Host, so drive node:http directly.
  function rawPost(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const { port } = new URL(guardedUrl);
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${FAKE_KEY}`,
            ...headers,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    });
  }

  it("rejects a non-allowlisted Host header with 403", async () => {
    expect(await rawPost({ Host: "evil.rebind.example" })).toBe(403);
  });

  it("accepts the allowlisted Host header", async () => {
    expect(await rawPost({ Host: "allowed.example" })).toBe(200);
  });

  it("rejects a non-allowlisted Origin with 403", async () => {
    expect(
      await rawPost({ Host: "allowed.example", Origin: "http://evil.example" }),
    ).toBe(403);
  });

  it("accepts requests without an Origin header (non-browser clients)", async () => {
    expect(await rawPost({ Host: "allowed.example" })).toBe(200);
  });
});
