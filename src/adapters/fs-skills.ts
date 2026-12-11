import {
  readdir,
  lstat,
  symlink,
  unlink,
  mkdir,
  rename,
  readlink,
  rm,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { existsSync } from "node:fs";
import type { HarnessId, OpResult, SkillRef } from "../types.ts";
import { hubLibrarySkillsDir } from "../paths.ts";
import { isDuplicateSkill, replaceSkillSymlink } from "../skill-contents.ts";

/** List skill directories that contain SKILL.md under roots. */
export async function listSkillDirs(
  roots: string[],
  source: string,
): Promise<SkillRef[]> {
  const out: SkillRef[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const path = join(root, name);
      const skillMd = join(path, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, path, source: `${source}:${root}` });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Enable = ensure symlink at targetDir/name → sourcePath.
 * Disable = remove symlink, or relocate a real directory into the library.
 */
export async function setSkillLink(opts: {
  harness: HarnessId;
  targetDir: string;
  name: string;
  sourcePath: string | undefined;
  enabled: boolean;
  dryRun: boolean;
  /** In a preview, sync may already have scheduled this directory to move. */
  vacated?: boolean;
}): Promise<OpResult> {
  const { harness, targetDir, name, sourcePath, enabled, dryRun } = opts;
  const dest = join(targetDir, name);
  const action = enabled ? "enable" : "disable";
  const st = dryRun && opts.vacated ? undefined : await lstat(dest).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });

  if (enabled) {
    if (!sourcePath) {
      return {
        harness,
        kind: "skill",
        name,
        action,
        status: "skipped",
        detail: "no catalog source path",
      };
    }
    if (st && !st.isSymbolicLink()) {
      return { harness, kind: "skill", name, action, status: "skipped", detail: `occupied: kept ${dest}` };
    }
    if (st && resolve(targetDir, await readlink(dest)) === resolve(sourcePath)) {
      return { harness, kind: "skill", name, action: "noop", status: "ok", detail: "already linked to this workspace" };
    }
    if (dryRun) {
      return {
        harness,
        kind: "skill",
        name,
        action: "would-enable",
        status: "planned",
        detail: `symlink ${dest} -> ${sourcePath}`,
      };
    }
    await mkdir(targetDir, { recursive: true });
    if (st) {
      await replaceSkillSymlink(dest, sourcePath);
    } else {
      await symlink(sourcePath, dest);
    }
    return {
      harness,
      kind: "skill",
      name,
      action,
      status: "ok",
      detail: `linked ${dest}`,
    };
  }

  // disable
  if (!st) {
    return {
      harness,
      kind: "skill",
      name,
      action: "noop",
      status: "ok",
      detail: "already absent",
    };
  }
  if (st.isSymbolicLink()) {
    if (dryRun) {
      return {
        harness,
        kind: "skill",
        name,
        action: "would-disable",
        status: "planned",
        detail: `unlink ${dest}`,
      };
    }
    await unlink(dest);
    return {
      harness,
      kind: "skill",
      name,
      action,
      status: "ok",
      detail: `unlinked ${dest}`,
    };
  }

  // Real directory: absorb into library (or rm duplicate) so harness no longer sees it.
  const lib = join(hubLibrarySkillsDir(), name);
  if (!existsSync(lib)) {
    if (dryRun) {
      return {
        harness,
        kind: "skill",
        name,
        action: "would-disable",
        status: "planned",
        detail: `would move ${dest} → ${lib}`,
      };
    }
    await mkdir(hubLibrarySkillsDir(), { recursive: true });
    await rename(dest, lib);
    return {
      harness,
      kind: "skill",
      name,
      action,
      status: "ok",
      detail: `moved to library ${lib}`,
    };
  }
  if (!(await isDuplicateSkill(lib, dest))) {
    return { harness, kind: "skill", name, action, status: "skipped", detail: `conflict: kept ${dest} and ${lib}` };
  }
  if (dryRun) {
    return {
      harness,
      kind: "skill",
      name,
      action: "would-disable",
      status: "planned",
      detail: `would rm duplicate ${dest} (library has ${name})`,
    };
  }
  await rm(dest, { recursive: true, force: true });
  return {
    harness,
    kind: "skill",
    name,
    action,
    status: "ok",
    detail: `removed duplicate ${dest}`,
  };
}
