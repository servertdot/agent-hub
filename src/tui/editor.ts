import { isDeepStrictEqual } from "node:util";
import { ChangeSet } from "../changes.ts";
import { checkDependencies } from "../dependencies.ts";
import { differenceReasons, rowKey, type Alignment, type Resource } from "../alignment.ts";
import { scanInbox, type InboxEntry } from "../inbox.ts";
import {
  getActiveProfile,
  listProfiles,
  loadConfig,
  loadProfileIfExists,
  saveConfig,
  saveProfile,
  validateWorkspace,
} from "../config.ts";
import { discoverMatrix } from "../discover.ts";
import { execute, describeStep, planRestore, type Operation } from "../history.ts";
import {
  asExecuted,
  formatPlan,
  formatResults,
  isNoopResult,
  planApply,
  summarizeResults,
  type ApplyOptions,
  type ApplyPlan,
} from "../apply.ts";
import { HARNESSES, type HarnessFlags, type HarnessId, type MatrixRow, type Profile } from "../types.ts";
import { checkedName } from "../names.ts";
import { copyMcpBetweenProfiles } from "../profile-mcp.ts";
import { copySkillsBetweenProfiles } from "../workspace.ts";
import {
  buildFullProfile,
  effectiveFlag,
  enabledHarnessIds,
  harnessColumns,
  harnessFlagsEqual,
  loadProfileIntoState,
  stagedToProfileMaps,
  visibleRows,
  type ViewState,
} from "./model.ts";

export type EditorOptions = {
  rows: MatrixRow[];
  activeProfileName?: string;
  profileName: string;
  profile?: Profile;
  profileNames: string[];
  harnesses: HarnessFlags;
  dryRun: boolean;
  project?: string;
  groups?: Record<string, HarnessId[]>;
  inbox?: InboxEntry[];
};

type Resolution = "draft" | "disk";
export class MergeConflict extends Error {
  constructor(readonly conflicts: string[]) {
    super("Concurrent edits · " + conflicts.join(", "));
  }
}

/** Apply only cells the user touched. Unrelated live or newly discovered resources
 * are never silently made part of the desired matrix. */
export function mergeDraft(state: ViewState, disk?: Profile, resolution?: Resolution) {
  const base = state.profile;
  const conflicts: string[] = [];
  const next: Profile = structuredClone(
    disk ?? base ?? { name: state.profileName, skills: {}, mcp: {} },
  );
  if (base && !disk) {
    if (!resolution) throw new MergeConflict(["profile removed externally"]);
    if (resolution === "disk") throw new Error("Profile removed. Reload or choose draft to recreate.");
  }
  const patch = stagedToProfileMaps(state);
  for (const bucket of ["skills", "mcp", "plugins"] as const) {
    for (const [name, flags] of Object.entries(patch[bucket])) {
      checkedName(name);
      for (const id of HARNESSES) {
        const value = flags[id];
        if (value === undefined) continue;
        const before = base?.[bucket]?.[name]?.[id];
        const current = disk?.[bucket]?.[name]?.[id];
        if (before !== current) {
          conflicts.push(`${bucket}/${name}/${id} · draft ${value}, disk ${current ?? "absent"}`);
          if (resolution === "disk") continue;
        }
        if (bucket === "plugins") {
          next.plugins ??= {};
          (next.plugins[name] ??= {})[id] = value;
        } else {
          next[bucket][name] ??= Object.fromEntries(HARNESSES.map((h) => [h, false])) as HarnessFlags;
          next[bucket][name]![id] = value;
        }
      }
    }
  }
  if (conflicts.length && !resolution) throw new MergeConflict(conflicts);
  return next;
}

export type ApplyScope = "staged" | "harness" | "full";

export type Review = {
  files: ChangeSet;
  plan?: ApplyPlan;
  restore?: Operation;
  lines: string[];
  title?: string;
  saved?: string[];
  scope?: ApplyScope;
  external?: ApplyOptions["external"];
  shared?: ApplyOptions["shared"];
  keepProjectMcp?: boolean;
  canSave?: boolean;
  /** Rebuild exactly this action if the disk changes during confirmation. */
  refresh?: () => Promise<Review>;
  openAfter?: string;
  previous?: boolean;
};

