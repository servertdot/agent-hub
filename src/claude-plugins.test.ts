import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyClaudePlugins, listClaudePlugins, listClaudePluginSkills } from "./claude-plugins.ts";
import { discoverMatrix } from "./discover.ts";
import { applyProfile } from "./apply.ts";

describe("Claude user plugins", () => {
  let dir: string;
  let oldConfig: string | undefined;
  let oldHub: string | undefined;
  let oldHome: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-hub-plugins-"));
    oldConfig = process.env.CLAUDE_CONFIG_DIR;
    oldHub = process.env.AGENT_HUB_DIR;
    oldHome = process.env.HOME;
    process.env.HOME = dir;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
    process.env.AGENT_HUB_DIR = join(dir, "hub");
    await mkdir(join(dir, "claude", "plugins"), { recursive: true });
    await writeFile(join(dir, "claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
      "demo@market": [{ scope: "user", installPath: "/cache/demo" }],
      "project@market": [{ scope: "project", projectPath: "/project" }],
    } }));
    await writeFile(join(dir, "claude", "settings.json"), JSON.stringify({ theme: "dark", enabledPlugins: { "demo@market": true } }));
  });
  afterEach(async () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldConfig;
    if (oldHub === undefined) delete process.env.AGENT_HUB_DIR; else process.env.AGENT_HUB_DIR = oldHub;
    await rm(dir, { recursive: true, force: true });
  });
  test("discovers user installations and switches workspaces without uninstalling", async () => {
    expect([...await listClaudePlugins()]).toEqual([["demo@market", true]]);
    const profile = { name: "empty", skills: {}, mcp: {} };
    const preview = await applyProfile({ profile, dryRun: true, harness: "claude", skipWorkspacePrep: true });
    expect(preview.some((r) => r.kind === "plugin" && r.action === "would-disable")).toBe(true);
    expect((await listClaudePlugins()).get("demo@market")).toBe(true);
    await applyProfile({ profile, harness: "claude", skipWorkspacePrep: true });
    const settings = JSON.parse(await readFile(join(dir, "claude", "settings.json"), "utf8"));
    expect(settings).toEqual({ theme: "dark", enabledPlugins: { "demo@market": false } });
    await applyProfile({ profile: { ...profile, name: "review", plugins: { "demo@market": { claude: true } } }, harness: "claude", skipWorkspacePrep: true });
    expect((await listClaudePlugins()).get("demo@market")).toBe(true);
    expect(JSON.parse(await readFile(join(dir, "claude", "plugins", "installed_plugins.json"), "utf8")).plugins["demo@market"]).toHaveLength(1);
  });
  test("discovers default and manifest skills with plugin identity", async () => {
    const root = join(dir, "plugin");
    for (const path of ["skills/tdd", "extras/check", ".claude-plugin"]) await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, "skills/tdd/SKILL.md"), "---\nname: tdd\ndescription: test\n---\n");
    await writeFile(join(root, "extras/check/SKILL.md"), "---\nname: check\ndescription: test\n---\n");
    await writeFile(join(root, ".claude-plugin/plugin.json"), JSON.stringify({ skills: ["./extras", "./skills/tdd", "../outside"] }));
    await writeFile(join(dir, "claude/plugins/installed_plugins.json"), JSON.stringify({ plugins: { "demo@market": [{ scope: "user", installPath: root }] } }));
    expect((await listClaudePluginSkills()).map((s) => s.name)).toEqual(["check", "tdd"]);
    const rows = await discoverMatrix({ withCosts: false });
    const skill = rows.find((r) => r.name === "tdd" && r.plugin === "demo@market");
    expect(skill?.flags).toEqual({ claude: true });
  });
  test("reports missing plugins and refuses malformed settings", async () => {
    const result = await applyClaudePlugins({ "missing@market": { claude: true } }, false);
    expect(result.find((r) => r.name === "missing@market")?.status).toBe("skipped");
    await writeFile(join(dir, "claude", "settings.json"), "{broken");
    await expect(applyClaudePlugins({}, false)).rejects.toThrow("Cannot read");
  });
});
