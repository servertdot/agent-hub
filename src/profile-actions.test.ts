import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { planApply } from "./apply.ts";
import { ChangeSet } from "./changes.ts";
import { getActiveProfile, getPreviousProfile, loadProfile, loadProfileIfExists } from "./config.ts";
import { fixture, flags } from "./fixture.ts";
import { execute, history, planRestore } from "./history.ts";
import { compareProfiles, duplicateProfile, transferDifferences } from "./profile-actions.ts";
import { loadWorkspaceMcpCatalog } from "./profile-mcp.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let previous: Record<string, string | undefined>;
beforeEach(async () => {
  f = await fixture();
  previous = Object.fromEntries(Object.keys(f.env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, f.env);
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/state.json", { activeProfile: "work" });
  await f.put("hub/profiles/work.yaml", {
    name: "work",
    description: "Private setup",
    skills: { demo: flags("codex") },
    mcp: { docs: flags("codex") },
    plugins: { "test@demo": { claude: true } },
  });
  await f.put("hub/workspaces/work/skills/demo/SKILL.md", "same");
  await f.put("hub/workspaces/work/skills/demo/bin/run", "work script");
  await f.put("hub/workspaces/work/mcp.yaml", {
    mcpServers: {
      docs: {
        command: "work-docs",
        byHarness: { pi: { command: "work-pi" }, claude: { preserveHarnessSettings: true } },
      },
    },
  });
});
afterEach(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await f.clean();
});

async function addLab() {
  await f.put("hub/profiles/lab.yml", {
    name: "lab",
    skills: { demo: flags("pi"), extra: flags("pi") },
    mcp: { docs: flags("codex") },
    plugins: { "test@demo": { claude: false } },
  });
  await f.put("hub/workspaces/lab/skills/extra/SKILL.md", "extra");
  await f.put("hub/workspaces/lab/skills/demo/SKILL.md", "same");
  await f.put("hub/workspaces/lab/skills/demo/bin/run", "lab script");
  await f.put("hub/workspaces/lab/mcp.yaml", {
    mcpServers: { docs: { command: "lab-docs", byHarness: { pi: { command: "lab-pi" } } } },
  });
}

async function activate(name: string) {
  const { files } = await planApply({ profile: await loadProfile(name) });
  expect(files.blockers).toEqual([]);
  return (await execute(files))!;
}

test("duplicate keeps unlisted private packages, library links, MCP overrides and draft flags independent", async () => {
  await f.put("hub/workspaces/work/skills/unlisted/SKILL.md", "off");
  await f.put("hub/library/skills/shared/SKILL.md", "shared");
  const path = "hub/workspaces/work/skills/demo";
  await chmod(join(f.root, path, "bin/run"), 0o755);
  await symlink("bin/run", join(f.root, path, "run"));
  await activate("work");
  const source = await loadProfile("work");
  source.skills.shared = flags("codex");
  const before = await f.tree();
  const files = new ChangeSet("duplicate work");
  const copy = await files.run(() => duplicateProfile(source, "copy"));
  expect(copy).toEqual({ ...source, name: "copy" });
  expect(await files.run(() => compareProfiles(source, copy))).toEqual([]);
  expect(await f.tree()).toEqual(before);
  expect(files.blockers).toEqual([]);
  const op = (await execute(files))!;
  expect((await loadProfile("work")).skills.shared).toBeUndefined();
  expect(await getActiveProfile()).toBe("work");
  expect(await loadWorkspaceMcpCatalog("copy")).toEqual(await loadWorkspaceMcpCatalog("work"));
  expect(await f.read("hub/workspaces/copy/skills/unlisted/SKILL.md")).toBe("off");
  const cloned = "hub/workspaces/copy/skills/demo";
  expect((await lstat(join(f.root, cloned))).isDirectory()).toBe(true);
  expect((await lstat(join(f.root, cloned, "bin/run"))).mode & 0o777).toBe(0o755);
  expect(await readlink(join(f.root, cloned, "run"))).toBe("bin/run");
  expect((await lstat(join(f.root, "hub/workspaces/copy/skills/shared"))).isSymbolicLink()).toBe(true);
  await activate("copy");
  expect(planRestore(op).blockers.join(" ")).toContain("Active profile");
  await f.put(cloned + "/bin/run", "only in copy");
  expect(await f.read(".codex/skills/demo/run")).toBe("only in copy");
  expect(await f.read(path + "/bin/run")).toBe("work script");
  expect(await f.read(".codex/skills/shared/SKILL.md")).toBe("shared");
  await activate("work");
  expect(await f.read(".codex/skills/demo/run")).toBe("work script");
});

