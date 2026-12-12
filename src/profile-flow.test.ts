import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Profile } from "./types.ts";
import { fixture, flags } from "./fixture.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let root: string;
const put = (path: string, value: unknown) => f.put(path, value);
const read = (path: string) => f.read(path);

async function cli(...args: string[]) {
  const { code, out, err } = await f.run(args);
  if (code !== 0)
    throw new Error(`${args.join(" ")} exited ${code}\n${out}\n${err}`);
  return out;
}

beforeEach(async () => {
  f = await fixture();
  root = f.root;
  await put("hub/config.yaml", {
    harnesses: flags("cursor", "codex", "claude"),
  });
});
afterEach(() => f.clean());

test("diff and apply select the target workspace, including copied and incoming skills", async () => {
  for (const name of ["stable", "lab"]) {
    await put(`hub/profiles/${name}.yaml`, {
      name,
      skills: { review: flags("cursor") },
    });
    await put(`hub/workspaces/${name}/skills/review/SKILL.md`, name);
  }
  await cli("apply", "stable");
  await put("hub/profiles/lab.yaml", {
    name: "lab",
    skills: { review: flags("cursor"), exclusive: flags("cursor") },
  });
  await put("hub/workspaces/lab/skills/exclusive/SKILL.md", "exclusive");
  await put(".cursor/skills/incoming/SKILL.md", "incoming");
  const before = await cli("diff", "lab", "--external", "import");
  expect(await read(".cursor/skills/review/SKILL.md")).toBe("stable");
  expect(JSON.parse(await read("hub/state.json")).activeProfile).toBe("stable");
  const after = await cli("apply", "lab", "--external", "import");
  for (const name of ["review", "exclusive", "incoming"]) {
    expect(before).toContain(`cursor/skill/${name} would-enable`);
    expect(after).toContain(`cursor/skill/${name} enable`);
    expect(await realpath(join(root, ".cursor/skills", name))).toBe(
      await realpath(join(root, "hub/workspaces/lab/skills", name)),
    );
  }
  expect(await read(".cursor/skills/review/SKILL.md")).toBe("lab");
  expect(await cli("diff", "lab")).not.toContain(
    "cursor/skill/review would-enable",
  );
});

test("switches existing JSON and TOML MCP definitions and keeps harness-specific settings", async () => {
  for (const name of ["stable", "lab"]) {
    await put(`hub/profiles/${name}.yaml`, {
      name,
      mcp: { docs: flags("cursor", "codex") },
    });
    await put(`hub/workspaces/${name}/mcp.yaml`, {
      mcpServers: {
        docs:
          name === "lab"
            ? { url: "https://lab.invalid", headers: { "X-Team": "lab" } }
            : { command: "stable", args: ["docs"], env: { STAGE: "stable" } },
      },
    });
  }
  await put(
    ".codex/config.toml",
    '# keep\n[mcp_servers.docs]\ncommand = "stable"\nargs = [\n  "docs",\n]\nstartup_timeout_sec = 30\n\n[mcp_servers.docs.env]\nSTAGE = "stable"\n\n[other]\nkept = true\n',
  );
  await put(".cursor/mcp.json", {
    theme: "dark",
    mcpServers: {
      docs: {
        command: "stable",
        args: ["docs"],
        env: { STAGE: "stable" },
        timeout: 30,
      },
    },
  });
  await cli("apply", "stable");
  const preview = await cli("diff", "lab");
  expect(preview).toContain("cursor/mcp/docs would-enable");
  expect(preview).toContain("codex/mcp/docs would-enable");
  await cli("apply", "lab");
  expect(JSON.parse(await read(".cursor/mcp.json"))).toEqual({
    theme: "dark",
    mcpServers: {
      docs: {
        url: "https://lab.invalid",
        headers: { "X-Team": "lab" },
        timeout: 30,
      },
    },
  });
  const toml = await read(".codex/config.toml");
  const parsed = Bun.TOML.parse(toml) as {
    mcp_servers: { docs: Record<string, unknown> };
  };
  expect(parsed.mcp_servers.docs).toMatchObject({
    url: "https://lab.invalid",
    http_headers: { "X-Team": "lab" },
    startup_timeout_sec: 30,
  });
  for (const key of ["command", "args", "env"])
    expect(parsed.mcp_servers.docs).not.toHaveProperty(key);
  expect(toml).toContain("# keep");
  expect(toml).toContain("[other]\nkept = true");
  await cli("apply", "lab");
  expect(await read(".codex/config.toml")).toBe(toml);
});

