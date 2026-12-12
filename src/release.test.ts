import { beforeEach, afterEach, expect, test } from "bun:test";
import { mkdir, realpath, readlink, symlink } from "node:fs/promises";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { fixture, flags, switchFixture } from "./fixture.ts";
import { readTomlMcpServers } from "./adapters/toml-mcp.ts";
import { jsonc } from "./mcp-input.ts";
import { cursorDisabledFile } from "./adapters/json-mcp.ts";

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => f.clean());
async function ok(...args: string[]) {
  const result = await f.run(args);
  if (result.code !== 0) throw new Error(result.out + result.err);
  return result.out;
}

test("native MCP aliases and multi-server batches are normalized for Codex", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put(
    "project/a.jsonc",
    '{// comment\n"mcpServers":{"a":{"serverUrl":"http://localhost:1234/mcp"},},}',
  );
  await ok("mcp", "install", "a.jsonc", "--profile", "p", "--apply");
  await f.put(
    "project/b.toml",
    '[mcp_servers.b]\ncommand="bun"\nenv_vars=["VAR"]\n[mcp_servers.c]\nurl="https://example.test"\nhttp_headers={ "X-Team"="dev" }',
  );
  await ok("mcp", "install", "b.toml", "--profile", "p", "--apply");
  const config = readTomlMcpServers(await f.read(".codex/config.toml"));
  expect(config.a?.url).toBe("http://localhost:1234/mcp");
  expect(config.b?.env_vars).toEqual(["VAR"]);
  expect(config.c?.http_headers).toEqual({ "X-Team": "dev" });
  expect(parse(await f.read("hub/workspaces/p/mcp.yaml")).mcpServers.b.env).toEqual({ VAR: "$VAR" });
  const before = await f.tree();
  await f.put("project/dupe.yaml", "mcpServers:\n  fresh: {command: new}\n  a: {command: already-owned}\n");
  const conflict = await f.run(["mcp", "install", "dupe.yaml", "--profile", "p"]);
  expect(conflict.code).not.toBe(0);
  expect((await f.tree()).hub).toEqual(before.hub);
});

test("profile save restores different MCP commands and flags without overwriting client options or comments", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "codex") });
  await f.put(
    ".cursor/mcp.json",
    '{\n// keep this\n"mcpServers": { "docs": {"command":"cursor-local","timeout":9} } }',
  );
  await f.put(
    ".codex/config.toml",
    '# preserve\n[mcp_servers.docs]\ncommand="codex-local"\nenabled=false\nstartup_timeout_sec=17\n',
  );
  await f.put("hub/profiles/lab.yaml", { name: "lab", mcp: { docs: flags("cursor", "codex") } });
  await f.put("hub/workspaces/lab/mcp.yaml", { mcpServers: { docs: { command: "lab-only" } } });
  await ok("profile", "save", "work");
  const byHarness = parse(await f.read("hub/workspaces/work/mcp.yaml")).mcpServers.docs.byHarness;
  expect(byHarness.cursor.command).toBe("cursor-local");
  expect(byHarness.codex.command).toBe("codex-local");
  await ok("apply", "work");
  await ok("apply", "lab");
  expect(await f.read(".codex/config.toml")).toContain("lab-only");
  await ok("apply", "work");
  const json = await f.read(".cursor/mcp.json");
  expect(json).toContain("// keep this");
  expect(jsonc(json, "")).toEqual({ mcpServers: { docs: { command: "cursor-local", timeout: 9 } } });
  expect(readTomlMcpServers(await f.read(".codex/config.toml")).docs).toMatchObject({
    command: "codex-local",
    enabled: false,
    startup_timeout_sec: 17,
  });
  expect(await ok("diff", "work")).toContain("(no changes)");
});

test("local credentials mask the catalog and cannot be replaced silently", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put(".pi/agent/mcp.json", {
    mcpServers: { docs: { command: "one", env: { TOKEN: "SECRET_MARKER" } } },
  });
  await f.put("hub/catalog/mcp.yaml", { mcpServers: { docs: { command: "other" } } });
  await f.put("hub/profiles/lab.yaml", { name: "lab", mcp: { docs: flags("pi") } });
  await ok("profile", "save", "work");
  expect(await f.read("hub/workspaces/work/mcp.yaml")).not.toContain("SECRET_MARKER");
  expect(await ok("apply", "work")).toContain("local only");
  const before = await f.tree();
  const result = await f.run(["apply", "lab"]);
  expect(result.code).toBe(2);
  expect(result.out + result.err).not.toContain("SECRET_MARKER");
  expect(await f.tree()).toEqual(before);
  await ok("apply", "lab", "--external", "keep");
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers.docs.command).toBe("one");
});