test("compare and transfer selected packages, flags and MCP settings in a single reversible plan", async () => {
  await addLab();
  const source = await loadProfile("work");
  const target = await loadProfile("lab");
  const rows = await compareProfiles(source, target);
  expect(rows.map((row) => row.key)).toEqual([
    "skill/demo",
    "skill/extra",
    "mcp/docs",
    "plugin/test@demo",
  ]);
  expect(rows[0]!.summary).toContain("codex off → on");
  expect(rows[0]!.summary).toContain("bin/run (content)");
  expect(rows[1]!.summary).toContain("remove flags");
  expect(rows[2]!.fields).toEqual(["command", "byHarness.claude", "byHarness.pi.command"]);
  expect(JSON.stringify(rows)).not.toContain("work-docs");
  const files = new ChangeSet("transfer to lab");
  const before = await f.tree();
  const selected = ["skill/demo", "mcp/docs", "plugin/test@demo"];
  const result = await files.run(() => transferDifferences(source, target, selected));
  expect(await f.tree()).toEqual(before);
  const op = (await execute(files))!;
  expect(await loadProfile("lab")).toEqual(result);
  expect(result.plugins).toEqual(source.plugins);
  expect(result.skills.demo).toEqual(flags("codex"));
  expect(result.skills.extra).toEqual(flags("pi"));
  expect(await f.read("hub/workspaces/lab/skills/demo/bin/run")).toBe("work script");
  expect((await compareProfiles(source, result)).map((r) => r.key)).toEqual(["skill/extra"]);
  expect(JSON.stringify(await history())).not.toContain("lab-pi");
  await execute(planRestore(op), { restore: op });
  expect(await loadProfile("lab")).toEqual(target);
  expect(await f.read("hub/workspaces/lab/skills/demo/bin/run")).toBe("lab script");
  expect(await compareProfiles(source, target)).toEqual(rows);
});

test("a library alias into a private workspace cannot make its duplicate share files", async () => {
  const root = join(f.root, "hub/library/skills");
  await mkdir(root, { recursive: true });
  await symlink("../../workspaces/work/skills/demo", join(root, "demo"));
  const files = new ChangeSet("duplicate");
  await files.run(async () => duplicateProfile(await loadProfile("work"), "copy"));
  await execute(files);
  await f.put("hub/workspaces/copy/skills/demo/bin/run", "new version");
  expect(await f.read("hub/workspaces/work/skills/demo/bin/run")).toBe("work script");
  expect(await f.read("hub/library/skills/demo/bin/run")).toBe("work script");
});

test("a selected removal is explicit and blocks when even an unmanaged client uses the package", async () => {
  await addLab();
  const source = await loadProfile("work");
  const target = await loadProfile("lab");
  const prepare = async () => {
    const files = new ChangeSet("remove extra");
    await files.run(() => transferDifferences(source, target, ["skill/extra"]));
    return files;
  };
  const files = await prepare();
  expect(files.descriptions.join(" ")).toContain("private package → absent");
  expect(files.blockers).toEqual([]);
  await mkdir(join(f.root, ".pi/agent/skills"), { recursive: true });
  const link = join(f.root, ".pi/agent/skills/extra");
  await symlink(join(f.root, "hub/workspaces/lab/skills/extra"), link);
  await expect(execute(files)).rejects.toThrow(link);
  expect((await prepare()).blockers.join(" ")).toContain(link);
  expect(await f.read(".pi/agent/skills/extra/SKILL.md")).toBe("extra");
  expect(await loadProfile("lab")).toEqual(target);
});

test("source and destination drift invalidate a transfer, duplicate rejects occupied destinations", async () => {
  await addLab();
  const source = await loadProfile("work");
  const target = await loadProfile("lab");
  const files = new ChangeSet("transfer");
  await files.run(() => transferDifferences(source, target, ["skill/demo"]));
  await f.put("hub/workspaces/work/skills/demo/bin/run", "source changed");
  await expect(execute(files)).rejects.toThrow("Changed since preview");
  expect(await f.read("hub/workspaces/lab/skills/demo/bin/run")).toBe("lab script");
  const next = new ChangeSet("transfer");
  await next.run(() => transferDifferences(source, target, ["skill/demo"]));
  await f.put("hub/profiles/lab.yml", { name: "lab", description: "external" });
  const before = await f.tree();
  await expect(execute(next)).rejects.toThrow("Changed since preview");
  const retry = new ChangeSet("retry");
  await expect(retry.run(() => transferDifferences(source, target, ["skill/demo"]))).rejects.toThrow(
    "Reload",
  );
  await expect(retry.run(() => duplicateProfile(source, "lab"))).rejects.toThrow("already exists");
  await expect(duplicateProfile(source, "other")).rejects.toThrow("preview");
  expect(await f.tree()).toEqual(before);
  await f.put("hub/workspaces/spare/skills/local/SKILL.md", "spare");
  await expect(retry.run(() => duplicateProfile(source, "spare"))).rejects.toThrow("already exists");
});

