import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fixture, flags } from "./fixture.ts";
import { ChangeSet, readText, writeText } from "./changes.ts";
import { execute, history, planRestore } from "./history.ts";
import { loadProfile } from "./config.ts";
import { planApply } from "./apply.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let previous: Record<string, string | undefined>;
beforeEach(async () => {
  f = await fixture();
  previous = Object.fromEntries(Object.keys(f.env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, f.env);
  await f.put("hub/config.yaml", { harnesses: flags("codex", "pi") });
  await f.put("hub/profiles/p.yaml", { name: "p", mcp: { demo: flags("codex", "pi") } });
  await f.put("hub/workspaces/p/mcp.yaml", { mcpServers: { demo: { command: "example" } } });
  await f.put(".codex/config.toml", "# preserve\n");
  await f.put("hub/profiles/old.yaml", { name: "old" });
  await f.put("hub/state.json", { activeProfile: "old" });
});
afterEach(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await f.clean();
});

test("confirmation is bound to the preview, including workspace source bytes", async () => {
  const plan = await planApply({ profile: await loadProfile("p") });
  await f.put("hub/workspaces/p/mcp.yaml", { mcpServers: { demo: { command: "edited" } } });
  const before = await f.tree();
  await expect(execute(plan.files)).rejects.toThrow("Changed since preview");
  expect(await f.tree()).toEqual(before);
});

test("a competing Hub process cannot write and an injected failure restores the first client", async () => {
  const plan = await planApply({ profile: await loadProfile("p") });
  await expect(
    execute(plan.files, {
      afterStep: async (_, count) => {
        if (count !== 1) return;
        const other = new ChangeSet("other");
        await other.run(() => writeText(join(f.root, "hub/config.yaml"), "{}"));
        await expect(execute(other)).rejects.toThrow("busy");
        throw new Error("second client failed");
      },
    }),
  ).rejects.toThrow("Previous configuration restored");
  expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("old");
  expect((await history())[0]?.status).toBe("recovered");
});

test("foreign changes survive failure, leave a recoverable journal, and block new writes", async () => {
  const plan = await planApply({ profile: await loadProfile("p") });
  await expect(
    execute(plan.files, {
      afterStep: async (step) => {
        await writeFile(step.path, "# later edit\n");
        throw new Error("interrupted");
      },
    }),
  ).rejects.toThrow("Unrestored");
  expect(await f.read(".codex/config.toml")).toBe("# later edit\n");
  const op = (await history())[0]!;
  expect(op.status).toBe("incomplete");
  expect(planRestore(op).blockers[0]).toContain("External change");
  expect((await f.run(["status"])).err).toContain("rollback");
  expect((await f.run(["apply", "p"])).code).not.toBe(0);
});

test("rollback covers packages, literal links, modes, state and absent files, and protects later edits", async () => {
  await f.put(".pi/agent/skills/demo/SKILL.md", "package");
  await f.put(".pi/agent/skills/demo/script", "script");
  await chmod(join(f.root, ".pi/agent/skills/demo/script"), 0o755);
  await symlink("script", join(f.root, ".pi/agent/skills/demo/ref"));
  const profile = await loadProfile("p");
  const plan = await planApply({ profile, external: "import" });
  const op = (await execute(plan.files))!;
  expect(op.steps.at(-1)?.path).toBe(join(f.root, "hub/state.json"));
  const pi = await f.read(".pi/agent/mcp.json");
  await f.put(".pi/agent/mcp.json", "{}");
  await expect(execute(planRestore(op), { restore: op })).rejects.toThrow("External change");
  expect(await f.read(".pi/agent/mcp.json")).toBe("{}");
  await f.put(".pi/agent/mcp.json", pi);
  await execute(planRestore(op), { restore: op });
  expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("package");
  expect(await readlink(join(f.root, ".pi/agent/skills/demo/ref"))).toBe("script");
  expect((await lstat(join(f.root, ".pi/agent/skills/demo/script"))).mode & 0o777).toBe(0o755);
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("old");
  expect(await readText(join(f.root, ".pi/agent/mcp.json"))).toBeUndefined();
  expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
});

