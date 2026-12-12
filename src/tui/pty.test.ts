import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readlink, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { caseAlias, fixture, flags, switchFixture } from "../fixture.ts";
import { packageRoot } from "../paths.ts";
import { HARNESSES } from "../types.ts";

let cli: string;
let dir: string | undefined;
beforeAll(async () => {
  if (process.env.AGENT_HUB_TEST_CLI) {
    cli = resolve(process.env.AGENT_HUB_TEST_CLI);
    return;
  }
  dir = await mkdtemp(join(packageRoot(), ".ahub-pty-"));
  const result = await Bun.build({
    entrypoints: [join(packageRoot(), "src/cli.ts")],
    packages: "external",
    target: "node",
    outdir: dir,
  });
  if (!result.success) throw new Error("PTY CLI build failed");
  cli = join(dir, "cli.js");
});
afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

// Ink pads wrapped rows to the terminal width, even in the middle of a path.
const unwrapped = (frame: string) => frame.replace(/ *\n/g, "");

async function terminal(f: Awaited<ReturnType<typeof fixture>>, ...args: string[]) {
  let output = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(["node", cli, "tui", "--profile", "A", ...args], {
    env: { ...f.env, TERM: "xterm-256color" },
    cwd: f.cwd,
    terminal: {
      cols: 80,
      rows: 24,
      data(_, bytes) {
        output += decoder.decode(bytes, { stream: true });
      },
    },
  });
  const pty = proc.terminal!;
  async function send(key: string | number, wait?: string) {
    if (key !== "") output = "";
    if (typeof key === "number") pty.resize(key, 24);
    else if (key) pty.write(key);
    const start = Date.now();
    do {
      await Bun.sleep(30);
      if (!wait || Bun.stripANSI(output).includes(wait)) {
        await Bun.sleep(45);
        return Bun.stripANSI(output.split("\x1b[2J").at(-1)!).replaceAll("\r", "");
      }
    } while (Date.now() - start < 2500 && proc.exitCode === null);
    throw new Error(
      `Expected ${wait} after ${JSON.stringify(key)}\n${Bun.stripANSI(output).slice(-1800)}`,
    );
  }
  return {
    send,
    close: async () => {
      proc.kill();
      await proc.exited;
      pty.close();
    },
  };
}

test("Node PTY · 56 skills, six clients, resize, filtered actions, simulated save/copy/create with zero writes", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags(...HARNESSES) });
  await f.put("hub/profiles/A.yaml", {
    name: "A",
    mcp: { docs: flags("cursor"), tasks: flags("cursor") },
  });
  await f.put("hub/profiles/B.yaml", { name: "B" });
  for (let i = 1; i <= 56; i++)
    await f.put(`hub/workspaces/A/skills/item-${String(i).padStart(2, "0")}/SKILL.md`, "test");
  const before = await f.tree();
  const { send, close } = await terminal(f, "--dry-run");
  try {
    await send("", "DRY-RUN");
    await send("\x1b[<0;40;4M", "1 staged");
    await send(" ", "0 staged");
    for (const width of ["G", 100, 125, 80]) {
      const frame = await send(width, "56/56");
      expect(frame).toContain("› item-56");
      expect(frame).toContain("DRY-RUN");
      expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(24);
    }
    await send("/", "Search");
    await send("item-56", "1/1");
    await send("\r", "› item-56");
    await send(" ", "1 staged");
    await send("c", "Copy 1 from draft");
    await send("\r", "Simulated 1");
    await send("w", "saved in memory");
    await send("2", "MCP");
    await send("/", "Search");
    await send("doc", "1/1");
    await send("\r");
    expect(await send("d", "1 staged")).toContain("1 staged");
    await send("4", "Management");
    await send("G", "antigravity");
    await send(" ");
    await send("w", "saved in memory");
    await send("n", "New profile");
    await send("demo");
    await send("\r", "New profile simulated");
    await send("\r", "Changes · demo");
    await send("\x1b", "Enter Changes");
    expect(await f.tree()).toEqual(before);
  } finally {
    await close();
    await f.clean();
  }
}, 20000);

