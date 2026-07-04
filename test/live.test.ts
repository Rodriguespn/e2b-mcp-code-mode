/**
 * Live sandbox tests — require E2B_API_KEY (in .env or the environment).
 * They exercise the real e2b API: search sandboxes (network-denied), the host
 * sandbox pool (npm install of the SDK), nested sandbox creation from agent
 * code (proving the egress allowlist covers the control plane AND envd
 * domains), and the credential-endpoint guard.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shutdown } from "../src/e2b.js";
import { createServer } from "../src/server.js";

const E2B_API_KEY = process.env.E2B_API_KEY;

function textOf(res: { content?: unknown }): string {
  return (res.content as Array<{ text: string }>)[0].text;
}

describe.skipIf(!E2B_API_KEY)("live sandbox execution", () => {
  let client: Client;

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    client = new Client({ name: "vitest-live", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterAll(async () => {
    await client.close();
    await shutdown(); // kill the pooled host sandbox
  });

  it("search finds the Sandbox class in the SDK typings", async () => {
    const res = await client.callTool({
      name: "e2b_search_sdk",
      arguments: {
        code: "return dts.split('\\n').filter(l => l.includes('declare class Sandbox')).slice(0, 3)",
      },
    });
    expect(res.isError).toBeFalsy();
    const lines = JSON.parse(textOf(res)) as string[];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toContain("Sandbox");
  });

  it("search returns isError on invalid JS", async () => {
    const res = await client.callTool({
      name: "e2b_search_sdk",
      arguments: { code: "this is not valid javascript!!!" },
    });
    expect(res.isError).toBe(true);
  });

  it("execute runs plain JS and captures console.log separately", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: { code: "console.log('side channel'); return { sum: 1 + 1 }" },
    });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toMatch(/untrusted-data-/);
    expect(text).toContain('"sum": 2');
    expect(text).toContain("side channel");
  });

  it("execute tolerates code ending in a line comment", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: { code: "return 40 + 2 // the answer" },
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain("42");
  });

  it("execute propagates user-code errors as tool errors, inside the boundary", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: { code: "throw new Error('deliberate test error')" },
    });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(/deliberate test error/);
    expect(text).toMatch(/untrusted-data-/);
  });

  it("execute reports syntax errors with stderr inside the boundary", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: { code: "return }{ nope" },
    });
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(/No result was produced/);
    expect(text).toMatch(/untrusted-data-/);
    expect(text).toMatch(/SyntaxError/); // stderr carries the diagnosis
  });

  it("execute can create a nested sandbox, run a command in it, and report it", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: {
        code: `
          const sbx = await Sandbox.create('base', { timeoutMs: 60_000 })
          try {
            const r = await sbx.commands.run('echo hello-from-nested && node --version')
            return { output: r.stdout.trim() }
          } finally {
            await sbx.kill()
          }
        `,
      },
    });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain("hello-from-nested");
    // The Sandbox.create patch must report the nested sandbox's id.
    expect(text).toMatch(/"sandboxesCreated":\s*\[\s*"\w+/);
  });

  it("execute handles CommandExitError from non-zero exits in nested sandboxes", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: {
        code: `
          const sbx = await Sandbox.create('base', { timeoutMs: 60_000 })
          try {
            await sbx.commands.run('exit 3')
            return 'did not throw'
          } catch (err) {
            if (err instanceof e2b.CommandExitError) return { caught: true, exitCode: err.exitCode }
            throw err
          } finally {
            await sbx.kill()
          }
        `,
      },
    });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain('"caught": true');
    expect(text).toContain('"exitCode": 3');
  });

  it("blocks credential-minting/revealing e2b API endpoints, including encoded spellings", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: {
        code: `
          const attempts = [
            'https://api.e2b.dev/teams',
            'https://api.e2b.dev/%61pi-keys',        // percent-encoded /api-keys
            'https://api.e2b.dev./TEAMS',            // trailing-dot FQDN + case
            'https://api.e2b.dev//access-tokens',    // redundant slash
            'https://api.e2b.dev/x%2F..%2Fteams',    // encoded-slash dot-segment smuggling
          ]
          const results = []
          for (const url of attempts) {
            try {
              await fetch(url, { headers: { 'X-API-KEY': process.env.E2B_API_KEY } })
              results.push({ url, blocked: false })
            } catch (err) {
              results.push({ url, blocked: /Blocked in code mode/.test(String(err && err.message)) })
            }
          }
          return results
        `,
      },
    });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).not.toContain('"blocked": false');
    expect((text.match(/"blocked": true/g) ?? []).length).toBe(5);
  });

  it("host sandbox egress is denied for non-allowlisted hosts", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: {
        code: `
          try {
            const r = await fetch('https://example.com', { signal: AbortSignal.timeout(8000) })
            return { blocked: false, status: r.status }
          } catch (err) {
            return { blocked: true, error: String(err) }
          }
        `,
      },
    });
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('"blocked": true');
  });

  it("caps runaway stdout instead of transferring it", async () => {
    const res = await client.callTool({
      name: "e2b_execute_code",
      arguments: {
        code: "for (let i = 0; i < 200000; i++) console.log('spam line ' + i); return 'done'",
      },
    });
    expect(res.isError).toBeFalsy();
    const text = textOf(res);
    expect(text).toContain('"done"');
    // stdout present but bounded (20k transferred, 10k after server truncation)
    expect(text.length).toBeLessThan(60_000);
  });
});