test("first migration and profile save preserve per-harness skills, MCP and plugins on apply", async () => {
  await put(".cursor/skills/local/SKILL.md", "cursor only");
  await put(".cursor/mcp.json", {
    mcpServers: {
      docs: { command: "docs" },
      paused: { command: "paused", enabled: false },
    },
  });
  await put(".claude/plugins/installed_plugins.json", {
    plugins: {
      "review@demo": [{ scope: "user", installPath: join(root, "plugin") }],
    },
  });
  await put("plugin/skills/inherited/SKILL.md", "from plugin");
  await put(".claude/settings.json", {
    enabledPlugins: { "review@demo": true },
  });
  await cli("init");
  await cli("migrate");
  await cli("migrate"); // repeating onboarding must keep the original matrix
  await cli("import-mcp");
  await cli("profile", "save", "stable");
  const profile: Profile = parseYaml(await read("hub/profiles/stable.yaml"));
  expect(profile.skills).toEqual({ local: flags("cursor") });
  expect(profile.mcp).toEqual({ docs: flags("cursor"), paused: flags() });
  expect(profile.plugins?.["review@demo"]?.claude).toBe(true);
  await cli("apply", "stable", "--project", root);
  expect(await read(".cursor/skills/local/SKILL.md")).toBe("cursor only");
  expect(existsSync(join(root, ".codex/skills/local"))).toBe(false);
  expect(
    JSON.parse(await read(".claude/settings.json")).enabledPlugins[
      "review@demo"
    ],
  ).toBe(true);
  await cli("profile", "seed-lab");
  expect(parseYaml(await read("hub/profiles/lab.yaml")).plugins).toEqual(
    profile.plugins,
  );
});

test("a snapshot of an active private skill works under a new profile name", async () => {
  await put("hub/profiles/stable.yaml", {
    name: "stable",
    skills: { review: flags("cursor") },
  });
  await put("hub/workspaces/stable/skills/review/SKILL.md", "private");
  await cli("apply", "stable");
  await cli("profile", "save", "snapshot");
  await cli("apply", "snapshot");
  expect(await read("hub/workspaces/snapshot/skills/review/SKILL.md")).toBe(
    "private",
  );
  expect(await realpath(join(root, ".cursor/skills/review"))).toBe(
    await realpath(join(root, "hub/workspaces/snapshot/skills/review")),
  );
});

test("a saved MCP snapshot restores a shared server after a different workspace used it", async () => {
  await put(".cursor/mcp.json", {
    mcpServers: { docs: { url: "https://stable.invalid" } },
  });
  await put("hub/profiles/lab.yaml", {
    name: "lab",
    mcp: { docs: flags("cursor") },
  });
  await put("hub/workspaces/lab/mcp.yaml", {
    mcpServers: { docs: { url: "https://lab.invalid" } },
  });
  await cli("profile", "save", "snapshot");
  await cli("apply", "lab");
  await cli("apply", "snapshot");
  expect(JSON.parse(await read(".cursor/mcp.json")).mcpServers.docs.url).toBe(
    "https://stable.invalid",
  );
});

