/** Pass one or more built Hub CLIs. No client process or model session is involved. */
import { unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strict as assert } from "node:assert";
import { fixture, flags } from "../src/fixture.ts";
import type { HarnessFlags } from "../src/types.ts";

const enabled = flags("cursor", "codex", "pi");
const paths = process.argv.slice(2);
if (!paths.length) paths.push("dist/cli.js");
for (const path of paths) {
  const cli = resolve(path);
  const f = await fixture();
  const run = async (...args: string[]) => {
    const p = Bun.spawn(["node", cli, ...args], {
      env: f.env,
      cwd: f.cwd,
      stdout: "ignore",
      stderr: "pipe",
    });
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) throw new Error(args.join(" ") + " " + err);
  };
  try {
    await f.put("hub/config.yaml", { harnesses: enabled });
    for (const name of ["work", "lab"]) {
      const skills: Record<string, HarnessFlags> = {};
      for (let i = 0; i < 50; i++) {
        const key = "review-" + i;
        skills[key] = enabled;
        await f.put(
          "hub/workspaces/" + name + "/skills/" + key + "/SKILL.md",
          "---\nname: " + key + "\n---\n" + name,
        );
      }
      const mcp = { docs: enabled, tracker: enabled };
      await f.put("hub/profiles/" + name + ".yaml", { name, skills, mcp });
      await f.put("hub/workspaces/" + name + "/mcp.yaml", {
        mcpServers: { docs: { command: name + "docs" }, tracker: { command: name + "tracker" } },
      });
    }
    await run("apply", "work");
    console.log(cli);
    await unlink(join(f.root, ".pi/agent/skills/review-0"));
    let start = performance.now();
    await run("diff", "work");
    await run("apply", "work");
    console.log("align", Math.round(performance.now() - start));
    assert((await f.read(".pi/agent/skills/review-0/SKILL.md")).endsWith("work"));
    start = performance.now();
    for (const name of ["lab", "work"]) {
      await run("diff", name);
      await run("apply", name);
    }
    console.log("switch", Math.round(performance.now() - start));
    assert((await f.read(".cursor/skills/review-15/SKILL.md")).endsWith("work"));
    await f.put("project/add/SKILL.md", "---\nname: add\n---\nnew");
    start = performance.now();
    await run("skill", "install", "add");
    await run("diff", "work");
    await run("apply", "work");
    console.log("install", Math.round(performance.now() - start));
    assert((await f.read(".codex/skills/add/SKILL.md")).endsWith("new"));
  } finally {
    await f.clean();
  }
}