const SHARED_BLOCKER = "Choose --shared import or keep.";
const EXTERNAL_BLOCKER = "Choose --external import, keep or strict for unmanaged resources.";
const CREDENTIAL_RE =
  /^Cannot safely replace local-only settings or credentials for ([^/]+)\/(.+?)\. Use --external keep or environment references\.$/;
const PROJECT_MCP_RE = /^(cursor|claude)\/mcp\/(.+?) · Cannot disable globally\./;
const SYNC_CONFLICT_RE = /^workspace\/skill\/(.+?) · sync-external: (?:conflict|conflicting packages)/;
const KEPT_PROJECT_MCP_RE = /^Keeping project-only MCP (cursor|claude)\/(.+?) \(use --project to disable\)$/;

export type BlockerSummary = {
  shared: boolean;
  external: boolean;
  credentials: Map<string, string[]>;
  projectMcp: Array<{ harness: string; name: string }>;
  skillConflicts: string[];
  other: string[];
};

export function classifyBlockers(blockers: string[]): BlockerSummary {
  const summary: BlockerSummary = {
    shared: false,
    external: false,
    credentials: new Map(),
    projectMcp: [],
    skillConflicts: [],
    other: [],
  };
  for (const b of blockers) {
    if (b === SHARED_BLOCKER) {
      summary.shared = true;
      continue;
    }
    if (b === EXTERNAL_BLOCKER) {
      summary.external = true;
      continue;
    }
    const cred = b.match(CREDENTIAL_RE);
    if (cred) {
      const [, harness, name] = cred;
      const list = summary.credentials.get(name!) ?? [];
      list.push(harness!);
      summary.credentials.set(name!, list);
      continue;
    }
    const pmcp = b.match(PROJECT_MCP_RE);
    if (pmcp) {
      summary.projectMcp.push({ harness: pmcp[1]!, name: pmcp[2]! });
      continue;
    }
    const conflict = b.match(SYNC_CONFLICT_RE);
    if (conflict) {
      summary.skillConflicts.push(conflict[1]!);
      continue;
    }
    summary.other.push(b);
  }
  return summary;
}

export function hasResolvableBlockers(review?: Review): boolean {
  if (!review || review.restore || (review.refresh && !review.previous)) return false;
  const s = classifyBlockers(review.files.blockers);
  if (s.shared || s.external || s.credentials.size > 0 || s.projectMcp.length > 0) return true;
  if (s.skillConflicts.length > 0 && (review.external !== "keep" || review.shared === "import"))
    return true;
  return false;
}

export function blockerHint(
  review: Review,
  opts: { canScope: boolean; canSave: boolean },
): string {
  if (review.restore) return "Blocked · resolve the listed dependencies, then reopen History";
  const s = classifyBlockers(review.files.blockers);
  const parts: string[] = [];
  const resolvable = hasResolvableBlockers(review);
  const onlyProjectMcp =
    s.projectMcp.length > 0 &&
    !s.shared &&
    !s.external &&
    s.credentials.size === 0 &&
    s.skillConflicts.length === 0;
  if (onlyProjectMcp) parts.push("e to skip project-only MCPs");
  else if (resolvable) parts.push("f to resolve safely");
  if (opts.canScope && review.scope === "full" && !review.refresh) parts.push("o for staged only");
  if (opts.canSave && !review.refresh) parts.push("w to save draft only");
  if (!parts.length) return "Blocked · inspect above or press Esc to go back";
  return `Blocked · press ${parts.join(", or ")}`;
}

function listPreview(items: string[], max = 4): string {
  const unique = [...new Set(items)];
  if (unique.length <= max) return unique.join(", ");
  return `${unique.slice(0, max).join(", ")}, +${unique.length - max} more`;
}

