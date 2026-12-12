#!/usr/bin/env node
import { defineCommand, runMain } from "citty";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  asExecuted,
  formatPlan,
  formatResults,
  planApply,
  type ApplyOptions,
  type ApplyPlan,
} from "./apply.ts";
import {
  destinationProfile,
  ensureHubLayout,
  getActiveProfile,
  listProfiles,
  loadConfig,
  loadProfile,
  loadProfileIfExists,
  parseDocument,
  rememberMigrationSkills,
  saveProfile,
  targetFlags,
} from "./config.ts";
import { discoverLiveSkills, discoverMatrix, formatMatrix, formatMatrixFooter } from "./discover.ts";
import { sortByCost } from "./cost.ts";
import { hubDir, hubLibrarySkillsDir, hubWorkspaceSkillsDir, packageRoot } from "./paths.ts";
import { capabilities, clientFound, enabledAdapters, hasConfiguration } from "./adapters/index.ts";
import { HARNESSES, ProfileSchema, type HarnessId } from "./types.ts";
import {
  adoptSkillFromLibrary,
  copySkillsBetweenProfiles,
  formatWorkspaceOps,
  installSkillToWorkspace,
  listLibrarySkills,
  listWorkspaceSkills,
  migrateSkillsToLibrary,
  removeSkillFromWorkspace,
} from "./workspace.ts";
import {
  adoptMcpFromGlobal,
  copyMcpBetweenProfiles,
  installMcpBatch,
  listProfileMcpNames,
  loadWorkspaceMcpCatalog,
  removeMcpFromProfile,
} from "./profile-mcp.ts";
import { runNumberedMenu } from "./tui/menu.ts";
import { scanInbox, type SkillSource } from "./inbox.ts";
import {
  captureProfileFromDiscovery,
  importMcpCatalog,
  scrubExistingCatalog,
  seedLabProfile,
} from "./import-catalog.ts";
import { formatHarnessScrubReports, scrubHarnessMcpFiles } from "./scrub-harnesses.ts";
import { ChangeSet } from "./changes.ts";
import { checkDependencies, linkedSkillChanges } from "./dependencies.ts";
import {
  cleanHistory,
  describeStep,
  execute,
  findOperation,
  history,
  operationDetails,
  operationTitle,
  pending,
  planRestore,
} from "./history.ts";
import { readMcpInput } from "./mcp-input.ts";
import { checkedName } from "./names.ts";
import { formatSyncSharedResult, syncSharedToActiveProfile, watchSharedSkills } from "./sync-shared.ts";

const dry = { "dry-run": { type: "boolean", description: "Preview without writing anything" } } as const;
const project = {
  project: { type: "string", description: "Project for Claude Code and Cursor CLI MCP flags" },
} as const;
const projection = {
  ...dry,
  ...project,
  harness: {
    type: "string",
    description: "Manage only this enabled client. Keep active profile and shared skills.",
  },
  external: {
    type: "string",
    description: "Unmanaged resources: import skills, keep local or strict prune",
  },
  shared: { type: "string", description: "Shared skill directory: import or keep" },
  exclude: { type: "string", description: "Comma-separated kind/name exceptions. Keep active profile." },
  verbose: { type: "boolean", alias: "v", description: "Include unchanged rows" },
} as const;
const edit = {
  ...projection,
  profile: { type: "string", description: "Destination profile (default active)" },
  apply: { type: "boolean", description: "Apply in the same operation" },
} as const;
const required = { type: "positional", required: true } as const;
const optional = { type: "positional", required: false } as const;
const argsDry = process.argv.some((arg) => arg === "--dry-run" || arg === "--dry-run=true");
type Args = Record<string, unknown>;
const preview = (args: Args) => argsDry || !!args["dry-run"];

async function target(args: Args) {
  const name = args.profile ?? (await getActiveProfile());
  if (!name) throw new Error("No active profile. Pass --profile.");
  return checkedName(String(name), "profile");
}

