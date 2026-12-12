import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { checkParents, within } from "./names.ts";
import { claudeDir, codexDir, home, hubDir, hubStatePath } from "./paths.ts";

export type Image =
  | { type: "file"; text: string; mode: number }
  | { type: "link"; target: string }
  | { type: "copy"; source: string }
  | { type: "absent" }
  | { type: "directory" };

export type Change = { path: string; before: string; after: string; image: Image };

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const fileVersion = (data: string | Buffer, mode: number) => `file:${mode}:${digest(data)}`;
const linkVersion = (target: string) => "link:" + digest(target);
export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** Content, permissions and literal link targets. Never traverse a package's nested symlinks. */
export function version(path: string): string {
  const st = stat(path);
  if (!st) return "absent";
  if (st.isSymbolicLink()) return linkVersion(readlinkSync(path));
  if (st.isFile()) return fileVersion(readFileSync(path), st.mode & 0o777);
  if (!st.isDirectory()) throw new Error(`Unsupported file type: ${path}`);
  const entries = readdirSync(path)
    .sort()
    .map((n) => [n, version(join(path, n))]);
  return `tree:${st.mode & 0o777}:${digest(JSON.stringify(entries))}`;
}

export function checkDestination(path: string) {
  const roots = [
    hubDir(),
    claudeDir(),
    codexDir(),
    ...[".agents", ".cursor", ".pi", ".omp", ".gemini"].map((p) => join(home(), p)),
  ];
  const root = path === join(home(), ".claude.json") ? home() : roots.find((r) => within(r, path));
  if (!root) {
    throw new Error(`Outside managed roots: ${path}`);
  }
  checkParents(root, path);
  if (within(home(), root)) checkParents(home(), join(root, "entry"));
  if (stat(root)?.isSymbolicLink()) throw new Error(`Linked managed root: ${root}`);
}

export class StalePlan extends Error {
  constructor(path: string) {
    super(`Changed since preview: ${path}. Review the refreshed plan.`);
  }
}

/** All edits in one command share a read set and a last-write-wins image per destination.
 * The images are private to the executor. Only descriptions and digests go into history. */
export class ChangeSet {
  readonly edits = new Map<string, Change>();
  readonly directories = new Set<string>();
  readonly requiredSkills = new Set<string>();
  readonly restoredSkillVersions = new Map<string, string>();
  readonly reads = new Map<string, string>();
  readonly listings = new Map<string, string>();
  readonly texts = new Map<string, string | undefined>();
  readonly descriptions: string[] = [];
  readonly blockers: string[] = [];
  readonly warnings: string[] = [];
  constructor(readonly label: string) {}

  fork(label: string) {
    const next = new ChangeSet(label);
    for (const [path, change] of this.edits) next.edits.set(path, change);
    for (const path of this.directories) next.directories.add(path);
    for (const path of this.requiredSkills) next.requiredSkills.add(path);
    for (const [path, hash] of this.restoredSkillVersions) next.restoredSkillVersions.set(path, hash);
    for (const [path, text] of this.texts) next.texts.set(path, text);
    for (const [path, value] of this.reads) next.reads.set(path, value);
    for (const [path, value] of this.listings) next.listings.set(path, value);
    return next;
  }
  run<T>(fn: () => T): T {
    return plans.run(this, fn);
  }
  watch(path: string, value = version(path)) {
    const old = this.reads.get(path);
    if (old !== undefined && old !== value) throw new StalePlan(path);
    this.reads.set(path, value);
    return value;
  }
  stage(path: string, image: Image) {
    path = resolve(path);
    checkDestination(path);
    const before = this.edits.get(path)?.before ?? this.watch(path);
    if (image.type === "file" && before !== "absent" && !before.startsWith("file:")) {
      throw new Error(`Expected regular file: ${path}`);
    }
    const after =
      image.type === "file"
        ? fileVersion(image.text, image.mode)
        : image.type === "link"
          ? linkVersion(image.target)
          : image.type === "copy"
            ? this.watch(image.source)
            : image.type === "directory"
              ? `tree:${0o700}:${digest("[]")}`
              : "absent";
    if (after === before) this.edits.delete(path);
    else this.edits.set(path, { path, image, before, after });
  }
  get changes() {
    return [...this.edits.values()].sort(
      (a, b) => Number(a.path === hubStatePath()) - Number(b.path === hubStatePath()),
    );
  }
  validate() {
    if (this.blockers.length) throw new Error(this.blockers.join("\n"));
    for (const [path, expected] of this.reads) {
      if (version(path) !== expected) throw new StalePlan(path);
    }
    for (const [path, expected] of this.listings) {
      if (listing(path) !== expected) throw new StalePlan(path);
    }
  }
  toJSON() {
    return {
      label: this.label,
      paths: [...this.edits.keys()],
      blockers: this.blockers,
      descriptions: this.descriptions,
    };
  }
}