test("sync --apply restores projections after removing an identical external copy", async () => {
  await put("hub/profiles/lab.yaml", {
    name: "lab",
    skills: { review: flags("cursor") },
  });
  await put("hub/workspaces/lab/skills/review/SKILL.md", "same");
  await cli("apply", "lab");
  await rm(join(root, ".cursor/skills/review"));
  await put(".cursor/skills/review/SKILL.md", "same");
  await cli("sync", "--apply");
  expect(await realpath(join(root, ".cursor/skills/review"))).toBe(
    await realpath(join(root, "hub/workspaces/lab/skills/review")),
  );
});

test("diff and apply prune a harness link when its workspace source is also pruned", async () => {
  await put("hub/profiles/lab.yaml", { name: "lab" });
  await put("hub/library/skills/old/SKILL.md", "old");
  await mkdir(join(root, "hub/workspaces/lab/skills"), { recursive: true });
  const link = join(root, "hub/workspaces/lab/skills/old");
  await symlink(join(root, "hub/library/skills/old"), link);
  await mkdir(join(root, ".cursor/skills"), { recursive: true });
  await symlink(link, join(root, ".cursor/skills/old"));
  expect(await cli("diff", "lab")).toContain("cursor/skill/old would-disable");
  expect(await cli("apply", "lab")).toContain("cursor/skill/old disable");
});

test("first migration preserves shared linked skill sources and their membership", async () => {
  await put("external/review/SKILL.md", "external package");
  await mkdir(join(root, ".agents"), { recursive: true });
  await symlink(join(root, "external"), join(root, ".agents/skills"));
  await cli("init");
  await cli("migrate");
  await cli("profile", "save", "stable");
  await cli("apply", "stable");
  expect(await read("external/review/SKILL.md")).toBe("external package");
  expect(await read(".cursor/skills/review/SKILL.md")).toBe("external package");
});

test("first migration leaves different same-name packages on their original harnesses", async () => {
  await put(".cursor/skills/review/SKILL.md", "cursor version");
  await put(".codex/skills/review/SKILL.md", "codex version");
  await cli("init");
  const result = await cli("migrate");
  expect(result).toContain(join(root, ".cursor/skills/review"));
  expect(result).toContain(join(root, ".codex/skills/review"));
  await cli("profile", "save", "stable");
  await cli("apply", "stable", "--external", "keep");
  expect(await read(".cursor/skills/review/SKILL.md")).toBe("cursor version");
  expect(await read(".codex/skills/review/SKILL.md")).toBe("codex version");
});

test("snapshots preserve harness-specific MCP definitions and keep URL credentials in place", async () => {
  const url = "https://local:example-password@test.invalid/docs";
  const cursor = {
    mcpServers: { docs: { command: "cursor-docs" }, remote: { url } },
  };
  const claude = { mcpServers: { docs: { command: "claude-docs" } } };
  await put(".cursor/mcp.json", cursor);
  await put(".claude.json", claude);
  await put("hub/workspaces/stable/mcp.yaml", { mcpServers: { docs: { command: "previous" } } });
  await cli("profile", "save", "stable");
  const catalog = "hub/workspaces/stable/mcp.yaml";
  if (existsSync(join(root, catalog)))
    expect(await read(catalog)).not.toContain("example-password");
  await cli("apply", "stable");
  expect(JSON.parse(await read(".cursor/mcp.json"))).toEqual(cursor);
  expect(JSON.parse(await read(".claude.json"))).toEqual(claude);
});

test("switching back to a profile restores its fallback MCP definition", async () => {
  await put("hub/catalog/mcp.yaml", { mcpServers: { docs: { command: "shared-docs" } } });
  await put("hub/workspaces/lab/mcp.yaml", { mcpServers: { docs: { command: "lab-docs" } } });
  for (const name of ["stable", "lab"]) {
    await put(`hub/profiles/${name}.yaml`, { name, mcp: { docs: flags("cursor") } });
  }
  await cli("apply", "stable");
  await cli("apply", "lab");
  expect(await cli("diff", "stable")).toContain("cursor/mcp/docs would-enable");
  await cli("apply", "stable");
  expect(JSON.parse(await read(".cursor/mcp.json")).mcpServers.docs.command).toBe("shared-docs");
});

