import { currentChanges, original, stagePackage, stat, version } from "./changes.ts";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readlinkSync, realpathSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Follow only the root link. Watch the link itself as well as the package
 * so retargeting between preview and confirmation invalidates the plan. */
export function skillRoot(path: string) {
  const origin = original(path);
  if (!origin) throw new Error("Skill no longer available: " + path);
  // Keep the spelling of real paths consistent with the executor's read
  // and write sets (on macOS /var and /private/var can name the same file).
  let root = origin;
  for (let hops = 0; stat(root)?.isSymbolicLink(); hops++) {
    if (hops >= 40) throw new Error("Too many skill links: " + path);
    currentChanges()?.watch(root);
    root = resolve(dirname(root), readlinkSync(root));
  }
  return root;
}

export function skillVersion(path: string): string {
  const root = skillRoot(path);
  return currentChanges()?.watch(root) ?? version(root);
}

/** With no report, stop at the first difference (used when deduplicating).
 * Reports contain relative paths and reasons, never file contents or link targets. */
async function sameEntry(left: string, right: string, report?: string[], path = "."): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(left), lstat(right)]);
  const difference = (reason: string) => {
    report?.push(path + " (" + reason + ")");
    return false;
  };
  if (
    a.isFile() !== b.isFile() ||
    a.isDirectory() !== b.isDirectory() ||
    a.isSymbolicLink() !== b.isSymbolicLink()
  )
    return difference("type");
  const mode = a.mode === b.mode || difference("permissions");
  if (!mode && !report) return false;
  if (a.isSymbolicLink())
    return (await readlink(left)) === (await readlink(right)) ? mode : difference("link");
  if (a.isFile()) {
    if (a.size !== b.size) return difference("content");
    const [first, second] = await Promise.all([fileDigest(left), fileDigest(right)]);
    return first === second ? mode : difference("content");
  }
  if (!a.isDirectory()) return difference("unsupported type");
  const first = new Set(await readdir(left));
  const second = new Set(await readdir(right));
  if (!report && first.size !== second.size) return false;
  let equal = mode;
  for (const name of [...new Set([...first, ...second])].sort()) {
    const child = join(path, name);
    if (!first.has(name) || !second.has(name)) {
      report?.push(child + " (only one package)");
      equal = false;
    } else if (!(await sameEntry(join(left, name), join(right, name), report, child))) {
      equal = false;
    }
    if (!equal && !report) return false;
  }
  return equal;
}

export async function skillDifferences(left: string, right: string): Promise<string[]> {
  const a = skillRoot(left);
  const b = skillRoot(right);
  currentChanges()?.watch(a);
  if (a === b) return [];
  currentChanges()?.watch(b);
  const fields: string[] = [];
  await sameEntry(a, b, fields);
  return fields;
}

/** Follow the package root, but compare links inside the package as links.
 * Two paths to the very same directory must never qualify one for deletion.
 */
export async function isDuplicateSkill(keep: string, candidate: string): Promise<boolean> {
  const left = skillRoot(keep);
  const right = skillRoot(candidate);
  currentChanges()?.watch(left);
  currentChanges()?.watch(right);
  return realpathSync(left) !== realpathSync(right) && sameEntry(left, right);
}

/** Publish a complete private copy without exposing a partially copied package. */
export async function copySkillPackage(source: string, dest: string): Promise<void> {
  if (stagePackage(source, dest)) return;
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const temp = await mkdtemp(join(parent, ".copy-"));
  try {
    await cp(await realpath(source), join(temp, "package"), {
      recursive: true,
      verbatimSymlinks: true,
    });
    await rename(join(temp, "package"), dest);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Replace an existing link in one rename so readers always see a complete link. */
export async function replaceSkillSymlink(dest: string, source: string): Promise<void> {
  const plan = currentChanges();
  if (plan) return plan.stage(dest, { type: "link", target: source });
  const temp = join(dirname(dest), `.agent-hub-${randomUUID()}`);
  await symlink(source, temp);
  try {
    await rename(temp, dest);
  } finally {
    await rm(temp, { force: true });
  }
}