test("disabled clients, other harnesses and shared locations survive a scoped projection", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/lab.yaml", { name: "lab" });
  await f.put(".cursor/skills/incoming/SKILL.md", "unchanged");
  await f.put(".agents/skills/global/SKILL.md", "shared");
  await f.put("hub/state.json", { activeProfile: "work" });
  const before = await f.tree();
  for (const name of ["cursor", "wrong"]) {
    expect((await f.run(["apply", "lab", "--harness", name])).code).not.toBe(0);
    expect(await f.tree()).toEqual(before);
  }
  await ok("apply", "lab", "--harness", "codex");
  expect(await f.tree()).toEqual(before);
  await f.put("hub/config.yaml", { harnesses: flags("codex", "cursor") });
  await ok("apply", "lab", "--harness", "codex", "--external", "import");
  expect((await f.tree())[".cursor"]).toEqual(before[".cursor"]);
  expect((await f.tree())[".agents"]).toEqual(before[".agents"]);
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("work");
  expect((await f.run(["apply", "lab"])).code).toBe(2);
  await ok("apply", "lab", "--external", "strict", "--shared", "keep");
  expect(await f.read("hub/workspaces/lab/skills/incoming/SKILL.md")).toBe("unchanged");
  expect((await f.tree())[".agents"]).toEqual(before[".agents"]);
  expect(parse(await f.read("hub/profiles/lab.yaml")).skills.incoming).toEqual(flags());
});

test("all plans include missing packages and skillRoots, and no mandatory failure can activate a profile", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex"), catalog: { skillRoots: ["~/extra"] } });
  await f.put("extra/folder/SKILL.md", "---\nname: public-name\n---\n");
  await f.put("hub/profiles/work.yaml", {
    name: "work",
    skills: { folder: flags("codex"), missing: flags("codex") },
    mcp: { unknown: flags("codex") },
  });
  await f.put("hub/state.json", { activeProfile: "work" });
  const before = await f.tree();
  const discovery = await ok("discover");
  expect(discovery).toContain("public-name");
  expect(discovery).toContain("missing package");
  const diff = await f.run(["diff", "work"]);
  expect(diff.out).toBe((await f.run(["apply", "work", "--dry-run"])).out);
  expect(diff.out).toContain("workspace/skill/folder");
  expect(diff.out).not.toContain("pi/skill");
  expect((await f.run(["apply", "work"])).code).toBe(2);
  expect(await f.tree()).toEqual(before);
  await ok("apply", "work", "--exclude", "skill/missing,mcp/unknown");
  expect(await f.read(".codex/skills/folder/SKILL.md")).toContain("public-name");
});

test("project flags, user approval boundary and native OMP disabledServers survive an on/off/on cycle", async () => {
  const ids = flags("cursor", "claude", "omp");
  await f.put("hub/config.yaml", { harnesses: ids });
  await f.put("hub/profiles/on.yaml", { name: "on", mcp: { demo: ids } });
  await f.put("hub/workspaces/on/mcp.yaml", { mcpServers: { demo: { url: "http://localhost:8000/mcp" } } });
  await f.put("hub/profiles/off.yaml", { name: "off" });
  await f.put(".omp/agent/mcp.json", { disabledServers: ["other"], custom: "keep" });
  await f.put(".claude/.claude.json", { projects: { "/unrelated": { disabledMcpServers: ["demo"] } } });
  const project = await realpath(f.cwd);
  const cursor = ".cursor/projects/" + cursorDisabledFile(project).split("/projects/")[1];
  await f.put(cursor, ["other"]);
  await ok("apply", "on", "--project", f.cwd);
  const before = await f.tree();
  const noProject = await f.run(["apply", "off"]);
  expect(noProject.code).toBe(2);
  expect(noProject.out).toContain("--project");
  expect(await f.tree()).toEqual(before);
  expect(await ok("apply", "off", "--project", f.cwd)).toContain("IDE mismatch");
  expect(await ok("diff", "off", "--project", f.cwd)).toContain("IDE mismatch");
  expect(JSON.parse(await f.read(".claude/.claude.json")).projects[project].disabledMcpServers).toEqual([
    "demo",
  ]);
  expect(JSON.parse(await f.read(cursor))).toEqual(["other", "demo"]);
  expect(JSON.parse(await f.read(".omp/agent/mcp.json")).disabledServers).toEqual(["other", "demo"]);
  await ok("apply", "on");
  expect(JSON.parse(await f.read(cursor))).toEqual(["other", "demo"]);
  await ok("apply", "on", "--project", f.cwd);
  expect(JSON.parse(await f.read(cursor))).toEqual(["other"]);
  expect(
    JSON.parse(await f.read(".claude/.claude.json")).projects["/unrelated"].disabledMcpServers,
  ).toEqual(["demo"]);
  expect(JSON.parse(await f.read(".omp/agent/mcp.json")).disabledServers).toEqual(["other"]);
  expect((await f.tree())[".cursor"]).not.toHaveProperty("mcp-approvals.json");
});

