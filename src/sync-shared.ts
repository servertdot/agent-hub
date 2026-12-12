import {
  movePath as rename,
  directory,
  removePath,
  stat,
  entries,
  ChangeSet,
  StalePlan,
} from "./changes.ts";
import { execute } from "./history.ts";
import { checkDependencies } from "./dependencies.ts";
import { watch, type FSWatcher } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { cursorDisabledFile, projectRoot } from "./adapters/json-mcp.ts";
import {
  decisionPath,
  externalSkillRoots,
  externalSkills,
  findDecision,
  isProtected,
  loadDecisions,
  scanMcp,
  type SkillSource,
} from "./inbox.ts";
import type { ApplyPlan } from "./apply.ts";
import { join } from "node:path";
import { getActiveProfile, skillImportHarnesses, destinationProfile, saveProfile } from "./config.ts";
import { findSkillOwners } from "./ownership.ts";
import {
  agentsSkillsPath,
  harnessPaths,
  hubConfigPath,
  hubLibrarySkillsDir,
  hubStatePath,
  hubWorkspaceSkillsDir,
} from "./paths.ts";
import { HARNESSES, type HarnessId, type Profile } from "./types.ts";
import { type WorkspaceOp } from "./workspace.ts";
import { isDuplicateSkill, skillVersion } from "./skill-contents.ts";

export { externalSkillRoots };

export type SyncSharedResult = {
  ops: WorkspaceOp[];
  /** Skill names newly claimed into the active profile. */
  added: string[];
  /** Names skipped due to conflict. */
  conflicts: Array<{ name: string; detail: string; paths: string[]; owners?: string[] }>;
  /** Install paths moved or deduplicated before harness projection. */
  vacated: string[];
  profileName: string;
  suggestions?: string[];
};

