import { describe, expect, test } from "bun:test";
import {
  applyReplacementsToText,
  bearerEnvVar,
  canSnapshotMcpServer,
  looksLikeSecretValue,
  scrubMcpCatalog,
  scrubMcpServer,
} from "./secrets.ts";

describe("secrets", () => {
  test("detects common secret shapes", () => {
    expect(looksLikeSecretValue("$ACME_API_KEY")).toBe(false);
    expect(looksLikeSecretValue("https://example.com")).toBe(false);
    expect(looksLikeSecretValue("/opt/demo/bin/mcp-server")).toBe(false);
    expect(looksLikeSecretValue("sk-fake0000000000000000000000")).toBe(true);
    expect(
      looksLikeSecretValue("00000000-0000-4000-8000-000000000000"),
    ).toBe(true);
  });

  test("scrubs env keys and CLI secret args", () => {
    const { server, hits, replacements } = scrubMcpServer("acme", {
      command: "npx",
      args: [
        "-y",
        "acme-demo-mcp",
        "--api-key=sk-fake0000000000000000000000",
        "--stdio",
      ],
      env: {
        TRACKER_TOKEN: "00000000-0000-4000-8000-000000000000",
        TRACKER_BASE_URL: "https://tracker.example",
      },
    });
    expect(server.args).toContain("--api-key=$API_KEY");
    expect(server.env?.TRACKER_TOKEN).toBe("$TRACKER_TOKEN");
    expect(server.env?.TRACKER_BASE_URL).toBe("https://tracker.example");
    expect(hits.length).toBe(2);
    expect(replacements.length).toBe(2);
  });

  test("applyReplacementsToText preserves surrounding JSONC", () => {
    const raw = `{\n  // keep\n  "args": ["--api-key=sk-fake0000000000000000000000"]\n}\n`;
    const { text, applied } = applyReplacementsToText(raw, [
      {
        path: "x",
        secret: "sk-fake0000000000000000000000",
        ref: "$API_KEY",
        whole: "--api-key=sk-fake0000000000000000000000",
        wholeTo: "--api-key=$API_KEY",
      },
    ]);
    expect(applied).toBe(1);
    expect(text).toContain("// keep");
    expect(text).toContain("--api-key=$API_KEY");
    expect(text).not.toContain("sk-fake");
  });

  test("catalog scrub aggregates hits", () => {
    const { servers, hits } = scrubMcpCatalog({
      a: {
        env: { SERVICE_API_KEY: "0123456789abcdef0123456789abcdef.fake" },
      },
      b: { url: "http://127.0.0.1:3845/mcp" },
    });
    expect(servers.a?.env?.SERVICE_API_KEY).toBe("$SERVICE_API_KEY");
    expect(servers.b?.url).toBe("http://127.0.0.1:3845/mcp");
    expect(hits.length).toBe(1);
  });

  test("treats Bearer env references in Authorization headers as safe", () => {
    expect(bearerEnvVar("Bearer $API_TOKEN")).toBe("API_TOKEN");
    expect(bearerEnvVar("Bearer ${API_TOKEN}")).toBe("API_TOKEN");
    expect(bearerEnvVar("Bearer ${env:API_TOKEN}")).toBe("API_TOKEN");
    expect(bearerEnvVar("Bearer sk-literal-secret")).toBeUndefined();

    for (const auth of ["Bearer $API_TOKEN", "Bearer ${API_TOKEN}", "Bearer ${env:API_TOKEN}"]) {
      const server = { url: "https://mcp.example.com/mcp", headers: { Authorization: auth } };
      expect(canSnapshotMcpServer("remote", server)).toBe(true);
      expect(scrubMcpServer("remote", server).hits).toEqual([]);
    }
    const literal = {
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer sk-fake0000000000000000000000" },
    };
    expect(canSnapshotMcpServer("remote", literal)).toBe(false);
    expect(scrubMcpServer("remote", literal).hits.length).toBe(1);
  });
});
