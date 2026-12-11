import {
  cp,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { skillImportHarnesses } from "./config.ts";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { copySkillPackage, isDuplicateSkill, replaceSkillSymlink } from "./skill-contents.ts";
import { listSkillDirs } from "./adapters/fs-skills.ts";
import type { OpResult, Profile } from "./types.ts";
import { HARNESSES, type HarnessId } from "./types.ts";
import {
  agentsSkillsPath,
  harnessSkillDir,
  hubLibrarySkillsDir,
  hubWorkspaceSkillsDir,
  hubWorkspacesDir,
  packageRoot,
  resolveSkillInstallPath,
} from "./paths.ts";

export type WorkspaceOp = {
  action: string;
  status: "ok" | "planned" | "skipped" | "error";
  detail?: string;
  unchanged?: boolean;
};

function skillHasAnyHarness(flags: Partial<Record<HarnessId, boolean>>): boolean {
  return HARNESSES.some((h) => flags[h] === true);
}

async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/** True if path exists and is a symlink. */
async function isSymlink(path: string): Promise<boolean> {
  const st = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  return st?.isSymbolicLink() === true;
}

/** True if path exists as a real directory (not a symlink). */
async function isRealDir(path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  const st = await lstat(path);
  return st.isDirectory() && !st.isSymbolicLink();
}

/**
 * Move a skill directory into the library if missing there.
 * Returns the library path for the skill.
 */
export async function absorbSkillIntoLibrary(
  name: string,
  sourcePath: string,
  dryRun: boolean,
): Promise<WorkspaceOp> {
  const dest = join(hubLibrarySkillsDir(), name);
  if (existsSync(dest)) {
    if (!(await isDuplicateSkill(dest, sourcePath))) {
      return { action: "library-absorb", status: "skipped", detail: `conflict: kept ${sourcePath} and ${dest}` };
    }
    if (!dryRun) await rm(sourcePath, { recursive: true });
    return {
      action: "library-absorb",
      status: dryRun ? "planned" : "ok",
      detail: `${dryRun ? "would drop" : "dropped"} identical copy ${sourcePath}`,
    };
  }
  if (dryRun) {
    return {
      action: "library-absorb",
      status: "planned",
      detail: `would move ${sourcePath} → ${dest}`,
    };
  }
  await ensureDir(hubLibrarySkillsDir());
  await rename(sourcePath, dest);
  return {
    action: "library-absorb",
    status: "ok",
    detail: `moved ${sourcePath} → ${dest}`,
  };
}

/**
 * One-shot / apply prelude:
 * - optionally absorb ~/.agents/skills into library (prefer syncSharedToActiveProfile)
 * - absorb real (non-symlink) dirs from harness skill folders into library
 */
export async function migrateSkillsToLibrary(opts?: {
  dryRun?: boolean;
  /** When true, leave ~/.agents/skills alone (handled by sync → active profile). */
  skipShared?: boolean;
  /** When true, leave harness skill dirs alone (also handled by sync → active). */
  skipHarness?: boolean;
}): Promise<WorkspaceOp[]> {
  const dryRun = opts?.dryRun ?? false;
  const skipShared = opts?.skipShared ?? false;
  const skipHarness = opts?.skipHarness ?? false;
  const ops: WorkspaceOp[] = [];
  if (!dryRun) {
    await ensureDir(hubLibrarySkillsDir());
    await ensureDir(hubWorkspacesDir());
  }

  const shared = agentsSkillsPath();
  const roots = [
    ...(skipShared ? [] : [shared]),
    ...(skipHarness ? [] : (await skillImportHarnesses()).map(harnessSkillDir)),
  ];
  type Entry = { path: string; real: string; movable: boolean; shared: boolean };
  const groups = new Map<string, Entry[]>();
  for (const root of roots) {
    const linkedRoot = await isSymlink(root);
    for (const ref of await listSkillDirs([root], "migration")) {
      const group = groups.get(ref.name) ?? [];
      group.push({
        path: ref.path,
        real: await realpath(ref.path),
        movable: !linkedRoot && await isRealDir(ref.path),
        shared: root === shared,
      });
      groups.set(ref.name, group);
    }
  }

  let sharedConflict = false;
  const vacated = new Set<string>();
  for (const [name, group] of groups) {
    const primary = group.find((item) => item.movable) ?? group.find((item) => item.shared);
    if (!primary) continue; // Private harness symlinks remain visible in place.
    const library = join(hubLibrarySkillsDir(), name);
    const inLibrary = existsSync(library);
    const keep = inLibrary ? await realpath(library) : primary.real;
    let conflict = false;
    for (const item of group) {
      if (keep !== item.real && !(await isDuplicateSkill(keep, item.real))) {
        const paths = [...(inLibrary ? [library] : []), ...group.map((c) => c.path)];
        ops.push({ action: "library-absorb", status: "skipped", detail: `conflict: kept ${paths.join(", ")}` });
        if (group.some((c) => c.shared)) sharedConflict = true;
        conflict = true;
        break;
      }
    }
    if (conflict) continue;

    if (!inLibrary) {
      if (primary.movable) {
        ops.push(await absorbSkillIntoLibrary(name, primary.path, dryRun));
        vacated.add(primary.path);
      } else {
        // Parking the shared link must leave its external target intact.
        if (!dryRun) await copySkillPackage(primary.real, library);
        ops.push({ action: "library-absorb", status: dryRun ? "planned" : "ok",
          detail: `${dryRun ? "would copy" : "copied"} ${primary.real} → ${library}` });
      }
    }

    for (const item of group) {
      if (!item.movable || (!inLibrary && item.real === primary.real) || (inLibrary && item.real === keep)) continue;
      if (dryRun) {
        ops.push({ action: "library-absorb", status: "planned", detail: `would drop identical copy ${item.path}` });
      } else {
        const op = await absorbSkillIntoLibrary(name, item.path, false);
        ops.push(op);
        if (op.status === "skipped") {
          if (item.shared) sharedConflict = true;
          continue;
        }
      }
      vacated.add(item.path);
    }
  }
  if (!skipShared && !sharedConflict) ops.push(await ensureSharedParked(dryRun, vacated));
  return ops;
}

/** Ensure ~/.agents/skills is an empty real directory (no leaked shared pool). */
export async function ensureSharedParked(dryRun: boolean, vacated: ReadonlySet<string> = new Set()): Promise<WorkspaceOp> {
  const shared = agentsSkillsPath();
  if (await isSymlink(shared)) {
    if (dryRun) {
      return {
        action: "park-shared",
        status: "planned",
        detail: `would replace symlink ${shared} with empty dir`,
      };
    }
    await unlink(shared);
    await ensureDir(shared);
    return {
      action: "park-shared",
      status: "ok",
      detail: `replaced symlink with empty ${shared}`,
    };
  }
  if (await isRealDir(shared)) {
    const entries = (await readdir(shared)).filter((n) => !n.startsWith(".") && !vacated.has(join(shared, n)));
    for (const name of entries) {
      const path = join(shared, name);
      if (await isRealDir(path) && existsSync(join(path, "SKILL.md"))) {
        return { action: "park-shared", status: "skipped", detail: `kept skill in place: ${path}` };
      }
    }
    if (entries.length === 0) {
      return {
        action: "park-shared",
        status: "ok",
        detail: `${shared} already empty`,
          unchanged: true,
      };
    }
    // Non-empty real dir should have been migrated; force park.
    if (dryRun) {
      return {
        action: "park-shared",
        status: "planned",
        detail: `would park non-empty ${shared} (${entries.length} entries)`,
      };
    }
    const parked = `${shared}.hub-parked-${Date.now()}`;
    await rename(shared, parked);
    await ensureDir(shared);
    return {
      action: "park-shared",
      status: "ok",
      detail: `parked ${parked}; empty ${shared}`,
    };
  }
  if (!dryRun) await ensureDir(join(shared, ".."));
  if (!dryRun) await ensureDir(shared);
  return {
    action: "park-shared",
    status: dryRun ? "planned" : "ok",
    detail: dryRun ? `would create empty ${shared}` : `ensured empty ${shared}`,
  };
}

/**
 * Materialize profile workspace: symlinks into library for skills with any
 * harness enabled; remove workspace entries that are fully off.
 */
export async function syncWorkspace(
  profile: Profile,
  dryRun: boolean,
  incoming: ReadonlySet<string> = new Set(),
): Promise<WorkspaceOp[]> {
  const ops: WorkspaceOp[] = [];
  const ws = hubWorkspaceSkillsDir(profile.name);
  if (!existsSync(ws) && !incoming.size) {
    if (!dryRun) await ensureDir(ws);
    ops.push({
      action: "workspace-dir",
      status: dryRun ? "planned" : "ok",
      detail: `${dryRun ? "would create" : "created"} ${ws}`,
    });
  }

  const desired = new Set<string>();
  for (const [name, flags] of Object.entries(profile.skills)) {
    if (skillHasAnyHarness(flags)) desired.add(name);
  }

  // Add / refresh desired
  for (const name of desired) {
    const lib = join(hubLibrarySkillsDir(), name);
    const dest = join(ws, name);
    // Profile-private real copy (from skill install) — already present.
    if (existsSync(dest) || incoming.has(name)) {
      if (await isSymlink(dest)) {
        ops.push({
          action: "workspace-link",
          status: "ok",
          unchanged: true,
          detail: `${name} already linked`,
        });
        continue;
      }
      ops.push({
        action: "workspace-link",
        status: "ok",
        unchanged: true,
        detail: `${name}: profile-private package in workspace`,
      });
      continue;
    }
    if (!existsSync(join(lib, "SKILL.md"))) {
      ops.push({
        action: "workspace-link",
        status: "skipped",
        detail: `${name}: not in library (${lib})`,
      });
      continue;
    }
    if (dryRun) {
      ops.push({
        action: "workspace-link",
        status: "planned",
        detail: `would link ${dest} → ${lib}`,
      });
      continue;
    }
    if (await isSymlink(dest)) await replaceSkillSymlink(dest, lib);
    else await symlink(lib, dest);
    ops.push({
      action: "workspace-link",
      status: "ok",
      detail: `linked ${name}`,
    });
  }

  // Remove workspace skills not desired
  if (existsSync(ws)) {
    const entries = await readdir(ws);
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      if (desired.has(name)) continue;
      const dest = join(ws, name);
      if (!(await isSymlink(dest))) {
        ops.push({
          action: "workspace-unlink",
          status: "skipped",
          detail: `${name}: refusing to remove non-symlink`,
        });
        continue;
      }
      if (dryRun) {
        ops.push({
          action: "workspace-unlink",
          status: "planned",
          detail: `would unlink ${dest}`,
        });
        continue;
      }
      await unlink(dest);
      ops.push({
        action: "workspace-unlink",
        status: "ok",
        detail: `unlinked ${name}`,
      });
    }
  }

  return ops;
}