test("Node PTY · Enter/Esc preview, draft copy, confirmation stays open, History restores", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/A.yaml", { name: "A", skills: { demo: flags() } });
  await f.put("hub/profiles/B.yaml", { name: "B" });
  await f.put("hub/workspaces/A/skills/demo/SKILL.md", "test");
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    await send(" ", "1 staged");
    const before = await f.tree();
    await send("\r", "Changes · A");
    await send("\x1b", "Enter Changes");
    expect(await f.tree()).toEqual(before);
    await send("c", "Copy 1 from draft");
    await send("\r", "Copied 1");
    expect(parse(await f.read("hub/profiles/B.yaml")).skills.demo.pi).toBe(true);
    expect(parse(await f.read("hub/profiles/A.yaml")).skills.demo.pi).toBe(false);
    await send("\r", "Changes · A");
    await send("\r", "Files verified");
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("test");
    await send("H", "History");
    await send("u", "Rollback");
    await send("\r", "Restored");
    expect(parse(await f.read("hub/profiles/A.yaml")).skills.demo.pi).toBe(false);
    await send("\r", "Enter Changes");
  } finally {
    await close();
    await f.clean();
  }
}, 15000);

test("Node PTY · damaged profile stays intact after c in Skills and MCP", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/A.yaml", { name: "A", skills: { demo: flags() }, mcp: { demo: flags() } });
  await f.put("hub/profiles/B.yaml", "name: B\nmcp: [\n");
  await f.put("hub/workspaces/A/skills/demo/SKILL.md", "test");
  await f.put("hub/workspaces/A/mcp.yaml", { mcpServers: { demo: { command: "demo" } } });
  const before = await f.tree();
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    for (const tab of ["1", "2"]) {
      await send(tab);
      await send("c", "Copy 1 from draft");
      await send("\r", "Invalid YAML");
      await send("\x1b", "Enter Changes");
      expect(await f.tree()).toEqual(before);
    }
  } finally {
    await close();
    await f.clean();
  }
}, 12000);

test("Node PTY · independent edits merge, conflicting cells require a choice, a stale confirmation refreshes", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  const original = { name: "A", skills: { demo: flags() } };
  await f.put("hub/profiles/A.yaml", original);
  await f.put("hub/workspaces/A/skills/demo/SKILL.md", "v1");
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    await send(" ", "1 staged");
    await f.put("hub/profiles/A.yaml", { ...original, mcp: { other: flags() } });
    await send("w", "Saved A");
    const saved = parse(await f.read("hub/profiles/A.yaml"));
    expect(saved.mcp.other).toEqual(flags());
    expect(saved.skills.demo.pi).toBe(true);
    await send(" ", "1 staged");
    await f.put("hub/profiles/A.yaml", { ...saved, skills: {} });
    await send("w", "Concurrent changes");
    expect(parse(await f.read("hub/profiles/A.yaml")).skills).toEqual({});
    await send("m", "Saved A");
    expect(parse(await f.read("hub/profiles/A.yaml")).skills.demo.pi).toBe(false);
    await send(" ", "1 staged");
    await send("\r", "Changes · A");
    await f.put("hub/workspaces/A/skills/demo/SKILL.md", "v2");
    const before = await f.tree();
    await send("\r", "Files changed");
    expect(await f.tree()).toEqual(before);
    await send("\r", "Files verified");
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("v2");
  } finally {
    await close();
    await f.clean();
  }
}, 15000);

test("Node PTY · shared import previews the client link and History restores its literal target", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/A.yaml", { name: "A" });
  await f.put(".agents/skills/foo/SKILL.md", "package");
  await mkdir(join(f.root, ".codex/skills"), { recursive: true });
  const target = "../../.agents/skills/foo";
  const link = join(f.root, ".codex/skills/foo");
  await symlink(target, link);
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    await send("\r", "Changes · A");
    await send("s", "Changes · A");
    await send("i", "codex/skill/foo would-enable");
    expect(await readlink(link)).toBe(target);
    await send("\r", "Files verified");
    expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("package");
    expect(await readlink(link)).toBe(join(f.root, "hub/workspaces/A/skills/foo"));
    await send("H", "History");
    await send("u", "Rollback");
    await send("\r", "Restored");
    expect(await readlink(link)).toBe(target);
    expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("package");
  } finally {
    await close();
    await f.clean();
  }
}, 15000);