const plans = new AsyncLocalStorage<ChangeSet>();
export function currentChanges() {
  return plans.getStore();
}

function listing(path: string) {
  return JSON.stringify(existsSync(path) ? readdirSync(path).sort() : []);
}

/** Path to the original package behind a planned move/copy. */
export function original(path: string, hops = 0): string | undefined {
  const plan = currentChanges();
  if (!plan) return path;
  if (hops >= 40) throw new Error("Circular planned skill link: " + path);
  let parent = resolve(path);
  while (parent !== dirname(parent)) {
    const image = plan.edits.get(parent)?.image;
    if (image?.type === "absent" || image?.type === "directory") return undefined;
    if (image?.type === "copy") return join(image.source, resolve(path).slice(parent.length));
    if (image?.type === "link")
      return original(join(image.target, resolve(path).slice(parent.length)), hops + 1);
    parent = dirname(parent);
  }
  return path;
}

export function present(path: string) {
  const plan = currentChanges();
  const abs = resolve(path);
  const image = plan?.edits.get(abs)?.image;
  if (image) return image.type !== "absent";
  if (plan?.directories.has(abs)) return true;
  const origin = original(path);
  if (origin && existsSync(origin)) return true;
  return !!plan && [...plan.edits.keys()].some((key) => key.startsWith(abs + sep));
}

export async function entries(path: string): Promise<string[]> {
  const plan = currentChanges();
  const origin = original(path);
  const raw = origin ? listing(origin) : "[]";
  if (origin && plan && !plan.listings.has(origin)) plan.listings.set(origin, raw);
  const names = new Set<string>(JSON.parse(raw));
  for (const [key, change] of plan?.edits ?? []) {
    if (!key.startsWith(resolve(path) + sep)) continue;
    const name = key.slice(resolve(path).length + 1).split(sep)[0]!;
    if (change.image.type === "absent") {
      if (dirname(key) === resolve(path)) names.delete(name);
    } else names.add(name);
  }
  return [...names].sort();
}

export async function readText(path: string): Promise<string | undefined> {
  path = resolve(path);
  const plan = currentChanges();
  const image = plan?.edits.get(path)?.image;
  if (image?.type === "file") return image.text;
  if (image?.type === "absent") return undefined;
  if (plan?.texts.has(path)) return plan.texts.get(path);
  const st = stat(path);
  if (st && !st.isFile()) throw new Error(`Expected regular file: ${path}`);
  const bytes = st ? await fs.readFile(path) : undefined;
  plan?.watch(path, bytes && st ? fileVersion(bytes, st.mode & 0o777) : "absent");
  const text = bytes?.toString("utf8");
  plan?.texts.set(path, text);
  return text;
}

export async function directory(path: string) {
  const plan = currentChanges();
  if (!plan) return void (await fs.mkdir(path, { recursive: true, mode: 0o700 }));
  if (plan.edits.get(resolve(path))?.image.type === "absent")
    return plan.stage(path, { type: "directory" });
  checkDestination(join(path, "entry"));
  if (!stat(path)) plan.directories.add(resolve(path));
}

export async function writeText(path: string, text: string) {
  const plan = currentChanges();
  if (plan) {
    plan.stage(path, { type: "file", text, mode: (stat(path)?.mode ?? 0o600) & 0o777 });
    return;
  }
  await directory(dirname(path));
  await fs.writeFile(path, text, { mode: 0o600 });
}

export async function removePath(path: string) {
  const plan = currentChanges();
  if (plan) plan.stage(path, { type: "absent" });
  else await fs.rm(path, { recursive: true, force: true });
}

export async function movePath(from: string, to: string) {
  const plan = currentChanges();
  if (stat(to) || present(to)) throw new Error(`Destination occupied: ${to}`);
  if (!plan) return fs.rename(from, to);
  plan.stage(to, { type: "copy", source: original(from)! });
  await removePath(from);
}

export async function linkPath(source: string, dest: string) {
  const plan = currentChanges();
  if (plan) plan.stage(dest, { type: "link", target: source });
  else await fs.symlink(source, dest);
}

export function stagePackage(source: string, dest: string): boolean {
  const plan = currentChanges();
  if (!plan) return false;
  if (stat(dest) || present(dest)) throw new Error(`Destination occupied: ${dest}`);
  plan.stage(dest, { type: "copy", source: realpathSync(original(source)!) });
  return true;
}
