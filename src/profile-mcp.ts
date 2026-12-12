import { stringify as stringifyYaml } from "yaml";
import { isDeepStrictEqual } from "node:util";
import {
  HARNESSES,
  WorkspaceMcpCatalogSchema,
  McpServerSchema,
  type HarnessId,
  type WorkspaceMcpCatalog,
  type WorkspaceMcpServer,
  type McpServer,
} from "./types.ts";
import { hubWorkspaceMcpPath } from "./paths.ts";
import {
  assertMcpAdoptAllowed,
  assertMcpInstallAllowed,
  findMcpOwners,
  type McpOwners,
} from "./ownership.ts";
import {
  destinationProfile,
  targetFlags,
  loadMcpCatalog,
  loadProfile,
  loadProfileIfExists,
  parseDocument,
  saveProfile,
  validateWorkspace,
} from "./config.ts";
import { readText, writeText } from "./changes.ts";
import { canSnapshotMcpServer } from "./secrets.ts";
import { checkedName } from "./names.ts";
import { checkSupport } from "./mcp-input.ts";
import { copyFlags, type CopyOptions, type WorkspaceOp } from "./workspace.ts";

export async function loadWorkspaceMcpCatalog(profileName: string): Promise<WorkspaceMcpCatalog> {
  validateWorkspace(profileName);
  const path = hubWorkspaceMcpPath(profileName);
  return parseDocument(path, (await readText(path)) ?? "{}", WorkspaceMcpCatalogSchema);
}

export async function saveWorkspaceMcpCatalog(profileName: string, catalog: WorkspaceMcpCatalog) {
  const path = hubWorkspaceMcpPath(profileName);
  await loadWorkspaceMcpCatalog(profileName);
  const parsed = WorkspaceMcpCatalogSchema.safeParse(catalog);
  if (!parsed.success) throw new Error(`Invalid MCP catalog: ${path}`);
  await writeText(path, stringifyYaml(parsed.data));
  return path;
}

export function resolveDefinition(
  local: WorkspaceMcpServer | undefined,
  id: HarnessId,
  fallback?: McpServer,
) {
  if (!local) return fallback;
  const { byHarness, preserveHarnessSettings, ...common } = local;
  const override = byHarness?.[id];
  if (override) return override;
  if (preserveHarnessSettings) return { preserveHarnessSettings: true as const };
  return common.command || common.url ? common : fallback;
}

export async function resolveMcpCatalogForProfile(profileName: string): Promise<WorkspaceMcpCatalog> {
  const local = await loadWorkspaceMcpCatalog(profileName);
  const global = await loadMcpCatalog();
  return { mcpServers: { ...global.mcpServers, ...local.mcpServers } };
}

function requirePortable(name: string, server: McpServer) {
  if (!canSnapshotMcpServer(name, server))
    throw new Error(
      `Cannot safely store MCP "${name}". Use environment references or keep credentials locally.`,
    );
}

export function requirePortableWorkspaceServer(name: string, server: WorkspaceMcpServer) {
  const { byHarness, preserveHarnessSettings, ...common } = server;
  if (common.command || common.url) requirePortable(name, common);
  for (const def of Object.values(byHarness ?? {}))
    if (!("preserveHarnessSettings" in def)) requirePortable(name, def);
}

export async function installMcpBatch(
  profileName: string,
  servers: [string, McpServer][],
  dryRun = false,
  harness?: HarnessId,
) {
  const profile = await destinationProfile(profileName);
  const catalog = await loadWorkspaceMcpCatalog(profileName);
  const harnesses = await targetFlags(harness);
  const owners = new Map<string, McpOwners>();
  for (const [name, server] of servers) {
    checkedName(name);
    const parsed = McpServerSchema.safeParse(server);
    if (!parsed.success) throw new Error(`Invalid MCP definition: ${name}`);
    requirePortable(name, parsed.data);
    for (const id of HARNESSES) if (harnesses[id]) checkSupport(name, parsed.data, id);
    const found = await findMcpOwners(name);
    assertMcpInstallAllowed(name, profileName, found);
    owners.set(name, found);
    catalog.mcpServers[name] = parsed.data;
    profile.mcp[name] = harnesses;
  }
  if (!dryRun) {
    await saveWorkspaceMcpCatalog(profileName, catalog);
    await saveProfile(profile);
  }
  return { path: hubWorkspaceMcpPath(profileName), owners };
}

