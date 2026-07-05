/**
 * Streamable HTTP transport, stateless JSON mode (the mcp-builder recommended
 * shape for remote servers): no session IDs, no SSE — every POST /mcp gets a
 * fresh server + transport pair and a plain application/json response, so the
 * server scales horizontally with zero shared protocol state. (The host
 * sandbox pool is a per-process performance cache, not protocol state — a
 * request landing on a cold process just pays one sandbox cold start.)
 *
 * Auth: a bearer token — the caller's e2b API key — is REQUIRED on /mcp.
 * There is deliberately no fallback to a server-side key for HTTP callers:
 * an unauthenticated reachable /mcp would otherwise be remote code execution
 * billed to the operator.
 *
 * Observability: pino-http logs every request; lifecycle events are logged in
 * src/e2b.ts and src/server.ts; GET /debug/endpoints lists the live routes.
 */

import { createRequire } from "node:module";
import type { NextFunction, Request, Response } from "express";
import express from "express";
import { pinoHttp } from "pino-http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { log } from "./log.js";
import { createServer, TOOL_NAMES } from "./server.js";

const require_ = createRequire(import.meta.url);
const SERVER_VERSION = (require_("../package.json") as { version: string }).version;

export interface AppOptions {
  /**
   * Host-header allowlist (DNS-rebinding protection). Provide it when binding
   * to loopback; omit behind a reverse proxy that already pins Host. Enforced
   * here in middleware — the Node StreamableHTTPServerTransport does NOT
   * implement the allowedHosts option (only the web-standard variant does).
   */
  allowedHosts?: string[];
  /** Origin allowlist. An absent Origin header (non-browser clients) passes. */
  allowedOrigins?: string[];
}

interface EndpointDoc {
  method: string;
  path: string;
  auth: string;
  description: string;
}

const debugEndpointEnabled = () => process.env.MCP_DEBUG_ENDPOINT !== "false";

/** Describe the live routes for the debug endpoint. */
function endpointManifest(): EndpointDoc[] {
  const docs: EndpointDoc[] = [
    { method: "GET", path: "/healthz", auth: "none", description: "Liveness/readiness probe." },
    { method: "POST", path: "/mcp", auth: "bearer (e2b API key)", description: "MCP JSON-RPC (Streamable HTTP, stateless JSON)." },
    { method: "GET", path: "/mcp", auth: "none", description: "405 — no SSE stream in stateless mode." },
    { method: "DELETE", path: "/mcp", auth: "none", description: "405 — no sessions in stateless mode." },
  ];
  if (debugEndpointEnabled()) {
    docs.push({ method: "GET", path: "/debug/endpoints", auth: "none", description: "This listing of available endpoints." });
  }
  return docs;
}

export function createApp(options: AppOptions = {}): express.Express {
  const app = express();

  // Request logging (pino-http): one line per request with method/url/status/
  // responseTime and a generated req.id. Health checks are noisy — skip them.
  app.use(
    pinoHttp({
      logger: log,
      autoLogging: { ignore: (req) => req.url === "/healthz" },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info",
    }),
  );

  // Agent-written code arrives as a JSON string field; give it headroom.
  app.use(express.json({ limit: "1mb" }));

  if (options.allowedHosts || options.allowedOrigins) {
    app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
      const host = req.headers.host;
      if (options.allowedHosts && (!host || !options.allowedHosts.includes(host))) {
        res.status(403).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: `Invalid Host header: ${host ?? "(none)"}` },
          id: null,
        });
        return;
      }
      const origin = req.headers.origin;
      if (origin && options.allowedOrigins && !options.allowedOrigins.includes(origin)) {
        res.status(403).json({
          jsonrpc: "2.0",
          error: { code: -32000, message: `Invalid Origin header: ${origin}` },
          id: null,
        });
        return;
      }
      next();
    });
  }

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, name: "e2b-mcp-code-mode" });
  });

  // Debug endpoint: enumerate the server's available routes plus a small status
  // block. No secrets. Disable with MCP_DEBUG_ENDPOINT=false.
  if (debugEndpointEnabled()) {
    app.get("/debug/endpoints", (_req: Request, res: Response) => {
      res.json({
        server: {
          name: "e2b-mcp-code-mode",
          version: SERVER_VERSION,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          logLevel: log.level,
        },
        auth: { mode: "apikey" },
        mcpTools: TOOL_NAMES,
        endpoints: endpointManifest(),
      });
    });
  }

  app.post("/mcp", async (req: Request, res: Response) => {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    const token = match?.[1]?.trim();
    if (!token) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer realm="e2b-mcp-code-mode"')
        .json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message:
              "Authentication required: send your e2b API key as `Authorization: Bearer e2b_...` (https://e2b.dev/dashboard?tab=keys).",
          },
          id: null,
        });
      return;
    }
    // The SDK transport picks AuthInfo up from req.auth and exposes it to tool
    // handlers as authInfo. Thread pino-http's request id through so tool-level
    // logs can be correlated with the HTTP request line.
    (req as Request & { auth?: AuthInfo }).auth = {
      token,
      clientId: "",
      scopes: [],
      extra: { reqId: (req as Request & { id?: string }).id },
    };

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless — no sessions issued or validated
      enableJsonResponse: true, // plain JSON responses instead of SSE
    });
    res.on("close", () => void transport.close());

    const server = createServer();
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // Stateless mode: no SSE stream to GET, no session to DELETE.
  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").end();
  });
  app.delete("/mcp", (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").end();
  });

  return app;
}
