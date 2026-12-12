import {
  present as existsSync,
  movePath as rename,
  directory,
  removePath,
  stat,
  entries,
  ChangeSet,
} from "./changes.ts";
import { execute } from "./history.ts";
import { checkDependencies } from "./dependencies.ts";
import { checkedName } from "./names.ts";
import { watch } from "node:fs/promises";
import { join } from "node:path";
import { getActiveProfile, skillImportHarnesses, destinationProfile, saveProfile } from "./config.ts";
import { findSkillOwners } from "./ownership.ts";
import { agentsSkillsPath, harnessSkillDir, hubLibrarySkillsDir, hubWorkspaceSkillsDir } from "./paths.ts";
import { HARNESSES, type HarnessId, type Profile } from "./types.ts";
import { type WorkspaceOp } from "./workspace.ts";
import { isDuplicateSkill } from "./skill-contents.ts";

export type SyncSharedResult = {
  ops: WorkspaceOp[];
  /** Skill names newly claimed into the active profile. */
  added: string[];
  /** Names skipped due to conflict. */
  conflicts: Array<{ name: string; detail: string; paths: string[] }>;
  /** Install paths moved or deduplicated before harness projection. */
  vacated: string[];
  profileName: string;
};

type SkillSource = "agents" | HarnessId;

type Candidate = {
  name: string;
  path: string;
};

/** Roots we watch / scan for externally installed real skill dirs. */
export async function externalSkillRoots(): Promise<
  Array<{
    source: SkillSource;
    path: string;
  }>
> {
  return [
    { source: "agents", path: agentsSkillsPath() },
    ...(await skillImportHarnesses()).map((id) => ({
      source: id as SkillSource,
      path: harnessSkillDir(id),
    })),
  ];
}

async function listCandidates(ids: HarnessId[], shared: boolean): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const path of [...(shared ? [agentsSkillsPath()] : []), ...ids.map(harnessSkillDir)]) {
    if (stat(path)?.isSymbolicLink()) continue;
    for (const name of await entries(path)) {
      if (name.startsWith(".")) continue;
      const child = join(path, name);
      if (stat(child)?.isDirectory() && existsSync(join(child, "SKILL.md")))
        out.push({ name: checkedName(name), path: child });
    }
  }
  return out;
}

/**
 * Absorb externally installed real skill dirs into the active profile:
 * - ~/.agents/skills
 * - ~/.cursor/skills, ~/.claude/skills, ~/.codex/skills, ~/.pi/agent/skills, ~/.omp/agent/skills
 *
 * Symlinks (hub projections) are ignored. Name conflicts with other profiles
 * or library orphans are reported and left in place.
 */
export async function syncSharedToActiveProfile(opts?: {
  dryRun?: boolean;
  /** Override active profile (e.g. during apply of a named profile). */
  profileName?: string;
  profile?: Profile;
  ids?: HarnessId[];
  shared?: boolean;
  candidates?: Candidate[];
  strict?: boolean;
}): Promise<SyncSharedResult> {
  const dryRun = opts?.dryRun ?? false;
  const profileName = opts?.profileName ?? (await getActiveProfile()) ?? undefined;
  if (!profileName) {
    throw new Error("no active profile — run agent-hub apply <name> or pass --profile");
  }

  const ops: WorkspaceOp[] = [];
  const added: string[] = [];
  const conflicts: SyncSharedResult["conflicts"] = [];
  const vacated: string[] = [];

  const shared = agentsSkillsPath();

  const target = await destinationProfile(profileName);
  const profile = opts?.profile ?? target;
  const ids = opts?.ids ?? (await skillImportHarnesses());
  const includeShared = opts?.shared ?? true;
  const candidates = opts?.candidates ?? (await listCandidates(ids, includeShared));
  let changed = false;
  const byName = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byName.get(c.name) ?? [];
    list.push(c);
    byName.set(c.name, list);
  }

  const wsRoot = hubWorkspaceSkillsDir(profileName);

  for (const [name, group] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const owners = await findSkillOwners(name);
    const inActive = owners.profiles.includes(profileName);
    const others = owners.profiles.filter((p) => p !== profileName);
    const paths = group.map((c) => c.path);
    const dest = join(wsRoot, name);

    if (others.length || (owners.library && !inActive)) {
      const detail = [
        ...others.map((p) => join(hubWorkspaceSkillsDir(p), name)),
        ...(owners.library ? [join(hubLibrarySkillsDir(), name)] : []),
        ...paths,
      ].join(", ");
      conflicts.push({ name, detail, paths });
      ops.push({
        action: "sync-external",
        name,
        paths,
        status: "skipped",
        detail: `conflict: kept ${detail}`,
      });
      continue;
    }

    const [primary, ...rest] = group;
    if (!primary) continue;
    const keep = inActive ? dest : primary.path;
    const duplicates = inActive ? group : rest;
    let conflict = false;
    for (const c of duplicates) {
      if (!(await isDuplicateSkill(keep, c.path))) {
        const detail = `conflicting packages kept in place: ${[...new Set([keep, ...paths])].join(", ")}`;
        conflicts.push({ name, detail, paths });
        ops.push({ action: "sync-external", name, paths, status: "skipped", detail });
        conflict = true;
        break;
      }
    }
    if (conflict) continue;

    if (!inActive) {
      if (!dryRun) {
        await directory(wsRoot);
        if (!profile.skills[name]) {
          profile.skills[name] = Object.fromEntries(
            HARNESSES.map((id) => [id, !opts?.strict && ids.includes(id)]),
          ) as Profile["skills"][string];
          changed = true;
        }
        await rename(primary.path, dest);
      }
      added.push(name);
      vacated.push(primary.path);
      ops.push({
        action: "sync-external",
        name,
        paths: [primary.path, dest],
        before: primary.path,
        after: dest,
        status: dryRun ? "planned" : "ok",
        detail: `${dryRun ? "would move" : "move"} ${primary.path} → ${dest}`,
      });
    }
    for (const c of duplicates) {
      if (!dryRun) {
        if (!(await isDuplicateSkill(dest, c.path))) {
          const detail = `package changed during sync: ${dest}, ${c.path}`;
          conflicts.push({ name, detail, paths: [c.path] });
          ops.push({ action: "sync-external", name, paths, status: "skipped", detail });
          continue;
        }
        await removePath(c.path);
      }
      vacated.push(c.path);
      ops.push({
        action: "sync-external",
        name,
        paths: [c.path, dest],
        before: c.path,
        after: "absent",
        status: dryRun ? "planned" : "ok",
        detail: `${dryRun ? "would drop" : "drop"} identical copy ${c.path}`,
      });
    }
  }

  if (changed) await saveProfile(profile);
  if (includeShared && !conflicts.some((c) => c.paths.some((p) => p.startsWith(shared + "/")))) {
    const left = (await entries(shared)).filter(
      (n) => !n.startsWith(".") && !vacated.includes(join(shared, n)),
    );
    if (left.length || stat(shared)?.isSymbolicLink()) {
      ops.push({
        action: "park-shared",
        status: "skipped",
        detail: `unmanaged files kept in ${shared}. Review and migrate separately.`,
      });
    }
  }

  return { ops, added, conflicts, vacated, profileName };
}