test("menu preview matches CLI, draft copying honors selected clients, filtered d leaves other rows", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi", "codex") });
  await f.put("hub/profiles/A.yaml", {
    name: "A",
    mcp: { docs: flags("pi", "codex"), tasks: flags("pi") },
  });
  await f.put("hub/profiles/B.yaml", { name: "B" });
  await f.put("hub/workspaces/A/mcp.yaml", {
    mcpServers: { docs: { command: "docs" }, tasks: { command: "tasks" } },
  });
  const args = ["tui", "--profile", "A", "--menu"];
  const before = await f.tree();
  const menu = await f.run(args, "a\nq\nq\n");
  expect(menu.out).toContain((await ok("diff", "A")).trim());
  expect(await f.tree()).toEqual(before);
  const result = await f.run(args, "2\n/doc\nd\nC B\nw\nq\n");
  expect(result.out).toContain("Copied 1 from draft");
  expect(parse(await f.read("hub/profiles/A.yaml")).mcp.tasks).toEqual(flags("pi"));
  expect(parse(await f.read("hub/profiles/B.yaml")).mcp).toEqual({ docs: flags() });
});

test("scoped installs validate only selected clients and removal preserves shared packages", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("claude", "codex") });
  await f.put("project/s.json", { mcpServers: { demo: { type: "sse", url: "http://localhost/sse" } } });
  await f.put("project/pkg/SKILL.md", "demo");
  const before = await f.tree();
  for (const id of ["codex", "pi", "typo"]) {
    expect((await f.run(["mcp", "install", "s.json", "--profile", "p", "--harness", id])).code).not.toBe(0);
    expect(await f.tree()).toEqual(before);
  }
  const args = ["--profile", "p", "--harness", "claude", "--apply"];
  await ok("mcp", "install", "s.json", ...args);
  await ok("skill", "install", "pkg", ...args);
  const profile = parse(await f.read("hub/profiles/p.yaml"));
  expect(profile.mcp.demo).toEqual(flags("claude"));
  expect(profile.skills.pkg).toEqual(flags("claude"));
  expect(await f.tree()).not.toHaveProperty(".codex");
  await ok("skill", "remove", "pkg", ...args);
  expect(await f.read("hub/workspaces/p/skills/pkg/SKILL.md")).toBe("demo");
  expect(parse(await f.read("hub/profiles/p.yaml")).skills.pkg).toEqual(flags());
});

test("profile-only removal keeps live packages until applying removes links and explicit MCP removals", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("project/c.json", { mcpServers: { demo: { command: "test" } } });
  await f.put("project/pkg/SKILL.md", "demo");
  await ok("skill", "install", "pkg", "--profile", "p", "--apply");
  await ok("mcp", "install", "c.json", "--apply");
  expect(await ok("skill", "remove", "pkg")).toContain("Kept package");
  expect(await f.read(".pi/agent/skills/pkg/SKILL.md")).toBe("demo");
  expect(await ok("diff", "p")).toContain("pi/skill/pkg would-disable");
  await ok("mcp", "remove", "demo", "--apply");
  expect((await f.tree())[".pi"]).toMatchObject({ agent: { skills: {} } });
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers.demo.enabled).toBe(false);
  expect(await ok("diff", "p")).toContain("(no changes)");
});

