import { existsSync } from "node:fs";
import { readText } from "../changes.ts";
import { delimiter, join } from "node:path";
import { accessSync, constants } from "node:fs";
import type { HarnessAdapter } from "./types.ts";
import type { HarnessId, McpRef, OpResult, SkillRef } from "../types.ts";
import { harnessPaths, harnessSkillDir } from "../paths.ts";
import { listSkillDirs, setSkillLink } from "./fs-skills.ts";
import { listJsonMcp, setJsonMcp } from "./json-mcp.ts";
import { listTomlMcp, setTomlMcp } from "./toml-mcp.ts";

/** Primary skill install dir per harness (where we symlink on enable). */
function skillTargetDir(id: HarnessId): string {
  return harnessSkillDir(id);
}

function mcpPrimaryFile(id: HarnessId): string | undefined {
  return harnessPaths(id).mcpFiles[0];
}

export const capabilities = {
  cursor: {
    binaries: ["cursor-agent", "agent", "cursor"],
    flag: "mcp-disabled.json",
    scope: "CLI project",
    check: "Cursor CLI may require approval. IDE status unknown, check Cursor Settings > Tools & MCP",
  },
  claude: {
    binaries: ["claude"],
    flag: "disabledMcpServers",
    scope: "project",
    check: "check /mcp in the project",
  },
  codex: { binaries: ["codex"], flag: "enabled", scope: "user", check: "codex mcp get <name> --json" },
  pi: { binaries: ["pi"], flag: "enabled", scope: "user", check: "pi mcp list --json" },
  omp: { binaries: ["omp"], flag: "disabledServers", scope: "user", check: "inspect OMP after reload" },
  antigravity: { binaries: ["agy"], flag: "disabled", scope: "user", check: "agy mcp list" },
} as const;

export function clientFound(id: HarnessId) {
  return (process.env.PATH ?? "").split(delimiter).some((dir) =>
    capabilities[id].binaries.some((name) => {
      try {
        accessSync(join(dir, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    }),
  );
}

export function hasConfiguration(id: HarnessId) {
  return existsSync(skillTargetDir(id)) || existsSync(mcpPrimaryFile(id)!);
}

function makeAdapter(id: HarnessId): HarnessAdapter {
  return {
    id,
    async isInstalled() {
      return clientFound(id);
    },
    async listSkills() {
      return listSkillDirs([skillTargetDir(id)], id);
    },
    async listMcp(project) {
      const file = mcpPrimaryFile(id);
      if (!file) return [];
      if (file.endsWith(".toml")) {
        const text = (await readText(file)) ?? "";
        return listTomlMcp(text, id);
      }
      return listJsonMcp(file, id, project);
    },
    async setSkill(name, enabled, dryRun, sourcePath, vacated) {
      return setSkillLink({
        harness: id,
        targetDir: skillTargetDir(id),
        name,
        sourcePath,
        vacated,
        enabled,
        dryRun,
      });
    },
    async setMcp(name, enabled, dryRun, catalogEntry, project) {
      const file = mcpPrimaryFile(id);
      if (!file) {
        return {
          harness: id,
          kind: "mcp",
          name,
          action: enabled ? "enable" : "disable",
          status: "skipped",
          detail: "no mcp file mapped",
        };
      }
      if (file.endsWith(".toml")) {
        return setTomlMcp({
          harness: id,
          path: file,
          name,
          enabled,
          dryRun,
          catalogEntry,
        });
      }
      return setJsonMcp({
        project,
        harness: id,
        path: file,
        name,
        enabled,
        dryRun,
        catalogEntry,
      });
    },
  };
}

export const adapters: Record<HarnessId, HarnessAdapter> = {
  cursor: makeAdapter("cursor"),
  claude: makeAdapter("claude"),
  codex: makeAdapter("codex"),
  pi: makeAdapter("pi"),
  omp: makeAdapter("omp"),
  antigravity: makeAdapter("antigravity"),
};

export function enabledAdapters(flags: Partial<Record<HarnessId, boolean>>): HarnessAdapter[] {
  return (Object.keys(adapters) as HarnessId[])
    .filter((id) => flags[id] !== false)
    .map((id) => adapters[id]);
}

export type { SkillRef, McpRef, OpResult };
