import { isDeepStrictEqual } from "node:util";
import { planApply, type ApplyOptions } from "../apply.ts";
import { planAlignment, rowKey, saveGroup } from "../alignment.ts";
import {
  destinationProfile,
  getPreviousProfile,
  loadConfig,
  loadProfile,
  saveProfile,
} from "../config.ts";
import {
  saveDecision,
  scanInbox,
  verifyException,
  type InboxDecision,
  type InboxEntry,
} from "../inbox.ts";
import { checkedName } from "../names.ts";
import { compareProfiles, duplicateProfile, transferDifferences } from "../profile-actions.ts";
import {
  inspectResources,
  stageResource,
  type InstallOptions,
  type InstallSource,
} from "../resources.ts";
import { HARNESSES, type HarnessId } from "../types.ts";
import { listLibrarySkills } from "../workspace.ts";
import type { Editor, Review } from "./editor.ts";

type Result = void | "back" | Review;
type Action = (key: string, index: number) => Result | Promise<Result>;
type Page = {
  title: string;
  items: string[];
  description?: string[];
  details?: (index: number) => string[];
  hints: string[];
  handle: Action;
  submit?: (value: string) => Result | Promise<Result>;
};

export const shortcuts = ["a", "I", "+", "S", "b", "N", "P", "B"] as const;
const toggle = <T>(items: Set<T>, item: T) => {
  if (!items.delete(item)) items.add(item);
};
const box = (on: boolean) => (on ? "[x] " : "[ ] ");
const status = (on?: boolean) => (on ? "on" : "off");

/** One set of actions, prompts, and Changes previews for Ink and the line menu. */
export class Actions {
  page!: Page;
  index = 0;
  offset = 0;
  input = "";
  message = "";
  private groupIndex = -1;
  private get enabled() {
    return HARNESSES.filter(
      (id) => this.editor.savedHarness[id] && this.editor.state.harnessEnabled[id],
    );
  }
  constructor(private editor: Editor) {}

  private show(page: Page, index = 0) {
    this.page = page;
    this.index = Math.max(0, Math.min(index, page.items.length - 1));
    this.offset = 0;
    this.input = "";
  }
  private prompt(title: string, submit: NonNullable<Page["submit"]>) {
    this.show({ title, items: [], hints: ["Enter continue · Esc cancel"], handle: () => {}, submit });
  }
  get info() {
    return [...(this.page.description ?? []), ...(this.page.details?.(this.index) ?? [])];
  }
  async key(key: string, text?: string): Promise<Result> {
    this.message = "";
    if (key === "esc") return "back";
    const { items, handle, submit } = this.page;
    if (submit) {
      if (key === "enter") {
        const value = (text ?? this.input).trim();
        if (!value) throw new Error("Enter a value first");
        return submit(value);
      }
      if (key === "backspace") this.input = Array.from(this.input).slice(0, -1).join("");
      else if (text) this.input += text.replace(/[\x00-\x1f\x7f]/g, "");
      return;
    }
    if (key === "q") return "back";
    if (key === "up" || key === "down" || key === "j") {
      this.index = Math.max(0, Math.min(items.length - 1, this.index + (key === "up" ? -1 : 1)));
      this.offset = 0;
      return;
    }
    return handle(key, this.index);
  }
  async start(key: string): Promise<Result> {
    this.groupIndex = -1;
    const e = this.editor;
    const name = e.state.profileName;
    switch (key) {
      case "I":
        await e.refreshInbox();
        return this.inbox(false);
      case "+":
        return this.install();
      case "S":
        return this.align();
      case "b":
        return this.groups();
      case "N":
        return this.prompt("Duplicate " + name + " · new profile", (to) =>
          e.action(
            "Duplicate " + name + " → " + checkedName(to),
            async () => {
              await duplicateProfile(await e.draft(), to);
            },
            { openAfter: to },
          ),
        );
      case "P":
        return this.profiles();
      case "B": {
        const previous = await e.read(getPreviousProfile);
        if (!previous) throw new Error("No previous profile recorded. Apply a different profile first.");
        return e.action(
          "Return to saved " + previous,
          async (files) => {
            if ((await getPreviousProfile()) !== previous)
              throw new Error("Previous profile changed. Reopen Return.");
            return planApply(
              {
                profile: await loadProfile(previous),
                project: e.options.project,
                external: e.external,
                shared: e.shared,
                keepProjectMcp: e.keepProjectMcp,
              },
              files,
            );
          },
          { openAfter: previous, previous: true },
        );
      }
    }
    const actions = [
      ["I", "Inbox and exceptions"],
      ["+", "Install a skill or MCP"],
      ["S", "Align selection"],
      ["b", "Agent groups"],
      ["N", "Duplicate profile"],
      ["P", "Compare and transfer"],
      ["B", "Return to previous profile"],
    ];
    this.show({
      title: "Actions",
      items: actions.map(([key, label]) => key + "   " + label),
      hints: ["↑↓ choose · Enter open · Esc back"],
      handle: (k, i) => {
        const command = k === "enter" ? actions[i]?.[0] : k;
        if (command && actions.some(([hotkey]) => hotkey === command)) return this.start(command);
      },
    });
  }

