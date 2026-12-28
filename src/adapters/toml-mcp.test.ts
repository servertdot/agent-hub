import { describe, expect, test } from "bun:test";
import { canonicalServer, normalizeServer } from "../mcp-input.ts";
import {
  findMcpBlock,
  isMcpEnabledInBlock,
  listTomlMcp,
  readTomlMcpServers,
  renderTomlMcpBlock,
  setEnabledInBlock,
} from "./toml-mcp.ts";

const SAMPLE = `
[foo]
x = 1

[mcp_servers.fff]
command = "fff-mcp"

[mcp_servers.node_repl]
command = "node"
enabled = true

[mcp_servers.node_repl.env]
A = "1"

[mcp_servers.pencil]
command = "pencil"
enabled = false

[agents.explore]
description = "x"
`;

describe("toml-mcp", () => {
  test("finds block including env subtable", () => {
    const b = findMcpBlock(SAMPLE, "node_repl");
    expect(b).not.toBeNull();
    expect(b!.body).toContain("[mcp_servers.node_repl.env]");
    expect(b!.body).toContain('A = "1"');
    expect(b!.body).not.toContain("[mcp_servers.pencil]");
  });

  test("enabled detection", () => {
    expect(isMcpEnabledInBlock(findMcpBlock(SAMPLE, "fff")!.body)).toBe(true);
    expect(isMcpEnabledInBlock(findMcpBlock(SAMPLE, "pencil")!.body)).toBe(
      false,
    );
  });

  test("setEnabledInBlock inserts or flips", () => {
    const fff = setEnabledInBlock(findMcpBlock(SAMPLE, "fff")!.body, false);
    expect(fff).toContain("enabled = false");
    const pencil = setEnabledInBlock(
      findMcpBlock(SAMPLE, "pencil")!.body,
      true,
    );
    expect(pencil).toContain("enabled = true");
    expect(pencil).not.toContain("enabled = false");
  });

  test("listTomlMcp", () => {
    const list = listTomlMcp(SAMPLE, "codex");
    expect(list.map((x) => x.name)).toEqual(["fff", "node_repl", "pencil"]);
    expect(list.find((x) => x.name === "pencil")!.enabled).toBe(false);
    expect(list.find((x) => x.name === "fff")!.enabled).toBe(true);
  });
});

test("Codex inherits same-name references and keeps literal env values", () => {
  const block = renderTomlMcpBlock("example", {
    command: "example",
    env: { TOKEN: "$TOKEN", OTHER: "${OTHER}", THIRD: "${env:THIRD}", MODE: "local" },
  });
  expect(readTomlMcpServers(block).example).toMatchObject({
    env_vars: ["TOKEN", "OTHER", "THIRD"],
    env: { MODE: "local" },
  });
  expect(block).not.toContain("$");
});

test("Codex translates Bearer env header into bearer_token_env_var and round-trips", () => {
  const entry = {
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer ${API_TOKEN}" },
  };
  const block = renderTomlMcpBlock("remote", entry);
  const parsed = readTomlMcpServers(block).remote!;
  expect(parsed.bearer_token_env_var).toBe("API_TOKEN");
  expect(parsed.http_headers).toBeUndefined();
  expect(canonicalServer(normalizeServer("remote", parsed), "codex")).toEqual(
    canonicalServer(entry, "codex"),
  );
});
