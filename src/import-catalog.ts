import { currentChanges, present as existsSync, writeText, original } from "./changes.ts";
import { normalizeServer } from "./mcp-input.ts";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { enabledAdapters } from "./adapters/index.ts";
import { jsonConnectionFields } from "./adapters/json-mcp.ts";
import {
  resolveDefinition,
  copyMcpBetweenProfiles,
  loadWorkspaceMcpCatalog,
  saveWorkspaceMcpCatalog,
} from "./profile-mcp.ts";
import { copySkillsBetweenProfiles, listWorkspaceSkills } from "./workspace.ts";
import {
  destinationProfile,
  loadConfig,
  loadMcpCatalog,
  loadProfile,
  loadProfileIfExists,
  pendingMigrationSkills,
  saveProfile,
} from "./config.ts";
import { readNativeServers, snapshot } from "./discover.ts";
import { hubLibrarySkillsDir, hubMcpCatalogPath, hubWorkspaceSkillsDir } from "./paths.ts";
import { copySkillPackage, isDuplicateSkill } from "./skill-contents.ts";
import { canSnapshotMcpServer, scrubMcpCatalog, scrubMcpServer, type ScrubHit } from "./secrets.ts";
import { HARNESSES, McpCatalogSchema, type HarnessId, type McpCatalog, type Profile } from "./types.ts";

