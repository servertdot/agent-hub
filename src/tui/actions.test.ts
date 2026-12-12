import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import { fixture, flags } from "../fixture.ts";
import { readTomlMcpServers } from "../adapters/toml-mcp.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("claude", "codex", "pi") });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/state.json", { activeProfile: "work" });
});
afterEach(async () => f.clean());

async function menu(lines: string[], dry = false) {
  const result = await f.run(
    ["tui", "--menu", "--profile", "work", ...(dry ? ["--dry-run"] : [])],
    [...lines, "q", ""].join("\n"),
  );
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  return result.out;
}

test("menu · one MCP from a batch to two clients, cancel and dry-run stay write-free", async () => {
  await f.put("project/servers.json", {
    mcpServers: {
      one: { command: "a" },
      two: { command: "b", env: { DEMO_VAR: "$DEMO_VAR" } },
      three: { command: "c", env: { TOKEN: "do-not-display" } },
    },
  });
  await f.put(".claude/.claude.json", { mcpServers: { other: { command: "other" } } });
  const before = await f.tree();
  const path = ["+", "m", "servers.json", "row 2", "space", "2", "a"];
  const out = await menu([...path, "q"]);
  expect(out).toContain("Missing variables · DEMO_VAR");
  expect(out).not.toContain("do-not-display");
  expect(out).toContain("pi/mcp/two would-enable");
  expect(out).not.toContain("claude/mcp/two would-enable");
  expect(await f.tree()).toEqual(before);
  expect(await menu([...path, "a"], true)).toContain("Dry-run · no files changed");
  expect(await f.tree()).toEqual(before);
  expect(await menu([...path, "a"])).toContain("Files verified");
  expect((await f.tree())[".claude"]).toEqual(before[".claude"]);
  expect(Object.keys(readTomlMcpServers(await f.read(".codex/config.toml")))).toEqual(["two"]);
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers).toEqual({ two: { command: "b" } });
  expect(parse(await f.read("hub/profiles/work.yaml")).mcp).toEqual({ two: flags("codex", "pi") });
});

test("menu · save skill without applying, then compare profiles and transfer only marked differences", async () => {
  await f.put("project/tools/SKILL.md", "---\ndescription: Local tools\n---\n");
  await f.put("project/tools/bin/do", "nested");
  const out = await menu(["actions", "+", "s", "tools", "w", "a", "N", "copy", "a"]);
  expect(out).toContain("Local tools");
  expect(await f.read("hub/workspaces/copy/skills/tools/bin/do")).toBe("nested");
  expect((await f.tree())[".codex"]).toBeUndefined();
  await f.put("hub/workspaces/copy/skills/tools/bin/do", "different");
  for (const name of ["work", "copy"])
    await f.put("hub/workspaces/" + name + "/mcp.yaml", {
      mcpServers: { api: { command: name + "-secret-value" } },
    });
  const compare = await menu(["P", "", "space", "", "a"]);
  expect(compare).toContain("bin/do");
  expect(compare).toContain("mcp/api · command");
  expect(compare).not.toContain("-secret-value");
  expect(await f.read("hub/workspaces/copy/skills/tools/bin/do")).toBe("nested");
  expect(parse(await f.read("hub/workspaces/copy/mcp.yaml")).mcpServers.api.command).toBe(
    "copy-secret-value",
  );
});

test("menu · deferred and local resources survive profile switch and previous, undo decisions", async () => {
  await f.put("hub/profiles/other.yaml", { name: "other" });
  await f.put(".pi/agent/skills/demo/SKILL.md", "external");
  await f.put(".codex/config.toml", '[mcp_servers.demo]\ncommand = "external"\n');
  const out = await menu(["I", "d", "a", "I", "l", "a", "p other", "a", "a", "B", "a"]);
  expect(out).toContain("Return to saved work");
  expect(out).toContain("Inbox exception");
  expect(JSON.parse(await f.read("hub/state.json"))).toMatchObject({
    activeProfile: "work",
    previousProfile: "other",
  });
  expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("external");
  expect(await f.read(".codex/config.toml")).not.toContain("enabled");
  const restore = await menu(["I", "x", "u", "a", "I", "q"]);
  expect(restore).toContain("Inbox · 1 → work");
});