test("Antigravity projects skills and toggles native MCP entries across profiles", async () => {
  const config = ".gemini/config/mcp_config.json";
  await put("hub/config.yaml", { harnesses: flags("antigravity") });
  await put(config, "");
  await put("hub/workspaces/work/skills/review/SKILL.md", "review");
  await put("hub/workspaces/work/mcp.yaml", {
    mcpServers: { docs: { url: "https://example.org/mcp" } },
  });
  await put("hub/profiles/work.yaml", {
    name: "work", skills: { review: flags("antigravity") }, mcp: { docs: flags("antigravity") },
  });
  await put("hub/profiles/empty.yaml", { name: "empty" });
  await cli("apply", "work");
  expect(await read(".gemini/config/skills/review/SKILL.md")).toBe("review");
  const native = JSON.parse(await read(config));
  expect(native.mcpServers.docs.serverUrl).toBe("https://example.org/mcp");
  native.mcpServers.docs.timeoutSeconds = 33;
  await put(config, native);
  await cli("apply", "empty");
  expect(existsSync(join(root, ".gemini/config/skills/review"))).toBe(false);
  expect(JSON.parse(await read(config)).mcpServers.docs.disabled).toBe(true);
  await cli("apply", "work");
  expect(JSON.parse(await read(config)).mcpServers.docs).toEqual({
    serverUrl: "https://example.org/mcp", timeoutSeconds: 33, disabled: false,
  });
});

test("same-name $ENV refs inherit across Antigravity, Cursor, and Codex and survive profile save", async () => {
  await put("hub/config.yaml", {
    harnesses: flags("antigravity", "cursor", "codex"),
  });
  await put("hub/workspaces/work/mcp.yaml", {
    mcpServers: {
      tracker: {
        command: "bun",
        args: ["run", "index.ts"],
        env: {
          TRACKER_TOKEN: "$TRACKER_TOKEN",
          TRACKER_BASE_URL: "https://tracker.invalid/api/v1",
        },
      },
    },
  });
  await put("hub/profiles/work.yaml", {
    name: "work",
    mcp: { tracker: flags("antigravity", "cursor", "codex") },
  });

  await cli("apply", "work");

  expect(
    JSON.parse(await read(".gemini/config/mcp_config.json")).mcpServers.tracker.env,
  ).toEqual({ TRACKER_BASE_URL: "https://tracker.invalid/api/v1" });
  expect(
    JSON.parse(await read(".cursor/mcp.json")).mcpServers.tracker.env,
  ).toEqual({ TRACKER_BASE_URL: "https://tracker.invalid/api/v1" });
  const codex = Bun.TOML.parse(await read(".codex/config.toml")) as {
    mcp_servers: { tracker: Record<string, unknown> };
  };
  expect(codex.mcp_servers.tracker).toMatchObject({
    env_vars: ["TRACKER_TOKEN"],
    env: { TRACKER_BASE_URL: "https://tracker.invalid/api/v1" },
  });

  expect(await cli("diff", "work")).not.toContain("would-enable");

  await cli("profile", "save", "work");
  const saved = parseYaml(await read("hub/workspaces/work/mcp.yaml"));
  expect(saved.mcpServers.tracker.env).toEqual({
    TRACKER_TOKEN: "$TRACKER_TOKEN",
    TRACKER_BASE_URL: "https://tracker.invalid/api/v1",
  });
});

