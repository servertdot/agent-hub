import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  HARNESSES,
  WorkspaceMcpCatalogSchema,
  type HarnessId,
  type WorkspaceMcpCatalog,
  type WorkspaceMcpServer,
  type McpServer,
  type Profile,
} from "./types.ts";
import { hubWorkspaceMcpPath } from "./paths.ts";
import {
  assertMcpAdoptAllowed,
  assertMcpInstallAllowed,
  findMcpOwners,
  type McpOwners,
} from "./ownership.ts";
import { loadMcpCatalog, loadProfile, saveProfile } from "./config.ts";

export type McpCopyOp = {
  action: string;
  status: "ok" | "planned" | "skipped" | "error";
  detail?: string;
};

function cloneMcpServer(server: WorkspaceMcpServer): WorkspaceMcpServer {
  return server.preserveHarnessSettings ? { preserveHarnessSettings: true } : structuredClone(server);
}

function defaultMcpFlags(): Record<HarnessId, boolean> {
  return {
    cursor: true,
    claude: false,
    codex: true,
    pi: true,
    omp: true,
    antigravity: true,
  };
}

export async function loadWorkspaceMcpCatalog(
  profileName: string,
): Promise<WorkspaceMcpCatalog> {
  const path = hubWorkspaceMcpPath(profileName);
  if (!existsSync(path)) return WorkspaceMcpCatalogSchema.parse({ mcpServers: {} });
  const raw = await readFile(path, "utf8");
  return WorkspaceMcpCatalogSchema.parse(parseYaml(raw) ?? { mcpServers: {} });
}

export async function saveWorkspaceMcpCatalog(
  profileName: string,
  catalog: WorkspaceMcpCatalog,
): Promise<string> {
  const path = hubWorkspaceMcpPath(profileName);
  await mkdir(dirname(path), { recursive: true });
  const parsed = WorkspaceMcpCatalogSchema.parse(catalog);
  await writeFile(path, stringifyYaml(parsed), "utf8");
  return path;
}

/** Profile catalog wins; global hub catalog fills gaps (read-only fallback). */
export async function resolveMcpCatalogForProfile(
  profileName: string,
): Promise<WorkspaceMcpCatalog> {
  const local = await loadWorkspaceMcpCatalog(profileName);
  const global = await loadMcpCatalog();
  return WorkspaceMcpCatalogSchema.parse({
    mcpServers: { ...global.mcpServers, ...local.mcpServers },
  });
}

export async function installMcpToProfile(opts: {
  profileName: string;
  name: string;
  server: McpServer;
  dryRun?: boolean;
}): Promise<{ path: string; owners: McpOwners }> {
  const owners = await findMcpOwners(opts.name);
  assertMcpInstallAllowed(opts.name, opts.profileName, owners);
  const path = hubWorkspaceMcpPath(opts.profileName);
  if (opts.dryRun) {
    return { path, owners };
  }
  const cat = await loadWorkspaceMcpCatalog(opts.profileName);
  cat.mcpServers[opts.name] = opts.server;
  await saveWorkspaceMcpCatalog(opts.profileName, cat);
  return { path, owners };
}

export async function removeMcpFromProfile(opts: {
  profileName: string;
  name: string;
  dryRun?: boolean;
}): Promise<{ removed: boolean; path: string }> {
  const path = hubWorkspaceMcpPath(opts.profileName);
  const cat = await loadWorkspaceMcpCatalog(opts.profileName);
  if (!cat.mcpServers[opts.name]) {
    return { removed: false, path };
  }
  if (opts.dryRun) return { removed: true, path };
  delete cat.mcpServers[opts.name];
  await saveWorkspaceMcpCatalog(opts.profileName, cat);
  return { removed: true, path };
}

/** Copy a global-catalog MCP def into the profile workspace catalog. */
export async function adoptMcpFromGlobal(opts: {
  profileName: string;
  name: string;
  dryRun?: boolean;
}): Promise<{ path: string }> {
  const owners = await findMcpOwners(opts.name);
  assertMcpAdoptAllowed(opts.name, opts.profileName, owners);
  const global = await loadMcpCatalog();
  const server = global.mcpServers[opts.name];
  if (!server) throw new Error(`mcp "${opts.name}" missing from global catalog`);
  const path = hubWorkspaceMcpPath(opts.profileName);
  if (opts.dryRun) return { path };
  const cat = await loadWorkspaceMcpCatalog(opts.profileName);
  cat.mcpServers[opts.name] = server;
  await saveWorkspaceMcpCatalog(opts.profileName, cat);
  return { path };
}

