import React, { useEffect, useReducer, useRef, useState } from "react";
import { Box, Text, render, useApp, useInput, useStdout } from "./ink.ts";
import { HARNESSES, type HarnessId, type MatrixRow } from "../types.ts";
import { hasConfiguration, clientFound } from "../adapters/index.ts";
import { operationDetails, history, pending, type Operation } from "../history.ts";
import { StalePlan } from "../changes.ts";
import { rowKey } from "../alignment.ts";
import { Actions, shortcuts } from "./actions.ts";
import {
  Editor,
  MergeConflict,
  blockerHint,
  hasResolvableBlockers,
  help,
  projectOnlyMcpBlockers,
  reviewRestore,
  type EditorOptions,
  type Review,
} from "./editor.ts";
import {
  cellKey,
  countByKind,
  countEnabledHarnesses,
  cycleMainTab,
  effectiveFlag,
  enabledHarnessIds,
  harnessFlagsEqual,
  MAIN_TABS,
  mainTabLabel,
  setAllHarnesses,
  setKindFlags,
  toggleCell,
  toggleHarness,
  visibleRows,
  type MainTab,
} from "./model.ts";
import { fit, geometry, LIST_TOP, PROFILE_LIST_TOP, wrapLines } from "./layout.ts";
import { scrollToKeepCursor } from "./viewport.ts";
import {
  hitKindBulk,
  hitMainTab,
  kindSectionHits,
  mainTabChrome,
  kindBulkOffChrome,
  kindBulkOnChrome,
} from "./mouse.ts";
import { useMouse } from "./useMouse.ts";
import { roles } from "./theme.ts";

type Mode =
  | "matrix"
  | "search"
  | "new"
  | "copy"
  | "changes"
  | "history"
  | "details"
  | "report"
  | "quit"
  | "conflict"
  | "help"
  | "actions"
  | "error"
  | "resource";

export async function runInk(options: EditorOptions) {
  await render(<App {...options} />, { exitOnCtrlC: false }).waitUntilExit();
}