/**
 * Resolve skill package path: active/workspace first, then library.
 */
export async function resolveSkillSource(
  name: string,
  profileName?: string,
): Promise<string | undefined> {
  if (profileName) {
    const ws = join(hubWorkspaceSkillsDir(profileName), name);
    if (existsSync(join(ws, "SKILL.md"))) return ws;
  }
  const lib = join(hubLibrarySkillsDir(), name);
  if (existsSync(join(lib, "SKILL.md"))) return lib;
  return undefined;
}

/** @deprecated use resolveSkillSource */
export async function resolveLibrarySkill(
  name: string,
): Promise<string | undefined> {
  return resolveSkillSource(name);
}

/**
 * Install a skill into one profile workspace only (real copy, not shared).
 * Conflicts if the name already exists in this or another profile workspace.
 * Does not modify harness dirs — call apply afterward.
 */
export async function installSkillToWorkspace(opts: {
  sourcePath: string;
  profileName: string;
  dryRun?: boolean;
}): Promise<{ ops: WorkspaceOp[]; name: string }> {
  const { assertSkillInstallAllowed, findSkillOwners } = await import(
    "./ownership.ts"
  );
  const dryRun = opts.dryRun ?? false;
  const source = resolveSkillInstallPath(opts.sourcePath);
  const name = basename(source);
  const skillMd = join(source, "SKILL.md");
  if (!existsSync(skillMd)) {
    throw new Error(
      `not a skill directory (missing SKILL.md): ${source}` +
        ` (tried cwd ${process.cwd()} and package ${packageRoot()})`,
    );
  }

  const owners = await findSkillOwners(name);
  assertSkillInstallAllowed(name, opts.profileName, owners);

  const ops: WorkspaceOp[] = [];
  const ws = hubWorkspaceSkillsDir(opts.profileName);
  const dest = join(ws, name);

  if (dryRun) {
    ops.push({
      action: "workspace-install",
      status: "planned",
      detail: `would copy ${source} → ${dest} (profile-private)`,
    });
    return { ops, name };
  }

  await ensureDir(ws);
  await cp(source, dest, { recursive: true });
  ops.push({
    action: "workspace-install",
    status: "ok",
    detail: `copied into workspace ${opts.profileName} (profile-private)`,
  });

  return { ops, name };
}