function scope(args: Args): Omit<ApplyOptions, "profile"> {
  const harness = args.harness as HarnessId | undefined;
  const external = args.external as ApplyOptions["external"];
  const shared = args.shared as ApplyOptions["shared"];
  if (harness !== undefined && !HARNESSES.includes(harness))
    throw new Error(`Unknown harness: ${harness}`);
  if (external !== undefined && !["import", "keep", "strict"].includes(external))
    throw new Error("Use --external import, keep or strict");
  if (shared !== undefined && !["import", "keep"].includes(shared))
    throw new Error("Use --shared import or keep");
  const exclude = args.exclude ? String(args.exclude).split(",") : [];
  if (exclude.some((s) => !/^(skill|mcp|plugin)\/[^/]+$/.test(s)))
    throw new Error("Use --exclude kind/name[,kind/name]");
  return {
    harness,
    external,
    shared,
    exclude,
    project: args.project ? String(args.project) : undefined,
  };
}

async function change(
  label: string,
  args: Args,
  prepare: (files: ChangeSet) => Promise<string | void>,
  applyTo?: string,
  removedMcp?: string,
) {
  const files = new ChangeSet(label);
  const dryRun = preview(args);
  const output = await files.run(() => prepare(files));
  let plan: ApplyPlan | undefined;
  if (applyTo && args.apply) {
    plan = await files.run(async () =>
      planApply({ profile: await loadProfile(applyTo), removedMcp, ...scope(args) }, files),
    );
  } else checkDependencies(files);
  if (files.blockers.length) {
    process.exitCode = 2;
    if (plan) console.log(formatPlan(plan, !!args.verbose));
    else console.error(files.blockers.join("\n"));
    return;
  }
  const op = dryRun ? undefined : await execute(files);
  if (dryRun && !plan) console.log("DRY-RUN · no files changed");
  if (output) console.log(output);
  if (plan)
    console.log(
      dryRun ? formatPlan(plan) : formatResults(asExecuted(plan.results), { verbose: !!args.verbose }),
    );
  if (!plan && dryRun) console.log(files.changes.map(describeStep).join("\n") || "(no changes)");
  if (!dryRun || !plan) for (const w of files.warnings) console.log("? " + w);
  if (op) console.log(`Files verified · history ${op.id}`);
}

function applyCommand(diff: boolean) {
  return defineCommand({
    meta: {
      name: diff ? "diff" : "apply",
      description: diff
        ? "Preview the full plan without writing"
        : "Apply and verify one profile. Use diff before switching.",
    },
    args: { profile: required, ...projection },
    async run({ args }) {
      const dryRun = diff || preview(args);
      const files = new ChangeSet("apply " + checkedName(args.profile, "profile"));
      const plan = await files.run(async () =>
        planApply({ profile: await loadProfile(args.profile), ...scope(args) }, files),
      );
      if (dryRun || files.blockers.length) {
        console.log(formatPlan(plan, !!args.verbose));
        if (files.blockers.length) process.exitCode = 2;
        return;
      }
      const op = await execute(files);
      console.log(formatResults(asExecuted(plan.results), { verbose: !!args.verbose }));
      for (const message of files.warnings) console.log("? " + message);
      if (op) console.log(`Files verified · history ${op.id}`);
    },
  });
}

