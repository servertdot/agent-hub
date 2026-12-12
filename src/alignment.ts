import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { planApply, type ApplyOptions } from "./apply.ts";
import { ChangeSet, removePath, stat } from "./changes.ts";
import { loadConfig, saveConfig, saveProfile } from "./config.ts";
import { isHubLink, snapshot } from "./discover.ts";
import { findDecision, loadDecisions, saveDecision, scanMcp } from "./inbox.ts";
import { liveDefinition, mcpDifferences, unsupportedTransport } from "./mcp-input.ts";
import { checkedName } from "./names.ts";
import { harnessSkillDir, hubWorkspaceSkillsDir } from "./paths.ts";
import { resolveDefinition, saveWorkspaceMcpCatalog } from "./profile-mcp.ts";
import { canSnapshotMcpServer } from "./secrets.ts";
import { skillRoot, skillVersion } from "./skill-contents.ts";
import { HARNESSES, type HarnessFlags, type HarnessId, type McpServer, type Profile } from "./types.ts";

export type Alignment = {
  source: "profile" | HarnessId;
  targets: HarnessId[];
  replace?: boolean;
  remove?: boolean;
  reconsider?: boolean;
};
export type Resource = { kind: "skill" | "mcp"; name: string };
export const rowKey = (row: { kind: string; name: string }) => row.kind + "/" + row.name;

export async function saveGroup(name: string, ids?: HarnessId[]) {
  checkedName(name, "group");
  const groups = { ...(await loadConfig()).groups };
  if (ids) {
    if (!ids.length) throw new Error("Select at least one group member");
    groups[name] = HARNESSES.filter((id) => ids.includes(id));
  } else delete groups[name];
  await saveConfig({ groups });
}

type Difference = Resource & {
  id: HarnessId;
  action: "add" | "remove" | "replace" | "skip";
  reason: string;
  path?: string;
  server?: McpServer;
  decision?: Awaited<ReturnType<typeof loadDecisions>>[number];
};

type Inventory = Awaited<ReturnType<typeof snapshot>>;
function liveServer(inv: Inventory, id: HarnessId, name: string) {
  return liveDefinition(name, inv.live.find((h) => h.ad.id === id)?.servers[name]);
}

/** Compare the same snapshot for both the differences filter and the actual plan.
 * Shared packages remain outside the set of per-client removable installations. */
async function differences(profile: Profile, opts: Alignment, project?: string, keys?: Set<string>) {
  const enabled = (await loadConfig()).harnesses;
  const { source } = opts;
  if (source !== "profile" && !enabled[source]) throw new Error("Disabled source " + source);
  const targets = HARNESSES.filter((id) => enabled[id] && opts.targets.includes(id) && id !== source);
  if (!targets.length) throw new Error("Select enabled targets other than the source");
  const inv = await snapshot({
    profile,
    project,
    withCosts: false,
    targets: source === "profile" ? targets : [source, ...targets],
  });
  const decisions = await loadDecisions();
  const result: Difference[] = [];
  const versions = new Map<string, string>();
  const digest = (path: string) => {
    if (!versions.has(path)) versions.set(path, skillVersion(path));
    return versions.get(path)!;
  };
  for (const row of inv.rows) {
    if (row.plugin || row.kind === "plugin" || (keys && !keys.has(rowKey(row)))) continue;
    const { kind, name } = row;
    const flags = (kind === "skill" ? profile.skills : profile.mcp)[name];
    const saved =
      kind === "skill"
        ? [...inv.workspace, ...inv.library, ...inv.roots].find((s) => s.name === name)
        : undefined;
    const liveSkill = (id: HarnessId) =>
      inv.live.find((h) => h.ad.id === id)?.skills.find((s) => s.name === name);
    const shared = kind === "skill" && inv.shared.some((s) => s.name === name);
    for (const id of targets) {
      const desired = (source === "profile" ? flags?.[id] : row.flags[source]) === true;
      const existing = row.flags[id] === true;
      const decision = findDecision(decisions, kind, name, id);
      const diff = (
        action: Difference["action"],
        reason: string,
        def?: { path?: string; server?: McpServer },
      ) => result.push({ kind, name, id, action, reason, decision, ...def });
      if (!desired) {
        if (existing) {
          if (shared && !liveSkill(id)) diff("skip", "shared · manage in Inbox");
          else diff("remove", "extra");
        }
        continue;
      }
      if (kind === "skill") {
        const path = (source === "profile" ? saved : liveSkill(source))?.path;
        const target = liveSkill(id)?.path;
        if (!path) {
          if (!shared) diff("skip", "missing source");
          continue;
        }
        if (target && digest(path) === digest(target)) continue;
        if (!target && shared) {
          diff("skip", "shared · manage in Inbox");
          continue;
        }
        const conflict = !!saved && digest(saved.path) !== digest(path);
        if (target || conflict)
          diff("replace", conflict ? "workspace version differs" : "package differs", { path });
        else diff("add", "missing", { path });
        continue;
      }
      const savedServer = resolveDefinition(inv.local.mcpServers[name], id, inv.global.mcpServers[name]);
      const desiredServer = source === "profile" ? savedServer : liveServer(inv, source, name);
      const target = liveServer(inv, id, name);
      if (!desiredServer || "preserveHarnessSettings" in desiredServer) {
        if (!existing || source !== "profile") diff("skip", "missing or local-only definition");
        continue;
      }
      const fields = target ? mcpDifferences(desiredServer, target, id) : [];
      if (existing && target && !fields.length) continue;
      const unsupported = unsupportedTransport(desiredServer, id);
      if (unsupported) {
        diff("skip", "unsupported " + unsupported + " transport");
        continue;
      }
      if (
        !canSnapshotMcpServer(name, desiredServer) ||
        (savedServer && "preserveHarnessSettings" in savedServer)
      ) {
        diff("skip", "local-only definition");
        continue;
      }
      if (inv.live.find((h) => h.ad.id === id)?.servers[name] && !target) {
        diff("skip", "invalid local definition");
        continue;
      }
      if (source !== "profile" && savedServer)
        fields.push(...mcpDifferences(desiredServer, savedServer, id));
      if (fields.length)
        diff("replace", "different " + [...new Set(fields)].join(", "), { server: desiredServer });
      else diff("add", target ? "disabled" : "missing", { server: desiredServer });
    }
  }
  return { result, inv, targets, decisions };
}