function formatCompactBlockers(review: Review): { lines: string[]; hideProjectMcp: boolean; hideSkillConflicts: boolean } {
  const s = classifyBlockers(review.files.blockers);
  const lines: string[] = [];
  let resolvableGroups = 0;
  if (s.shared) {
    resolvableGroups++;
    lines.push("! Shared skills (~/.agents/skills): press l (keep) or s (import)");
  }
  if (s.external) {
    resolvableGroups++;
    lines.push("! Unmanaged local resources: press k (keep), i (import), or x (strict)");
  }
  if (s.credentials.size > 0) {
    resolvableGroups++;
    const total = [...s.credentials.values()].reduce((sum, list) => sum + list.length, 0);
    const desc = [...s.credentials.entries()].map(([name, ids]) =>
      ids.length > 1 ? `${name} (${ids.length} clients)` : `${name} (${ids[0]})`,
    );
    lines.push(`! Local-only MCP credentials protected (${total}): ${listPreview(desc)} · k keep local`);
  }
  if (s.skillConflicts.length > 0) {
    if (review.external !== "keep" || review.shared === "import") resolvableGroups++;
    lines.push(
      `! External skill conflict (${s.skillConflicts.length}): ${listPreview(s.skillConflicts)} · k keep local or review in Inbox (I)`,
    );
  }
  if (s.projectMcp.length > 0) {
    resolvableGroups++;
    const clients = [...new Set(s.projectMcp.map((m) => m.harness))].join("/");
    lines.push(
      `! Cannot disable globally in ${clients} (${s.projectMcp.length}): ${listPreview(s.projectMcp.map((m) => m.name))} · e skip for apply`,
    );
  }
  for (const b of s.other) lines.push("! " + b);
  if (resolvableGroups > 0) {
    const saveNote = review.canSave && !review.refresh ? ", or w to save draft only" : "";
    const action =
      resolvableGroups > 1
        ? "f to resolve all safely (keep local/shared & skip project-only MCPs)"
        : s.projectMcp.length > 0
          ? "e to skip project-only MCPs for this apply"
          : s.shared
            ? "l to keep shared skills"
            : "k to keep local resources";
    lines.push(`→ Press ${action}${saveNote}`);
  } else if (s.other.length > 0 && review.canSave && !review.refresh) {
    lines.push("→ Press w to save draft only, or Esc to go back");
  }
  return {
    lines,
    hideProjectMcp: s.projectMcp.length > 0,
    hideSkillConflicts: s.skillConflicts.length > 0,
  };
}

function isInfoWarning(warning: string, shared?: ApplyOptions["shared"]): boolean {
  return (
    warning.includes(" client unverified") ||
    warning.startsWith("Keeping local MCP ") ||
    warning.startsWith("Keeping external link ") ||
    warning.startsWith("Keeping local package ") ||
    warning.startsWith("Keeping local settings ") ||
    (shared === "keep" && warning.startsWith("Shared skills affect other clients. Kept "))
  );
}

export function projectOnlyMcpBlockers(review?: Review): string[] {
  if (!review?.plan) return [];
  const names = new Set<string>();
  for (const r of review.plan.results) {
    if (
      r.kind === "mcp" &&
      r.status === "skipped" &&
      r.detail?.startsWith("Cannot disable globally.")
    )
      names.add(r.name);
  }
  return [...names].sort();
}

function formatCompactResults(
  results: ApplyPlan["results"],
  hide: { hideProjectMcp: boolean; hideSkillConflicts: boolean },
): string[] {
  if (!results.length) return ["(nothing to apply)"];
  const visible = results.filter((r) => {
    if (isNoopResult(r)) return false;
    if (hide.hideProjectMcp && r.kind === "mcp" && r.status === "skipped" && r.detail?.startsWith("Cannot disable globally."))
      return false;
    if (
      hide.hideSkillConflicts &&
      r.harness === "workspace" &&
      r.kind === "skill" &&
      r.status === "skipped" &&
      r.detail?.startsWith("sync-external: conflict")
    )
      return false;
    return true;
  });
  const summary = summarizeResults(results);
  const lines = visible.map(
    (r) =>
      `${r.status.padEnd(8)} ${r.harness}/${r.kind}/${r.name} ${r.action}${
        r.detail ? ` — ${r.detail}` : ""
      }`,
  );
  if (!lines.length && !summary.skipped && !summary.error) lines.push("(no changes)");
  const bits = [
    `${summary.total} checked`,
    summary.changed ? `${summary.changed} changed` : null,
    summary.planned ? `${summary.planned} planned` : null,
    summary.skipped ? `${summary.skipped} skipped` : null,
    summary.error ? `${summary.error} error` : null,
    summary.noop ? `${summary.noop} noop` : null,
  ].filter(Boolean);
  lines.push(bits.join(", "));
  return lines;
}