test("menu · ignore by version, select conflict source, rename and keep the original", async () => {
  await f.put(".pi/agent/skills/demo/SKILL.md", "same");
  await f.put("hub/workspaces/work/skills/demo/SKILL.md", "same");
  await f.put(".pi/agent/skills/demo/script", "one");
  await f.put("hub/workspaces/work/skills/demo/script", "current");
  expect(await menu(["I", "i", "a", "I", "q"])).toContain("Inbox · 0");
  await f.put(".pi/agent/skills/demo/script", "two");
  const out = await menu(["I", "", "n", "alternate", "a", "a"]);
  expect(out).toContain("Changed since ignore");
  expect(out).toContain("script (content)");
  expect(await f.read("hub/workspaces/work/skills/demo/script")).toBe("current");
  expect(await f.read(".pi/agent/skills/demo/script")).toBe("two");
  expect(await f.read(".pi/agent/skills/alternate/script")).toBe("two");
});

test("menu · Codex is source, groups persist, three visible of fifty, retry is empty", async () => {
  for (let i = 0; i < 50; i++) {
    await f.put(".codex/skills/item-" + String(i).padStart(2, "0") + "/SKILL.md", "package " + i);
  }
  await f.put(".omp/agent/skills/item-01/SKILL.md", "disabled");
  const source = await f.tree(join(f.root, ".codex"));
  await menu(["b", "n", "main", "2", "4", "w", "a"]);
  expect(parse(await f.read("hub/config.yaml")).groups).toEqual({ main: ["claude", "pi"] });
  const selection = ["v 2", "v 3", "v 4", "v 50", "/item-0", "S", "s", "s", "g", ""];
  const out = await menu([...selection, "a"]);
  expect(out).toContain("Align 3 · codex → claude, pi");
  expect(out).toContain("Files verified");
  expect(await f.tree(join(f.root, ".codex"))).toEqual(source);
  expect(await f.read(".omp/agent/skills/item-01/SKILL.md")).toBe("disabled");
  for (const dir of [".claude/skills", ".pi/agent/skills"]) {
    expect(Object.keys(await f.tree(join(f.root, dir))).sort()).toEqual([
      "item-01",
      "item-02",
      "item-03",
    ]);
    expect(await f.read(dir + "/item-02/SKILL.md")).toBe("package 2");
  }
  const before = await f.tree();
  const repeat = await menu([...selection, "a"]);
  expect(repeat).toContain("No changes");
  expect(await f.tree()).toEqual(before);
}, 15000);

test("menu · bulk MCP only adds missing items unless replace, removal and exceptions are enabled separately", async () => {
  const codex = '[mcp_servers.api]\ncommand = "chosen"\n[mcp_servers.fresh]\ncommand = "new"\n';
  await f.put(".codex/config.toml", codex);
  await f.put(".pi/agent/mcp.json", {
    mcpServers: { api: { command: "local" }, extra: { command: "extra" } },
  });
  const pi = async () => JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers;
  const align = ["2", "S", "s", "s", "t", "4"];
  const out = await menu([...align, "f", "S", "", "a"]);
  expect(out).toContain("pi different command");
  expect((await pi()).fresh.command).toBe("new");
  expect((await pi()).api.command).toBe("local");
  expect((await pi()).extra.enabled).toBeUndefined();
  await menu(["I", "row 2", "l", "a"]);
  const kept = await menu([...align, "r", "d", "", "a"]);
  expect(kept).toContain("Kept pi/mcp/api");
  expect((await pi()).api.command).toBe("local");
  expect((await pi()).extra.enabled).toBe(false);
  await menu([...align, "r", "x", "", "a"]);
  expect((await pi()).api.command).toBe("chosen");
  expect(await f.read(".codex/config.toml")).toBe(codex);
});