type Candidate = {
  name: string;
  path: string;
};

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
  exclude?: string[];
  /** A scoped import can leave unrelated shared entries in place. */
  scoped?: boolean;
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
  const decisions = await loadDecisions();
  const roots = await externalSkillRoots(ids, includeShared);
  const skipped = (name: string, path: string) =>
    opts?.exclude?.includes("skill/" + name) ||
    roots.some(
      (root) => join(root.path, name) === path && isProtected(decisions, "skill", name, root.source),
    );
  const candidates =
    opts?.candidates ?? (await externalSkills(ids, includeShared)).filter((r) => r.movable);
  let changed = false;
  const byName = new Map<string, Candidate[]>();
  for (const c of candidates) {
    if (skipped(c.name, c.path)) continue;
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
      const competing = [
        ...others.map((p) => join(hubWorkspaceSkillsDir(p), name)),
        ...(owners.library ? [join(hubLibrarySkillsDir(), name)] : []),
      ];
      const detail = [...competing, ...paths].join(", ");
      conflicts.push({ name, detail, paths, owners: competing });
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
            HARNESSES.map((id) => [
              id,
              !opts?.strict && ids.includes(id) && !isProtected(decisions, "skill", name, id),
            ]),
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
  if (
    includeShared &&
    !opts?.scoped &&
    !conflicts.some((c) => c.paths.some((p) => p.startsWith(shared + "/")))
  ) {
    const left = (await entries(shared)).filter(
      (n) => !n.startsWith(".") && !vacated.includes(join(shared, n)) && !skipped(n, join(shared, n)),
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
  for (const message of r.suggestions ?? []) lines.push("Inbox · " + message);
  return lines.join("\n");
}

type WatchOptions = {
  signal?: AbortSignal;
  debounceMs?: number;
  onSync?: (result: SyncSharedResult, plan: ChangeSet, projection?: ApplyPlan) => void | Promise<void>;
  harness?: HarnessId;
  shared?: boolean;
  sources?: SkillSource[];
  project?: string;
  dryRun?: boolean;
  apply?: boolean;
  onError?: (err: unknown) => void;
  profileName?: string;
};

/** Watch real skill trees recursively. Also check the identity of each root
 * and config file, since clients commonly publish them using atomic renames.
 * Missing directories (including first-run installs) need no placeholder writes. */
async function* batches(
  ids: HarnessId[],
  shared: boolean,
  opts: WatchOptions,
  competing: Map<string, string[]>,
) {
  if (opts.dryRun) {
    yield;
    return;
  }
  const roots = await externalSkillRoots(ids, shared);
  const files = [
    ...ids.map((id) => harnessPaths(id).mcpFiles[0]!),
    hubStatePath(),
    hubConfigPath(),
    decisionPath(),
  ];
  const project = await projectRoot(opts.project);
  if (project && ids.includes("cursor")) files.push(cursorDisabledFile(project));
  const trees = new Map<string, { ino: number; watcher: FSWatcher }>();
  let changed = true;
  let pending = false;
  let previous = "";
  try {
    while (!opts.signal?.aborted) {
      for (const { path } of roots) {
        const st = stat(path);
        const old = trees.get(path);
        if (old && old.ino === st?.ino) continue;
        if (old) changed = true;
        old?.watcher.close();
        trees.delete(path);
        if (st?.isDirectory()) {
          const watcher = watch(path, { recursive: true }, () => {
            changed = true;
          });
          watcher.on("error", (err) => {
            trees.delete(path);
            watcher.close();
            opts.onError?.(err);
          });
          trees.set(path, { watcher, ino: st.ino });
          changed = true;
        }
      }
      const signature = [...files, ...Array.from(competing.values()).flat()]
        .map((path) => {
          const st = stat(path);
          return st && [st.ino, st.size, st.ctimeMs].join("/");
        })
        .join("|");
      if (changed || signature !== previous) {
        changed = false;
        previous = signature;
        pending = true;
      } else if (pending) {
        pending = false;
        yield () => {
          changed = true;
        };
      }
      await delay(opts.debounceMs ?? 400, undefined, { signal: opts.signal });
    }
  } catch (err) {
    if (!opts.signal?.aborted) throw err;
  } finally {
    for (const { watcher } of trees.values()) watcher.close();
  }
}

/** Re-read the active profile, management settings and exceptions for every
 * batch. Never move a package that straddled a switch to a different profile. */
export async function watchSharedSkills(opts: WatchOptions): Promise<void> {
  const initial = await skillImportHarnesses();
  if (opts.harness && !initial.includes(opts.harness))
    throw new Error("Disabled harness " + opts.harness);
  const targets = opts.harness ? [opts.harness] : initial;
  const approved = new Set(opts.sources ?? ["agents", ...targets]);
  const shared = !opts.harness && opts.shared !== false && approved.has("agents");
  const sources = targets.filter((id) => approved.has(id));
  if (!targets.length || (!shared && !sources.length))
    throw new Error("No enabled skill roots to watch");
  let active = await getActiveProfile();
  if (!active && !opts.profileName) throw new Error("No active profile. Pass --profile.");
  const held = new Set<string>();
  // A workspace or library can release a name without changing a client
  // directory. Monitor just the manifests that currently block an import.
  const competing = new Map<string, string[]>();
  let seen = new Set<string>();
  let first = true;
  for await (const retry of batches(sources, shared, opts, competing)) {
    const plan = new ChangeSet("watch sync");
    try {
      const next = new Set<string>();
      const attempted = new Set<string>();
      const batch = await plan.run(async () => {
        const now = await getActiveProfile();
        const switched = now !== active;
        active = now;
        const name = opts.profileName ?? active;
        if (!name) throw new Error("No active profile. Pass --profile.");
        const profile = await destinationProfile(name);
        const enabled = await skillImportHarnesses();
        const ids = targets.filter((id) => enabled.includes(id));
        if (!ids.length) throw new Error("No enabled skill roots to watch");
        const decisions = await loadDecisions();
        const suggestions: string[] = [];
        const from = sources.filter((id) => enabled.includes(id));
        const incoming = (await externalSkills(from, shared)).filter((r) => r.movable);
        for (const path of held) if (!incoming.some((r) => r.path === path)) held.delete(path);
        const eligible = new Map<string, [path: string, version: string][]>();
        for (const ref of incoming) {
          const decision = findDecision(decisions, "skill", ref.name, ref.source);
          if (decision && decision.decision !== "ignore") continue;
          const version = skillVersion(ref.path);
          if (decision?.fingerprint === version) continue;
          if (switched) held.add(ref.path);
          // A previously ignored version can resurface but requires a new choice.
          const known = profile.skills[ref.name] || stat(join(hubWorkspaceSkillsDir(name), ref.name));
          const reason = decision
            ? "changed since ignore"
            : active && active !== name
              ? `requested profile ${name} differs from active ${active}`
              : held.has(ref.path)
                ? "active profile changed"
                : known
                  ? "known name"
                  : undefined;
          if (reason) {
            const key = JSON.stringify([name, ref.path, version, reason]);
            next.add(key);
            if (!seen.has(key))
              suggestions.push(`${ref.source}/skill/${ref.name} · ${reason}, review before importing`);
          } else {
            const group = eligible.get(ref.name) ?? [];
            group.push([ref.path, version]);
            eligible.set(ref.name, group);
          }
        }
        // A conflict belongs to a whole name. Removing a competing copy must
        // reconsider the remaining one even if its own version never changed.
        const candidates: Candidate[] = [];
        for (const skill of competing.keys()) if (!eligible.has(skill)) competing.delete(skill);
        for (const [skill, group] of eligible) {
          const key = JSON.stringify([name, skill, group]);
          next.add(key);
          if (seen.has(key) && !competing.get(skill)?.some((path) => !stat(path))) continue;
          competing.delete(skill);
          attempted.add(key);
          for (const [path] of group) candidates.push({ name: skill, path });
        }
        for (const entry of await scanMcp({ profile, project: opts.project, ids: from })) {
          const decision = findDecision(decisions, "mcp", entry.name, entry.source);
          if (decision && (decision.decision !== "ignore" || decision.fingerprint === entry.fingerprint))
            continue;
          const key = JSON.stringify([name, entry.path, entry.name, entry.fingerprint]);
          next.add(key);
          if (!seen.has(key)) suggestions.push(`${entry.source}/mcp/${entry.name} · ${entry.reason}`);
        }
        if (!first && !candidates.length && !suggestions.length) return;
        const result = await syncSharedToActiveProfile({
          profileName: name,
          profile,
          dryRun: opts.apply,
          ids,
          shared,
          candidates,
          scoped: true,
        });
        result.suggestions = suggestions;
        for (const conflict of result.conflicts)
          if (conflict.owners)
            competing.set(
              conflict.name,
              conflict.owners.map((dir) => join(dir, "SKILL.md")),
            );
        // The importer already left conflicting names untouched. Project only
        // the names it accepted, keeping unrelated changes in one operation.
        let projection: ApplyPlan | undefined;
        if (opts.apply && result.vacated.length) {
          const { planApply } = await import("./apply.ts");
          projection = await planApply({
            profile,
            project: opts.project,
            harness: opts.harness,
            external: "import",
            shared: shared ? "import" : "keep",
            only: result.added.map((name) => ({ kind: "skill", name, ids })),
            incomingPaths: result.vacated,
          });
        } else checkDependencies(plan);
        return { result, projection };
      });
      if (batch) {
        await opts.onSync?.(batch.result, plan, batch.projection);
        if (!opts.dryRun && !plan.blockers.length && !opts.signal?.aborted) await execute(plan);
        if (plan.blockers.length) for (const key of attempted) next.delete(key);
      }
      seen = next;
      first = false;
    } catch (err) {
      if (err instanceof StalePlan && retry) retry();
      else opts.onError?.(err);
    }
  }
}
