import { z } from "zod";

export const HARNESSES = ["cursor", "claude", "codex", "pi", "omp", "antigravity"] as const;
export type HarnessId = (typeof HARNESSES)[number];

export const ResourceKind = z.enum(["skill", "mcp", "plugin"]);
export type ResourceKind = z.infer<typeof ResourceKind>;

export const HarnessFlags = z.record(z.enum(HARNESSES), z.boolean().default(false));
export type HarnessFlags = z.infer<typeof HarnessFlags>;

export const ProfileSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  skills: z.record(z.string(), HarnessFlags).default({}),
  mcp: z.record(z.string(), HarnessFlags).default({}),
  plugins: z.record(z.string(), z.partialRecord(z.enum(HARNESSES), z.boolean())).optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const HubConfigSchema = z.object({
  harnesses: z
    .object({
      cursor: z.boolean().default(true),
      claude: z.boolean().default(true),
      codex: z.boolean().default(true),
      pi: z.boolean().default(true),
      omp: z.boolean().default(true),
      antigravity: z.boolean().default(false),
    })
    .default({
      cursor: true,
      claude: true,
      codex: true,
      pi: true,
      omp: true,
      antigravity: false,
    }),
  catalog: z
    .object({
      /** Extra skill roots to scan (absolute or ~). */
      skillRoots: z.array(z.string()).default([]),
    })
    .default({ skillRoots: [] }),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

export const McpServerSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  cwd: z.string().optional(),
  type: z.enum(["stdio", "http", "sse"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type McpServer = z.infer<typeof McpServerSchema>;

export const McpCatalogSchema = z.object({
  mcpServers: z.record(z.string(), McpServerSchema).default({}),
});
export type McpCatalog = z.infer<typeof McpCatalogSchema>;

/** A snapshot may capture enablement alone when the live clients have
 * different connection settings or credentials that should stay in place. */
export const WorkspaceMcpServerSchema = McpServerSchema.extend({
  preserveHarnessSettings: z.literal(true).optional(),
});
export type WorkspaceMcpServer = z.infer<typeof WorkspaceMcpServerSchema>;
export const WorkspaceMcpCatalogSchema = McpCatalogSchema.extend({
  mcpServers: z.record(z.string(), WorkspaceMcpServerSchema).default({}),
});
export type WorkspaceMcpCatalog = z.infer<typeof WorkspaceMcpCatalogSchema>;

export type OpResult = {
  harness: HarnessId;
  kind: ResourceKind;
  name: string;
  action: "enable" | "disable" | "noop" | "would-enable" | "would-disable";
  status: "ok" | "planned" | "skipped" | "error";
  detail?: string;
};

export type SkillRef = {
  name: string;
  path: string;
  source: string;
};

export type McpRef = {
  name: string;
  enabled: boolean;
  source: string;
};

export type MatrixRow = {
  kind: ResourceKind;
  name: string;
  flags: Partial<Record<HarnessId, boolean>>;
  /** Live discovery hint (path or source). */
  basis?: string;
  /** Plugin-provided skills are read-only and inherit this plugin state. */
  plugin?: string;
  /** Startup token estimate (ceil(chars/4) or MCP flat). */
  tokens?: number;
  chars?: number;
  description?: string;
  costBasis?: string;
};
