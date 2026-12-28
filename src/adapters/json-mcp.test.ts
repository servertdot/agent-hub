import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonConnectionFields, setJsonMcp } from "./json-mcp.ts";

describe("json-mcp", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ahub-json-mcp-"));
  });

  afterEach(() => rm(root, { recursive: true, force: true }));

  test("omits same-name env references and keeps literal or aliased env values", () => {
    expect(
      jsonConnectionFields("antigravity", {
        command: "bun",
        args: ["run", "index.ts"],
        env: {
          TRACKER_TOKEN: "$TRACKER_TOKEN",
          ALT_BRACE: "${ALT_BRACE}",
          ALT_CURSOR: "${env:ALT_CURSOR}",
          ALIASED: "$OTHER_VAR",
          TRACKER_BASE_URL: "https://tracker.example/api/v1",
        },
      }),
    ).toEqual({
      command: "bun",
      args: ["run", "index.ts"],
      env: {
        ALIASED: "$OTHER_VAR",
        TRACKER_BASE_URL: "https://tracker.example/api/v1",
      },
    });
  });

  test("drops empty env object when all entries are same-name references", () => {
    expect(
      jsonConnectionFields("cursor", {
        command: "node",
        env: { TOKEN: "$TOKEN" },
      }),
    ).toEqual({ command: "node" });
  });

  test("cleans stale literal $VAR from existing harness file and becomes noop", async () => {
    const file = join(root, "mcp_config.json");
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: {
          tracker: {
            command: "bun",
            args: ["run", "index.ts"],
            env: {
              TRACKER_TOKEN: "$TRACKER_TOKEN",
              TRACKER_BASE_URL: "https://tracker.example/api/v1",
            },
          },
        },
      }),
      "utf8",
    );

    const catalogEntry = {
      command: "bun",
      args: ["run", "index.ts"],
      env: {
        TRACKER_TOKEN: "$TRACKER_TOKEN",
        TRACKER_BASE_URL: "https://tracker.example/api/v1",
      },
    };

    const updated = await setJsonMcp({
      harness: "antigravity",
      path: file,
      name: "tracker",
      enabled: true,
      dryRun: false,
      catalogEntry,
    });
    expect(updated.action).toBe("enable");
    expect(updated.detail).toContain("update env");

    const parsed = JSON.parse(await readFile(file, "utf8"));
    expect(parsed.mcpServers.tracker.env).toEqual({
      TRACKER_BASE_URL: "https://tracker.example/api/v1",
    });

    const repeat = await setJsonMcp({
      harness: "antigravity",
      path: file,
      name: "tracker",
      enabled: true,
      dryRun: false,
      catalogEntry,
    });
    expect(repeat.action).toBe("noop");
  });

  test("formats header env references per harness syntax", () => {
    const entry = {
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer ${API_TOKEN}" },
    };
    expect(jsonConnectionFields("cursor", entry)).toEqual({
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer ${env:API_TOKEN}" },
    });
    expect(jsonConnectionFields("claude", entry)).toEqual({
      url: "https://mcp.example.com/mcp",
      type: "http",
      headers: { Authorization: "Bearer ${API_TOKEN}" },
    });
    expect(jsonConnectionFields("pi", entry)).toEqual({
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer ${API_TOKEN}" },
    });
  });
});