test("watch preview and sync --apply cover the same incoming packages within the requested scope", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex", "pi") });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put(".codex/skills/keep/SKILL.md", "codex");
  await f.put(".agents/skills/shared/SKILL.md", "shared");
  await f.put(".pi/agent/skills/demo/SKILL.md", "pi");
  const args = ["--profile", "work", "--harness", "pi", "--apply"];
  const before = await f.tree();
  const watch = await ok("watch", ...args, "--dry-run");
  const sync = await ok("sync", ...args, "--dry-run");
  expect(watch).toContain(sync.trim());
  expect(watch).not.toContain("codex/skill/keep");
  expect(await f.tree()).toEqual(before);
  await ok("sync", ...args);
  expect(await f.read("hub/workspaces/work/skills/demo/SKILL.md")).toBe("pi");
  expect((await f.tree())[".codex"]).toEqual(before[".codex"]);
  expect((await f.tree())[".agents"]).toEqual(before[".agents"]);
});

test("enabling Antigravity in the menu includes its actual changes before saving management", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/p.yaml", { name: "p", mcp: { demo: flags("antigravity") } });
  await f.put("hub/workspaces/p/mcp.yaml", { mcpServers: { demo: { url: "http://localhost/mcp" } } });
  const before = await f.tree();
  const args = ["tui", "--menu", "--profile", "p"];
  const cancel = await f.run(args, "4\nn 6\na\nq\nq\ndiscard\n");
  expect(cancel.out).toContain("antigravity/mcp/demo would-enable");
  expect(await f.tree()).toEqual(before);
  const result = await f.run(args, "4\nn 6\na\na\nq\n");
  expect(result.out).toContain("antigravity/mcp/demo enable");
  expect(JSON.parse(await f.read(".gemini/config/mcp_config.json")).mcpServers.demo.serverUrl).toBe(
    "http://localhost/mcp",
  );
  expect(await ok("diff", "p")).toContain("(no changes)");
});

test("a fresh profile with zero edits requires a decision before moving external skills or disabling plugins", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("claude", "pi") });
  await f.put("hub/profiles/empty.yaml", { name: "empty" });
  await f.put(".pi/agent/skills/docs/SKILL.md", "live");
  await f.put(".claude/plugins/installed_plugins.json", {
    plugins: { "demo@team": [{ scope: "user", installPath: f.cwd }] },
  });
  await f.put("project/skills/inherited/SKILL.md", "test");
  await f.put(".claude/settings.json", { enabledPlugins: { "demo@team": true } });
  const before = await f.tree();
  const diff = await f.run(["diff", "empty"]);
  expect(diff.code).toBe(2);
  expect(diff.out).toContain("profile save original");
  expect(diff.out).toContain("inherited skills (1) inherited");
  expect(diff.out).toContain("workspace/skill/docs");
  const menu = await f.run(["tui", "--menu", "--profile", "empty"], "a\na\nq\nq\n");
  expect(menu.out).toContain(diff.out.trim());
  expect(menu.out).toContain("Resolve blockers");
  expect(await f.tree()).toEqual(before);
});

test("save all drafts creates one reversible operation across profiles", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  for (const name of ["A", "B"]) {
    await f.put("hub/profiles/" + name + ".yaml", { name, skills: { demo: flags() } });
    await f.put("hub/workspaces/" + name + "/skills/demo/SKILL.md", name);
  }
  const before = await f.tree(f.env.AGENT_HUB_DIR + "/profiles");
  const result = await f.run(["tui", "--menu", "--profile", "A"], "n 1\np B\nn 1\nq\nall\n");
  expect(result.code).toBe(0);
  for (const name of ["A", "B"])
    expect(parse(await f.read("hub/profiles/" + name + ".yaml")).skills.demo.pi).toBe(true);
  expect((await ok("history")).match(/completed/g)).toHaveLength(1);
  await ok("rollback");
  expect(await f.tree(f.env.AGENT_HUB_DIR + "/profiles")).toEqual(before);
});

test("an empty library and client configuration do not imply executable availability", async () => {
  f.env.PATH = f.cwd;
  await ok("init");
  await f.put(".pi/agent/mcp.json", "{}");
  const status = await ok("status");
  expect(status.match(/client=unknown/g)).toHaveLength(6);
  expect(status.match(/config=yes/g)).toHaveLength(1);
  expect(status).toMatch(/pi +managed=on client=unknown config=yes/);
  expect(status).toMatch(/antigravity +managed=off client=unknown config=no/);
});

