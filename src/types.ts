import { validName } from "./names.ts";
import { z } from "zod";

export const HARNESSES = ["cursor", "claude", "codex", "pi", "omp", "antigravity"] as const;
export type HarnessId = (typeof HARNESSES)[number];

export const ResourceKind = z.enum(["skill", "mcp", "plugin"]);
export type ResourceKind = z.infer<typeof ResourceKind>;

export const HarnessFlags = z.record(z.enum(HARNESSES), z.boolean().default(false));
export type HarnessFlags = z.infer<typeof HarnessFlags>;

const Name = z.string().refine(validName);
export const ProfileSchema = z.strictObject({
  name: Name,
  description: z.string().optional(),
  skills: z.record(Name, HarnessFlags).default({}),
  mcp: z.record(Name, HarnessFlags).default({}),
  plugins: z.record(Name, z.partialRecord(z.enum(HARNESSES), z.boolean())).optional(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const HubConfigSchema = z.looseObject({
  groups: z.record(Name, z.array(z.enum(HARNESSES)).min(1)).optional(),
  harnesses: z
    .looseObject({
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
    .looseObject({
      /** Extra skill roots to scan (absolute or ~). */
      skillRoots: z.array(z.string()).default([]),
    })
    .default({ skillRoots: [] }),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

const connection = z.strictObject({
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.url({ protocol: /^https?$/ }).optional(),
  cwd: z.string().optional(),
  type: z.enum(["stdio", "http", "sse"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});
type Connection = z.infer<typeof connection>;
function validTransport(s: Connection) {
  return s.command !== undefined
    ? !s.url && (!s.type || s.type === "stdio") && !s.headers
    : !!s.url && s.type !== "stdio" && !s.args && !s.cwd && !s.env;
}
export const McpServerSchema = connection.refine(validTransport);
export type McpServer = z.infer<typeof McpServerSchema>;
export const McpCatalogSchema = z.strictObject({
  mcpServers: z.record(Name, McpServerSchema).default({}),
});
export type McpCatalog = z.infer<typeof McpCatalogSchema>;

const localMarker = z.strictObject({ preserveHarnessSettings: z.literal(true) });
const override = z.union([McpServerSchema, localMarker]);
export const WorkspaceMcpServerSchema = connection
  .extend({
    preserveHarnessSettings: z.literal(true).optional(),
    byHarness: z.partialRecord(z.enum(HARNESSES), override).optional(),
  })
  .refine(({ preserveHarnessSettings, byHarness, ...fields }) =>
    Object.keys(fields).length
      ? validTransport(fields)
      : preserveHarnessSettings || !!Object.keys(byHarness ?? {}).length,
  );
export type WorkspaceMcpServer = z.infer<typeof WorkspaceMcpServerSchema>;
export const WorkspaceMcpCatalogSchema = McpCatalogSchema.extend({
  mcpServers: z.record(Name, WorkspaceMcpServerSchema).default({}),
});
export type WorkspaceMcpCatalog = z.infer<typeof WorkspaceMcpCatalogSchema>;

export type OpResult = {
  harness: HarnessId | "workspace";
  kind: ResourceKind | "profile" | "config";
  owner?: string;
  paths?: string[];
  before?: string;
  after?: string;
  reversible?: boolean;
  client?: string;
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
  owner?: string;
  metadataName?: string;
  sources?: SkillRef[];
  diagnostics?: string[];
  clients?: Partial<Record<HarnessId, string>>;
  outside?: boolean;
  /** Plugin-provided skills are read-only and inherit this plugin state. */
  plugin?: string;
  /** Startup token estimate (ceil(chars/4) or MCP flat). */
  tokens?: number;
  chars?: number;
  description?: string;
  costBasis?: string;
};
