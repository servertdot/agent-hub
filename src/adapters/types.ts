import type { HarnessId, McpRef, McpServer, OpResult, SkillRef } from "../types.ts";

export interface HarnessAdapter {
  readonly id: HarnessId;
  /** True when the harness home looks installed on this machine. */
  isInstalled(): Promise<boolean>;
  listSkills(): Promise<SkillRef[]>;
  listMcp(project?: string): Promise<McpRef[]>;
  setSkill(
    name: string,
    enabled: boolean,
    dryRun: boolean,
    sourcePath?: string,
    vacated?: boolean,
  ): Promise<OpResult>;
  setMcp(name: string, enabled: boolean, dryRun: boolean, catalogEntry?: McpServer, project?: string): Promise<OpResult>;
}
