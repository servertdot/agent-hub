import { createHash } from "node:crypto";
import { globSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { listSkillDirs } from "./adapters/fs-skills.ts";
import { adapters } from "./adapters/index.ts";
import { projectRoot } from "./adapters/json-mcp.ts";
import { entries, original, present, readText, stat, writeText } from "./changes.ts";
import { listClaudePluginSkills } from "./claude-plugins.ts";
import { loadMcpCatalog, skillImportHarnesses } from "./config.ts";
import { isHubLink, readNativeServers } from "./discover.ts";
import { canonicalServer, liveDefinition, mcpDifferences, record } from "./mcp-input.ts";
import { validName, within } from "./names.ts";
import { findSkillOwners } from "./ownership.ts";
import { agentsSkillsPath, expandHome, harnessPaths, harnessSkillDir, hubDir } from "./paths.ts";
import { loadWorkspaceMcpCatalog, resolveDefinition } from "./profile-mcp.ts";
import { canSnapshotMcpServer } from "./secrets.ts";
import { skillDifferences, skillVersion } from "./skill-contents.ts";
import { HARNESSES, type HarnessId, type McpServer, type Profile } from "./types.ts";
import { resolveSkillSource } from "./workspace.ts";

export type SkillSource = HarnessId | "agents";

const decisionSchema = z.strictObject({
  kind: z.enum(["skill", "mcp"]),
  name: z.string().refine(validName),
  source: z.enum([...HARNESSES, "agents"]),
  path: z.string().min(1),
  fingerprint: z.string().min(1),
  decision: z.enum(["local", "ignore", "defer"]),
});
const decisionsSchema = z.strictObject({ version: z.literal(1), decisions: z.array(decisionSchema) });
export type Decision = z.infer<typeof decisionSchema>;
export type InboxDecision = Decision["decision"];
type Identity = Omit<Decision, "decision">;
export type InboxEntry = Identity & {
  profileName: string;
  project?: string;
  agents: HarnessId[];
  reason: string;
  fields: string[];
  decision?: InboxDecision;
  /** The saved identity for undo may predate the live version above. */
  exception?: Decision;
  readOnly?: boolean;
  server?: McpServer;
};

export const decisionPath = () => join(hubDir(), "inbox.json");
const sameSource = (a: Identity, b: Identity) =>
  a.kind === b.kind && a.name === b.name && a.source === b.source && a.path === b.path;

export async function loadDecisions(): Promise<Decision[]> {
  const path = decisionPath();
  const text = await readText(path);
  if (text === undefined) return [];
  try {
    return decisionsSchema.parse(JSON.parse(text)).decisions;
  } catch {
    throw new Error(`Invalid Inbox decisions in ${path}. Restore this file before syncing.`);
  }
}

/** An editor may present a newer resource than the one the user ignored.
 * Only release or supersede the particular exception shown in that editor. */
export async function verifyException(entry: InboxEntry) {
  const saved = (await loadDecisions()).find((d) => sameSource(d, entry));
  if (
    saved?.decision !== entry.exception?.decision ||
    saved?.fingerprint !== entry.exception?.fingerprint
  )
    throw new Error("Exception changed. Reopen Inbox to review it.");
  return saved;
}

/** Deliberately project only the identity and choice. A discovered connection must
 * never become part of the decision log or leak into history. */
export async function saveDecision(entry: Identity, decision: InboxDecision | undefined) {
  const existing = await loadDecisions();
  const decisions = existing.filter((item) => !sameSource(item, entry));
  if (!decision && decisions.length === existing.length) return;
  if (decision) {
    const { kind, name, source, path, fingerprint } = entry;
    decisions.push(decisionSchema.parse({ kind, name, source, path, fingerprint, decision }));
  }
  await writeText(decisionPath(), JSON.stringify({ version: 1, decisions }, null, 2) + "\n");
}

/** A changed ignored item is shown again but remains safe from automatic
 * cleanup/import until the user reviews it. The path can change with CODEX_HOME. */
export function findDecision(
  decisions: Decision[],
  kind: Identity["kind"],
  name: string,
  source: SkillSource,
) {
  const path =
    kind === "skill"
      ? join(source === "agents" ? agentsSkillsPath() : harnessSkillDir(source), name)
      : source === "agents"
        ? undefined
        : harnessPaths(source).mcpFiles[0];
  return decisions.find(
    (d) => d.kind === kind && d.name === name && d.source === source && d.path === path,
  );
}

export function isProtected(...args: Parameters<typeof findDecision>) {
  return !!findDecision(...args);
}

export async function externalSkillRoots(ids?: HarnessId[], shared = true) {
  const roots: { source: SkillSource; path: string }[] = [];
  if (shared) roots.push({ source: "agents", path: agentsSkillsPath() });
  for (const source of ids ?? (await skillImportHarnesses()))
    roots.push({ source, path: harnessSkillDir(source) });
  return roots;
}

/** Inventory includes external symlinks. Only real packages in real roots
 * are eligible for automatic moves. Same source rules in Inbox, sync and watch. */
export async function externalSkills(ids: HarnessId[], shared = true) {
  const out: { name: string; path: string; source: SkillSource; movable: boolean }[] = [];
  const hub = stat(hubDir()) ? realpathSync(hubDir()) : hubDir();
  for (const root of await externalSkillRoots(ids, shared)) {
    const linked = stat(root.path)?.isSymbolicLink();
    for (const { name, path } of await listSkillDirs([root.path], root.source)) {
      const origin = original(path);
      if (!origin || isHubLink(path) || within(hubDir(), origin) || within(hub, realpathSync(origin)))
        continue;
      out.push({ name, path, source: root.source, movable: !linked && !!stat(path)?.isDirectory() });
    }
  }
  return out;
}

type ScanOptions = { profile: Profile; ids: HarnessId[]; project?: string };

async function scanSkills({ profile, ids }: ScanOptions) {
  const installations = await externalSkills(ids);
  const digests = new Map<string, string>();
  const digest = (path: string) => {
    if (!digests.has(path)) digests.set(path, skillVersion(path));
    return digests.get(path)!;
  };
  const out: InboxEntry[] = [];
  for (const ref of installations) {
    const { name, path, source } = ref;
    const group = installations.filter((other) => other.name === name);
    const agents = ids.filter((id) => group.some((other) => other.source === id));
    // One package in the shared directory can also have a link in each client.
    if (!ref.movable && group.some((r) => r.movable && realpathSync(r.path) === realpathSync(path)))
      continue;
    const saved = await resolveSkillSource(name, profile.name);
    const fingerprint = digest(path);
    const other = group.find((r) => r.path !== path && digest(r.path) !== fingerprint);
    const conflict = saved && digest(saved) !== fingerprint ? saved : other?.path;
    // Matching content does not make a client or shared directory a Hub
    // projection. It still needs a decision and may bypass disabled flags.
    const matching = !conflict && saved && profile.skills[name];
    const fields = conflict ? await skillDifferences(conflict, path) : [];
    if (profile.skills[name]) {
      for (const id of source === "agents" ? ids : [source])
        if (!profile.skills[name][id]) fields.push("Disabled in profile · " + id);
    }
    const elsewhere = saved || conflict ? [] : (await findSkillOwners(name)).profiles;
    out.push({
      kind: "skill",
      name,
      source,
      path,
      agents,
      fingerprint,
      profileName: profile.name,
      fields,
      reason: conflict
        ? `Package conflict · ${conflict}`
        : matching
          ? (source === "agents" ? "Shared copy" : "External copy") + " matches profile package"
          : elsewhere.length || saved
            ? "Name already in " + (elsewhere.join(", ") || "workspace/library")
            : profile.skills[name]
              ? "Missing source found"
              : "New skill",
    });
  }
  return out;
}

/** Read installed packages as data only. Neither npm nor the client is invoked.
 * pi packages can use a conventional skills/ folder or an explicit pi.skills list. */
async function piPackageSkills() {
  const agent = dirname(harnessSkillDir("pi"));
  const roots = new Set<string>();
  const addDirectories = async (dir: string, depth = 0) => {
    for (const item of await entries(dir)) {
      const path = join(dir, item);
      if (item.startsWith(".") || !stat(path)?.isDirectory()) continue;
      if (depth || item.startsWith("@")) await addDirectories(path, Math.max(0, depth - 1));
      else roots.add(path);
    }
  };
  await addDirectories(join(agent, "extensions"));
  await addDirectories(join(agent, "npm/node_modules"));
  await addDirectories(join(agent, "git"), 2);
  const readManifest = async (path: string) => {
    try {
      const data: unknown = JSON.parse((await readText(path)) ?? "{}");
      if (record(data)) return data;
    } catch {
      // Optional package metadata is not an editable Hub configuration.
    }
  };
  const settings = await readManifest(join(agent, "settings.json"));
  for (const pkg of Array.isArray(settings?.packages) ? settings.packages : []) {
    const source = record(pkg) ? pkg.source : pkg;
    if (typeof source === "string" && /^(~?\/|\.\.?\/)/.test(source))
      roots.add(resolve(agent, expandHome(source)));
  }
  const out = new Map<string, { name: string; path: string; owner: string }>();
  for (const root of roots) {
    if (!stat(root)?.isDirectory()) continue;
    const physicalRoot = realpathSync(root);
    const manifest = await readManifest(join(root, "package.json"));
    const paths = record(manifest?.pi) ? (manifest.pi.skills ?? ["skills"]) : ["skills"];
    const wanted = new Set<string>();
    const excluded = new Set<string>();
    for (const sub of Array.isArray(paths) ? paths : []) {
      if (typeof sub !== "string") continue;
      const pattern = sub.replace(/^!/, "");
      if (!pattern || pattern.includes("..") || isAbsolute(pattern)) continue;
      const targets = sub.startsWith("!") ? excluded : wanted;
      const matches = /[*?{\[]/.test(pattern) ? globSync(pattern, { cwd: root }) : [pattern];
      for (const path of matches) targets.add(resolve(root, path));
    }
    for (const target of wanted) {
      const dir = basename(target) === "SKILL.md" ? dirname(target) : target;
      if ((dir !== root && !within(root, dir)) || !stat(dir)?.isDirectory()) continue;
      if (dir !== root && !within(physicalRoot, realpathSync(dir))) continue;
      const found = present(join(dir, "SKILL.md"))
        ? [{ name: basename(dir), path: dir }]
        : await listSkillDirs([dir], "pi");
      for (const ref of found) {
        if (excluded.has(ref.path) || excluded.has(join(ref.path, "SKILL.md"))) continue;
        if (ref.path === root || within(physicalRoot, realpathSync(ref.path)))
          out.set(ref.path, { ...ref, owner: basename(root) });
      }
    }
  }
  return [...out.values()];
}

async function inheritedSkills({ ids, profile }: ScanOptions) {
  const out: InboxEntry[] = [];
  const add = (source: HarnessId, name: string, path: string, reason: string) => {
    out.push({
      kind: "skill",
      source,
      name,
      path,
      reason,
      profileName: profile.name,
      agents: [source],
      fields: [],
      readOnly: true,
      fingerprint: skillVersion(path),
    });
  };
  if (ids.includes("claude")) {
    for (const ref of await listClaudePluginSkills())
      add("claude", ref.name, ref.path, "Plugin · " + ref.plugin);
  }
  if (ids.includes("pi")) {
    for (const ref of await piPackageSkills()) add("pi", ref.name, ref.path, "Package · " + ref.owner);
  }
  return out;
}

export function mcpFingerprint(enabled: boolean, native: McpServer | undefined, raw?: unknown) {
  return createHash("sha256")
    .update(JSON.stringify([enabled, native ? canonicalServer(native) : raw]))
    .digest("hex");
}

export async function scanMcp({ profile, ids, project }: ScanOptions) {
  if (!ids.length) return [];
  const root = await projectRoot(project);
  const local = await loadWorkspaceMcpCatalog(profile.name);
  const global = await loadMcpCatalog();
  const live = await Promise.all(
    ids.map(async (id) => ({
      id,
      servers: await readNativeServers(id),
      flags: await adapters[id].listMcp(root),
    })),
  );
  const out: InboxEntry[] = [];
  for (const { id, servers, flags } of live) {
    for (const { name, enabled } of flags) {
      const entry = resolveDefinition(local.mcpServers[name], id, global.mcpServers[name]);
      const expected = profile.mcp[name];
      const fields: string[] = [];
      const native = liveDefinition(name, servers[name]);
      if (!native) fields.push("invalid connection");
      if (native && entry && !("preserveHarnessSettings" in entry))
        fields.push(...mcpDifferences(entry, native, id));
      if (expected && expected[id] !== enabled) fields.push("enabled");
      if (expected && !fields.length) continue;
      const fingerprint = mcpFingerprint(enabled, native, servers[name]);
      const agents = live.filter((h) => Object.hasOwn(h.servers, name)).map((h) => h.id);
      const safe = native && canSnapshotMcpServer(name, native);
      const reason = fields.length ? "Configuration mismatch" : "New MCP";
      out.push({
        kind: "mcp",
        source: id,
        name,
        path: harnessPaths(id).mcpFiles[0]!,
        profileName: profile.name,
        fields,
        agents,
        fingerprint,
        project: root,
        server: safe ? native : undefined,
        reason: safe ? reason : reason + " · keep local or use environment references",
      });
    }
  }
  for (const item of out) {
    if (!item.server || profile.mcp[item.name]) continue;
    for (const other of out) {
      if (other === item || other.name !== item.name || !other.server) continue;
      const fields = mcpDifferences(item.server, other.server);
      if (!fields.length) continue;
      item.reason = "MCP name conflict · " + other.source;
      item.fields = [...new Set([...item.fields, ...fields])];
    }
  }
  return out;
}

export async function scanInbox(options: ScanOptions): Promise<InboxEntry[]> {
  const [skills, mcp, inherited, decisions] = await Promise.all([
    scanSkills(options),
    scanMcp(options),
    inheritedSkills(options),
    loadDecisions(),
  ]);
  // Extensions may additionally expose a link in their client's skills root.
  // Keep their own management label and suppress the editable alias.
  const managed = new Set(inherited.map((item) => realpathSync(item.path)));
  const external = skills.filter((item) => !managed.size || !managed.has(realpathSync(item.path)));
  const items = [...external, ...mcp, ...inherited];
  for (const saved of decisions) {
    const current = items.find((item) => sameSource(item, saved));
    if (!current) {
      // Even unplugged roots and disabled agents must have an undo path.
      items.push({
        ...saved,
        exception: saved,
        profileName: options.profile.name,
        agents: [],
        readOnly: true,
        fields: [],
        reason: "Exception · no current difference",
      });
    } else {
      current.exception = saved;
      if (saved.decision === "ignore" && current.fingerprint !== saved.fingerprint)
        current.reason = "Changed since ignore · " + current.reason;
      else current.decision = saved.decision;
    }
  }
  return items;
}
