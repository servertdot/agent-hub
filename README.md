# agent-hub

CLI + TUI to manage **skills** and **MCP servers** across:

| Harness | Skills (live) | MCP |
|---------|---------------|-----|
| Cursor | `~/.cursor/skills` | `~/.cursor/mcp.json` |
| Claude Code | `~/.claude/skills` | `~/.claude.json` |
| Codex | `~/.codex/skills` | `~/.codex/config.toml` |
| pi | `~/.pi/agent/skills` | `~/.pi/agent/mcp.json` |
| Antigravity | `~/.gemini/config/skills` | `~/.gemini/config/mcp_config.json` |
| OMP | `~/.omp/agent/skills` | `~/.omp/agent/mcp.json` |

Enable Antigravity in the TUI’s Harnesses tab and press `w` to save. It is off by default for existing profiles and new installations.

## Profiles and workspaces

A profile describes which skills, MCP servers and user plugins should be enabled in each client. Each profile has a private workspace. Setting `AGENT_HUB_DIR` changes the default location.

```text
~/.agent-hub/
  config.yaml                  # managed clients, groups and extra skill roots
  inbox.json                   # local, deferred and ignored installations
  profiles/<profile>.yaml      # desired flags
  workspaces/<profile>/skills/ # private packages and links
  workspaces/<profile>/mcp.yaml
  library/skills/              # migrated and unclaimed packages
  catalog/mcp.yaml             # global fallback
  state.json                   # active and previous profiles
  history/                     # operation metadata
  backups/operations/          # protected restore data
```

## Agent skill

Bundled skill for coding agents: [`skills/agent-hub/SKILL.md`](skills/agent-hub/SKILL.md)  
(also linked at `.agents/skills/agent-hub` and `.cursor/skills/agent-hub` for project discovery).

Install into an agent-hub profile:

```bash
# from any directory — relative paths also fall back to the agent-hub package root
agent-hub skill install ./skills/agent-hub --apply
agent-hub skill install agent-hub --apply
```

## Install

Requires Node.js 22+ (or Bun). Installs `agent-hub` and `ahub` commands:

```bash
npm install -g ahub-cli
# or: bun add -g ahub-cli
# or run without global install: npx ahub-cli status
```

From source (development):

```bash
git clone git@github.com:servertdot/agent-hub.git
cd agent-hub
bun install
bun run build
bun link          # puts `agent-hub` / `ahub` on PATH
# or: bun run dev -- status
```

## First run and upgrade from 0.1 or 0.2

Existing profiles, workspaces and library packages stay in place. Reading them does not migrate them. Check the enabled clients in **Harnesses** before importing anything. The default manages Cursor, Claude Code, Codex, pi and OMP. Antigravity is opt-in. Management, a detected executable and an existing configuration are three separate indicators in `status`.

```bash
agent-hub status
agent-hub init
agent-hub discover --project "$PWD"
agent-hub profile save original --project "$PWD"
agent-hub tui --profile original --project "$PWD" --dry-run
agent-hub diff original --project "$PWD" --external keep --shared keep
agent-hub apply original --project "$PWD" --external keep --shared keep
```

Choose a fresh snapshot name to keep an earlier snapshot intact. A snapshot records managed clients' membership, copies private skills as needed, and captures user plugins and safe MCP settings. When updating a snapshot, Hub retains saved settings for clients whose management is off. Use `profile save NAME --dry-run` to review cleared flags and replaced MCP settings.

`migrate` is optional. Before the first activation it moves skills into the library and records their original membership for `profile save`. Preview it with `migrate --dry-run` before moving anything.

The first **Enter** opens **Changes**. The second confirms the displayed plan. **Esc** cancels the review. A CLI `apply` remains a write command. Run `diff` with the same options to preview it. Use **History** or `rollback` to restore a previous configuration.