test("history is private, bounded and excludes configuration values", async () => {
  const path = join(f.root, ".codex/config.toml");
  await f.put(".codex/config.toml", "# SECRET_MARKER\n");
  const result = await f.run(["apply", "p"]);
  expect(result.code).toBe(0);
  const op = (await history())[0]!;
  expect(JSON.stringify(op) + result.out + result.err).not.toContain("SECRET_MARKER");
  for (const dir of ["hub/history", "hub/backups/operations/" + op.id]) {
    expect((await lstat(join(f.root, dir))).mode & 0o777).toBe(0o700);
  }
  const before = await f.tree();
  expect((await f.run(["apply", "p"])).code).toBe(0);
  expect(await f.tree()).toEqual(before);
  expect((await f.run(["rollback", op.id, "--dry-run"])).code).toBe(0);
  expect(await f.tree()).toEqual(before);
  expect((await f.run(["rollback", op.id])).code).toBe(0);
  expect(await readFile(path, "utf8")).toBe("# SECRET_MARKER\n");
  expect((await f.run(["history", "--keep", "1"])).code).toBe(0);
  expect(await history()).toHaveLength(1);
});

test("a real process exit after step one leaves a previewable and reversible journal", async () => {
  const cmd = `
    import {loadProfile} from ${JSON.stringify(join(import.meta.dir, "config.ts"))};
    import {planApply} from ${JSON.stringify(join(import.meta.dir, "apply.ts"))};
    import {execute} from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
    const plan = await planApply({profile: await loadProfile("p")});
    await execute(plan.files, {afterStep: () => process.exit(77)});
  `;
  const child = Bun.spawn([process.execPath, "-e", cmd], { env: f.env, cwd: f.cwd });
  expect(await child.exited).toBe(77);
  const op = (await history())[0]!;
  expect(op.status).toBe("running");
  expect(op.done).toBe(1);
  expect((await f.run(["status"])).err).toContain(op.id);
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("old");
  const before = await f.tree();
  expect((await f.run(["rollback", "--dry-run"])).out).toContain("config.toml");
  expect(await f.tree()).toEqual(before);
  const restored = await f.run(["rollback", op.id]);
  expect(restored.code).toBe(0);
  expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
  expect((await history()).some((o) => o.id === op.id && o.status === "recovered")).toBe(true);
});

test("a source changed during execution stops activation and restores unrelated client writes", async () => {
  const plan = await planApply({ profile: await loadProfile("p") });
  await expect(
    execute(plan.files, {
      afterStep: async (_, count) => {
        if (count === 1)
          await f.put("hub/workspaces/p/mcp.yaml", { mcpServers: { demo: { command: "changed" } } });
      },
    }),
  ).rejects.toThrow("Previous configuration restored");
  expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("old");
  expect(await f.read("hub/workspaces/p/mcp.yaml")).toContain("changed");
});