/** Names known to a profile: workspace catalog ∪ profile.mcp enable keys. */
export async function listProfileMcpNames(
  profileName: string,
): Promise<string[]> {
  const local = await loadWorkspaceMcpCatalog(profileName);
  const names = new Set(Object.keys(local.mcpServers));
  try {
    const profile = await loadProfile(profileName);
    for (const n of Object.keys(profile.mcp)) names.add(n);
  } catch {
    // missing profile yaml — workspace keys only
  }
  return [...names].sort();
}

/**
 * Copy MCP server def(s) + enable flags from one profile into another.
 * Source kept. Resolves defs from source workspace, else global catalog.
 * Does not call install conflict checks (same as skill copy).
 */
export async function copyMcpBetweenProfiles(opts: {
  fromProfile: string;
  toProfile: string;
  names: string[];
  dryRun?: boolean;
}): Promise<{ ops: McpCopyOp[]; copied: string[]; skipped: string[] }> {
  const dryRun = opts.dryRun ?? false;
  const ops: McpCopyOp[] = [];
  const copied: string[] = [];
  const skipped: string[] = [];

  if (opts.fromProfile === opts.toProfile) {
    throw new Error("from and to profiles must differ");
  }

  const fromProfile = await loadProfile(opts.fromProfile);
  let toProfile: Profile = await loadProfile(opts.toProfile).catch(
    async () => {
      const blank: Profile = {
        name: opts.toProfile,
        description: `workspace ${opts.toProfile}`,
        skills: {},
        mcp: {},
      };
      if (!dryRun) await saveProfile(blank);
      return blank;
    },
  );

  const fromLocal = await loadWorkspaceMcpCatalog(opts.fromProfile);
  const resolved = await resolveMcpCatalogForProfile(opts.fromProfile);
  let toLocal = await loadWorkspaceMcpCatalog(opts.toProfile);
  let catalogDirty = false;
  let profileDirty = false;

  for (const name of opts.names) {
    const inFromWorkspace = Boolean(fromLocal.mcpServers[name]);
    const inFromProfile = Boolean(fromProfile.mcp[name]);
    if (!inFromWorkspace && !inFromProfile) {
      ops.push({
        action: "mcp-copy",
        status: "skipped",
        detail: `${name} not in profile ${opts.fromProfile}`,
      });
      skipped.push(name);
      continue;
    }

    const server = fromLocal.mcpServers[name] ?? resolved.mcpServers[name];
    if (!server) {
      ops.push({
        action: "mcp-copy",
        status: "skipped",
        detail: `${name} has no server def (workspace or global catalog)`,
      });
      skipped.push(name);
      continue;
    }

    const alreadyInTarget = Boolean(toLocal.mcpServers[name]);
    if (alreadyInTarget) {
      ops.push({
        action: "mcp-copy",
        status: "ok",
        detail: `${name} already in ${opts.toProfile}`,
      });
      skipped.push(name);
      if (!dryRun && !toProfile.mcp[name] && fromProfile.mcp[name]) {
        toProfile = {
          ...toProfile,
          mcp: {
            ...toProfile.mcp,
            [name]: { ...fromProfile.mcp[name]! },
          },
        };
        profileDirty = true;
      }
      continue;
    }

    if (dryRun) {
      ops.push({
        action: "mcp-copy",
        status: "planned",
        detail: `would copy ${name} ${opts.fromProfile} → ${opts.toProfile}`,
      });
      copied.push(name);
      continue;
    }

    toLocal = {
      ...toLocal,
      mcpServers: {
        ...toLocal.mcpServers,
        [name]: cloneMcpServer(server),
      },
    };
    catalogDirty = true;

    const flags = fromProfile.mcp[name] ?? defaultMcpFlags();
    // ensure all harness keys present
    const full: Record<HarnessId, boolean> = { ...defaultMcpFlags() };
    for (const id of HARNESSES) {
      if (flags[id] !== undefined) full[id] = Boolean(flags[id]);
    }
    toProfile = {
      ...toProfile,
      mcp: { ...toProfile.mcp, [name]: full },
    };
    profileDirty = true;
    copied.push(name);
    ops.push({
      action: "mcp-copy",
      status: "ok",
      detail: `${name} → workspace ${opts.toProfile}`,
    });
  }

  if (!dryRun) {
    if (catalogDirty) await saveWorkspaceMcpCatalog(opts.toProfile, toLocal);
    if (profileDirty) await saveProfile(toProfile);
  }

  return { ops, copied, skipped };
}

export function formatMcpCopyOps(ops: McpCopyOp[]): string {
  return ops
    .map((op) => {
      const pad = op.status.padEnd(8);
      return `${pad} ${op.action} — ${op.detail ?? ""}`;
    })
    .join("\n");
}
