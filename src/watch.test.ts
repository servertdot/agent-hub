import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadProfile } from "./config.ts";
import { discoverMatrix } from "./discover.ts";
import { fixture, flags } from "./fixture.ts";
import { history } from "./history.ts";
import { saveDecision, scanInbox } from "./inbox.ts";
import { watchSharedSkills, type SyncSharedResult } from "./sync-shared.ts";
import { Editor } from "./tui/editor.ts";

let f: Awaited<ReturnType<typeof fixture>>;
let previous: Record<string, string | undefined>;
const harnesses = flags("codex", "pi");
beforeEach(async () => {
  f = await fixture();
  previous = Object.fromEntries(Object.keys(f.env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, f.env);
  await f.put("hub/config.yaml", { harnesses });
  await f.put("hub/profiles/work.yaml", { name: "work" });
  await f.put("hub/profiles/lab.yaml", { name: "lab" });
  await f.put("hub/state.json", { activeProfile: "work" });
});
afterEach(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await f.clean();
});

async function until(ready: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await ready()) return;
    await delay(20);
  }
  throw new Error("Watch event timed out");
}

// A workspace path becomes visible before verification finishes. Editing a
// competing source during that interval correctly aborts the first operation.
function committed(count: number) {
  return until(async () => (await history()).filter((op) => op.status === "completed").length === count);
}

type Options = Parameters<typeof watchSharedSkills>[0];
async function watching(opts: Options, run: (scans: SyncSharedResult[]) => Promise<void>) {
  const ac = new AbortController();
  const scans: SyncSharedResult[] = [];
  const errors: unknown[] = [];
  const monitor = watchSharedSkills({
    debounceMs: 20,
    ...opts,
    signal: ac.signal,
    onSync: async (...args) => {
      scans.push(args[0]);
      await opts.onSync?.(...args);
    },
    onError: (err) => errors.push(err),
  });
  try {
    await until(() => scans.length > 0);
    await run(scans);
  } finally {
    ac.abort();
    await monitor;
  }
  expect(errors).toEqual([]);
}

test("watch detects late roots, batches one install and proposes MCP without credentials or recurring Hub links", async () => {
  await watching({ apply: true }, async (scans) => {
    await f.put(
      ".codex/config.toml",
      '[mcp_servers.demo]\ncommand="tool"\nargs=["--token","example-secret"]',
    );
    await until(() => scans.some((s) => !!s.suggestions?.length));
    expect(JSON.stringify(scans)).not.toContain("example-secret");
    expect(scans.flatMap((s) => s.suggestions)).toHaveLength(1);
    expect(await history()).toEqual([]);
    await f.put(".codex/skills/demo/SKILL.md", "first");
    await f.put(".codex/skills/demo/bin/run", "script");
    await f.put(".codex/skills/demo/SKILL.md", "complete");
    await until(() => existsSync(join(f.root, ".pi/agent/skills/demo/bin/run")));
    await delay(140);
    expect(await f.read(".pi/agent/skills/demo/SKILL.md")).toBe("complete");
    expect(lstatSync(join(f.root, ".codex/skills/demo")).isSymbolicLink()).toBe(true);
    expect(scans.flatMap((s) => s.added)).toEqual(["demo"]);
    expect(scans.flatMap((s) => s.suggestions)).toHaveLength(1);
    expect(await history()).toHaveLength(1);
    expect((await loadProfile("work")).mcp).toEqual({});
    expect(existsSync(join(f.root, ".pi/agent/mcp.json"))).toBe(false);
    await f.put(".codex/config.toml", '[mcp_servers.demo]\ncommand="changed"');
    await until(() => scans.flatMap((s) => s.suggestions).length === 2);
    expect(await history()).toHaveLength(1);
  });
});

