import { dirname, join, resolve } from "node:path";
import { readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { listClaudePlugins, listClaudePluginSkills } from "./claude-plugins.ts";
import { capabilities, clientFound, enabledAdapters, hasConfiguration } from "./adapters/index.ts";
import { listSkillDirs } from "./adapters/fs-skills.ts";
import { projectRoot, readJsonMcpFile } from "./adapters/json-mcp.ts";
import { readTomlMcpServers } from "./adapters/toml-mcp.ts";
import { getActiveProfile, loadConfig, loadMcpCatalog, loadProfileIfExists } from "./config.ts";
import {
  attachCosts,
  COST_FORMULA,
  costSummary,
  formatTok,
  liveTokenTotal,
  parseFrontmatter,
} from "./cost.ts";
import {
  agentsSkillsPath,
  expandHome,
  harnessPaths,
  harnessSkillDir,
  hubDir,
  hubLibrarySkillsDir,
  hubMcpCatalogPath,
  hubWorkspaceMcpPath,
  hubWorkspaceSkillsDir,
} from "./paths.ts";
import { loadWorkspaceMcpCatalog } from "./profile-mcp.ts";
import { HARNESSES, type HarnessId, type MatrixRow, type Profile, type SkillRef } from "./types.ts";
import { currentChanges, entries, original, readText, stat } from "./changes.ts";
import { checkedName, within } from "./names.ts";

export async function discoverLiveSkills(ads: ReturnType<typeof enabledAdapters>, includeShared = false) {
  const shared = includeShared ? await listSkillDirs([agentsSkillsPath()], "shared") : [];
  const skills = new Map<string, { path: string; flags: Partial<Record<HarnessId, boolean>> }>();
  for (const ad of ads) {
    for (const ref of [...(await ad.listSkills()), ...shared]) {
      const skill = skills.get(ref.name) ?? { path: ref.path, flags: {} };
      skill.flags[ad.id] = true;
      skills.set(ref.name, skill);
    }
  }
  return skills;
}

type DiscoverOptions = {
  profileName?: string;
  profile?: Profile;
  withCosts?: boolean;
  includeLive?: boolean;
  targets?: HarnessId[];
  project?: string;
};

export async function readNativeServers(id: HarnessId) {
  const file = harnessPaths(id).mcpFiles[0]!;
  const servers =
    id === "codex"
      ? readTomlMcpServers((await readText(file)) ?? "")
      : ((await readJsonMcpFile(file)).mcpServers ?? {});
  for (const key of Object.keys(servers)) checkedName(key, "MCP");
  return servers;
}

export function clientNote(id: HarnessId, project?: string, enabled = true) {
  if (id === "cursor" && project && !enabled)
    return "CLI project flag only · IDE mismatch in 3.34.8, server can still connect. Disable it separately in Cursor Settings > Tools & MCP. Current session unverified.";
  const capability = capabilities[id];
  const limit =
    capability.scope !== "user" && !project ? "no project selected, project state unknown. " : "";
  return `unverified · ${limit}${capability.check}`;
}

export function isHubLink(path: string) {
  const image = currentChanges()?.edits.get(resolve(path))?.image;
  if (image) return image.type === "link" && within(hubDir(), image.target);
  return stat(path)?.isSymbolicLink() && within(hubDir(), resolve(dirname(path), readlinkSync(path)));
}

export async function snapshot(opts: DiscoverOptions = {}) {
  const cfg = await loadConfig();
  const active = await getActiveProfile();
  const name = opts.profile?.name ?? opts.profileName ?? active;
  const profile = opts.profile ?? (name ? await loadProfileIfExists(name) : undefined);
  const project = await projectRoot(opts.project);
  const ids = opts.targets ?? HARNESSES.filter((id) => cfg.harnesses[id]);
  const clients = HARNESSES.map((id) => ({
    id,
    configured: hasConfiguration(id),
    found: clientFound(id),
    managed: ids.includes(id),
  }));
  const ads = enabledAdapters(Object.fromEntries(HARNESSES.map((id) => [id, ids.includes(id)])));
  const live = await Promise.all(
    ads.map(async (ad) => {
      const skills = await ad.listSkills();
      const dir = harnessSkillDir(ad.id);
      const installed = new Set(skills.map((s) => s.name));
      const dangling = (await entries(dir)).filter(
        (n) => !n.startsWith(".") && !installed.has(n) && isHubLink(join(dir, n)),
      );
      return {
        ad,
        skills,
        dangling,
        mcp: await ad.listMcp(project),
        servers: await readNativeServers(ad.id),
      };
    }),
  );
  const workspace = name ? await listSkillDirs([hubWorkspaceSkillsDir(name)], "workspace") : [];
  const library = await listSkillDirs([hubLibrarySkillsDir()], "library");
  const roots = (
    await Promise.all(cfg.catalog.skillRoots.map((root) => listSkillDirs([expandHome(root)], "skillRoots")))
  ).flat();
  const shared = await listSkillDirs([agentsSkillsPath()], "shared");
  const local = name ? await loadWorkspaceMcpCatalog(name) : { mcpServers: {} };
  const global = await loadMcpCatalog();
  const refs = new Map<string, SkillRef[]>();
  for (const ref of [...workspace, ...library, ...roots, ...shared, ...live.flatMap((h) => h.skills)]) {
    const group = refs.get(ref.name) ?? [];
    group.push(ref);
    refs.set(ref.name, group);
  }
  const rows: MatrixRow[] = [];
  const skills = new Set([
    ...refs.keys(),
    ...live.flatMap((h) => h.dangling),
    ...Object.keys(profile?.skills ?? {}),
  ]);
  for (const skill of [...skills].sort()) {
    const sources = refs.get(skill) ?? [];
    const source = sources[0];
    const flags: MatrixRow["flags"] = {};
    const sharedLive = shared.some((s) => s.name === skill);
    for (const { ad, skills } of live) flags[ad.id] = sharedLive || skills.some((s) => s.name === skill);
    const diagnostics: string[] = [];
    for (const h of live) if (h.dangling.includes(skill)) diagnostics.push("broken Hub link · " + h.ad.id);
    if (!source) diagnostics.push("missing package · install or disable");
    const owner = source?.source.split(":")[0];
    let metadataName: string | undefined;
    if (source) {
      const dir = original(source.path);
      if (dir) {
        const head = await readFile(join(dir, "SKILL.md"), "utf8");
        metadataName = parseFrontmatter(head).name;
      }
    }
    rows.push({
      kind: "skill",
      name: skill,
      flags,
      basis: source?.path,
      sources,
      metadataName,
      owner,
      outside: !profile?.skills[skill] && owner !== "workspace",
      diagnostics,
    });
  }
  const servers = new Set([
    ...Object.keys(local.mcpServers),
    ...Object.keys(global.mcpServers),
    ...Object.keys(profile?.mcp ?? {}),
    ...live.flatMap((h) => h.mcp.map((m) => m.name)),
  ]);
  for (const server of [...servers].sort()) {
    const flags: MatrixRow["flags"] = {},
      notes: MatrixRow["clients"] = {};
    const sources: SkillRef[] = [];
    if (name && Object.hasOwn(local.mcpServers, server))
      sources.push({ name: server, path: hubWorkspaceMcpPath(name), source: "workspace" });
    if (global.mcpServers[server])
      sources.push({ name: server, path: hubMcpCatalogPath(), source: "catalog" });
    for (const { ad, mcp } of live) {
      const entry = mcp.find((m) => m.name === server);
      flags[ad.id] = !!entry?.enabled;
      if (entry) {
        sources.push({ name: server, path: harnessPaths(ad.id).mcpFiles[0]!, source: ad.id });
        notes[ad.id] = clientNote(ad.id, project, entry.enabled);
      }
    }
    rows.push({
      kind: "mcp",
      name: server,
      flags,
      sources,
      basis: sources[0]?.path,
      owner: sources[0]?.source,
      outside: !profile?.mcp[server] && !Object.hasOwn(local.mcpServers, server),
      clients: notes,
      diagnostics: sources.length ? [] : ["missing definition · install or disable"],
    });
  }
  if (ids.includes("claude")) {
    const installed = await listClaudePlugins();
    const plugins = new Set([...installed.keys(), ...Object.keys(profile?.plugins ?? {})]);
    for (const skill of await listClaudePluginSkills()) {
      rows.push({
        kind: "skill",
        name: skill.name,
        plugin: skill.plugin,
        owner: skill.plugin,
        flags: { claude: installed.get(skill.plugin) === true },
        basis: skill.path,
      });
    }
    for (const plugin of [...plugins].sort()) {
      checkedName(plugin, "plugin");
      rows.push({
        kind: "plugin",
        name: plugin,
        flags: { claude: installed.get(plugin) === true },
        owner: "claude",
        basis: "Claude Code user plugins",
        diagnostics: installed.has(plugin) ? [] : ["plugin not installed"],
      });
    }
  }
  return {
    cfg,
    profile,
    active,
    clients,
    live,
    shared,
    workspace,
    library,
    roots,
    local,
    global,
    project,
    rows: opts.withCosts === false ? rows : await attachCosts(rows),
  };
}

export async function discoverMatrix(opts?: DiscoverOptions) {
  return (await snapshot(opts)).rows;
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
    return [
      r.kind,
      r.name,
      r.plugin
        ? `plugin:${r.plugin} (inherited)`
        : [
            r.owner,
            r.metadataName,
            r.outside && "outside profile",
            r.diagnostics?.join(", "),
            r.basis,
            ...Object.values(r.clients ?? {}),
          ]
            .filter(Boolean)
            .join(" · "),
      tok,
      ...cells,
    ].join("\t");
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
