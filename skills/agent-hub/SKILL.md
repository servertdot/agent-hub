---
name: agent-hub
description: Manage skills and MCP across Cursor, Claude Code, Codex, pi, OMP, and Antigravity via agent-hub profiles/workspaces. Use when switching profiles, installing/removing/copying skills or MCP, syncing npx/harness installs into the active profile, applying or diffing a profile, or debugging why a harness still shows the wrong skill set.
---

# agent-hub

Use `agent-hub` or `ahub`. The default Hub directory is `~/.agent-hub`. Respect `AGENT_HUB_DIR`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`.

## Start with the current state

1. Run `agent-hub status` and `agent-hub discover --project "$PWD"` in the intended project. An executable, a configuration and enabled management are independent. Antigravity is opt-in.
2. Identify the active profile and the one the user wants to edit. Profiles store flags in `profiles/<name>.yaml`. Private skills and MCP settings live in `workspaces/<name>/skills` and `workspaces/<name>/mcp.yaml`. The library holds migrated packages. The global MCP catalog supplies defaults.
3. Before the first cleanup, offer `agent-hub profile save original --project "$PWD"` with an unused name. It captures client flags, private skills, safe MCP differences and Claude user plugins. `migrate` moves packages. Preview it first and retain the original membership with `profile save` before the first apply.
4. Run `agent-hub diff NAME` with the intended project, harness and external-resource options. Check moves, replacements, disables, inherited skills, missing sources and blockers, even with zero edits. Use the same options for `apply` once the scope is clear. An empty profile prunes managed projections. Editing `state.json` alone cannot switch them.

## Choose scope explicitly

- `--harness ID` targets one enabled client. A scoped apply leaves the shared directory and active profile unchanged. Scoped install enables only that client. Scoped remove clears its membership and retains the package.
- Check whether another client shares the same `skills` directory through a symlink or a home directory override. On a case-insensitive volume, differences in the spelling of a directory or skill such as `Demo` and `demo` can still lead to the same entry. Even a new skill or a link redirected to a different profile would affect that client. Preserve the existing skills and explain the conflict. Repeat `diff` once the directories are separate.
- `--project DIR` selects Claude Code and Cursor CLI project switches. Global application leaves project-specific disable lists intact. Provide the same project for re-enabling. Approval belongs to the user. Cursor IDE 3.34.8 connected despite the CLI project disable in isolation. Tell the user when a separate IDE action is required.
- `--external keep` keeps unmanaged packages, links and servers local. `--external import` moves real skill packages to the destination and enables new ones for selected clients. Unmanaged MCP definitions stay local. `--external strict` retains new packages disabled in the workspace, prunes extra links and disables extra servers.
- `--shared import` moves shared skills out of `~/.agents/skills`. This affects other clients. `--shared keep` leaves them available there. Use `--exclude skill/NAME,mcp/NAME,plugin/NAME` for explicit exceptions. Exclusions leave the active profile unchanged.
- Exit code 0 indicates success or no changes, 2 indicates a blocked plan and 1 indicates invalid input or execution failure. Surface blockers and available choices to the user. Do not silently choose strict cleanup, remove a conflicting package or grant approval.

## Resource commands

```bash
agent-hub skill install <path-or-bundled-name> [--profile NAME] [--harness ID] [--apply]
agent-hub mcp install <file> [--name SERVER] [--profile NAME] [--harness ID] [--apply]
agent-hub skill copy <names...> --from A --to B [--apply]
agent-hub mcp copy --all --from A --to B [--apply]
agent-hub skill adopt <library-name> [--apply]
agent-hub mcp adopt <catalog-name> [--apply]
agent-hub skill remove <name> [--apply]
agent-hub mcp remove <name> [--project DIR] [--apply]
agent-hub sync [--profile NAME] [--apply]
agent-hub watch [--apply]
```

Both resource types support `list`, named or bulk `copy`, `install`, `adopt` and `remove`. Use copy for a name owned by another workspace. Skill paths resolve from the current directory, then the package root, then bundled skills. Compare conflicting packages in full, including nested files and links. Package-shipped skills such as pi extensions remain outside Hub management.

`sync` imports real packages from managed client directories and the shared directory. `sync --apply` prepares that import and profile projection together. Use `--shared keep` on sync to keep shared installations in place. Inspect `catalog.skillRoots` for extra read-only sources.

`watch` imports new skill names. `watch --apply` projects only the incoming skills. MCP changes are suggestions for Inbox. Use `--sources codex,pi` to limit approved incoming roots, adding `agents` for the shared directory. A mismatch between `--profile` and the active profile holds imports for review. Conflicts leave unrelated names eligible. Use `--dry-run` for a write-free simulation, including one scan for watch.

Review link changes in `sync --apply --dry-run`. Matching links follow imported packages. A remaining dependent link can block a move or deletion even when its client is unmanaged. Check links to whole `skills` directories as well as individual packages. Profile-only skill removal keeps packages still in use. Preview `skill remove NAME --profile PROFILE --apply --dry-run` to remove a package together with its links.

## MCP and secrets

Before overwriting a snapshot, review `profile save NAME --dry-run`. Unmanaged clients retain saved flags, overrides and inheritance from the global catalog. Applying a profile restores the saved connection of an existing disabled server and leaves missing disabled servers absent.

Install JSON, JSONC, YAML or TOML with a stdio command or supported HTTP/SSE URL. Agent Hub validates the batch and normalizes `serverUrl`, `env_vars` and `http_headers`. For a workspace server, the `byHarness` entry precedes common settings and then the global catalog. `preserveHarnessSettings: true` blocks fallback and cannot restore missing local credentials. Keep these connections local or prepare safe environment references. Avoid storing, logging or pasting secret values or private backups. Inspect `scrub-harnesses` before `--write` and preview `scrub-catalog`.

Files verified means the local changes were read back. Client loading, approval, project settings and session refresh are separate checks. Do not launch a client to test an MCP server unless the user requested verification. A client check can contact the server. Report unverified states explicitly.

## Editor and recovery

- `tui` and `tui --menu` share the plan. `--dry-run` simulates edits, creation, copying and saving in memory. In Ink use `p` for profiles, `n` to create, `1`–`4` for tabs, `/` to search and `h` to select editing scope. Use `i` for details.
- Open Actions with `a` in Ink or `actions` in the menu. Open Inbox with `I`, review source, ownership and differences, then Enter to add, `l` to leave local, `d` to defer or `i` to ignore the current version. These source-specific exceptions in `inbox.json` survive profile switches and protect against import and cleanup. A changed ignore reappears. Use `x` then `u` to review and release an exception.
- `+` installs from a folder, library or MCP file. Space marks entries, `p` cycles profiles, `t` clears/selects all targets, numbers toggle clients and `g` cycles groups. Check conflicts, missing variable names and destination. Choose incoming (`r`), existing profile (`c`), keep (`k`), rename (`n`) or defer (`d`). Review save (`w`) or save and apply (`a`), then confirm in Changes. Saving alone preserves the shared copy. Moving it requires `m` and apply.
- Use `b` to save groups in `config.yaml`. In Skills or MCP mark rows with `v`, clear with `V`, and use `S` to align. Choose a source with `s`, targets with numbers or `g`, then `f` to filter differences. Reopen `S` to plan the visible marks or filtered rows. Replacement, removing extras and releasing exceptions are separate opt-ins. Scoped alignment and installation retain the active profile.
- `N` duplicates the edited profile and private resources. `P` compares with a saved destination. Mark differences with Space, then Enter to review their transfer. `B` returns to the previous profile using its current saved settings. History checks linked package versions on new operations. Undo later changes first if the version needed for rollback has changed.
- `w` saves the current draft and management settings. `r` reloads without discarding drafts. Keep independent edits and resolve overlapping cells explicitly. `c/C` copy one or filtered resources with draft flags. `d/e` affect filtered rows, `D/E` the full tab.
- First Enter opens Changes, Esc goes back and the second Enter confirms. When skill/MCP cells are staged (without plugin edits), Changes opens in `staged` scope so unrelated resources and the active profile stay unchanged. Once a profile is active, Changes defaults to safe non-destructive policies (`local: keep`, `shared: keep`, and unstaged Cursor/Claude project-only MCPs kept untouched while explicitly staged disables still block). In Changes use `f` to resolve policy/project-only MCP blockers safely in one keypress, `w` to save the draft without applying to clients, `o` to cycle `staged`/`harness`/`full` scope, `e` to skip project-only MCP blockers for this apply, `v` to toggle full details, `k/i/x` for local keep, import or strict, and `l/s` for shared keep or import (in `full` scope). Back in the matrix `z` excludes a resource for one apply. The draft flag is still saved. In the menu use `a` twice or `q` to cancel.
- After a crash, preview recovery of completed writes and the interrupted rename. Unstarted paths are left alone. If an older rollback would remove the active profile or a linked package, resolve the listed dependencies or undo the later activation first.
- Before undoing a profile switch, check that the previous profile and each restored link's `SKILL.md` will be available. If a separate operation removed them, review and reverse that removal before retrying the switch rollback.
- Use `H` for History and `u` for rollback preview. In the CLI use `history`, `history ID`, `rollback ID --dry-run` and `rollback ID`. An interruption takes priority. Preserve any later external edit and inspect the blocked path before retrying. History retains 20 finished operations by default. `history --keep N` deletes older completed points.

## Claude Code plugins

The Plugins tab lists installed user-scope Claude Code plugins; toggle the Claude column, save and apply. Profiles can contain `plugins: { "my-plugin@marketplace": { claude: true } }`. Applying a profile disables user-scope plugins not enabled in it, including when an older profile has no `plugins` section. Use `agent-hub diff <profile>` first to preview. Agent Hub edits user `enabledPlugins` only, never installs or removes plugin files. Project/local/managed/session settings can override this user scope. `CLAUDE_CONFIG_DIR` is respected.

Skills supplied by user-scope Claude plugins appear in Skills as read-only inherited rows. Their state follows the plugin in the Plugins tab, including staged changes; they are not standalone skills and cannot be copied or toggled individually.
