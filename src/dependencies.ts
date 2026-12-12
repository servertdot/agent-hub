import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { checkDestination, stat, version, type ChangeSet, type Image } from "./changes.ts";
import { parseProfileFiles, parseState } from "./config.ts";
import {
  agentsSkillsPath,
  harnessSkillDir,
  hubLibrarySkillsDir,
  hubProfilesDir,
  hubStatePath,
  hubWorkspacesDir,
} from "./paths.ts";
import { HARNESSES } from "./types.ts";

// realpath alone cannot resolve a link to a skills directory that the plan
// is about to create. Follow the existing prefix, including dangling aliases.
function physicalDirectory(path: string, depth = 0): string {
  if (existsSync(path)) return realpathSync.native(path);
  if (depth >= 40 || path === dirname(path)) return path;
  const parent = dirname(path);
  if (stat(path)?.isSymbolicLink())
    return physicalDirectory(resolve(parent, readlinkSync(path)), depth + 1);
  return join(physicalDirectory(parent, depth + 1), basename(path));
}

function entry(path: string) {
  return join(physicalDirectory(dirname(path)), basename(path));
}

// For a planned entry there may be no inode to compare yet. Probe an existing
// directory on the same volume using a different spelling, without writing.
function ignoresCase(dir: string, device: number) {
  for (let path = dir; path !== dirname(path); path = dirname(path)) {
    const current = stat(path);
    if (!current || current.dev !== device || stat(dirname(path))?.dev !== device) break;
    const name = basename(path);
    const alternate = name.replace(/[a-z]/i, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    if (name === alternate) continue;
    const other = stat(join(dirname(path), alternate));
    return other?.dev === device && other.ino === current.ino;
  }
  return false;
}

// lstat preserves the last symlink. Two independent links to one package
// must remain independently editable. For missing paths compare the nearest
// existing parents and inherit their filesystem's spelling rules.
function sameEntry(a: string, b: string) {
  for (let left = a, right = b; ; left = dirname(left), right = dirname(right)) {
    const x = stat(left);
    const y = stat(right);
    if (x || y) {
      if (!x || !y || x.dev !== y.dev || x.ino !== y.ino) return false;
      return left === a || ignoresCase(left, x.dev);
    }
    if (left === dirname(left) || right === dirname(right)) return false;
  }
}

// Folding finds candidates only. The filesystem decides whether they alias.
function pathLookup<T>(paths: Map<string, T>) {
  const fold = (s: string) => s.normalize("NFD").toLowerCase();
  const candidates = new Map<string, string[]>();
  for (const path of paths.keys()) {
    const key = fold(path);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key)!.push(path);
  }
  return (path: string) => {
    if (paths.has(path)) return paths.get(path);
    const alias = candidates.get(fold(path))?.find((other) => sameEntry(path, other));
    return alias === undefined ? undefined : paths.get(alias);
  };
}

function projectedImages(plan: ChangeSet) {
  return pathLookup(new Map(plan.changes.map((c) => [entry(c.path), c.image])));
}

// Backups store literal link targets. A relative target is interpreted from
// the final destination, never from the directory holding the backup.
function linkTarget(path: string, image?: Image) {
  if (image?.type === "link") return image.target;
  if (image && image.type !== "copy") return;
  const source = image?.source ?? path;
  if (stat(source)?.isSymbolicLink()) return readlinkSync(source);
}

export function movedSource(paths: Iterable<string>) {
  return dependencyLookup(new Map(Array.from(paths, (path) => [entry(path), path])));
}

function dependencyLookup(sources: Map<string, string>) {
  const sourceAt = pathLookup(sources);
  return (link: string) => {
    if (!sources.size) return;
    const visited = new Set<string>();
    let path = entry(link);
    while (!visited.has(path)) {
      visited.add(path);
      const target = linkTarget(path);
      if (!target) return;
      const literal = resolve(dirname(path), target);
      path = entry(literal);
      for (let ancestor = path; ancestor !== dirname(ancestor); ancestor = dirname(ancestor)) {
        const removed = sourceAt(ancestor);
        if (removed) return removed;
      }
    }
  };
}

function skillRoots() {
  // CODEX_HOME and CLAUDE_CONFIG_DIR can coincide with another root even
  // without a symlink. A path alone cannot distinguish the clients then.
  const roots = new Map<string, string[]>();
  const add = (path: string, owner: string) => {
    if (!roots.has(path)) roots.set(path, []);
    roots.get(path)!.push(owner);
  };
  add(agentsSkillsPath(), "shared skills");
  add(hubLibrarySkillsDir(), "library");
  for (const id of HARNESSES) add(harnessSkillDir(id), id);
  const workspaces = hubWorkspacesDir();
  if (stat(workspaces)?.isDirectory()) {
    for (const dir of readdirSync(workspaces, { withFileTypes: true })) {
      if (dir.isDirectory()) add(join(workspaces, dir.name, "skills"), "workspace " + dir.name);
    }
  }
  return roots;
}

/** Compare the planned names with every physical root, even if a name has
 * never appeared in readdir. An explicit edit already accounts for that path. */