/** Merge normalized MCP server definitions from managed clients into the hub catalog. */
export async function importMcpCatalog(opts?: { overwrite?: boolean }): Promise<{
  added: string[];
  skipped: string[];
  scrubbed: ScrubHit[];
  path: string;
}> {
  const cfg = await loadConfig();
  const catalog = await loadMcpCatalog();
  const added: string[] = [];
  const skipped: string[] = [];
  const scrubbed: ScrubHit[] = [];

  const ads = enabledAdapters(cfg.harnesses);
  for (const ad of ads) {
    for (const [name, raw] of Object.entries(await readNativeServers(ad.id))) {
      if (catalog.mcpServers[name] && !opts?.overwrite) {
        skipped.push(`${name} (${ad.id})`);
        continue;
      }
      const parsed = normalizeServer(name, raw);
      const { server, hits } = scrubMcpServer(name, parsed);
      if (!canSnapshotMcpServer(name, server))
        throw new Error(`Cannot safely import ${name}. Replace credentials with environment references.`);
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
  await writeText(hubMcpCatalogPath(), stringifyYaml(next));
  return { added, skipped, scrubbed, path: hubMcpCatalogPath() };
}

/** Rewrite catalog replacing pasted secrets with $ENV refs. */
export async function scrubExistingCatalog(): Promise<{
  hits: ScrubHit[];
  path: string;
}> {
  const catalog = await loadMcpCatalog();
  const { servers, hits } = scrubMcpCatalog(catalog.mcpServers);
  const next: McpCatalog = McpCatalogSchema.parse({ mcpServers: servers });
  await writeText(hubMcpCatalogPath(), stringifyYaml(next));
  return { hits, path: hubMcpCatalogPath() };
}

/**
 * Seed lab from stable (or current discovery), then turn on a small omp-only
 * experimental skill set so the profile is clearly distinct.
 */
export async function seedLabProfile(opts?: {
  from?: string;
}): Promise<{ path: string; extras: string[] }> {
  await destinationProfile("lab");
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
    if (servers.length)
      await copyMcpBetweenProfiles({ fromProfile: fromName, toProfile: "lab", names: servers });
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
  const from = await realpath(original(source)!);
  if (existsSync(dest)) {
    if (from === (await realpath(dest)) || (await isDuplicateSkill(from, dest))) return;
    throw new Error(`skill conflict: kept ${source} and ${dest}`);
  }
  const library = join(hubLibrarySkillsDir(), name);
  if (existsSync(library) && from === (await realpath(library))) return;
  return { from, dest };
}

/** Preserve native differences. A local-only override always masks the global fallback. */
async function planMcpSnapshot(profileName: string, inventory: Awaited<ReturnType<typeof snapshot>>) {
  const current = await loadWorkspaceMcpCatalog(profileName);
  const next = { ...current.mcpServers };
  const names = new Set(inventory.live.flatMap((h) => Object.keys(h.servers)));
  for (const name of names) {
    const byHarness: NonNullable<import("./types.ts").WorkspaceMcpServer["byHarness"]> = {};
    const previous = current.mcpServers[name];
    let keepFallback = false;
    for (const id of HARNESSES) {
      if (inventory.cfg.harnesses[id]) continue;
      if (!previous?.byHarness?.[id] && !inventory.profile?.mcp[name]) continue;
      const saved = resolveDefinition(previous, id);
      // An omitted definition leaves this client on the global catalog.
      // Promoting another client's capture to a common value would mask it.
      if (saved) byHarness[id] = saved;
      else keepFallback = true;
    }
    for (const { ad, servers } of inventory.live) {
      if (!Object.hasOwn(servers, name)) continue;
      const parsed = normalizeServer(name, servers[name]);
      const existing = resolveDefinition(current.mcpServers[name], ad.id);
      // JSON clients inherit same-name environment references without serializing them.
      const candidate =
        existing &&
        !("preserveHarnessSettings" in existing) &&
        ad.id !== "codex" &&
        isDeepStrictEqual(jsonConnectionFields(ad.id, existing), jsonConnectionFields(ad.id, parsed))
          ? existing
          : parsed;
      byHarness[ad.id] = canSnapshotMcpServer(name, candidate)
        ? candidate
        : { preserveHarnessSettings: true };
      if (existing && !isDeepStrictEqual(existing, byHarness[ad.id]))
        currentChanges()?.warnings.push(`Replacing saved MCP settings for ${ad.id}/${name}.`);
    }
    const values = Object.values(byHarness);
    const first = values[0]!;
    next[name] = !keepFallback && values.every((v) => isDeepStrictEqual(first, v)) ? first : { byHarness };
  }
  return isDeepStrictEqual(next, current.mcpServers) ? undefined : { mcpServers: next };
}

export async function captureProfileFromDiscovery(name: string, project?: string): Promise<string> {
  await destinationProfile(name);
  const inventory = await snapshot({ profileName: name, project, withCosts: false });
  const { rows, cfg, profile: previous } = inventory;
  const skills: Record<string, Record<HarnessId, boolean>> = {};
  const mcp: Record<string, Record<HarnessId, boolean>> = {};
  const plugins: NonNullable<Profile["plugins"]> = cfg.harnesses.claude ? {} : { ...previous?.plugins };
  const unmanaged = HARNESSES.filter((id) => !cfg.harnesses[id]);
  if (previous && unmanaged.length)
    currentChanges()?.warnings.push(
      `Keeping saved settings for unmanaged clients: ${unmanaged.join(", ")}.`,
    );
  const copies: Array<{ from: string; dest: string }> = [];

  for (const r of rows) {
    if (r.plugin) continue;
    if (r.kind === "plugin") {
      plugins[r.name] = { claude: r.flags.claude === true };
      continue;
    }
    const old = r.kind === "skill" ? previous?.skills[r.name] : previous?.mcp[r.name];
    const flags = {} as Record<HarnessId, boolean>;
    for (const h of HARNESSES) {
      flags[h] = cfg.harnesses[h] ? r.flags[h] === true : old?.[h] === true;
      if (old?.[h] && !flags[h])
        currentChanges()?.warnings.push(`Clearing saved ${r.kind} flag for ${h}/${r.name}.`);
    }
    const retained = unmanaged.some((id) => old?.[id]);
    if (r.kind === "skill") {
      const live =
        inventory.live.flatMap((h) => h.skills).find((ref) => ref.name === r.name) ??
        inventory.shared.find((ref) => ref.name === r.name);
      if (!live && !retained && !inventory.workspace.some((ref) => ref.name === r.name)) continue;
      skills[r.name] = flags;
      if (live) {
        const copy = await planSkillSnapshot(name, r.name, live.path);
        if (copy) copies.push(copy);
      }
    } else if (
      retained ||
      inventory.live.some((h) => Object.hasOwn(h.servers, r.name)) ||
      (old && unmanaged.some((id) => resolveDefinition(inventory.local.mcpServers[r.name], id)))
    )
      mcp[r.name] = flags;
  }

  const catalog = await planMcpSnapshot(name, inventory);
  for (const [skill, previous] of Object.entries(await pendingMigrationSkills())) {
    if (!existsSync(join(hubLibrarySkillsDir(), skill, "SKILL.md"))) continue;
    const flags = skills[skill] ?? ({} as Record<HarnessId, boolean>);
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
