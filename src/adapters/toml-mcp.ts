import { isDeepStrictEqual } from "node:util";
import { parseTOML, getStaticTOMLValue, type AST } from "toml-eslint-parser";
import { readText, writeText } from "../changes.ts";
import { bearerEnvVar, isSameNameEnvRef } from "../secrets.ts";
import type { HarnessId, McpRef, McpServer, OpResult } from "../types.ts";

/** Line range [start, end) of mcp_servers.<name> plus dotted subtables. */
export function findMcpBlock(
  text: string,
  name: string,
): { start: number; end: number; body: string } | null {
  const lines = text.split("\n");
  const header = `[mcp_servers.${name}]`;
  const prefix = `[mcp_servers.${name}.`;

  let startLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === header) {
      startLine = i;
      break;
    }
  }
  // Subtable-only (rare): treat first matching subtable as start
  if (startLine < 0) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.trim().startsWith(prefix)) {
        startLine = i;
        break;
      }
    }
  }
  if (startLine < 0) return null;

  let endLine = lines.length;
  for (let i = startLine + 1; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t.startsWith("[")) continue;
    if (t === header || t.startsWith(prefix)) continue;
    endLine = i;
    break;
  }

  return {
    start: startLine,
    end: endLine,
    body: lines.slice(startLine, endLine).join("\n"),
  };
}

type FieldValue = string | boolean | string[] | Record<string, string>;
type Changes = Map<string, FieldValue | undefined>;

function tomlKey(s: string): string {
  return /^[\w-]+$/.test(s) ? s : JSON.stringify(s);
}

function tomlValue(value: FieldValue): string {
  if (Array.isArray(value))
    return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value).map(
      ([k, v]) => `${tomlKey(k)} = ${JSON.stringify(v)}`,
    );
    return `{ ${entries.join(", ")} }`;
  }
  return JSON.stringify(value);
}

function assignments(path: string[], fields: Changes): string[] {
  const lines: string[] = [];
  for (const [key, value] of fields) {
    if (value !== undefined)
      lines.push(
        `${[...path, key].map(tomlKey).join(".")} = ${tomlValue(value)}`,
      );
  }
  return lines;
}

function startsWithPath(
  path: readonly (number | string)[],
  prefix: readonly string[],
): boolean {
  return prefix.every((key, i) => path[i] === key);
}

// An inline table is self-contained in TOML. Keep the original spelling and
// values of its other entries when the managed server is nested inside one.
function patchInline(
  text: string,
  table: AST.TOMLInlineTable,
  path: string[],
  fields: Changes,
): string {
  const entries: string[] = [];
  let nested = false;
  for (const entry of table.body) {
    const key = getStaticTOMLValue(entry.key);
    if (startsWithPath(path, key) && entry.value.type === "TOMLInlineTable") {
      entries.push(
        text.slice(entry.range[0], entry.value.range[0]) +
          patchInline(text, entry.value, path.slice(key.length), fields),
      );
      nested = true;
    } else if (!startsWithPath(key, path) || !fields.has(key[path.length]!)) {
      entries.push(text.slice(...entry.range));
    }
  }
  if (!nested) entries.push(...assignments(path, fields));
  return `{ ${entries.join(", ")} }`;
}

/** Edit only the AST ranges owned by changed fields. Unknown settings, other
 * tables, and comments outside those ranges stay byte-for-byte intact. */
function patchServer(
  text: string,
  ast: AST.TOMLProgram,
  name: string,
  fields: Changes,
): string {
  const prefix = ["mcp_servers", name];
  const edits: Array<{ start: number; end: number; value: string }> = [];
  const missing = new Map(fields);
  const removeLines = (range: [number, number]) => {
    const newline = text.indexOf("\n", range[1]);
    edits.push({
      start: text.lastIndexOf("\n", range[0] - 1) + 1,
      end: newline < 0 ? text.length : newline + 1,
      value: "",
    });
  };
  const top = ast.body[0];
  let parent: AST.TOMLTable | AST.TOMLTopLevelTable | undefined;
  let insideInline = false;
  const tables = top.body.filter(
    (n): n is AST.TOMLTable => n.type === "TOMLTable",
  );
  for (const table of [top, ...tables]) {
    const base = table.type === "TOMLTable" ? table.resolvedKey : [];
    if (startsWithPath(base, prefix) && base.length === 2) parent = table;
    if (startsWithPath(base, prefix) && fields.has(String(base[2]))) {
      removeLines(table.range);
      continue;
    }
    for (const item of table.body) {
      if (item.type !== "TOMLKeyValue") continue;
      const key = [...base, ...getStaticTOMLValue(item.key)].map(String);
      if (
        startsWithPath(prefix, key) &&
        item.value.type === "TOMLInlineTable"
      ) {
        const value = patchInline(
          text,
          item.value,
          prefix.slice(key.length),
          fields,
        );
        edits.push({
          start: item.value.range[0],
          end: item.value.range[1],
          value,
        });
        insideInline = true;
      }
      if (!startsWithPath(key, prefix) || key.length <= prefix.length) continue;
      // Dotted assignments can declare the server without an explicit table.
      if (base.length < prefix.length) parent = table;
      const field = key[2]!;
      if (!fields.has(field)) continue;
      const value = fields.get(field);
      if (key.length === 3 && value !== undefined) {
        edits.push({
          start: item.value.range[0],
          end: item.value.range[1],
          value: tomlValue(value),
        });
        missing.delete(field);
      } else {
        removeLines(item.range);
      }
    }
  }

  if (!insideInline) {
    const remaining =
      parent?.type === "TOMLTable"
        ? prefix.slice(parent.resolvedKey.length)
        : parent
          ? prefix
          : [];
    const lines = assignments(remaining, missing);
    if (lines.length) {
      const nl = text.includes("\r\n") ? "\r\n" : "\n";
      let pos = text.length;
      if (!parent) lines.unshift(`[mcp_servers.${tomlKey(name)}]`);
      else if (parent.type === "TOMLTopLevelTable") pos = 0;
      else {
        const eol = text.indexOf("\n", parent.key.range[1]);
        if (eol >= 0) pos = eol + 1;
      }
      const sep = pos && text[pos - 1] !== "\n" ? nl : "";
      edits.push({ start: pos, end: pos, value: sep + lines.join(nl) + nl });
    }
  }

  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    text = text.slice(0, edit.start) + edit.value + text.slice(edit.end);
  }
  return text;
}

