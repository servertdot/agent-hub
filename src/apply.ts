import { join, dirname, basename } from "node:path";
import { checkDependencies, movedSource } from "./dependencies.ts";
import { readlinkSync, realpathSync } from "node:fs";
import {
  agentsSkillsPath,
  claudeDir,
  harnessPaths,
  harnessSkillDir,
  hubStatePath,
  hubWorkspaceSkillsDir,
} from "./paths.ts";
import { loadWorkspaceMcpCatalog, resolveDefinition } from "./profile-mcp.ts";
import { applyClaudePlugins } from "./claude-plugins.ts";
import { loadConfig, loadProfileIfExists, setActiveProfile, validateWorkspace } from "./config.ts";
import { syncSharedToActiveProfile } from "./sync-shared.ts";
import { isProtected, loadDecisions } from "./inbox.ts";
import {
  HARNESSES,
  ProfileSchema,
  type HarnessId,
  type HarnessFlags,
  type OpResult,
  type Profile,
  type SkillRef,
} from "./types.ts";
import { formatWorkspaceOps, resolveSkillSource, workspaceOpsAsResults } from "./workspace.ts";
import { ChangeSet, currentChanges, linkPath, original, removePath, stat } from "./changes.ts";
import { describeStep, execute } from "./history.ts";
import { clientNote, snapshot, isHubLink } from "./discover.ts";
import { canSnapshotMcpServer } from "./secrets.ts";
import { checkSupport, normalizeServer } from "./mcp-input.ts";
import { copySkillPackage } from "./skill-contents.ts";

export type ApplyOptions = {
  profile: Profile;
  dryRun?: boolean;
  harness?: HarnessId;
  harnesses?: HarnessFlags;
  skipWorkspacePrep?: boolean;
  external?: "import" | "keep" | "strict";
  shared?: "import" | "keep";
  project?: string;
  exclude?: string[];
  removedMcp?: string;
  /** Leave Cursor/Claude MCPs untouched when disabling globally without --project. */
  keepProjectMcp?: boolean;
  /** Harness/name keys (e.g. "cursor/Figma") that must still block instead of being auto-kept. */
  strictProjectMcp?: string[];
  /** A partial projection never activates a profile or reconciles an unrelated row. */
  only?: Array<{ kind: "skill" | "mcp"; name: string; ids: HarnessId[] }>;
  /** Watch may import only the exact paths approved by its scan. */
  incomingPaths?: string[];
};
export type ApplyPlan = {
  files: ChangeSet;
  results: OpResult[];
  targets: HarnessId[];
  profile: Profile;
};

function planned(r: OpResult): OpResult {
  if (r.status !== "ok" || r.action === "noop") return r;
  return { ...r, status: "planned", action: r.action === "enable" ? "would-enable" : "would-disable" };
}

export function asExecuted(results: OpResult[]): OpResult[] {
  return results.map((r) =>
    r.status === "planned"
      ? { ...r, status: "ok", action: r.action === "would-enable" ? "enable" : "disable" }
      : r,
  );
}

/** Planning never writes. Every adapter edits the same in-memory set, including for
 * CLI install/sync followed by apply and unsaved settings in either editor. */