  private inbox(exceptions: boolean, index = 0) {
    const e = this.editor;
    const items = exceptions
      ? e.inbox.flatMap((item) => (item.exception ? [{ ...item, ...item.exception }] : []))
      : e.incoming;
    this.show(
      {
        title:
          (exceptions ? "Exceptions" : "Inbox") + " · " + items.length + " → " + e.state.profileName,
        items: items.map((item) =>
          [item.decision, rowKey(item), item.source, item.reason].filter(Boolean).join(" · "),
        ),
        details: (i) => {
          const item = items[i];
          if (!item) return [exceptions ? "No saved decisions" : "No incoming resources"];
          return [
            item.reason,
            item.path,
            "Found in " + (item.agents.join(", ") || item.source),
            ...(item.source === "agents"
              ? ["Shared folder · other agents may see this skill. Choose move during install."]
              : []),
            ...(item.readOnly && !exceptions ? ["Read-only · managed by the original provider"] : []),
            ...item.fields,
          ];
        },
        hints: [
          exceptions
            ? "u return to Inbox · x Inbox · Esc back"
            : "Enter add · l local · d defer · i ignore version · x exceptions",
          "↑↓ select · PgUp/PgDn details · + install · r refresh · Esc back",
        ],
        handle: async (key, i) => {
          if (key === "x") return this.inbox(!exceptions);
          if (key === "+") return this.install();
          if (key === "r") {
            await e.reload();
            return this.inbox(exceptions, i);
          }
          const entry = items[i];
          if (!entry || (!exceptions && entry.readOnly)) return;
          if (exceptions) {
            if (key === "u" || key === "enter") return this.decide(entry, undefined);
            return;
          }
          if (key === "enter") return this.inspect({ kind: "inbox", entry });
          if (key === "i" || key === "l" || key === "d")
            return this.decide(entry, key === "i" ? "ignore" : key === "l" ? "local" : "defer");
        },
      },
      index,
    );
  }