function resources(kind: "skill" | "mcp") {
  const skill = kind === "skill";
  const bucket = skill ? "skills" : "mcp";
  return defineCommand({
    meta: { name: kind, description: `Manage profile-private ${bucket}` },
    subCommands: {
      list: defineCommand({
        meta: { name: "list", description: "List resources without creating a workspace" },
        async run() {
          const active = await getActiveProfile();
          if (skill) {
            const lib = await listLibrarySkills();
            console.log(`library orphans (${lib.length}):\n${lib.join("\n")}`);
          }
          if (!active) return console.log("(no active profile)");
          const names = skill
            ? await listWorkspaceSkills(active)
            : Object.keys((await loadWorkspaceMcpCatalog(active)).mcpServers).sort();
          console.log(`workspace ${active} ${bucket} (${names.length}):\n${names.join("\n")}`);
        },
      }),
      install: defineCommand({
        meta: {
          name: "install",
          description: skill
            ? "Install a skill folder or bundled name"
            : "Validate and install JSON, JSONC, YAML or TOML definitions together",
        },
        args: {
          source: required,
          name: { type: "string", description: "Single MCP name or select from file" },
          ...edit,
        },
        async run({ args }) {
          const profileName = await target(args);
          await change(
            kind + " install " + profileName,
            args,
            async () => {
              if (skill) {
                const profile = await destinationProfile(profileName);
                const { name } = await installSkillToWorkspace({
                  profileName,
                  sourcePath: String(args.source),
                });
                profile.skills[name] = await targetFlags(scope(args).harness);
                await saveProfile(profile);
                return `skill-install ${name} → ${profileName}`;
              }
              const servers = await readMcpInput(
                String(args.source),
                args.name ? String(args.name) : undefined,
              );
              const { path } = await installMcpBatch(profileName, servers, false, scope(args).harness);
              return servers.map(([name]) => `mcp-install ${name} → ${path}`).join("\n");
            },
            profileName,
          );
        },
      }),
      adopt: defineCommand({
        meta: { name: "adopt", description: "Claim a library skill or global MCP" },
        args: { name: required, ...edit },
        async run({ args }) {
          const profileName = await target(args);
          const name = checkedName(args.name);
          await change(
            kind + " adopt " + profileName,
            args,
            async () => {
              if (skill) {
                const profile = await destinationProfile(profileName);
                await adoptSkillFromLibrary({ profileName, name });
                profile.skills[name] = await targetFlags(scope(args).harness);
                await saveProfile(profile);
              } else await adoptMcpFromGlobal({ profileName, name, harness: scope(args).harness });
              return `${kind}-adopt ${name} → ${profileName}`;
            },
            profileName,
          );
        },
      }),
      remove: defineCommand({
        meta: {
          name: "remove",
          description: "Remove one resource. Use --apply to update live clients.",
        },
        args: { name: required, ...edit },
        async run({ args }) {
          const profileName = await target(args);
          const name = checkedName(args.name);
          await change(
            kind + " remove " + profileName,
            args,
            async (files) => {
              const profile = await loadProfile(profileName);
              const { harness } = scope(args);
              if (harness) {
                await targetFlags(harness);
                const flags = profile[bucket][name];
                if (!flags) throw new Error("Unknown profile resource " + name);
                flags[harness] = false;
              } else {
                if (skill) {
                  await removeSkillFromWorkspace({ profileName, name });
                  if (!args.apply) {
                    // Profile-only removal must leave the current clients usable,
                    // including both links of a workspace → library chain.
                    const links = linkedSkillChanges(files);
                    if (links.length) {
                      for (const change of files.changes)
                        if (change.after === "absent") files.edits.delete(change.path);
                      files.warnings.push(
                        `Kept package used by ${links.map((l) => l.link).join(", ")}. Run skill remove ${name} --profile ${profileName} --apply to remove it with its links.`,
                      );
                    }
                  }
                } else await removeMcpFromProfile({ profileName, name });
                delete profile[bucket][name];
              }
              await saveProfile(profile);
              return `${kind}-remove ${name} from ${profileName}${harness ? " · " + harness : ""}`;
            },
            profileName,
            skill ? undefined : name,
          );
        },
      }),
      copy: defineCommand({
        meta: { name: "copy", description: "Copy packages and flags between profiles" },
        args: {
          names: optional,
          from: { type: "string" },
          to: { type: "string", required: true },
          all: { type: "boolean" },
          ...edit,
        },
        async run({ args }) {
          const fromProfile = args.from ? String(args.from) : await target({});
          const toProfile = checkedName(String(args.to), "profile");
          await change(
            kind + " copy " + toProfile,
            args,
            async () => {
              const names = args.all
                ? await (skill ? listWorkspaceSkills : listProfileMcpNames)(fromProfile)
                : args._.map(String);
              if (!names.length) throw new Error(`Pass ${kind} names or --all`);
              const { harness } = scope(args);
              if (harness) await targetFlags(harness);
              const result = await (skill ? copySkillsBetweenProfiles : copyMcpBetweenProfiles)({
                fromProfile,
                toProfile,
                names,
                harnesses: harness ? [harness] : undefined,
              });
              if (result.skipped.length) throw new Error(`Cannot copy: ${result.skipped.join(", ")}`);
              return `copied: ${result.copied.length} · ${result.copied.join(", ")} → ${toProfile}`;
            },
            toProfile,
          );
        },
      }),
    },
  });
}

