import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { caseAlias, fixture, switchFixture } from "./fixture.ts";

// Run with AGENT_HUB_TEST_CLI=dist/cli.js to exercise Node's path resolution.
// On case-sensitive volumes these spellings denote distinct paths.
for (const alias of ["root", "entry", "missing root"] as const) {
  for (const action of ["add", "replace", "remove"] as const) {
    if (alias === "missing root" && action !== "add") continue;
    test("scoped " + action + " respects filesystem case rules for a linked " + alias, async () => {
      const f = await fixture();
      try {
        await switchFixture(f, action === "add" ? "add" : "replace", true);
        if (action === "remove") await f.put("hub/profiles/lab.yaml", { name: "lab" });
        const same = await caseAlias(f, alias);
        const before = await f.tree();
        const args = ["lab", "--harness", "codex"];
        const preview = await f.run(["diff", ...args]);
        expect(await f.tree()).toEqual(before);
        const dryRun = await f.run(["apply", ...args, "--dry-run"]);
        expect(await f.tree()).toEqual(before);
        const apply = await f.run(["apply", ...args]);
        for (const result of [preview, dryRun, apply]) {
          expect(result.code).toBe(same ? 2 : 0);
          if (same) {
            expect(result.out).toContain(".pi/agent/skills");
            expect(result.out).toContain(".codex/skills/demo");
          }
        }
        if (same) {
          expect(await f.tree()).toEqual(before);
        } else {
          expect(existsSync(join(f.root, ".pi/agent/skills/demo/SKILL.md"))).toBe(false);
          expect((await f.run(["rollback"])).code).toBe(0);
        }
      } finally {
        await f.clean();
      }
    });
  }
}

test("rollback protects a differently spelled dependency created after applying", async () => {
  const f = await fixture();
  try {
    await switchFixture(f, "replace", false);
    expect((await f.run(["apply", "lab", "--harness", "codex"])).code).toBe(0);
    const alias = join(f.root, ".pi/agent/skills/alias");
    await symlink("../../../.codex/skills/Demo", alias);
    const same = existsSync(alias);
    const before = await f.tree();
    const preview = await f.run(["rollback", "--dry-run"]);
    expect(preview.code).toBe(same ? 2 : 0);
    expect(await f.tree()).toEqual(before);
    if (same) {
      expect(preview.out).toContain(".pi/agent/skills/alias");
      expect((await f.run(["rollback"])).code).toBe(2);
      expect(await f.tree()).toEqual(before);
      await unlink(alias);
    }
    expect((await f.run(["rollback"])).code).toBe(0);
    expect(await f.read(".codex/skills/demo/SKILL.md")).toBe("work");
  } finally {
    await f.clean();
  }
});
