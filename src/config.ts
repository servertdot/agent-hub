import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { z } from "zod";
import {
  HARNESSES,
  HubConfigSchema,
  McpCatalogSchema,
  ProfileSchema,
  type HubConfig,
  type HarnessFlags,
  type HarnessId,
  type McpCatalog,
  type Profile,
} from "./types.ts";
import {
  hubConfigPath,
  hubDir,
  hubLibrarySkillsDir,
  hubMcpCatalogPath,
  hubProfilesDir,
  hubStatePath,
  hubWorkspaceSkillsDir,
  hubWorkspacesDir,
} from "./paths.ts";
import { checkedName, checkParents } from "./names.ts";
import { directory, entries, readText, writeText } from "./changes.ts";

export async function targetFlags(harness?: HarnessId): Promise<HarnessFlags> {
  const { harnesses } = await loadConfig();
  if (!HARNESSES.some((id) => harnesses[id]))
    throw new Error("No managed clients. Enable a harness first.");
  if (harness && !harnesses[harness]) throw new Error("Disabled harness " + harness);
  return Object.fromEntries(
    HARNESSES.map((id) => [id, harness ? id === harness : harnesses[id]]),
  ) as HarnessFlags;
}

export async function skillImportHarnesses() {
  const { harnesses } = await loadConfig();
  return HARNESSES.filter((id) => harnesses[id]);
}

export async function ensureHubLayout() {
  for (const path of [
    hubProfilesDir(),
    dirname(hubMcpCatalogPath()),
    hubLibrarySkillsDir(),
    hubWorkspacesDir(),
  ]) {
    checkParents(hubDir(), join(path, "entry"));
    await directory(path);
  }
  if ((await readText(hubConfigPath())) === undefined)
    await writeText(hubConfigPath(), stringifyYaml(HubConfigSchema.parse({})));
  if ((await readText(hubMcpCatalogPath())) === undefined)
    await writeText(hubMcpCatalogPath(), stringifyYaml({ mcpServers: {} }));
}

/** YAML diagnostics must not expose pasted credentials, including parser source excerpts. */
export function parseDocument<T>(path: string, text: string, schema: z.ZodType<T>): T {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    throw new Error(`Invalid YAML in ${path}`);
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const key = result.error.issues[0]?.path.slice(0, 2).join(".");
    throw new Error(`Incompatible schema in ${path}${key ? " at " + key : ""}`);
  }
  return result.data;
}

export async function loadConfig(): Promise<HubConfig> {
  const path = hubConfigPath();
  return parseDocument(path, (await readText(path)) ?? "{}", HubConfigSchema);
}

export async function saveConfig(patch: Partial<HubConfig>): Promise<string> {
  const current = await loadConfig();
  const next = HubConfigSchema.parse({
    ...current,
    ...patch,
    harnesses: { ...current.harnesses, ...patch.harnesses },
    catalog: patch.catalog ?? current.catalog,
  });
  const path = hubConfigPath();
  await writeText(path, stringifyYaml(next));
  return path;
}

export function validateWorkspace(name: string) {
  checkParents(hubDir(), join(hubWorkspaceSkillsDir(name), "entry"));
}

export async function profileFile(name: string) {
  const base = join(hubProfilesDir(), checkedName(name, "profile"));
  checkParents(hubDir(), base);
  const yaml = await readText(base + ".yaml");
  const yml = await readText(base + ".yml");
  return parseProfileFiles(name, yaml, yml);
}

export function parseProfileFiles(name: string, yaml?: string, yml?: string) {
  const base = join(hubProfilesDir(), checkedName(name, "profile"));
  if (yaml !== undefined && yml !== undefined) throw new Error(`Ambiguous profile: ${base}.yaml and .yml`);
  const path = base + (yml === undefined ? ".yaml" : ".yml");
  const raw = yaml ?? yml;
  if (raw === undefined) return { path, profile: undefined };
  const profile = parseDocument(
    path,
    raw,
    ProfileSchema.extend({ name: ProfileSchema.shape.name.default(name) }),
  );
  if (profile.name !== name) throw new Error(`Profile name does not match filename: ${path}`);
  return { path, profile };
}

export async function loadProfileIfExists(name: string): Promise<Profile | undefined> {
  return (await profileFile(name)).profile;
}

export async function loadProfile(name: string): Promise<Profile> {
  const { path, profile } = await profileFile(name);
  if (!profile) throw new Error(`Profile not found: ${path}`);
  return profile;
}

export async function destinationProfile(name: string): Promise<Profile> {
  validateWorkspace(name);
  return (await loadProfileIfExists(name)) ?? { name, skills: {}, mcp: {} };
}

export async function saveProfile(profile: Profile): Promise<string> {
  validateWorkspace(profile.name);
  const { path } = await profileFile(profile.name);
  await writeText(path, stringifyYaml(ProfileSchema.parse(profile)));
  return path;
}

export async function listProfiles(): Promise<string[]> {
  const names = (await entries(hubProfilesDir()))
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => f.replace(/\.ya?ml$/, ""));
  return [...new Set(names)].sort();
}

export async function loadMcpCatalog(): Promise<McpCatalog> {
  const path = hubMcpCatalogPath();
  checkParents(hubDir(), path);
  return parseDocument(path, (await readText(path)) ?? "{}", McpCatalogSchema);
}

type MigrationSkills = Record<string, Partial<Record<HarnessId, boolean>>>;
async function readMigrationState() {
  return parseState(await readText(hubStatePath()));
}

export function parseState(raw?: string): {
  activeProfile?: string;
  previousProfile?: string;
  migratedSkills?: MigrationSkills;
} {
  if (raw === undefined) return {};
  try {
    const state = JSON.parse(raw);
    if (!state || typeof state !== "object" || Array.isArray(state) || state.version > 1) throw new Error();
    if (state.activeProfile !== undefined) checkedName(state.activeProfile);
    if (state.previousProfile !== undefined) checkedName(state.previousProfile);
    for (const name of Object.keys(state.migratedSkills ?? {})) checkedName(name);
    return state;
  } catch {
    throw new Error(`Invalid state: ${hubStatePath()}`);
  }
}

export async function setActiveProfile(name: string) {
  const { migratedSkills, ...state } = await readMigrationState();
  if (state.activeProfile === name) return;
  await writeText(
    hubStatePath(),
    JSON.stringify(
      {
        ...state,
        previousProfile: state.activeProfile,
        activeProfile: checkedName(name, "profile"),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
  );
}

export async function pendingMigrationSkills(): Promise<MigrationSkills> {
  const state = await readMigrationState();
  return state.activeProfile ? {} : (state.migratedSkills ?? {});
}

export async function rememberMigrationSkills(
  live: ReadonlyMap<string, { flags: Partial<Record<HarnessId, boolean>> }>,
) {
  if (!live.size) return;
  const state = await readMigrationState();
  if (state.activeProfile) return;
  const migratedSkills = state.migratedSkills ?? {};
  for (const [name, { flags }] of live) {
    checkedName(name);
    migratedSkills[name] = { ...migratedSkills[name], ...flags };
  }
  await writeText(hubStatePath(), JSON.stringify({ ...state, migratedSkills }, null, 2) + "\n");
}

export async function getActiveProfile() {
  return (await readMigrationState()).activeProfile;
}

/** The last full activation. Re-applying or projecting a single client leaves it intact. */
export async function getPreviousProfile() {
  return (await readMigrationState()).previousProfile;
}
