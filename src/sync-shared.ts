import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, watch } from "node:fs/promises";
import { join } from "node:path";
import {
  getActiveProfile,
  loadConfig,
  skillImportHarnesses,
  loadProfileIfExists,
  saveProfile,
} from "./config.ts";
import { findSkillOwners } from "./ownership.ts";
import {
  agentsSkillsPath,
  harnessSkillDir,
  hubLibrarySkillsDir,
  hubWorkspaceSkillsDir,
} from "./paths.ts";
import type { HarnessId, Profile } from "./types.ts";
import { ensureSharedParked, type WorkspaceOp } from "./workspace.ts";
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
export async function externalSkillRoots(): Promise<Array<{
  source: SkillSource;
  path: string;
}>> {
  return [
    { source: "agents", path: agentsSkillsPath() },
    ...(await skillImportHarnesses()).map((id) => ({
      source: id as SkillSource,
      path: harnessSkillDir(id),
    })),
  ];
}

async function isRealSkillDir(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  const st = await lstat(path);
  // Hub projections are symlinks — never absorb those.
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  return existsSync(join(path, "SKILL.md"));
}

async function listCandidates(): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const root of await externalSkillRoots()) {
    if (!existsSync(root.path)) continue;
    if (root.source === "agents" && (await lstat(root.path)).isSymbolicLink()) continue;
    let entries: string[];
    try {
      entries = await readdir(root.path);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const child = join(root.path, name);
      if (!(await isRealSkillDir(child))) continue;
      out.push({ name, path: child });
    }
  }
  return out;
}

async function enableSkillOnProfile(
  profileName: string,
  skillName: string,
): Promise<void> {
  const cfg = await loadConfig();
  const profile: Profile = await loadProfileIfExists(profileName) ?? {
    name: profileName,
    description: `workspace ${profileName}`,
    skills: {},
    mcp: {},
  };
  // A captured or explicitly configured skill already has a harness matrix.
  if (profile.skills[skillName]) return;
  await saveProfile({
    ...profile,
    skills: { ...profile.skills, [skillName]: cfg.harnesses },
  });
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
}): Promise<SyncSharedResult> {
  const dryRun = opts?.dryRun ?? false;
  const profileName =
    opts?.profileName ?? (await getActiveProfile()) ?? undefined;
  if (!profileName) {
    throw new Error(
      "no active profile — run agent-hub apply <name> or pass --profile",
    );
  }

  const ops: WorkspaceOp[] = [];
  const added: string[] = [];
  const conflicts: SyncSharedResult["conflicts"] = [];
  const vacated: string[] = [];

  // Ensure shared agents dir exists (parked empty by default).
  const shared = agentsSkillsPath();

  const candidates = await listCandidates();
  const byName = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byName.get(c.name) ?? [];
    list.push(c);
    byName.set(c.name, list);
  }

  const wsRoot = hubWorkspaceSkillsDir(profileName);

  for (const [name, group] of [...byName.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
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
        ops.push({ action: "sync-external", status: "skipped", detail });
        conflict = true;
        break;
      }
    }
    if (conflict) continue;

    if (!inActive) {
      if (!dryRun) {
        await mkdir(wsRoot, { recursive: true });
        await enableSkillOnProfile(profileName, name);
        await rename(primary.path, dest);
      }
      added.push(name);
      vacated.push(primary.path);
      ops.push({
        action: "sync-external",
        status: dryRun ? "planned" : "ok",
        detail: `${dryRun ? "would move" : "moved"} ${primary.path} → ${dest}`,
      });
    }
    for (const c of duplicates) {
      if (!dryRun) {
        if (!(await isDuplicateSkill(dest, c.path))) {
          const detail = `package changed during sync: ${dest}, ${c.path}`;
          conflicts.push({ name, detail, paths: [c.path] });
          ops.push({ action: "sync-external", status: "skipped", detail });
          continue;
        }
        await rm(c.path, { recursive: true, force: true });
      }
      vacated.push(c.path);
      ops.push({
        action: "sync-external",
        status: dryRun ? "planned" : "ok",
        detail: `${dryRun ? "would drop" : "dropped"} identical copy ${c.path}`,
      });
    }
  }

  // Park ~/.agents/skills when no conflicting skills remain there.
  const agentsLeft = existsSync(shared) && (await lstat(shared)).isDirectory()
    ? (await readdir(shared)).filter((n) => !n.startsWith(".") && !vacated.includes(join(shared, n)))
    : [];
  let agentsSkillLeft = 0;
  for (const n of agentsLeft) {
    if (await isRealSkillDir(join(shared, n))) agentsSkillLeft++;
  }
  if (agentsSkillLeft === 0) {
    const parked = await ensureSharedParked(dryRun, new Set(vacated));
    ops.push(parked);
  } else {
    ops.push({
      action: "park-shared",
      status: "skipped",
      detail: `${agentsSkillLeft} conflicting skill(s) still in ${shared}`,
    });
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
    lines.push(
      `${o.status.padEnd(8)} ${o.action}${o.detail ? ` — ${o.detail}` : ""}`,
    );
  }
  return lines.join("\n");
}

/**
 * Watch ~/.agents/skills + all harness skill dirs; debounce-sync into active profile.
 */
export async function watchSharedSkills(opts: {
  signal?: AbortSignal;
  debounceMs?: number;
  onSync?: (result: SyncSharedResult) => void;
  onError?: (err: unknown) => void;
  profileName?: string;
}): Promise<void> {
  const roots = await externalSkillRoots();
  for (const r of roots) {
    await mkdir(r.path, { recursive: true });
  }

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
      const result = await syncSharedToActiveProfile({
        profileName: opts.profileName,
      });
      await opts.onSync?.(result);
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

  const watchers = roots.map((r) => watch(r.path, { recursive: true }));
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
