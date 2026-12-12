import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ChangeSet } from "./changes.ts";
import { loadProfile } from "./config.ts";
import { fixture, flags } from "./fixture.ts";
import { execute, planRestore } from "./history.ts";
import { isProtected, loadDecisions, saveDecision, scanInbox, verifyException } from "./inbox.ts";
import type { HarnessId } from "./types.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let previous: Record<string, string | undefined>;
const ids: HarnessId[] = ["cursor", "claude", "codex", "pi"];
beforeEach(async () => {
  f = await fixture();
  previous = Object.fromEntries(Object.keys(f.env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, f.env);
  await f.put("hub/config.yaml", { harnesses: flags(...ids) });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/profiles/lab.yaml", { name: "lab" });
  await f.put("hub/state.json", { activeProfile: "work" });
});
afterEach(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await f.clean();
});

const scan = async () => scanInbox({ profile: await loadProfile("work"), ids });

test("Inbox rescans are passive, deduplicate a shared package and exclude Hub/disabled clients", async () => {
  await f.put(".cursor/skills/foreign/SKILL.md", "external");
  await f.put(".codex/config.toml", '[mcp_servers.new]\ncommand = "never-run"\n');
  await f.put(".omp/agent/skills/disabled/SKILL.md", "disabled");
  await f.put(".agents/skills/common/SKILL.md", "shared");
  await symlink("../../.agents/skills/common", join(f.root, ".cursor/skills/common"));
  await f.put("hub/workspaces/work/skills/projected/SKILL.md", "owned");
  await symlink("../../hub/workspaces/work/skills/projected", join(f.root, ".cursor/skills/projected"));
  const before = await f.tree();
  const entries = await scan();
  expect(entries.map((e) => e.name)).toEqual(["common", "foreign", "new"]);
  expect(entries[0]).toMatchObject({ source: "agents", agents: ["cursor"] });
  expect(entries[1]).toMatchObject({ kind: "skill", source: "cursor", profileName: "work" });
  expect(entries[2]).toMatchObject({ kind: "mcp", source: "codex", server: { command: "never-run" } });
  expect(await scan()).toEqual(entries);
  expect(await f.tree()).toEqual(before);
});

test("Inbox lists inherited Claude plugin and installed pi package skills as read-only", async () => {
  const pkg = ".pi/agent/npm/node_modules/@local/tools";
  await f.put(pkg + "/package.json", { pi: { skills: ["./extras"] } });
  await f.put(pkg + "/extras/inside/SKILL.md", "extension");
  await f.put(".claude/plugins/installed_plugins.json", {
    plugins: { "bundle@vendor": [{ scope: "user", installPath: join(f.root, "cache") }] },
  });
  await f.put("cache/skills/plugin-demo/SKILL.md", "plugin");
  const result = await scan();
  expect(result.map((e) => [e.source, e.name, e.readOnly])).toEqual([
    ["claude", "plugin-demo", true],
    ["pi", "inside", true],
  ]);
  expect(result[0]!.reason).toContain("bundle@vendor");
  expect(result[1]!.reason).toContain("Package");
  expect((await f.run(["sync"])).code).toBe(0);
  expect(await scan()).toEqual(result);
});

test("identical unmanaged copies stay actionable and expose disabled profile flags", async () => {
  await f.put("hub/profiles/work.yaml", { name: "work", skills: { demo: flags("codex") } });
  for (const dir of ["hub/workspaces/work/skills", ".agents/skills", ".pi/agent/skills"])
    await f.put(dir + "/demo/SKILL.md", "same");
  const result = await scan();
  expect(result.map((r) => r.source)).toEqual(["agents", "pi"]);
  expect(result[0]?.reason).toContain("Shared copy");
  expect(result[1]?.reason).toContain("External copy");
  for (const item of result) expect(item.fields).toContain("Disabled in profile · pi");
  expect(await scan()).toEqual(result);
});

test("Inbox reports package differences and honors native transport, environment and local overrides", async () => {
  const mcp = { same: flags("codex", "pi"), private: flags("pi"), drift: flags("codex") };
  await f.put("hub/profiles/work.yaml", { name: "work", skills: { tools: flags("cursor") }, mcp });
  await f.put("hub/workspaces/work/mcp.yaml", {
    mcpServers: {
      same: { command: "good", type: "stdio", env: { KEY: "$KEY" } },
      private: { byHarness: { pi: { preserveHarnessSettings: true } } },
      drift: { command: "one" },
    },
  });
  await f.put(".pi/agent/mcp.json", {
    mcpServers: { same: { command: "good" }, private: { command: "mine" } },
  });
  await f.put(
    ".codex/config.toml",
    [
      "[mcp_servers.same]",
      'command="good"',
      'env_vars=["KEY"]',
      "[mcp_servers.drift]",
      'command="two"',
      'args=["--token", "literal-secret"]',
    ].join("\n"),
  );
  for (const dir of ["hub/workspaces/work/skills/tools", ".cursor/skills/tools"]) {
    await f.put(dir + "/SKILL.md", "same");
    await f.put(dir + "/bin/run", "same");
  }
  await chmod(join(f.root, ".cursor/skills/tools/bin/run"), 0o755);
  const result = await scan();
  expect(result.map((e) => e.name)).toEqual(["tools", "drift"]);
  expect(result[0]!.fields).toContain("bin/run (permissions)");
  expect(result[1]!.fields).toEqual(["command", "args"]);
  expect(result[1]!.server).toBeUndefined();
  await saveDecision(result[1]!, "local");
  expect(JSON.stringify(result) + (await f.read("hub/inbox.json"))).not.toContain("literal-secret");
});

