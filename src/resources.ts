import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { adapters } from "./adapters/index.ts";
import { projectRoot } from "./adapters/json-mcp.ts";
import { currentChanges, present, removePath, stat, StalePlan } from "./changes.ts";
import { loadConfig, loadMcpCatalog, validateWorkspace } from "./config.ts";
import { HEAD_CAP, parseFrontmatter } from "./cost.ts";
import { isHubLink, readNativeServers } from "./discover.ts";
import { isProtected, loadDecisions, mcpFingerprint, saveDecision, type InboxEntry } from "./inbox.ts";
import {
  canonicalServer,
  checkSupport,
  liveDefinition,
  mcpDifferences,
  normalizeServer,
  readMcpEntries,
  record,
  unsupportedTransport,
} from "./mcp-input.ts";
import { checkedName, within } from "./names.ts";
import { findMcpOwners, findSkillOwners } from "./ownership.ts";
import {
  agentsSkillsPath,
  expandHome,
  harnessPaths,
  harnessSkillDir,
  hubLibrarySkillsDir,
  hubWorkspaceSkillsDir,
  resolveSkillInstallPath,
} from "./paths.ts";
import { loadWorkspaceMcpCatalog, resolveDefinition, saveWorkspaceMcpCatalog } from "./profile-mcp.ts";
import { canSnapshotMcpServer } from "./secrets.ts";
import { skillDifferences, skillRoot, skillVersion } from "./skill-contents.ts";
import { HARNESSES, type HarnessFlags, type HarnessId, type McpServer, type Profile } from "./types.ts";
import { resolveSkillSource } from "./workspace.ts";

export type InstallSource =
  | { kind: "skill" | "library"; path: string }
  | { kind: "mcp"; path: string; name?: string }
  | { kind: "inbox"; entry: InboxEntry };

export type InstallItem = {
  source: InstallSource;
  kind: "skill" | "mcp";
  name: string;
  path: string;
  description: string;
  fields: string[];
  conflict: boolean;
  hasCurrent: boolean;
  missing: string[];
  unsupported: HarnessId[];
  blocked?: string;
  fingerprint: string;
};

export type InstallOptions = {
  /** Keep skips live conflicts. Current explicitly projects the workspace over them. */
  choice?: "keep" | "current" | "replace" | "defer";
  as?: string;
  apply?: boolean;
  moveShared?: boolean;
  project?: string;
};