/**
 * Move/copy an orphan library skill into a profile workspace (claims the name).
 */
export async function adoptSkillFromLibrary(opts: {
  name: string;
  profileName: string;
  dryRun?: boolean;
}): Promise<{ ops: WorkspaceOp[]; name: string }> {
  const { assertSkillAdoptAllowed, findSkillOwners } = await import(
    "./ownership.ts"
  );
  const dryRun = opts.dryRun ?? false;
  const name = opts.name;
  const owners = await findSkillOwners(name);
  assertSkillAdoptAllowed(name, opts.profileName, owners);

  const lib = join(hubLibrarySkillsDir(), name);
  const dest = join(hubWorkspaceSkillsDir(opts.profileName), name);
  const ops: WorkspaceOp[] = [];

  if (dryRun) {
    ops.push({
      action: "workspace-adopt",
      status: "planned",
      detail: `would move ${lib} → ${dest}`,
    });
    return { ops, name };
  }

  await ensureDir(hubWorkspaceSkillsDir(opts.profileName));
  await rename(lib, dest);
  ops.push({
    action: "workspace-adopt",
    status: "ok",
    detail: `moved library → workspace ${opts.profileName}`,
  });
  return { ops, name };
}

/**
 * Remove a skill from one profile workspace. Other profiles untouched.
 * If no other profile owns the name, also drop the orphan library copy.
 */