In 0.3 use **I** to review incoming resources before a profile switch. **a** opens Actions in Ink. In the numbered menu use `actions` and keep using `a` for Changes. Older releases ignore Inbox exceptions. Before downgrading, stop any watcher and use 0.3 History to review and undo unwanted operations. Keep a private backup of the Hub and client configurations. Check the old release's `diff` before applying or restarting automatic imports.

## Applying a profile

`diff NAME` and `apply NAME --dry-run` calculate the same plan, including incoming packages, removals, disabled plugins and MCP field changes. Add `-v` for unchanged entries. A missing required package, conflicting copy, unsafe destination or unsupported action blocks the entire apply. The CLI reports the problem without prompting. Exit code 0 means success or no changes, 2 indicates unresolved plan decisions, and 1 indicates invalid input or execution failure.

| Option | Effect |
|---|---|
| `--project DIR` | Read and change the selected project's Claude Code and Cursor CLI MCP switches. Definitions remain user-scoped. |
| `--harness codex` | Limit changes to this enabled client. Leave shared skills and the active profile unchanged. A scoped install sets only its membership. Scoped removal clears its flag and keeps the package. |
| `--external keep` | Keep external packages, links and unmanaged servers in place. Preserve existing local-only connection settings. |
| `--external import` | Move real skill directories into the destination workspace. Enable new skills for selected clients. Retarget their matching links to imported packages. Keep other external links and unmanaged MCP settings local. |
| `--external strict` | Retain new packages in the workspace with all flags off, prune extra links and disable extra MCP servers. An empty profile clears managed projections. |
| `--shared keep` or `--shared import` | Leave `~/.agents/skills` in place or import its packages. Clients outside the selected set can also load this shared directory. |
| `--exclude skill/NAME,mcp/NAME,plugin/NAME` | Leave specific resources untouched and keep the current active profile. |
| `--dry-run` | Simulate changes in memory, including TUI save, copy, creation, management changes and rollback. No Hub files, directories or backups are created. |

A complete apply updates the active profile only after verifying the other files. Repeating an unchanged apply creates no new restore point. File verification checks content, mode and link targets. It cannot establish whether a client has loaded a server, needs approval or requires a session restart. Hub does not start MCP servers or grant approvals during discovery, preview or application.

### Skills and MCP

```bash
agent-hub skill install ./my-skill --profile stable --harness codex --apply
agent-hub skill copy my-skill --from stable --to lab
agent-hub skill adopt orphan-name
agent-hub skill remove my-skill --apply
agent-hub mcp install ./server.yaml --name tracker --profile lab --dry-run
agent-hub mcp copy tracker --from lab --to stable
agent-hub mcp remove tracker --project "$PWD" --apply
agent-hub sync --apply --dry-run
agent-hub watch --apply --project "$PWD"
agent-hub cost
```

Install, adopt and remove default to the active profile. Use `copy` to reuse a name owned by another workspace. Add `--apply` to prepare the profile change and client writes in one operation. If two packages differ, compare the reported paths before retrying. Comparisons include nested files, permissions and symlinks. Extra source directories in `config.yaml` under `catalog.skillRoots` are read-only. Enabling a skill from a unique extra source copies it into the workspace.

`sync` explicitly imports real packages from managed client directories and shared skills. Use `--shared keep` to skip the latter. `sync --apply` also projects the profile, including cleanup. Both honor Inbox exceptions.

`watch` imports new skill packages into the active profile. `watch --apply` additionally projects just those skills. Both modes announce incoming MCP settings for review in Inbox and leave client connections alone. Use `watch --sources codex,pi --apply` to limit approved incoming roots. The default covers enabled clients and the shared root (`agents`). `--harness` limits both discovery and projection to one client.

If `--profile` differs from the active profile, the watcher reports both names and leaves incoming skills in place. A profile switch during import also sends ambiguous packages to Inbox. Conflicting copies stay in place while unrelated new skills import together. Removing a competing copy triggers another check. `watch --dry-run` previews one scan and exits with code 2 for unresolved conflicts or blockers. Use `r` in a running editor to refresh while retaining drafts.