test("source/version-bound ignores resurface even when only a nested file changes, with reversible decisions", async () => {
  await f.put(".cursor/skills/review/SKILL.md", "same");
  await f.put(".cursor/skills/review/bin/run", "one");
  const original = (await scan())[0]!;
  const files = new ChangeSet("ignore");
  const before = await f.tree();
  await files.run(() => saveDecision(original, "ignore"));
  expect(await f.tree()).toEqual(before);
  const op = await execute(files);
  expect((await scan())[0]?.decision).toBe("ignore");
  const restore = planRestore(op!);
  await execute(restore, { restore: op });
  expect(await loadDecisions()).toEqual([]);
  await saveDecision(original, "ignore");
  await f.put(".pi/agent/skills/review/SKILL.md", "pi");
  expect((await scan()).filter((r) => !r.decision).map((r) => r.source)).toEqual(["pi"]);
  await f.put(".cursor/skills/review/bin/run", "two");
  const changed = (await scan()).find((r) => r.source === "cursor")!;
  expect(changed.decision).toBeUndefined();
  expect(changed.reason).toContain("Changed since ignore");
  expect(changed.fingerprint).not.toBe(original.fingerprint);
  expect(await verifyException(changed)).toMatchObject({ fingerprint: original.fingerprint });
  await saveDecision(changed, "defer");
  await expect(verifyException(changed)).rejects.toThrow("Exception changed");
  await rm(join(f.root, ".cursor/skills/review"), { recursive: true });
  const missing = (await scan()).find((r) => r.source === "cursor")!;
  expect(missing).toMatchObject({ decision: "defer", readOnly: true });
  await saveDecision(missing, undefined);
  expect(await loadDecisions()).toEqual([]);
});

test("Inbox exceptions survive strict profile switches, sharing and explicit CLI sync until undo", async () => {
  await f.put(".agents/skills/common/SKILL.md", "common");
  await f.put(".cursor/skills/later/SKILL.md", "later");
  await f.put(".codex/config.toml", '[mcp_servers.local]\ncommand="mine"');
  for (const item of await scan()) await saveDecision(item, item.name === "later" ? "defer" : "local");
  const before = await f.tree();
  for (const args of [
    ["apply", "lab", "--external", "strict", "--shared", "import"],
    ["sync"],
    ["sync", "--apply"],
  ]) {
    const cli = await f.run(args);
    expect(cli.code).toBe(0);
  }
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("lab");
  expect((await loadProfile("lab")).skills).toEqual({});
  const after = await f.tree();
  for (const key of [".cursor", ".agents", ".codex"]) expect(after[key]).toEqual(before[key]);
  const decisions = await loadDecisions();
  expect(isProtected(decisions, "mcp", "local", "codex")).toBe(true);
  process.env.CODEX_HOME = join(f.root, "other");
  expect(isProtected(decisions, "mcp", "local", "codex")).toBe(false);
  await saveDecision(decisions.find((d) => d.name === "later")!, undefined);
  expect((await f.run(["sync"])).code).toBe(0);
  expect((await loadProfile("lab")).skills.later?.cursor).toBe(true);
});

test("an invalid decision file fails closed without rewriting the source or the exception list", async () => {
  await f.put("hub/inbox.json", { version: 100, decisions: [] });
  await mkdir(join(f.root, ".cursor/skills"), { recursive: true });
  await f.put(".cursor/skills/later/SKILL.md", "later");
  const before = await f.tree();
  for (const command of [["sync"], ["apply", "lab", "--external", "import"]]) {
    expect((await f.run(command)).code).toBe(1);
    expect(await f.tree()).toEqual(before);
  }
});

test("pi manifest globs and exclusions retain package ownership and skip editable aliases", async () => {
  const root = ".pi/agent/npm/node_modules/tools";
  await f.put(root + "/package.json", { pi: { skills: ["extras/*/SKILL.md", "!extras/skip"] } });
  for (const name of ["one", "skip"]) await f.put(root + "/extras/" + name + "/SKILL.md", name);
  await mkdir(join(f.root, ".pi/agent/skills"), { recursive: true });
  await symlink(join(f.root, root, "extras/one"), join(f.root, ".pi/agent/skills/tool"));
  const out = await scan();
  expect(out.map((entry) => [entry.name, entry.readOnly])).toEqual([["one", true]]);
  expect(out[0]?.reason).toContain("Package");
});
