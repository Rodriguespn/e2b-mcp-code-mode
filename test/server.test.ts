/**
 * Protocol tests — no e2b API key required. Client and server are linked
 * in-memory, so these validate the MCP surface without any network.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";

type ToolInfo = { name: string; annotations?: Record<string, unknown> };

describe("MCP protocol", () => {
  let client: Client;

  beforeEach(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer();
    client = new Client({ name: "vitest", version: "1.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterEach(async () => {
    await client.close();
  });

  it("initialize returns serverInfo", () => {
    expect(client.getServerVersion()?.name).toBe("e2b-mcp-code-mode");
  });

  it("tools/list returns exactly search, execute_read, execute_write", async () => {
    const { tools } = await client.listTools();
    expect((tools as ToolInfo[]).map((t) => t.name).sort()).toEqual([
      "execute_read",
      "execute_write",
      "search",
    ]);
  });

  it("search and execute_read are annotated read-only", async () => {
    const { tools } = await client.listTools();
    const byName = (n: string) => (tools as ToolInfo[]).find((t) => t.name === n);
    expect(byName("search")?.annotations?.readOnlyHint).toBe(true);
    expect(byName("execute_read")?.annotations?.readOnlyHint).toBe(true);
    expect(byName("execute_read")?.annotations?.destructiveHint).toBe(false);
  });

  it("execute_write is annotated destructive", async () => {
    const { tools } = await client.listTools();
    const tool = (tools as ToolInfo[]).find((t) => t.name === "execute_write");
    expect(tool?.annotations?.destructiveHint).toBe(true);
    expect(tool?.annotations?.readOnlyHint).toBe(false);
  });

  it.skipIf(process.env.E2B_API_KEY)(
    "execute without any API key returns a clear tool error",
    async () => {
      const res = await client.callTool({
        name: "execute_read",
        arguments: { code: "async () => 1" },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      expect(text).toMatch(/No e2b API key/);
    },
  );
});