export async function removeSkillFromWorkspace(opts: {
  name: string;
  profileName: string;
  dryRun?: boolean;
}): Promise<{ ops: WorkspaceOp[]; name: string }> {
  const { findSkillOwners, skillUsedElsewhere } = await import(
    "./ownership.ts"
  );
  const dryRun = opts.dryRun ?? false;
  const name = opts.name;
  const ops: WorkspaceOp[] = [];
  const dest = join(hubWorkspaceSkillsDir(opts.profileName), name);

  if (!existsSync(dest)) {
    ops.push({
      action: "workspace-remove",
      status: "skipped",
      detail: `${name} not in workspace ${opts.profileName}`,
    });
    return { ops, name };
  }

  if (dryRun) {
    ops.push({
      action: "workspace-remove",
      status: "planned",
      detail: `would remove ${dest}`,
    });
  } else if (await isSymlink(dest)) {
    await unlink(dest);
    ops.push({
      action: "workspace-remove",
      status: "ok",
      detail: `unlinked ${dest}`,
    });
  } else {
    await rm(dest, { recursive: true, force: true });
    ops.push({
      action: "workspace-remove",
      status: "ok",
      detail: `deleted ${dest}`,
    });
  }

  const lib = join(hubLibrarySkillsDir(), name);
  if (dryRun) {
    const owners = await findSkillOwners(name);
    if (
      !skillUsedElsewhere(name, opts.profileName, owners) &&
      existsSync(lib)
    ) {
      ops.push({
        action: "library-remove",
        status: "planned",
        detail: `would remove orphan library ${lib}`,
      });
    }
  } else {
    const ownersAfter = await findSkillOwners(name);
    if (!ownersAfter.profiles.length && existsSync(lib)) {
      await rm(lib, { recursive: true, force: true });
      ops.push({
        action: "library-remove",
        status: "ok",
        detail: `removed orphan library ${lib}`,
      });
    }
  }

  return { ops, name };
}

export function formatWorkspaceOps(ops: WorkspaceOp[]): string {
  if (!ops.length) return "(no workspace ops)";
  return ops
    .map(
      (o) =>
        `${o.status.padEnd(8)} ${o.action}${o.detail ? ` — ${o.detail}` : ""}`,
    )
    .join("\n");
}

