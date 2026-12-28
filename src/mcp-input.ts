import { readText } from "./changes.ts";
import { extname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as yaml } from "yaml";
import { parse, type ParseError } from "jsonc-parser";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { McpServerSchema, type HarnessId, type McpServer } from "./types.ts";
import { checkedName } from "./names.ts";
import { isSameNameEnvRef } from "./secrets.ts";

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function jsonc(text: string, path: string): unknown {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`Invalid JSON/JSONC in ${path} (offset ${errors[0]!.offset})`);
  return data;
}

/** Native aliases are normalized before validation. Ignore unrelated client preferences. */
export function normalizeServer(name: string, raw: unknown): McpServer {
  checkedName(name, "MCP");
  const invalid = () =>
    new Error(
      `Invalid MCP "${name}": expected a stdio command or HTTP/SSE URL and matching connection fields`,
    );
  if (!record(raw) || raw.preserveHarnessSettings !== undefined || raw.byHarness !== undefined)
    throw invalid();
  const input: Record<string, unknown> = {};
  for (const key of Object.keys(McpServerSchema.shape)) {
    if (Object.hasOwn(raw, key)) input[key] = raw[key];
  }
  for (const [alias, field] of [
    ["serverUrl", "url"],
    ["http_headers", "headers"],
    ["transport", "type"],
  ] as const) {
    if (raw[alias] === undefined) continue;
    if (input[field] !== undefined && input[field] !== raw[alias]) throw invalid();
    input[field] = raw[alias];
  }
  if (raw.env_vars !== undefined) {
    if (!Array.isArray(raw.env_vars) || (input.env !== undefined && !record(input.env))) throw invalid();
    const env = { ...(input.env ?? {}) } as Record<string, unknown>;
    for (const v of raw.env_vars) {
      if (
        typeof v !== "string" ||
        !/^[A-Za-z_][A-Za-z_0-9]*$/.test(v) ||
        Object.hasOwn(Object.prototype, v)
      )
        throw invalid();
      const explicit = env[v];
      if (Object.hasOwn(env, v) && (typeof explicit !== "string" || !isSameNameEnvRef(v, explicit)))
        throw invalid();
      env[v] = "$" + v;
    }
    if (Object.keys(env).length) input.env = env;
  }
  if (raw.bearer_token_env_var !== undefined) {
    if (
      typeof raw.bearer_token_env_var !== "string" ||
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(raw.bearer_token_env_var) ||
      (input.headers !== undefined && !record(input.headers))
    )
      throw invalid();
    const headers = { ...(input.headers ?? {}) } as Record<string, unknown>;
    const expected = `Bearer \${${raw.bearer_token_env_var}}`;
    const existing = headers.Authorization;
    if (
      existing !== undefined &&
      (typeof existing !== "string" || canonicalReferences(existing) !== expected)
    )
      throw invalid();
    headers.Authorization = expected;
    input.headers = headers;
  }
  const parsed = McpServerSchema.safeParse(input);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

/** A malformed live entry can still be kept locally. Input to be installed
 * always goes through the throwing validator above. */
export function liveDefinition(name: string, raw: unknown) {
  if (raw === undefined) return;
  try {
    return normalizeServer(name, raw);
  } catch {
    return;
  }
}

export function unsupportedTransport(server: McpServer, id: HarnessId) {
  if (server.type === "sse" && (id === "codex" || id === "antigravity")) return "SSE";
}

export function checkSupport(name: string, server: McpServer, id: HarnessId) {
  const transport = unsupportedTransport(server, id);
  if (transport)
    throw new Error(
      `MCP "${name}": ${transport} transport unsupported by ${id}. Select HTTP or another target.`,
    );
}

function canonicalReferences(value: string) {
  // Keep the braces so that ${NAME}suffix stays distinct from $NAMEsuffix.
  return value.replace(
    /(?<![\\$])\$(?:\{(?:env:)?([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (_, braced, plain) => "${" + (braced ?? plain) + "}",
  );
}

/** Connection equality is independent of native defaults, key order and the
 * spelling of environment references. JSON adapters inherit same-name env
 * references from the parent and omit them from the projected document. */
export function canonicalServer(server: McpServer, id?: HarnessId): McpServer {
  const out: McpServer = {};
  if (server.command) out.command = canonicalReferences(server.command);
  if (server.url) out.url = canonicalReferences(server.url);
  if (server.cwd !== undefined) out.cwd = canonicalReferences(server.cwd);
  if (server.args?.length) out.args = server.args.map(canonicalReferences);
  if (server.type === "sse") out.type = "sse";
  for (const key of ["env", "headers"] as const) {
    const entries = Object.entries(server[key] ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(
        ([name, value]) => key !== "env" || !id || id === "codex" || !isSameNameEnvRef(name, value),
      )
      .map(([name, value]) => [name, canonicalReferences(value)]);
    if (entries.length) out[key] = Object.fromEntries(entries);
  }
  return out;
}

export function mcpDifferences(left: McpServer, right: McpServer, id?: HarnessId): string[] {
  const a = canonicalServer(left, id);
  const b = canonicalServer(right, id);
  const fields = Object.keys(McpServerSchema.shape) as (keyof McpServer)[];
  return fields.filter((key) => !isDeepStrictEqual(a[key], b[key]));
}

/** Return raw entries only to the input boundary. A wizard can validate
 * individual choices while the CLI continues to validate the whole batch. */
export async function readMcpEntries(path: string, name?: string): Promise<[string, unknown][]> {
  const text = await readText(path);
  if (text === undefined) throw new Error("MCP input not found: " + path);
  const ext = extname(path).toLowerCase();
  let raw: unknown;
  try {
    raw =
      ext === ".toml"
        ? getStaticTOMLValue(parseTOML(text))
        : [".json", ".jsonc"].includes(ext)
          ? jsonc(text, path)
          : yaml(text);
  } catch {
    throw new Error(`Invalid MCP document: ${path}`);
  }
  if (!record(raw) || ("mcpServers" in raw && "mcp_servers" in raw))
    throw new Error(`Invalid MCP object: ${path}`);
  if (!("mcpServers" in raw || "mcp_servers" in raw)) {
    if (!name) throw new Error("Pass --name for a single MCP definition");
    return [[checkedName(name, "MCP"), raw]];
  }
  const servers = raw.mcpServers ?? raw.mcp_servers;
  if (!record(servers) || !Object.keys(servers).length)
    throw new Error(`Expected MCP definitions in ${path}`);
  if (name && !Object.hasOwn(servers, name)) throw new Error(`MCP "${name}" not found in ${path}`);
  return Object.entries(servers).filter(([key]) => !name || key === name);
}

export async function readMcpInput(path: string, name?: string): Promise<[string, McpServer][]> {
  return (await readMcpEntries(path, name)).map(([key, value]) => [key, normalizeServer(key, value)]);
}
