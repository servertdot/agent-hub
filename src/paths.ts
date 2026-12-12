import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkedName } from "./names.ts";
import type { HarnessId } from "./types.ts";

export function home(): string {
  return process.env.HOME ?? homedir();
}

export function expandHome(p: string): string {
  if (p === "~") return home();
  if (p.startsWith("~/")) return join(home(), p.slice(2));
  return p;
}

/**
 * Repo / package root for this agent-hub install (parent of `src/` or `dist/`).
 * Relative skill paths that miss from cwd fall back here so
 * `agent-hub skill install ./skills/agent-hub` works from any directory.
 */
export function packageRoot(): string {
  // paths.ts lives in src/ or dist/
  return fileURLToPath(new URL("..", import.meta.url));
}

function hasSkillMd(dir: string): boolean {
  return existsSync(join(dir, "SKILL.md"));
}

/**
 * Resolve a skill install path from any cwd:
 * 1. expand ~ and resolve against cwd
 * 2. if missing, resolve the same relative path against the agent-hub package root
 * 3. if bare name (no path sep), try `<packageRoot>/skills/<name>`
 */
export function resolveSkillInstallPath(input: string): string {
  const expanded = expandHome(input.trim());
  const candidates: string[] = [];

  if (isAbsolute(expanded)) {
    candidates.push(expanded);
  } else {
    candidates.push(resolve(process.cwd(), expanded));
    candidates.push(resolve(packageRoot(), expanded));
    // bare skill name → bundled skills/<name>
    if (!expanded.includes("/") && !expanded.includes("\\")) {
      candidates.push(join(packageRoot(), "skills", expanded));
    }
  }

  for (const c of candidates) {
    if (hasSkillMd(c)) return c;
  }

  // Prefer cwd-resolved path in the error (first candidate).
  return candidates[0]!;
}

/** Hub state directory (config, profiles, catalog). */
export function hubDir(): string {
  return process.env.AGENT_HUB_DIR
    ? resolve(expandHome(process.env.AGENT_HUB_DIR))
    : join(home(), ".agent-hub");
}

export function hubConfigPath(): string {
  return join(hubDir(), "config.yaml");
}

export function hubProfilesDir(): string {
  return join(hubDir(), "profiles");
}

export function hubMcpCatalogPath(): string {
  return join(hubDir(), "catalog", "mcp.yaml");
}

export function hubStatePath(): string {
  return join(hubDir(), "state.json");
}

export function hubBackupsDir(): string {
  return join(hubDir(), "backups");
}

/** Global skill package store (SoT for skill contents). */
export function hubLibrarySkillsDir(): string {
  return join(hubDir(), "library", "skills");
}

export function hubWorkspacesDir(): string {
  return join(hubDir(), "workspaces");
}

export function hubWorkspaceDir(profile: string): string {
  return join(hubWorkspacesDir(), checkedName(profile, "profile"));
}

/** Skills belonging to a profile workspace (profile-private packages). */
export function hubWorkspaceSkillsDir(profile: string): string {
  return join(hubWorkspaceDir(profile), "skills");
}

/** Per-profile MCP server definitions (SoT for that workspace). */
export function hubWorkspaceMcpPath(profile: string): string {
  return join(hubWorkspaceDir(profile), "mcp.yaml");
}

/** Shared Agent Skills path — must stay empty/parked; harnesses use private dirs. */
export function agentsSkillsPath(): string {
  return join(home(), ".agents", "skills");
}

/** Harness-owned skill install dir (where apply writes symlinks). */
export function harnessSkillDir(id: HarnessId): string {
  const h = home();
  switch (id) {
    case "cursor":
      return join(h, ".cursor", "skills");
    case "claude":
      return join(claudeDir(), "skills");
    case "codex":
      return join(codexDir(), "skills");
    case "pi":
      return join(h, ".pi", "agent", "skills");
    case "antigravity":
      return join(h, ".gemini", "config", "skills");
    case "omp":
      return join(h, ".omp", "agent", "skills");
  }
}

/** Default skill / MCP locations per harness (read side). */
export function harnessPaths(id: HarnessId): {
  skills: string[];
  mcpFiles: string[];
} {
  const h = home();
  switch (id) {
    case "cursor":
      return {
        // Shared ~/.agents/skills is parked by workspace apply — do not treat as live.
        skills: [harnessSkillDir("cursor"), hubLibrarySkillsDir()],
        mcpFiles: [join(h, ".cursor", "mcp.json")],
      };
    case "claude":
      return {
        skills: [harnessSkillDir("claude"), hubLibrarySkillsDir()],
        mcpFiles: [claudeMcpPath()],
      };
    case "codex":
      return {
        skills: [harnessSkillDir("codex"), hubLibrarySkillsDir()],
        mcpFiles: [join(codexDir(), "config.toml")],
      };
    case "pi":
      return {
        skills: [harnessSkillDir("pi"), hubLibrarySkillsDir()],
        mcpFiles: [join(h, ".pi", "agent", "mcp.json")],
      };
    case "antigravity":
      return {
        skills: [harnessSkillDir("antigravity"), hubLibrarySkillsDir()],
        mcpFiles: [join(h, ".gemini", "config", "mcp_config.json")],
      };
    case "omp":
      return {
        skills: [harnessSkillDir("omp"), hubLibrarySkillsDir()],
        mcpFiles: [join(h, ".omp", "agent", "mcp.json")],
      };
  }
}

export function claudeDir(): string {
  return resolve(process.env.CLAUDE_CONFIG_DIR || join(home(), ".claude"));
}

export function codexDir(): string {
  return resolve(process.env.CODEX_HOME || join(home(), ".codex"));
}

function claudeMcpPath(): string {
  const legacy = join(home(), ".claude.json");
  const custom = join(claudeDir(), ".claude.json");
  if (!process.env.CLAUDE_CONFIG_DIR) return legacy;
  if (claudeDir() === join(home(), ".claude") && !existsSync(custom) && existsSync(legacy)) return legacy;
  return custom;
}