export function linkedSkillChanges(plan: ChangeSet) {
  const conflicts: { link: string; source: string; sharedBy?: string[] }[] = [];
  const directories = new Map<string, string>();
  const physical = (root: string) => {
    if (!directories.has(root)) directories.set(root, physicalDirectory(root));
    return directories.get(root)!;
  };
  const changed = new Map<string, string>();
  const byRoot = new Map<string, Map<string, string>>();
  for (const { path, before, after } of plan.edits.values()) {
    if (![before, after].some((v) => v.startsWith("link:") || v.startsWith("tree:"))) continue;
    const root = physical(dirname(path));
    const name = basename(path);
    changed.set(join(root, name), path);
    if (!byRoot.has(root)) byRoot.set(root, new Map());
    byRoot.get(root)!.set(name, path);
  }
  if (!changed.size) return conflicts;
  const dependency = dependencyLookup(changed);
  const editsAt = pathLookup(byRoot);
  const included = (path: string) => plan.edits.has(path) || plan.requiredSkills.has(path);
  for (const [root, owners] of skillRoots()) {
    if (plan.edits.has(root)) continue;
    const shared = editsAt(physical(root));
    for (const [name, source] of shared ?? []) {
      const link = join(root, name);
      if (owners.length > 1) conflicts.push({ link, source, sharedBy: owners });
      else if (!included(link)) conflicts.push({ link, source });
    }
    if (!existsSync(root)) continue;
    for (const item of readdirSync(root, { withFileTypes: true })) {
      if (!item.isSymbolicLink() || item.name.startsWith(".") || shared?.has(item.name)) continue;
      const link = join(root, item.name);
      if (included(link)) continue;
      const source = dependency(link);
      if (source) conflicts.push({ link, source });
    }
  }
  return conflicts;
}

function projectedText(plan: ChangeSet, path: string) {
  checkDestination(path);
  const image = plan.edits.get(path)?.image;
  if (image?.type === "absent") return;
  if (image?.type === "file") return image.text;
  const source = image?.type === "copy" ? image.source : path;
  const st = stat(source);
  if (st && !st.isFile()) throw new Error(`Expected regular file: ${path}`);
  if (!image) plan.watch(path);
  return st ? readFileSync(source, "utf8") : undefined;
}

function checkActiveProfile(plan: ChangeSet) {
  const removing = plan.changes.filter((c) => c.after === "absent" && dirname(c.path) === hubProfilesDir());
  const restoring = plan.edits.get(hubStatePath())?.image.type === "copy";
  if (!restoring && !removing.length) return;
  const name = parseState(projectedText(plan, hubStatePath())).activeProfile;
  if (!name) return;
  const base = join(hubProfilesDir(), name);
  if (!restoring && !removing.some((c) => c.path === base + ".yaml" || c.path === base + ".yml")) return;
  const { path, profile } = parseProfileFiles(
    name,
    projectedText(plan, base + ".yaml"),
    projectedText(plan, base + ".yml"),
  );
  if (!profile)
    throw new Error(
      `Active profile ${name} requires ${path} for ${hubStatePath()}. Restore the profile or undo the later activation first.`,
    );
}

function isSkillPath(path: string) {
  const root = dirname(path);
  return (
    root === agentsSkillsPath() ||
    root === hubLibrarySkillsDir() ||
    HARNESSES.some((id) => harnessSkillDir(id) === root) ||
    (basename(root) === "skills" && dirname(dirname(root)) === hubWorkspacesDir())
  );
}

/** A link backup preserves the literal target. Pin its package version too,
 * sharing the digest across clients that use the same package. */
export function linkedSkillVersion(path: string, cache: Map<string, string>) {
  if (!isSkillPath(path) || !existsSync(join(path, "SKILL.md"))) return;
  const source = realpathSync.native(path);
  if (!cache.has(source)) cache.set(source, version(source));
  return cache.get(source);
}

function readableSkillSource(link: string, imageAt: ReturnType<typeof projectedImages>, plan: ChangeSet) {
  const seen = new Set<string>();
  let path = entry(link);
  while (!seen.has(path)) {
    seen.add(path);
    const image = imageAt(path);
    const target = linkTarget(path, image);
    if (target) {
      if (!image) plan.watch(path);
      path = entry(resolve(dirname(path), target));
      continue;
    }
    if (image && image.type !== "copy") return;
    const source = image?.source ?? path;
    const manifest = join(source, "SKILL.md");
    if (!statSync(manifest, { throwIfNoEntry: false })?.isFile()) return;
    accessSync(manifest, constants.R_OK);
    if (!image) plan.watch(manifest);
    return source;
  }
}

export function checkDependencies(plan: ChangeSet) {
  const block = (message: string) => {
    if (!plan.blockers.includes(message)) plan.blockers.push(message);
  };
  try {
    checkActiveProfile(plan);
  } catch (error) {
    block(error instanceof Error ? error.message : "Invalid active profile");
  }
  const links = new Set(plan.restoredSkillVersions.keys());
  for (const c of plan.changes)
    if (c.image.type === "copy" && c.after.startsWith("link:") && isSkillPath(c.path)) links.add(c.path);
  if (links.size) {
    const images = projectedImages(plan);
    for (const path of links) {
      plan.requiredSkills.add(path);
      try {
        const source = readableSkillSource(path, images, plan);
        if (source) {
          const expected = plan.restoredSkillVersions.get(path);
          if (expected && (plan.reads.get(source) ?? plan.watch(source)) !== expected)
            block(
              `Cannot restore ${path}: linked package ${source} changed. Restore its original version or undo the later package change first.`,
            );
          continue;
        }
      } catch {
        // Missing, cyclic and unreadable targets all require an explicit repair.
      }
      block(`Cannot restore ${path}: missing or unreadable SKILL.md. Restore the package first.`);
    }
  }
  for (const { link, source, sharedBy } of linkedSkillChanges(plan)) {
    const action = plan.edits.get(source)?.after === "absent" ? "remove" : "change";
    const reason = sharedBy ? `${sharedBy.join(", ")} share ${link}` : `${link} also uses this path`;
    block(
      `Cannot ${action} ${source}: ${reason}. Separate the skill directories or update the dependent link first.`,
    );
  }
}