for (const style of ["absolute", "relative"]) {
  test(
    "shared import rewires the " + style + " client link in the plan, on disk and on rollback",
    async () => {
      await f.put("hub/config.yaml", { harnesses: flags("codex") });
      await f.put("hub/profiles/p.yaml", { name: "p" });
      await f.put(".agents/skills/foo/SKILL.md", "shared");
      const shared = join(f.root, ".agents/skills/foo");
      const dir = join(f.root, ".codex/skills");
      await mkdir(dir, { recursive: true });
      const target = style === "relative" ? relative(dir, shared) : shared;
      const link = join(dir, "foo");
      await symlink(target, link);
      const before = await f.tree();
      const args = ["sync", "--profile", "p", "--apply"];
      const keep = await f.run([...args, "--external", "keep"]);
      expect(keep.code).toBe(2);
      expect(keep.out).toContain(link);
      expect(await ok(...args, "--dry-run")).toContain("codex/skill/foo would-enable");
      expect(await f.tree()).toEqual(before);
      expect(await ok(...args)).toContain("codex/skill/foo enable");
      expect(await realpath(link)).toBe(await realpath(join(f.root, "hub/workspaces/p/skills/foo")));
      expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("shared");
      expect(await ok(...args, "--dry-run")).toContain("(no changes)");
      await ok("rollback");
      expect(await readlink(link)).toBe(target);
      expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("shared");
    },
  );
}

test("shared moves stop before touching a disabled client's relative link, including sync without apply", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/p.yaml", { name: "p" });
  await f.put(".agents/skills/foo/SKILL.md", "shared");
  await mkdir(join(f.root, ".codex/skills"), { recursive: true });
  await symlink("../../.agents/skills/foo", join(f.root, ".codex/skills/alias"));
  const before = await f.tree();
  for (const extra of [[], ["--apply"]]) {
    const result = await f.run(["watch", "--profile", "p", "--dry-run", ...extra]);
    expect(result.code).toBe(2);
    expect(result.out + result.err).toContain(".codex/skills/alias");
    expect(await f.tree()).toEqual(before);
  }
  for (const args of [
    ["sync", "--profile", "p"],
    ["sync", "--profile", "p", "--apply"],
    ["apply", "p", "--shared", "import", "--external", "import"],
    ["migrate"],
  ]) {
    for (const extra of [["--dry-run"], []]) {
      const result = await f.run([...args, ...extra]);
      expect(result.code).toBe(2);
      expect(result.out + result.err).toContain(".codex/skills/alias");
      expect(await f.tree()).toEqual(before);
    }
  }
  expect(await f.read(".codex/skills/alias/SKILL.md")).toBe("shared");
}, 15000);

for (const origin of ["workspace", "library"]) {
  test("skill removal protects a disabled client with a " + origin + " source", async () => {
    await f.put("hub/config.yaml", { harnesses: flags("codex", "pi") });
    if (origin === "workspace") {
      await f.put("project/foo/SKILL.md", "package");
      await ok("skill", "install", "foo", "--profile", "p", "--apply");
    } else {
      await f.put("hub/library/skills/foo/SKILL.md", "package");
      await f.put("hub/profiles/p.yaml", { name: "p", skills: { foo: flags("pi", "codex") } });
      await ok("apply", "p");
    }
    await f.put("hub/config.yaml", { harnesses: flags("codex") });
    const before = await f.tree();
    for (const extra of [["--dry-run"], []]) {
      const result = await f.run(["skill", "remove", "foo", "--profile", "p", "--apply", ...extra]);
      expect(result.code).toBe(2);
      expect(result.out).toContain(".pi/agent/skills/foo");
      expect(await f.tree()).toEqual(before);
      expect(await f.read(".pi/agent/skills/foo/SKILL.md")).toBe("package");
    }
  });
}

test("numbered Changes explains that exclusions apply once while the draft flag is saved", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/p.yaml", { name: "p", mcp: { demo: flags("pi") } });
  await f.put(".pi/agent/mcp.json", { mcpServers: { demo: { command: "server" } } });
  const result = await f.run(["tui", "--menu", "--profile", "p"], "2\nn 1\nz 1\na\na\nq\n");
  expect(result.code).toBe(0);
  const preview = result.out.split("Files verified")[0]!;
  expect(preview).toContain("mcp/demo for this apply only");
  expect(preview).toContain("Draft flags will still be saved");
  expect(parse(await f.read("hub/profiles/p.yaml")).mcp.demo).toEqual(flags());
  expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers.demo.enabled).toBeUndefined();
  expect(await ok("diff", "p")).toContain("pi/mcp/demo would-disable");
});

