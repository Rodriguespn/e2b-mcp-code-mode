/**
 * Live sandbox tests — require E2B_API_KEY (in .env or the environment).
 * They exercise the real e2b API through the code-mode tools: searching the
 * OpenAPI spec (network-denied), reading via execute_read (GET only), writing
 * via execute_write, and the read-only / credential / egress guards.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

const E2B_API_KEY = process.env.E2B_API_KEY;

function textOf(res: { content?: unknown }): string {
  return (res.content as Array<{ text: string }>)[0].text;
}

describe.skipIf(!E2B_API_KEY)("live code-mode execution", () => {
  let client: Client;

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    client = new Client({ name: "vitest-live", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
  });

  const call = (name: string, code: string) => client.callTool({ name, arguments: { code } });

  it("search finds e2b API paths in the OpenAPI spec", async () => {
    const res = await call(
      "search",
      "async () => Object.keys(spec.paths).filter(p => p.includes('sandboxes')).slice(0, 5)",
    );
    expect(res.isError).toBeFalsy();
    const paths = JSON.parse(textOf(res)) as string[];
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => p.includes("sandboxes"))).toBe(true);
  });

  it("search returns isError on invalid JS", async () => {
    const res = await call("search", "this is not valid javascript!!!");
    expect(res.isError).toBe(true);
  });

  it("execute_read lists sandboxes via a GET, inside the untrusted boundary", async () => {
    const res = await call(
      "execute_read",
      "async () => { const r = await api.request({ method: 'GET', path: '/sandboxes' }); return { status: r.status, ok: r.ok, count: Array.isArray(r.data) ? r.data.length : null }; }",
    );
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toMatch(/untrusted-data-/);
    expect(text).toContain('"status": 200');
    expect(text).toMatch(/calledEndpoints/);
  });

  it("execute_read rejects a non-GET request", async () => {
    const res = await call(
      "execute_read",
      "async () => { try { await api.request({ method: 'POST', path: '/sandboxes', body: {} }); return 'not blocked'; } catch (e) { return e.message; } }",
    );
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toMatch(/execute_read only allows GET/i);
  });

  it("tolerates agent code ending in a line comment", async () => {
    const res = await call("execute_read", "async () => { return 40 + 2 } // the answer");
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain("42");
  });

  it("captures console.log separately from the result", async () => {
    const res = await call("execute_read", "async () => { console.log('side channel'); return 42; }");
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain("42");
    expect(text).toContain("side channel");
  });

  it("propagates user-code errors as tool errors, inside the boundary", async () => {
    const res = await call("execute_read", "async () => { throw new Error('deliberate test error'); }");
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(/deliberate test error/);
    expect(text).toMatch(/untrusted-data-/);
  });

  it("reports syntax errors with stderr inside the boundary", async () => {
    const res = await call("execute_read", "async () => { return }{ nope");
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(/No result was produced/);
    expect(text).toMatch(/SyntaxError/);
  });

  it("blocks credential endpoints, including encoded spellings", async () => {
    const res = await call(
      "execute_read",
      `async () => {
        const attempts = ['/teams', '/%61pi-keys', '//access-tokens', '/x%2F..%2Fteams', '/TEAMS', '/admin/teams/t/api-keys'];
        const out = [];
        for (const path of attempts) {
          try { await api.request({ method: 'GET', path }); out.push({ path, blocked: false }); }
          catch (e) { out.push({ path, blocked: /Blocked in code mode/.test(e.message) }); }
        }
        return out;
      }`,
    );
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).not.toContain('"blocked": false');
    expect((text.match(/"blocked": true/g) ?? []).length).toBe(6);
  });

  it("execute_write can create and delete a sandbox (lifecycle round-trip)", async () => {
    const res = await call(
      "execute_write",
      `async () => {
        const create = await api.request({ method: 'POST', path: '/sandboxes', body: { templateID: 'base', timeout: 60 } });
        const id = create.data.sandboxID + '-' + create.data.clientID;
        const del = await api.request({ method: 'DELETE', path: '/sandboxes/' + id });
        return { created: create.status, deleted: del.status };
      }`,
    );
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toMatch(/"created":\s*20\d/);
    expect(text).toMatch(/"deleted":\s*20\d/);
  });

  it("egress is denied for non-e2b hosts", async () => {
    const res = await call(
      "execute_read",
      "async () => { try { const r = await fetch('https://example.com', { signal: AbortSignal.timeout(8000) }); return { blocked: false, status: r.status }; } catch (e) { return { blocked: true }; } }",
    );
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('"blocked": true');
  });

  it("caps runaway stdout instead of transferring it", async () => {
    const res = await call(
      "execute_read",
      "async () => { for (let i = 0; i < 200000; i++) console.log('spam ' + i); return 'done'; }",
    );
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain('"done"');
    expect(text.length).toBeLessThan(60_000);
  });
});
