import { existsSync } from "node:fs";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { enabledAdapters } from "./adapters/index.ts";
import { jsonConnectionFields, readJsonMcpFile } from "./adapters/json-mcp.ts";
import { readTomlMcpServers } from "./adapters/toml-mcp.ts";
import { copyMcpBetweenProfiles, loadWorkspaceMcpCatalog, saveWorkspaceMcpCatalog } from "./profile-mcp.ts";
import { copySkillsBetweenProfiles, listWorkspaceSkills } from "./workspace.ts";
import {
  ensureHubLayout,
  loadConfig,
  loadMcpCatalog,
  loadProfile,
  loadProfileIfExists,
  pendingMigrationSkills,
  saveProfile,
} from "./config.ts";
import { discoverMatrix } from "./discover.ts";
import { harnessPaths, hubLibrarySkillsDir, hubMcpCatalogPath, hubWorkspaceSkillsDir } from "./paths.ts";
import { copySkillPackage, isDuplicateSkill } from "./skill-contents.ts";
import { canSnapshotMcpServer, scrubMcpCatalog, scrubMcpServer, type ScrubHit } from "./secrets.ts";
import {
  HARNESSES,
  McpCatalogSchema,
  McpServerSchema,
  type HarnessId,
  type McpCatalog,
  type McpServer,
  type Profile,
} from "./types.ts";

function asMcpServer(raw: unknown, harness: HarnessId): McpServer | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const out: McpServer = {};
  if (typeof o.command === "string") out.command = o.command;
  if (Array.isArray(o.args) && o.args.every((a) => typeof a === "string")) {
    out.args = o.args as string[];
  }
  if (typeof o.url === "string") out.url = o.url;
  if (harness === "antigravity" && typeof o.serverUrl === "string") out.url = o.serverUrl;
  if (typeof o.cwd === "string") out.cwd = o.cwd;
  if (o.type === "stdio" || o.type === "http" || o.type === "sse") {
    out.type = o.type;
  }
  if (o.env && typeof o.env === "object") {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env as Record<string, unknown>)) {
      if (typeof v === "string") env[k] = v;
    }
    if (Object.keys(env).length) out.env = env;
  }
  if (o.headers && typeof o.headers === "object") {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(
      o.headers as Record<string, unknown>,
    )) {
      if (typeof v === "string") headers[k] = v;
    }
    if (Object.keys(headers).length) out.headers = headers;
  }
  if (!out.command && !out.url) return null;
  return out;
}

/** Merge MCP server defs from JSON harness files into the hub catalog. */
export async function importMcpCatalog(opts?: {
  overwrite?: boolean;
}): Promise<{
  added: string[];
  skipped: string[];
  scrubbed: ScrubHit[];
  path: string;
}> {
  await ensureHubLayout();
  const cfg = await loadConfig();
  const catalog = await loadMcpCatalog();
  const added: string[] = [];
  const skipped: string[] = [];
  const scrubbed: ScrubHit[] = [];

  const ads = enabledAdapters(cfg.harnesses);
  for (const ad of ads) {
    const file = harnessPaths(ad.id).mcpFiles[0];
    if (!file || !existsSync(file) || file.endsWith(".toml")) continue;
    const data = await readJsonMcpFile(file);
    for (const [name, raw] of Object.entries(data.mcpServers ?? {})) {
      if (catalog.mcpServers[name] && !opts?.overwrite) {
        skipped.push(`${name} (${ad.id})`);
        continue;
      }
      const parsed = asMcpServer(raw, ad.id);
      if (!parsed) {
        skipped.push(`${name} (${ad.id}, unparseable)`);
        continue;
      }
      const { server, hits } = scrubMcpServer(name, parsed);
      catalog.mcpServers[name] = server;
      scrubbed.push(...hits);
      added.push(`${name} ← ${ad.id}`);
    }
  }

  // Always re-scrub the whole catalog so older plaintext entries get cleaned.
  const pass = scrubMcpCatalog(catalog.mcpServers);
  catalog.mcpServers = pass.servers;
  for (const hit of pass.hits) {
    if (!scrubbed.some((h) => h.path === hit.path && h.to === hit.to)) {
      scrubbed.push(hit);
    }
  }

  const next: McpCatalog = McpCatalogSchema.parse(catalog);
  await writeFile(hubMcpCatalogPath(), stringifyYaml(next), "utf8");
  return { added, skipped, scrubbed, path: hubMcpCatalogPath() };
}

