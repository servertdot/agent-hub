import { afterEach, beforeEach, expect, test } from "bun:test";
import { fixture, flags } from "../fixture.ts";
import { discoverMatrix } from "../discover.ts";
import { loadProfileIfExists } from "../config.ts";
import { Editor, formatReviewLines, projectOnlyMcpBlockers } from "./editor.ts";
import { cellKey } from "./model.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let savedEnv: Record<string, string | undefined>;
const envKeys = [
  "HOME",
  "AGENT_HUB_DIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
] as const;

beforeEach(async () => {
  f = await fixture();
  savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) process.env[k] = f.env[k];
});
afterEach(async () => {
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await f.clean();
});

async function createEditor(profileName: string, enabled: Parameters<typeof flags>[0][]) {
  const harnesses = flags(...enabled);
  const profile = await loadProfileIfExists(profileName);
  const rows = await discoverMatrix({ profileName, targets: enabled });
  const editor = new Editor({
    rows,
    activeProfileName: profileName,
    profileName,
    profile,
    profileNames: [profileName],
    harnesses,
    dryRun: false,
  });
  editor.verbose = false;
  return editor;
}

test("review defaults to staged scope and avoids unrelated MCP and shared blockers", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "claude", "antigravity") });
  await f.put("hub/profiles/clean.yaml", {
    name: "clean",
    skills: { demo: flags() },
  });
  await f.put("hub/state.json", { activeProfile: "clean" });
  await f.put("hub/workspaces/clean/skills/demo/SKILL.md", "demo skill");
  await f.put(".agents/skills/shared-one/SKILL.md", "shared skill");
  await f.put(".cursor/mcp.json", {
    mcpServers: { figma: { command: "figma" } },
  });
  await f.put(".claude/.claude.json", {
    mcpServers: { pencil: { command: "pencil" } },
  });

  const editor = await createEditor("clean", ["cursor", "claude", "antigravity"]);
  editor.state.staged.set(cellKey("skill", "demo", "antigravity"), true);

  const staged = await editor.review();
  expect(staged.scope).toBe("staged");
  expect(staged.files.blockers).toEqual([]);
  expect(staged.lines.join("\n")).toContain("antigravity/skill/demo would-enable");
  expect(staged.lines.join("\n")).not.toContain("Cannot disable globally");
  expect(staged.lines.join("\n")).not.toContain("Choose --shared");

  // Confirming staged scope enables only antigravity/skill/demo.
  await editor.confirm(staged);
  expect(await f.read(".gemini/config/skills/demo/SKILL.md")).toBe("demo skill");
  expect(editor.state.staged.size).toBe(0);

  // Full scope surfaces shared, external and project-only MCP blockers first, and e excludes only the MCP ones.
  const full = await editor.review();
  expect(full.scope).toBe("full");
  expect(full.files.blockers.length).toBe(4);
  const firstBlocker = full.lines.findIndex((line) => line.startsWith("! "));
  const firstAction = full.lines.findIndex((line) => line.startsWith("skipped"));
  expect(firstBlocker).toBeGreaterThan(0);
  expect(firstBlocker).toBeLessThan(firstAction);
  expect(projectOnlyMcpBlockers(full)).toEqual(["figma", "pencil"]);

  // Noisy client-unverified warnings are collapsed until verbose is toggled on.
  expect(full.lines.some((line) => line.includes("info warning"))).toBe(true);
  expect(full.lines.some((line) => line.includes("client unverified"))).toBe(false);
  const expanded = editor.toggleVerbose(full);
  expect(expanded.lines.some((line) => line.includes("client unverified"))).toBe(true);
  expect(expanded.lines.some((line) => line.includes("info warning"))).toBe(false);
  expect(formatReviewLines(expanded, false)).toEqual(full.lines);

  expect(editor.excludeProjectOnlyMcp(full)).toBe(2);
  editor.shared = "keep";
  editor.external = "keep";
  const unblocked = await editor.review();
  expect(unblocked.files.blockers).toEqual([]);
  expect(unblocked.shared).toBe("keep");
  expect(unblocked.external).toBe("keep");
});

test("staged plugin edits default to full scope and harness tab unlocks harness scope", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("claude", "antigravity") });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/state.json", { activeProfile: "work" });

  const editor = await createEditor("work", ["claude", "antigravity"]);
  editor.state.staged.set(cellKey("plugin", "demo@market", "claude"), true);
  expect(editor.stagedOnly()).toBeUndefined();
  expect(editor.effectiveScope()).toBe("full");

  editor.state.staged.clear();
  editor.state.harnessTab = "antigravity";
  expect(editor.availableScopes()).toEqual(["harness", "full"]);
  expect(editor.cycleScope()).toBe("harness");
  expect(editor.effectiveScope()).toBe("harness");
});

test("menu · o switches between staged and full scope and e skips project-only MCP blockers", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "antigravity") });
  await f.put("hub/profiles/clean.yaml", { name: "clean", skills: { demo: flags() } });
  await f.put("hub/state.json", { activeProfile: "clean" });
  await f.put("hub/workspaces/clean/skills/demo/SKILL.md", "demo");
  await f.put(".cursor/mcp.json", { mcpServers: { figma: { command: "figma" } } });

  const result = await f.run(
    ["tui", "--menu", "--profile", "clean"],
    ["col", "n 1", "a", "o", "e", "a", "q", ""].join("\n"),
  );
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  expect(result.out).toContain("scope: staged");
  expect(result.out).toContain("scope: full");
  expect(result.out).toContain("e skip MCP");
  expect(result.out).toContain("Files verified");
  expect(await f.read(".gemini/config/skills/demo/SKILL.md")).toBe("demo");
});