If two clients share a `skills` directory, even adding a new name can affect both. For example, when `~/.pi/agent/skills` points to `~/.codex/skills`, a Codex-only plan that adds, redirects or removes a skill reports both paths and stops before writing. This also protects clients whose management is off. On a case-insensitive volume, `Skills` and `skills` can refer to the same directory. The check also covers links to individual skills and paths the plan would create.

Check symlinks and overrides such as `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Separate the directories while preserving the skills each client needs, then repeat `diff`.

Preview `sync --apply --dry-run` to see which client links will follow a moved package. A move or deletion stops if it would break a remaining link. Without `--apply`, `skill remove` removes profile membership and keeps the package if a client still uses it. To remove both, review `skill remove NAME --profile PROFILE --apply --dry-run` first.

### Profile and workspace formats

`profiles/work.yaml` contains the desired flags. Omitted clients default to off. Keep the profile name aligned with the filename. Repair invalid YAML, ambiguous `.yml` and `.yaml` pairs, or incompatible schema versions before editing the profile.

```yaml
name: work
skills:
  review: { codex: true, pi: true }
mcp:
  tracker: { cursor: true, codex: true }
plugins:
  docs@team: { claude: true }
```

`workspaces/work/mcp.yaml` stores reusable connection settings. An entry in `byHarness` takes priority over the common connection. Enabled servers can fall back to the global catalog. Updating a snapshot preserves that inheritance for unmanaged clients, so they still receive future catalog updates. For an existing disabled server, Hub restores saved connection settings and leaves it disabled. Missing disabled servers stay absent. A local-only marker blocks fallback. The following example uses a different command in Codex.

```yaml
mcpServers:
  tracker:
    command: tracker
    byHarness:
      codex:
        command: tracker-dev
        env: { TRACKER_TOKEN: "$TRACKER_TOKEN" }
  private:
    preserveHarnessSettings: true