export function formatReviewLines(review: Review, verbose = true): string[] {
  const plan = review.plan;
  if (!plan) return review.lines;
  const { files, results, targets, profile } = plan;
  const header = review.title ?? `Changes · ${profile.name} · ${targets.join(", ")}`;
  const shown = new Set(results.flatMap((r) => (r.paths ?? []).filter((p) => r.detail?.includes(p))));
  const additional = files.changes.filter((change) => !shown.has(change.path)).map(describeStep);
  if (verbose) {
    return [
      header,
      ...(review.saved ?? []),
      ...formatResults(results).split("\n"),
      ...additional,
      ...files.warnings.map((w) => "? " + w),
      ...files.blockers.map((b) => "! " + b),
    ];
  }
  const keptProjectMcp: Array<{ harness: string; name: string }> = [];
  const warnings: string[] = [];
  let hidden = 0;
  for (const w of files.warnings) {
    const pm = w.match(KEPT_PROJECT_MCP_RE);
    if (pm) {
      keptProjectMcp.push({ harness: pm[1]!, name: pm[2]! });
      continue;
    }
    if (isInfoWarning(w, review.shared)) {
      hidden++;
      continue;
    }
    warnings.push(w);
  }
  const blockers = formatCompactBlockers(review);
  const projectNote = keptProjectMcp.length
    ? [
        `? Kept ${keptProjectMcp.length} project-only MCP${keptProjectMcp.length === 1 ? "" : "s"} in ${[...new Set(keptProjectMcp.map((m) => m.harness))].join("/")} (need --project to disable · v for list)`,
      ]
    : [];
  return [
    header,
    ...(review.saved ?? []),
    ...blockers.lines,
    ...formatCompactResults(results, blockers),
    ...additional,
    ...projectNote,
    ...warnings.map((w) => "? " + w),
    ...(hidden ? [`? ${hidden} info detail${hidden === 1 ? "" : "s"} hidden (v to show)`] : []),
  ];
}

export function reviewRestore(op: Operation): Review {
  const files = planRestore(op);
  return {
    files,
    restore: op,
    lines: [files.label, ...files.changes.map(describeStep), ...files.blockers.map((s) => "! " + s)],
  };
}

const blank = (name: string): Profile => ({ name, skills: {}, mcp: {} });