export async function installMcpToProfile(opts: {
  profileName: string;
  name: string;
  server: McpServer;
  dryRun?: boolean;
}) {
  const batch = await installMcpBatch(opts.profileName, [[opts.name, opts.server]], opts.dryRun);
  return { path: batch.path, owners: batch.owners.get(opts.name)! };
}

export async function removeMcpFromProfile(opts: { profileName: string; name: string; dryRun?: boolean }) {
  checkedName(opts.name);
  await loadProfile(opts.profileName);
  const path = hubWorkspaceMcpPath(opts.profileName);
  const cat = await loadWorkspaceMcpCatalog(opts.profileName);
  if (!cat.mcpServers[opts.name]) return { removed: false, path };
  if (!opts.dryRun) {
    delete cat.mcpServers[opts.name];
    await saveWorkspaceMcpCatalog(opts.profileName, cat);
  }
  return { removed: true, path };
}

export async function adoptMcpFromGlobal(opts: {
  profileName: string;
  name: string;
  dryRun?: boolean;
  harness?: HarnessId;
}) {
  checkedName(opts.name);
  const profile = await destinationProfile(opts.profileName);
  const owners = await findMcpOwners(opts.name);
  assertMcpAdoptAllowed(opts.name, opts.profileName, owners);
  const server = (await loadMcpCatalog()).mcpServers[opts.name]!;
  const cat = await loadWorkspaceMcpCatalog(opts.profileName);
  const harnesses = await targetFlags(opts.harness);
  requirePortable(opts.name, server);
  for (const id of HARNESSES) if (harnesses[id]) checkSupport(opts.name, server, id);
  if (!opts.dryRun) {
    cat.mcpServers[opts.name] = server;
    profile.mcp[opts.name] = harnesses;
    await saveWorkspaceMcpCatalog(opts.profileName, cat);
    await saveProfile(profile);
  }
  return { path: hubWorkspaceMcpPath(opts.profileName) };
}

export async function listProfileMcpNames(profileName: string): Promise<string[]> {
  const local = await loadWorkspaceMcpCatalog(profileName);
  const profile = await loadProfileIfExists(profileName);
  return [...new Set([...Object.keys(local.mcpServers), ...Object.keys(profile?.mcp ?? {})])].sort();
}

export async function copyMcpBetweenProfiles(opts: CopyOptions) {
  if (opts.fromProfile === opts.toProfile) throw new Error("from and to profiles must differ");
  const source = opts.draft ?? (await loadProfile(opts.fromProfile));
  const target = await destinationProfile(opts.toProfile);
  const local = await loadWorkspaceMcpCatalog(opts.fromProfile);
  const global = await loadMcpCatalog();
  const dest = await loadWorkspaceMcpCatalog(opts.toProfile);
  const copied: string[] = [],
    skipped: string[] = [];
  const ops: WorkspaceOp[] = [];
  for (const name of opts.names) {
    checkedName(name);
    const server = local.mcpServers[name] ?? (source.mcp[name] && global.mcpServers[name]);
    if (!server) {
      skipped.push(name);
      ops.push({
        action: "mcp-copy",
        status: "skipped",
        detail: `${name} has no definition in ${opts.fromProfile}`,
      });
      continue;
    }
    const flags = copyFlags(source.mcp[name], target.mcp[name], opts.harnesses);
    requirePortableWorkspaceServer(name, server);
    const existing = dest.mcpServers[name];
    if (existing && !isDeepStrictEqual(existing, server))
      throw new Error(`MCP conflict: ${name} in ${opts.toProfile}`);
    for (const id of HARNESSES) {
      const def = resolveDefinition(server, id, global.mcpServers[name]);
      if (flags[id] && def && !("preserveHarnessSettings" in def)) checkSupport(name, def, id);
    }
    dest.mcpServers[name] = structuredClone(server);
    target.mcp[name] = flags;
    copied.push(name);
    ops.push({
      action: "mcp-copy",
      status: opts.dryRun ? "planned" : "ok",
      detail: `${name} → workspace ${opts.toProfile}`,
    });
  }
  if (!opts.dryRun && copied.length) {
    await saveWorkspaceMcpCatalog(opts.toProfile, dest);
    await saveProfile(target);
  }
  return { ops, copied, skipped };
}

export { formatWorkspaceOps as formatMcpCopyOps } from "./workspace.ts";