function missingVariables(server: McpServer) {
  const missing = new Set<string>();
  for (const value of [
    server.command,
    server.cwd,
    server.url,
    ...(server.args ?? []),
    ...Object.values(server.env ?? {}),
    ...Object.values(server.headers ?? {}),
  ]) {
    if (!value) continue;
    for (const match of value.matchAll(/\$(?:\{(?:env:)?([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g)) {
      const name = (match[1] ?? match[2])!;
      if (!process.env[name]) missing.add(name);
    }
  }
  return [...missing].sort();
}

function label(value: unknown, fallback: string) {
  return typeof value === "string" && value.trim()
    ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim()
    : fallback;
}

function itemFor(
  source: InstallSource,
  kind: InstallItem["kind"],
  name: string,
  path: string,
): InstallItem {
  return {
    source,
    kind,
    name: checkedName(name),
    path,
    description: "",
    fields: [],
    conflict: false,
    hasCurrent: false,
    missing: [],
    unsupported: [],
    fingerprint: "",
  };
}

function differences(item: InstallItem, owner: string, fields: string[]) {
  for (const field of fields) item.fields.push(owner + " · " + field);
  if (fields.length) item.conflict = true;
}

function occupied(path: string) {
  return !!stat(path) || present(path);
}

async function inspectSkill(profile: Profile, source: InstallSource, ids: HarnessId[]) {
  const path =
    source.kind === "inbox"
      ? source.entry.path
      : source.kind === "library"
        ? join(hubLibrarySkillsDir(), checkedName(source.path))
        : resolveSkillInstallPath(source.path);
  const name = checkedName(basename(path));
  if (source.kind === "inbox") {
    const { entry } = source;
    const dir = entry.source === "agents" ? agentsSkillsPath() : harnessSkillDir(entry.source);
    if (name !== entry.name || path !== join(dir, name)) throw new StalePlan(path);
  }
  const item = itemFor(source, "skill", name, path);
  if (!present(join(path, "SKILL.md"))) throw new Error("Missing SKILL.md in " + path);
  item.fingerprint = skillVersion(path);
  if (source.kind === "inbox" && source.entry.fingerprint !== item.fingerprint)
    throw new StalePlan(path);
  const text = await readFile(join(skillRoot(path), "SKILL.md"), "utf8");
  const meta = parseFrontmatter(text.slice(0, HEAD_CAP));
  item.description = label(meta.description, "Skill package");
  if (meta.name && meta.name !== name)
    item.description = label(meta.name, name) + " · " + item.description;
  const current = await resolveSkillSource(name, profile.name);
  if (current) {
    item.hasCurrent = true;
    differences(item, "profile", await skillDifferences(current, path));
  } else {
    for (const owner of (await findSkillOwners(name)).profiles)
      differences(item, "profile " + owner, ["name in use"]);
  }
  for (const id of ids) {
    const live = join(harnessSkillDir(id), name);
    if (!occupied(live)) continue;
    const fields = present(join(live, "SKILL.md")) ? await skillDifferences(live, path) : ["occupied"];
    differences(item, id, fields);
  }
  return item;
}

async function readServers(source: InstallSource): Promise<[string, unknown][]> {
  if (source.kind === "mcp") return readMcpEntries(resolve(expandHome(source.path)), source.name);
  if (source.kind !== "inbox" || source.entry.source === "agents")
    throw new Error("Expected an MCP file or server");
  const { entry } = source;
  if (!entry.server)
    throw new Error("Keep this MCP local or import a safe definition with environment references.");
  const id = source.entry.source;
  if (harnessPaths(id).mcpFiles[0] !== entry.path) throw new StalePlan(entry.path);
  const actual = (await readNativeServers(id))[entry.name];
  const live = (await adapters[id].listMcp(entry.project)).find((ref) => ref.name === entry.name);
  if (
    !actual ||
    !live ||
    mcpFingerprint(live.enabled, normalizeServer(entry.name, actual)) !== entry.fingerprint
  )
    throw new StalePlan(entry.path);
  return [[entry.name, actual]];
}

/** Only names, paths, differences and non-sensitive metadata leave the input boundary. */
export async function inspectResources(
  profile: Profile,
  source: InstallSource,
  ids: HarnessId[],
): Promise<InstallItem[]> {
  validateWorkspace(profile.name);
  if (source.kind === "inbox" && source.entry.readOnly)
    throw new Error("Managed by its original provider");
  if (source.kind !== "mcp" && !(source.kind === "inbox" && source.entry.kind === "mcp"))
    return [await inspectSkill(profile, source, ids)];
  const path = source.kind === "inbox" ? source.entry.path : resolve(expandHome(source.path));
  const local = await loadWorkspaceMcpCatalog(profile.name);
  const global = await loadMcpCatalog();
  const targets = await Promise.all(ids.map(async (id) => [id, await readNativeServers(id)] as const));
  const out: InstallItem[] = [];
  for (const [name, raw] of await readServers(source)) {
    const item = itemFor(source, "mcp", name, path);
    out.push(item);
    let server: McpServer;
    try {
      server = normalizeServer(name, raw);
    } catch {
      item.blocked = "Invalid MCP definition for " + name;
      continue;
    }
    if (!canSnapshotMcpServer(name, server)) {
      item.blocked = "Cannot safely store " + name + ". Keep local or use environment references.";
      continue;
    }
    item.fingerprint = createHash("sha256")
      .update(JSON.stringify(canonicalServer(server)))
      .digest("hex");
    item.description = label(
      record(raw) && raw.description,
      server.type ?? (server.command ? "stdio" : "HTTP"),
    );
    item.missing = missingVariables(server);
    item.unsupported = HARNESSES.filter((id) => unsupportedTransport(server, id));
    const saved = local.mcpServers[name];
    const fallback = global.mcpServers[name];
    item.hasCurrent = !!(saved || fallback);
    if (!item.hasCurrent) {
      for (const owner of (await findMcpOwners(name)).profiles)
        differences(item, "profile " + owner, ["name in use"]);
    }
    for (const [id, servers] of targets) {
      const current = resolveDefinition(saved, id, fallback);
      if (current)
        differences(
          item,
          "profile/" + id,
          "preserveHarnessSettings" in current ? ["local settings"] : mcpDifferences(current, server),
        );
      if (!servers[name]) continue;
      const live = liveDefinition(name, servers[name]);
      differences(item, id, live ? mcpDifferences(live, server, id) : ["invalid local definition"]);
    }
  }
  return out;
}

async function stageSkill(
  profile: Profile,
  item: InstallItem,
  name: string,
  ids: HarnessId[],
  options: InstallOptions,
) {
  const files = currentChanges()!;
  const existing = await resolveSkillSource(name, profile.name);
  const keep = options.choice === "current" || (options.choice === "keep" && !!existing);
  const path = keep ? existing : item.path;
  if (!path) throw new Error("No saved skill " + name + ". Choose a source or another name.");
  const root = skillRoot(path);
  const dest = join(hubWorkspaceSkillsDir(profile.name), name);
  if (occupied(dest) && !present(join(dest, "SKILL.md"))) throw new Error("Occupied, kept " + dest);
  const targets: HarnessId[] = [];
  const displace: string[] = [];
  for (const id of ids) {
    const live = join(harnessSkillDir(id), name);
    if (occupied(live)) {
      if (!present(join(live, "SKILL.md"))) throw new Error("Occupied, kept " + live);
      const changes = await skillDifferences(live, path);
      if (changes.length && options.choice === "keep") {
        files.warnings.push("Keeping different local package " + live);
        if ((item.source.kind !== "inbox" || item.source.entry.source !== id) && !isHubLink(live)) {
          await saveDecision(
            { kind: "skill", name, source: id, path: live, fingerprint: skillVersion(live) },
            "local",
          );
          files.descriptions.push("Keep local · " + live + " · review in Inbox exceptions");
        }
        continue;
      }
      if (options.apply && !isHubLink(live)) displace.push(live);
    }
    targets.push(id);
  }
  if (!targets.length) return targets;
  // Stage the copy before changing the source into a projection. Never
  // follow a workspace link when replacing an existing private package.
  if (!keep && (!occupied(dest) || (await skillDifferences(dest, path)).length)) {
    if (within(root, dest)) throw new Error("Cannot copy a package into itself: " + dest);
    files.stage(dest, { type: "copy", source: root });
    files.descriptions.push("Copy package " + path + " → " + dest);
  }
  for (const live of displace) {
    await removePath(live);
    files.descriptions.push("Replace local package with profile link " + live);
  }
  if (item.path === join(agentsSkillsPath(), item.name)) {
    if (options.moveShared && options.apply) {
      if (keep || name !== item.name)
        throw new Error("Keep the shared source when saving an alternate version.");
      if (isProtected(await loadDecisions(), "skill", name, "agents"))
        throw new Error("Review the shared skill exception first.");
      await removePath(item.path);
      files.descriptions.push("Move out of shared skills " + item.path + " · affects other clients");
    } else {
      if (options.moveShared) files.warnings.push("Move requires apply · saving a profile copy only");
      files.warnings.push("Shared skill kept for other clients at " + item.path);
    }
  }
  return targets;
}

/** A common definition would replace the configuration even of a disabled
 * server at the next full apply. Never infer that an unreadable client is empty. */
async function hasUnselectedServer(name: string, targets: HarnessId[]) {
  for (const id of HARNESSES) {
    if (targets.includes(id)) continue;
    try {
      if (Object.hasOwn(await readNativeServers(id), name)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

async function stageMcp(
  profile: Profile,
  item: InstallItem,
  name: string,
  ids: HarnessId[],
  options: InstallOptions,
) {
  const files = currentChanges()!;
  const raw = (await readServers(item.source)).find(([key]) => key === item.name)?.[1];
  const server = normalizeServer(name, raw);
  if (!canSnapshotMcpServer(name, server)) throw new Error("Use environment references for " + name);
  const local = await loadWorkspaceMcpCatalog(profile.name);
  const saved = local.mcpServers[name];
  const fallback = (await loadMcpCatalog()).mcpServers[name];
  const targets: HarnessId[] = [];
  const byHarness = { ...saved?.byHarness };
  let changed = false;
  for (const id of ids) {
    const current = resolveDefinition(saved, id, fallback);
    if (current && "preserveHarnessSettings" in current) {
      files.warnings.push("Keeping local-only MCP " + id + "/" + name);
      continue;
    }
    const keep = options.choice === "current" || (options.choice === "keep" && !!current);
    const desired = keep ? current : server;
    if (!desired) throw new Error("No saved MCP for " + id + "/" + name);
    if (options.choice === "keep") {
      const live = (await readNativeServers(id))[name];
      const definition = liveDefinition(name, live);
      if (live && (!definition || mcpDifferences(definition, desired, id).length)) {
        files.warnings.push("Keeping different local MCP " + id + "/" + name);
        const source = item.source.kind === "inbox" ? item.source.entry : undefined;
        if (source?.source !== id) {
          const project = await projectRoot(options.project ?? source?.project);
          const entry = (await adapters[id].listMcp(project)).find((ref) => ref.name === name);
          if (!entry) throw new StalePlan(harnessPaths(id).mcpFiles[0]!);
          await saveDecision(
            {
              kind: "mcp",
              name,
              source: id,
              path: harnessPaths(id).mcpFiles[0]!,
              fingerprint: mcpFingerprint(entry.enabled, definition, live),
            },
            "local",
          );
          files.descriptions.push(
            "Keep local · " + id + "/mcp/" + name + " · review in Inbox exceptions",
          );
        }
        continue;
      }
    }
    checkSupport(name, desired, id);
    if (!keep && (!current || mcpDifferences(current, desired).length)) {
      byHarness[id] = desired;
      changed = true;
    }
    targets.push(id);
  }
  if (changed) {
    // Preserve common settings, overrides and catalog inheritance on every
    // unselected harness. Only a genuinely new server has a new default.
    const scoped = saved || fallback || (await hasUnselectedServer(name, targets));
    local.mcpServers[name] = scoped ? { ...saved, byHarness } : server;
    await saveWorkspaceMcpCatalog(profile.name, local);
  }
  return targets;
}

/** Run in the editor's ChangeSet. The caller saves the resulting profile and
 * passes only the returned targets to planApply when projection is requested. */
export async function stageResource(
  profile: Profile,
  item: InstallItem,
  ids: HarnessId[],
  options: InstallOptions = {},
): Promise<{ kind: InstallItem["kind"]; name: string; ids: HarnessId[] } | undefined> {
  const files = currentChanges();
  if (!files) throw new Error("Install requires a Changes preview");
  if (options.choice === "defer") return;
  const name = checkedName(options.as ?? item.name);
  const kind = item.kind;
  const { harnesses } = await loadConfig();
  for (const id of ids) if (!harnesses[id]) throw new Error("Disabled harness " + id);
  const decisions = await loadDecisions();
  const selected = [...new Set(ids)].filter((id) => {
    if (!isProtected(decisions, kind, name, id)) return true;
    files.warnings.push("Keeping Inbox exception " + id + "/" + kind + "/" + name);
    return false;
  });
  if (!selected.length) return;
  const source = item.source.kind === "mcp" ? { ...item.source, name: item.name } : item.source;
  const fresh = (await inspectResources(profile, source, selected)).find((it) => it.name === item.name);
  if (!fresh || fresh.kind !== kind || fresh.fingerprint !== item.fingerprint)
    throw new StalePlan(item.path);
  if (fresh.blocked) throw new Error(fresh.blocked);
  const bucket = kind === "skill" ? profile.skills : profile.mcp;
  if (options.as) {
    if (options.choice && options.choice !== "replace")
      throw new Error("Select a source or another name.");
    const owned =
      kind === "skill"
        ? await resolveSkillSource(name, profile.name)
        : ((await loadWorkspaceMcpCatalog(profile.name)).mcpServers[name] ??
          (await loadMcpCatalog()).mcpServers[name]);
    if (name === item.name || owned || bucket[name]) throw new Error("Name already in use: " + name);
    for (const id of selected) {
      const exists =
        kind === "skill"
          ? occupied(join(harnessSkillDir(id), name))
          : (await readNativeServers(id))[name];
      if (exists) throw new Error("Name already in use: " + id + "/" + name);
    }
  } else if (fresh.conflict && !options.choice) {
    throw new Error("Resolve " + kind + "/" + name + " first: " + fresh.fields.join(", "));
  }
  const targets = await (kind === "skill" ? stageSkill : stageMcp)(
    profile,
    fresh,
    name,
    selected,
    options,
  );
  if (!targets.length) return;
  if (source.kind === "inbox") {
    const { entry } = source;
    const retained =
      entry.source === "agents"
        ? !options.moveShared || !options.apply
        : name !== entry.name || !targets.includes(entry.source);
    if (retained && !isProtected(decisions, kind, entry.name, entry.source)) {
      await saveDecision(entry, "local");
      files.descriptions.push(
        "Keep source local · " +
          entry.source +
          "/" +
          kind +
          "/" +
          entry.name +
          " · review in Inbox exceptions",
      );
    }
  }
  const flags = (bucket[name] ??= Object.fromEntries(
    HARNESSES.map((id) => [id, false]),
  ) as HarnessFlags);
  for (const id of targets) flags[id] = true;
  files.descriptions.push(
    kind +
      "/" +
      name +
      " → " +
      profile.name +
      " · " +
      targets.join(", ") +
      " · " +
      (options.choice ?? "install") +
      " from " +
      item.path,
  );
  if (fresh.missing.length)
    files.warnings.push("Missing environment variables: " + fresh.missing.join(", "));
  return { kind, name, ids: targets };
}
