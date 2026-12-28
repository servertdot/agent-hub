import { applyEdits, modify, stripComments } from "jsonc-parser";
import { join } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { jsonc, record } from "../mcp-input.ts";
import { readText, writeText } from "../changes.ts";
import { home } from "../paths.ts";
import { checkedName } from "../names.ts";

import { isDeepStrictEqual } from "node:util";
import { McpServerSchema } from "../types.ts";
import { isSameNameEnvRef } from "../secrets.ts";
import type { HarnessId, McpRef, McpServer, OpResult } from "../types.ts";

function formatHeaderEnvRefs(harness: HarnessId, value: string): string {
  return value.replace(
    /(?<![\\$])\$(?:\{(?:env:)?([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g,
    (_, braced, plain) => {
      const name = braced ?? plain;
      return harness === "cursor" ? `\${env:${name}}` : `\${${name}}`;
    },
  );
}

/** Project a catalog MCP entry into the JSON shape a harness expects.
 * Same-name env refs (e.g. TOKEN: "$TOKEN") are omitted so harnesses inherit
 * the host variable instead of overwriting it with a literal string. */
export function jsonConnectionFields(harness: HarnessId, entry: McpServer): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  if (entry.env) {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(entry.env)) {
      if (!isSameNameEnvRef(name, value)) env[name] = value;
    }
    if (Object.keys(env).length) out.env = env;
    else delete out.env;
  }
  if (entry.headers) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(entry.headers)) {
      headers[name] = formatHeaderEnvRefs(harness, value);
    }
    out.headers = headers;
  }
  if (harness === "claude" && entry.url && !entry.type) out.type = "http";
  if (harness === "antigravity" && entry.url) {
    out.serverUrl = entry.url;
    delete out.url;
  }
  return out;
}

export const stripJsonc = stripComments;
type JsonMcpFile = {
  mcpServers?: Record<string, Record<string, unknown>>;
  disabledServers?: string[];
  projects?: Record<string, { disabledMcpServers?: string[] }>;
};

function stringList(value: unknown, path: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new Error(`Invalid disabled list in ${path}`);
  return value;
}

export async function readJsonMcpFile(path: string): Promise<JsonMcpFile> {
  const text = await readText(path);
  if (!text?.trim()) return {};
  const data = jsonc(text, path);
  if (!record(data) || (data.mcpServers !== undefined && !record(data.mcpServers)))
    throw new Error(`Invalid MCP file ${path}`);
  for (const [name, entry] of Object.entries(data.mcpServers ?? {})) {
    checkedName(name, "MCP");
    if (!record(entry)) throw new Error(`Invalid MCP "${name}" in ${path}`);
  }
  return data as JsonMcpFile;
}

export async function projectRoot(project?: string) {
  if (!project) return undefined;
  const root = await realpath(project);
  if (!(await stat(root)).isDirectory()) throw new Error(`Expected project directory: ${project}`);
  return root;
}

export function cursorDisabledFile(project: string) {
  const slug = project.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-/, "");
  if (!slug) throw new Error("Choose a project directory for Cursor CLI");
  return join(home(), ".cursor", "projects", slug, "mcp-disabled.json");
}

async function disabledList(id: HarnessId, data: JsonMcpFile, path: string, project?: string) {
  if (id === "omp") return stringList(data.disabledServers, path);
  if (id === "claude" && project) {
    if (
      (data.projects !== undefined && !record(data.projects)) ||
      (data.projects?.[project] !== undefined && !record(data.projects[project]))
    )
      throw new Error(`Invalid Claude projects in ${path}`);
    return stringList(data.projects?.[project]?.disabledMcpServers, path);
  }
  if (id === "cursor" && project) {
    const file = cursorDisabledFile(project);
    return stringList(jsonc((await readText(file)) ?? "[]", file), file);
  }
  return [];
}

function enabledInFile(id: HarnessId, entry: Record<string, unknown>, disabled: boolean, project?: string) {
  if (id === "antigravity") return entry.disabled !== true;
  if (id === "claude" || id === "cursor") return project ? !disabled : entry.enabled !== false;
  return !disabled && entry.enabled !== false;
}

