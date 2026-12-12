import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readlink, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { planApply } from "./apply.ts";
import { ChangeSet, StalePlan } from "./changes.ts";
import { loadProfile, saveProfile } from "./config.ts";
import { readNativeServers } from "./discover.ts";
import { fixture, flags } from "./fixture.ts";
import { execute, planRestore } from "./history.ts";
import { loadDecisions, mcpFingerprint, saveDecision, scanInbox } from "./inbox.ts";
import { mcpDifferences, normalizeServer, readMcpInput } from "./mcp-input.ts";
import { loadWorkspaceMcpCatalog, resolveDefinition } from "./profile-mcp.ts";
import { inspectResources, stageResource, type InstallItem, type InstallOptions } from "./resources.ts";
import { skillDifferences, skillVersion } from "./skill-contents.ts";
import type { HarnessId } from "./types.ts";

describe("resource wizard", () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  const keys = ["HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "AGENT_HUB_DIR"] as const;
  const before = new Map(keys.map((key) => [key, process.env[key]]));
  const targets: HarnessId[] = ["codex", "pi"];

  beforeEach(async () => {
    f = await fixture();
    for (const key of keys) process.env[key] = f.env[key];
    await f.put("hub/config.yaml", { harnesses: flags("cursor", "codex", "pi", "claude") });
    await f.put("hub/profiles/work.yaml", { name: "work" });
    await f.put("hub/state.json", { activeProfile: "work" });
  });
  afterEach(async () => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await f.clean();
  });

  async function plan(item: InstallItem, ids = targets, options: InstallOptions = { apply: true }) {
    const files = new ChangeSet("resource wizard");
    await files.run(async () => {
      const profile = await loadProfile("work");
      const row = await stageResource(profile, item, ids, options);
      if (!row) return;
      await saveProfile(profile);
      if (options.apply) await planApply({ profile, only: [row] }, files);
    });
    return files;
  }

  test("one of three JSONC servers projects only to Codex and pi without changing other resources", async () => {
    await f.put(
      "servers.jsonc",
      [
        "{ // Select one",
        '  "mcpServers": {',
        '    "first": {"command":"one"},',
        '    "second": {"command":"two", "description":"Demo server","env":{"AHUB_UNKNOWN":"$AHUB_UNKNOWN"}},',
        '    "last": {"command":"three","env":{"TOKEN":"literal-secret"}}',
        "  }",
        "}",
      ].join("\n"),
    );
    const oldPi = { command: "existing", enabled: false };
    await f.put(".pi/agent/mcp.json", { mcpServers: { other: oldPi } });
    const cursor = { mcpServers: { second: { command: "local-cursor" } } };
    await f.put(".cursor/mcp.json", cursor);
    await f.put(".codex/config.toml", '[mcp_servers.other]\ncommand = "old"\n');
    await f.put(".codex/skills/external/SKILL.md", "unchanged");
    const initial = await f.tree();
    const source = { kind: "mcp", path: join(f.root, "servers.jsonc") } as const;
    const items = await inspectResources(await loadProfile("work"), source, targets);
    expect(items.map((item) => item.name)).toEqual(["first", "second", "last"]);
    expect(items[1]).toMatchObject({
      missing: ["AHUB_UNKNOWN"],
      description: "Demo server",
      conflict: false,
    });
    expect(items[2]?.blocked).toContain("Cannot safely store");
    expect(JSON.stringify(items)).not.toContain("literal-secret");
    await expect(plan(items[2]!)).rejects.toThrow("Cannot safely store");
    const preview = await plan(items[1]!);
    expect(preview.blockers).toEqual([]);
    expect(await f.tree()).toEqual(initial);
    const op = await execute(preview);
    expect(JSON.stringify(op)).not.toContain("literal-secret");
    expect((await loadProfile("work")).mcp).toEqual({ second: flags("codex", "pi") });
    const { mcpServers } = await loadWorkspaceMcpCatalog("work");
    expect(Object.keys(mcpServers)).toEqual(["second"]);
    expect(Object.keys(mcpServers.second?.byHarness ?? {})).toEqual(["codex", "pi"]);
    expect(resolveDefinition(mcpServers.second, "cursor")).toBeUndefined();
    expect(await readNativeServers("pi")).toEqual({ second: { command: "two" }, other: oldPi });
    expect((await readNativeServers("codex")).second).toMatchObject({
      command: "two",
      env_vars: ["AHUB_UNKNOWN"],
    });
    expect(await f.read(".cursor/mcp.json")).toBe(JSON.stringify(cursor));
    expect(await f.read(".codex/skills/external/SKILL.md")).toBe("unchanged");
    expect(
      await scanInbox({ profile: await loadProfile("work"), ids: targets }).then((rows) =>
        rows.some((row) => row.name === "second"),
      ),
    ).toBe(false);
    expect((await plan(items[1]!)).changes).toEqual([]);
  });

  test("Inbox MCP copied to another agent retains its source, detects drift and undoes its exception", async () => {
    const original = '[mcp_servers.demo]\ncommand = "source"\nenabled = true\n';
    await f.put(".codex/config.toml", original);
    const [entry] = await scanInbox({ profile: await loadProfile("work"), ids: targets });
    const [item] = await inspectResources(await loadProfile("work"), { kind: "inbox", entry: entry! }, [
      "pi",
    ]);
    await f.put(".codex/config.toml", original.replace("true", "false"));
    await expect(plan(item!, ["pi"])).rejects.toBeInstanceOf(StalePlan);
    await f.put(".codex/config.toml", original);
    const staged = await plan(item!, ["pi"]);
    expect(staged.descriptions.join(" ")).toContain("Keep source local · codex/mcp/demo");
    const op = await execute(staged);
    expect(await f.read(".codex/config.toml")).toBe(original);
    expect(await readNativeServers("pi")).toEqual({ demo: { command: "source" } });
    expect((await loadProfile("work")).mcp.demo).toEqual(flags("pi"));
    expect((await loadWorkspaceMcpCatalog("work")).mcpServers.demo).toEqual({
      byHarness: { pi: { command: "source" } },
    });
    expect((await loadDecisions())[0]).toMatchObject({
      source: "codex",
      name: "demo",
      decision: "local",
    });
    const full = await planApply({ profile: await loadProfile("work") });
    expect(full.files.blockers).toEqual([]);
    expect(full.files.changes).toEqual([]);
    await execute(planRestore(op!), { restore: op });
    expect(await loadDecisions()).toEqual([]);
    expect(await f.read(".codex/config.toml")).toBe(original);
  });

  test("TOML, JSON and YAML compare canonical fields and expose only names", async () => {
    await f.put("native.toml", '[mcp_servers.demo]\ncommand = "tool"\nenv_vars = ["AUTH_TOKEN"]\n');
    await f.put("one.json", {
      command: "tool",
      type: "stdio",
      args: [],
      env: { AUTH_TOKEN: "$" + "{env:AUTH_TOKEN}" },
    });
    const native = (await readMcpInput(join(f.root, "native.toml")))[0]![1];
    const json = (await readMcpInput(join(f.root, "one.json"), "demo"))[0]![1];
    expect(mcpDifferences(native, json)).toEqual([]);
    expect(mcpDifferences({ command: "tool" }, json, "pi")).toEqual([]);
    expect(mcpDifferences({ command: "tool" }, json, "codex")).toEqual(["env"]);
    expect(
      mcpDifferences(
        normalizeServer("server", {
          serverUrl: "https://example.org",
          http_headers: { Demo: "$TOKEN" },
        }),
        { url: "https://example.org", type: "http", headers: { Demo: "$TOKEN" } },
      ),
    ).toEqual([]);
    expect(
      mcpDifferences({ url: "https://example.org", type: "sse" }, { url: "https://example.org" }),
    ).toEqual(["type"]);
    await f.put("servers.yaml", "mcpServers:\n  demo:\n    command: changed\n    args: [--verbose]\n");
    await f.put("hub/workspaces/work/mcp.yaml", {
      mcpServers: {
        demo: {
          command: "original",
          byHarness: { pi: { command: "pi-only" }, claude: { preserveHarnessSettings: true } },
        },
      },
    });
    await f.put("hub/profiles/work.yaml", { name: "work", mcp: { demo: flags("pi") } });
    const source = { kind: "mcp", path: join(f.root, "servers.yaml") } as const;
    const [item] = await inspectResources(await loadProfile("work"), source, targets);
    expect(item?.conflict).toBe(true);
    expect(item?.fields).toContain("profile/pi · command");
    expect(JSON.stringify(item)).not.toContain("pi-only");
    await expect(plan(item!)).rejects.toThrow("Resolve mcp/demo");
    await execute(await plan(item!, ["codex"], { choice: "replace" }));
    const server = (await loadWorkspaceMcpCatalog("work")).mcpServers.demo!;
    expect(resolveDefinition(server, "codex")).toEqual({ command: "changed", args: ["--verbose"] });
    expect(resolveDefinition(server, "pi")).toEqual({ command: "pi-only" });
    expect(resolveDefinition(server, "cursor")).toEqual({ command: "original" });
    expect(resolveDefinition(server, "claude")).toEqual({ preserveHarnessSettings: true });
    expect((await loadProfile("work")).mcp.demo).toEqual(flags("codex", "pi"));
  });

  test("embedded references compare across native formats while preserving variable boundaries", () => {
    expect(
      mcpDifferences(
        {
          url: "https://api.example.org/${ORG}/${env:APP}",
          headers: { Authorization: "Bearer ${API_TOKEN}" },
        },
        { url: "https://api.example.org/$ORG/$APP", headers: { Authorization: "Bearer $API_TOKEN" } },
      ),
    ).toEqual([]);
    expect(
      mcpDifferences(
        { command: "x", args: ["--token=${TOKEN}"], env: { BIN: "${env:ROOT}/bin" } },
        { command: "x", args: ["--token=$TOKEN"], env: { BIN: "$ROOT/bin" } },
      ),
    ).toEqual([]);
    expect(
      mcpDifferences(
        { command: "x", args: ["${TOKEN}suffix"] },
        { command: "x", args: ["$TOKENsuffix"] },
      ),
    ).toEqual(["args"]);
  });

  test("keep preserves malformed local MCP and records the project-specific disabled flag", async () => {
    const project = await realpath(f.cwd);
    const broken = { command: "bad", url: "https://both.example" };
    await f.put(".pi/agent/mcp.json", { mcpServers: { demo: broken } });
    await f.put(".claude/.claude.json", {
      mcpServers: { demo: { command: "private" } },
      projects: { [project]: { disabledMcpServers: ["demo"] } },
    });
    await f.put("project/in.json", { mcpServers: { demo: { command: "new" } } });
    const ids: HarnessId[] = ["pi", "claude", "codex"];
    const profile = await loadProfile("work");
    const incoming = await scanInbox({ profile, ids, project });
    expect(incoming.find((entry) => entry.source === "claude")?.fingerprint).toBe(
      mcpFingerprint(false, { command: "private" }),
    );
    const [item] = await inspectResources(profile, { kind: "mcp", path: join(project, "in.json") }, ids);
    expect(item?.fields).toContain("pi · invalid local definition");
    const preview = await plan(item!, ids, { choice: "keep", apply: true, project });
    expect(preview.blockers).toEqual([]);
    await execute(preview);
    const decisions = await loadDecisions();
    for (const entry of incoming)
      expect(decisions.find((d) => d.source === entry.source)).toMatchObject({
        fingerprint: entry.fingerprint,
        decision: "local",
      });
    expect(decisions).toHaveLength(2);
    expect((await readNativeServers("pi")).demo).toEqual(broken);
    expect((await readNativeServers("codex")).demo).toMatchObject({ command: "new" });
  });

  test("flat definition and catalog defaults can be saved without changing the original server", async () => {
    await f.put("one.yaml", "command: tool\n");
    await f.put("hub/catalog/mcp.yaml", { mcpServers: { demo: { command: "tool" } } });
    const source = { kind: "mcp", path: join(f.root, "one.yaml"), name: "demo" } as const;
    const [item] = await inspectResources(await loadProfile("work"), source, targets);
    expect(item?.conflict).toBe(false);
    await execute(await plan(item!, targets, {}));
    expect((await loadProfile("work")).mcp.demo).toEqual(flags("codex", "pi"));
    expect(await readNativeServers("pi")).toEqual({});
    expect(await loadWorkspaceMcpCatalog("work")).toEqual({ mcpServers: {} });
    await execute(await plan(item!, ["pi"], { as: "demo-copy", apply: true }));
    expect(await readNativeServers("pi")).toEqual({ "demo-copy": { command: "tool" } });
    await expect(plan(item!, ["pi"], { as: "demo-copy" })).rejects.toThrow("Name already in use");
  });

  test("package comparison includes nested scripts, permissions, link text and extra files", async () => {
    const source = join(f.root, "project/demo");
    const dest = join(f.root, "hub/workspaces/work/skills/demo");
    for (const dir of ["project/demo", "hub/workspaces/work/skills/demo"]) {
      await f.put(dir + "/SKILL.md", "---\ndescription: Use the demo\n---");
      await f.put(dir + "/scripts/run", "same content");
      await f.put(dir + "/scripts/main", dir);
    }
    await chmod(join(source, "scripts/run"), 0o755);
    await chmod(join(dest, "scripts/run"), 0o644);
    await symlink("scripts/main", join(source, "link"));
    await symlink("scripts/run", join(dest, "link"));
    await f.put("project/demo/.meta", "extra");
    expect(await skillDifferences(source, dest)).toEqual([
      ".meta (only one package)",
      "link (link)",
      "scripts/main (content)",
      "scripts/run (permissions)",
    ]);
    const [item] = await inspectResources(
      await loadProfile("work"),
      { kind: "skill", path: source },
      targets,
    );
    expect(item).toMatchObject({
      conflict: true,
      description: "Use the demo",
      name: "demo",
      hasCurrent: true,
    });
    const initial = await f.tree();
    await expect(plan(item!)).rejects.toThrow("Resolve skill/demo");
    expect((await plan(item!, targets, { choice: "defer" })).changes).toEqual([]);
    const replace = await plan(item!, targets, { choice: "replace", apply: true });
    expect(await f.tree()).toEqual(initial);
    expect(replace.blockers).toEqual([]);
    const op = await execute(replace);
    expect(await skillDifferences(source, dest)).toEqual([]);
    expect(await readlink(join(dest, "link"))).toBe("scripts/main");
    expect(await f.read(".codex/skills/demo/scripts/main")).toBe("project/demo");
    await execute(planRestore(op!), { restore: op });
    expect(await f.read("hub/workspaces/work/skills/demo/scripts/main")).toBe(
      "hub/workspaces/work/skills/demo",
    );
    const alternate = await plan(item!, targets, { as: "demo-copy" });
    await execute(alternate);
    expect(skillVersion(join(f.root, "hub/workspaces/work/skills/demo-copy"))).toBe(
      skillVersion(source),
    );
    expect(skillVersion(dest)).not.toBe(skillVersion(source));
  });

  test("Inbox package can become its own client projection and be rolled back", async () => {
    await f.put(".cursor/skills/demo/SKILL.md", "inbox");
    await f.put(".cursor/skills/demo/scripts/run", "nested");
    const profile = await loadProfile("work");
    const [entry] = await scanInbox({ profile, ids: ["cursor"] });
    const [item] = await inspectResources(profile, { kind: "inbox", entry: entry! }, ["cursor", "pi"]);
    const preview = await plan(item!, ["cursor", "pi"]);
    expect(preview.blockers).toEqual([]);
    expect((await lstat(entry!.path)).isDirectory()).toBe(true);
    const op = await execute(preview);
    expect((await lstat(entry!.path)).isSymbolicLink()).toBe(true);
    expect(await f.read(".pi/agent/skills/demo/scripts/run")).toBe("nested");
    expect((await loadProfile("work")).skills.demo).toEqual(flags("cursor", "pi"));
    await execute(planRestore(op!), { restore: op });
    expect((await lstat(entry!.path)).isDirectory()).toBe(true);
    expect(await f.read(".cursor/skills/demo/scripts/run")).toBe("nested");
  });

  test("keep, explicit current and an exception never replace an unselected version", async () => {
    await f.put("hub/workspaces/work/skills/demo/SKILL.md", "saved");
    await f.put(".codex/skills/demo/SKILL.md", "external");
    await f.put(".pi/agent/skills/demo/SKILL.md", "pinned");
    const profile = await loadProfile("work");
    const entries = await scanInbox({ profile, ids: targets });
    const codex = entries.find((entry) => entry.source === "codex")!;
    const pi = entries.find((entry) => entry.source === "pi")!;
    await saveDecision(pi, "local");
    const [item] = await inspectResources(profile, { kind: "inbox", entry: codex }, targets);
    expect(item?.fields).toContain("pi · SKILL.md (content)");
    const keep = await plan(item!, targets, { choice: "keep", apply: true });
    expect(keep.changes).toEqual([]);
    expect(keep.warnings.join(" ")).toContain("Keeping");
    const replace = await plan(item!, targets, { choice: "current", apply: true });
    expect(replace.blockers).toEqual([]);
    await execute(replace);
    expect(await f.read(".codex/skills/demo/SKILL.md")).toBe("saved");
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("pinned");
    expect((await loadProfile("work")).skills.demo).toEqual(flags("codex"));
  });

  test("shared cleanup is separate and a stale package invalidates the review", async () => {
    await f.put(".agents/skills/demo/SKILL.md", "shared");
    const profile = await loadProfile("work");
    const [entry] = await scanInbox({ profile, ids: targets });
    const source = { kind: "inbox", entry: entry! } as const;
    const [item] = await inspectResources(profile, source, targets);
    const saved = await plan(item!, targets, {});
    expect(saved.warnings.join(" ")).toContain("Shared skill kept");
    expect(saved.edits.has(entry!.path)).toBe(false);
    expect(await saved.run(loadDecisions)).toMatchObject([
      { source: "agents", name: "demo", decision: "local" },
    ]);
    const moved = await plan(item!, targets, { moveShared: true, apply: true });
    expect(moved.descriptions.join(" ")).toContain("affects other clients");
    expect(moved.edits.get(entry!.path)?.image.type).toBe("absent");
    await f.put(".agents/skills/demo/run.sh", "late");
    await expect(execute(moved)).rejects.toBeInstanceOf(StalePlan);
    await expect(plan(item!)).rejects.toBeInstanceOf(StalePlan);
    const [fresh] = await scanInbox({ profile, ids: targets });
    const [freshItem] = await inspectResources(profile, { kind: "inbox", entry: fresh! }, targets);
    await execute(await plan(freshItem!, targets, { moveShared: true, apply: true }));
    expect(await f.read(".pi/agent/skills/demo/run.sh")).toBe("late");
    expect(await f.tree(join(f.root, ".agents/skills"))).toEqual({});
  });

  test("library installs are independent and a replacement cannot affect an unselected link", async () => {
    await f.put("hub/library/skills/demo/SKILL.md", "library");
    const [item] = await inspectResources(
      await loadProfile("work"),
      { kind: "library", path: "demo" },
      targets,
    );
    await execute(await plan(item!));
    await f.put("hub/library/skills/demo/SKILL.md", "changed later");
    expect(await f.read(".codex/skills/demo/SKILL.md")).toBe("library");
    const [update] = await inspectResources(
      await loadProfile("work"),
      { kind: "library", path: "demo" },
      targets,
    );
    const scoped = await plan(update!, ["codex"], { choice: "replace", apply: true });
    expect(scoped.blockers.join(" ")).toContain(".pi/agent/skills/demo");
    await expect(execute(scoped)).rejects.toThrow();
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("library");
  });

  test("external links are replaced as links, preserving their target", async () => {
    await f.put("project/demo/SKILL.md", "external");
    await mkdir(join(f.root, ".codex/skills"), { recursive: true });
    await symlink("../../project/demo", join(f.root, ".codex/skills/demo"));
    const profile = await loadProfile("work");
    const [entry] = await scanInbox({ profile, ids: targets });
    const [item] = await inspectResources(profile, { kind: "inbox", entry: entry! }, targets);
    await execute(await plan(item!, ["codex"]));
    expect(await f.read("project/demo/SKILL.md")).toBe("external");
    expect(await readlink(entry!.path)).toContain("hub/workspaces/work/skills/demo");
  });
});