test("menu · simulated projections resolve through staged workspace copies with no duplicate Inbox import", async () => {
  await f.put(".codex/skills/demo/SKILL.md", "demo");
  const before = await f.tree();
  const out = await menu(["I", "", "4", "a", "a", "I", "q", "S", "", "q"], true);
  expect(out).toContain("demo  0/0  1/1  1/1");
  expect(out).toContain("Inbox · 0");
  expect(out.slice(out.lastIndexOf("Changes · Align"))).not.toContain("would-enable");
  expect(await f.tree()).toEqual(before);
});

test("menu · keeping a different live MCP protects it while installing on an empty client", async () => {
  await f.put("project/file.yaml", { mcpServers: { demo: { command: "incoming" } } });
  await f.put(".pi/agent/mcp.json", { mcpServers: { demo: { command: "keep" } } });
  const out = await menu(["+", "m", "file.yaml", "2", "k", "a", "a"]);
  expect(out).toContain("Keep local · pi/mcp/demo");
  expect(readTomlMcpServers(await f.read(".codex/config.toml")).demo?.command).toBe("incoming");
  expect((await f.run(["apply", "work", "--external", "strict"])).code).toBe(0);
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers.demo).toEqual({ command: "keep" });
});

test("menu · groups with the same enabled members remain reachable and edits retain disabled members", async () => {
  const groups = { alpha: ["claude", "antigravity"], beta: ["claude"], gamma: ["pi"] };
  await f.put("hub/config.yaml", { harnesses: flags("claude", "codex", "pi"), groups });
  const out = await menu(["S", "g", "g", "g", "q", "b", "", "3", "w", "a"]);
  expect(out).toContain("Group · gamma");
  expect(out).toContain("saved profile   →   pi");
  expect(parse(await f.read("hub/config.yaml")).groups).toEqual({
    ...groups,
    alpha: ["claude", "codex", "antigravity"],
  });
});

test("menu · exceptions can be undone after the local or ignored package changes", async () => {
  const path = ".pi/agent/skills/demo/SKILL.md";
  await f.put(path, "initial");
  for (const key of ["l", "i", "d"]) {
    await menu(["I", key, "a"]);
    await f.put(path, "changed after " + key);
    const out = await menu(["I", "x", "u", "a", "I", "q"]);
    expect(out).toContain("Exceptions · 1");
    expect(out).toContain("Undo exception");
    expect(JSON.parse(await f.read("hub/inbox.json")).decisions).toEqual([]);
    expect(await f.read(path)).toBe("changed after " + key);
  }
});

test("menu · shared move requires apply, undoing its exception offers the matching copy again", async () => {
  await f.put(".agents/skills/common/SKILL.md", "shared");
  const saved = await menu(["I", "", "m", "w", "a"]);
  expect(saved).toContain("Move requires apply");
  expect(await f.read(".agents/skills/common/SKILL.md")).toBe("shared");
  expect(await f.read("hub/workspaces/work/skills/common/SKILL.md")).toBe("shared");
  expect((await f.tree())[".codex"]).toBeUndefined();
  const review = await menu(["I", "x", "u", "a", "I", "", "m", "a", "a"]);
  expect(review).toContain("Inbox · 1 → work");
  expect(review).toContain("Move out of shared skills");
  expect(await f.tree(join(f.root, ".agents/skills"))).toEqual({});
  expect(await f.read(".codex/skills/common/SKILL.md")).toBe("shared");
  expect(await f.read(".pi/agent/skills/common/SKILL.md")).toBe("shared");
});

test("menu · alignment explains unsupported transports and still projects compatible cells", async () => {
  const stream = { url: "https://example.org/stream", type: "sse" };
  await f.put(".pi/agent/mcp.json", { mcpServers: { stream, other: { command: "serve" } } });
  const out = await menu(["2", "S", "s", "s", "s", "f", "S", "", "a"]);
  expect(out).toContain("codex unsupported SSE");
  expect(out).toContain("Kept codex/mcp/stream");
  expect(out).toContain("Files verified");
  expect(Object.keys(readTomlMcpServers(await f.read(".codex/config.toml")))).toEqual(["other"]);
  expect(JSON.parse(await f.read(".claude/.claude.json")).mcpServers.stream).toMatchObject(stream);
  expect(parse(await f.read("hub/profiles/work.yaml")).mcp.stream).toEqual(flags("claude"));
});