export async function planApply(
  opts: ApplyOptions,
  files = currentChanges() ?? new ChangeSet("apply " + opts.profile.name),
): Promise<ApplyPlan> {
  return files.run(async () => {
    const profile = ProfileSchema.parse(opts.profile);
    validateWorkspace(profile.name);
    await loadProfileIfExists(profile.name);
    const flags = opts.harnesses ?? (await loadConfig()).harnesses;
    const targets = HARNESSES.filter(
      (id) =>
        flags[id] &&
        (!opts.harness || opts.harness === id) &&
        (!opts.only || opts.only.some((r) => r.ids.includes(id))),
    );
    if (!targets.length && opts.only?.length !== 0)
      throw new Error(`Unknown or disabled harness: ${opts.harness ?? "no enabled targets"}`);
    if (opts.harness && opts.shared === "import")
      throw new Error("Shared skills affect other clients. Run sync separately.");
    const inv = await snapshot({ profile, targets, project: opts.project, withCosts: false });
    const previous =
      inv.active && inv.active !== profile.name ? await loadProfileIfExists(inv.active) : undefined;
    const previousCatalog = previous ? await loadWorkspaceMcpCatalog(previous.name) : undefined;
    const results: OpResult[] = [];
    const excluded = new Set(opts.exclude);
    const decisions = await loadDecisions();
    const selected = new Map<string, Set<HarnessId>>();
    for (const row of opts.only ?? []) {
      const key = row.kind + "/" + row.name;
      const ids = selected.get(key) ?? new Set();
      for (const id of row.ids) ids.add(id);
      selected.set(key, ids);
    }
    const warn = (s: string) => {
      if (!files.warnings.includes(s)) files.warnings.push(s);
    };
    const block = (s: string) => {
      if (!files.blockers.includes(s)) files.blockers.push(s);
    };
    function ignore(kind: "skill" | "mcp" | "plugin", name: string, source?: HarnessId | "agents") {
      const key = kind + "/" + name;
      if (excluded.has(key)) return true;
      if (opts.only) {
        const ids = selected.get(key);
        if (!ids || (source && source !== "agents" && !ids.has(source))) return true;
      }
      if (source && kind !== "plugin" && isProtected(decisions, kind, name, source)) {
        warn(`Inbox exception · keep ${source}/${key} (review in Exceptions)`);
        return true;
      }
      return false;
    }
    const externalChoice = () =>
      block("Choose --external import, keep or strict for unmanaged resources.");
    const ws = hubWorkspaceSkillsDir(profile.name);
    const vacated = new Set<string>();
    const kept = new Set<string>();
    const moves: SkillRef[] = [];
    const workspaceOp = (name: string, detail: string, paths: string[], on = true) =>
      results.push({
        harness: "workspace",
        kind: "skill",
        name,
        action: on ? "enable" : "disable",
        status: "ok",
        detail,
        paths,
      });

    if (
      !inv.active &&
      (inv.shared.length ||
        inv.live.some((h) => h.skills.length || h.mcp.length) ||
        inv.rows.some((r) => r.kind === "plugin" && r.flags.claude))
    )
      warn(
        "First setup. Save current installation before cleanup with agent-hub profile save original.",
      );

    if (!opts.skipWorkspacePrep && (!opts.only || opts.incomingPaths)) {
      const shared = !opts.harness && opts.shared === "import";
      const sharedRows = inv.shared.filter((ref) => !ignore("skill", ref.name, "agents"));
      if (inv.shared.length && !shared && (!opts.only || opts.incomingPaths)) {
        warn(
          `Shared skills affect other clients. Kept ${agentsSkillsPath()} (${inv.shared.map((s) => s.name).join(", ")}).`,
        );
        if (sharedRows.length && !opts.harness && !opts.shared) block("Choose --shared import or keep.");
      }
      if (shared && sharedRows.length && stat(agentsSkillsPath())?.isSymbolicLink())
        block("Shared root is linked. Use migrate or --shared keep.");
      const live = inv.live.flatMap((h) =>
        h.skills.filter((ref) => !ignore("skill", ref.name, h.ad.id)),
      );
      for (const ref of [...(shared ? sharedRows : []), ...live]) {
        if (opts.incomingPaths && !opts.incomingPaths.includes(ref.path)) continue;
        if (!stat(ref.path)?.isDirectory()) continue;
        if (stat(dirname(ref.path))?.isSymbolicLink()) {
          block(`Linked skills root, kept ${ref.path}`);
          continue;
        }
        if (opts.external === "keep" && !ref.source.startsWith("shared:")) {
          kept.add(ref.path);
          warn(`Keeping local package ${ref.path}`);
          continue;
        }
        if (
          !opts.external &&
          !ref.source.startsWith("shared:") &&
          !profile.skills[ref.name] &&
          !inv.workspace.some((s) => s.name === ref.name)
        )
          externalChoice();
        moves.push(ref);
      }
      if (moves.length) {
        const sync = await syncSharedToActiveProfile({
          profileName: profile.name,
          profile,
          ids: targets,
          shared,
          candidates: moves,
          scoped: !!opts.incomingPaths,
          exclude: opts.exclude,
          strict: opts.external === "strict",
        });
        results.push(...workspaceOpsAsResults(sync.ops));
        for (const path of sync.vacated) vacated.add(path);
        for (const c of sync.conflicts) for (const path of c.paths) kept.add(path);
      }
      // A workspace link might still be a source for a disabled or out-of-scope client.
      if (!opts.harness && !opts.only)
        for (const ref of inv.workspace) {
          if (
            ignore("skill", ref.name) ||
            !stat(ref.path)?.isSymbolicLink() ||
            Object.values(profile.skills[ref.name] ?? {}).some(Boolean)
          )
            continue;
          if (
            HARNESSES.some(
              (id) =>
                !targets.includes(id) && stat(join(harnessSkillDir(id), ref.name))?.isSymbolicLink(),
            )
          )
            continue;
          if (!isHubLink(ref.path)) continue;
          await removePath(ref.path);
          workspaceOp(ref.name, "unlink " + ref.path, [ref.path], false);
        }
    }

    const sources = new Map<string, string>();
    for (const [name, enabled] of Object.entries(profile.skills)) {
      if (!targets.some((id) => enabled[id] && !ignore("skill", name, id))) continue;
      const dest = join(ws, name);
      let source = await resolveSkillSource(name, profile.name);
      if (!source) {
        const extra = inv.roots.filter((ref) => ref.name === name);
        if (extra.length > 1)
          block(`Multiple skillRoots contain ${name}. Select a source with skill install.`);
        if (extra.length === 1) {
          await copySkillPackage(extra[0]!.path, dest);
          workspaceOp(name, `import ${extra[0]!.path} → ${dest}`, [extra[0]!.path, dest]);
          source = dest;
        }
      } else if (source !== dest && !opts.skipWorkspacePrep) {
        if (stat(dest) && !stat(dest)?.isSymbolicLink())
          throw new Error(`Occupied workspace path: ${dest}`);
        await linkPath(source, dest);
        workspaceOp(name, `link ${dest} → ${source}`, [dest, source]);
        source = dest;
      }
      if (source) {
        const origin = original(source);
        if (origin && stat(origin)) {
          files.watch(origin);
          if (stat(origin)?.isSymbolicLink()) files.watch(realpathSync(origin));
        }
        sources.set(name, source);
      }
    }
    const moving = movedSource(vacated);
    for (const { ad, skills, dangling, mcp, servers } of inv.live) {
      const id = ad.id;
      for (const name of new Set([
        ...skills.map((r) => r.name),
        ...dangling,
        ...Object.keys(profile.skills),
      ])) {
        const dest = join(harnessSkillDir(id), name);
        if (kept.has(dest) || ignore("skill", name, id)) continue;
        if (files.edits.get(dest)?.image.type === "absent") vacated.add(dest);
        const enabled = profile.skills[name]?.[id] === true;
        const st = stat(dest);
        if (st?.isSymbolicLink() && !vacated.has(dest)) {
          files.watch(dest);
          const moved = moving(dest);
          const retarget =
            moved &&
            basename(moved) === name &&
            enabled &&
            sources.has(name) &&
            opts.external !== "keep" &&
            realpathSync(dest) === realpathSync(moved);
          if (!retarget && !isHubLink(dest) && !opts.skipWorkspacePrep) {
            if (opts.external === "keep" || opts.external === "import") {
              warn("Keeping external link " + dest);
              continue;
            }
            if (!opts.external) externalChoice();
          }
        }
        if (st && !st.isSymbolicLink() && !vacated.has(dest)) {
          block("Occupied, kept " + dest);
          continue;
        }
        const result = await ad.setSkill(name, enabled, false, sources.get(name), vacated.has(dest));
        if (enabled && result.status === "ok") files.requiredSkills.add(dest);
        result.paths = [dest, ...(enabled && sources.has(name) ? [sources.get(name)!] : [])];
        result.before = st?.isSymbolicLink() ? readlinkSync(dest) : st ? "package" : "absent";
        result.after = enabled ? (sources.get(name) ?? "missing") : "absent";
        if (enabled && result.action === "noop" && files.edits.has(result.after)) {
          result.action = "enable";
          result.detail = `Package version changes through ${dest} → ${result.after}`;
        } else if (result.action !== "noop" && st?.isSymbolicLink())
          result.detail = `${dest} · ${result.before} → ${result.after}`;
        results.push(result);
      }

      for (const name of new Set([...mcp.map((m) => m.name), ...Object.keys(profile.mcp)])) {
        if (ignore("mcp", name, id)) continue;
        const enabled = profile.mcp[name]?.[id] === true;
        const current = mcp.find((m) => m.name === name);
        const file = harnessPaths(id).mcpFiles[0]!;
        const local = inv.local.mcpServers[name];
        // Restore the captured connection of an existing disabled server too.
        // A global catalog default alone is not a saved setting for this profile.
        const entry = enabled
          ? resolveDefinition(local, id, inv.global.mcpServers[name])
          : current && profile.mcp[name] && !opts.only
            ? resolveDefinition(local, id)
            : undefined;
        if (
          current &&
          name !== opts.removedMcp &&
          !profile.mcp[name] &&
          !previous?.mcp[name] &&
          !local &&
          !inv.global.mcpServers[name]
        ) {
          if (opts.external === "keep" || opts.external === "import") {
            warn(`Keeping local MCP ${id}/${name}`);
            continue;
          }
          if (current.enabled && !opts.external) externalChoice();
        }
        if (
          current &&
          !enabled &&
          (id === "cursor" || id === "claude") &&
          !inv.project &&
          opts.keepProjectMcp &&
          !opts.strictProjectMcp?.includes(`${id}/${name}`)
        ) {
          warn(`Keeping project-only MCP ${id}/${name} (use --project to disable)`);
          results.push({
            harness: id,
            kind: "mcp",
            name,
            action: "noop",
            status: "ok",
            paths: [file],
            before: current.enabled ? "enabled" : "disabled",
            after: current.enabled ? "enabled" : "disabled",
            client: clientNote(id, inv.project, enabled),
            detail: "project-only · kept without --project",
          });
          continue;
        }
        let definition = entry && !("preserveHarnessSettings" in entry) ? entry : undefined;
        if (definition) checkSupport(name, definition, id);
        if (entry && "preserveHarnessSettings" in entry && (enabled || current))
          warn(
            `${id}/${name} is local only. Keep it or provide a definition with environment references to restore it.`,
          );
        if (current && (enabled || definition)) {
          let native;
          try {
            native = normalizeServer(name, servers[name]);
          } catch {
            block(`Invalid local MCP ${id}/${name}. Fix ${file} or exclude mcp/${name}.`);
            continue;
          }
          const old = resolveDefinition(previousCatalog?.mcpServers[name], id);
          const localOnly = old && "preserveHarnessSettings" in old;
          if (definition && (localOnly || !canSnapshotMcpServer(name, native))) {
            if (opts.external === "keep") {
              definition = undefined;
              warn(`Keeping local settings for ${id}/${name}`);
            } else {
              block(
                `Cannot safely replace local-only settings or credentials for ${id}/${name}. Use --external keep or environment references.`,
              );
              continue;
            }
          }
        }
        const result = await ad.setMcp(name, enabled, false, definition, inv.project);
        result.paths ??= [file];
        result.before = current ? (current.enabled ? "enabled" : "disabled") : "absent";
        result.after = enabled ? "enabled" : current ? "disabled" : "absent";
        result.client = clientNote(id, inv.project, enabled);
        if (current || enabled) warn(`${id}/${name} client ${result.client}`);
        results.push(result);
      }
      if (id === "claude" && !opts.only) {
        const desired = { ...profile.plugins };
        for (const r of inv.rows)
          if (r.kind === "plugin" && ignore("plugin", r.name)) desired[r.name] = r.flags;
        for (const r of await applyClaudePlugins(desired, false)) {
          const dependents = inv.rows.filter((row) => row.plugin === r.name).map((row) => row.name);
          r.paths = [join(claudeDir(), "settings.json")];
          if (dependents.length && r.action !== "noop")
            r.detail = `inherited skills (${dependents.length}) ${dependents.join(", ")}`;
          results.push(r);
        }
      }
    }
    for (const r of results) {
      if (r.status === "skipped" || r.status === "error")
        block(`${r.harness}/${r.kind}/${r.name} · ${r.detail ?? "required resource unavailable"}`);
    }
    if (excluded.size)
      warn(
        `Explicitly excluded ${[...excluded].join(", ")} for this apply only. Active profile unchanged.`,
      );
    if (!opts.harness && !opts.only && !excluded.size && inv.active !== profile.name) {
      await setActiveProfile(profile.name);
      results.push({
        harness: "workspace",
        kind: "profile",
        name: profile.name,
        action: "enable",
        status: "ok",
        paths: [hubStatePath()],
        before: inv.active ?? "none",
        after: profile.name,
        detail: `activate ${inv.active ?? "none"} → ${profile.name} last`,
      });
    }
    for (const r of results) {
      r.owner ??= profile.name;
      r.paths ??= [];
      r.before ??= r.action === "enable" ? "off" : "on";
      r.after ??= r.action === "enable" ? "on" : r.action === "noop" ? r.before : "off";
      r.reversible = r.status === "ok";
      if (!isNoopResult(r))
        files.descriptions.push(
          `${r.harness}/${r.kind}/${r.name} ${r.action}${r.detail ? " · " + r.detail : ""}`,
        );
    }
    checkDependencies(files);
    return { files, results: results.map(planned), targets, profile };
  });
}

export async function applyProfile(opts: ApplyOptions): Promise<OpResult[]> {
  const plan = await planApply(opts);
  if (plan.files.blockers.length)
    return [
      ...plan.results,
      ...plan.files.blockers.map(
        (detail): OpResult => ({
          harness: "workspace",
          kind: "profile",
          name: plan.profile.name,
          status: "error",
          action: "noop",
          detail,
        }),
      ),
    ];
  if (opts.dryRun) return plan.results;
  if (!currentChanges()) await execute(plan.files);
  return asExecuted(plan.results);
}

export function formatPlan(plan: ApplyPlan, verbose = false) {
  const { files, results, targets, profile } = plan;
  const shown = new Set(results.flatMap((r) => (r.paths ?? []).filter((p) => r.detail?.includes(p))));
  const additional = files.changes.filter((change) => !shown.has(change.path)).map(describeStep);
  return [
    `Changes · ${profile.name} · ${targets.join(", ")}`,
    formatResults(results, { verbose }),
    ...additional,
    ...files.warnings.map((w) => "? " + w),
    ...files.blockers.map((b) => "! " + b),
  ].join("\n");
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

export function formatResults(results: OpResult[], opts: FormatResultsOptions = {}): string {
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
