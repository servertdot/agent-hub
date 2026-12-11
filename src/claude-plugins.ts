import { readFile, mkdir, writeFile, realpath } from "node:fs/promises";
import { join, dirname, resolve, relative, isAbsolute, basename } from "node:path";
import { home } from "./paths.ts";
import { existsSync } from "node:fs";
import { listSkillDirs } from "./adapters/fs-skills.ts";
import type { OpResult } from "./types.ts";

function configDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude");
}
async function readObject(path: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
    return value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

/** User-scope installations and user settings; project installations are not managed. */
export async function listClaudePlugins(): Promise<Map<string, boolean>> {
  const settings = await readObject(join(configDir(), "settings.json"));
  const enabled = object(settings.enabledPlugins, "enabledPlugins");
  const registry = await readObject(join(configDir(), "plugins", "installed_plugins.json"));
  const installed = object(registry.plugins, "installed plugins");
  const result = new Map<string, boolean>();
  for (const [name, entries] of Object.entries(installed)) {
    if (Array.isArray(entries) && entries.some((entry) => entry && typeof entry === "object" && entry.scope === "user")) {
      result.set(name, enabled[name] === true);
    }
  }
  // Preserve and manage existing user-scope entries even if the registry is stale.
  for (const [name, value] of Object.entries(enabled)) {
    if (typeof value === "boolean") result.set(name, value);
  }
  return result;
}

/** Discover skills from user-scope plugin installations without modifying their cache. */
export async function listClaudePluginSkills(): Promise<Array<{ plugin: string; name: string; path: string }>> {
  const registry = await readObject(join(configDir(), "plugins", "installed_plugins.json"));
  const installed = object(registry.plugins, "installed plugins");
  const out: Array<{ plugin: string; name: string; path: string }> = [];
  for (const [plugin, entries] of Object.entries(installed)) {
    if (!Array.isArray(entries)) continue;
    const entry = entries.find((item) => item && typeof item === "object" && item.scope === "user" && typeof item.installPath === "string");
    if (!entry) continue;
    let root: string;
    try { root = await realpath(entry.installPath); } catch { continue; }
    let manifest: Record<string, unknown> = {};
    try { manifest = await readObject(join(root, ".claude-plugin", "plugin.json")); } catch { /* Still show skills in the default directory. */ }
    const extra = typeof manifest.skills === "string" ? [manifest.skills] : Array.isArray(manifest.skills) ? manifest.skills.filter((p): p is string => typeof p === "string") : [];
    const roots = ["./skills", ...extra];
    if (!existsSync(join(root, "skills")) && extra.length === 0 && existsSync(join(root, "SKILL.md"))) roots.push(".");
    const found = new Map<string, string>();
    for (const item of roots) {
      if (item !== "." && !item.startsWith("./")) continue;
      const path = resolve(root, item);
      let real: string;
      try { real = await realpath(path); } catch { continue; }
      const rel = relative(root, real);
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
      if (existsSync(join(real, "SKILL.md"))) found.set(real, basename(real));
      else for (const skill of await listSkillDirs([real], plugin)) found.set(skill.path, skill.name);
    }
    for (const [path, name] of found) out.push({ plugin, name, path });
  }
  return out.sort((a, b) => a.plugin.localeCompare(b.plugin) || a.name.localeCompare(b.name));
}

export async function applyClaudePlugins(desired: Record<string, Partial<Record<"claude", boolean>>>, dryRun: boolean): Promise<OpResult[]> {
  const path = join(configDir(), "settings.json");
  const settings = await readObject(path);
  const enabled = object(settings.enabledPlugins, "enabledPlugins");
  const live = await listClaudePlugins();
  const names = new Set([...live.keys(), ...Object.keys(desired)]);
  const results: OpResult[] = [];
  let changed = false;
  for (const name of [...names].sort()) {
    const want = desired[name]?.claude === true;
    const current = live.get(name) === true;
    if (want && !live.has(name)) {
      results.push({ harness: "claude", kind: "plugin", name, action: "enable", status: "skipped", detail: "plugin is not installed in user scope" });
    } else if (want === current) {
      results.push({ harness: "claude", kind: "plugin", name, action: "noop", status: "ok" });
    } else {
      results.push({ harness: "claude", kind: "plugin", name, action: dryRun ? (want ? "would-enable" : "would-disable") : (want ? "enable" : "disable"), status: dryRun ? "planned" : "ok" });
      enabled[name] = want;
      changed = true;
    }
  }
  if (changed && !dryRun) {
    settings.enabledPlugins = enabled;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  }
  return results;
}
