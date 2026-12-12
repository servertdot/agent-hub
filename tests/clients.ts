/** Optional integration test. No real client home, credentials, external server or model session. */
import { dirname, join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fixture, flags } from "../src/fixture.ts";
import { HARNESSES, type HarnessId } from "../src/types.ts";

const events: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const { method, id, params } = (await req.json()) as {
      method: string;
      id?: number;
      params?: { protocolVersion?: string };
    };
    events.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result =
      method === "initialize"
        ? {
            protocolVersion: params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "local-demo", version: "1.0.0" },
          }
        : { tools: [] };
    return Response.json({ jsonrpc: "2.0", id, result });
  },
});
const url = `http://127.0.0.1:${server.port}/mcp`;
const commands: Record<HarnessId, string[]> = {
  claude: ["claude", "mcp", "get", "demo"],
  cursor: ["cursor-agent", "mcp", "list"],
  codex: ["codex", "mcp", "get", "demo", "--json"],
  pi: ["pi", "mcp", "list", "--json"],
  antigravity: ["agy", "mcp", "list"],
  omp: ["omp"],
};

async function verify(id: HarnessId) {
  const [bin, ...args] = commands[id];
  if (!Bun.which(bin!)) {
    console.warn(`${id} unavailable`);
    return;
  }
  // OMP has no "mcp list" subcommand. Run its installed discovery module
  // in a fresh process so no argument can be mistaken for a model prompt.
  const clientArgs =
    id === "omp"
      ? [
          process.execPath,
          "-e",
          `
    const {loadAllMCPConfigs} = await import(${JSON.stringify(resolve(dirname(realpathSync(Bun.which(bin!)!)), "../src/mcp/config.ts"))});
    const {configs} = await loadAllMCPConfigs(process.cwd());
    console.log(configs.demo ? "enabled" : "disabled");
  `,
        ]
      : [bin!, ...args];
  const f = await fixture();
  async function run(...cmd: string[]) {
    const proc = Bun.spawn(cmd, {
      cwd: f.cwd,
      env: {
        ...f.env,
        TERM: "dumb",
        CI: "1",
        ...(id === "pi" ? { PI_CODING_AGENT_DIR: join(f.root, ".pi/agent") } : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20000,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0)
      throw new Error(
        `${cmd.slice(0, 4).join(" ")} exited ${code} · ${out.slice(0, 500)} ${err.slice(0, 300)}`,
      );
    return Bun.stripANSI(out).trim();
  }
  try {
    const cli = ["node", resolve("dist/cli.js")];
    console.log(id, await run(bin!, "--version"));
    await f.put("hub/config.yaml", { harnesses: flags(id) });
    await f.put("hub/profiles/on.yaml", { name: "on", mcp: { demo: flags(id) } });
    await f.put("hub/workspaces/on/mcp.yaml", { mcpServers: { demo: { type: "http", url } } });
    await f.put("hub/profiles/off.yaml", { name: "off" });
    if (id === "omp") await f.put(".omp/agent/mcp.json", { disabledServers: ["other"] });
    if (id === "cursor") {
      await f.put("project/.cursor/mcp.json", { mcpServers: { pending: { url } } });
      const before = await run(...clientArgs);
      console.log("unapproved project server", before);
      if (!/needs approval/i.test(before) || events.length)
        throw new Error("Expected project server to await approval without starting");
    }
    for (const [i, profile] of ["on", "off", "on"].entries()) {
      events.length = 0;
      await run(...cli, "apply", profile, "--project", f.cwd);
      if (events.length) throw new Error("Hub unexpectedly started an MCP connection");
      if (id === "cursor" && i === 0) {
        const before = await run(...clientArgs);
        console.log("before approval", before);
        // Explicit approval is a test fixture action, isolated from the user's Cursor.
        if (/demo:.*needs approval/i.test(before)) await run(bin!, "mcp", "enable", "demo");
      }
      events.length = 0;
      const state = await run(...clientArgs);
      console.log(profile, state.slice(0, 380), "requests", events.join(", ") || "none");
      if (profile === "off" && events.length)
        throw new Error("Mismatch: disabled server received requests");
      if (id === "codex") {
        if (JSON.parse(state).enabled !== (profile === "on")) throw new Error("Unexpected Codex flag");
      } else if (id === "antigravity" || id === "omp") {
        if (!state.includes(profile === "on" ? "enabled" : "disabled"))
          throw new Error("Unexpected " + id + " flag");
      } else if (profile === "off" && !/disabled/i.test(state))
        throw new Error("Expected client to report disabled");
      else if (profile === "on" && !events.includes("initialize"))
        throw new Error("Enabled connection unverified");
      if (profile === "off" && (id === "cursor" || id === "claude")) {
        await run(...cli, "apply", "on");
        events.length = 0;
        const after = await run(...clientArgs);
        if (!/disabled/i.test(after) || events.length)
          throw new Error("Global profile overrode project settings");
      }
    }
    if (id === "codex" || id === "pi") {
      const work = { command: "work-command", args: ["--stage", "work"] };
      if (id === "codex")
        await f.put(
          ".codex/config.toml",
          '[mcp_servers.demo]\ncommand="work-command"\nargs=["--stage", "work"]\nenabled=false\n',
        );
      else await f.put(".pi/agent/mcp.json", { mcpServers: { demo: { ...work, enabled: false } } });
      await run(...cli, "profile", "save", "work");
      await f.put("hub/profiles/lab.yaml", { name: "lab", mcp: { demo: flags(id) } });
      await f.put("hub/workspaces/lab/mcp.yaml", { mcpServers: { demo: { command: "lab-command" } } });
      for (const profile of ["work", "lab", "work"]) await run(...cli, "apply", profile);
      const state = JSON.parse(await run(...clientArgs));
      const demo = id === "codex" ? state : state.servers.find((s: { name: string }) => s.name === "demo");
      const command =
        id === "codex" ? [demo.transport.command, ...demo.transport.args].join(" ") : demo.transport;
      if (demo.enabled !== false || command !== [work.command, ...work.args].join(" "))
        throw new Error("Disabled MCP did not return to work: " + JSON.stringify(demo));
      if (!(await run(...cli, "diff", "work")).includes("(no changes)"))
        throw new Error("Repeated plan is not empty");
      console.log("work → lab → work", command, "disabled");
    }
    if (id === "codex") {
      const both = flags("codex", "pi");
      const company = { command: "company-tool", args: ["--config", "company"] };
      await f.put("hub/config.yaml", { harnesses: both });
      await f.put("hub/catalog/mcp.yaml", { mcpServers: { demo: company } });
      await f.put("hub/profiles/inherited.yaml", { name: "inherited", mcp: { demo: both } });
      await run(...cli, "apply", "inherited");
      await f.put("hub/config.yaml", { harnesses: flags("pi") });
      await f.put(".pi/agent/mcp.json", { mcpServers: { demo: { command: "pi-only" } } });
      await run(...cli, "profile", "save", "inherited");
      await f.put("hub/config.yaml", { harnesses: both });
      if (!(await run(...cli, "diff", "inherited")).includes("(no changes)"))
        throw new Error("Snapshot replaced the inherited Codex configuration");
      await run(...cli, "apply", "inherited");
      const { enabled, transport } = JSON.parse(await run(...clientArgs));
      if (
        !enabled ||
        transport.command !== company.command ||
        JSON.stringify(transport.args) !== JSON.stringify(company.args)
      )
        throw new Error("Codex lost the global MCP command or arguments");
      console.log("inherited after profile save", transport.command, ...transport.args);
    }
    console.log(id, "PASS");
  } finally {
    await f.clean();
  }
}

try {
  for (const id of HARNESSES) {
    const selected = process.argv.slice(2);
    if (selected.length ? !selected.includes(id) : id === "cursor") continue;
    await verify(id).catch((err) => {
      console.error(id, err.message);
      process.exitCode = 1;
    });
  }
} finally {
  server.stop(true);
}
