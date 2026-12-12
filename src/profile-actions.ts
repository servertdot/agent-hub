import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { currentChanges, entries, present, stat } from "./changes.ts";
import {
  loadMcpCatalog,
  loadProfile,
  loadProfileIfExists,
  saveProfile,
  validateWorkspace,
} from "./config.ts";
import { checkDependencies } from "./dependencies.ts";
import { mcpDifferences } from "./mcp-input.ts";
import { checkedName } from "./names.ts";
import { hubLibrarySkillsDir, hubWorkspaceDir, hubWorkspaceSkillsDir } from "./paths.ts";
import {
  loadWorkspaceMcpCatalog,
  requirePortableWorkspaceServer,
  saveWorkspaceMcpCatalog,
} from "./profile-mcp.ts";
import { skillDifferences, skillRoot } from "./skill-contents.ts";
import {
  HARNESSES,
  type HarnessId,
  type McpServer,
  type Profile,
  type ResourceKind,
  type WorkspaceMcpServer,
} from "./types.ts";
import { listWorkspaceSkills, resolveSkillSource } from "./workspace.ts";

export type ProfileDifference = {
  key: string;
  kind: ResourceKind;
  name: string;
  fields: string[];
  summary: string;
};

type Package = { path: string; library: boolean };

/** Include disabled and unlisted private packages. A library link in a workspace
 * represents the same source as a profile that hasn't materialized the link yet. */