export function formatSyncSharedResult(r: SyncSharedResult): string {
  const lines: string[] = [
    `profile: ${r.profileName}`,
    `added: ${r.added.length ? r.added.join(", ") : "(none)"}`,
  ];
  if (r.conflicts.length) {
    lines.push("conflicts:");
    for (const c of r.conflicts) {
      lines.push(`  ${c.name} — ${c.detail}`);
    }
  }
  for (const o of r.ops) {
    lines.push(`${o.status.padEnd(8)} ${o.action}${o.detail ? ` — ${o.detail}` : ""}`);
  }
  return lines.join("\n");
}

/**
 * Watch ~/.agents/skills + all harness skill dirs; debounce-sync into active profile.
 */
export async function watchSharedSkills(opts: {
  signal?: AbortSignal;
  debounceMs?: number;
  onSync?: (result: SyncSharedResult, plan: ChangeSet) => void | Promise<void>;
  harness?: HarnessId;
  shared?: boolean;
  dryRun?: boolean;
  apply?: boolean;
  onError?: (err: unknown) => void;
  profileName?: string;
}): Promise<void> {
  const roots = (await externalSkillRoots()).filter((root) =>
    root.source === "agents"
      ? !opts.harness && opts.shared !== false
      : !opts.harness || opts.harness === root.source,
  );
  if (!roots.length) throw new Error("No enabled skill roots to watch");
  const name = opts.profileName ?? (await getActiveProfile());
  if (!name) throw new Error("No active profile. Pass --profile.");
  await destinationProfile(name);
  const init = new ChangeSet("watch roots");
  await init.run(async () => {
    for (const r of roots) if (!stat(r.path)) await directory(r.path);
  });
  if (!opts.dryRun) await execute(init);

  const debounceMs = opts.debounceMs ?? 400;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let pending = false;

  const run = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const plan = new ChangeSet("watch sync");
      await plan.run(async () => {
        const enabled = await skillImportHarnesses();
        if (opts.harness && !enabled.includes(opts.harness))
          throw new Error("Disabled harness " + opts.harness);
        const result = await syncSharedToActiveProfile({
          profileName: opts.profileName,
          dryRun: opts.apply,
          ids: opts.harness ? [opts.harness] : enabled,
          shared: !opts.harness && opts.shared !== false,
        });
        if (result.ops.some((op) => op.status === "skipped"))
          plan.blockers.push("Review conflicting or shared packages before syncing");
        if (result.conflicts.length) plan.blockers.push(...result.conflicts.map((c) => c.detail));
        if (!opts.apply) checkDependencies(plan);
        await opts.onSync?.(result, plan);
      });
      if (!opts.dryRun) await execute(plan);
    } catch (err) {
      opts.onError?.(err);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        void run();
      }
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), debounceMs);
  };

  await run();
  if (opts.dryRun || opts.signal?.aborted) return;

  const watchers = roots
    .filter((r) => stat(r.path)?.isDirectory())
    .map((r) => watch(r.path, { recursive: true }));
  if (!watchers.length) throw new Error("No real directories to watch");
  const abort = () => {
    for (const w of watchers) void w.return?.();
  };
  opts.signal?.addEventListener("abort", abort, { once: true });

  try {
    await Promise.race(
      watchers.map(async (watcher) => {
        for await (const _event of watcher) {
          if (opts.signal?.aborted) break;
          schedule();
        }
      }),
    );
  } finally {
    if (timer) clearTimeout(timer);
    abort();
    opts.signal?.removeEventListener("abort", abort);
  }
}