test("watch limits sources, leaves exceptions, preserves independent changes and merges an open draft", async () => {
  await f.put("hub/profiles/work.yaml", { name: "work", mcp: { keep: flags("codex") } });
  await f.put("hub/workspaces/work/mcp.yaml", { mcpServers: { keep: { command: "saved" } } });
  await f.put(".codex/config.toml", '[mcp_servers.keep]\ncommand="live"');
  await f.put(".pi/agent/skills/unapproved/SKILL.md", "pi");
  await f.put(".agents/skills/shared/SKILL.md", "common");
  await f.put(".codex/skills/excepted/SKILL.md", "local");
  const profile = await loadProfile("work");
  const entries = await scanInbox({ profile, ids: ["codex", "pi"] });
  await saveDecision(entries.find((item) => item.name === "excepted")!, "defer");
  const editor = new Editor({
    rows: await discoverMatrix({ profile }),
    activeProfileName: "work",
    profileName: "work",
    profile,
    profileNames: ["work"],
    harnesses,
    dryRun: false,
  });
  editor.state.staged.set("mcp:keep:codex", false);
  const before = await f.tree();
  const preview = await f.run(["watch", "--apply", "--sources", "codex", "--dry-run"]);
  expect(preview.code).toBe(0);
  expect(preview.out).toContain("codex/mcp/keep");
  expect(preview.out).not.toContain("unapproved");
  expect(await f.tree()).toEqual(before);
  await watching({ apply: true, sources: ["codex"] }, async () => {
    await f.put(".codex/skills/new/SKILL.md", "new");
    await until(() => existsSync(join(f.root, ".pi/agent/skills/new/SKILL.md")));
  });
  expect(await f.read(".codex/config.toml")).toContain('command="live"');
  expect(await f.read(".agents/skills/shared/SKILL.md")).toBe("common");
  expect(await f.read(".pi/agent/skills/unapproved/SKILL.md")).toBe("pi");
  expect(await f.read(".codex/skills/excepted/SKILL.md")).toBe("local");
  await editor.reload();
  expect(editor.state.profile?.skills.new).toEqual(flags("codex", "pi"));
  expect(editor.state.staged.get("mcp:keep:codex")).toBe(false);
  await editor.save();
  const saved = await loadProfile("work");
  expect(saved.mcp.keep?.codex).toBe(false);
  expect(saved.skills).toEqual({ new: flags("codex", "pi") });
});

test("a profile switch during watch planning leaves the ambiguous package in Inbox for explicit review", async () => {
  await f.put(".codex/skills/ambiguous/SKILL.md", "unchanged");
  let switched = false;
  await watching(
    {
      apply: true,
      onSync: async (result) => {
        if (!switched && result.added.length) {
          switched = true;
          await f.put("hub/state.json", { activeProfile: "lab" });
        }
      },
    },
    async (scans) => {
      await until(() =>
        scans.some((s) => s.suggestions?.some((text) => text.includes("active profile changed"))),
      );
      expect(await history()).toEqual([]);
      await f.put(".codex/skills/later/SKILL.md", "new");
      await until(() => existsSync(join(f.root, "hub/workspaces/lab/skills/later/SKILL.md")));
    },
  );
  expect(await f.read(".codex/skills/ambiguous/SKILL.md")).toBe("unchanged");
  expect((await loadProfile("work")).skills).toEqual({});
  expect((await loadProfile("lab")).skills).toEqual({ later: flags("codex", "pi") });
});

test("watch without --apply imports only skills, even when MCP files change", async () => {
  await f.put(".codex/config.toml", '[mcp_servers.demo]\ncommand="new"');
  await f.put(".codex/skills/demo/SKILL.md", "demo");
  await watching({}, async (scans) => {
    await until(() => existsSync(join(f.root, "hub/workspaces/work/skills/demo/SKILL.md")));
    expect(scans[0]?.suggestions?.join(" ")).toContain("codex/mcp/demo");
  });
  expect((await loadProfile("work")).mcp).toEqual({});
  expect(existsSync(join(f.root, ".pi/agent/skills/demo"))).toBe(false);
  expect(await f.read(".codex/config.toml")).toContain('command="new"');
});

test("changing just one side of a watch conflict never imports it in isolation", async () => {
  await f.put(".codex/skills/conflict/SKILL.md", "one");
  await f.put(".pi/agent/skills/conflict/SKILL.md", "two");
  await watching({}, async (scans) => {
    expect(scans[0]?.conflicts[0]?.name).toBe("conflict");
    await f.put(".codex/skills/conflict/SKILL.md", "three");
    await until(() => scans.length > 1);
    expect(scans[1]?.conflicts[0]?.name).toBe("conflict");
  });
  expect(await history()).toEqual([]);
  expect(await f.read(".pi/agent/skills/conflict/SKILL.md")).toBe("two");
  expect(await f.read(".codex/skills/conflict/SKILL.md")).toBe("three");
});