export async function listJsonMcp(path: string, source: HarnessId, project?: string): Promise<McpRef[]> {
  const data = await readJsonMcpFile(path);
  const disabled = await disabledList(source, data, path, project);
  return Object.entries(data.mcpServers ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => ({
      name,
      source,
      enabled: enabledInFile(source, entry, disabled.includes(name), project),
    }));
}

export function patchJson(text: string, keys: string[], value: unknown) {
  return applyEdits(text, modify(text, keys, value, {}));
}

export async function setJsonMcp(opts: {
  harness: HarnessId;
  path: string;
  name: string;
  enabled: boolean;
  dryRun: boolean;
  catalogEntry?: McpServer;
  project?: string;
}): Promise<OpResult> {
  const { harness, path, name, enabled, dryRun, catalogEntry, project } = opts;
  checkedName(name);
  const base = { harness, name, kind: "mcp" as const, paths: [path] };
  const current = (await readJsonMcpFile(path)).mcpServers?.[name];
  const action = enabled ? "enable" : "disable";
  if (!current && !enabled) return { ...base, action: "noop", status: "ok", detail: "already absent" };
  if (!current && !catalogEntry)
    return { ...base, action, status: "skipped", detail: "missing local server and catalog definition" };

  const scoped = harness === "cursor" || harness === "claude";
  if (scoped && !project && !enabled) {
    return {
      ...base,
      action,
      status: "skipped",
      detail: "Cannot disable globally. Select --project <directory> or --exclude mcp/" + name + ".",
    };
  }
  const data = await readJsonMcpFile(path);
  const list = await disabledList(harness, data, path, project);
  const next = { ...current };
  const managed = [
    ...Object.keys(McpServerSchema.shape),
    ...(harness === "antigravity" ? ["serverUrl"] : []),
  ];
  if (catalogEntry) {
    for (const key of managed) delete next[key];
    Object.assign(next, jsonConnectionFields(harness, catalogEntry));
  }
  if (harness === "antigravity") {
    if (!enabled || current?.disabled === true) next.disabled = !enabled;
  } else if (harness === "pi") {
    if (!enabled || current?.enabled === false) next.enabled = enabled;
  } else if (enabled && current?.enabled === false) delete next.enabled;

  const changed = [...new Set([...Object.keys(current ?? {}), ...Object.keys(next)])].filter(
    (k) => !isDeepStrictEqual(current?.[k], next[k]),
  );
  const listChanged = (harness === "omp" || (scoped && !!project)) && list.includes(name) === enabled;
  if (!changed.length && !listChanged)
    return { ...base, action: "noop", status: "ok", detail: "file matches" };

  const raw = await readText(path);
  let text = raw?.trim() ? raw : "{}\n";
  if (!current) text = patchJson(text, ["mcpServers", name], next);
  else for (const key of changed) text = patchJson(text, ["mcpServers", name, key], next[key]);
  const filtered = enabled ? list.filter((n) => n !== name) : [...list, name];
  if (listChanged) {
    if (harness === "cursor") {
      const file = cursorDisabledFile(project!);
      base.paths.push(file);
      if (!dryRun) await writeText(file, JSON.stringify(filtered, null, 2) + "\n");
    } else {
      const keys =
        harness === "claude" ? ["projects", project!, "disabledMcpServers"] : ["disabledServers"];
      text = patchJson(text, keys, filtered);
    }
  }
  const parsed = jsonc(text, path) as JsonMcpFile;
  if (!isDeepStrictEqual(parsed.mcpServers?.[name], next))
    throw new Error(`Cannot safely update ${name} in ${path}`);
  if (!dryRun && text !== raw) await writeText(path, text);
  const fields = current && changed.length ? ` (update ${changed.join(", ")})` : "";
  const scope = scoped && project ? ` · project ${project}` : "";
  return {
    ...base,
    action: dryRun ? (enabled ? "would-enable" : "would-disable") : action,
    status: dryRun ? "planned" : "ok",
    detail: path + fields + scope,
  };
}
