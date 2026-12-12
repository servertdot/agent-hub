import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fixture, flags } from "./fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f.clean());

test("both copies, installation and capture refuse damaged destinations without creating files", async () => {
  await f.put("hub/profiles/A.yaml", {
    name: "A",
    skills: { demo: flags("pi") },
    mcp: { demo: flags("pi") },
  });
  await f.put("hub/workspaces/A/skills/demo/SKILL.md", "test");
  await f.put("hub/workspaces/A/mcp.yaml", { mcpServers: { demo: { command: "demo" } } });
  await f.put("hub/profiles/B.yaml", "name: B\nskills: [");
  await f.put("project/local/SKILL.md", "skill");
  await f.put("project/m.json", { command: "mock" });
  const before = await f.tree();
  for (const args of [
    ...["skill", "mcp"].map((k) => [k, "copy", "demo", "--from", "A", "--to", "B"]),
    ["skill", "install", "local", "--profile", "B"],
    ["mcp", "install", "m.json", "--name", "local", "--profile", "B"],
    ["profile", "save", "B"],
  ]) {
    const r = await f.run(args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("B.yaml");
    expect(await f.tree()).toEqual(before);
  }
});

test("profile names, schema, target identity and symlink parents are checked before installation", async () => {
  await f.put("project/local/SKILL.md", "skill");
  await f.put("hub/profiles/wrong.yaml", { name: "other" });
  await f.put("hub/profiles/future.yml", { name: "future", version: 99 });
  await mkdir(join(f.root, "hub/workspaces"));
  await symlink(f.cwd, join(f.root, "hub/workspaces/link"));
  const before = await f.tree();
  for (const target of ["wrong", "future", "link", "../outside", "..", "a/b", "__proto__"]) {
    expect((await f.run(["skill", "install", "local", "--profile", target])).code).not.toBe(0);
    expect(await f.tree()).toEqual(before);
  }
});

test("MCP import rejects the whole batch including invalid last entries and hides values", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  for (const bad of [
    {},
    { command: " " },
    { url: "file:///etc" },
    { command: "a", url: "http://localhost" },
    { serverUrl: "https://localhost", type: "sse" },
    { type: "rpc", command: "x" },
    { command: "x", env: { A: ["SECRET_MARKER"] } },
  ]) {
    await f.put("project/m.json", { mcpServers: { good: { command: "a" }, bad } });
    const before = await f.tree();
    const r = await f.run(["mcp", "install", "m.json", "--profile", "work", "--apply"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("bad");
    expect(r.err + r.out).not.toContain("SECRET_MARKER");
    expect(await f.tree()).toEqual(before);
  }
});

test("read-only CLI and dry-run menu never initialize an empty HOME", async () => {
  await f.put("project/m.json", { command: "example" });
  await f.put("project/local/SKILL.md", "skill");
  const before = await f.tree();
  for (const args of [
    ["status"],
    ["discover"],
    ["skill", "list"],
    ["mcp", "list"],
    ["init", "--dry-run"],
    ["sync", "--profile", "x", "--dry-run"],
    ["migrate", "--dry-run"],
    ["profile", "save", "x", "--dry-run"],
    ["skill", "install", "local", "--profile", "x", "--apply", "--dry-run"],
    ["mcp", "install", "m.json", "--name", "x", "--profile", "x", "--apply", "--dry-run"],
    ["tui", "--menu", "--dry-run"],
  ]) {
    const r = await f.run(args, "w\np new demo\n4\nn 6\nw\na\na\nq\n");
    expect(r.code).toBe(0);
    expect(await f.tree()).toEqual(before);
  }
}, 15000);

test("previewing edits over an existing profile preserves packages, links, MCP, state and history", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/work.yaml", {
    name: "work",
    skills: { demo: flags("pi") },
    mcp: { demo: flags("pi") },
  });
  await f.put("hub/profiles/other.yaml", { name: "other" });
  await f.put("hub/workspaces/work/skills/demo/SKILL.md", "demo");
  await f.put("hub/workspaces/work/mcp.yaml", { mcpServers: { demo: { command: "example" } } });
  expect((await f.run(["apply", "work"])).code).toBe(0);
  await f.put(".pi/agent/skills/incoming/SKILL.md", "external");
  const before = await f.tree();
  for (const args of [
    ["skill", "copy", "--all", "--to", "other"],
    ["mcp", "copy", "--all", "--to", "other"],
    ["skill", "remove", "demo"],
    ["mcp", "remove", "demo"],
    ["sync", "--apply"],
    ["watch", "--apply"],
    ["history", "--keep", "0"],
    ["rollback"],
    ["profile", "seed-lab", "--from", "work"],
    ["import-mcp"],
    ["scrub-catalog"],
    ["scrub-harnesses", "--write"],
    ["tui", "--menu", "--profile", "work"],
  ]) {
    const result = await f.run(
      [...args, "--dry-run"],
      "C other\n2\nC other\np new draft\n4\nn 6\nw\na\nk\na\nq\n",
    );
    if (result.code) throw new Error(args.join(" ") + " " + result.err + result.out);
    if (args[0] === "tui") expect(result.out).toContain("Simulated 1 from draft");
    expect(await f.tree()).toEqual(before);
  }
}, 15000);
