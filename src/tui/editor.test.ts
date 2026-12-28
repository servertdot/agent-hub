import { afterEach, beforeEach, expect, test } from "bun:test";
import { parse } from "yaml";
import { fixture, flags } from "../fixture.ts";
import { discoverMatrix } from "../discover.ts";
import { loadProfileIfExists } from "../config.ts";
import {
  Editor,
  blockerHint,
  classifyBlockers,
  formatReviewLines,
  hasResolvableBlockers,
  projectOnlyMcpBlockers,
} from "./editor.ts";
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

async function createEditor(
  profileName: string,
  enabled: Parameters<typeof flags>[0][],
  activeProfileName?: string,
) {
  const harnesses = flags(...enabled);
  const profile = await loadProfileIfExists(profileName);
  const rows = await discoverMatrix({ profileName, targets: enabled });
  const editor = new Editor({
    rows,
    activeProfileName,
    profileName,
    profile,
    profileNames: [profileName],
    harnesses,
    dryRun: false,
  });
  editor.verbose = false;
  return editor;
}

test("active profile defaults to safe non-destructive policies in full scope and activates cleanly", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "claude", "pi", "antigravity") });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/profiles/clean.yaml", {
    name: "clean",
    skills: { demo: flags("antigravity") },
    mcp: {
      figma: flags(),
      pencil: flags(),
      "slon-test": flags("cursor", "pi"),
    },
  });
  await f.put("hub/workspaces/clean/skills/demo/SKILL.md", "demo skill");
  await f.put("hub/workspaces/clean/mcp.yaml", {
    mcpServers: {
      "slon-test": { command: "slon" },
    },
  });
  await f.put("hub/workspaces/other/skills/rex/SKILL.md", "other rex");
  await f.put("hub/state.json", { activeProfile: "work" });
  await f.put(".agents/skills/shared-one/SKILL.md", "shared skill");
  await f.put(".claude/skills/rex/SKILL.md", "local rex");
  await f.put(".cursor/mcp.json", {
    mcpServers: {
      figma: { command: "figma" },
      "slon-test": { command: "slon", env: { API_TOKEN: "secret-local-token" } },
    },
  });
  await f.put(".claude/.claude.json", {
    mcpServers: { pencil: { command: "pencil" } },
  });
  await f.put(".pi/agent/mcp.json", {
    mcpServers: {
      figma: { command: "figma" },
      "slon-test": { command: "slon", env: { API_TOKEN: "secret-local-token" } },
    },
  });

  const editor = await createEditor("clean", ["cursor", "claude", "pi", "antigravity"], "work");
  const full = await editor.review();
  expect(full.scope).toBe("full");
  expect(full.external).toBe("keep");
  expect(full.shared).toBe("keep");
  expect(full.files.blockers).toEqual([]);
  const text = full.lines.join("\n");
  expect(text).toContain("antigravity/skill/demo would-enable");
  expect(text).toContain("pi/mcp/figma would-disable");
  expect(text).toContain("Kept 2 project-only MCPs in cursor/claude");
  expect(text).not.toContain("Choose --shared");
  expect(text).not.toContain("Choose --external");
  expect(text).not.toContain("Cannot safely replace");

  // Verbose toggle reveals individual project-only and info warnings.
  const expanded = editor.toggleVerbose(full);
  expect(expanded.lines.some((line) => line.includes("Keeping project-only MCP cursor/figma"))).toBe(
    true,
  );
  expect(expanded.lines.some((line) => line.includes("client unverified"))).toBe(true);
  expect(formatReviewLines(expanded, false)).toEqual(full.lines);

  // Confirming activates clean, disables figma on pi, preserves cursor/claude MCPs and local credentials.
  await editor.confirm(full);
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("clean");
  expect(await f.read(".gemini/config/skills/demo/SKILL.md")).toBe("demo skill");
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers.figma.enabled).toBe(false);
  expect(JSON.parse(await f.read(".cursor/mcp.json")).mcpServers["slon-test"].env.API_TOKEN).toBe(
    "secret-local-token",
  );
  expect(await f.read(".claude/skills/rex/SKILL.md")).toBe("local rex");
  expect(await f.read(".agents/skills/shared-one/SKILL.md")).toBe("shared skill");
});

test("staged disable of a Cursor/Claude MCP still blocks and can be skipped with e or saved with w", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "antigravity") });
  await f.put("hub/profiles/clean.yaml", {
    name: "clean",
    skills: { demo: flags() },
    mcp: { figma: flags("cursor") },
  });
  await f.put("hub/workspaces/clean/skills/demo/SKILL.md", "demo");
  await f.put("hub/state.json", { activeProfile: "clean" });
  await f.put(".cursor/mcp.json", { mcpServers: { figma: { command: "figma" } } });

  const editor = await createEditor("clean", ["cursor", "antigravity"], "clean");
  editor.state.staged.set(cellKey("skill", "demo", "antigravity"), true);
  editor.state.staged.set(cellKey("mcp", "figma", "cursor"), false);

  const blocked = await editor.review();
  expect(blocked.scope).toBe("staged");
  expect(projectOnlyMcpBlockers(blocked)).toEqual(["figma"]);
  expect(hasResolvableBlockers(blocked)).toBe(true);
  expect(blocked.lines.join("\n")).toContain("Cannot disable globally in cursor (1): figma");
  expect(blockerHint(blocked, { canScope: true, canSave: true })).toContain("e to skip project-only MCPs");
  expect(blockerHint(blocked, { canScope: true, canSave: true })).toContain("w to save draft only");

  // Pressing e skips the project-only MCP disable for this apply without dropping demo.
  expect(editor.excludeProjectOnlyMcp(blocked)).toBe(1);
  const unblocked = await editor.review();
  expect(unblocked.files.blockers).toEqual([]);
  await editor.confirm(unblocked);
  expect(await f.read(".gemini/config/skills/demo/SKILL.md")).toBe("demo");
  expect(parse(await f.read("hub/profiles/clean.yaml")).mcp.figma.cursor).toBe(false);
});

