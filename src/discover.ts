import { listClaudePlugins, listClaudePluginSkills } from "./claude-plugins.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { enabledAdapters } from "./adapters/index.ts";
import { listSkillDirs } from "./adapters/fs-skills.ts";
import { getActiveProfile, loadConfig, loadProfile } from "./config.ts";
import {
  attachCosts,
  COST_FORMULA,
  costSummary,
  formatTok,
  liveTokenTotal,
} from "./cost.ts";
import {
  agentsSkillsPath,
  hubLibrarySkillsDir,
  hubWorkspaceMcpPath,
  hubWorkspaceSkillsDir,
} from "./paths.ts";
import { loadWorkspaceMcpCatalog } from "./profile-mcp.ts";
import { HARNESSES, type HarnessId, type MatrixRow } from "./types.ts";

/** Live packages are recorded before the first migration moves their directories. */
export async function discoverLiveSkills(ads: ReturnType<typeof enabledAdapters>, includeShared = false) {
  const shared = includeShared ? await listSkillDirs([agentsSkillsPath()], "shared") : [];
  const skills = new Map<string, { path: string; flags: Partial<Record<HarnessId, boolean>> }>();
  for (const ad of ads) {
    for (const ref of [...await ad.listSkills(), ...shared]) {
      const skill = skills.get(ref.name) ?? { path: ref.path, flags: {} };
      skill.flags[ad.id] = true;
      skills.set(ref.name, skill);
    }
  }
  return skills;
}

/**
 * Build matrix for a profile workspace:
 * - skill names = that profile's workspace ∪ profile YAML keys (via library)
 * - flags[h] = present in harness owned dir (live projection)
 * - mcp names = profile workspace catalog ∪ profile YAML mcp keys
 * - mcp flags = enabled state from harness MCP files (for names in universe only)
 *
 * Live harness installs that are not in the profile are ignored (sync/apply
 * absorbs them into the active profile separately).
 */
