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

## Model: profile = workspace

A **profile** is an active **workspace**. Switching profile changes which skills (and MCP flags) harnesses actually see.

```text
~/.agent-hub/
  library/skills/               # migrated packages and orphans
  workspaces/<profile>/skills/  # private packages and links to library packages
  workspaces/<profile>/mcp.yaml # workspace MCP definitions
  profiles/<profile>.yaml   # per-harness enable matrix
  catalog/mcp.yaml
  state.json                # active profile
```

- **Workspace** — profile-private skills (`workspaces/<profile>/skills/`) and MCP (`workspaces/<profile>/mcp.yaml`).
- **Library** — migrate leftovers / orphans only (not where new installs go).
- **Apply** — parks shared `~/.agents/skills` (empty), syncs workspace, projects into harness dirs, then **prunes** harness skills/MCP that are not enabled in the profile (empty profile → clear hub-managed projections).
- **Install / remove** — only the active profile. Same name in another profile or library → **conflict**.
- **Adopt** — claim an orphan library skill / global MCP into the active profile.
- **Sync / watch** — external installs in `~/.agents/skills` **and** harness dirs (`~/.cursor/skills`, `~/.codex/skills`, `~/.pi/agent/skills`, …) move into the **active** profile. Hub symlinks are ignored. Switching profile keeps those skills only on the previous profile.

`~/.agents/skills` is **parked empty** on purpose: pi/Cursor/Codex also auto-load that path, so a shared pool would leak skills across profiles. Live skills live only in harness-private dirs.

Inspired by [agent-toggle](https://github.com/weskao/agent-toggle)’s TUI — but the SoT is a **workspace + per-harness matrix**, not park-in-place only.

No GUI. Config + CLI + TUI.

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

## Quick start

```bash
agent-hub init                 # ~/.agent-hub + example profiles
agent-hub migrate              # absorb ~/.agents/skills → library; park shared empty
agent-hub status
agent-hub discover             # matrix + token estimates
agent-hub cost                 # biggest startup costs first
agent-hub import-mcp           # fill catalog/mcp.yaml from Cursor/Claude/OMP JSON
agent-hub scrub-catalog        # replace pasted secrets with $ENV refs
agent-hub scrub-harnesses --write
agent-hub profile save stable  # snapshot skills, MCP servers and Claude user plugins
agent-hub profile seed-lab     # clone stable → lab + omp extras
agent-hub diff lab             # dry-run (hides noops; -v for full)
agent-hub apply lab            # activate workspace + project to harnesses
agent-hub skill install ./my-skill --apply
agent-hub skill remove my-skill --apply
agent-hub skill adopt orphan-name --apply
agent-hub skill copy pdf-reader --from stable --to lab --apply
agent-hub skill copy --all --from stable --to lab --apply
agent-hub sync                 # ~/.agents/skills → active profile (after npx skills add)
agent-hub sync --apply
agent-hub watch                # auto-sync ~/.agents/skills into active profile
agent-hub mcp install ./server.yaml --name fff --apply
agent-hub mcp remove fff --apply
agent-hub mcp copy fff --from stable --to lab --apply
agent-hub mcp copy --all --from stable --to lab --apply
agent-hub tui                  # Ink matrix on a TTY
agent-hub tui --menu           # numbered fallback (also used without TTY)
agent-hub tui --dry-run
```

## Layout

```text
~/.agent-hub/
  config.yaml
  catalog/mcp.yaml
  library/skills/
  workspaces/
    lab/skills/
    stable/skills/
  profiles/
    stable.yaml
    lab.yaml
  state.json
```

Profile shape:

```yaml
name: lab
description: Experimental
skills:
  tdd:
    cursor: true
    claude: false
    codex: false
    pi: false
    omp: false
mcp:
  fff:
    cursor: true
    claude: false
    codex: false
    pi: true
    omp: false
```

On each enabled harness, apply keeps the skills and MCP servers marked `true` and prunes extra live entries. A fully disabled private skill stays in its workspace for reuse.

**Switching profiles.** `diff lab` previews the same workspace sources, incoming skills and MCP settings as `apply lab`. If both profiles enable a skill with the same name, the harness link switches to the selected workspace. A workspace MCP definition updates the connection fields, including removed arguments, environment variables and headers. Harness-specific options stay in place. For names without a workspace definition, apply uses the global catalog.

**Saving a snapshot.** The first migration records which enabled harnesses had each skill before moving it to the library. This record lasts until the first apply. `profile save` combines it with current installations, copies private skill packages as needed, and records Claude plugins in `plugins`. Skills supplied by a plugin follow its state. When live MCP definitions agree, the snapshot can restore that definition after another workspace changes it. If definitions differ between harnesses or the snapshot detects literal credentials, a fresh profile captures their enable flags and leaves their settings in the harness files. The workspace catalog marks these entries with `preserveHarnessSettings: true`.

## TUI (agent-toggle flavoured)

- `●` live / `○` off / `-` unknown
- `+` / `-` before glyph = staged change
- Tab toggles focused cell; ←→ moves harness column; ↑↓ rows
- Top tabs are **Skills**, **MCP**, **Plugins** and **Harnesses**. Use `t` to cycle or `1`–`4` to jump.
- In the sidebar, `●` marks the active profile, `✎` the profile being edited and `*` a draft. Each profile retains its unsaved edits as you switch during the session. The numbered menu shows the same states with text labels.
- Enter applies (save profile + workspace sync + harness projection); Esc cancels
- `w` saves the open profile and any hub-wide harness setting changes. Other drafts stay in memory until you save them or exit.
- `c` copy focused skill/MCP / `C` copy all visible on that tab → pick target profile in sidebar (Enter)

## Safety

- Sync and migration compare whole skill packages, including nested files and symlinks, before dropping identical copies. If packages differ, the report lists their paths and leaves both versions in place. Resolve the differences and rerun `sync --apply`.
- Shared `~/.agents/skills` is emptied/parked on migrate/apply so profiles cannot leak
- MCP edits preserve unrelated JSON settings, TOML tables and harness-specific options.
- Prefer `$ENV_NAME` in MCP configs — do not commit secrets
- Always `diff` / `tui --dry-run` before the first real apply

## Status (0.1)

- workspace library + per-profile skills
- migrate / apply parks shared Agent Skills pool
- `skill install` → active workspace
- discover / profiles / Ink TUI (stage → apply)
- cost estimates, MCP import/scrub

## License

MIT

### Claude Code plugins

The Plugins tab and `agent-hub discover` show Claude Code user-scope installations. Select the Claude column to set each plugin for a workspace, then save and apply it. A profile may also contain:

```yaml
plugins:
  my-plugin@marketplace:
    claude: true
```

Applying a profile disables user-scope plugins absent from it; existing profiles without `plugins` therefore disable them too. Use `agent-hub diff <profile>` to preview changes. Agent Hub changes `enabledPlugins` in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) and leaves the installation and cache intact. Install plugins with Claude Code first. Project, local, managed, and session settings can override user settings; Agent Hub does not manage those scopes. Reload or restart Claude Code if needed to pick up changes. Plugin token costs are not estimated.

The Skills tab also lists skills found inside installed user-scope Claude plugins, marked `inherited` with their plugin as the source. Their state follows the plugin in the selected workspace (including staged changes); they cannot be toggled or copied independently. Discovery covers the plugin’s default `skills/` directory and paths in its plugin manifest. Project-scoped plugins and marketplace-only component declarations are not included.
