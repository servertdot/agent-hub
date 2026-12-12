import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  appendFile,
  chmod,
  cp,
  link,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ChangeSet,
  checkDestination,
  stat,
  StalePlan,
  version,
  type Change,
  type Image,
} from "./changes.ts";
import { hubBackupsDir, hubDir, hubStatePath } from "./paths.ts";
import { checkParents } from "./names.ts";
import { checkDependencies, linkedSkillVersion, movedSource } from "./dependencies.ts";

type Step = Pick<Change, "path" | "before" | "after"> & {
  preparedLink?: string;
  linkedVersion?: string;
};
type Publication = { index: number; original?: string; prepared?: string };
export type Operation = {
  id: string;
  label: string;
  date: string;
  status: "running" | "completed" | "recovered" | "incomplete";
  steps: Step[];
  /** A selected client may receive a new package through the same link. */
  retainedLinks?: { path: string; link: string; source: string; packageVersion: string }[];
  descriptions: string[];
  warnings?: string[];
  failedAt?: string;
  created: string[];
  done: number;
  publication?: Publication;
  bytes: number;
  restores?: string;
};
const historyDir = () => join(hubDir(), "history");
const backupDir = (id: string) => join(hubBackupsDir(), "operations", id);
const journal = (id: string) => join(historyDir(), id + ".json");
const progress = (id: string) => join(historyDir(), id + ".steps");
const backup = (id: string, index: number) => join(backupDir(id), String(index));
const validId = /^\d{13}-[0-9a-f-]{36}$/;
export const pending = (op: Operation) => op.status === "running" || op.status === "incomplete";

