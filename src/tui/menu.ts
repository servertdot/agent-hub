import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { clientFound, hasConfiguration } from "../adapters/index.ts";
import { HARNESSES } from "../types.ts";
import { StalePlan } from "../changes.ts";
import { rowKey } from "../alignment.ts";
import { Actions, shortcuts } from "./actions.ts";
import { operationDetails, findOperation, history, operationTitle, type Operation } from "../history.ts";
import {
  Editor,
  MergeConflict,
  hasResolvableBlockers,
  projectOnlyMcpBlockers,
  reviewRestore,
  type EditorOptions,
  type Review,
} from "./editor.ts";
import {
  cycleMainTab,
  effectiveFlag,
  enabledHarnessIds,
  MAIN_TABS,
  mainTabLabel,
  setAllHarnesses,
  setKindFlags,
  toggleCell,
  toggleHarness,
  visibleRows,
} from "./model.ts";

export async function runNumberedMenu(options: EditorOptions) {
  const editor = new Editor(options);
  const actions = new Actions(editor);
  let inActions = false;
  const rl = createInterface({ input: stdin, output: stdout, terminal: !!stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  const print = (s: string) => stdout.write(s + "\n");
  let review: Review | undefined;
  let conflict: "save" | "review" | undefined;
  let quitting = false;
  let operations: Operation[] = [];
  let col = 0;
  try {
    for (;;) {
      const s = editor.state;
      const visible = visibleRows(s);
      const cols = editor.columns;
      if (col >= cols.length) col = 0;
      const selected = cols[col];
      const eligible = visible.filter(
        (r) => !r.plugin && (r.kind !== "plugin" || cols.includes("claude")),
      );
      print(
        `\n${editor.dryRun ? "DRY-RUN · " : ""}agent-hub · active ${editor.active ?? "(none)"} · editing ${s.profileName}${editor.dirty ? "*" : ""} · drafts ${[...(s.drafts?.keys() ?? [])].join(", ") || "-"}`,
      );
      if (conflict) print("Concurrent edits · mine use draft · disk keep external cells · q back");
      else if (quitting)
        print("Unsaved drafts · w save current · all save and quit · discard quit · q return");
      else if (review) {
        print(review.lines.join("\n"));
        const policyStatus =
          !review.restore && (!review.refresh || review.previous)
            ? [
                review.scope ? `scope: ${review.scope}` : null,
                review.external ? `local: ${review.external}` : null,
                (review.scope === "full" || review.previous) && review.shared
                  ? `shared: ${review.shared}`
                  : null,
              ]
                .filter(Boolean)
                .join(" · ")
            : "";
        if (policyStatus) print(policyStatus);
        print(
          (review.refresh && !review.previous) || review.restore
            ? "a/Enter confirm · q cancel"
            : [
                "a/Enter confirm",
                "q cancel",
                hasResolvableBlockers(review) ? "f resolve safely" : null,
                !review.refresh && editor.dirty ? "w save draft" : null,
                !review.refresh && editor.availableScopes().length > 1 ? "o scope" : null,
                projectOnlyMcpBlockers(review).length ? "e skip MCP" : null,
                "k keep · i import · x strict",
                !review.scope || review.scope === "full" || review.previous
                  ? "l/s keep/import shared"
                  : null,
                review.plan && (!review.refresh || review.previous) ? "v details" : null,
              ]
                .filter(Boolean)
                .join(" · "),
        );
      } else if (inActions) {
        print(actions.page.title);
        actions.page.items.forEach((item, i) =>
          print((i === actions.index ? "› " : "  ") + (i + 1) + " " + item),
        );
        print([...actions.info, ...actions.page.hints, actions.message].join("\n"));
        if (!actions.page.submit) print("up/down or row # · space mark · Enter open · q back");
      } else {
        print(
          `1 Skills  2 MCP  3 Plugins  4 Harnesses · ${mainTabLabel(s.mainTab)} · filter /${s.query} · scope ${s.harnessTab} · column ${selected ?? "-"}`,
        );
        if (s.mainTab === "harness")
          HARNESSES.forEach((id, i) =>
            print(
              `${i + 1}  ${id} managed=${s.harnessEnabled[id] ? "on" : "off"} client=${clientFound(id) ? "found" : "unknown"} config=${hasConfiguration(id) ? "yes" : "no"}`,
            ),
          );
        else {
          print("   draft/file  " + cols.join("  ") + " · client unverified");
          visible.forEach((r, i) => {
            const cells = cols.map((h) => {
              const flag = effectiveFlag(r, h, s.staged, s.profile);
              return `${flag === undefined ? "-" : Number(flag)}/${r.flags[h] === undefined ? "-" : Number(r.flags[h])}`;
            });
            print(
              `${i + 1}  ${r.name}  ${cells.join("  ")}  ${r.plugin ? "inherited · " + r.plugin : r.diagnostics?.join(", ") || r.owner || ""}` +
                (editor.marked.has(rowKey(r)) ? " ✓" : "") +
                (s.differences?.get(rowKey(r))?.join(", ") ?? ""),
            );
          });
        }
        print(
          `n # toggle · d/e/C ${eligible.length} filtered · D/E tab · h scope · col · /text · w save · a Changes · H History · ? help · q quit`,
        );
        print(
          `actions · I Inbox ${editor.incoming.length} · + install · v # mark · V clear · f differences ${s.differences ? "on" : "off"} · S align · b groups · N duplicate · P compare · B previous`,
        );
      }
      stdout.write("> ");
      const input = await lines.next();
      if (input.done) return;
      const line = input.value.trim();
      try {
        if (conflict) {
          const action = conflict;
          conflict = undefined;
          if (line === "mine" || line === "disk") {
            const resolution = line === "mine" ? "draft" : "disk";
            if (action === "review") review = await editor.review(resolution);
            else print(await editor.save(resolution));
          }
          continue;
        }
        if (quitting) {
          quitting = false;
          if (line === "discard") return;
          if (line === "all") {
            await editor.saveAll();
            return;
          }
          if (line === "w") print(await editor.save());
          continue;
        }
        if (review) {
          if (["q", "esc", "cancel"].includes(line)) {
            review = undefined;
            continue;
          }
          if (line === "a" || line === "") {
            if (review.files.blockers.length) {
              print("Resolve blockers before confirmation.");
              continue;
            }
            const current = review;
            try {
              print((await editor.confirm(current)).join("\n"));
              review = undefined;
            } catch (err) {
              if (!(err instanceof StalePlan)) throw err;
              print(err.message);
              review = undefined;
              review = await editor.rebuild(current);
            }
          } else if (line === "w" && !review.restore && !review.refresh) {
            if (!editor.dirty) print("Nothing staged to save");
            else {
              print((await editor.save()) + " (clients unchanged)");
              review = undefined;
            }
          } else if (line === "f" && !review.restore && (!review.refresh || review.previous)) {
            if (!editor.resolveSafely(review)) print("No policy blockers to resolve automatically");
            else review = await editor.rebuild(review);
          } else if (line === "o" && !review.restore && !review.refresh) {
            if (editor.availableScopes().length <= 1) print("Only full scope available");
            else {
              editor.cycleScope();
              review = await editor.rebuild(review);
            }
          } else if (line === "e" && !review.restore && (!review.refresh || review.previous)) {
            if (!editor.excludeProjectOnlyMcp(review)) print("No project-only MCP blockers");
            else review = await editor.rebuild(review);
          } else if (line === "v" && review.plan && (!review.refresh || review.previous)) {
            review = editor.toggleVerbose(review);
          } else if (
            !review.restore &&
            (!review.refresh || review.previous) &&
            ["i", "k", "x", "s", "l"].includes(line)
          ) {
            if (line === "s" || line === "l") {
              if (review.scope && review.scope !== "full" && !review.previous) {
                print("Shared policy applies in full scope · enter o to switch");
                continue;
              }
              editor.shared = line === "s" ? "import" : "keep";
            } else editor.external = line === "i" ? "import" : line === "x" ? "strict" : "keep";
            review = await editor.rebuild(review);
          }
          continue;
        }
        if (inActions || line === "actions" || (line !== "a" && shortcuts.some((key) => key === line))) {
          if (inActions && !actions.page.submit && /^row \d+$/.test(line)) {
            const i = Number(line.slice(4)) - 1;
            if (actions.page.items[i]) actions.index = i;
            continue;
          }
          const result: void | "back" | Review = !inActions
            ? await actions.start(line)
            : actions.page.submit
              ? await actions.key(line === "esc" ? "esc" : "enter", line)
              : await actions.key(line === "space" ? " " : line || "enter");
          inActions = !result;
          if (result && result !== "back") review = result;
          continue;
        }
        if (line === "q") {
          if (!editor.dirty || editor.dryRun) return;
          quitting = true;
        } else if (line === "a" || !line) {
          const r = await editor.review();
          if (!r.files.changes.length && !r.files.blockers.length)
            print(["Already matches", ...r.files.warnings].join("\n"));
          else review = r;
        } else if (line === "w") print(await editor.save());
        else if (line === "r") await editor.reload();
        else if (line === "H" || line === "history") {
          operations = await history();
          print(
            operations.map((op, i) => `${i + 1}  ${operationTitle(op)}`).join("\n") || "(empty history)",
          );
          print("show # details · u # review rollback");
        } else if (/^(show|u)( |$)/.test(line)) {
          const [action, id] = line.split(" ");
          const op = operations[Number(id) - 1] ?? (await findOperation(id));
          if (action === "u") review = reviewRestore(op);
          else print(operationDetails(op).join("\n"));
        } else if (line === "p") print(editor.names.join(", ") + " · p <name> · p new <name>");
        else if (line.startsWith("p new ")) await editor.create(line.slice(6).trim());
        else if (line.startsWith("p ")) await editor.open(line.slice(2).trim());
        else if (line === "t" || /^[1-4]$/.test(line)) {
          s.mainTab = line === "t" ? cycleMainTab(s.mainTab) : MAIN_TABS[Number(line) - 1]!;
          col = 0;
        } else if (/^[dDeE]$/.test(line)) {
          const on = line.toLowerCase() === "e";
          editor.state =
            s.mainTab === "harness"
              ? setAllHarnesses(s, on)
              : setKindFlags(s, s.mainTab, on, cols, line === line.toUpperCase());
        } else if (line === "col") col = (col + 1) % Math.max(1, cols.length);
        else if (line === "h") {
          const order = ["all", ...enabledHarnessIds(s.harnessEnabled)] as const;
          s.harnessTab = order[(order.indexOf(s.harnessTab) + 1) % order.length]!;
          col = 0;
        } else if (line === "s") s.sort = s.sort === "name" ? "cost" : "name";
        else if (line.startsWith("/")) s.query = line.slice(1);
        else if (/^[cC] /.test(line) && (s.mainTab === "skill" || s.mainTab === "mcp")) {
          const [, number, name] = line.match(/^c (\d+) (.+)$/) ?? [];
          const row = visible[Number(number) - 1];
          const copy = line.startsWith("C ") ? eligible : row && !row.plugin ? [row] : [];
          print(
            await editor.copy(
              s.mainTab,
              copy.map((r) => r.name),
              name ?? line.slice(2).trim(),
            ),
          );
        } else if (/^v \d+$/.test(line)) editor.mark(visible[Number(line.slice(2)) - 1]);
        else if (line === "V") editor.marked.clear();
        else if (line === "f") await editor.filterDifferences();
        else if (/^z \d+$/.test(line)) {
          const row = visible[Number(line.slice(2)) - 1];
          if (row && !row.plugin) {
            const key = row.kind + "/" + row.name;
            if (!editor.excluded.delete(key)) editor.excluded.add(key);
          }
        } else if (/^(n )?\d+$/.test(line)) {
          const i = Number(line.replace(/^n /, "")) - 1;
          if (s.mainTab === "harness") {
            const id = HARNESSES[i];
            if (!id) continue;
            const result = toggleHarness(s, id);
            editor.state = result.state;
            if (result.error) print(result.error);
          } else if (visible[i] && selected) editor.state = toggleCell(s, visible[i]!, selected);
        } else
          print(
            "p [new] name · c # target / C target copy draft · z # exclude · r reload · H history · u # rollback",
          );
      } catch (err) {
        if (err instanceof MergeConflict && !inActions && (line === "a" || line === "w" || !line)) {
          conflict = line === "w" ? "save" : "review";
          review = undefined;
        }
        print(err instanceof Error ? err.message : "Action failed");
      }
    }
  } finally {
    rl.close();
  }
}