test("Node PTY · History blocks a switch back to a removed profile", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/A.yaml", { name: "A" });
  await f.put("project/foo/SKILL.md", "work skill");
  const install = await f.run(["skill", "install", "./foo", "--profile", "work"]);
  const id = install.out.match(/history (\S+)/)?.[1];
  expect(id).toBeDefined();
  for (const command of [
    ["apply", "work"],
    ["apply", "A"],
    ["rollback", id!],
  ])
    expect((await f.run(command)).code).toBe(0);
  const before = await f.tree();
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    await send("H", "History");
    await send("\x1b[B", "apply A");
    const review = await send("u", "Rollback");
    expect(review).toContain("BLOCKED");
    let details = unwrapped(review);
    if (!details.includes("SKILL.md")) details = unwrapped(await send("G"));
    expect(details).toContain("SKILL.md");
    await send("\r", "Blocked");
    expect(await f.tree()).toEqual(before);
  } finally {
    await close();
    await f.clean();
  }
}, 15000);

for (const action of ["add", "replace"] as const) {
  for (const roots of ["shared", "separate", "different case"] as const) {
    test(
      "Node PTY · " + action + " respects skill directory scope · " + roots,
      async () => {
        const f = await fixture();
        await switchFixture(f, action, roots !== "separate", "A");
        const shared = roots === "different case" ? await caseAlias(f, "root") : roots === "shared";
        if (roots === "different case" && !shared) await f.put(".codex/Skills/demo/SKILL.md", "pi");
        const before = await f.tree();
        const codex = join(f.root, ".codex/skills");
        const previous = await f.tree(codex);
        const { send, close } = await terminal(f);
        try {
          await send("", "Enter Changes");
          const review = await send("\r", "Changes · A");
          if (shared) {
            expect(review).toContain("BLOCKED");
            expect(unwrapped(review)).toContain(".pi/agent/skills/demo");
            await send("\r", "Blocked");
            expect(await f.tree()).toEqual(before);
          } else {
            await send("\r", "Files verified");
            expect(await f.read(".codex/skills/demo/SKILL.md")).toBe("lab");
            expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("pi");
            await send("H", "History");
            await send("u", "Rollback");
            await send("\r", "Restored");
            expect(await f.tree(codex)).toEqual(previous);
            expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("work");
            expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("pi");
          }
        } finally {
          await close();
          await f.clean();
        }
      },
      15000,
    );
  }
}

test("Node PTY · Inbox, undo local exceptions and install one MCP from a file on two targets", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("cursor", "codex", "pi") });
  await f.put("hub/profiles/A.yaml", { name: "A" });
  await f.put(".cursor/skills/foreign/SKILL.md", "external");
  await f.put(".codex/config.toml", '[mcp_servers.other]\ncommand = "other"\n');
  await f.put("project/list.jsonc", {
    mcpServers: {
      first: { command: "first" },
      wanted: { command: "wanted", description: "Second server" },
      last: { command: "last" },
    },
  });
  const { send, close } = await terminal(f);
  try {
    await send("", "I Inbox 2");
    const initial = await f.tree();
    await send("a", "Inbox and exceptions");
    const inbox = await send("\r", "Inbox · 2");
    expect(inbox).toContain("skill/foreign");
    expect(inbox).toContain("mcp/other");
    await send("l", "Changes · local");
    await send("\x1b", "Enter Changes");
    expect(await f.tree()).toEqual(initial);
    await send("I", "Inbox · 2");
    await send("l", "Changes · local");
    await send("\r", "Files verified");
    await send("\r", "Enter Changes");
    await send("I", "Inbox · 1");
    await send("x", "Exceptions · 1");
    await send("u", "Undo exception");
    await send("\r", "Files verified");
    await send("\r", "I Inbox 2");
    await send("+", "choose a source");
    await send("m", "MCP file");
    await send("list.jsonc", "list.jsonc");
    await send("\r", "0/3 selected");
    await send("\x1b[B", "Second server");
    await send(" ", "1/3 selected");
    await send("1", "1[ ] cursor");
    const plan = await send("a", "Install and apply");
    expect(plan).toContain("codex/mcp/wanted");
    expect(plan).toContain("pi/mcp/wanted");
    expect(plan).not.toContain("cursor/mcp/wanted");
    await send("\r", "Files verified");
    expect(parse(await f.read("hub/profiles/A.yaml")).mcp).toEqual({ wanted: flags("codex", "pi") });
    expect(JSON.parse(await f.read(".pi/agent/mcp.json")).mcpServers).toEqual({
      wanted: { command: "wanted" },
    });
    expect(await f.read(".cursor/skills/foreign/SKILL.md")).toBe("external");
  } finally {
    await close();
    await f.clean();
  }
}, 20000);

