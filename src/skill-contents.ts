import { currentChanges, original, stagePackage } from "./changes.ts";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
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
import { dirname, join } from "node:path";

async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function sameEntry(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(left), lstat(right)]);
  if (a.mode !== b.mode) return false;
  if (a.isSymbolicLink())
    return (await readlink(left)) === (await readlink(right));
  if (a.isFile()) {
    if (a.size !== b.size) return false;
    const [first, second] = await Promise.all([
      fileDigest(left),
      fileDigest(right),
    ]);
    return first === second;
  }
  if (!a.isDirectory()) return false;
  const first = (await readdir(left)).sort();
  const second = (await readdir(right)).sort();
  if (first.length !== second.length) return false;
  for (const [i, name] of first.entries()) {
    if (
      name !== second[i] ||
      !(await sameEntry(join(left, name), join(right, name)))
    )
      return false;
  }
  return true;
}

/** Follow the package root, but compare links inside the package as links.
 * Two paths to the very same directory must never qualify one for deletion.
 */
export async function isDuplicateSkill(
  keep: string,
  candidate: string,
): Promise<boolean> {
  const first = original(keep)!;
  const second = original(candidate)!;
  currentChanges()?.watch(first);
  currentChanges()?.watch(second);
  const [left, right] = await Promise.all([
    realpath(first),
    realpath(second),
  ]);
  return left !== right && sameEntry(left, right);
}

/** Publish a complete private copy without exposing a partially copied package. */
export async function copySkillPackage(
  source: string,
  dest: string,
): Promise<void> {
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
export async function replaceSkillSymlink(
  dest: string,
  source: string,
): Promise<void> {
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
