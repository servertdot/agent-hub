import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import {
  copyMcpBetweenProfiles,
  loadWorkspaceMcpCatalog,
  saveWorkspaceMcpCatalog,
} from "./profile-mcp.ts";
import { loadProfile, saveProfile } from "./config.ts";
import { hubWorkspaceMcpPath } from "./paths.ts";

describe("copyMcpBetweenProfiles", () => {
  let home: string;
  let prevHome: string | undefined;
  let prevHub: string | undefined;

  beforeEach(async () => {
    home = join(
      tmpdir(),
      `agent-hub-mcp-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    await mkdir(home, { recursive: true });
    prevHome = process.env.HOME;
    prevHub = process.env.AGENT_HUB_DIR;
    process.env.HOME = home;
    process.env.AGENT_HUB_DIR = join(home, ".agent-hub");
    await mkdir(join(home, ".agent-hub", "profiles"), { recursive: true });
    await mkdir(join(home, ".agent-hub", "catalog"), { recursive: true });
    await writeFile(
      join(home, ".agent-hub", "catalog", "mcp.yaml"),
      "mcpServers:\n  global-only:\n    command: npx\n    args: [global-mcp]\n",
      "utf8",
    );
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevHub === undefined) delete process.env.AGENT_HUB_DIR;
    else process.env.AGENT_HUB_DIR = prevHub;
  });

  test("copies workspace MCP def and flags into target profile", async () => {
    await saveProfile({
      name: "lab",
      skills: {},
      mcp: {
        "local-server": {
          cursor: true,
          claude: false,
          codex: false,
          pi: true,
          omp: false,
          antigravity: false,
        },
      },
    });
    await saveProfile({
      name: "test",
      skills: {},
      mcp: {},
    });
    await saveWorkspaceMcpCatalog("lab", {
      mcpServers: {
        "local-server": {
          command: "node",
          args: ["server.js"],
          env: { TOKEN: "$TOKEN" },
        },
      },
    });

    const { copied, skipped } = await copyMcpBetweenProfiles({
      fromProfile: "lab",
      toProfile: "test",
      names: ["local-server"],
    });
    expect(copied).toEqual(["local-server"]);
    expect(skipped).toEqual([]);
    expect(existsSync(hubWorkspaceMcpPath("test"))).toBe(true);

    const toCat = await loadWorkspaceMcpCatalog("test");
    expect(toCat.mcpServers["local-server"]?.command).toBe("node");
    expect(toCat.mcpServers["local-server"]?.env?.TOKEN).toBe("$TOKEN");

    const toProfile = await loadProfile("test");
    expect(toProfile.mcp["local-server"]?.pi).toBe(true);
    expect(toProfile.mcp["local-server"]?.cursor).toBe(true);

    const fromCat = await loadWorkspaceMcpCatalog("lab");
    expect(fromCat.mcpServers["local-server"]).toBeTruthy();
  });

  test("copies global-catalog def when only flags live on source profile", async () => {
    await saveProfile({
      name: "lab",
      skills: {},
      mcp: {
        "global-only": {
          cursor: false,
          claude: true,
          codex: false,
          pi: false,
          omp: false,
          antigravity: false,
        },
      },
    });
    await saveProfile({ name: "test", skills: {}, mcp: {} });

    const { copied } = await copyMcpBetweenProfiles({
      fromProfile: "lab",
      toProfile: "test",
      names: ["global-only"],
    });
    expect(copied).toEqual(["global-only"]);
    const toCat = await loadWorkspaceMcpCatalog("test");
    expect(toCat.mcpServers["global-only"]?.command).toBe("npx");
    const toProfile = await loadProfile("test");
    expect(toProfile.mcp["global-only"]?.claude).toBe(true);
  });

  test("skips names missing from source", async () => {
    await saveProfile({ name: "lab", skills: {}, mcp: {} });
    await saveProfile({ name: "test", skills: {}, mcp: {} });
    const { copied, skipped } = await copyMcpBetweenProfiles({
      fromProfile: "lab",
      toProfile: "test",
      names: ["nope"],
    });
    expect(copied).toEqual([]);
    expect(skipped).toEqual(["nope"]);
  });

  test("dry-run does not write", async () => {
    await saveProfile({
      name: "lab",
      skills: {},
      mcp: {
        "local-server": {
          cursor: true,
          claude: false,
          codex: false,
          pi: true,
          omp: false,
          antigravity: false,
        },
      },
    });
    await saveProfile({ name: "test", skills: {}, mcp: {} });
    await saveWorkspaceMcpCatalog("lab", {
      mcpServers: { "local-server": { command: "node" } },
    });
    const { copied } = await copyMcpBetweenProfiles({
      fromProfile: "lab",
      toProfile: "test",
      names: ["local-server"],
      dryRun: true,
    });
    expect(copied).toEqual(["local-server"]);
    expect(existsSync(hubWorkspaceMcpPath("test"))).toBe(false);
  });
});