test("a disabled server with common settings restores the captured connection work → lab → work", async () => {
  const ids = flags("cursor", "codex", "pi");
  await put("hub/config.yaml", { harnesses: ids });
  const work = { command: "work-command", args: ["--stage", "work"], env: { STAGE: "work" } };
  await put(".cursor/mcp.json", { mcpServers: { demo: { ...work, timeout: 42 } } });
  await put(".pi/agent/mcp.json", { mcpServers: { demo: { ...work, enabled: false, custom: "kept" } } });
  await put(
    ".codex/config.toml",
    '[mcp_servers.demo]\ncommand="work-command"\nargs=["--stage", "work"]\nenv={STAGE="work"}\nstartup_timeout_sec=7\n',
  );
  const project = await realpath(f.cwd);
  const slug = project.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-/, "");
  const disabled = ".cursor/projects/" + slug + "/mcp-disabled.json";
  await put(disabled, ["demo"]);
  await cli("profile", "save", "work", "--project", project);
  expect(parseYaml(await read("hub/workspaces/work/mcp.yaml")).mcpServers.demo).toEqual(work);
  await put("hub/profiles/lab.yaml", { name: "lab", mcp: { demo: ids } });
  await put("hub/workspaces/lab/mcp.yaml", {
    mcpServers: { demo: { command: "lab-command", args: ["--lab"], env: { MODE: "test" } } },
  });
  for (const name of ["work", "lab"]) await cli("apply", name, "--project", project);
  expect(JSON.parse(await read(".pi/agent/mcp.json")).mcpServers.demo.command).toBe("lab-command");
  const preview = await cli("diff", "work", "--project", project);
  expect(preview).toMatch(/pi\/mcp\/demo .*update .*command/);
  await cli("apply", "work", "--project", project);
  expect(JSON.parse(await read(".pi/agent/mcp.json")).mcpServers.demo).toEqual({
    ...work,
    enabled: false,
    custom: "kept",
  });
  expect(JSON.parse(await read(".cursor/mcp.json")).mcpServers.demo).toEqual({ ...work, timeout: 42 });
  expect(JSON.parse(await read(disabled))).toEqual(["demo"]);
  expect(Bun.TOML.parse(await read(".codex/config.toml"))).toMatchObject({
    mcp_servers: { demo: { ...work, startup_timeout_sec: 7 } },
  });
  expect(await cli("diff", "work", "--project", project)).toContain("(no changes)");
});

test("disabled MCP projection respects credentials and local-only settings and leaves missing servers absent", async () => {
  await put("hub/config.yaml", { harnesses: flags("pi", "codex") });
  await put("hub/profiles/p.yaml", { name: "p", mcp: { docs: flags(), absent: flags(), global: flags() } });
  const local = "hub/workspaces/p/mcp.yaml";
  const absent = { type: "sse", url: "https://example.invalid/events" };
  await put(local, { mcpServers: { docs: { command: "target" }, absent } });
  await put("hub/catalog/mcp.yaml", { mcpServers: { global: { command: "default" } } });
  const pi = ".pi/agent/mcp.json";
  const docs = { command: "local", env: { TOKEN: "SECRET_MARKER" }, enabled: false };
  const global = { command: "mine", enabled: false };
  await put(pi, { mcpServers: { docs, global } });
  const before = await f.tree();
  const result = await f.run(["apply", "p"]);
  expect(result.code).toBe(2);
  expect(result.out).toContain("Cannot safely replace");
  expect(result.out + result.err).not.toContain("SECRET_MARKER");
  expect(await f.tree()).toEqual(before);
  await cli("apply", "p", "--external", "keep");
  await put(local, { mcpServers: { docs: { preserveHarnessSettings: true }, absent } });
  expect(await cli("apply", "p")).toContain("local only");
  expect(JSON.parse(await read(pi))).toEqual({ mcpServers: { docs, global } });
  expect(existsSync(join(root, ".codex/config.toml"))).toBe(false);
});

