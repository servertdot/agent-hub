import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { HARNESSES, type HarnessId, type Profile } from "./types.ts";

let root: string;
const flags = (...enabled: HarnessId[]) =>
  Object.fromEntries(
    HARNESSES.map((id) => [id, enabled.includes(id)]),
  ) as Record<HarnessId, boolean>;

async function put(path: string, value: unknown) {
  const dest = join(root, path);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(
    dest,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

async function read(path: string) {
  return readFile(join(root, path), "utf8");
}

async function cli(...args: string[]) {
  const proc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "cli.ts"), ...args],
    {
      env: {
        ...process.env,
        HOME: root,
        AGENT_HUB_DIR: join(root, "hub"),
        CLAUDE_CONFIG_DIR: join(root, ".claude"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(`${args.join(" ")} exited ${code}\n${out}\n${err}`);
  return out;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ahub-flow-"));
  await put("hub/config.yaml", {
    harnesses: flags("cursor", "codex", "claude"),
  });
});
afterEach(() => rm(root, { recursive: true, force: true }));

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
  const before = await cli("diff", "lab");
  expect(await read(".cursor/skills/review/SKILL.md")).toBe("stable");
  expect(JSON.parse(await read("hub/state.json")).activeProfile).toBe("stable");
  const after = await cli("apply", "lab");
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
  await cli("apply", "stable");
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
  await cli("apply", "stable");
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