export async function differenceReasons(profile: Profile, opts: Alignment, project?: string) {
  const { result } = await differences(profile, opts, project);
  const reasons = new Map<string, string[]>();
  for (const d of result) {
    const key = rowKey(d);
    const why = d.id + " " + d.reason + (d.decision ? " · " + d.decision.decision : "");
    reasons.set(key, [...(reasons.get(key) ?? []), why]);
  }
  return reasons;
}

/** Stage only the named cells. Keep independent live sources and unselected
 * settings intact, including per-client MCP overrides and profile membership. */
export async function planAlignment(
  files: ChangeSet,
  profile: Profile,
  rows: Resource[],
  opts: Alignment,
  project?: string,
) {
  const keys = new Set(rows.map(rowKey));
  if (!keys.size) throw new Error("No visible skills or MCP selected");
  const { result, inv, targets, decisions } = await differences(profile, opts, project, keys);
  const next = structuredClone(profile);
  const catalog = structuredClone(inv.local);
  const only: NonNullable<ApplyOptions["only"]> = [];
  const copied = new Set<string>();
  files.descriptions.push(
    `Align ${keys.size} · ${opts.source} → ${targets.join(", ")} · add missing` +
      (opts.replace ? " + replace" : "") +
      (opts.remove ? " + remove extra" : "") +
      (opts.reconsider ? " + release exceptions" : ""),
  );
  for (const d of result) {
    const { id, kind, name, action, decision } = d;
    const message = id + "/" + rowKey(d) + " · " + d.reason;
    if (
      action === "skip" ||
      (action === "replace" && !opts.replace) ||
      (action === "remove" && !opts.remove) ||
      (decision && !opts.reconsider)
    ) {
      files.warnings.push("Kept " + message + (decision ? " · " + decision.decision : ""));
      continue;
    }
    if (decision) {
      await saveDecision(decision, undefined);
      files.descriptions.push("Release exception " + message);
    }
    const on = action !== "remove";
    const bucket = kind === "skill" ? next.skills : next.mcp;
    const flags = (bucket[name] ??= Object.fromEntries(
      HARNESSES.map((h) => [h, false]),
    ) as HarnessFlags);
    flags[id] = on;
    if (kind === "skill") {
      const path = join(harnessSkillDir(id), name);
      if (stat(path)) {
        // Only an explicit replacement/removal may displace a local installation.
        if (action === "add") throw new Error("Occupied, kept " + path);
        await removePath(path);
        files.descriptions.push((on ? "Replace " : "Remove ") + path);
      }
      if (on && d.path && opts.source !== "profile" && !copied.has(name)) {
        const dest = join(hubWorkspaceSkillsDir(profile.name), name);
        const saved = [...inv.workspace, ...inv.library].find((s) => s.name === name);
        if (!saved || skillVersion(d.path) !== skillVersion(saved.path)) {
          if (!saved && stat(dest)) throw new Error("Occupied, kept " + dest);
          files.stage(dest, { type: "copy", source: skillRoot(d.path) });
          files.descriptions.push(`Copy ${d.path} → ${dest}`);
        }
        copied.add(name);
      }
    } else if (on && opts.source !== "profile" && d.server) {
      const local = (catalog.mcpServers[name] ??= {});
      const saved = resolveDefinition(local, id, inv.global.mcpServers[name]);
      if (!saved || "preserveHarnessSettings" in saved || mcpDifferences(saved, d.server, id).length)
        (local.byHarness ??= {})[id] = d.server;
    }
    files.descriptions.push(action + " " + message);
    only.push({ kind, name, ids: [id] });
  }
  // Newly adopted external sources must survive the next full profile switch.
  // Leave existing Hub projections under normal profile management.
  const source = opts.source;
  if (source !== "profile" && only.length) {
    const servers = only.some((r) => r.kind === "mcp")
      ? await scanMcp({ profile, ids: [source], project })
      : [];
    const preserved = new Set<string>();
    for (const { kind, name } of only) {
      if (preserved.has(kind + "/" + name) || findDecision(decisions, kind, name, source)) continue;
      const path = join(harnessSkillDir(source), name);
      const entry =
        kind === "skill"
          ? !isHubLink(path) &&
            inv.live.find((h) => h.ad.id === source)?.skills.some((s) => s.name === name)
            ? { kind, name, source, path, fingerprint: skillVersion(path) }
            : undefined
          : servers.find((server) => server.name === name);
      if (!entry) continue;
      await saveDecision(entry, "local");
      files.descriptions.push(
        "Keep source local · " + source + "/" + kind + "/" + name + " · review in Inbox exceptions",
      );
      preserved.add(kind + "/" + name);
    }
  }
  if (!isDeepStrictEqual(next, profile)) await saveProfile(next);
  if (!isDeepStrictEqual(catalog, inv.local)) await saveWorkspaceMcpCatalog(profile.name, catalog);
  return planApply({ profile: next, project, only }, files);
}