test("MCP comparisons normalize defaults, keep credentials out of previews and refuse unsafe copies", async () => {
  await addLab();
  const source = await loadProfile("work");
  const target = await loadProfile("lab");
  const def = { command: "docs", env: { TOKEN: "$TOKEN" } };
  await f.put("hub/workspaces/work/mcp.yaml", { mcpServers: { docs: def } });
  await f.put("hub/workspaces/lab/mcp.yaml", {
    mcpServers: { docs: { command: "docs", type: "stdio", args: [], env: { TOKEN: "${env:TOKEN}" } } },
  });
  expect((await compareProfiles(source, target)).some((row) => row.kind === "mcp")).toBe(false);
  await f.put("hub/workspaces/work/mcp.yaml", {
    mcpServers: { docs: { byHarness: { pi: { command: "docs", env: { TOKEN: "SECRET_MARKER" } } } } },
  });
  expect(JSON.stringify(await compareProfiles(source, target))).not.toContain("SECRET_MARKER");
  const before = await f.tree();
  for (const action of [
    () => duplicateProfile(source, "copy"),
    () => transferDifferences(source, target, ["mcp/docs"]),
  ]) {
    const files = new ChangeSet("unsafe");
    await expect(files.run(action)).rejects.toThrow("Cannot safely store MCP");
    expect(JSON.stringify(files)).not.toContain("SECRET_MARKER");
  }
  expect(await f.tree()).toEqual(before);
  expect(await loadProfileIfExists("copy")).toBeUndefined();
});

test("transferring inherited MCP settings keeps the destination following the catalog", async () => {
  await addLab();
  await f.put("hub/workspaces/work/mcp.yaml", {});
  await f.put("hub/catalog/mcp.yaml", { mcpServers: { docs: { command: "central" } } });
  const source = await loadProfile("work");
  const target = await loadProfile("lab");
  const row = (await compareProfiles(source, target)).find((item) => item.key === "mcp/docs");
  expect(row?.fields).toEqual(["workspace → global catalog", "command", "byHarness.pi"]);
  expect(row?.summary).not.toContain("central");
  const files = new ChangeSet("inherit");
  await files.run(() => transferDifferences(source, target, ["mcp/docs"]));
  await execute(files);
  expect((await loadWorkspaceMcpCatalog("lab")).mcpServers.docs).toBeUndefined();
  await f.put("hub/catalog/mcp.yaml", { mcpServers: { docs: { command: "central-v2" } } });
  await activate("lab");
  expect(await f.read(".codex/config.toml")).toContain("central-v2");
});

test("previous follows full activation only, uses current saved contents and round-trips through History", async () => {
  await addLab();
  expect(await getPreviousProfile()).toBeUndefined();
  await activate("work");
  const switchOp = await activate("lab");
  expect(await getPreviousProfile()).toBe("work");
  await activate("lab");
  expect(await getPreviousProfile()).toBe("work");
  const scoped = await planApply({ profile: await loadProfile("work"), harness: "codex" });
  await execute(scoped.files);
  expect(await getPreviousProfile()).toBe("work");
  expect(await getActiveProfile()).toBe("lab");
  await activate("lab");
  await f.put("hub/workspaces/work/skills/demo/bin/run", "updated after switch");
  const back = await activate((await getPreviousProfile())!);
  expect(await getPreviousProfile()).toBe("lab");
  expect(await f.read(".codex/skills/demo/bin/run")).toBe("updated after switch");
  await execute(planRestore(back), { restore: back });
  expect(await getActiveProfile()).toBe("lab");
  expect(await getPreviousProfile()).toBe("work");
  const blocked = planRestore(switchOp);
  expect(blocked.blockers.join(" ")).toContain("original version");
  const before = await f.tree();
  await expect(execute(blocked, { restore: switchOp })).rejects.toThrow("linked package");
  expect(await f.tree()).toEqual(before);
  await f.put("hub/workspaces/work/skills/demo/bin/run", "work script");
  await execute(planRestore(switchOp), { restore: switchOp });
  expect(await getPreviousProfile()).toBeUndefined();
  expect(await getActiveProfile()).toBe("work");
});

test("History restores the earlier package before restoring a link affected by a later transfer", async () => {
  await addLab();
  await activate("work");
  const switched = await activate("lab");
  const work = await loadProfile("work");
  const lab = await loadProfile("lab");
  const changes = new ChangeSet("replace private version");
  await changes.run(() => transferDifferences(lab, work, ["skill/demo"]));
  const transfer = (await execute(changes))!;
  expect(planRestore(switched).blockers.join(" ")).toContain("undo the later package change");
  expect(await f.read("hub/workspaces/work/skills/demo/bin/run")).toBe("lab script");
  await execute(planRestore(transfer), { restore: transfer });
  await execute(planRestore(switched), { restore: switched });
  expect(await f.read(".codex/skills/demo/bin/run")).toBe("work script");
  expect(await loadProfile("work")).toEqual(work);
});
