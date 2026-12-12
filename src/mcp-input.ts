import { readText } from "./changes.ts";
import { extname } from "node:path";
import { parse as yaml } from "yaml";
import { parse, type ParseError } from "jsonc-parser";
import { getStaticTOMLValue, parseTOML } from "toml-eslint-parser";
import { McpServerSchema, type HarnessId, type McpServer } from "./types.ts";
import { checkedName } from "./names.ts";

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
      if (Object.hasOwn(env, v) && env[v] !== "$" + v) throw invalid();
      env[v] = "$" + v;
    }
    if (Object.keys(env).length) input.env = env;
  }
  const parsed = McpServerSchema.safeParse(input);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

export function checkSupport(name: string, server: McpServer, id: HarnessId) {
  if (server.type === "sse" && (id === "codex" || id === "antigravity")) {
    throw new Error(`MCP "${name}": SSE transport unsupported by ${id}. Select HTTP or another target.`);
  }
}

export async function readMcpInput(path: string, name?: string): Promise<[string, McpServer][]> {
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
    return [[name, normalizeServer(name, raw)]];
  }
  const servers = raw.mcpServers ?? raw.mcp_servers;
  if (!record(servers) || !Object.keys(servers).length)
    throw new Error(`Expected MCP definitions in ${path}`);
  if (name && !Object.hasOwn(servers, name)) throw new Error(`MCP "${name}" not found in ${path}`);
  return Object.entries(servers)
    .filter(([key]) => !name || key === name)
    .map(([key, value]) => [key, normalizeServer(key, value)]);
}
