import { join } from "node:path";
import { existsSync } from "node:fs";
import { harnessSkillDir, hubWorkspaceSkillsDir } from "./paths.ts";
import { resolveMcpCatalogForProfile } from "./profile-mcp.ts";
import { applyClaudePlugins } from "./claude-plugins.ts";
import { enabledAdapters } from "./adapters/index.ts";
import { loadConfig, setActiveProfile } from "./config.ts";
import { syncSharedToActiveProfile } from "./sync-shared.ts";
import {
  type HarnessId,
  type HarnessFlags,
  type OpResult,
  type Profile,
} from "./types.ts";
import {
  formatWorkspaceOps,
  resolveSkillSource,
  syncWorkspace,
  workspaceOpsAsResults,
} from "./workspace.ts";

export type ApplyOptions = {
  profile: Profile;
  dryRun?: boolean;
  /** Limit to one harness. */
  harness?: HarnessId;
  /** The TUI may preview unsaved hub-wide harness settings. */
  harnesses?: HarnessFlags;
  /** Skip library migrate / shared park (tests). */
  skipWorkspacePrep?: boolean;
};

export async function applyProfile(opts: ApplyOptions): Promise<OpResult[]> {
  const { profile, dryRun = false, harness, skipWorkspacePrep = false } = opts;
  const cfg = await loadConfig();
  const harnesses = opts.harnesses ?? cfg.harnesses;
  const ads = enabledAdapters(harnesses).filter(
    (ad) => !harness || ad.id === harness,
  );
  const results: OpResult[] = [];
  const effective: Profile = { ...profile, skills: { ...profile.skills } };
  const incoming = new Set<string>();
  const vacated = new Set<string>();
  const conflicts = new Set<string>();
  const catalog = await resolveMcpCatalogForProfile(profile.name);
  // Workspace preparation can turn a live harness link into a dangling link.
  // Its removal belongs in both the preview and the real run.
  const live = await Promise.all(
    ads.map(async (ad) => ({
      ad,
      skills: await ad.listSkills(),
      mcp: await ad.listMcp(),
    })),
  );

  if (!skipWorkspacePrep) {
    const sync = await syncSharedToActiveProfile({
      dryRun,
      profileName: profile.name,
    });
    results.push(...workspaceOpsAsResults(sync.ops));
    for (const name of sync.added) {
      incoming.add(name);
      effective.skills[name] ??= harnesses;
    }
    for (const path of sync.vacated) vacated.add(path);
    for (const conflict of sync.conflicts) {
      for (const path of conflict.paths) conflicts.add(path);
    }
    const ops = await syncWorkspace(effective, dryRun, incoming);
    results.push(...workspaceOpsAsResults(ops));
  }

  // Resolve desired sources from the requested workspace in both preview and apply.
  // Library entries enabled by syncWorkspace will be reachable through that workspace.
  const sources = new Map<string, string>();
  for (const [name, flags] of Object.entries(effective.skills)) {
    if (!ads.some((ad) => flags[ad.id])) continue;
    const source = await resolveSkillSource(name, profile.name);
    const workspace = join(hubWorkspaceSkillsDir(profile.name), name);
    if (
      incoming.has(name) ||
      (dryRun && !skipWorkspacePrep && source && !existsSync(workspace))
    ) {
      sources.set(name, workspace);
    } else if (source) sources.set(name, source);
  }

  for (const { ad, skills: liveSkills, mcp: liveMcp } of live) {
    const skills = new Map<string, boolean>();
    const mcp = new Map<string, boolean>();
    // Start with live extras to prune, then overlay the profile's explicit flags.
    for (const ref of liveSkills) {
      if (!vacated.has(ref.path)) skills.set(ref.name, false);
    }
    for (const ref of liveMcp) {
      if (ref.enabled) mcp.set(ref.name, false);
    }
    for (const [name, flags] of Object.entries(effective.skills)) {
      if (flags[ad.id] !== undefined) skills.set(name, flags[ad.id]!);
    }
    for (const [name, flags] of Object.entries(profile.mcp)) {
      if (flags[ad.id] !== undefined) mcp.set(name, flags[ad.id]!);
    }
    for (const [name, enabled] of skills) {
      const dest = join(harnessSkillDir(ad.id), name);
      if (conflicts.has(dest)) continue;
      results.push(
        await ad.setSkill(
          name,
          enabled,
          dryRun,
          sources.get(name),
          vacated.has(dest),
        ),
      );
    }
    for (const [name, enabled] of mcp) {
      const entry = catalog.mcpServers[name];
      const definition = entry?.preserveHarnessSettings ? undefined : entry;
      results.push(await ad.setMcp(name, enabled, dryRun, definition));
    }
    if (ad.id === "claude")
      results.push(
        ...(await applyClaudePlugins(profile.plugins ?? {}, dryRun)),
      );
  }

  if (!dryRun) await setActiveProfile(profile.name);
  return results;
}

export function isNoopResult(r: OpResult): boolean {
  return r.action === "noop" && r.status === "ok";
}

export function summarizeResults(results: OpResult[]): {
  total: number;
  noop: number;
  planned: number;
  changed: number;
  skipped: number;
  error: number;
} {
  let noop = 0;
  let planned = 0;
  let changed = 0;
  let skipped = 0;
  let error = 0;
  for (const r of results) {
    if (r.status === "error") error++;
    else if (r.status === "skipped") skipped++;
    else if (r.status === "planned") planned++;
    else if (isNoopResult(r)) noop++;
    else changed++;
  }
  return { total: results.length, noop, planned, changed, skipped, error };
}

export type FormatResultsOptions = {
  /** When false (default), hide noop rows. */
  verbose?: boolean;
};

export function formatResults(
  results: OpResult[],
  opts: FormatResultsOptions = {},
): string {
  const verbose = opts.verbose ?? false;
  if (results.length === 0) return "(nothing to apply)";

  const visible = verbose ? results : results.filter((r) => !isNoopResult(r));
  const summary = summarizeResults(results);
  const lines = visible.map(
    (r) =>
      `${r.status.padEnd(8)} ${r.harness}/${r.kind}/${r.name} ${r.action}${
        r.detail ? ` — ${r.detail}` : ""
      }`,
  );

  const parts: string[] = [];
  if (lines.length) parts.push(lines.join("\n"));
  else parts.push("(no changes)");

  const bits = [
    `${summary.total} checked`,
    summary.changed ? `${summary.changed} changed` : null,
    summary.planned ? `${summary.planned} planned` : null,
    summary.skipped ? `${summary.skipped} skipped` : null,
    summary.error ? `${summary.error} error` : null,
    summary.noop ? `${summary.noop} noop` : null,
  ].filter(Boolean);
  parts.push(bits.join(", "));
  return parts.join("\n");
}

export { formatWorkspaceOps };