/** Map workspace ops into OpResult-shaped hub rows for unified apply output. */
export function workspaceOpsAsResults(
  ops: WorkspaceOp[],
  harness: HarnessId = "pi",
): OpResult[] {
  return ops.map((o) => ({
    harness,
    kind: "skill" as const,
    name: "_workspace",
    action: o.unchanged ? "noop" : o.action.includes("unlink") || o.action.includes("park")
      ? (o.status === "planned" ? "would-disable" : "disable")
      : (o.status === "planned" ? "would-enable" : "enable"),
    status: o.status,
    detail: `${o.action}${o.detail ? `: ${o.detail}` : ""}`,
  }));
}

/** List skill names currently in a workspace. */
export async function listWorkspaceSkills(
  profileName: string,
): Promise<string[]> {
  const ws = hubWorkspaceSkillsDir(profileName);
  if (!existsSync(ws)) return [];
  const refs = await listSkillDirs([ws], "workspace");
  return refs.map((r) => r.name);
}

/** List skill names in the library. */
export async function listLibrarySkills(): Promise<string[]> {
  const refs = await listSkillDirs([hubLibrarySkillsDir()], "library");
  return refs.map((r) => r.name);
}

/**
 * Copy skill membership from one profile workspace into another.
 * Reuses library symlink when possible; otherwise copies the package.
 * Does not remove from the source profile.
 */
export async function copySkillsBetweenProfiles(opts: {
  fromProfile: string;
  toProfile: string;
  names: string[];
  dryRun?: boolean;
}): Promise<{ ops: WorkspaceOp[]; copied: string[]; skipped: string[] }> {
  const dryRun = opts.dryRun ?? false;
  const ops: WorkspaceOp[] = [];
  const copied: string[] = [];
  const skipped: string[] = [];

  if (opts.fromProfile === opts.toProfile) {
    throw new Error("from and to profiles must differ");
  }

  const { loadProfile, saveProfile } = await import("./config.ts");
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

  const fromWs = hubWorkspaceSkillsDir(opts.fromProfile);
  const toWs = hubWorkspaceSkillsDir(opts.toProfile);
  if (!dryRun) await ensureDir(toWs);

  for (const name of opts.names) {
    const fromPath = join(fromWs, name);
    const toPath = join(toWs, name);
    if (!existsSync(join(fromPath, "SKILL.md"))) {
      ops.push({
        action: "skill-copy",
        status: "skipped",
        detail: `${name} not in workspace ${opts.fromProfile}`,
      });
      skipped.push(name);
      continue;
    }
    if (existsSync(toPath)) {
      ops.push({
        action: "skill-copy",
        status: "ok",
        detail: `${name} already in ${opts.toProfile}`,
      });
      skipped.push(name);
      // still sync flags from source if missing
      if (!dryRun && !toProfile.skills[name] && fromProfile.skills[name]) {
        toProfile = {
          ...toProfile,
          skills: {
            ...toProfile.skills,
            [name]: { ...fromProfile.skills[name]! },
          },
        };
      }
      continue;
    }

    if (dryRun) {
      ops.push({
        action: "skill-copy",
        status: "planned",
        detail: `would copy ${name} ${opts.fromProfile} → ${opts.toProfile}`,
      });
      copied.push(name);
      continue;
    }

    // Prefer linking to library when source is a symlink into library.
    let linked = false;
    if (await isSymlink(fromPath)) {
      const { readlink } = await import("node:fs/promises");
      const target = await readlink(fromPath);
      const abs = target.startsWith("/")
        ? target
        : join(fromWs, target);
      if (abs.startsWith(hubLibrarySkillsDir())) {
        await symlink(abs, toPath);
        linked = true;
      }
    }
    if (!linked) {
      await copySkillPackage(fromPath, toPath);
    }

    const flags = fromProfile.skills[name] ?? {
      cursor: true,
      claude: false,
      codex: true,
      pi: true,
      omp: true,
      antigravity: true,
    };
    toProfile = {
      ...toProfile,
      skills: { ...toProfile.skills, [name]: { ...flags } },
    };
    copied.push(name);
    ops.push({
      action: "skill-copy",
      status: "ok",
      detail: `${name} → workspace ${opts.toProfile}`,
    });
  }

  if (!dryRun && (copied.length || skipped.length)) {
    await saveProfile(toProfile);
  }

  return { ops, copied, skipped };
}