test("Node PTY · narrow alignment keeps the focused row, excludes hidden marks and rechecks the source", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", {
    harnesses: flags("claude", "codex", "pi"),
    groups: { main: ["claude", "pi"] },
  });
  await f.put("hub/profiles/A.yaml", { name: "A" });
  for (let i = 1; i <= 50; i++)
    await f.put(".codex/skills/demo-" + String(i).padStart(2, "0") + "/SKILL.md", "original");
  const { send, close } = await terminal(f);
  try {
    await send("", "I Inbox 50");
    await send("v", "✓demo-01");
    await send("G", "50/50");
    await send("\x1b[A", "49/50");
    await send("v", "✓demo-49");
    await send("\x1b[A", "48/50");
    await send("v", "✓demo-48");
    await send("\x1b[A", "47/50");
    const marked = await send("v", "✓demo-47");
    expect(marked.trimEnd().split("\n").length).toBeLessThanOrEqual(24);
    await send("/", "Search");
    await send("demo-4", "1/10");
    await send("\r", "S align 3");
    await send("S", "Align · 3 visible");
    await send("s", "Source  claude");
    await send("s", "Source  codex");
    await send("g", "Group · main");
    await send("f", "Differences · codex");
    await send("S", "Align · 3 visible");
    await send("\r", "Align 3 · codex → claude, pi");
    await f.put(".codex/skills/demo-47/SKILL.md", "new");
    const before = await f.tree();
    await send("\r", "Files changed");
    expect(await f.tree()).toEqual(before);
    await send("\r", "Files verified");
    for (const path of [".pi/agent/skills", ".claude/skills"]) {
      expect(Object.keys(await f.tree(join(f.root, path))).sort()).toEqual([
        "demo-47",
        "demo-48",
        "demo-49",
      ]);
      expect(await f.read(path + "/demo-47/SKILL.md")).toBe("new");
    }
    expect((await f.tree())[".codex"]).toEqual(before[".codex"]);
  } finally {
    await close();
    await f.clean();
  }
}, 20000);

test("Node PTY · previous uses saved profile, separate unsaved edits and rollback remain available", async () => {
  const f = await fixture();
  await f.put("hub/config.yaml", { harnesses: flags("pi") });
  await f.put("hub/profiles/A.yaml", { name: "A", skills: { kit: flags("pi") } });
  await f.put("hub/workspaces/A/skills/kit/SKILL.md", "original");
  expect((await f.run(["apply", "A"])).code).toBe(0);
  const { send, close } = await terminal(f);
  try {
    await send("", "Enter Changes");
    await send("N", "Duplicate A");
    await send("other");
    await send("\r", "Changes · Duplicate");
    await send("\r", "Files verified");
    await send("\r", "✎ other");
    await f.put("hub/workspaces/other/skills/kit/SKILL.md", "other");
    await send("P", "Compare · other");
    await send("\r", "SKILL.md");
    await send("\x1b", "Enter Changes");
    await send("\r", "Changes · other");
    await send("\r", "Files verified");
    expect(await f.read(".pi/agent/skills/kit/SKILL.md")).toBe("other");
    await send("\r", "Enter Changes");
    await send(" ", "1 staged");
    await send("B", "Return to saved A");
    await send("\r", "Files verified");
    await send("\r", "drafts other");
    expect(await f.read(".pi/agent/skills/kit/SKILL.md")).toBe("original");
    expect(parse(await f.read("hub/profiles/other.yaml")).skills.kit.pi).toBe(true);
    await send("H", "History");
    await send("u", "Rollback");
    await send("\r", "Restored");
    expect(await f.read(".pi/agent/skills/kit/SKILL.md")).toBe("other");
  } finally {
    await close();
    await f.clean();
  }
}, 20000);