```

`mcp install` accepts JSON, JSONC, YAML and TOML, including Antigravity `serverUrl` and Codex `env_vars` and `http_headers`. Use a command for stdio or a supported HTTP/SSE URL. All selected definitions must validate before installation. `import-mcp` reads managed clients into the global catalog. Prefer a snapshot when clients differ.

Snapshots keep detected credentials in the client's own configuration. A `preserveHarnessSettings` entry cannot recreate a missing connection. Keep it local or supply a portable definition with environment references. Same-name environment references use client inheritance. Check client support for substitutions in other fields. Review `scrub-harnesses` before using `--write` and `scrub-catalog --dry-run` before cleaning a catalog. Secret detection is heuristic.

| Client | What Hub manages and how to check it |
|---|---|
| Claude Code | User definition and `projects[project].disabledMcpServers`. Inspect `/mcp` inside the project. |
| Cursor | User definition and the CLI project list `mcp-disabled.json`. Approval remains a user action. Cursor IDE 3.34.8 still contacted a disabled test server. Disable it separately in the IDE and verify the result. |
| Codex | TOML `enabled`, command, arguments, environment and HTTP fields. Use `codex mcp get NAME --json`. |
| pi | JSON `enabled`. Use `pi mcp list --json`. |
| OMP | User `disabledServers`. Reload and inspect MCP in OMP. |
| Antigravity | `serverUrl` and `disabled` when management is enabled. Use `agy mcp list`. |

For Claude Code and Cursor, disabling an existing server requires a project. A global enable leaves project-specific decisions intact. Select the project again to re-enable there. `CODEX_HOME` and `CLAUDE_CONFIG_DIR` override client paths. Unrelated JSONC comments, TOML tables and client options are retained.

## Terminal editor

`agent-hub tui --project "$PWD"` opens Ink. `tui --menu` opens the numbered interface, also used without a TTY. `●` marks the active profile, `✎` the open profile and `*` unsaved changes. The matrix shows desired flags. `≠` marks a difference from disk, `+` marks an outside resource and `!` flags a problem.

| Keys | Action |
|---|---|
| `a`, `I`, `+` | Open Actions, Inbox or the install wizard. |
| `v` / `V`, `f`, `S` | Mark a row or clear marks, filter differences, align marked or filtered rows. |
| `b` | Create, edit or remove a named group of clients. |
| `N`, `P`, `B` | Duplicate the open profile, compare and transfer selected differences, return to the previous saved profile through Changes. |
| `p` / `n` | Open profiles or create an empty one. Switching profiles keeps other drafts. |
| `1`–`4`, arrows, Tab / Space | Select Skills, MCP, Plugins or Harnesses, navigate and toggle a cell. |
| `/`, `h`, `g` / `G`, `i` | Search, select clients for editing, jump to first/last or inspect sources and token estimates. |
| `d` / `e`, `D` / `E` | Disable or enable filtered rows, or the entire tab with uppercase, for the selected clients. |
| `c` / `C` | Copy the focused or filtered standalone resources and visible draft flags to another profile. |
| `w` / `r` | Save the current draft and management changes, or reload while keeping staged edits. Resolve overlapping edits with `m` for the draft or `l` for disk. |
| `z`, Enter | Skip a resource for this apply only. The draft flag is still saved, so the next diff can show the change again. Enter reviews all consequences. In Changes use `i/k/x` for import/keep/strict and `s/l` for shared import/keep. |
| `H`, Enter, `u` | Open History, inspect an operation and review rollback. Enter confirms. |
| `?`, `q` | Help or exit. Save the current draft, save all, discard or return when prompted. |

In the menu use `n 3` to toggle row 3, `col` for the next client, `/doc` to search, `p work` to switch, `p new demo` to create, `c 3 lab` or `C lab` to copy, and `z 3` to exclude. Use `a` twice to review and confirm, `q` to cancel, and `H` followed by `show 1` or `u 1` for history and recovery.

### Inbox and installation

Open `I` to inspect the source, clients and proposed profile. Hub scans on startup and refresh without running servers. Hub links are skipped. Plugin and package skills carry a read-only owner label. Press Enter on an incoming resource to install it, `l` to keep it local, `d` to defer or `i` to ignore this version. These decisions protect the source from automatic cleanup and import across profiles. A changed ignored version resurfaces for review. Use `x` for Exceptions and `u` to undo a decision. Review and confirm changes with Enter.

1. Press `+` and choose `s` for a folder containing `SKILL.md`, `l` for the library or `m` for an MCP file. Enter the path and, for a bare MCP definition, the server name. In a multi-server file use arrows and Space to mark entries.
2. Use `p` to cycle destination profiles. Use `t` to clear or select all targets, the displayed numbers to toggle individual clients, or `g` to cycle saved groups. For Codex and pi only, clear the targets and choose `3` and `4`. Check missing variable names and unsupported transports.
3. Resolve conflicts per entry. `r` chooses the incoming source, `c` projects the saved version, `k` keeps conflicting local installations, `n` saves a separate name and `d` defers the entry. Changing targets or profile clears version choices.
4. Press `w` to preview saving to the profile or `a` to include projection to the selected targets. Enter confirms. Esc cancels without creating copies. Scoped installation and alignment leave the active profile unchanged and retain unrelated drafts.

Saving with `w` always leaves a shared package available to other clients. To move it out of the shared directory, select `m` and preview with `a`. Retained sources appear in Exceptions. To move a copy you kept earlier, use `I` → `x` → `u`, confirm, and reopen Inbox. Hub lists unmanaged copies even when their contents match the profile.

### Aligning clients and comparing profiles

Use `b`, then `n`, enter a group name, toggle the displayed client numbers and press `w` to preview. Groups live in `config.yaml`, for example `groups: { main: [claude, pi] }`. Disabled clients are skipped. On Skills or MCP press `S`, cycle the source with `s` (saved profile or managed client), choose targets with `g` or numbers and press `f` to show differences and their reasons. Use `/` to narrow the list. Mark rows with `v` and reopen `S`. With no marks in the tab, all filtered rows participate. Hidden marks stay out. The default adds missing items. Independently opt into `r` replacement, `d` removal of extras or `x` releasing exceptions for affected targets. Press Enter for one combined plan and again to confirm. The source stays intact.

Alignment skips unsupported transports for individual clients and lists the reason in Changes. For example, a group can receive an SSE server in Claude Code while Codex receives only the compatible servers.

`N` copies the edited profile with its private packages and MCP settings. `P` compares it with another saved profile. Choose the destination, mark differences with Space and press Enter to review the transfer. With no marks, Enter previews just the focused difference. The plan can include removals. `B` loads the previous profile's current saved settings through Changes. For historical file versions use History instead.

In the numbered menu use the same shortcuts, `v 3` to mark a matrix row, `row 3` to focus an action item, `space` to mark it, a blank line for Enter, and `esc` to cancel a text prompt.

## History and recovery

```bash
agent-hub history
agent-hub history ID
agent-hub rollback ID --dry-run
agent-hub rollback ID
agent-hub history --keep 10
```

The executor locks competing writes, checks inputs against the preview, prepares private backups, writes files individually and rereads them. A failed operation attempts to restore its own writes. If interrupted, the next launch reports the pending operation. Without an ID, rollback prefers that operation, then the latest completed one. A later external edit blocks rollback. Compare the listed path with its protected backup before retrying. A rollback is itself recoverable.

Recovery checks completed steps and any interrupted rename. Unstarted destinations are left alone. A failed recovery lists the affected paths and remains available through `rollback --dry-run`. If an older rollback would delete the active profile or break an existing skill link, Hub lists the dependencies. Undo the later activation or move the dependent links first.

When undoing a profile switch, Hub checks that the profile will exist and each restored skill link will lead to a readable `SKILL.md`. New 0.3 operations also check the original linked package digest, including nested files, permissions and link targets. Files restored in the same operation count. If another operation removed or changed a required package, undo that operation first and preview the switch rollback again.

History lists paths, digests, changes and backup sizes. The copies in `backups/operations/ID` can contain credentials. Keep them private. Directories use mode 0700, journal files 0600. The default retention is 20 completed or recovered operations. Set `AGENT_HUB_HISTORY_LIMIT` to a positive integer to change it. Explicit cleanup removes older restore points permanently and preserves pending operations.

## Development checks

```bash
bun run lint
bun test
bun run build
node dist/cli.js --version
AGENT_HUB_TEST_CLI=dist/cli.js bun test --timeout 30000
bun tests/clients.ts claude codex pi omp antigravity
```

Set `AGENT_HUB_TEST_CLI` to repeat the fixture's CLI checks against a Node build. PTY tests build their own Node CLI. The optional client test uses new temporary homes and a loopback HTTP server. Pass client names to limit it to installed tools. It launches actual clients, separately from the normal suite.

## Claude Code plugins

The Plugins tab and `agent-hub discover` show Claude Code user-scope installations. Select the Claude column to set each plugin for a workspace, then save and apply it. A profile may also contain:

```yaml
plugins:
  my-plugin@marketplace:
    claude: true
```

Applying a profile disables user-scope plugins absent from it; existing profiles without `plugins` therefore disable them too. Use `agent-hub diff <profile>` to preview changes. Agent Hub changes `enabledPlugins` in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) and leaves the installation and cache intact. Install plugins with Claude Code first. Project, local, managed, and session settings can override user settings; Agent Hub does not manage those scopes. Reload or restart Claude Code if needed to pick up changes. Plugin token costs are not estimated.

The Skills tab also lists skills found inside installed user-scope Claude plugins, marked `inherited` with their plugin as the source. Their state follows the plugin in the selected workspace (including staged changes); they cannot be toggled or copied independently. Discovery covers the plugin’s default `skills/` directory and paths in its plugin manifest. Project-scoped plugins and marketplace-only component declarations are not included.

## License

MIT