  private decide(entry: InboxEntry, decision: InboxDecision | undefined) {
    const e = this.editor;
    return e.action(
      (decision ?? "Undo exception") + " · " + entry.source + "/" + rowKey(entry),
      async (files) => {
        await verifyException(entry);
        if (decision) {
          const current = await scanInbox({
            profile: await destinationProfile(entry.profileName),
            ids: this.enabled,
            project: e.options.project,
          });
          if (
            !current.some(
              (r) =>
                r.path === entry.path &&
                r.name === entry.name &&
                r.source === entry.source &&
                !r.decision &&
                r.fingerprint === entry.fingerprint,
            )
          )
            throw new Error("Resource changed. Refresh Inbox first.");
        }
        await saveDecision(entry, decision);
        files.descriptions.push(
          (decision ? "Protect from automatic import and cleanup · " : "Release · ") + entry.path,
        );
      },
    );
  }
  private install() {
    this.show({
      title: "Install · choose a source",
      items: [
        "s   Skill folder with SKILL.md",
        "l   Library skill",
        "m   MCP file · JSON, JSONC, YAML, TOML",
      ],
      hints: ["↑↓ choose · Enter open · Esc cancel"],
      handle: async (k, i) => {
        const command = k === "enter" ? ["s", "l", "m"][i] : k;
        if (command === "s")
          return this.prompt("Skill folder", (path) => this.inspect({ kind: "skill", path }));
        if (command === "m")
          return this.prompt("MCP file", (path) => this.inspect({ kind: "mcp", path }));
        if (command === "l") {
          const items = await this.editor.read(listLibrarySkills);
          this.show({
            title: "Library",
            items,
            hints: ["↑↓ choose · Enter inspect · Esc cancel"],
            handle: (k, i) => {
              if (k === "enter" && items[i]) return this.inspect({ kind: "library", path: items[i] });
            },
          });
        }
      },
    });
  }
  private targetLabels(ids: HarnessId[], source?: string) {
    return HARNESSES.map((id, i) =>
      this.enabled.includes(id) && id !== source ? i + 1 + box(ids.includes(id)) + id : "",
    )
      .filter(Boolean)
      .join("  ");
  }
  private targets(key: string, ids: HarnessId[], source?: string) {
    const available = this.enabled.filter((id) => id !== source);
    if (key === "t") return ids.length ? [] : available;
    if (key === "g") {
      const groups = Object.entries(this.editor.groups);
      if (!groups.length) {
        this.message = "No saved groups · b in the matrix creates a group";
        return ids;
      }
      // Filtering out disabled clients and the source can make different
      // groups look identical. Cycle by name order, independently of targets.
      this.groupIndex = (this.groupIndex + 1) % groups.length;
      const [name, group] = groups[this.groupIndex]!;
      this.message = "Group · " + name;
      return available.filter((id) => group.includes(id));
    }
    const id = HARNESSES[Number(key) - 1];
    if (!id || !available.includes(id)) return;
    return available.filter((h) => ids.includes(h) !== (h === id));
  }
  private async inspect(source: InstallSource) {
    const e = this.editor;
    let profileName = e.state.profileName;
    let ids = this.enabled.filter((id) =>
      source.kind === "inbox" && source.entry.source !== "agents"
        ? id === source.entry.source
        : e.columns.includes(id),
    );
    const shared = source.kind === "inbox" && source.entry.source === "agents";
    let moveShared = false;
    const selected = new Set<string>();
    const choices = new Map<string, InstallOptions>();
    const refresh = async (index = 0, initial = false): Promise<void> => {
      const items = await e.read(async () =>
        inspectResources(await destinationProfile(profileName), source, ids),
      );
      if (initial && items.length === 1) selected.add(items[0]!.name);
      const setChoice = (name: string, value: InstallOptions) => {
        choices.set(name, value);
        selected.add(name);
      };
      this.show(
        {
          title: "Install → " + profileName + " · " + selected.size + "/" + items.length + " selected",
          description: [
            "Targets  " + this.targetLabels(ids),
            ...(shared
              ? [
                  moveShared
                    ? "MOVE on apply · affects other agents · save keeps the shared copy"
                    : "Keep shared copy · other agents may see it",
                ]
              : []),
          ],
          items: items.map((it) => {
            const choice = choices.get(it.name);
            return (
              box(selected.has(it.name)) +
              it.name +
              (it.blocked ? " · blocked" : it.conflict ? " · conflict" : "") +
              (choice?.as ? " → " + choice.as : choice?.choice ? " · " + choice.choice : "")
            );
          }),
          details: (i) => {
            const item = items[i];
            if (!item) return ["No installable entries"];
            return [
              item.path,
              item.blocked ?? item.description,
              ...(item.missing.length ? ["Missing variables · " + item.missing.join(", ")] : []),
              ...(item.unsupported.length ? ["Unsupported · " + item.unsupported.join(", ")] : []),
              ...(item.conflict
                ? ["Choose r source, k keep local, c use profile, n rename or d defer"]
                : []),
              ...item.fields,
            ];
          },
          hints: [
            "Space select · 1–6 targets · t none/all · g group · p profile" +
              (shared ? " · m move" : ""),
            "w preview save · a preview apply · PgDn details · Esc cancel",
          ],
          handle: async (key, i) => {
            const item = items[i];
            const targets = this.targets(key, ids);
            if (targets || key === "p") {
              if (targets) ids = targets;
              else profileName = e.names[(e.names.indexOf(profileName) + 1) % e.names.length]!;
              choices.clear();
            } else if (key === "m" && shared) moveShared = !moveShared;
            else if (key === "w" || key === "a") {
              if (!ids.length || !selected.size) throw new Error("Select resources and targets");
              const apply = key === "a";
              const chosen = items.filter((it) => selected.has(it.name));
              if (chosen.length !== selected.size)
                throw new Error("Selection changed. Reopen the source.");
              return e.action(
                (apply ? "Install and apply → " : "Save in profile → ") + profileName,
                async (files) => {
                  const profile = await destinationProfile(profileName);
                  const before = structuredClone(profile);
                  const only: NonNullable<ApplyOptions["only"]> = [];
                  const enabled = (await loadConfig()).harnesses;
                  if (ids.some((id) => !enabled[id]))
                    throw new Error("Targets changed. Refresh the editor first.");
                  const names = chosen.map((it) => choices.get(it.name)?.as ?? it.name);
                  if (new Set(names).size !== names.length)
                    throw new Error("Use a different name for each selected resource");
                  for (const it of chosen) {
                    if (source.kind === "inbox") {
                      const entry = source.entry;
                      const saved = await verifyException(entry);
                      if (saved) await saveDecision(entry, undefined);
                      if (choices.get(it.name)?.choice === "keep") {
                        await saveDecision(entry, "local");
                        files.descriptions.push("Keep local · " + entry.path);
                      }
                    }
                    const result = await stageResource(profile, it, ids, {
                      ...choices.get(it.name),
                      apply,
                      moveShared,
                      project: e.options.project,
                    });
                    if (result) only.push(result);
                  }
                  if (!only.length) return;
                  if (!isDeepStrictEqual(before, profile)) await saveProfile(profile);
                  if (apply) return planApply({ profile, only, project: e.options.project }, files);
                },
              );
            } else if (item) {
              if (key === " " || key === "enter") toggle(selected, item.name);
              else if (key === "n")
                return this.prompt("Save " + item.name + " as", (as) => {
                  setChoice(item.name, { as: checkedName(as) });
                  return refresh(i);
                });
              else if (key === "d") {
                if (source.kind === "inbox") return this.decide(source.entry, "defer");
                selected.delete(item.name);
              } else if (key === "r" || key === "k" || key === "c") {
                if (key === "c" && !item.hasCurrent)
                  throw new Error("No saved version. Choose source or rename.");
                setChoice(item.name, {
                  choice: key === "r" ? "replace" : key === "k" ? "keep" : "current",
                });
              } else return;
            }
            return refresh(i);
          },
        },
        index,
      );
    };
    try {
      await refresh(0, true);
    } catch (error) {
      if (source.kind !== "mcp" || !(error instanceof Error) || !error.message.includes("--name"))
        throw error;
      this.prompt("Server name", (name) => this.inspect({ ...source, name }));
    }
  }

