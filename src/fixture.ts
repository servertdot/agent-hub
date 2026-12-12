import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HARNESSES, type HarnessId, type HarnessFlags } from "./types.ts";

export const flags = (...enabled: HarnessId[]) =>
  Object.fromEntries(HARNESSES.map((id) => [id, enabled.includes(id)])) as HarnessFlags;

export async function fixture() {
  // Resolve the runtime before a test narrows PATH to hide client executables.
  const built = process.env.AGENT_HUB_TEST_CLI;
  const command = built
    ? [Bun.which("node") ?? "node", resolve(built)]
    : [process.execPath, join(import.meta.dir, "cli.ts")];
  const root = await mkdtemp(join(tmpdir(), "ahub-"));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const env = {
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    PATH: process.env.PATH,
    HOME: root,
    AGENT_HUB_DIR: join(root, "hub"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
    CODEX_HOME: join(root, ".codex"),
    XDG_CONFIG_HOME: join(root, ".config"),
    XDG_CACHE_HOME: join(root, ".cache"),
    XDG_DATA_HOME: join(root, ".local/share"),
    NO_COLOR: "1",
  };
  async function put(path: string, value: unknown) {
    const dest = join(root, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, typeof value === "string" ? value : JSON.stringify(value));
  }
  async function tree(dir = root): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      out[item.name] = item.isSymbolicLink()
        ? { link: await readlink(path) }
        : item.isDirectory()
          ? await tree(path)
          : (await readFile(path)).toString("base64");
    }
    return out;
  }
  async function run(args: string[], input = "") {
    const proc = Bun.spawn([...command, ...args], {
      env,
      cwd,
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  }
  return {
    root,
    cwd,
    env,
    put,
    tree,
    run,
    read: (path: string) => readFile(join(root, path), "utf8"),
    clean: () => rm(root, { recursive: true, force: true }),
  };
}

/** Two versions of one skill, or an initially empty profile. Only Codex is managed. */
export async function switchFixture(
  f: Awaited<ReturnType<typeof fixture>>,
  mode: "add" | "replace",
  shared: boolean,
  lab = "lab",
) {
  const replacing = mode === "replace";
  await f.put("hub/config.yaml", { harnesses: flags("codex") });
  await f.put("hub/state.json", { activeProfile: "work" });
  const skills = { demo: flags("codex") };
  await f.put("hub/profiles/work.yaml", { name: "work", skills: replacing ? skills : {} });
  await f.put("hub/profiles/" + lab + ".yaml", { name: lab, skills });
  await f.put("hub/workspaces/" + lab + "/skills/demo/SKILL.md", "lab");
  await mkdir(join(f.root, ".codex/skills"), { recursive: true });
  await mkdir(join(f.root, ".pi/agent"), { recursive: true });
  if (replacing) {
    await f.put("hub/workspaces/work/skills/demo/SKILL.md", "work");
    await symlink("../../hub/workspaces/work/skills/demo", join(f.root, ".codex/skills/demo"));
  }
  if (shared) await symlink("../../.codex/skills", join(f.root, ".pi/agent/skills"));
  else await f.put(".pi/agent/skills/demo/SKILL.md", "pi");
}

/** switchFixture created only the lowercase directory. Check the actual test
 * volume before redirecting pi, including when the target is about to disappear. */
export async function caseAlias(
  f: Awaited<ReturnType<typeof fixture>>,
  alias: "root" | "entry" | "missing root",
) {
  const same = existsSync(join(f.root, ".codex/Skills"));
  const pi = join(f.root, ".pi/agent/skills");
  await unlink(pi);
  if (alias === "entry") {
    await mkdir(pi);
    await symlink("../../../.codex/skills/Demo", join(pi, "demo"));
  } else {
    if (alias === "missing root") await rmdir(join(f.root, ".codex/skills"));
    await symlink("../../.codex/Skills", pi);
  }
  return same;
}