test("an older install cannot roll back the active profile or a package in use, independent undo remains possible", async () => {
  await f.put("project/foo/SKILL.md", "pkg");
  await f.put("project/bar/SKILL.md", "other");
  expect((await f.run(["skill", "install", "./foo", "--profile", "new"])).code).toBe(0);
  const installed = (await history())[0]!;
  expect((await f.run(["skill", "install", "./bar", "--profile", "independent"])).code).toBe(0);
  const independent = (await history())[0]!;
  expect((await f.run(["apply", "new"])).code).toBe(0);
  const applied = (await history())[0]!;
  const before = await f.tree();
  for (const extra of [["--dry-run"], []]) {
    const result = await f.run(["rollback", installed.id, ...extra]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("state.json");
    expect(result.out).toContain(".codex/skills/foo");
    expect(await f.tree()).toEqual(before);
  }
  expect((await f.run(["rollback", independent.id])).code).toBe(0);
  expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("pkg");
  expect((await f.run(["rollback", applied.id])).code).toBe(0);
  expect((await f.run(["rollback", installed.id])).code).toBe(0);
});

test("restore checks live dependencies even without later history and rechecks them at confirmation", async () => {
  await f.put("project/foo/SKILL.md", "package");
  expect((await f.run(["skill", "install", "foo", "--profile", "new"])).code).toBe(0);
  const op = (await history())[0]!;
  const preview = planRestore(op);
  await mkdir(join(f.root, ".codex/skills"), { recursive: true });
  await symlink("../../hub/workspaces/new/skills/foo", join(f.root, ".codex/skills/alias"));
  expect(planRestore(op).blockers.join(" ")).toContain(".codex/skills/alias");
  await expect(execute(preview, { restore: op })).rejects.toThrow();
  expect(await f.read(".codex/skills/alias/SKILL.md")).toBe("package");
  await rm(join(f.root, ".codex/skills/alias"));
  await f.put("hub/state.json", { activeProfile: "new" });
  expect(planRestore(op).blockers.join(" ")).toContain("state.json");
});

async function crashAt(hook: "beforePublish" | "afterPublish" | "afterStep") {
  const script = `
    import {loadProfile} from ${JSON.stringify(join(import.meta.dir, "config.ts"))};
    import {planApply} from ${JSON.stringify(join(import.meta.dir, "apply.ts"))};
    import {execute} from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
    const plan = await planApply({profile: await loadProfile("p")});
    await execute(plan.files, {${hook}: () => process.exit(77)});
  `;
  const child = Bun.spawn([process.execPath, "-e", script], { env: f.env, cwd: f.cwd });
  expect(await child.exited).toBe(77);
  const op = (await history())[0]!;
  expect(op.status).toBe("running");
  return op;
}

for (const foreign of ["matching link", "different package"]) {
  test("interrupted rollback ignores an unstarted destination with a " + foreign, async () => {
    const skills = { a: flags("codex"), b: flags("codex"), c: flags("codex") };
    await f.put("hub/profiles/p.yaml", { name: "p", skills });
    for (const name of Object.keys(skills))
      await f.put("hub/workspaces/p/skills/" + name + "/SKILL.md", name);
    const op = await crashAt("afterStep");
    expect(op.done).toBe(1);
    expect(op.steps).toHaveLength(4);
    const c = join(f.root, ".codex/skills/c");
    if (foreign === "matching link") await symlink(join(f.root, "hub/workspaces/p/skills/c"), c);
    else await f.put(".codex/skills/c/SKILL.md", "other");
    const preview = await f.run(["rollback", "--dry-run"]);
    expect(preview.out).toContain(".codex/skills/a");
    expect(preview.out).not.toContain(".codex/skills/c");
    expect(preview.code).toBe(0);
    expect((await f.run(["rollback"])).code).toBe(0);
    expect(await readdir(join(f.root, ".codex/skills"))).toEqual(["c"]);
    expect(await f.read(".codex/skills/c/SKILL.md")).toBe(foreign === "matching link" ? "c" : "other");
    expect((await history()).find((h) => h.id === op.id)?.status).toBe("recovered");
    expect((await f.run(["init"])).code).toBe(0);
  });
}

for (const hook of ["beforePublish", "afterPublish"] as const) {
  test("crash around rename: " + hook + " recovers only the started step", async () => {
    const op = await crashAt(hook);
    expect(op.done).toBe(0);
    const applied = hook === "afterPublish";
    expect((await f.read(".codex/config.toml")).includes("example")).toBe(applied);
    const preview = await f.run(["rollback", "--dry-run"]);
    expect(preview.out.includes(".codex/config.toml")).toBe(applied);
    expect((await f.run(["rollback"])).code).toBe(0);
    expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
    expect(await readdir(join(f.root, ".codex"))).toEqual(["config.toml"]);
    expect((await history()).some((h) => h.id === op.id && h.status === "recovered")).toBe(true);
  });
}

test("cleanup failure on a read-only package cannot report a false recovery", async () => {
  const pkg = join(f.root, "hub/workspaces/p/skills/foo");
  await f.put("hub/profiles/p.yaml", { name: "p", skills: { foo: flags("codex") } });
  await f.put("hub/workspaces/p/skills/foo/SKILL.md", "read only");
  const before = await f.read("hub/profiles/p.yaml");
  await chmod(pkg, 0o555);
  try {
    const result = await f.run(["skill", "remove", "foo", "--profile", "p"]);
    if (process.getuid?.() === 0 && result.code === 0) return; // root can unlink inside 0555
    expect(result.code).not.toBe(0);
    expect(await f.read("hub/workspaces/p/skills/foo/SKILL.md")).toBe("read only");
    expect((await lstat(pkg)).mode & 0o777).toBe(0o555);
    expect(await f.read("hub/profiles/p.yaml")).toBe(before);
    expect(await readdir(join(f.root, "hub/workspaces/p/skills"))).toEqual(["foo"]);
    expect(await history()).toHaveLength(0);
  } finally {
    // The harness also owns any read-only backup or scratch copy left by a failing build.
    const writable = async (dir: string) => {
      await chmod(dir, 0o700);
      for (const item of await readdir(dir, { withFileTypes: true }))
        if (item.isDirectory()) await writable(join(dir, item.name));
    };
    await writable(f.root);
  }
});

test("a started step never claims a foreign file with the same planned bytes", async () => {
  const op = await crashAt("beforePublish");
  const dir = join(f.root, ".codex");
  const staged = (await readdir(dir)).find((name) => name.startsWith(".ahub-"))!;
  const bytes = await readFile(join(dir, staged), "utf8");
  await f.put(".codex/config.toml", bytes);
  const preview = planRestore(op);
  expect(preview.blockers).toEqual([]);
  expect(preview.changes).toHaveLength(0);
  expect((await f.run(["rollback"])).code).toBe(0);
  expect(await f.read(".codex/config.toml")).toBe(bytes);
  expect(await readdir(dir)).toEqual(["config.toml"]);
});

test("replacing an interrupted publication with a different file blocks recovery, even with identical bytes", async () => {
  const op = await crashAt("afterPublish");
  const preview = planRestore(op);
  const path = join(f.root, ".codex/config.toml");
  const bytes = await f.read(".codex/config.toml");
  await rm(path);
  await f.put(".codex/config.toml", bytes);
  await expect(execute(preview, { restore: op })).rejects.toThrow("Changed since preview");
  expect(planRestore(op).blockers.join(" ")).toContain(path);
  expect((await f.run(["rollback"])).code).toBe(2);
  expect(await f.read(".codex/config.toml")).toBe(bytes);
});

test("failure after displacing a directory restores the original before reporting recovery", async () => {
  const pkg = join(f.root, "hub/workspaces/p/skills/foo");
  await f.put("hub/workspaces/p/skills/foo/SKILL.md", "original");
  await chmod(pkg, 0o750);
  const files = new ChangeSet("remove");
  files.stage(pkg, { type: "absent" });
  await expect(
    execute(files, {
      afterPublish: async () => {
        expect(await readdir(join(pkg, ".."))).not.toContain("foo");
        throw new Error("cleanup failed");
      },
    }),
  ).rejects.toThrow("cleanup failed. Previous configuration restored.");
  expect(await readdir(join(pkg, ".."))).toEqual(["foo"]);
  expect((await lstat(pkg)).mode & 0o777).toBe(0o750);
  expect(await f.read("hub/workspaces/p/skills/foo/SKILL.md")).toBe("original");
  expect((await history())[0]).toMatchObject({ done: 1, status: "recovered" });
});

test("interruption after renaming a package away leaves a reversible deletion, with no hidden copy after recovery", async () => {
  const pkg = join(f.root, "hub/workspaces/p/skills/foo");
  await f.put("hub/workspaces/p/skills/foo/SKILL.md", "demo");
  const script = `
    import {ChangeSet, removePath} from ${JSON.stringify(join(import.meta.dir, "changes.ts"))};
    import {execute} from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
    const files = new ChangeSet("delete");
    await files.run(()=>removePath(${JSON.stringify(pkg)}));
    await execute(files, {afterPublish:()=>process.exit(77)});
  `;
  expect(await Bun.spawn([process.execPath, "-e", script], { env: f.env, cwd: f.cwd }).exited).toBe(77);
  const op = (await history())[0]!;
  expect(op.done).toBe(0);
  expect(planRestore(op).changes.map((c) => c.path)).toEqual([pkg]);
  expect((await f.run(["rollback"])).code).toBe(0);
  expect(await f.read("hub/workspaces/p/skills/foo/SKILL.md")).toBe("demo");
  expect(await readdir(join(pkg, ".."))).toEqual(["foo"]);
});

test("legacy dot progress still limits an interrupted rollback to completed steps", async () => {
  const op = await crashAt("afterStep");
  await f.put("hub/history/" + op.id + ".steps", ".");
  const legacy = (await history())[0]!;
  expect(legacy.done).toBe(1);
  expect(planRestore(legacy).changes.map((c) => c.path)).toEqual([op.steps[0]!.path]);
  expect((await f.run(["rollback"])).code).toBe(0);
  expect(await f.read(".codex/config.toml")).toBe("# preserve\n");
});

for (const missing of ["profile and package", "package only"]) {
  test(
    "rollback of a switch checks the missing " + missing + " before touching lab",
    async () => {
      await f.put("hub/config.yaml", { harnesses: flags("codex") });
      await f.put("hub/profiles/lab.yaml", { name: "lab" });
      await f.put("project/foo/SKILL.md", "work skill");
      expect((await f.run(["skill", "install", "./foo", "--profile", "work"])).code).toBe(0);
      const install = (await history())[0]!;
      expect((await f.run(["apply", "work"])).code).toBe(0);
      expect((await f.run(["apply", "lab"])).code).toBe(0);
      const switched = (await history())[0]!;
      const preview = planRestore(switched);
      expect(preview.blockers).toEqual([]);
      const remove =
        missing === "package only"
          ? ["skill", "remove", "foo", "--profile", "work"]
          : ["rollback", install.id];
      expect((await f.run(remove)).code).toBe(0);
      const before = await f.tree();
      for (const extra of [["--dry-run"], []]) {
        const r = await f.run(["rollback", switched.id, ...extra]);
        expect(r.code).toBe(2);
        expect(r.out).toContain(".codex/skills/foo");
        expect(r.out).toContain("SKILL.md");
        if (missing === "profile and package") expect(r.out).toContain("profiles/work.yaml");
        expect(await f.tree()).toEqual(before);
      }
      await expect(execute(preview, { restore: switched })).rejects.toThrow();
      expect(await f.tree()).toEqual(before);
      // Restoring the missing data first makes the very same switch reversible again.
      expect((await f.run(["rollback"])).code).toBe(0);
      expect((await f.run(["rollback", switched.id])).code).toBe(0);
      expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("work");
      expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("work skill");
    },
    15000,
  );
}

test("a restored active profile must be readable even when there are no skills", async () => {
  await f.put("hub/profiles/work.yml", { name: "work" });
  await f.put("hub/profiles/lab.yaml", { name: "lab" });
  expect((await f.run(["apply", "work"])).code).toBe(0);
  expect((await f.run(["apply", "lab"])).code).toBe(0);
  const switched = (await history())[0]!;
  expect(planRestore(switched).blockers).toEqual([]);
  await rm(join(f.root, "hub/profiles/work.yml"));
  expect(planRestore(switched).blockers.join(" ")).toContain("profiles/work");
  await f.put("hub/profiles/work.yml", "name: work\nskills: [");
  expect(planRestore(switched).blockers.join(" ")).toContain("profiles/work.yml");
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("lab");
});

test("rollback can restore the active profile, chained links and package in the same plan", async () => {
  const profile = join(f.root, "hub/profiles/work.yaml");
  const codex = join(f.root, ".codex/skills/foo");
  const workspace = join(f.root, "hub/workspaces/work/skills/foo");
  const pkg = join(f.root, "hub/library/skills/foo");
  await f.put("hub/profiles/work.yaml", { name: "work", skills: { foo: flags("codex") } });
  await f.put("hub/state.json", { activeProfile: "work" });
  await f.put("hub/library/skills/foo/SKILL.md", "library package");
  await mkdir(join(codex, ".."), { recursive: true });
  await mkdir(join(workspace, ".."), { recursive: true });
  await symlink("../../hub/workspaces/work/skills/foo", codex);
  await symlink("../../../library/skills/foo", workspace);
  expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("library package");
  const plan = new ChangeSet("remove work");
  for (const path of [pkg, workspace, codex, profile, join(f.root, "hub/state.json")])
    plan.stage(path, { type: "absent" });
  const op = (await execute(plan))!;
  const restore = planRestore(op);
  expect(restore.blockers).toEqual([]);
  await execute(restore, { restore: op });
  expect(JSON.parse(await f.read("hub/state.json")).activeProfile).toBe("work");
  expect(await f.read(".codex/skills/foo/SKILL.md")).toBe("library package");
});

test("a rollback checks the manifest itself and rejects a package edited after preview", async () => {
  const link = join(f.root, ".codex/skills/foo");
  const manifest = join(f.root, "hub/workspaces/p/skills/foo/SKILL.md");
  await f.put("hub/workspaces/p/skills/foo/SKILL.md", "original");
  await mkdir(join(link, ".."), { recursive: true });
  await symlink("../../hub/workspaces/p/skills/foo", link);
  const plan = new ChangeSet("unlink");
  plan.stage(link, { type: "absent" });
  const op = (await execute(plan))!;
  const preview = planRestore(op);
  expect(preview.blockers).toEqual([]);
  await writeFile(manifest, "changed");
  await expect(execute(preview, { restore: op })).rejects.toThrow("Changed since preview");
  await rm(manifest);
  await mkdir(manifest);
  expect(planRestore(op).blockers.join(" ")).toContain("SKILL.md");
  expect(await readdir(join(link, ".."))).toEqual([]);
});

test("History pins the entire package behind chained links without backing it up on every switch", async () => {
  const link = join(f.root, ".codex/skills/demo");
  const workspace = join(f.root, "hub/workspaces/p/skills/demo");
  const pkg = "hub/library/skills/demo";
  const script = join(f.root, pkg, "bin/run");
  await f.put(pkg + "/SKILL.md", "same");
  await f.put(pkg + "/bin/run", "SECRET_MARKER");
  await chmod(script, 0o755);
  await mkdir(join(link, ".."), { recursive: true });
  await mkdir(join(workspace, ".."), { recursive: true });
  await symlink("../../hub/workspaces/p/skills/demo", link);
  await symlink("../../../library/skills/demo", workspace);
  const files = new ChangeSet("switch");
  files.stage(link, { type: "absent" });
  await execute(files);
  const op = (await history())[0]!;
  expect(op.steps[0]?.linkedVersion).toStartWith("tree:");
  expect(op.bytes).toBe(Buffer.byteLength("../../hub/workspaces/p/skills/demo"));
  expect(JSON.stringify(op)).not.toContain("SECRET_MARKER");
  const preview = planRestore(op);
  expect(preview.blockers).toEqual([]);
  await chmod(script, 0o644);
  await expect(execute(preview, { restore: op })).rejects.toThrow("Changed since preview");
  const before = await f.tree();
  const blocked = await f.run(["rollback", op.id]);
  expect(blocked.code).toBe(2);
  expect(blocked.out).toContain(".codex/skills/demo");
  expect(blocked.out).toContain("original version");
  expect(await f.tree()).toEqual(before);
  await chmod(script, 0o755);
  await execute(planRestore(op), { restore: op });
  expect(await f.read(".codex/skills/demo/bin/run")).toBe("SECRET_MARKER");
});

test("a newly linked skills root blocks a removal at confirmation", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("project/foo/SKILL.md", "in use");
  expect((await f.run(["skill", "install", "foo", "--profile", "work", "--apply"])).code).toBe(0);
  await f.put("hub/profiles/lab.yaml", { name: "lab" });
  const preview = await planApply({ profile: await loadProfile("lab") });
  expect(preview.files.blockers).toEqual([]);
  await mkdir(join(f.root, ".pi/agent"), { recursive: true });
  await symlink("../../.codex/skills", join(f.root, ".pi/agent/skills"));
  const before = await f.tree();
  await expect(execute(preview.files)).rejects.toThrow(".pi/agent/skills/foo");
  expect(await f.tree()).toEqual(before);
  expect(await f.read(".pi/agent/skills/foo/SKILL.md")).toBe("in use");
});