test("overwriting a snapshot preserves unmanaged flags, overrides and private resources", async () => {
  const both = flags("codex", "pi");
  await put("hub/config.yaml", { harnesses: both });
  await put(
    ".codex/config.toml",
    '[mcp_servers.demo]\ncommand="codex-demo"\n[mcp_servers.private]\ncommand="only-codex"\n[mcp_servers.paused]\ncommand="codex-paused"\nenabled=false\n',
  );
  await put(".codex/skills/foo/SKILL.md", "private");
  const pi = ".pi/agent/mcp.json";
  await put(pi, { mcpServers: { demo: { command: "pi-demo" }, paused: { command: "pi-paused" } } });
  await cli("profile", "save", "work");
  await put("hub/config.yaml", { harnesses: flags("pi") });
  await put(pi, { mcpServers: { demo: { command: "pi-new" }, paused: { command: "pi-paused" } } });
  const before = await f.tree();
  const preview = await cli("profile", "save", "work", "--dry-run");
  expect(preview).toContain("codex");
  expect(preview).toContain("pi/demo");
  expect(await f.tree()).toEqual(before);
  await cli("profile", "save", "work");
  const profile = parseYaml(await read("hub/profiles/work.yaml"));
  expect(profile.skills.foo).toEqual(flags("codex"));
  expect(profile.mcp.demo).toEqual(both);
  expect(profile.mcp.private).toEqual(flags("codex"));
  expect(profile.mcp.paused).toEqual(flags("pi"));
  const catalog = parseYaml(await read("hub/workspaces/work/mcp.yaml")).mcpServers;
  expect(catalog.demo.byHarness).toEqual({ codex: { command: "codex-demo" }, pi: { command: "pi-new" } });
  expect(catalog.paused.byHarness.codex.command).toBe("codex-paused");
  await put("hub/config.yaml", { harnesses: both });
  const diff = await cli("diff", "work", "--external", "keep");
  expect(diff).not.toContain("codex/mcp/demo would-disable");
  expect(diff).not.toContain("codex/mcp/private would-disable");
  expect(diff).not.toContain("codex/mcp/paused would-disable");
});

for (const withPiOverride of [false, true]) {
  test(
    "resaving keeps Codex inheriting the global MCP " +
      (withPiOverride ? "beside a pi override" : "without a local definition"),
    async () => {
      const both = flags("codex", "pi");
      const company = { command: "company-tool", args: ["--config", "company"] };
      const local = "hub/workspaces/work/mcp.yaml";
      const catalog = "hub/catalog/mcp.yaml";
      await put("hub/config.yaml", { harnesses: both });
      await put("hub/profiles/work.yaml", { name: "work", mcp: { demo: both } });
      await put(catalog, { mcpServers: { demo: company } });
      if (withPiOverride)
        await put(local, { mcpServers: { demo: { byHarness: { pi: { command: "pi-before" } } } } });
      await cli("apply", "work");
      const original = await read(".codex/config.toml");
      await put("hub/config.yaml", { harnesses: flags("pi") });
      await put(".pi/agent/mcp.json", { mcpServers: { demo: { command: "pi-only" } } });
      const before = await f.tree();
      expect(await cli("profile", "save", "work", "--dry-run")).toContain("codex");
      expect(await f.tree()).toEqual(before);
      await cli("profile", "save", "work");
      expect(parseYaml(await read(local)).mcpServers.demo).toEqual({
        byHarness: { pi: { command: "pi-only" } },
      });
      expect(parseYaml(await read("hub/profiles/work.yaml")).mcp.demo).toEqual(both);
      await put("hub/config.yaml", { harnesses: both });
      expect(await cli("diff", "work")).toContain("(no changes)");
      await cli("apply", "work");
      expect(await read(".codex/config.toml")).toBe(original);
      const updated = { ...company, command: "company-v2" };
      await put(catalog, { mcpServers: { demo: updated } });
      expect(await cli("diff", "work")).toContain("codex/mcp/demo would-enable");
      await cli("apply", "work");
      expect(Bun.TOML.parse(await read(".codex/config.toml"))).toMatchObject({
        mcp_servers: { demo: updated },
      });
      expect(JSON.parse(await read(".pi/agent/mcp.json")).mcpServers.demo).toEqual({ command: "pi-only" });
    },
    15000,
  );
}