const main = defineCommand({
  meta: {
    name: "agent-hub",
    version: JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")).version,
    description: "Manage skills, MCP and plugins · preview, verify and undo",
  },
  subCommands: {
    init: defineCommand({
      meta: { name: "init", description: "Create Hub layout and example profiles" },
      args: dry,
      async run({ args }) {
        await change("init", args, async () => {
          await ensureHubLayout();
          for (const name of ["stable", "lab"]) {
            if (await loadProfileIfExists(name)) continue;
            const src = join(packageRoot(), "profiles", name + ".yaml");
            await saveProfile(parseDocument(src, readFileSync(src, "utf8"), ProfileSchema));
          }
          return "hub dir: " + hubDir();
        });
      },
    }),
    status: defineCommand({
      meta: {
        name: "status",
        description: "Show managed clients, executable discovery and configuration separately",
      },
      async run() {
        const cfg = await loadConfig();
        const active = await getActiveProfile();
        console.log(
          `hub: ${hubDir()}\nactive profile: ${active ?? "(none)"}\nprofiles: ${(await listProfiles()).join(", ") || "(none)"}`,
        );
        console.log(`library: ${hubLibrarySkillsDir()} (${(await listLibrarySkills()).length} skills)`);
        if (active)
          console.log(
            `workspace: ${hubWorkspaceSkillsDir(active)} (${(await listWorkspaceSkills(active)).length} skills)`,
          );
        for (const id of HARNESSES)
          console.log(
            `  ${id.padEnd(12)} managed=${cfg.harnesses[id] ? "on" : "off"} client=${clientFound(id) ? "found" : "unknown"} config=${hasConfiguration(id) ? "yes" : "no"} MCP=${capabilities[id].scope}`,
          );
      },
    }),
    migrate: defineCommand({
      meta: {
        name: "migrate",
        description:
          "Import enabled skill directories and shared skills into the library or active profile",
      },
      args: dry,
      async run({ args }) {
        await change("migrate", args, async (files) => {
          const active = await getActiveProfile();
          if (active) {
            const r = await syncSharedToActiveProfile({ profileName: active });
            files.blockers.push(...r.conflicts.map((c) => c.detail));
            return formatSyncSharedResult(r);
          }
          await rememberMigrationSkills(
            await discoverLiveSkills(enabledAdapters((await loadConfig()).harnesses), true),
          );
          return formatWorkspaceOps(await migrateSkillsToLibrary());
        });
      },
    }),
    sync: defineCommand({
      meta: {
        name: "sync",
        description:
          "Import external skills, respecting Inbox exceptions. --apply projects the profile too.",
      },
      args: edit,
      async run({ args }) {
        const name = await target(args);
        const { harness, exclude } = scope(args);
        if (harness && !(await loadConfig()).harnesses[harness])
          throw new Error("Disabled harness " + harness);
        if (harness && args.shared === "import")
          throw new Error("Shared skills affect other clients. Run sync separately.");
        if (args.apply) {
          await change(
            "sync and apply " + name,
            {
              ...args,
              external: args.external ?? "import",
              shared: args.shared ?? (harness ? "keep" : "import"),
            },
            async () => {
              if (!(await loadProfileIfExists(name))) await saveProfile(await destinationProfile(name));
            },
            name,
          );
        } else
          await change("sync " + name, args, async (files) => {
            const r = await syncSharedToActiveProfile({
              profileName: name,
              ids: harness ? [harness] : undefined,
              shared: !harness && args.shared !== "keep",
              exclude,
            });
            files.blockers.push(...r.conflicts.map((c) => c.detail));
            return formatSyncSharedResult(r);
          });
      },
    }),
    watch: defineCommand({
      meta: {
        name: "watch",
        description: "Import new skills, suggest MCP in Inbox. --dry-run previews one scan.",
      },
      args: {
        profile: edit.profile,
        sources: {
          type: "string",
          description: "Approved incoming roots, e.g. codex,pi,agents (shared)",
        },
        apply: {
          type: "boolean",
          description: "Project only newly imported skills to selected clients",
        },
        harness: projection.harness,
        shared: projection.shared,
        ...project,
        ...dry,
      },
      async run({ args }) {
        const { harness, shared, project } = scope(args);
        const sources =
          args.sources === undefined
            ? undefined
            : String(args.sources)
                .split(",")
                .map((s) => s.trim() as SkillSource);
        if (sources?.some((s) => s !== "agents" && !HARNESSES.includes(s)))
          throw new Error("Use --sources agents or comma-separated harness names");
        if (harness) await targetFlags(harness);
        if (harness && shared === "import")
          throw new Error("Shared skills affect other clients. Run sync separately.");
        const dryRun = preview(args);
        if (dryRun) console.log("DRY-RUN · no files changed");
        const ac = new AbortController();
        const stop = () => ac.abort();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        try {
          await watchSharedSkills({
            signal: ac.signal,
            dryRun,
            harness,
            shared: shared !== "keep",
            sources,
            project,
            apply: Boolean(args.apply),
            profileName: args.profile ? String(args.profile) : undefined,
            onSync: (result, files, plan) => {
              if (dryRun && (files.blockers.length || result.conflicts.length)) process.exitCode = 2;
              console.log(formatSyncSharedResult(result));
              if (plan) console.log(formatPlan(plan));
              else
                for (const message of files.blockers)
                  if (!result.conflicts.some((c) => c.detail === message)) console.error(message);
            },
            onError: (err) => {
              if (dryRun) process.exitCode = 1;
              console.error(err instanceof Error ? err.message : "Watch failed");
            },
          });
        } finally {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
        }
      },
    }),
    skill: resources("skill"),
    mcp: resources("mcp"),
    apply: applyCommand(false),
    diff: applyCommand(true),
    profile: defineCommand({
      meta: { name: "profile", description: "List or capture profiles" },
      subCommands: {
        list: defineCommand({
          meta: { name: "list", description: "List profiles" },
          async run() {
            console.log((await listProfiles()).join("\n") || "(none)");
          },
        }),
        save: defineCommand({
          meta: {
            name: "save",
            description: "Snapshot client flags, private skills, safe MCP overrides and user plugins",
          },
          args: { name: required, ...project, ...dry },
          async run({ args }) {
            await change(
              "profile save " + checkedName(args.name),
              args,
              async () =>
                "profile snapshot " + (await captureProfileFromDiscovery(args.name, args.project)),
            );
          },
        }),
        "seed-lab": defineCommand({
          meta: {
            name: "seed-lab",
            description: "Clone stable into lab and enable experimental skills for OMP",
          },
          args: { from: { type: "string", default: "stable" }, ...dry },
          async run({ args }) {
            await change(
              "seed lab",
              args,
              async () => (await seedLabProfile({ from: String(args.from) })).path,
            );
          },
        }),
      },
    }),
    history: defineCommand({
      meta: {
        name: "history",
        description: "List restore points, inspect one ID or clean completed history",
      },
      args: {
        id: optional,
        keep: { type: "string", description: "Delete older completed operations, keeping this many" },
        ...dry,
      },
      async run({ args }) {
        if (args.keep !== undefined && !preview(args)) {
          console.log(`Removed ${await cleanHistory(Number(args.keep))} restore points`);
        } else if (args.id) {
          const op = await findOperation(args.id ? String(args.id) : undefined);
          console.log(operationDetails(op).join("\n"));
        } else {
          const ops = await history();
          console.log(ops.map(operationTitle).join("\n") || "(empty history)");
          console.log(`${ops.reduce((a, b) => a + b.bytes, 0)} bytes of local backups`);
        }
      },
    }),
    rollback: defineCommand({
      meta: {
        name: "rollback",
        description: "Reverse an operation by ID, defaulting to an interrupted or latest one",
      },
      args: { id: optional, ...dry },
      async run({ args }) {
        const op = await findOperation(args.id ? String(args.id) : undefined);
        const plan = planRestore(op);
        console.log([plan.label, ...plan.changes.map(describeStep), ...plan.blockers].join("\n"));
        if (plan.blockers.length) process.exitCode = 2;
        else if (!preview(args)) {
          await execute(plan, { restore: op });
          console.log("Restored and verified");
        }
      },
    }),
    discover: defineCommand({
      meta: {
        name: "discover",
        description: "Print skill/MCP matrix discovered on this machine (with token estimates)",
      },
      args: project,
      async run({ args }) {
        const rows = await discoverMatrix({ project: args.project });
        console.log(formatMatrix(rows));
        console.log(`\n${formatMatrixFooter(rows)}`);
      },
    }),

    cost: defineCommand({
      meta: {
        name: "cost",
        description: "Startup token estimates, biggest first (same formula as discover)",
      },
      args: {
        type: {
          type: "string",
          description: "Filter: skill | mcp | plugin",
        },
        limit: {
          type: "string",
          description: "Max rows (default 40)",
          default: "40",
        },
      },
      async run({ args }) {
        let rows = await discoverMatrix();
        const type = args.type ? String(args.type) : undefined;
        if (type === "skill" || type === "mcp" || type === "plugin") {
          rows = rows.filter((r) => r.kind === type);
        }
        rows = sortByCost(rows, "desc");
        const limit = Math.max(1, Number(args.limit) || 40);
        const slice = rows.slice(0, limit);
        console.log(`tok\tkind\tname\tbasis`);
        for (const r of slice) {
          console.log(`${r.tokens ?? 0}\t${r.kind}\t${r.name}\t${r.costBasis ?? ""}`);
        }
        if (rows.length > limit) {
          console.log(`… ${rows.length - limit} more`);
        }
        console.log(`\n${formatMatrixFooter(rows)}`);
      },
    }),

    "import-mcp": defineCommand({
      meta: {
        name: "import-mcp",
        description:
          "Import JSONC and TOML client definitions, replacing detected secrets with references",
      },
      args: { overwrite: { type: "boolean" }, ...dry },
      async run({ args }) {
        await change("import-mcp", args, async () => {
          const r = await importMcpCatalog({ overwrite: Boolean(args.overwrite) });
          return [
            `catalog: ${r.path}`,
            ...r.added,
            ...r.skipped.map((s) => "skipped " + s),
            ...r.scrubbed.map((h) => h.path + " → " + h.to),
          ].join("\n");
        });
      },
    }),
    "scrub-catalog": defineCommand({
      meta: {
        name: "scrub-catalog",
        description: "Replace detected catalog credentials with environment references",
      },
      args: dry,
      async run({ args }) {
        await change("scrub-catalog", args, async () => {
          const r = await scrubExistingCatalog();
          return [r.path, ...r.hits.map((h) => h.path + " → " + h.to)].join("\n");
        });
      },
    }),
    "scrub-harnesses": defineCommand({
      meta: {
        name: "scrub-harnesses",
        description: "Preview replacements of credentials. --write applies with backups.",
      },
      args: { write: { type: "boolean" }, harness: projection.harness, ...dry },
      async run({ args }) {
        const { harness } = scope(args);
        if (harness && !(await loadConfig()).harnesses[harness])
          throw new Error("Disabled harness " + harness);
        const write = !!args.write && !preview(args);
        await change("scrub-harnesses", { "dry-run": !write }, async () =>
          formatHarnessScrubReports(await scrubHarnessMcpFiles({ harness, write })),
        );
      },
    }),
    tui: defineCommand({
      meta: {
        name: "tui",
        description:
          "Inbox (I), install (+), align (S), profiles and History. a opens actions, Enter reviews and confirms.",
      },
      args: {
        ...dry,
        ...project,
        menu: {
          type: "boolean",
          description: "Line menu. Type actions for Inbox, install, alignment and profiles.",
        },
        profile: { type: "string", description: "Profile to edit and propose for incoming resources" },
        verbose: projection.verbose,
      },
      async run({ args }) {
        const cfg = await loadConfig();
        const profileNames = await listProfiles();
        const activeProfileName = await getActiveProfile();
        const profileName = args.profile
          ? String(args.profile)
          : (activeProfileName ?? profileNames[0] ?? "tui-session");
        const rows = await discoverMatrix({
          profileName,
          project: args.project ? String(args.project) : undefined,
        });
        const profile = await loadProfileIfExists(profileName);
        const opts = {
          inbox: await scanInbox({
            profile: profile ?? { name: profileName, skills: {}, mcp: {} },
            ids: HARNESSES.filter((id) => cfg.harnesses[id]),
            project: args.project ? String(args.project) : undefined,
          }),
          groups: cfg.groups,
          activeProfileName,
          rows,
          profileName,
          profile,
          profileNames,
          harnesses: cfg.harnesses,
          dryRun: preview(args),
          project: args.project ? String(args.project) : undefined,
        };
        if (args.menu || !process.stdin.isTTY) await runNumberedMenu(opts);
        else {
          const { runInk } = await import("./tui/App.tsx");
          await runInk(opts);
        }
      },
    }),
  },
});

async function start() {
  const interrupted = (await history()).find(pending);
  if (interrupted)
    console.warn(
      `Incomplete operation. Review agent-hub rollback ${interrupted.id} --dry-run or open History (H).`,
    );
  await runMain(main);
}

start().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
