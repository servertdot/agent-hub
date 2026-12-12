import { isDeepStrictEqual } from "node:util";
import { ChangeSet } from "../changes.ts";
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
  planApply,
  type ApplyOptions,
  type ApplyPlan,
} from "../apply.ts";
import { HARNESSES, type HarnessFlags, type MatrixRow, type Profile } from "../types.ts";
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
  const next: Profile = structuredClone(disk ?? base ?? { name: state.profileName, skills: {}, mcp: {} });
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

export type Review = {
  files: ChangeSet;
  plan?: ApplyPlan;
  restore?: Operation;
  lines: string[];
};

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
  excluded = new Set<string>();
  lastOperation?: Operation;
  constructor(readonly options: EditorOptions) {
    const { profileName, rows, profile, profileNames, harnesses, activeProfileName } = options;
    this.active = activeProfileName;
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
  private read<T>(fn: () => Promise<T>) {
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
  private resetPolicy() {
    this.external = undefined;
    this.shared = undefined;
    this.excluded.clear();
  }
  async open(name: string) {
    checkedName(name, "profile");
    const disk = await this.read(() => loadProfileIfExists(name));
    if (!disk && !this.names.includes(name)) throw new Error("Unknown profile " + name);
    const keep =
      this.state.drafts?.has(name) || (this.state.profileName === name && this.state.staged.size);
    if (!keep) this.baselines.set(name, disk);
    this.state = loadProfileIntoState(
      this.state,
      this.baselines.get(name) ?? blank(name),
      await this.rows(name),
    );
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
      profile: s.staged.size ? s.profile : (disk ?? blank(s.profileName)),
      harnessEnabled,
      cursor: 0,
    };
    this.state.rows = await this.rows(s.profileName);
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
        HARNESSES.map((id) => [id, effectiveFlag(row, id, this.state.staged, this.state.profile) === true]),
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
      files.descriptions.push("save management " + path + " · " + enabledHarnessIds(harnesses).join(", "));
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
    if (this.excluded.size && writesProfile)
      files.warnings.push("Draft flags will still be saved in the profile, including excluded rows.");
    const plan = await planApply(
      {
        profile,
        harnesses,
        external: this.external,
        shared: this.shared,
        project: this.options.project,
        exclude: [...this.excluded],
      },
      files,
    );
    const lines = formatPlan(plan).split("\n");
    lines.splice(1, 0, ...saved);
    return { files, plan, lines };
  }
  async confirm(review: Review) {
    const { files, plan, restore } = review;
    if (this.dryRun) return ["Dry-run · no files changed", ...review.lines];
    if (files.blockers.length) throw new Error(files.blockers.join("\n"));
    this.lastOperation = await execute(files, { restore });
    if (restore) await this.reload();
    else await this.saved();
    this.resetPolicy();
    return [
      "Files verified · client checks are separate",
      ...(plan ? formatResults(asExecuted(plan.results)).split("\n") : ["Restored " + restore?.id]),
      ...files.warnings,
    ];
  }
}

export const help = [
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
  "i k x   In Changes: import skills, keep local, strict cleanup",
  "s / l   In Changes: import shared / leave shared alone",
  "q       Exit · unsaved drafts prompt before closing",
];