for (const apply of [false, true]) {
  test(`watch apply=${apply} imports clean names and notices a conflict resolved by removal`, async () => {
    await f.put(".codex/skills/conflict/SKILL.md", "first");
    await f.put(".pi/agent/skills/conflict/SKILL.md", "second");
    await f.put(".codex/skills/clean/SKILL.md", "clean");
    const installed = (name: string) => existsSync(join(f.root, "hub/workspaces/work/skills", name));
    await watching({ apply }, async (scans) => {
      expect(scans[0]?.conflicts.map((c) => c.name)).toEqual(["conflict"]);
      await until(() => installed("clean"));
      await committed(1);
      expect(installed("conflict")).toBe(false);
      expect(await f.read(".codex/skills/conflict/SKILL.md")).toBe("first");
      expect(await f.read(".pi/agent/skills/conflict/SKILL.md")).toBe("second");
      await rm(join(f.root, ".pi/agent/skills/conflict"), { recursive: true });
      await until(() => installed("conflict"));
      await committed(2);
      expect(scans.flatMap((s) => s.added)).toEqual(["clean", "conflict"]);
    });
    for (const name of ["clean", "conflict"])
      expect(existsSync(join(f.root, ".pi/agent/skills", name, "SKILL.md"))).toBe(apply);
    expect(await f.read("hub/workspaces/work/skills/conflict/SKILL.md")).toBe("first");
  }, 10000);
}

test("watch --profile identifies a different active profile without reporting a switch", async () => {
  await f.put(".codex/skills/new/SKILL.md", "new");
  const before = await f.tree();
  for (const args of [[], ["--apply"]]) {
    const r = await f.run(["watch", "--profile", "lab", "--dry-run", ...args]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("requested profile lab differs from active work");
    expect(r.out).not.toContain("active profile changed");
    expect(r.out).toContain("added: (none)");
  }
  expect(await f.tree()).toEqual(before);
});

test("watch reconsiders a name when a library or another profile releases it", async () => {
  const owners = ["hub/workspaces/lab/skills", "hub/library/skills"];
  for (const [i, owner] of owners.entries()) {
    await f.put(owner + "/taken-" + i + "/SKILL.md", "occupied");
    await f.put(".codex/skills/taken-" + i + "/SKILL.md", "incoming");
  }
  await f.put(".codex/skills/clean/SKILL.md", "clean");
  await watching({ apply: true }, async (scans) => {
    expect(scans[0]?.conflicts).toHaveLength(2);
    await until(() => existsSync(join(f.root, ".pi/agent/skills/clean/SKILL.md")));
    for (const [i, owner] of owners.entries()) {
      await committed(i + 1);
      expect(await f.read(owner + "/taken-" + i + "/SKILL.md")).toBe("occupied");
      await rm(join(f.root, owner, "taken-" + i), { recursive: true });
      await until(() => existsSync(join(f.root, ".pi/agent/skills/taken-" + i + "/SKILL.md")));
    }
    expect(scans.flatMap((s) => s.added)).toEqual(["clean", "taken-0", "taken-1"]);
  });
}, 10000);

test("watch proposes new versions of ignored skills and never imports them implicitly", async () => {
  await f.put(".codex/skills/ignored/SKILL.md", "initial");
  const [entry] = await scanInbox({ profile: await loadProfile("work"), ids: ["codex"] });
  await saveDecision(entry!, "ignore");
  await watching({ apply: true }, async (scans) => {
    expect(scans[0]?.added).toEqual([]);
    await f.put(".codex/skills/ignored/bin/extra", "changed");
    await until(() =>
      scans.some((s) => s.suggestions?.some((text) => text.includes("changed since ignore"))),
    );
  });
  expect((await loadProfile("work")).skills).toEqual({});
  expect(await f.read(".codex/skills/ignored/bin/extra")).toBe("changed");
});