  private groups() {
    const e = this.editor;
    const groups = Object.entries(e.groups);
    const edit = (name: string, members: HarnessId[], existing: boolean) => {
      const disabled = members.filter((id) => !this.enabled.includes(id));
      const enabled = members.filter((id) => this.enabled.includes(id));
      const save = (remove: boolean) =>
        e.action((remove ? "Delete" : "Save") + " group " + name, async (files) => {
          const current = (await loadConfig()).groups?.[name];
          if (JSON.stringify(current) !== JSON.stringify(e.groups[name]))
            throw new Error("Group changed. Refresh before editing.");
          await saveGroup(name, remove ? undefined : members);
          files.descriptions.push(name + " · " + (remove ? "delete" : members.join(", ")));
        });
      this.show({
        title: "Agent group · " + name,
        items: [],
        description: [
          this.targetLabels(enabled),
          disabled.length
            ? "Retained but disabled · " + disabled.join(", ")
            : "Disabled agents are never targeted.",
        ],
        hints: ["1–6 toggle · t none/all · w save" + (existing ? " · x delete" : "") + " · Esc back"],
        handle: (key) => {
          if (key === "w" || key === "enter") return save(false);
          if (existing && key === "x") return save(true);
          const next = this.targets(key, enabled);
          if (next) edit(name, [...next, ...disabled], existing);
        },
      });
    };
    this.show({
      title: "Agent groups",
      items: [...groups.map(([name, ids]) => name + " · " + ids.join(", ")), "+ New group"],
      hints: ["↑↓ select · Enter edit · n new group · Esc back"],
      handle: (key, i) => {
        if (key === "n" || (key === "enter" && !groups[i]))
          return this.prompt("New agent group", (name) => {
            if (e.groups[checkedName(name)]) throw new Error("Group already exists");
            edit(name, [], false);
          });
        if (key === "enter" && groups[i]) edit(groups[i][0], groups[i][1], true);
      },
    });
  }
  private align() {
    const e = this.editor;
    const opts = structuredClone(e.alignment);
    const sources = ["profile" as const, ...this.enabled];
    if (!sources.includes(opts.source)) opts.source = "profile";
    let wanted = opts.targets.filter((id) => this.enabled.includes(id));
    const render = () => {
      opts.targets = wanted.filter((id) => id !== opts.source);
      this.show({
        title: "Align · " + e.selection.length + " visible · " + e.state.profileName,
        items: e.selection.map(rowKey),
        description: [
          "Source  " +
            (opts.source === "profile" ? "saved profile" : opts.source) +
            "   →   " +
            (opts.targets.join(", ") || "no targets"),
          this.targetLabels(opts.targets, opts.source),
          "Add missing · r replace " +
            status(opts.replace) +
            " · d remove extra " +
            status(opts.remove) +
            " · x release exceptions " +
            status(opts.reconsider),
        ],
        hints: [
          "s source · 1–6 targets · t none/all · g group · f filter differences",
          "Enter Changes · ↑↓ rows · Esc cancel",
        ],
        handle: async (key) => {
          if (key === "enter" || key === "f") {
            if (!opts.targets.length) throw new Error("Select targets first");
            e.alignment = { source: opts.source, targets: [...opts.targets] };
            if (key === "f") {
              await e.filterDifferences(true);
              return "back";
            }
            const rows = e.selection;
            const name = e.state.profileName;
            return e.action("Align · " + name, async (files) =>
              planAlignment(files, await destinationProfile(name), rows, opts, e.options.project),
            );
          }
          if (key === "s") {
            opts.source = sources[(sources.indexOf(opts.source) + 1) % sources.length]!;
          } else if (key === "d") opts.remove = !opts.remove;
          else if (key === "r") opts.replace = !opts.replace;
          else if (key === "x") opts.reconsider = !opts.reconsider;
          else {
            const next = this.targets(key, opts.targets, opts.source);
            if (!next) return;
            wanted = next;
          }
          render();
        },
      });
    };
    render();
  }
  private profiles() {
    const e = this.editor;
    const name = e.state.profileName;
    const others = e.names.filter((p) => p !== name);
    if (!others.length) throw new Error("Create or duplicate another profile first");
    this.show({
      title: "Compare · " + name + " →",
      items: others,
      hints: ["↑↓ choose destination · Enter compare · Esc back"],
      handle: async (key, i) => {
        const to = others[i];
        if (!to || key !== "enter") return;
        const rows = await e.read(async () => compareProfiles(await e.draft(), await loadProfile(to)));
        const selected = new Set<string>();
        const render = (index: number) => {
          this.show(
            {
              title: "Compare · " + name + " → " + to + " · " + selected.size + " selected",
              items: rows.map((d) => box(selected.has(d.key)) + d.summary),
              details: (i) => rows[i]?.fields ?? ["Profiles match"],
              hints: [
                "↑↓ select · Space mark · Enter preview transfer of marked or focused row",
                "PgDn details · Esc back",
              ],
              handle: (k, i) => {
                const row = rows[i];
                if (!row) return;
                if (k === " ") {
                  toggle(selected, row.key);
                  return render(i);
                }
                if (k !== "enter") return;
                if (e.state.drafts?.has(to))
                  throw new Error("Save the destination draft before transferring to " + to);
                const keys = selected.size ? [...selected] : [row.key];
                return e.action("Transfer " + name + " → " + to, async () => {
                  await transferDifferences(await e.draft(), await loadProfile(to), keys);
                });
              },
            },
            index,
          );
        };
        render(0);
      },
    });
  }
}