for (const dropProgress of [false, true]) {
  test(
    "a crash mid-switch restores published links only " +
      (dropProgress ? "without the last progress writes" : "with recorded progress"),
    async () => {
      const names = ["a", "b", "c", "d"];
      const skills = Object.fromEntries(names.map((name) => [name, flags("codex")]));
      await f.put("hub/config.yaml", { harnesses: flags("codex") });
      await f.put("hub/profiles/p.yaml", { name: "p", skills });
      const root = join(f.root, ".codex/skills");
      await mkdir(root, { recursive: true });
      for (const name of names) {
        await f.put("hub/workspaces/p/skills/" + name + "/SKILL.md", "new-" + name);
        if (name === "a") {
          await f.put("hub/workspaces/old/skills/" + name + "/SKILL.md", "old-" + name);
          await symlink("../../hub/workspaces/old/skills/" + name, join(root, name));
        }
      }
      const script = `
      import {loadProfile} from ${JSON.stringify(join(import.meta.dir, "config.ts"))};
      import {planApply} from ${JSON.stringify(join(import.meta.dir, "apply.ts"))};
      import {execute} from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
      const plan = await planApply({profile: await loadProfile("p")});
      await execute(plan.files,{afterPublish:step=>{if(step.path.endsWith("/b"))process.exit(77)}});
    `;
      expect(await Bun.spawn([process.execPath, "-e", script], { env: f.env, cwd: f.cwd }).exited).toBe(
        77,
      );
      const op = (await history())[0]!;
      expect(op.done).toBe(1);
      expect(await f.read(".codex/skills/a/SKILL.md")).toBe("new-a");
      expect(await f.read(".codex/skills/b/SKILL.md")).toBe("new-b");
      if (dropProgress) await rm(join(f.root, "hub/history", op.id + ".steps"));
      // An outside replacement with the same target must still block recovery,
      // including when the progress file was lost.
      const published = join(root, "b");
      const saved = join(f.root, "published-b");
      await rename(published, saved);
      await symlink(await readlink(saved), published);
      const conflict = await f.tree();
      const blocked = await f.run(["rollback"]);
      expect(blocked.code).toBe(2);
      expect(blocked.out).toContain("External change, kept " + published);
      expect(await f.tree()).toEqual(conflict);
      await rename(saved, published);
      // The next link matches the expected after-image, but has a different owner.
      const foreign = join(f.root, "hub/workspaces/p/skills/c");
      await symlink(foreign, join(root, "c"));
      await f.put(".codex/skills/d/SKILL.md", "foreign");
      const before = await f.tree();
      const planned = await f.run(["rollback", "--dry-run"]);
      expect(planned.code).toBe(0);
      for (const name of ["a", "b"]) expect(planned.out).toContain(".codex/skills/" + name);
      for (const name of ["c", "d"]) expect(planned.out).not.toContain(".codex/skills/" + name);
      expect(await f.tree()).toEqual(before);
      expect((await f.run(["rollback"])).code).toBe(0);
      expect(await readlink(join(root, "a"))).toBe("../../hub/workspaces/old/skills/a");
      expect(await f.read(".codex/skills/a/SKILL.md")).toBe("old-a");
      expect(await readlink(join(root, "c"))).toBe(foreign);
      expect(await f.read(".codex/skills/d/SKILL.md")).toBe("foreign");
      expect((await readdir(root)).sort()).toEqual(["a", "c", "d"]);
      expect((await history()).find((item) => item.id === op.id)?.status).toBe("recovered");
      expect(
        (await readdir(join(f.root, "hub/backups/operations", op.id))).every((n) => /^\d+$/.test(n)),
      ).toBe(true);
    },
  );
}