/** Rewrite catalog replacing pasted secrets with $ENV refs. */
export async function scrubExistingCatalog(): Promise<{
  hits: ScrubHit[];
  path: string;
}> {
  await ensureHubLayout();
  await ensureHubLayout();
  const catalog = await loadMcpCatalog();
  const { servers, hits } = scrubMcpCatalog(catalog.mcpServers);
  const next: McpCatalog = McpCatalogSchema.parse({ mcpServers: servers });
  await writeFile(hubMcpCatalogPath(), stringifyYaml(next), "utf8");
  return { hits, path: hubMcpCatalogPath() };
}

/**
 * Seed lab from stable (or current discovery), then turn on a small omp-only
 * experimental skill set so the profile is clearly distinct.
 */
export async function seedLabProfile(opts?: {
  from?: string;
}): Promise<{ path: string; extras: string[] }> {
  const fromName = opts?.from ?? "stable";
  let base = await loadProfileIfExists(fromName);
  if (!base) {
    await captureProfileFromDiscovery(fromName);
    base = await loadProfile(fromName);
  }

  const extras = ["prototype", "research", "grilling", "diagnose", "tdd"];
  const skills = { ...base.skills };
  for (const name of extras) {
    const prev = skills[name] ?? {
      cursor: false,
      claude: false,
      codex: false,
      pi: false,
      omp: false,
      antigravity: false,
    };
    skills[name] = { ...prev, omp: true };
  }

  if (fromName !== "lab") {
    const names = await listWorkspaceSkills(fromName);
    if (names.length) await copySkillsBetweenProfiles({ fromProfile: fromName, toProfile: "lab", names });
    const servers = Object.keys((await loadWorkspaceMcpCatalog(fromName)).mcpServers);
    if (servers.length) await copyMcpBetweenProfiles({ fromProfile: fromName, toProfile: "lab", names: servers });
  }
  const path = await saveProfile({
    name: "lab",
    description:
      "Experimental — cloned from stable; extra skills enabled on omp only. Edit in TUI before applying broadly.",
    skills,
    mcp: { ...base.mcp },
    plugins: base.plugins,
  });
  return { path, extras };
}

/** A private or externally linked package must remain usable after the
 * original profile is switched away. Library packages already have a source. */
async function planSkillSnapshot(profileName: string, name: string, source: string) {
  const root = hubWorkspaceSkillsDir(profileName);
  const dest = join(root, name);
  const from = await realpath(source);
  if (existsSync(dest)) {
    if (from === await realpath(dest) || await isDuplicateSkill(from, dest)) return;
    throw new Error(`skill conflict: kept ${source} and ${dest}`);
  }
  const library = join(hubLibrarySkillsDir(), name);
  if (existsSync(library) && from === await realpath(library)) return;
  return { from, dest };
}

/** A workspace has one definition per name. Capture shared settings only when
 * all installed copies agree and the definition can be stored as-is. Otherwise
 * keep the live harness definitions and capture their individual enable flags. */