/** One editing session, shared by the Ink and line-oriented front ends. */
export class Editor {
  state: ViewState;
  names: string[];
  active?: string;
  savedHarness: HarnessFlags;
  private baselines = new Map<string, Profile | undefined>();
  private simulation = new ChangeSet("dry-run");
  external?: ApplyOptions["external"];
  shared?: ApplyOptions["shared"];
  scope?: ApplyScope;
  keepProjectMcp = false;
  private forceKeepProjectMcp = false;
  verbose = true;
  excluded = new Set<string>();
  lastOperation?: Operation;
  inbox: InboxEntry[];
  groups: Record<string, HarnessId[]>;
  alignment: Alignment;
  marked = new Set<string>();
  constructor(readonly options: EditorOptions) {
    const { profileName, rows, profile, profileNames, harnesses, activeProfileName } = options;
    this.active = activeProfileName;
    this.inbox = options.inbox ?? [];
    this.groups = options.groups ?? {};
    this.alignment = { source: "profile", targets: enabledHarnessIds(harnesses) };
    this.savedHarness = { ...harnesses };
    this.state = {
      profileName,
      rows,
      profile: profile ?? blank(profileName),
      harnessEnabled: { ...harnesses },
      staged: new Map(),
      cursor: 0,
      mainTab: "skill",
      query: "",
      sort: "name",
      harnessTab: "all",
    };
    this.names = [...new Set([...profileNames, profileName])].sort();
    this.baselines.set(profileName, profile);
    this.defaultPolicy();
  }
  get dryRun() {
    return this.options.dryRun;
  }
  get dirty() {
    return !!(
      this.state.staged.size ||
      this.state.drafts?.size ||
      !harnessFlagsEqual(this.savedHarness, this.state.harnessEnabled)
    );
  }
  get columns() {
    return harnessColumns(this.state.harnessTab, this.state.harnessEnabled);
  }
  private files(label: string) {
    return this.dryRun ? this.simulation.fork(label) : new ChangeSet(label);
  }
  read<T>(fn: () => Promise<T>) {
    return this.dryRun ? this.simulation.run(fn) : fn();
  }
  private async commit(files: ChangeSet) {
    if (this.dryRun) this.simulation = files;
    else this.lastOperation = await execute(files);
  }
  private async rows(name: string) {
    return this.read(() =>
      discoverMatrix({
        profileName: name,
        targets: enabledHarnessIds(this.state.harnessEnabled),
        project: this.options.project,
      }),
    );
  }
  private defaultPolicy() {
    const active = !!this.active;
    this.external = active ? "keep" : undefined;
    this.shared = active ? "keep" : undefined;
    this.keepProjectMcp = active;
    this.forceKeepProjectMcp = false;
  }
  private resetPolicy() {
    this.defaultPolicy();
    this.scope = undefined;
    this.excluded.clear();
  }
  private stagedProjectMcpDisables(): string[] {
    if (this.forceKeepProjectMcp) return [];
    const out: string[] = [];
    const patch = stagedToProfileMaps(this.state);
    for (const [name, flags] of Object.entries(patch.mcp)) {
      for (const id of ["cursor", "claude"] as const) {
        if (flags[id] === false) out.push(`${id}/${name}`);
      }
    }
    return out;
  }
  stagedOnly(): NonNullable<ApplyOptions["only"]> | undefined {
    const patch = stagedToProfileMaps(this.state);
    if (Object.keys(patch.plugins).length) return undefined;
    const only: NonNullable<ApplyOptions["only"]> = [];
    for (const [kind, bucket] of [
      ["skill", patch.skills],
      ["mcp", patch.mcp],
    ] as const) {
      for (const [name, flags] of Object.entries(bucket)) {
        const ids = HARNESSES.filter((id) => flags[id] !== undefined);
        if (ids.length) only.push({ kind, name, ids });
      }
    }
    return only.length ? only : undefined;
  }
  availableScopes(): ApplyScope[] {
    const scopes: ApplyScope[] = [];
    if (this.stagedOnly()) scopes.push("staged");
    if (this.state.harnessTab !== "all" && this.state.harnessEnabled[this.state.harnessTab])
      scopes.push("harness");
    scopes.push("full");
    return scopes;
  }
  effectiveScope(): ApplyScope {
    const scopes = this.availableScopes();
    if (this.scope && scopes.includes(this.scope)) return this.scope;
    return scopes.includes("staged") ? "staged" : "full";
  }
  cycleScope(): ApplyScope {
    const scopes = this.availableScopes();
    const current = this.effectiveScope();
    const next = scopes[(scopes.indexOf(current) + 1) % scopes.length]!;
    this.scope = next;
    return next;
  }
  excludeProjectOnlyMcp(review: Review): number {
    const blockers = projectOnlyMcpBlockers(review);
    if (!blockers.length) return 0;
    this.keepProjectMcp = true;
    this.forceKeepProjectMcp = true;
    return blockers.length;
  }
  resolveSafely(review: Review): boolean {
    if (review.restore || (review.refresh && !review.previous)) return false;
    const s = classifyBlockers(review.files.blockers);
    let changed = false;
    if (
      (s.external || s.credentials.size > 0 || s.skillConflicts.length > 0) &&
      this.external !== "keep"
    ) {
      this.external = "keep";
      changed = true;
    }
    if (
      (s.shared || (s.skillConflicts.length > 0 && this.shared === "import")) &&
      (!review.scope || review.scope === "full" || review.previous) &&
      this.shared !== "keep"
    ) {
      this.shared = "keep";
      changed = true;
    }
    if (s.projectMcp.length > 0 && (!this.keepProjectMcp || !this.forceKeepProjectMcp)) {
      this.keepProjectMcp = true;
      this.forceKeepProjectMcp = true;
      changed = true;
    }
    return changed;
  }
  toggleVerbose(review: Review): Review {
    this.verbose = !this.verbose;
    if (!review.plan || (review.refresh && !review.previous)) return review;
    return { ...review, lines: formatReviewLines(review, this.verbose) };
  }
  get incoming() {
    return this.inbox.filter((entry) => !entry.decision);
  }
  get selection(): Resource[] {
    const tab = this.state.mainTab;
    const marked = [...this.marked].some((key) => key.startsWith(tab + "/"));
    return visibleRows(this.state).flatMap((row) =>
      row.kind === "plugin" ||
      row.plugin ||
      this.excluded.has(rowKey(row)) ||
      (marked && !this.marked.has(rowKey(row)))
        ? []
        : [{ kind: row.kind, name: row.name }],
    );
  }
  mark(row?: MatrixRow) {
    if (!row || row.plugin || row.kind === "plugin") return;
    const key = rowKey(row);
    if (!this.marked.delete(key)) this.marked.add(key);
  }
  async draft() {
    const name = this.state.profileName;
    return mergeDraft(
      { ...this.state, profile: this.baselines.get(name) },
      await loadProfileIfExists(name),
    );
  }
  async filterDifferences(enabled = !this.state.differences) {
    this.state.differences = enabled
      ? await this.read(() =>
          differenceReasons(this.state.profile!, this.alignment, this.options.project),
        )
      : undefined;
    this.state.cursor = 0;
  }
  async refreshInbox() {
    this.inbox = await this.read(async () =>
      scanInbox({
        profile: (await loadProfileIfExists(this.state.profileName)) ?? blank(this.state.profileName),
        ids: enabledHarnessIds(this.state.harnessEnabled),
        project: this.options.project,
      }),
    );
  }
  async open(name: string) {
    checkedName(name, "profile");
    const disk = await this.read(() => loadProfileIfExists(name));
    if (!disk && !this.names.includes(name)) throw new Error("Unknown profile " + name);
    const keep =
      this.state.drafts?.has(name) || (this.state.profileName === name && this.state.staged.size);
    if (!keep) this.baselines.set(name, disk);
    this.state = loadProfileIntoState(this.state, disk ?? blank(name), await this.rows(name));
    this.marked.clear();
    this.state.differences = undefined;
    await this.refreshInbox();
    this.resetPolicy();
  }
  async create(name: string) {
    checkedName(name, "profile");
    const files = this.files("create " + name);
    await files.run(async () => {
      validateWorkspace(name);
      if (this.names.includes(name) || (await loadProfileIfExists(name)))
        throw new Error("Profile already exists: " + name);
      await saveProfile(blank(name));
    });
    await this.commit(files);
    this.names = [...this.names, name].sort();
    await this.open(name);
  }
  async reload() {
    const s = this.state;
    const disk = await this.read(() => loadProfileIfExists(s.profileName));
    const cfg = await this.read(() => loadConfig());
    this.groups = cfg.groups ?? {};
    const harnessEnabled = { ...cfg.harnesses };
    for (const id of HARNESSES)
      if (s.harnessEnabled[id] !== this.savedHarness[id]) harnessEnabled[id] = s.harnessEnabled[id];
    this.savedHarness = cfg.harnesses;
    this.active = await this.read(getActiveProfile);
    this.names = [
      ...new Set([...(await this.read(listProfiles)), ...(s.drafts?.keys() ?? []), s.profileName]),
    ].sort();
    if (!s.staged.size) this.baselines.set(s.profileName, disk);
    this.state = {
      ...s,
      // The original baseline stays in baselines for three-way merge. Display
      // newly installed rows immediately while staged cells remain on top.
      profile: disk ?? blank(s.profileName),
      harnessEnabled,
      cursor: 0,
    };
    this.state.rows = await this.rows(s.profileName);
    await this.refreshInbox();
    if (this.state.differences) {
      if (this.alignment.source !== "profile" && !cfg.harnesses[this.alignment.source])
        this.alignment.source = "profile";
      if (!this.alignment.targets.some((id) => cfg.harnesses[id] && this.alignment.source !== id))
        this.state.differences = undefined;
      else await this.filterDifferences(true);
    }
  }
  async copy(kind: "skill" | "mcp", names: string[], toProfile: string) {
    if (!names.length) throw new Error("No standalone resources selected");
    const files = this.files("copy " + kind + " to " + checkedName(toProfile));
    const fromProfile = this.state.profileName;
    const draft = buildFullProfile(this.state);
    const bucket = kind === "skill" ? draft.skills : draft.mcp;
    for (const name of names) {
      const row = this.state.rows.find((r) => !r.plugin && r.kind === kind && r.name === name);
      if (!row) throw new Error("No standalone resource " + name);
      bucket[name] = Object.fromEntries(
        HARNESSES.map((id) => [
          id,
          effectiveFlag(row, id, this.state.staged, this.state.profile) === true,
        ]),
      ) as HarnessFlags;
    }
    const result = await files.run(() =>
      (kind === "skill" ? copySkillsBetweenProfiles : copyMcpBetweenProfiles)({
        fromProfile,
        toProfile,
        draft,
        names,
        harnesses: this.columns,
      }),
    );
    if (result.skipped.length) throw new Error("Missing source · " + result.skipped.join(", "));
    await this.commit(files);
    return `${this.dryRun ? "Simulated" : "Copied"} ${result.copied.length} from draft → ${toProfile}`;
  }
  private async prepareSave(files: ChangeSet, resolution?: Resolution) {
    const s = this.state;
    const disk = await loadProfileIfExists(s.profileName);
    const base = this.baselines.get(s.profileName);
    const profile = mergeDraft({ ...s, profile: base }, disk, resolution);
    const cfg = await loadConfig();
    const harnesses = { ...cfg.harnesses };
    const conflicts: string[] = [];
    for (const id of HARNESSES) {
      if (this.savedHarness[id] === s.harnessEnabled[id]) continue;
      if (cfg.harnesses[id] !== this.savedHarness[id]) {
        conflicts.push(`management/${id} · draft ${s.harnessEnabled[id]}, disk ${cfg.harnesses[id]}`);
        if (resolution === "disk") continue;
      }
      harnesses[id] = s.harnessEnabled[id];
    }
    if (conflicts.length && !resolution) throw new MergeConflict(conflicts);
    const writesProfile = !isDeepStrictEqual(profile, disk);
    if (writesProfile) {
      const path = await saveProfile(profile);
      files.descriptions.push("save draft " + path);
    }
    if (!harnessFlagsEqual(cfg.harnesses, harnesses)) {
      const path = await saveConfig({ harnesses });
      files.descriptions.push(
        "save management " + path + " · " + enabledHarnessIds(harnesses).join(", "),
      );
    }
    return { profile, harnesses, writesProfile };
  }
  private async saved() {
    this.state = { ...this.state, staged: new Map() };
    this.savedHarness = this.state.harnessEnabled;
    await this.reload();
  }
  async save(resolution?: Resolution) {
    const files = this.files("save " + this.state.profileName);
    await files.run(() => this.prepareSave(files, resolution));
    await this.commit(files);
    await this.saved();
    return this.dryRun ? "Dry-run · saved in memory only" : "Saved " + this.state.profileName;
  }
  async saveAll() {
    const files = this.files("save all drafts");
    await files.run(async () => {
      await this.prepareSave(files);
      for (const [profileName, staged] of this.state.drafts ?? []) {
        const disk = await loadProfileIfExists(profileName);
        const profile = this.baselines.get(profileName);
        try {
          const merged = mergeDraft({ ...this.state, profileName, profile, staged }, disk);
          if (!isDeepStrictEqual(merged, disk))
            files.descriptions.push("save draft " + (await saveProfile(merged)));
        } catch (error) {
          if (error instanceof MergeConflict)
            throw new Error(`Open ${profileName} to resolve concurrent edits. No drafts saved.`);
          throw error;
        }
      }
    });
    await this.commit(files);
    this.state.drafts = new Map();
    await this.saved();
  }
  async review(resolution?: Resolution): Promise<Review> {
    const files = this.files("apply " + this.state.profileName);
    const { profile, harnesses, writesProfile } = await files.run(() =>
      this.prepareSave(files, resolution),
    );
    const saved = [...files.descriptions];
    const scope = this.effectiveScope();
    const only = scope === "staged" ? this.stagedOnly() : undefined;
    const harness =
      scope === "harness" && this.state.harnessTab !== "all" ? this.state.harnessTab : undefined;
    if (this.excluded.size && writesProfile)
      files.warnings.push("Draft flags will still be saved in the profile, including excluded rows.");
    if (scope === "staged" && only)
      files.warnings.push(
        `Scoped to ${this.state.staged.size} staged cell${this.state.staged.size === 1 ? "" : "s"}. Unstaged resources and active profile unchanged.`,
      );
    const plan = await planApply(
      {
        profile,
        harnesses,
        only,
        harness,
        external: this.external,
        shared: only || harness ? undefined : this.shared,
        keepProjectMcp: this.keepProjectMcp,
        strictProjectMcp: this.stagedProjectMcpDisables(),
        project: this.options.project,
        exclude: [...this.excluded],
      },
      files,
    );
    const review: Review = {
      files,
      plan,
      saved,
      scope,
      external: this.external,
      shared: only || harness ? undefined : this.shared,
      keepProjectMcp: this.keepProjectMcp,
      canSave: this.dirty,
      lines: [],
    };
    review.lines = formatReviewLines(review, this.verbose);
    return review;
  }
  async action(
    label: string,
    prepare: (files: ChangeSet) => Promise<ApplyPlan | void>,
    options: Pick<Review, "openAfter" | "previous"> = {},
  ): Promise<Review> {
    const files = this.files(label);
    const plan = (await files.run(() => prepare(files))) || undefined;
    if (!plan) checkDependencies(files);
    const extra = plan
      ? files.descriptions.filter(
          (s) => !plan.results.some((r) => s.startsWith(r.harness + "/" + r.kind + "/" + r.name + " ")),
        )
      : files.descriptions;
    if (options.previous && plan) {
      const review: Review = {
        files,
        plan,
        title: "Changes · " + label,
        saved: extra,
        scope: "full",
        external: this.external,
        shared: this.shared,
        keepProjectMcp: this.keepProjectMcp,
        lines: [],
        ...options,
        refresh: () => this.action(label, prepare, options),
      };
      review.lines = formatReviewLines(review, this.verbose);
      return review;
    }
    const lines = [
      "Changes · " + label,
      ...extra,
      ...(plan
        ? formatPlan(plan).split("\n")
        : [
            ...files.changes.map(describeStep),
            ...files.warnings.map((w) => "? " + w),
            ...files.blockers.map((b) => "! " + b),
          ]),
    ];
    if (!files.changes.length && !files.blockers.length) lines.push("No changes");
    return { files, plan, lines, ...options, refresh: () => this.action(label, prepare, options) };
  }
  async rebuild(review: Review) {
    if (review.restore) return reviewRestore(review.restore);
    return review.refresh ? review.refresh() : this.review();
  }
  async confirm(review: Review) {
    const { files, plan, restore } = review;
    if (files.blockers.length) throw new Error(files.blockers.join("\n"));
    if (this.dryRun && !review.refresh) return ["Dry-run · no files changed", ...review.lines];
    if (this.dryRun) this.simulation = files;
    else this.lastOperation = await execute(files, { restore });
    if (restore || review.refresh) {
      await this.reload();
      if (review.openAfter) await this.open(review.openAfter);
    } else await this.saved();
    if (!review.refresh) this.resetPolicy();
    return [
      this.dryRun ? "Dry-run · no files changed" : "Files verified · client checks are separate",
      ...(plan
        ? formatResults(asExecuted(plan.results)).split("\n")
        : [restore ? "Restored " + restore.id : files.label]),
      ...files.warnings,
    ];
  }
}

export const help = [
  "a       Actions · I Inbox / exceptions · + install",
  "v / V   Mark focused row / clear marks · f differences only",
  "S       Align visible selection or filtered rows · b agent groups",
  "N / P   Duplicate / compare edited profile · B previous via Changes",
  "Enter   Changes · Enter again to confirm · Esc back",
  "H       History · Enter details · u preview rollback",
  "w       Save draft and global harness settings",
  "r       Refresh files, retain unsaved cells",
  "p / n   Profiles / create empty profile",
  "1–4     Skills / MCP / Plugins / Harnesses",
  "↑↓ ←→   Move · Tab / Space toggle · g / G first / last",
  "/       Search · h all clients or one · s sort by estimate",
  "d / e   Disable / enable filtered rows on selected clients",
  "D / E   Entire tab on selected clients",
  "c / C   Copy focused / filtered rows from draft",
  "z       Exclude focused resource from this apply",
  "f       In Changes: resolve policy/project-only MCP blockers safely",
  "w       In Changes: save profile draft without applying to clients",
  "k i x   In Changes: local resources keep / import / strict",
  "l / s   In Changes: shared skills keep / import",
  "q       Exit · unsaved drafts prompt before closing",
];