test("first setup groups blockers concisely and f resolves all policy and project-only MCP blockers", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "claude", "pi") });
  await f.put("hub/profiles/clean.yaml", {
    name: "clean",
    mcp: {
      figma: flags(),
      pencil: flags(),
      "slon-test": flags("cursor", "pi"),
    },
  });
  await f.put("hub/workspaces/clean/mcp.yaml", {
    mcpServers: { "slon-test": { command: "slon" } },
  });
  await f.put("hub/workspaces/other/skills/rex/SKILL.md", "other rex");
  await f.put(".agents/skills/shared-one/SKILL.md", "shared skill");
  await f.put(".claude/skills/rex/SKILL.md", "local rex");
  await f.put(".cursor/mcp.json", {
    mcpServers: {
      figma: { command: "figma" },
      "slon-test": { command: "slon", env: { TOKEN: "local-secret" } },
    },
  });
  await f.put(".claude/.claude.json", {
    mcpServers: { pencil: { command: "pencil" } },
  });
  await f.put(".pi/agent/mcp.json", {
    mcpServers: {
      "slon-test": { command: "slon", env: { TOKEN: "local-secret" } },
    },
  });

  // No activeProfile yet -> requires explicit choice, shown grouped and resolvable with f.
  const editor = await createEditor("clean", ["cursor", "claude", "pi"], undefined);
  const blocked = await editor.review();
  expect(blocked.files.blockers.length).toBeGreaterThanOrEqual(6);
  const summary = classifyBlockers(blocked.files.blockers);
  expect(summary.shared).toBe(true);
  expect(summary.external).toBe(true);
  expect(summary.credentials.get("slon-test")).toEqual(["cursor", "pi"]);
  expect(summary.skillConflicts).toEqual(["rex"]);
  expect(summary.projectMcp.map((m) => m.name).sort()).toEqual(["figma", "pencil"]);
  expect(hasResolvableBlockers(blocked)).toBe(true);

  const compact = blocked.lines.join("\n");
  expect(compact).toContain("Shared skills (~/.agents/skills)");
  expect(compact).toContain("Local-only MCP credentials protected (2): slon-test (2 clients)");
  expect(compact).toContain("External skill conflict (1): rex");
  expect(compact).toContain("Cannot disable globally in cursor/claude (2)");
  expect(compact).toContain("Press f to resolve all safely");
  expect(compact).not.toContain("--external");
  expect(compact).not.toContain("--exclude");
  expect(blockerHint(blocked, { canScope: false, canSave: false })).toBe(
    "Blocked · press f to resolve safely",
  );

  // Single call to resolveSafely unblocks every policy, credential, conflict, and project-only MCP blocker.
  expect(editor.resolveSafely(blocked)).toBe(true);
  const unblocked = await editor.review();
  expect(unblocked.files.blockers).toEqual([]);
  expect(unblocked.external).toBe("keep");
  expect(unblocked.shared).toBe("keep");
});

test("staged plugin edits default to full scope and harness tab unlocks harness scope", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("claude", "antigravity") });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/state.json", { activeProfile: "work" });

  const editor = await createEditor("work", ["claude", "antigravity"], "work");
  editor.state.staged.set(cellKey("plugin", "demo@market", "claude"), true);
  expect(editor.stagedOnly()).toBeUndefined();
  expect(editor.effectiveScope()).toBe("full");

  editor.state.staged.clear();
  editor.state.harnessTab = "antigravity";
  expect(editor.availableScopes()).toEqual(["harness", "full"]);
  expect(editor.cycleScope()).toBe("harness");
  expect(editor.effectiveScope()).toBe("harness");
});

test("menu · f resolves blockers safely and w saves draft from Changes without touching clients", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "antigravity") });
  await f.put("hub/profiles/clean.yaml", { name: "clean", skills: { demo: flags() } });
  await f.put("hub/workspaces/clean/skills/demo/SKILL.md", "demo");
  await f.put(".cursor/mcp.json", { mcpServers: { figma: { command: "figma" } } });

  // No activeProfile: switching to full scope shows project-only MCP blocker; w saves draft without touching clients.
  const saveOnly = await f.run(
    ["tui", "--menu", "--profile", "clean"],
    ["col", "n 1", "a", "o", "w", "q", ""].join("\n"),
  );
  expect(saveOnly.err).toBe("");
  expect(saveOnly.code).toBe(0);
  expect(saveOnly.out).toContain("w save draft");
  expect(saveOnly.out).toContain("Saved clean (clients unchanged)");
  expect(parse(await f.read("hub/profiles/clean.yaml")).skills.demo.antigravity).toBe(true);
  expect((await f.tree())[".gemini"]).toBeUndefined();

  // Now opening full scope and pressing f resolves safely and a confirms.
  const resolved = await f.run(
    ["tui", "--menu", "--profile", "clean"],
    ["a", "f", "a", "q", ""].join("\n"),
  );
  expect(resolved.err).toBe("");
  expect(resolved.code).toBe(0);
  expect(resolved.out).toContain("f resolve safely");
  expect(resolved.out).toContain("Files verified");
  expect(await f.read(".gemini/config/skills/demo/SKILL.md")).toBe("demo");
});