async function inventory(profile: Profile) {
  validateWorkspace(profile.name);
  const skills = new Map<string, Package | undefined>();
  const names = new Set([...Object.keys(profile.skills), ...(await listWorkspaceSkills(profile.name))]);
  for (const name of names) {
    const path = await resolveSkillSource(checkedName(name), profile.name);
    const lib = join(hubLibrarySkillsDir(), name);
    if (!path) {
      skills.set(name, undefined);
      continue;
    }
    // A library alias pointing *into* the workspace does not turn a real
    // private package into a shared one. Only reuse outgoing library links.
    const image = currentChanges()?.edits.get(path)?.image;
    const linked = image ? image.type === "link" : stat(path)?.isSymbolicLink();
    const library = path === lib || (!!linked && present(lib) && skillRoot(path) === skillRoot(lib));
    skills.set(name, { path, library });
  }
  const { mcpServers } = await loadWorkspaceMcpCatalog(profile.name);
  return { profile, skills, mcpServers };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;
type Flags = Partial<Record<HarnessId, boolean>>;
const state = (value?: boolean) => (value === undefined ? "absent" : value ? "on" : "off");

function flagFields(from?: Flags, to?: Flags) {
  if (!from || !to) {
    if (!from && !to) return [];
    const enabled = HARNESSES.filter((id) => (from ?? to)?.[id]);
    return [`${from ? "add" : "remove"} flags (${enabled.join(", ") || "all off"})`];
  }
  return HARNESSES.filter((id) => from[id] !== to[id]).map(
    (id) => `${id} ${state(to[id])} → ${state(from[id])}`,
  );
}

/** Compare the saved layers, including local-only markers. An explicit override
 * continues to differ from inheritance even if today's global defaults match. */
function serverFields(from?: WorkspaceMcpServer, to?: WorkspaceMcpServer, fallback?: McpServer) {
  if (!from && !to) return [];
  const fields: string[] = [];
  if (!from || !to) {
    if (!fallback) return [from ? "add definition" : "remove definition"];
    fields.push(from ? "global catalog → workspace" : "workspace → global catalog");
    from ??= fallback;
    to ??= fallback;
  }
  fields.push(...mcpDifferences(from, to));
  if (from.preserveHarnessSettings !== to.preserveHarnessSettings)
    fields.push("preserveHarnessSettings");
  for (const id of HARNESSES) {
    const a = from.byHarness?.[id];
    const b = to.byHarness?.[id];
    const prefix = "byHarness." + id;
    if (!a || !b || "preserveHarnessSettings" in a || "preserveHarnessSettings" in b) {
      if (!isDeepStrictEqual(a, b)) fields.push(prefix);
    } else {
      for (const field of mcpDifferences(a, b)) fields.push(prefix + "." + field);
    }
  }
  return fields;
}

async function differences(from: Inventory, to: Inventory) {
  const rows: (ProfileDifference & { contentChanged: boolean })[] = [];
  function add(kind: ResourceKind, name: string, flags: string[], content: string[] = []) {
    const fields = [...flags, ...content];
    if (!fields.length) return;
    const key = kind + "/" + name;
    rows.push({
      key,
      kind,
      name,
      fields,
      summary: key + " · " + fields.join(", "),
      contentChanged: !!content.length,
    });
  }
  for (const name of [...new Set([...from.skills.keys(), ...to.skills.keys()])].sort()) {
    const a = from.skills.get(name);
    const b = to.skills.get(name);
    const content = a && b ? await skillDifferences(a.path, b.path) : [];
    const owner = (pkg?: Package) => (pkg ? (pkg.library ? "library" : "private package") : "absent");
    if (owner(a) !== owner(b)) content.unshift(owner(b) + " → " + owner(a));
    add("skill", name, flagFields(from.profile.skills[name], to.profile.skills[name]), content);
  }
  const servers = new Set([
    ...Object.keys(from.profile.mcp),
    ...Object.keys(to.profile.mcp),
    ...Object.keys(from.mcpServers),
    ...Object.keys(to.mcpServers),
  ]);
  let defaults: Record<string, McpServer> | undefined;
  for (const name of [...servers].sort()) {
    const a = from.mcpServers[name];
    const b = to.mcpServers[name];
    const compareDefault = (!a && b && from.profile.mcp[name]) || (!b && a && to.profile.mcp[name]);
    if (compareDefault) defaults ??= (await loadMcpCatalog()).mcpServers;
    add(
      "mcp",
      name,
      flagFields(from.profile.mcp[name], to.profile.mcp[name]),
      serverFields(a, b, compareDefault ? defaults?.[name] : undefined),
    );
  }
  const plugins = new Set([
    ...Object.keys(from.profile.plugins ?? {}),
    ...Object.keys(to.profile.plugins ?? {}),
  ]);
  for (const name of [...plugins].sort())
    add("plugin", name, flagFields(from.profile.plugins?.[name], to.profile.plugins?.[name]));
  return rows;
}

/** Direction is source → target. The preview displays target's old state first. */
export async function compareProfiles(source: Profile, target: Profile): Promise<ProfileDifference[]> {
  return differences(await inventory(source), await inventory(target));
}

function plan() {
  const files = currentChanges();
  if (!files) throw new Error("Profile changes require a preview");
  return files;
}

function stageSkill(name: string, from: Inventory, to: Inventory) {
  const files = plan();
  const dest = join(hubWorkspaceSkillsDir(to.profile.name), name);
  const pkg = from.skills.get(name);
  const existing = to.skills.get(name);
  if (existing?.path !== dest && (stat(dest) || present(dest)))
    throw new Error("Occupied workspace path: " + dest);
  if (pkg) {
    const source = skillRoot(pkg.path);
    if (pkg.library) {
      files.watch(source);
      files.stage(dest, { type: "link", target: join(hubLibrarySkillsDir(), name) });
    } else files.stage(dest, { type: "copy", source });
  } else if (from.profile.skills[name]) {
    throw new Error(
      `Missing source for skill/${name} in ${from.profile.name}. Repair it before replacing a package.`,
    );
  } else if (existing?.path === dest) {
    files.stage(dest, { type: "absent" });
  }
}

function transferFlags<T>(from: Record<string, T> | undefined, to: Record<string, T>, name: string) {
  if (from?.[name]) to[name] = structuredClone(from[name]);
  else delete to[name];
}

async function stage(source: Profile, target: Profile, selected?: Set<string>) {
  const files = plan();
  if (source.name === target.name) throw new Error("Choose two different profiles");
  // Bind the preview to the source profile even when the caller supplied a merged draft.
  await loadProfileIfExists(source.name);
  const from = await inventory(source);
  const to = await inventory(target);
  const rows = (await differences(from, to)).filter((row) => !selected || selected.has(row.key));
  if (selected && rows.length !== selected.size)
    throw new Error("Profile differences changed. Compare again before transferring.");
  const next = structuredClone(target);
  let saveCatalog = false;
  for (const row of rows) {
    const { name, kind, contentChanged } = row;
    if (kind === "skill" && contentChanged) stageSkill(name, from, to);
    if (kind === "mcp" && contentChanged) {
      const server = from.mcpServers[name];
      if (server) {
        requirePortableWorkspaceServer(name, server);
        to.mcpServers[name] = server;
      } else delete to.mcpServers[name];
      saveCatalog = true;
    }
    if (kind === "plugin") transferFlags(source.plugins, (next.plugins ??= {}), name);
    else {
      const bucket = kind === "skill" ? "skills" : "mcp";
      transferFlags(source[bucket], next[bucket], name);
    }
    files.descriptions.push(`${source.name} → ${target.name} · ${row.summary}`);
  }
  if (saveCatalog) await saveWorkspaceMcpCatalog(next.name, { mcpServers: to.mcpServers });
  if (!selected || !isDeepStrictEqual(next, target)) await saveProfile(next);
  checkDependencies(files);
  return next;
}

/** Duplicate the selected draft without saving or activating the original. */
export async function duplicateProfile(source: Profile, name: string) {
  plan();
  validateWorkspace(checkedName(name, "profile"));
  if ((await loadProfileIfExists(name)) || (await entries(hubWorkspaceDir(name))).length)
    throw new Error("Profile or workspace already exists: " + name);
  const target: Profile = { name, skills: {}, mcp: {} };
  if (source.description !== undefined) target.description = source.description;
  if (source.plugins) target.plugins = {};
  return stage(source, target);
}

/** Only explicitly selected rows may replace or remove private resources. */
export async function transferDifferences(source: Profile, target: Profile, selected: string[]) {
  plan();
  if (!selected.length) throw new Error("Select at least one profile difference");
  if (!isDeepStrictEqual(target, await loadProfile(target.name)))
    throw new Error(`Reload or save changes to ${target.name} before transferring.`);
  return stage(source, target, new Set(selected));
}