async function planMcpSnapshot(profileName: string, ads: ReturnType<typeof enabledAdapters>) {
  const current = await loadWorkspaceMcpCatalog(profileName);
  const definitions = new Map<string, McpServer | null>();
  for (const ad of ads) {
    const file = harnessPaths(ad.id).mcpFiles[0];
    if (!file || !existsSync(file)) continue;
    const servers = ad.id === "codex"
      ? readTomlMcpServers(await readFile(file, "utf8"))
      : (await readJsonMcpFile(file)).mcpServers ?? {};
    for (const [name, raw] of Object.entries(servers)) {
      const entry = raw as Record<string, unknown>;
      const normalized: Record<string, unknown> = { ...entry };
      if (ad.id === "codex") {
        if (entry.http_headers !== undefined) normalized.headers = entry.http_headers;
        if (Array.isArray(entry.env_vars) && entry.env_vars.every((v) => typeof v === "string")) {
          const env: Record<string, string> = {
            ...(entry.env && typeof entry.env === "object" ? (entry.env as Record<string, string>) : {}),
          };
          for (const v of entry.env_vars as string[]) {
            if (!(v in env)) env[v] = `$${v}`;
          }
          if (Object.keys(env).length) normalized.env = env;
        }
      }
      if (ad.id === "antigravity" && entry.serverUrl !== undefined) {
        normalized.url = entry.serverUrl;
      }
      const parsed = McpServerSchema.safeParse(normalized);
      let value: McpServer | null = null;
      if (parsed.success && (parsed.data.command || parsed.data.url)) {
        const existing = current.mcpServers[name];
        const candidate =
          existing &&
          !existing.preserveHarnessSettings &&
          ad.id !== "codex" &&
          isDeepStrictEqual(
            jsonConnectionFields(ad.id, existing),
            jsonConnectionFields(ad.id, parsed.data),
          )
            ? existing
            : parsed.data;
        if (isDeepStrictEqual(existing, candidate) || canSnapshotMcpServer(name, candidate)) {
          value = candidate;
        }
      }
      const previous = definitions.get(name);
      definitions.set(name, previous === undefined || isDeepStrictEqual(previous, value) ? value : null);
    }
  }
  const next = { ...current.mcpServers };
  for (const [name, server] of definitions) {
    next[name] = server ?? { ...current.mcpServers[name], preserveHarnessSettings: true };
  }
  return isDeepStrictEqual(next, current.mcpServers) ? undefined : { mcpServers: next };
}

/** Snapshot enabled harnesses, including installations outside the active workspace. */
export async function captureProfileFromDiscovery(
  name: string,
): Promise<string> {
  const rows = await discoverMatrix({ includeLive: true, withCosts: false });
  const skills: Record<string, Record<HarnessId, boolean>> = {};
  const mcp: Record<string, Record<HarnessId, boolean>> = {};
  const plugins: NonNullable<Profile["plugins"]> = {};
  const copies: Array<{ from: string; dest: string }> = [];

  for (const r of rows) {
    if (r.plugin) continue;
    if (r.kind === "plugin") {
      plugins[r.name] = { claude: r.flags.claude === true };
      continue;
    }
    const flags = {} as Record<HarnessId, boolean>;
    for (const h of HARNESSES) {
      flags[h] = r.flags[h] === true;
    }
    if (r.kind === "skill") {
      skills[r.name] = flags;
      if (r.basis) {
        const copy = await planSkillSnapshot(name, r.name, r.basis);
        if (copy) copies.push(copy);
      }
    } else mcp[r.name] = flags;
  }

  const cfg = await loadConfig();
  const catalog = await planMcpSnapshot(name, enabledAdapters(cfg.harnesses));
  for (const [skill, previous] of Object.entries(await pendingMigrationSkills())) {
    if (!existsSync(join(hubLibrarySkillsDir(), skill, "SKILL.md"))) continue;
    const flags = skills[skill] ?? {} as Record<HarnessId, boolean>;
    for (const h of HARNESSES) flags[h] = flags[h] === true || (cfg.harnesses[h] && previous[h] === true);
    skills[skill] = flags;
  }

  for (const copy of copies) await copySkillPackage(copy.from, copy.dest);
  if (catalog) await saveWorkspaceMcpCatalog(name, catalog);
  return saveProfile({
    name,
    description: `Captured from discover at ${new Date().toISOString()}`,
    skills,
    mcp,
    plugins,
  });
}