export async function discoverMatrix(opts?: {
  withCosts?: boolean;
  /** Profile whose workspace defines the skill/MCP universe (default: active). */
  profileName?: string;
  /** Include resources installed outside the current workspace when taking a snapshot. */
  includeLive?: boolean;
}): Promise<MatrixRow[]> {
  const withCosts = opts?.withCosts !== false;
  const cfg = await loadConfig();
  const ads = enabledAdapters(cfg.harnesses);
  const profileName =
    opts?.profileName ?? (await getActiveProfile()) ?? undefined;

  const allSkillRoots = [
    ...(profileName ? [hubWorkspaceSkillsDir(profileName)] : []),
    ...(cfg.catalog.skillRoots ?? []),
  ];
  const universe = await listSkillDirs(allSkillRoots, "universe");

  // Profile YAML may reference skills still only in library (e.g. after a bad save).
  let profileDoc: Awaited<ReturnType<typeof loadProfile>> | undefined;
  if (profileName) {
    try {
      profileDoc = await loadProfile(profileName);
      const seen = new Set(universe.map((s) => s.name));
      for (const name of Object.keys(profileDoc.skills)) {
        if (seen.has(name)) continue;
        const lib = join(hubLibrarySkillsDir(), name);
        const ws = join(hubWorkspaceSkillsDir(profileName), name);
        const path = existsSync(join(ws, "SKILL.md"))
          ? ws
          : existsSync(join(lib, "SKILL.md"))
            ? lib
            : undefined;
        if (!path) continue;
        universe.push({ name, path, source: `profile:${profileName}` });
        seen.add(name);
      }
    } catch {
      // no profile file yet
    }
  }

  const liveSkills = await discoverLiveSkills(ads, opts?.includeLive);
  if (opts?.includeLive) {
    for (const [name, skill] of liveSkills) {
      universe.push({ name, path: skill.path, source: "live" });
    }
  }

  const skillMap = new Map<string, Partial<Record<HarnessId, boolean>>>();
  const skillBasis = new Map<string, string>();
  for (const s of universe) {
    const flags: Partial<Record<HarnessId, boolean>> = {};
    for (const ad of ads) {
      flags[ad.id] = liveSkills.get(s.name)?.flags[ad.id] ?? false;
    }
    skillMap.set(s.name, flags);
    skillBasis.set(s.name, s.path);
  }

  const mcpMap = new Map<string, Partial<Record<HarnessId, boolean>>>();
  const mcpBasis = new Map<string, string>();

  if (profileName) {
    const local = await loadWorkspaceMcpCatalog(profileName);
    for (const name of Object.keys(local.mcpServers)) {
      const flags: Partial<Record<HarnessId, boolean>> = {};
      for (const ad of ads) flags[ad.id] = false;
      mcpMap.set(name, flags);
      mcpBasis.set(name, hubWorkspaceMcpPath(profileName));
    }
    for (const name of Object.keys(profileDoc?.mcp ?? {})) {
      if (mcpMap.has(name)) continue;
      const flags: Partial<Record<HarnessId, boolean>> = {};
      for (const ad of ads) flags[ad.id] = false;
      mcpMap.set(name, flags);
      mcpBasis.set(name, `profile:${profileName}`);
    }
  }

  // Fill flags only for MCP names already in this profile's universe.
  for (const ad of ads) {
    const mcps = await ad.listMcp();
    for (const m of mcps) {
      if (!mcpMap.has(m.name)) {
        if (!opts?.includeLive) continue;
        mcpMap.set(m.name, {});
        mcpBasis.set(m.name, m.source);
      }
      const flags = mcpMap.get(m.name)!;
      flags[ad.id] = m.enabled;
      mcpMap.set(m.name, flags);
    }
  }

  for (const [name, flags] of mcpMap) {
    for (const ad of ads) {
      if (flags[ad.id] === undefined) flags[ad.id] = false;
    }
    mcpMap.set(name, flags);
  }

  const rows: MatrixRow[] = [];
  for (const [name, flags] of [...skillMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    rows.push({
      kind: "skill",
      name,
      flags,
      basis: skillBasis.get(name),
    });
  }
  for (const [name, flags] of [...mcpMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    rows.push({
      kind: "mcp",
      name,
      flags,
      basis: mcpBasis.get(name),
    });
  }
  if (ads.some((ad) => ad.id === "claude")) {
    const plugins = await listClaudePlugins();
    for (const name of Object.keys(profileDoc?.plugins ?? {})) {
      if (!plugins.has(name)) plugins.set(name, false);
    }
    for (const skill of await listClaudePluginSkills()) {
      rows.push({ kind: "skill", name: skill.name, plugin: skill.plugin, flags: { claude: plugins.get(skill.plugin) === true }, basis: skill.path });
    }
    for (const [name, enabled] of [...plugins].sort(([a], [b]) => a.localeCompare(b))) {
      rows.push({ kind: "plugin", name, flags: { claude: enabled }, basis: "Claude Code user plugins" });
    }
  }
  return withCosts ? attachCosts(rows) : rows;
}

export function formatMatrix(rows: MatrixRow[]): string {
  const cols = HARNESSES;
  const header = ["kind", "name", "source", "tok", ...cols].join("\t");
  const lines = rows.map((r) => {
    const cells = cols.map((h) => {
      const v = r.flags[h];
      if (v === undefined) return "-";
      return v ? "●" : "○";
    });
    const tok = r.tokens != null ? String(r.tokens) : "-";
    return [r.kind, r.name, r.plugin ? `plugin:${r.plugin} (inherited)` : "standalone", tok, ...cells].join("\t");
  });
  return [header, ...lines].join("\n");
}

export function formatMatrixFooter(rows: MatrixRow[]): string {
  const s = costSummary(rows);
  return [
    `${s.resources} resources · ~${formatTok(s.liveTokens)} tok live`,
    `  skills: ${s.byKind.skill.count} (~${formatTok(s.byKind.skill.liveTokens)} live)`,
    `  mcp: ${s.byKind.mcp.count} (~${formatTok(s.byKind.mcp.liveTokens)} live)`,
    `  plugins: ${s.byKind.plugin.count} (cost unknown)`,
    `formula: ${COST_FORMULA}`,
  ].join("\n");
}

export { liveTokenTotal, formatTok };