function serverEntries(ast: AST.TOMLProgram) {
  return (getStaticTOMLValue(ast).mcp_servers ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
}

export function readTomlMcpServers(text: string) {
  try {
    const servers = serverEntries(parseTOML(text));
    if (typeof servers !== "object" || Array.isArray(servers)) throw new Error();
    return servers;
  } catch { throw new Error("Invalid Codex MCP TOML"); }
}

export function listTomlMcp(text: string, source: string): McpRef[] {
  const servers = readTomlMcpServers(text);
  return Object.keys(servers)
    .sort()
    .map((name) => ({
      name,
      source,
      enabled: servers[name]!.enabled !== false,
    }));
}

export function isMcpEnabledInBlock(body: string): boolean {
  return listTomlMcp(body, "codex")[0]?.enabled ?? true;
}

export function setEnabledInBlock(body: string, enabled: boolean): string {
  const ast = parseTOML(body);
  const name = Object.keys(serverEntries(ast))[0];
  return name
    ? patchServer(body, ast, name, new Map([["enabled", enabled]]))
    : body;
}

function tomlConnectionFields(entry: McpServer) {
  const env: Record<string, string> = {};
  const inherited: string[] = [];
  for (const [name, value] of Object.entries(entry.env ?? {})) {
    if (isSameNameEnvRef(name, value)) {
      inherited.push(name);
    } else {
      env[name] = value;
    }
  }
  let bearerTokenEnvVar: string | undefined;
  const httpHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(entry.headers ?? {})) {
    const envVar = name.toLowerCase() === "authorization" ? bearerEnvVar(value) : undefined;
    if (envVar) bearerTokenEnvVar = envVar;
    else httpHeaders[name] = value;
  }
  return {
    command: entry.command,
    args: entry.args,
    url: entry.url,
    cwd: entry.cwd,
    env: Object.keys(env).length ? env : undefined,
    env_vars: inherited.length ? inherited : undefined,
    bearer_token_env_var: bearerTokenEnvVar,
    http_headers: Object.keys(httpHeaders).length ? httpHeaders : undefined,
  };
}

export function renderTomlMcpBlock(name: string, entry: McpServer): string {
  const fields: Changes = new Map(Object.entries(tomlConnectionFields(entry)));
  fields.set("enabled", true);
  return patchServer("", parseTOML(""), name, fields).trimEnd();
}

export async function setTomlMcp(opts: {
  harness: HarnessId;
  path: string;
  name: string;
  enabled: boolean;
  dryRun: boolean;
  catalogEntry?: McpServer;
}): Promise<OpResult> {
  const { harness, path, name, enabled, dryRun, catalogEntry } = opts;
  const base = { harness, kind: "mcp" as const, name };
  const action = enabled ? "enable" : "disable";
  const text = await readText(path) ?? "";
  const ast = parseTOML(text);
  const current = serverEntries(ast)[name];

  if (enabled && !current && !catalogEntry) {
    return {
      ...base,
      action,
      status: "skipped",
      detail: "not in config.toml and no catalog entry",
    };
  }
  const fields: Changes = new Map();
  if (current ? (current.enabled !== false) !== enabled : enabled)
    fields.set("enabled", enabled);
  if ((enabled || current) && catalogEntry) {
    const desired = tomlConnectionFields(catalogEntry);
    for (const [key, value] of Object.entries(desired)) {
      if (!isDeepStrictEqual(current?.[key], value)) fields.set(key, value);
    }
  }
  if (!fields.size)
    return { ...base, action: "noop", status: "ok", detail: "already matches" };
  const next = !text && enabled && catalogEntry
    ? renderTomlMcpBlock(name, catalogEntry) + "\n"
    : patchServer(text, ast, name, fields);
  const changed = [...fields.keys()].filter((key) => key !== "enabled");
  const detail = current && changed.length ? `${path} (update ${changed.join(", ")})` : path;
  // Verify the generated document before reporting a plan or writing live settings.
  const checked = readTomlMcpServers(next)[name];
  if (!checked || (checked.enabled !== false) !== enabled ||
      [...fields].some(([key, v]) => !isDeepStrictEqual(checked[key], v))) {
    throw new Error(`Cannot safely update MCP ${name} in ${path}`);
  }
  if (dryRun)
    return {
      ...base,
      action: enabled ? "would-enable" : "would-disable",
      status: "planned",
      detail,
    };
  await writeText(path, next);
  return { ...base, action, status: "ok", detail };
}