// A rename preserves the file identity. It lets recovery distinguish our
// published image from a later file with identical contents.
function identity(path: string) {
  const st = stat(path);
  return st && `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

const readyLink = (id: string, index: number) => join(backupDir(id), "ready-" + index);

function scratch(op: Operation, index: number) {
  if (op.steps[index]!.preparedLink) return readyLink(op.id, index);
  return join(dirname(op.steps[index]!.path), `.ahub-${op.id}-${index}`);
}

async function readProgress(op: Operation) {
  const path = progress(op.id);
  const st = stat(path);
  if (!st) return;
  if (!st.isFile()) throw new Error("Invalid progress file");
  const log = await readFile(path, "utf8");
  // Earlier 0.2 journals have one dot per completed step, without a start record.
  if (/^\.*$/.test(log)) op.done = Math.max(op.done, log.length);
  else {
    // Ignore a torn final line. Pre-staged links can also be identified from
    // the initial journal if the progress log lags behind their renames.
    for (const line of log.split("\n").slice(0, -1)) {
      if (line === ".") {
        if (op.publication?.index !== op.done) throw new Error("Unexpected completion");
        op.done++;
      } else {
        const entry: Publication = JSON.parse(line);
        if (entry.index !== op.done || !op.steps[entry.index]) throw new Error("Unexpected step");
        op.publication = entry;
      }
    }
  }
  if (op.done > op.steps.length) throw new Error("Invalid completion count");
}

async function discardUnusedLinks(op: Operation) {
  checkParents(hubDir(), readyLink(op.id, 0));
  for (let i = op.done; i < op.steps.length; i++) {
    const owner = op.steps[i]!.preparedLink;
    if (!owner) continue;
    const file = readyLink(op.id, i);
    if (identity(file) === owner) await unlink(file);
  }
}

async function saveJournal(op: Operation) {
  const path = journal(op.id);
  const temp = path + ".tmp";
  await writeFile(temp, JSON.stringify(op, null, 2) + "\n", { mode: 0o600, flush: true });
  await rename(temp, path);
  if (!pending(op)) {
    await rm(progress(op.id), { force: true }).catch(() => {});
    // Keep the evidence until the recovery itself has been committed.
    if (op.done < op.steps.length)
      await discardUnusedLinks(op).catch(() =>
        console.warn("Could not clean unused links for " + op.id),
      );
  }
}

export async function history(): Promise<Operation[]> {
  checkParents(hubDir(), journal("check"));
  if (!stat(historyDir())) return [];
  const files = (await readdir(historyDir())).filter(
    (f) => f.endsWith(".json") && validId.test(f.slice(0, -5)),
  );
  return Promise.all(
    files
      .sort()
      .reverse()
      .map(async (file) => {
        const path = join(historyDir(), file);
        try {
          if (!stat(path)?.isFile()) throw new Error();
          const op: Operation = JSON.parse(await readFile(path, "utf8"));
          if (op.id + ".json" !== file || !Array.isArray(op.steps)) throw new Error();
          if (op.status === "running") await readProgress(op);
          return op;
        } catch {
          throw new Error(`Cannot read operation journal: ${path}`);
        }
      }),
  );
}

export async function findOperation(id?: string) {
  const ops = await history();
  const op = id
    ? ops.find((item) => item.id === id)
    : (ops.find(pending) ?? ops.find((o) => o.status === "completed"));
  if (!op) throw new Error("No matching restore point. Run agent-hub history.");
  return op;
}

export function operationTitle(op: Operation) {
  return `${op.id}  ${op.date}  ${op.status}  ${op.label}  ${op.done}/${op.steps.length}  ${op.bytes} bytes`;
}

export function operationDetails(op: Operation) {
  return [
    operationTitle(op),
    ...(op.failedAt ? ["Failed while verifying or writing " + op.failedAt] : []),
    ...op.descriptions,
    ...op.steps.map((step, i) => {
      const prefix =
        i < op.done
          ? ""
          : op.publication?.index === i || leftStaging(op, i)
            ? "started · "
            : "not started · ";
      return prefix + describeStep(step);
    }),
    ...(op.warnings ?? []).map((w) => "? " + w),
  ];
}

export function describeStep(step: Step) {
  return `${step.before.split(":")[0]} → ${step.after.split(":")[0]}  ${step.path}`;
}

async function locked<T>(fn: () => Promise<T>) {
  const root = hubDir();
  checkDestination(join(root, ".lock"));
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, ".lock");
  const temp = path + "." + randomUUID();
  await writeFile(temp, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    try {
      await link(temp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(await readFile(path, "utf8"));
      let stale = false;
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          stale = (err as NodeJS.ErrnoException).code === "ESRCH";
        }
      }
      if (!stale) throw new Error(`Agent Hub is busy (lock ${path}). Retry after the other operation.`);
      await unlink(path);
      await link(temp, path);
    }
    const inode = stat(temp)!.ino;
    await unlink(temp);
    try {
      return await fn();
    } finally {
      if (inode === stat(path)?.ino) await unlink(path);
    }
  } finally {
    await rm(temp, { force: true });
  }
}

async function prune(keep: number) {
  if (!Number.isSafeInteger(keep) || keep < 0) throw new Error("Expected a nonnegative history limit");
  const stale = (await history()).filter((o) => !pending(o)).slice(keep);
  for (const op of stale) {
    checkParents(hubDir(), backup(op.id, 0));
    await rm(backupDir(op.id), { recursive: true, force: true });
    await rm(progress(op.id), { force: true });
    await unlink(journal(op.id));
  }
  return stale.length;
}

export const cleanHistory = (keep: number) => locked(() => prune(keep));

async function copyExact(from: string, to: string) {
  const st = stat(from)!;
  if (st.isSymbolicLink()) return symlink(await readlink(from), to);
  await cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  await chmod(to, st.mode & 0o777);
}

async function size(path: string): Promise<number> {
  const st = stat(path)!;
  if (!st.isDirectory()) return st.size;
  let bytes = 0;
  for (const file of await readdir(path)) bytes += await size(join(path, file));
  return bytes;
}

function matches(path: string, expected: string) {
  return version(path) === expected;
}

/** A directory cannot be renamed over a link or vice versa. Keep the old tree
 * until its replacement is visible. The protected backup survives a crash. */
async function publish(
  path: string,
  image: Image,
  before: string,
  after: string,
  hooks?: {
    temp: string;
    preparedLink?: string;
    start: () => Promise<void>;
    published: () => Promise<void>;
  },
) {
  checkDestination(path);
  const temp = hooks?.temp ?? join(dirname(path), ".ahub-" + randomUUID());
  const old = temp + "-old";
  const staged = hooks?.preparedLink;
  if ((!staged && stat(temp)) || stat(old)) throw new Error(`Occupied temporary path: ${temp}`);
  try {
    if (!staged) {
      if (image.type === "file") {
        await writeFile(temp, image.text, { flag: "wx", mode: 0o600, flush: true });
        await chmod(temp, image.mode);
      } else if (image.type === "copy") await copyExact(image.source, temp);
      else if (image.type === "link") await symlink(image.target, temp);
      else if (image.type === "directory") await mkdir(temp, { mode: 0o700 });
    }
    if (!matches(temp, after)) throw new Error(`Prepared content mismatch: ${path}`);
    await hooks?.start();
    if (staged && identity(temp) !== staged) throw new StalePlan(temp);
    checkDestination(path);
    if (!matches(path, before)) throw new StalePlan(path);
    if (image.type === "absent") {
      await rename(path, old);
    } else {
      if (before !== "absent" && (stat(path)?.isDirectory() || stat(temp)?.isDirectory()))
        await rename(path, old);
      try {
        await rename(temp, path);
      } catch (err) {
        if (stat(old) && !stat(path)) await rename(old, path);
        throw err;
      }
    }
    // Deleting the displaced tree can fail after the destination has changed.
    await hooks?.published();
    if (stat(old)) await rm(old, { recursive: true });
  } finally {
    if (!staged && stat(temp)) await rm(temp, { recursive: true, force: true });
  }
}

// A writable parent allows rename even if removal of a nested file will fail.
// Catch predictable permission failures before displacing any package.
async function checkTreeRemoval(path: string) {
  const entries = await readdir(path, { withFileTypes: true });
  if (entries.length) await access(path, constants.W_OK | constants.X_OK);
  for (const entry of entries) {
    if (entry.isDirectory()) await checkTreeRemoval(join(path, entry.name));
  }
}

async function preflight(paths: string[]) {
  const missing = new Set<string>();
  for (const path of paths) {
    checkDestination(path);
    let p = dirname(path);
    while (!stat(p) && p !== dirname(p)) {
      missing.add(p);
      p = dirname(p);
    }
    await access(p, constants.W_OK | constants.X_OK);
    const current = stat(path);
    if (current?.isFile()) await access(path, constants.R_OK | constants.W_OK);
    if (current?.isDirectory()) await checkTreeRemoval(path);
  }
  return [...missing].sort((a, b) => a.length - b.length);
}

async function removeEmpty(paths: string[]) {
  for (const path of [...paths].reverse()) {
    if (path === hubDir()) continue;
    checkDestination(join(path, ".check"));
    try {
      await rmdir(path);
    } catch (e) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
}

function previous(op: Operation, i: number): Image {
  const step = op.steps[i]!;
  if (step.before === "absent") return { type: "absent" };
  const source = backup(op.id, i);
  checkParents(hubDir(), source);
  if (version(source) !== step.before) throw new Error(`Invalid backup for ${step.path}`);
  return { type: "copy", source };
}

// A rename removes the prepared link from staging. If progress records were
// lost, inspect that destination and let canReverse verify its identity.
// A foreign replacement must block recovery, even if it points to the same skill.
function leftStaging(op: Operation, index: number) {
  const step = op.steps[index]!;
  if (!pending(op) || !step.preparedLink) return false;
  const staged = readyLink(op.id, index);
  checkParents(hubDir(), staged);
  return identity(staged) !== step.preparedLink;
}

/** Count recorded writes and a possible interrupted rename. A displaced
 * original also identifies a crash between the two directory renames. */
function touchedCount(op: Operation) {
  if (op.status === "recovered") return 0;
  const p = op.publication;
  if (p?.index !== op.done) return op.done;
  const step = op.steps[p.index]!;
  checkDestination(step.path);
  const temp = scratch(op, p.index);
  if (p.original && identity(temp + "-old") === p.original) return op.done + 1;
  // A still-staged image proves no replacement happened. A missing image
  // needs inspection even if another writer has since replaced our file.
  return p.prepared && identity(temp) !== p.prepared ? op.done + 1 : op.done;
}

function canReverse(op: Operation, i: number) {
  const step = op.steps[i]!;
  if (pending(op) && step.preparedLink)
    return identity(step.path) === step.preparedLink && matches(step.path, step.after);
  if (i === op.done) {
    const p = op.publication!;
    if (!stat(step.path)) {
      const old = scratch(op, i) + "-old";
      return !!p.original && identity(old) === p.original && matches(old, step.before);
    }
    if (identity(step.path) !== p.prepared) return false;
  }
  return matches(step.path, step.after);
}

async function cleanPublication(op: Operation) {
  const p = op.publication;
  if (!p || op.steps[p.index]?.preparedLink) return;
  const temp = scratch(op, p.index);
  const step = op.steps[p.index]!;
  checkDestination(step.path);
  for (const [path, owner, expected] of [
    [temp, p.prepared, step.after],
    [temp + "-old", p.original, step.before],
  ] as const) {
    if (!stat(path)) continue;
    if (identity(path) !== owner || !matches(path, expected)) throw new StalePlan(path);
    await rm(path, { recursive: true });
  }
}

/** Only reverse paths we can still attribute to this operation. */
export function planRestore(op: Operation) {
  const plan = new ChangeSet("rollback " + op.id);
  const count = touchedCount(op);
  for (let i = op.steps.length - 1; i >= 0; i--) {
    const step = op.steps[i]!;
    if (i >= count && !leftStaging(op, i)) continue;
    checkDestination(step.path);
    const unchanged = plan.watch(step.path) === step.before;
    if (!unchanged && !canReverse(op, i)) {
      plan.blockers.push(
        `External change, kept ${step.path}. Compare with the protected backup before retrying.`,
      );
      continue;
    }
    if (step.linkedVersion) plan.restoredSkillVersions.set(step.path, step.linkedVersion);
    if (unchanged) continue;
    plan.stage(step.path, previous(op, i));
    plan.descriptions.push("restore " + step.path);
  }
  for (const { path, link, source, packageVersion } of op.retainedLinks ?? []) {
    if (!plan.edits.has(source)) continue;
    checkDestination(path);
    if (!stat(path)?.isSymbolicLink() || plan.watch(path) !== link) continue;
    plan.restoredSkillVersions.set(path, packageVersion);
    plan.descriptions.push("restore linked package for " + path);
  }
  checkDependencies(plan);
  return plan;
}

async function recover(op: Operation) {
  const remaining = new Set<string>();
  const count = touchedCount(op);
  for (let i = count - 1; i >= 0; i--) {
    const step = op.steps[i]!;
    try {
      checkDestination(step.path);
      if (matches(step.path, step.before)) continue;
      if (!canReverse(op, i)) throw new StalePlan(step.path);
      const old = scratch(op, i) + "-old";
      if (
        !stat(step.path) &&
        op.publication?.index === i &&
        op.publication.original &&
        identity(old) === op.publication.original &&
        matches(old, step.before)
      ) {
        await rename(old, step.path);
      } else await publish(step.path, previous(op, i), step.after, step.before);
    } catch {
      remaining.add(step.path);
    }
  }
  try {
    await cleanPublication(op);
    await removeEmpty(op.created);
  } catch (err) {
    remaining.add((err as NodeJS.ErrnoException).path ?? op.failedAt ?? hubDir());
  }
  for (const step of op.steps.slice(0, count)) {
    try {
      if (!matches(step.path, step.before)) remaining.add(step.path);
    } catch {
      remaining.add(step.path);
    }
  }
  op.status = remaining.size ? "incomplete" : "recovered";
  await saveJournal(op);
  return [...remaining];
}

export async function execute(
  plan: ChangeSet,
  options: {
    restore?: Operation;
    beforePublish?: (step: Step) => void | Promise<void>;
    afterPublish?: (step: Step) => void | Promise<void>;
    afterStep?: (step: Step, count: number) => void | Promise<void>;
  } = {},
) {
  plan.validate();
  const changes = plan.changes;
  const dirs = [...plan.directories].filter((p) => !stat(p));
  if (!changes.length && !dirs.length && !options.restore) return;
  const limit = Number(process.env.AGENT_HUB_HISTORY_LIMIT ?? 20);
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new Error("AGENT_HUB_HISTORY_LIMIT must be positive");
  return locked(async () => {
    const interrupted = (await history()).find(pending);
    if (interrupted && interrupted.id !== options.restore?.id)
      throw new Error(
        `Interrupted operation. Review agent-hub rollback ${interrupted.id} --dry-run first.`,
      );
    // A preview may have been read while the original writer still held the
    // lock. Recheck the progress record and rename identity at confirmation.
    if (options.restore && pending(options.restore)) {
      if (!interrupted || !isDeepStrictEqual(interrupted, options.restore))
        throw new StalePlan(journal(options.restore.id));
      const current = planRestore(interrupted);
      if (current.blockers.length || !isDeepStrictEqual(current.changes, changes))
        throw new StalePlan(interrupted.steps[interrupted.done]?.path ?? journal(interrupted.id));
    }
    checkDependencies(plan);
    plan.validate();
    const created = await preflight([
      ...changes.map((c) => c.path),
      ...dirs.map((p) => join(p, ".check")),
    ]);
    const op: Operation = {
      id: Date.now() + "-" + randomUUID(),
      date: new Date().toISOString(),
      label: plan.label,
      status: "running",
      done: 0,
      bytes: 0,
      created,
      descriptions: plan.descriptions,
      warnings: plan.warnings,
      steps: changes.map(({ path, before, after }) => ({ path, before, after })),
      restores: options.restore?.id,
    };
    for (const path of [historyDir(), backupDir(op.id)]) {
      checkParents(hubDir(), join(path, ".check"));
      await mkdir(path, { recursive: true, mode: 0o700 });
      await chmod(path, 0o700);
    }
    try {
      const device = stat(backupDir(op.id))!.dev;
      const versions = new Map<string, string>();
      const affected = movedSource(plan.edits.keys());
      for (const path of plan.requiredSkills) {
        if (plan.edits.has(path) || !stat(path)?.isSymbolicLink()) continue;
        const source = affected(path);
        if (!source) continue;
        const packageVersion = linkedSkillVersion(path, versions);
        if (packageVersion)
          (op.retainedLinks ??= []).push({ path, link: plan.watch(path), source, packageVersion });
      }
      for (const [i, step] of changes.entries()) {
        if (step.before !== "absent") {
          if (step.before.startsWith("link:")) {
            const linked = linkedSkillVersion(step.path, versions);
            if (linked) op.steps[i]!.linkedVersion = linked;
          }
          const dest = backup(op.id, i);
          await copyExact(step.path, dest);
          if (!matches(dest, step.before)) throw new StalePlan(step.path);
          op.bytes += await size(dest);
        }
        // On the same device a symlink can be published in one rename.
        // Persist all identities with the initial journal before the first
        // client change. Directory swaps and cross-device writes keep the
        // individually flushed protocol.
        if (
          step.image.type === "link" &&
          (step.before === "absent" || step.before.startsWith("link:")) &&
          stat(dirname(step.path))?.dev === device
        ) {
          const target = readyLink(op.id, i);
          await symlink(step.image.target, target);
          op.steps[i]!.preparedLink = identity(target);
        }
      }
      checkDependencies(plan);
      plan.validate();
      await saveJournal(op);
    } catch (err) {
      await rm(backupDir(op.id), { recursive: true, force: true });
      throw err;
    }
    const verify = async () => {
      checkDependencies(plan);
      if (plan.blockers.length) throw new Error(plan.blockers.join("\n"));
      for (const [path, expected] of plan.reads) {
        if (!plan.edits.has(path) && !matches(path, expected)) throw new StalePlan(path);
      }
      for (const step of op.steps.slice(0, op.done)) {
        if (!matches(step.path, step.after)) throw new StalePlan(step.path);
      }
      for (const dest of plan.requiredSkills) await access(join(dest, "SKILL.md"), constants.R_OK);
    };
    let currentPath: string | undefined;
    try {
      for (const dir of created) await mkdir(dir, { mode: 0o700 });
      for (const step of changes) {
        currentPath = step.path;
        if (step.path === hubStatePath()) await verify();
        const temp = scratch(op, op.done);
        const preparedLink = op.steps[op.done]!.preparedLink;
        const record = (line: string) =>
          appendFile(progress(op.id), line + "\n", { mode: 0o600, flush: !preparedLink });
        await publish(step.path, step.image, step.before, step.after, {
          temp,
          preparedLink,
          async start() {
            op.publication = { index: op.done, original: identity(step.path), prepared: identity(temp) };
            await record(JSON.stringify(op.publication));
            await options.beforePublish?.(step);
          },
          async published() {
            op.done++;
            await options.afterPublish?.(step);
            await record(".");
          },
        });
        delete op.publication;
        if (!matches(step.path, step.after)) throw new StalePlan(step.path);
        await options.afterStep?.(step, op.done);
      }
      await verify();
      if (options.restore) {
        await cleanPublication(options.restore);
        await removeEmpty(options.restore.created);
      }
      op.status = "completed";
      await saveJournal(op);
    } catch (error) {
      op.failedAt = currentPath;
      const remaining = await recover(op);
      const detail = remaining.length
        ? "Unrestored: " + remaining.join(", ")
        : "Previous configuration restored.";
      throw new Error(
        `${error instanceof Error ? error.message : "Write failed"}. ${detail} History ${op.id}`,
      );
    }
    if (options.restore && pending(options.restore)) {
      options.restore.status = "recovered";
      await saveJournal(options.restore);
    }
    await prune(limit).catch(() => console.warn("History cleanup failed. Run agent-hub history."));
    return op;
  });
}