for (const target of [".codex/skills", "hub/workspaces/work/skills"]) {
  test("a disabled client's linked skills directory keeps access through " + target, async () => {
    await f.put("hub/config.yaml", { harnesses: flags("codex") });
    await f.put("project/foo/SKILL.md", "work skill");
    await ok("skill", "install", "./foo", "--profile", "work", "--apply");
    const pi = join(f.root, ".pi/agent");
    await mkdir(pi, { recursive: true });
    const source = join(f.root, target);
    await symlink(target.startsWith(".") ? relative(pi, source) : source, join(pi, "skills"));
    expect(await f.read(".pi/agent/skills/foo/SKILL.md")).toBe("work skill");
    const before = await f.tree();
    for (const extra of [["--dry-run"], []]) {
      const r = await f.run(["skill", "remove", "foo", "--profile", "work", "--apply", ...extra]);
      expect(r.code).toBe(2);
      expect(r.out).toContain(".pi/agent/skills/foo");
      expect(await f.tree()).toEqual(before);
      expect(await f.read(".pi/agent/skills/foo/SKILL.md")).toBe("work skill");
    }
  });
}

for (const action of ["add", "replace"] as const) {
  test(
    "scope blocks " + action + " through another client's shared skills root before any write",
    async () => {
      await switchFixture(f, action, true);
      const before = await f.tree();
      for (const args of [
        ["diff", "lab"],
        ["apply", "lab", "--dry-run"],
        ["apply", "lab"],
      ]) {
        const result = await f.run([...args, "--harness", "codex"]);
        expect(result.code).toBe(2);
        expect(result.out).toContain(".pi/agent/skills/demo");
        expect(result.out).toContain(".codex/skills/demo");
        expect(await f.tree()).toEqual(before);
      }
      await f.put("hub/config.yaml", { harnesses: flags("codex", "pi") });
      const managed = await f.tree();
      const scoped = await f.run(["apply", "lab", "--harness", "codex"]);
      expect(scoped.code).toBe(2);
      expect(scoped.out).toContain(".pi/agent/skills/demo");
      expect(await f.tree()).toEqual(managed);
    },
  );
  test("scope permits " + action + " with separate roots and immediate rollback", async () => {
    await switchFixture(f, action, false);
    const codex = join(f.root, ".codex/skills");
    const before = await f.tree(codex);
    expect(await ok("diff", "lab", "--harness", "codex")).toContain("codex/skill/demo would-enable");
    await ok("apply", "lab", "--harness", "codex");
    expect(await f.read(".codex/skills/demo/SKILL.md")).toBe("lab");
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("pi");
    expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("work");
    expect(await ok("rollback", "--dry-run")).toContain(".codex/skills/demo");
    await ok("rollback");
    expect(await f.tree(codex)).toEqual(before);
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("pi");
  });
}

test("scope protects a disabled client when CODEX_HOME names its exact directory", async () => {
  f.env.CODEX_HOME = join(f.root, ".pi/agent");
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/lab.yaml", { name: "lab", skills: { demo: flags("codex") } });
  await f.put("hub/workspaces/lab/skills/demo/SKILL.md", "lab");
  const before = await f.tree();
  const result = await f.run(["apply", "lab", "--harness", "codex"]);
  expect(result.code).toBe(2);
  expect(result.out).toContain(".pi/agent/skills/demo");
  expect(result.out).toContain("codex, pi");
  expect(await f.tree()).toEqual(before);
});

test("scope protects missing roots and indirect aliases before their targets exist", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/lab.yaml", { name: "lab", skills: { demo: flags("codex") } });
  await f.put("hub/workspaces/lab/skills/demo/SKILL.md", "lab");
  await mkdir(join(f.root, ".pi/agent"), { recursive: true });
  await symlink(join(f.root, ".codex/skills"), join(f.root, "alias"));
  await symlink("../../alias", join(f.root, ".pi/agent/skills"));
  await mkdir(join(f.root, ".claude/skills"), { recursive: true });
  await symlink("../../.codex/skills/demo", join(f.root, ".claude/skills/other"));
  const before = await f.tree();
  const result = await f.run(["apply", "lab", "--harness", "codex"]);
  expect(result.code).toBe(2);
  expect(result.out).toContain(".pi/agent/skills/demo");
  expect(result.out).toContain(".claude/skills/other");
  expect(await f.tree()).toEqual(before);
});
