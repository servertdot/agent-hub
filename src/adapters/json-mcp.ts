import { isDeepStrictEqual } from "node:util";
import { McpServerSchema } from "../types.ts";
import { isSameNameEnvRef } from "../secrets.ts";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { existsSync } from "node:fs";
import type { HarnessId, McpRef, McpServer, OpResult } from "../types.ts";

/** Project a catalog MCP entry into the JSON shape a harness expects.
 * Same-name env refs (e.g. TOKEN: "$TOKEN") are omitted so harnesses inherit
 * the host variable instead of overwriting it with a literal string. */
export function jsonConnectionFields(
  harness: HarnessId,
  entry: McpServer,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  if (entry.env) {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(entry.env)) {
      if (!isSameNameEnvRef(name, value)) env[name] = value;
    }
    if (Object.keys(env).length) out.env = env;
    else delete out.env;
  }
  if (harness === "antigravity" && entry.url) {
    out.serverUrl = entry.url;
    delete out.url;
  }
  return out;
}

type JsonMcpFile = {
  mcpServers?: Record<string, unknown>;
  disabledServers?: string[];
  [key: string]: unknown;
};

/** Strip line and block comments for Cursor-style JSONC mcp.json files. */
export function stripJsonc(raw: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  let esc = false;
  while (i < raw.length) {
    const c = raw[i]!;
    const n = raw[i + 1];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i + 1 < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export async function readJsonMcpFile(path: string): Promise<JsonMcpFile> {
  if (!existsSync(path)) return { mcpServers: {} };
  const raw = await readFile(path, "utf8");
  if (!raw.trim()) return { mcpServers: {} };
  try {
    return JSON.parse(stripJsonc(raw)) as JsonMcpFile;
  } catch (e) {
    throw new Error(`invalid JSON MCP file ${path}: ${e}`);
  }
}

export async function listJsonMcp(
  path: string,
  source: string,
): Promise<McpRef[]> {
  const data = await readJsonMcpFile(path);
  const servers = data.mcpServers ?? {};
  const disabled = new Set(data.disabledServers ?? []);
  return Object.keys(servers)
    .sort()
    .map((name) => {
      const entry = servers[name] as { enabled?: boolean; disabled?: boolean } | undefined;
      const flaggedOff = source === "antigravity" ? entry?.disabled === true : entry?.enabled === false;
      return {
        name,
        enabled: !disabled.has(name) && !flaggedOff,
        source,
      };
    });
}

/**
 * Enable/disable an MCP server in a Claude/Cursor/OMP-style mcpServers JSON.
 * Prefer flipping `disabledServers` when that array exists (OMP); else set
 * `enabled: false` on the entry or remove/add from mcpServers using catalog.
 */
export async function setJsonMcp(opts: {
  harness: HarnessId;
  path: string;
  name: string;
  enabled: boolean;
  dryRun: boolean;
  /** Managed connection fields of the selected profile. */
  catalogEntry?: McpServer;
}): Promise<OpResult> {
  const { harness, path, name, enabled, dryRun, catalogEntry } = opts;
  const action = enabled ? "enable" : "disable";
  let detail = path;
  const data = await readJsonMcpFile(path);
  data.mcpServers ??= {};

  const hasDisabledList = Array.isArray(data.disabledServers);
  const exists = name in data.mcpServers;

  if (enabled) {
    if (!exists && !catalogEntry) {
      return {
        harness,
        kind: "mcp",
        name,
        action,
        status: "skipped",
        detail: "not in file and no catalog entry",
      };
    }
    const current = data.mcpServers[name] as Record<string, unknown> | undefined;
    const next: Record<string, unknown> = { ...current };
    if (catalogEntry) {
      const managedKeys = [
        ...Object.keys(McpServerSchema.shape),
        ...(harness === "antigravity" ? ["serverUrl"] : []),
      ];
      for (const key of managedKeys) delete next[key];
      Object.assign(next, jsonConnectionFields(harness, catalogEntry));
      if (current) {
        const changed = managedKeys.filter(
          (key) => !isDeepStrictEqual(current[key], next[key]),
        );
        if (changed.length) detail = `${path} (update ${changed.join(", ")})`;
      }
    }
    if (harness === "antigravity" && next.disabled === true) next.disabled = false;
    if (next.enabled === false) next.enabled = true;
    const listedDisabled = hasDisabledList && data.disabledServers!.includes(name);
    if (isDeepStrictEqual(current, next) && !listedDisabled) {
      return { harness, kind: "mcp", name, action: "noop", status: "ok", detail: "already enabled with requested settings" };
    }
    if (dryRun) {
      return { harness, kind: "mcp", name, action: "would-enable", status: "planned", detail };
    }
    data.mcpServers[name] = next;
    if (hasDisabledList) {
      data.disabledServers = (data.disabledServers ?? []).filter(
        (n) => n !== name,
      );
    }
  } else {
    // Not installed here — do not pollute disabledServers with foreign names
    if (!exists) {
      return {
        harness,
        kind: "mcp",
        name,
        action: "noop",
        status: "ok",
        detail: "already absent",
      };
    }
    const entry = data.mcpServers[name] as Record<string, unknown>;
    const alreadyOff =
      (harness === "antigravity" ? entry.disabled === true : entry.enabled === false) ||
      (hasDisabledList && (data.disabledServers ?? []).includes(name));
    if (alreadyOff) {
      return {
        harness,
        kind: "mcp",
        name,
        action: "noop",
        status: "ok",
        detail: "already disabled",
      };
    }
    if (dryRun) {
      return {
        harness,
        kind: "mcp",
        name,
        action: "would-disable",
        status: "planned",
        detail: path,
      };
    }
    if (hasDisabledList) {
      const set = new Set(data.disabledServers ?? []);
      set.add(name);
      data.disabledServers = [...set].sort();
    } else if (harness === "antigravity") {
      entry.disabled = true;
    } else {
      entry.enabled = false;
    }
  }

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return { harness, kind: "mcp", name, action, status: "ok", detail };
}
