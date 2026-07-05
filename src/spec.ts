/**
 * Loads the e2b OpenAPI spec and prepares it for the `search` tool — mirroring
 * Cloudflare's Code Mode: fetch once, resolve `$ref`s inline, slim each
 * operation to what an agent needs to build a request, and cache it.
 *
 * The slimmed spec is embedded into the search sandbox as a plain object, so it
 * must stay JSON-serializable — `$ref` resolution is therefore circular-safe
 * (cycles become `{ $circular: <ref> }`) rather than producing live cyclic refs.
 */

import { parse as parseYaml } from "yaml";

const DEFAULT_SPEC_URL =
  "https://raw.githubusercontent.com/e2b-dev/infra/main/spec/openapi.yml";
const TTL_MS = 60 * 60 * 1000;
const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** The slice of an OpenAPI operation the search tool exposes. */
export interface OperationInfo {
  summary?: string;
  description?: string;
  deprecated?: boolean;
  tags?: string[];
  parameters?: unknown[];
  requestBody?: unknown;
  responses?: unknown;
}
type Paths = Record<string, Partial<Record<(typeof HTTP_METHODS)[number], OperationInfo>>>;

export interface ProcessedSpec {
  /** The slimmed spec as a JSON string, ready to embed in the search sandbox. */
  json: string;
  /** Product names (top-level path segments) for the tool description. */
  products: string[];
}

/** TypeScript shape of the `spec` object the search sandbox receives. */
export const SPEC_TYPES = `
interface OperationInfo {
  summary?: string;
  description?: string;
  deprecated?: boolean;
  tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: unknown; description?: string }>;
  requestBody?: { required?: boolean; content?: Record<string, { schema?: unknown }> };
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: unknown }> }>;
}
declare const spec: { paths: Record<string, Record<string, OperationInfo>> };
`.trim();

function specUrl(): string {
  return process.env.E2B_OPENAPI_URL ?? DEFAULT_SPEC_URL;
}

/** Resolve `$ref`s inline; cycles collapse to `{ $circular }` so the result stays serializable. */
function resolveRefs(node: unknown, root: Record<string, unknown>, seen: Set<string>): unknown {
  if (Array.isArray(node)) return node.map((n) => resolveRefs(n, root, seen));
  if (node === null || typeof node !== "object") return node;

  const record = node as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    const ref = record.$ref;
    if (seen.has(ref)) return { $circular: ref };
    const target = ref.replace(/^#\//, "").split("/").reduce<unknown>(
      (acc, key) => (acc as Record<string, unknown> | undefined)?.[key],
      root,
    );
    return resolveRefs(target, root, new Set(seen).add(ref));
  }

  return Object.fromEntries(
    Object.entries(record).map(([k, v]) => [k, resolveRefs(v, root, seen)]),
  );
}

function slimOperation(op: Record<string, unknown>): OperationInfo {
  return {
    summary: op.summary as string | undefined,
    description: op.description as string | undefined,
    deprecated: op.deprecated as boolean | undefined,
    tags: op.tags as string[] | undefined,
    parameters: op.parameters as unknown[] | undefined,
    requestBody: op.requestBody,
    responses: op.responses,
  };
}

function processSpec(raw: Record<string, unknown>): ProcessedSpec {
  const rawPaths = (raw.paths ?? {}) as Record<string, Record<string, unknown>>;
  const paths: Paths = {};
  const products = new Set<string>();

  for (const [path, item] of Object.entries(rawPaths)) {
    const methods: Paths[string] = {};
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (op && typeof op === "object") {
        methods[method] = slimOperation(
          resolveRefs(op, raw, new Set()) as Record<string, unknown>,
        );
      }
    }
    if (Object.keys(methods).length === 0) continue;
    paths[path] = methods;
    const segment = path.split("/").find((s) => s && !s.startsWith("{"));
    if (segment) products.add(segment);
  }

  return { json: JSON.stringify({ paths }), products: [...products].sort() };
}

let cache: { at: number; spec: ProcessedSpec } | undefined;

/** Fetch, process, and cache the e2b OpenAPI spec (TTL-refreshed). */
export async function getSpec(): Promise<ProcessedSpec> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.spec;

  const res = await fetch(specUrl(), { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Failed to fetch e2b OpenAPI spec: HTTP ${res.status}`);
  const raw = parseYaml(await res.text()) as Record<string, unknown>;

  const spec = processSpec(raw);
  cache = { at: Date.now(), spec };
  return spec;
}