export function App(options: EditorOptions) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [editor] = useState(() => {
    const e = new Editor(options);
    e.verbose = false;
    return e;
  });
  const [actions] = useState(() => new Actions(editor));
  const [, refresh] = useReducer((n) => n + 1, 0);
  const [mode, setMode] = useState<Mode>("matrix");
  const [sidebar, setSidebar] = useState(false);
  const [sideCursor, setSide] = useState(Math.max(0, editor.names.indexOf(editor.state.profileName)));
  const [newName, setNewName] = useState("");
  const [copy, setCopy] = useState<{ kind: "skill" | "mcp"; names: string[] }>();
  const [col, setCol] = useState(0);
  const [flash, setFlash] = useState("");
  const [review, setReview] = useState<Review>();
  const [operations, setOperations] = useState<Operation[]>([]);
  const [opIndex, setOpIndex] = useState(0);
  const [report, setReport] = useState<string[]>([]);
  const [scroll, setScroll] = useState(0);
  const [conflict, setConflict] = useState<"save" | "review">("save");
  const busy = useRef(false);
  const top = useRef(0);
  const s = editor.state;
  const width = stdout.columns || 80;
  const height = stdout.rows || 24;
  const visible = visibleRows(s);
  const cols = editor.columns;
  const layout = geometry(width, height, cols.length, sidebar);
  const { page, cell, main, name: nameWidth } = layout;
  const colIndex = Math.min(col, Math.max(cols.length - 1, 0));
  const offset = Math.max(0, colIndex - layout.columns + 1);
  const shownCols = cols.slice(offset, offset + layout.columns);
  const harness = cols[colIndex];
  const harnessTab = s.mainTab === "harness";
  const count = harnessTab ? HARNESSES.length : visible.length;
  const cursor = Math.max(0, Math.min(count - 1, s.cursor));
  const selected = visible[cursor];
  const eligible = visible.filter(
    (row) => !row.plugin && (row.kind !== "plugin" || cols.includes("claude")),
  );
  const start = scrollToKeepCursor(cursor, top.current, page, count);
  const sideStart = scrollToKeepCursor(sideCursor, 0, page + 1, editor.names.length + 1);
  const counts = { ...countByKind(s.rows), harness: countEnabledHarnesses(s.harnessEnabled) };
  const hits = kindSectionHits(counts, layout.sidebar);
  const wideTabs = hits.tabs.at(-1)!.endCol <= width;
  const tabs = MAIN_TABS.map((tab, i) =>
    wideTabs
      ? mainTabChrome(tab, i, counts[tab])
      : main >= 50
        ? ` ${i + 1} ${mainTabLabel(tab)} `
        : ` ${i + 1}:${mainTabLabel(tab).slice(0, 3)} `,
  );
  let tabX = layout.sidebar;
  const tabHits = tabs.map((label, i) => {
    const startCol = tabX;
    tabX += label.length;
    return { tab: MAIN_TABS[i]!, startCol, endCol: tabX };
  });
  const onMatrix = ["matrix", "search", "new", "copy"].includes(mode);
  const operation = operations[opIndex];
  const title = `${editor.dryRun ? "DRY-RUN  " : ""}agent-hub  ● ${editor.active ?? "(none)"}  ✎ ${s.profileName}${s.staged.size ? "*" : ""}  ${s.staged.size} staged${harnessFlagsEqual(editor.savedHarness, s.harnessEnabled) ? "" : "  settings*"}${s.drafts?.size ? "  drafts " + [...s.drafts.keys()].join(", ") : ""}`;
  const lines =
    mode === "changes"
      ? (review?.lines ?? [])
      : mode === "help"
        ? help
        : mode === "details" && operation
          ? operationDetails(operation)
          : report;
  const panel = wrapLines(lines, width - 1);
  const panelPage = Math.max(1, height - 4);
  const panelStart =
    mode === "history"
      ? scrollToKeepCursor(opIndex, 0, panelPage, operations.length)
      : Math.min(scroll, Math.max(0, panel.length - panelPage));

  useEffect(() => {
    stdout.on("resize", refresh);
    return () => {
      stdout.off("resize", refresh);
    };
  }, [stdout]);
  useEffect(() => {
    top.current = start;
  }, [start]);
  useEffect(() => {
    void history().then((ops) => {
      const i = ops.findIndex(pending);
      if (i >= 0) {
        setOperations(ops);
        setOpIndex(i);
        setMode("history");
        setFlash("Interrupted operation · u review recovery");
      }
    });
  }, []);

  function back() {
    setMode("matrix");
    setSidebar(false);
    setScroll(0);
    setFlash("");
  }
  function run(fn: () => Promise<void>, intent: "save" | "review" | "action" = "save") {
    if (busy.current) return;
    busy.current = true;
    setFlash("");
    refresh();
    void fn()
      .catch((err) => {
        setScroll(0);
        if (intent === "action" && mode === "actions") {
          actions.message = err instanceof Error ? err.message : "Action failed";
          return;
        }
        if (intent === "action") {
          setReport([err instanceof Error ? err.message : "Action failed"]);
          setMode("error");
          return;
        }
        setConflict(intent);
        if (err instanceof MergeConflict) {
          setReport(err.conflicts);
          setMode("conflict");
        } else {
          setReport([err instanceof Error ? err.message : "Action failed"]);
          setMode("error");
        }
      })
      .finally(() => {
        busy.current = false;
        refresh();
      });
  }
  function showReview(next: Review) {
    setScroll(0);
    setReview(next);
    setMode("changes");
  }
  function action(key: string, text?: string) {
    run(async () => {
      const result = await (mode === "actions" ? actions.key(key, text) : actions.start(key));
      if (result === "back") back();
      else if (result) showReview(result);
      else setMode("actions");
    }, "action");
  }
  function prepare(resolution?: "draft" | "disk") {
    run(async () => {
      const next = await editor.review(resolution);
      if (!next.files.changes.length && !next.files.blockers.length) {
        back();
        if (next.files.warnings.length) {
          setReport(["Already matches · files only", ...next.files.warnings]);
          setMode("report");
        } else setFlash("Already matches · files only. Client state unverified.");
      } else showReview(next);
    }, "review");
  }
  function save(resolution?: "draft" | "disk") {
    run(async () => {
      const message = await editor.save(resolution);
      back();
      setFlash(message);
    });
  }
  function confirm() {
    if (!review) return;
    if (review.files.blockers.length) {
      setFlash(
        blockerHint(review, {
          canScope: !review.refresh && editor.availableScopes().length > 1,
          canSave: !review.refresh && editor.dirty,
        }),
      );
      return;
    }
    run(
      async () => {
        try {
          setReport(await editor.confirm(review));
          setScroll(0);
          setMode("report");
        } catch (err) {
          if (!(err instanceof StalePlan)) throw err;
          showReview(await editor.rebuild(review));
          setFlash("Files changed · review the new plan before confirming");
        }
      },
      review.refresh ? "action" : "review",
    );
  }
  function openHistory() {
    run(async () => {
      setOperations(await history());
      setOpIndex(0);
      setScroll(0);
      setMode("history");
    });
  }
  function tab(next: MainTab) {
    s.mainTab = next;
    s.cursor = 0;
    setCol(0);
    setSidebar(false);
    refresh();
  }
  function bulk(on: boolean, whole = false, kind = s.mainTab) {
    if (kind === "harness") editor.state = setAllHarnesses(s, on);
    else editor.state = setKindFlags({ ...s, mainTab: kind }, kind, on, cols, whole);
    setFlash(`${whole ? "Whole tab" : "Filtered rows"} · ${on ? "on" : "off"} · ${s.harnessTab}`);
    refresh();
  }
  function toggle(i: number, id?: HarnessId) {
    s.cursor = i;
    if (harnessTab && HARNESSES[i]) {
      const result = toggleHarness(s, HARNESSES[i]!);
      editor.state = result.state;
      editor.state.harnessTab = "all";
      if (result.error) setFlash(result.error);
    } else if (visible[i] && id) {
      const row = visible[i]!;
      if (row.plugin) setFlash("Inherited · edit " + row.plugin + " in Plugins");
      else editor.state = toggleCell(s, row, id);
    }
    refresh();
  }
  function choose(i: number) {
    setSide(i);
    const name = editor.names[i];
    if (!name) {
      if (mode !== "copy") {
        setNewName("");
        setMode("new");
      }
      return;
    }
    run(async () => {
      if (mode === "copy" && copy) {
        const msg = await editor.copy(copy.kind, copy.names, name);
        back();
        setFlash(msg);
      } else {
        await editor.open(name);
        back();
      }
    });
  }
  function beginCopy(many: boolean) {
    if (s.mainTab !== "skill" && s.mainTab !== "mcp") return;
    const names = (many ? eligible : selected && !selected.plugin ? [selected] : []).map((r) => r.name);
    if (!names.length || editor.names.length < 2) {
      setFlash(
        selected?.plugin
          ? "Inherited skill · manage its plugin"
          : "Select standalone resources and another profile",
      );
      return;
    }
    setCopy({ kind: s.mainTab, names });
    setSide(editor.names.findIndex((n) => n !== s.profileName));
    setSidebar(true);
    setMode("copy");
  }

  useMouse(({ column, row }) => {
    if (busy.current || (mode !== "matrix" && mode !== "copy")) return;
    if (column < layout.sidebar) {
      const i = row - PROFILE_LIST_TOP + sideStart;
      if (row >= PROFILE_LIST_TOP && row < LIST_TOP + page && i <= editor.names.length) choose(i);
      return;
    }
    if (mode === "copy") return;
    const hit = hitMainTab(column, row, wideTabs ? hits.tabs : tabHits);
    if (hit) return tab(hit);
    const button = wideTabs && hitKindBulk(column, row, hits.bulk);
    if (button) return bulk(button.enabled, false, button.kind);
    const i = row - LIST_TOP + start;
    if (row < LIST_TOP || row >= LIST_TOP + page || i >= count) return;
    setSidebar(false);
    const j = Math.floor((column - layout.sidebar - nameWidth - 2) / cell);
    if (j >= 0 && shownCols[j]) setCol(j + offset);
    toggle(i, shownCols[j]);
  });

  useInput((input, key) => {
    if (busy.current || input.startsWith("[<")) return;
    setFlash("");
    const up = key.upArrow || input === "k";
    const down = key.downArrow || input === "j";
    const quit = () => {
      if (editor.dirty && !editor.dryRun) {
        setMode("quit");
        setScroll(0);
      } else exit();
    };
    if (key.ctrl && input === "c") return quit();
    if (mode === "actions") {
      if (key.escape) return back();
      if (key.return) return action("enter");
      if (actions.page.submit) {
        void actions.key(key.backspace || key.delete ? "backspace" : "text", key.ctrl ? "" : input);
        refresh();
        return;
      }
      if (key.pageDown || key.pageUp) {
        actions.offset = Math.max(0, actions.offset + (key.pageDown ? 1 : -1));
        refresh();
        return;
      }
      return action(key.upArrow ? "up" : key.downArrow ? "down" : input);
    }
    if (mode === "search" || mode === "new") {
      if (key.escape) return back();
      if (key.return) {
        if (mode === "search") {
          back();
          return;
        }
        run(async () => {
          await editor.create(newName);
          setSide(editor.names.indexOf(newName));
          back();
          setFlash(editor.dryRun ? "New profile simulated" : "Created " + newName);
        });
        return;
      }
      const old = mode === "new" ? newName : s.query;
      const next = key.backspace || key.delete ? old.slice(0, -1) : old + (key.ctrl ? "" : input);
      if (mode === "new") setNewName(next);
      else {
        s.query = next;
        s.cursor = 0;
        refresh();
      }
      return;
    }
    if (!onMatrix) {
      if (key.escape || input === "q") {
        if (mode === "details") {
          setMode("history");
          setScroll(0);
        } else back();
        return;
      }
      if (mode === "quit") {
        if (input === "d") exit();
        if (input === "w") save();
        if (input === "a")
          run(async () => {
            await editor.saveAll();
            exit();
          });
        return;
      }
      if (mode === "conflict" && (input === "m" || input === "l")) {
        const resolution = input === "m" ? "draft" : "disk";
        return conflict === "review" ? prepare(resolution) : save(resolution);
      }
      if (mode === "history") {
        if (up || down)
          setOpIndex(Math.max(0, Math.min(operations.length - 1, opIndex + (up ? -1 : 1))));
        if (key.return && operation) setMode("details");
      }
      if (input === "u" && ["history", "details", "report"].includes(mode)) {
        const op = mode === "report" ? editor.lastOperation : operation;
        if (op) run(async () => showReview(reviewRestore(op)));
        return;
      }
      if (mode === "changes") {
        if (key.return) return confirm();
        const policyEditable = !review?.restore && (!review?.refresh || review.previous);
        if (input === "w" && !review?.restore && !review?.refresh) {
          if (!editor.dirty) {
            setFlash("Nothing staged to save");
            return;
          }
          run(async () => {
            const message = await editor.save();
            back();
            setFlash(message + " (clients unchanged)");
          });
          return;
        }
        if (policyEditable && input === "f" && review) {
          if (!editor.resolveSafely(review)) {
            setFlash("No policy blockers to resolve automatically");
            return;
          }
          if (review.previous) run(async () => showReview(await editor.rebuild(review)), "action");
          else prepare();
          return;
        }
        if (policyEditable && input === "o" && !review?.refresh) {
          if (editor.availableScopes().length <= 1) {
            setFlash("Only full scope available");
            return;
          }
          editor.cycleScope();
          prepare();
          return;
        }
        if (policyEditable && input === "e" && review) {
          const added = editor.excludeProjectOnlyMcp(review);
          if (!added) {
            setFlash("No project-only MCP blockers");
            return;
          }
          if (review.previous) run(async () => showReview(await editor.rebuild(review)), "action");
          else prepare();
          return;
        }
        if (input === "v" && review?.plan && (!review.refresh || review.previous)) {
          setReview(editor.toggleVerbose(review));
          setScroll(0);
          refresh();
          return;
        }
        if (policyEditable && ["i", "k", "x", "s", "l"].includes(input)) {
          if (input === "s" || input === "l") {
            if (review?.scope && review.scope !== "full" && !review.previous) {
              setFlash("Shared policy applies in full scope · press o to switch");
              return;
            }
            editor.shared = input === "s" ? "import" : "keep";
          } else editor.external = input === "i" ? "import" : input === "x" ? "strict" : "keep";
          if (review?.previous) run(async () => showReview(await editor.rebuild(review)), "action");
          else prepare();
          return;
        }
      }
      if (input === "H") return openHistory();
      if (key.return && mode === "report") return back();
      if (key.pageDown || down)
        setScroll(Math.min(Math.max(0, panel.length - panelPage), scroll + (down ? 1 : panelPage)));
      if (key.pageUp || up) setScroll(Math.max(0, scroll - (up ? 1 : panelPage)));
      if (input === "G") setScroll(Math.max(0, panel.length - panelPage));
      if (input === "g") setScroll(0);
      return;
    }
    if (input === "n" && mode !== "copy") {
      setSidebar(true);
      setNewName("");
      setMode("new");
      return;
    }
    if (input === "w" && mode !== "copy") return save();
    if (mode !== "copy" && shortcuts.some((key) => key === input)) {
      actions.message = "";
      return action(input);
    }
    if (sidebar) {
      if (key.escape || input === "]") return back();
      if (up || down)
        setSide(
          Math.max(
            0,
            Math.min(editor.names.length - Number(mode === "copy"), sideCursor + (up ? -1 : 1)),
          ),
        );
      if (key.return || key.rightArrow) choose(sideCursor);
      return;
    }
    if (key.escape || input === "q") return quit();
    if (input === "?") {
      setMode("help");
      return;
    }
    if (input === "H") return openHistory();
    if (input === "r")
      return run(async () => {
        await editor.reload();
        setFlash("Refreshed · drafts retained");
      });
    if (input === "p" || input === "[" || (key.leftArrow && (!colIndex || harnessTab))) {
      setSidebar(true);
      setSide(Math.max(0, editor.names.indexOf(s.profileName)));
      return;
    }
    if (input === "c" || input === "C") return beginCopy(input === "C");
    if (key.return) return prepare();
    if (input === "v" || input === "V") {
      if (input === "V") editor.marked.clear();
      else editor.mark(selected);
      refresh();
      return;
    }
    if (input === "f" && !harnessTab) return run(() => editor.filterDifferences());
    if (input === "z" && selected && !selected.plugin) {
      const k = selected.kind + "/" + selected.name;
      if (!editor.excluded.delete(k)) editor.excluded.add(k);
      refresh();
      return;
    }
    if (input === "i" && selected) {
      setReport([
        selected.name,
        selected.metadataName ?? "",
        ...(s.differences?.get(rowKey(selected)) ?? []),
        ...(selected.diagnostics ?? []),
        ...(selected.sources?.map((ref) => ref.source + " · " + ref.path) ?? [selected.basis ?? ""]),
        ...Object.entries(selected.clients ?? {}).map(([id, note]) => id + " · " + note),
        `Estimate ~${selected.tokens ?? "?"} tokens · ${selected.costBasis ?? "unknown"}`,
      ]);
      setMode("resource");
      return;
    }
    if (input === "/" && !harnessTab) {
      s.cursor = 0;
      s.query = "";
      setMode("search");
      return;
    }
    if (key.tab || input === " ") return toggle(cursor, harness);
    if (key.leftArrow || key.rightArrow) {
      setCol((colIndex + cols.length + (key.leftArrow ? -1 : 1)) % Math.max(1, cols.length));
      return;
    }
    if (input === "t" || /^[1-4]$/.test(input))
      return tab(input === "t" ? cycleMainTab(s.mainTab) : MAIN_TABS[Number(input) - 1]!);
    if (/^[dDeE]$/.test(input) && !key.ctrl)
      return bulk(input.toLowerCase() === "e", input === input.toUpperCase());
    if (input === "h" && !harnessTab) {
      const order = ["all", ...enabledHarnessIds(s.harnessEnabled)] as const;
      s.harnessTab = order[(order.indexOf(s.harnessTab) + 1) % order.length]!;
      s.cursor = 0;
      setCol(0);
    } else if (input === "s") {
      s.sort = s.sort === "name" ? "cost" : "name";
      s.cursor = 0;
    } else if (key.home || input === "g") s.cursor = 0;
    else if (key.end || input === "G") s.cursor = Math.max(0, count - 1);
    else {
      const delta = up
        ? -1
        : down
          ? 1
          : key.pageUp
            ? -page
            : key.pageDown
              ? page
              : key.ctrl && input === "u"
                ? -Math.floor(page / 2)
                : key.ctrl && input === "d"
                  ? Math.floor(page / 2)
                  : 0;
      s.cursor = Math.max(0, Math.min(count - 1, cursor + delta));
    }
    refresh();
  });

  if (mode === "actions") {
    const { page, index } = actions;
    const available = Math.max(1, height - 3 - page.hints.length);
    const info = wrapLines(actions.info, width - 1);
    const listHeight = Math.min(
      page.items.length,
      Math.max(1, available - Math.min(info.length + 1, Math.ceil(available / 2))),
    );
    const listStart = scrollToKeepCursor(index, 0, Math.max(1, listHeight), page.items.length);
    const infoHeight = Math.max(1, available - listHeight - 1);
    const pages = Math.max(1, Math.ceil(info.length / infoHeight));
    const infoPage = Math.min(actions.offset, pages - 1);
    return (
      <Box flexDirection="column" width={width} height={height}>
        <Text bold wrap="truncate-end">
          {title}
        </Text>
        <Text color="cyan" bold wrap="truncate-end">
          {page.title}
          {page.items.length ? "   " + (index + 1) + "/" + page.items.length : ""}
          {pages > 1 ? " · details " + (infoPage + 1) + "/" + pages : ""}
        </Text>
        <Box height={available} flexDirection="column">
          {page.submit && <Text wrap="truncate-start">{"> " + actions.input + "█"}</Text>}
          {page.items.slice(listStart, listStart + listHeight).map((label, i) => (
            <Text key={i} inverse={index === listStart + i} wrap="truncate-end">
              {fit((index === listStart + i ? "› " : "  ") + label, width)}
            </Text>
          ))}
          {!!listHeight && !!info.length && <Text color="gray">{"─".repeat(Math.min(32, width))}</Text>}
          {info.slice(infoPage * infoHeight, (infoPage + 1) * infoHeight).map((line, i) => (
            <Text key={"info" + i} color={i === 0 ? "cyan" : undefined} wrap="truncate-end">
              {fit(line, width)}
            </Text>
          ))}
        </Box>
        <Text wrap="truncate-end" color="yellow">
          {busy.current ? "Checking…" : actions.message || " "}
        </Text>
        {page.hints.map((line, i) => (
          <Text key={i} wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Box>
    );
  }
  if (!onMatrix) {
    const canResolve = hasResolvableBlockers(review);
    const blocked = !!review?.files.blockers.length;
    const changesHints =
      review?.restore
        ? "Enter restore  ↑↓ scroll  Esc cancel"
        : review?.refresh && !review.previous
          ? "Enter confirm  ↑↓ scroll  Esc cancel"
          : [
              blocked && canResolve ? "f resolve safely" : "Enter apply",
              !review?.refresh && editor.dirty ? "w save draft" : null,
              !review?.refresh && editor.availableScopes().length > 1 ? "o scope" : null,
              projectOnlyMcpBlockers(review).length ? "e skip MCP" : null,
              "k/i/x local",
              !review?.scope || review.scope === "full" || review.previous ? "l/s shared" : null,
              review?.plan && (!review.refresh || review.previous) ? "v details" : null,
              "Esc back",
            ]
              .filter(Boolean)
              .join("  ");
    const hints: Record<string, string> = {
      history: "↑↓ select  Enter details  u review rollback  Esc back",
      details: "u review rollback  ↑↓ scroll  Esc History",
      changes: changesHints,
      report: "Enter matrix  H History  u review rollback  ↑↓ scroll",
      conflict: "m use draft  l keep disk changes  Esc back",
      quit: "w save current  a save all and exit  d discard  Esc return",
    };
    const label =
      mode === "changes"
        ? review?.restore
          ? "Rollback"
          : "Changes"
        : mode === "quit"
          ? "Unsaved drafts"
          : mode === "conflict"
            ? "Concurrent changes"
            : mode[0]!.toUpperCase() + mode.slice(1);
    const banner =
      mode === "changes" && review?.files.blockers.length
        ? ` · BLOCKED (${review.files.blockers.length})`
        : "";
    const policyTags =
      mode === "changes" && review && !review.restore && (!review.refresh || review.previous)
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
    const scopeTag = policyTags ? ` · ${policyTags}` : "";
    const body =
      mode === "history"
        ? operations
            .slice(panelStart, panelStart + panelPage)
            .map(
              (op, i) =>
                `${panelStart + i === opIndex ? "› " : "  "}${op.date.slice(0, 19)}  ${op.status}  ${op.label} · ${op.bytes} B`,
            )
        : mode === "quit"
          ? [s.profileName, ...(s.drafts?.keys() ?? [])]
          : panel.slice(panelStart, panelStart + panelPage);
    return (
      <Box flexDirection="column" width={width} height={height}>
        <Text bold wrap="truncate-end">
          {title}
        </Text>
        <Text color={banner ? "yellow" : "cyan"} bold wrap="truncate-end">
          {label}
          {banner}
          {scopeTag} {panelStart + 1}/{mode === "history" ? operations.length : panel.length}
        </Text>
        <Box height={panelPage} flexDirection="column">
          {(body.length ? body : ["No operations yet"]).map((line, i) => (
            <Text
              key={i}
              inverse={mode === "history" && opIndex === panelStart + i}
              color={
                line.startsWith("!")
                  ? "yellow"
                  : line.startsWith("→")
                    ? "cyan"
                    : line.startsWith("?")
                      ? "gray"
                      : undefined
              }
              wrap="truncate-end"
            >
              {fit(line, width)}
            </Text>
          ))}
        </Box>
        <Text wrap="truncate-end" color="yellow">
          {busy.current ? "Checking…" : flash || " "}
        </Text>
        <Text wrap="truncate-end">{hints[mode] ?? "↑↓ scroll  Esc back"}</Text>
      </Box>
    );
  }
  const detail =
    selected && harness
      ? rowDetail(selected, harness, editor)
      : "Tab / Space toggle management · b groups · w save · Enter preview";
  const instructions =
    mode === "copy"
      ? `Copy ${copy?.names.length} from draft → ${editor.names[sideCursor]} · Enter confirm · Esc back`
      : mode === "new"
        ? `New profile · ${newName}█`
        : mode === "search"
          ? `Search /${s.query}█`
          : `Enter Changes${editor.dirty ? "  w save" : ""}  a actions  I Inbox ${editor.incoming.length}  + install  S align  ? help  q quit`;
  const range = `${count ? cursor + 1 : 0}/${count}`;
  return (
    <Box width={width} height={height} flexDirection="column">
      <Text bold color={roles.title} wrap="truncate-end">
        {title}
      </Text>
      <Box height={page + 2}>
        {layout.sidebar > 0 && (
          <Box width={layout.sidebar} flexDirection="column">
            <Text color="cyan" bold>
              {mode === "copy" ? "Copy draft to" : "Profiles"}
            </Text>
            {[...editor.names, "+ new"].slice(sideStart, sideStart + page + 1).map((name, i) => {
              const editing = s.profileName === name;
              const dirty = editing ? s.staged.size : s.drafts?.has(name);
              return (
                <Text key={i} wrap="truncate-end" inverse={sidebar && i + sideStart === sideCursor}>
                  {fit(
                    `${editor.active === name ? "●" : " "}${editing ? "✎" : " "}${dirty ? "*" : " "} ${name}`,
                    layout.sidebar - 1,
                  )}
                </Text>
              );
            })}
          </Box>
        )}
        <Box width={main} flexDirection="column">
          <Text wrap="truncate-end">
            {tabs.map((label, i) => (
              <React.Fragment key={i}>
                <Text inverse={s.mainTab === MAIN_TABS[i]} bold>
                  {label}
                </Text>
                {wideTabs && i < 3 ? kindBulkOnChrome() + kindBulkOffChrome() : ""}
              </React.Fragment>
            ))}
          </Text>
          <Text color="gray" wrap="truncate-end">
            {harnessTab
              ? "  Client         Management   Executable   Configuration"
              : fit("  Resource  " + range, nameWidth + 2) +
                shownCols.map((id) => fit(id.slice(0, cell - 1), cell)).join("")}
          </Text>
          {harnessTab
            ? HARNESSES.slice(start, start + page).map((id, i) => (
                <Text key={id} wrap="truncate-end" inverse={!sidebar && cursor === start + i}>
                  {`${cursor === start + i ? "› " : "  "}${id.padEnd(15)}${(s.harnessEnabled[id] ? "on" : "off").padEnd(13)}${(clientFound(id) ? "found" : "unknown").padEnd(13)}${hasConfiguration(id) ? "found" : "absent"}`}
                </Text>
              ))
            : visible.slice(start, start + page).map((row, i) => {
                const focused = !sidebar && start + i === cursor;
                const label = row.plugin ? "↳ " + row.plugin.split("@")[0] + "/" + row.name : row.name;
                const mark =
                  !row.plugin && editor.marked.has(rowKey(row))
                    ? "✓"
                    : row.diagnostics?.length
                      ? "!"
                      : row.outside
                        ? "+"
                        : " ";
                return (
                  <Text key={i} wrap="truncate-end">
                    <Text inverse={focused}>
                      {focused ? "›" : " "}
                      {mark}
                      {fit(label, nameWidth)}
                    </Text>
                    {shownCols.map((id) => {
                      const value = effectiveFlag(row, id, s.staged, s.profile);
                      const changed = !row.plugin && s.staged.has(cellKey(row.kind, row.name, id));
                      const differs = value !== row.flags[id] && row.flags[id] !== undefined;
                      const glyph = value === undefined ? "-" : value ? "●" : "○";
                      return (
                        <Text
                          key={id}
                          inverse={focused && id === harness}
                          color={value ? roles.live : roles.parked}
                        >
                          {fit(`${changed ? "*" : " "}${glyph}${differs ? "≠" : " "}`, cell)}
                        </Text>
                      );
                    })}
                  </Text>
                );
              })}
          {!count && (
            <Text color="gray" wrap="truncate-end">
              No resources · Enter to review profile changes
            </Text>
          )}
        </Box>
      </Box>
      <Text wrap="truncate-end" color="cyan">
        {detail}
      </Text>
      <Text wrap="truncate-end" color={flash ? "yellow" : "gray"}>
        {busy.current
          ? "Checking…"
          : flash ||
            (s.differences || editor.marked.size
              ? `${s.differences ? "Differences · " + editor.alignment.source : "All"} · v mark · V clear · S align ${editor.selection.length} · ${range} · /${s.query}`
              : `d/e/C ${eligible.length} filtered · D/E ${counts[s.mainTab]} total · h ${s.harnessTab} · ${range} · /${s.query}`)}
      </Text>
      <Text wrap="truncate-end">{instructions}</Text>
    </Box>
  );
}

function rowDetail(row: MatrixRow, id: HarnessId, editor: Editor) {
  const s = editor.state;
  const value = effectiveFlag(row, id, s.staged, s.profile);
  const label = (v?: boolean) => (v === undefined ? "?" : v ? "on" : "off");
  const note = editor.excluded.has(row.kind + "/" + row.name)
    ? "excluded"
    : row.plugin
      ? "inherited " + row.plugin
      : s.differences?.get(rowKey(row))?.join(", ") ||
        row.diagnostics?.[0] ||
        row.clients?.[id] ||
        (row.outside ? "outside profile" : "unverified");
  return `${id} · draft ${label(value)} · file ${label(row.flags[id])} · client ${note}`;
}