test("a client sharing a previously empty root after preview prevents publication", async () => {
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/profiles/p.yaml", { name: "p", skills: { demo: flags("codex") } });
  await f.put("hub/workspaces/p/skills/demo/SKILL.md", "test");
  const plan = await planApply({ profile: await loadProfile("p") });
  expect(plan.files.blockers).toEqual([]);
  await mkdir(join(f.root, ".pi/agent"), { recursive: true });
  await symlink("../../.codex/skills", join(f.root, ".pi/agent/skills"));
  const before = await f.tree();
  await expect(execute(plan.files)).rejects.toThrow(".pi/agent/skills/demo");
  expect(await f.tree()).toEqual(before);
});

test("in-place package replacement rolls back through the reviewed link but blocks a new dependent", async () => {
  await f.put("hub/profiles/p.yaml", { name: "p", skills: { kit: flags("codex") } });
  await f.put("hub/workspaces/p/skills/kit/SKILL.md", "original");
  await f.put("hub/workspaces/p/skills/kit/bin/run", "old");
  await f.put("project/kit/SKILL.md", "replacement");
  const dest = join(f.root, "hub/workspaces/p/skills/kit");
  expect((await f.run(["apply", "p"])).code).toBe(0);
  const out = await f.run(["tui", "--menu"], "+\ns\nkit\n4\nr\na\na\nq\n");
  expect(out.out).toContain("Package version changes through");
  expect(await f.read(".codex/skills/kit/SKILL.md")).toBe("replacement");
  const op = (await history())[0]!;
  expect(planRestore(op).blockers).toEqual([]);
  const other = join(f.root, ".pi/agent/skills/kit");
  await mkdir(join(f.root, ".pi/agent/skills"), { recursive: true });
  await symlink(dest, other);
  expect(planRestore(op).blockers.join(" ")).toContain(other);
  await rm(other);
  expect((await f.run(["rollback"])).code).toBe(0);
  expect(await f.read(".codex/skills/kit/bin/run")).toBe("old");
  expect((await f.run(["rollback"])).code).toBe(0);
  expect(await f.read(".codex/skills/kit/SKILL.md")).toBe("replacement");
});
