// The spreadsheet view (DESIGN §6, §9.2), on Glide Data Grid (spike S2). Glide only draws and
// reports what was typed: every change becomes ops on the task's project (SheetGrid), and
// undo and redo are the task's.
//
// The sticky header names the columns for the type of the row under the cursor (or of the
// first typed row in view), and can be pinned to a type. Column A carries a thin stripe in
// the row's type color. Validation draws in its own channel over the cells (§6.7): an inset
// dashed outline and a corner flag, red for errors and amber for warnings, with the message
// on hover. A row with an issue has its number in red or amber, and a cell flashes once when
// an edit gives it a new error. User formatting (bold, italic, fill, text color) draws under it.

import "@glideapps/glide-data-grid/dist/index.css";
import {
  CompactSelection, DataEditor, GridCellKind,
  type DataEditorRef, type DrawCellCallback, type ProvideEditorCallback, type ProvideEditorCallbackResult, type DrawHeaderCallback, type EditListItem, type GridCell, type GridColumn, type GridSelection, type Highlight, type Item, type Theme,
} from "@glideapps/glide-data-grid";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { ArmMarkJson, EntityName, FieldColumns, Format, IdsAtJson, Issue, PackId, Patch, Project, RowId, SheetEdit, SheetId, WizardCursor } from "@thek42/sapwood-core";
import { isTranslatable, numberToCol } from "@thek42/sapwood-core";
import { copyPayload, parsePaste } from "./clipboard.ts";
import { SheetGrid, typeColor, type Axis, type CellEdit, type CellView, type Rect } from "./grid.ts";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";
import { useHeaderDrag } from "./headerDrag.ts";
import { RefCellEditor, RefEditorContext, useSuggest } from "./Suggest.tsx";
import { FormulaMirror, PointingContext, usePointTarget, usePointing } from "./Pointing.tsx";
import { REF_COLORS } from "./pointing.ts";
import type { RefTarget } from "./suggest.ts";
import type { PanelCell } from "./ValuePanel.tsx";
import type { FormRow } from "./FormPanel.tsx";
import type { HistoryOf } from "./HistoryPanel.tsx";
import type { Reads } from "./view.ts";

export interface SheetProps {
  source: Source;
  sheet: string;
  /** Whether edits are allowed (signed in as an Editor, not read-only). */
  canEdit: boolean;
  /**
   * Make a change, as patches (the grid's as `sheet` patches, by position): applied to the
   * task's project here and sent, or sent to the server to apply (a project read through it).
   * Your task is started if need be.
   */
  apply(patches: Patch[]): void;
  undo(): void;
  redo(): void;
  back(): void;
  /** Go to this cell (0-based; col null: the row), once for each new `n`. */
  jump?: { row: number; col: number | null; n: number } | null;
  /** Open the issues panel. */
  showIssues(): void;
  /** Where an ID is used; where it's defined; every entity of a type. */
  findRefs(id: string, type?: string): void;
  goToDefinition(id: string, type?: string): void;
  openType(type: string): void;
  /** Edit a struct, union, list or json cell in the panel. */
  openPanel(at: PanelCell): void;
  /** The selected cell, for the panel or the form to follow while it's open; `entity`: its row is an entity's. */
  selected?(at: PanelCell | null, panel: boolean, entity: boolean): void;
  /** Open an entity's row in the form; make a new entity from one. */
  openForm?(at: FormRow): void;
  newEntity?(type: string, pack: PackId): void;
  /** Move entities, by ID, to another pack. */
  moveEntities?(ids: EntityName[]): void;
  /** The history of an entity or a cell. */
  history?(of: HistoryOf): void;
  /** Run a wizard, at the selected row for one that goes at the cursor. */
  runWizard?(name: string, cursor?: WizardCursor): void;
  /** Open an experiment arm's row (§15.6); the experiments page. */
  openArm?(sheet: SheetId, row: RowId): void;
  openExperiments?(): void;
  /** Copy a base field into an arm (a copyToArm patch), then open the arm's row. */
  changeInArm?(sheet: SheetId, row: RowId, patch: Patch): void;
}

/** How long a cell flashes for (§6.7: a brief pulse, once). */
export const PULSE_MS = 900;

export const ISSUE = { error: "#d32020", warning: "#d98a00" } as const;
const FILLS = ["#fff3b0", "#d9f2d0", "#d6e8fb", "#fbd9d6", "#eadcf8"];
const INKS = ["#b3261e", "#2f6b3a", "#1a4d8f", "#8a5a00"];

const empty = (): GridSelection => ({ columns: CompactSelection.empty(), rows: CompactSelection.empty() });

export function SheetView(p: SheetProps) {
  const tick = useSource(p.source);
  const outline = p.source.outline;
  const exists = outline.project.wb.sheets.has(p.sheet);
  // The rows come through the source: worked out here from the whole project, or read from the server.
  const g = useMemo(
    () => (exists ? new SheetGrid(outline.project, p.sheet, { rows: p.source.sheetRows(p.sheet), counts: outline.counts ? (outline.counts.sheets[p.sheet] ?? [0, 0]) : null, whole: p.source.project }) : null),
    [p.source, outline, p.sheet, tick, exists],
  );
  const ref = useRef<DataEditorRef>(null);
  const bar = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<GridSelection>(() => ({ ...empty(), current: { cell: [1, 0], range: { x: 1, y: 0, width: 1, height: 1 }, rangeStack: [] } }));
  const [pinned, setPinned] = useState("");
  const [topRow, setTopRow] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; level: Issue["level"] | "note"; message: string } | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; rect: Rect; cell: { row: number; col: number } | null; whole: Axis | null } | null>(null);
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const theme = useTheme();
  useEffect(() => setTip(null), [g]); // an edit may have settled the issue under the pointer
  // What experiment arms change here (§15.6): outlined, and the cell's menu opens the arm.
  const [marks, setMarks] = useState<ReadonlyMap<string, ArmMarkJson["arms"]>>(new Map());
  const anyExperiments = exists && outline.project.doc.experiments.size > 0;
  useEffect(() => {
    if (!anyExperiments) return setMarks(new Map());
    let gone = false;
    p.source.reads.armMarks(p.sheet).then((m) => !gone && setMarks(new Map(m.map((x) => [`${x.row}|${x.col}`, x.arms]))), () => {});
    return () => void (gone = true);
  }, [p.source, p.sheet, tick, anyExperiments]);
  /** Every arm with a row for the entity on this row (changing some cell of it, or removing it). */
  const armsOnRow = (row: number): ArmMarkJson["arms"] => {
    const r = marks.size && g ? g.rowId(row) : undefined;
    if (!r) return [];
    const out: ArmMarkJson["arms"] = [];
    for (const [k, arms] of marks) if (k.startsWith(`${r}|`)) for (const a of arms) if (!out.some((b) => b.experiment === a.experiment && b.arm === a.arm && !!b.removed === !!a.removed)) out.push(a);
    return out;
  };
  const armsAt = (row: number, col: number) => {
    if (!marks.size || !g) return undefined;
    const r = g.rowId(row), c = g.colId(col);
    return r && c ? marks.get(`${r}|${c}`) : undefined;
  };
  const armSheet = exists && outline.project.doc.sheets.get(p.sheet)?.kind === "arm" ? armOfSheet(outline.project, p.sheet) : null;

  // The flash: cells by position, and when it started. Drawn by drawCell, frame by frame.
  const pulse = useRef<{ cells: Map<string, { col: number; row: number; color: string }>; start: number } | null>(null);
  const flash = (cells: { row: number; col: number; color: string }[]) => {
    if (cells.length === 0) return;
    pulse.current = { cells: new Map(cells.map((c) => [`${c.row},${c.col}`, c])), start: performance.now() };
    const all = cells.map((c) => ({ cell: [c.col, c.row] as Item }));
    const frame = () => {
      ref.current?.updateCells(all);
      if (pulse.current && performance.now() - pulse.current.start < PULSE_MS) requestAnimationFrame(frame);
      else pulse.current = null, ref.current?.updateCells(all);
    };
    requestAnimationFrame(frame);
  };
  // A new error from an edit flashes; the errors a sheet opens with, or a row brings as it's read, don't.
  const errorKeys = useRef<{ keys: Set<string>; rows: Set<string> } | null>(null);
  useEffect(() => {
    if (!g) return;
    const errs = g.issueCells().filter((c) => c.issue.level === "error");
    const before = errorKeys.current;
    errorKeys.current = { keys: new Set(errs.map((c) => c.key)), rows: g.loadedRows() };
    if (before) flash(errs.filter((c) => !before.keys.has(c.key) && before.rows.has(c.key.slice(0, c.key.indexOf("|")))).map((c) => ({ ...c, color: ISSUE.error })));
  }, [g]);

  // Going to a cell, from the issues panel, search or references: once the grid is there to
  // go to (read through the server, a sheet just opened has no rows yet), and once only.
  const jumped = useRef<number | null>(null);
  useEffect(() => {
    if (!p.jump || !g || jumped.current === p.jump.n) return;
    jumped.current = p.jump.n;
    const { row, col } = p.jump;
    const c = col ?? 0;
    setSelection({ ...empty(), current: { cell: [c, row], range: { x: c, y: row, width: 1, height: 1 }, rangeStack: [] } });
    // Centred once Glide has brought the new selection into view itself: scrolling before
    // that, its own scroll is worked out from where the grid was, and carries it past the cell.
    // On a sheet that just opened, Glide takes focus only once it has drawn.
    ref.current?.focus();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        ref.current?.scrollTo(c, row, "both", 0, 0, { vAlign: "center", hAlign: "center" });
        ref.current?.focus();
      }),
    );
    const level = g.cell(row, c).issue?.level;
    flash([{ row, col: c, color: level ? ISSUE[level] : theme.glide.accentColor! }]);
  }, [p.jump?.n, g !== null]);

  const cur = selection.current?.cell;
  /** A cell by its stable IDs, for the panel; null past the sheet's end. */
  const cellAt = (row: number, col: number): PanelCell | null => {
    const r = g?.rowId(row);
    const c = g?.colId(col);
    return r !== undefined && c !== undefined ? { sheet: p.sheet, row: r, col: c } : null;
  };
  const openPanel = (row: number, col: number) => {
    const at = cellAt(row, col);
    if (at && g?.cell(row, col).panel) p.openPanel(at);
  };
  useEffect(() => {
    if (!g || !cur) return p.selected?.(null, false, false);
    p.selected?.(cellAt(cur[1], cur[0]), !!g.cell(cur[1], cur[0]).panel, g.rowClass(cur[1]).kind === "entity");
  }, [g, cur?.[0], cur?.[1]]);

  const headerType = useMemo(() => {
    if (!g) return null;
    if (pinned) return pinned;
    if (cur && g.rowType(cur[1])) return g.rowType(cur[1]);
    for (let r = topRow; r < topRow + 60 && r < g.liveRows; r++) if (g.rowType(r)) return g.rowType(r);
    return null;
  }, [g, pinned, cur?.[1], topRow]);

  const columns = useMemo<GridColumn[]>(() => {
    if (!g) return [];
    return Array.from({ length: g.cols }, (_, i) => {
      const name = g.columnName(headerType, i);
      return { id: String(i), title: name ? `${numberToCol(i + 1)} · ${name}` : numberToCol(i + 1), width: widths[i] ?? (i < 2 ? 140 : 120) };
    });
  }, [g, headerType, widths]);

  // A row still on its way from the server shows as loading.
  const getCellContent = useCallback(
    ([col, row]: Item): GridCell => (g!.pending(row) ? { kind: GridCellKind.Loading, allowOverlay: false } : cellContent(g!.cell(row, col), p.canEdit, theme)),
    [g, p.canEdit, theme],
  );

  const drawCell = useCallback<DrawCellCallback>(
    (args, drawContent) => {
      drawContent();
      if (args.col === 0) {
        const t = g!.rowType(args.row);
        if (t) {
          args.ctx.save(); // Glide keeps track of the fill it last set
          args.ctx.fillStyle = typeColor(t);
          args.ctx.fillRect(args.rect.x, args.rect.y, 4, args.rect.height);
          args.ctx.restore();
        }
        // "Don't suggest moving": a small pin at the cell's right.
        if (g!.keptHere(args.row)) {
          args.ctx.save();
          args.ctx.font = "11px system-ui, sans-serif";
          args.ctx.textAlign = "right";
          args.ctx.textBaseline = "middle";
          args.ctx.globalAlpha = 0.7;
          args.ctx.fillStyle = typeColor(t ?? "");
          args.ctx.fillText("📌", args.rect.x + args.rect.width - 4, args.rect.y + args.rect.height / 2);
          args.ctx.restore();
        }
      }
      // An ID that's an entity of its own only somewhere, not an override (§15.3): "new in ≥1.4".
      if (args.col === 1) {
        const n = armSheet ? null : g!.newIn(args.row);
        if (n) drawPill(args.ctx, args.rect, n.mark, theme.glide.bgCell!, theme.glide.accentLight!, theme.glide.accentColor!);
      }
      const arms = armsAt(args.row, args.col);
      if (armSheet) {
        // An arm's sheet (§15.6): a -Weapon row struck through; an ID the base doesn't have marked new.
        if (/^-/.test(g!.cell(args.row, 0).input.trim())) drawStrike(args.ctx, args.rect, theme.glide.textLight!);
        if (args.col === 1 && arms?.some((a) => a.new)) drawPill(args.ctx, args.rect, "new in this arm", theme.glide.bgCell!, "rgba(124, 77, 191, 0.16)", ARM_MARK);
      } else if (arms) drawArmMark(args.ctx, args.rect, arms);
      const issue = g!.cell(args.row, args.col).issue;
      if (issue) drawIssue(args.ctx, args.rect, issue.level);
      const fl = pulse.current?.cells.get(`${args.row},${args.col}`);
      if (fl) drawPulse(args.ctx, args.rect, fl.color, (performance.now() - pulse.current!.start) / PULSE_MS);
    },
    [g, theme, marks, armSheet],
  );

  const drawHeader = useCallback<DrawHeaderCallback>(
    (args, drawContent) => {
      if (headerType && args.columnIndex >= 2 && g?.columnName(headerType, args.columnIndex)) {
        args.ctx.save();
        args.ctx.globalAlpha = 0.14;
        args.ctx.fillStyle = typeColor(headerType);
        args.ctx.fillRect(args.rect.x, args.rect.y, args.rect.width, args.rect.height);
        args.ctx.restore();
      }
      drawContent();
    },
    [g, headerType],
  );

  /** One of the grid's edits, as the patch that makes it: run here, or by the server. */
  const send = (e: SheetEdit) => {
    const wb = outline.project.wb;
    const s = wb.sheet(p.sheet);
    p.apply([{ op: "sheet", sheet: s.name, pack: wb.packName(s.pack), edit: e }]);
  };
  const write = useCallback(
    (cells: CellEdit[]) => {
      if (cells.length === 0) return;
      send({ kind: "cells", cells });
    },
    [p.apply, p.sheet, outline],
  );

  /** The selected range; whole rows or columns as far as the sheet has them. */
  const range = (): Rect | null => {
    const r = selection.current?.range;
    if (!r || !g) return null;
    const rows = selection.columns.length > 0 ? Math.max(1, Math.min(r.height, g.liveRows - r.y)) : r.height;
    const cols = selection.rows.length > 0 ? Math.max(1, Math.min(r.width, g.liveCols - r.x)) : r.width;
    return { row: r.y, col: r.x, rows, cols };
  };
  /** Whole rows or columns are selected (from the row numbers or the headers). */
  const whole = (): Axis | null => (selection.columns.length > 0 ? "col" : selection.rows.length > 0 ? "row" : null);
  const change = (e: SheetEdit | Patch[]) => {
    setMenu(null);
    if (Array.isArray(e)) p.apply(e);
    else send(e);
    ref.current?.focus();
  };
  const clear = (r: Rect) => {
    const cells: CellEdit[] = [];
    for (let y = r.row; y < r.row + r.rows && y < g!.liveRows; y++)
      for (let x = r.col; x < r.col + r.cols && x < g!.liveCols; x++) {
        const v = g!.cell(y, x);
        if (v.input !== "" || v.format) cells.push({ row: y, col: x, input: "", format: null });
      }
    write(cells);
  };

  // Copy, cut and paste are ours (DESIGN 6.6): Sapwood's formulas move, Sheets and Excel get values.
  useEffect(() => {
    const inGrid = () => document.activeElement?.closest(".sheet-grid") != null;
    const onCopy = (e: ClipboardEvent, cut = false) => {
      const r = range();
      if (!inGrid() || !r || !e.clipboardData || !g) return;
      const out = copyPayload(g, r);
      e.clipboardData.setData("text/plain", out.text);
      e.clipboardData.setData("text/html", out.html);
      e.preventDefault();
      if (cut && p.canEdit) clear(r);
    };
    const onCut = (e: ClipboardEvent) => onCopy(e, true);
    const onPaste = (e: ClipboardEvent) => {
      const r = range();
      if (!inGrid() || !r || !e.clipboardData || !p.canEdit) return;
      e.preventDefault();
      const grid = parsePaste(e.clipboardData.getData("text/html"), e.clipboardData.getData("text/plain"), { row: r.row, col: r.col });
      const cells: CellEdit[] = [];
      grid.forEach((row, i) => row.forEach((c, j) => cells.push({ row: r.row + i, col: r.col + j, input: c.input, ...(c.format !== undefined ? { format: c.format } : {}) })));
      write(cells);
    };
    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCut);
    document.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCut);
      document.removeEventListener("paste", onPaste);
    };
  });

  /**
   * The rows or columns a menu acts on: the selection's, if the cell is in it, else the cell's.
   * On a header or a row number (col -1), the whole column or row.
   */
  const menuAt = (x: number, y: number, col: number, row: number | null) => {
    const r = range();
    const w = whole();
    const c = Math.max(col, 0);
    const inside = r !== null && c >= r.col && c < r.col + r.cols && (row === null || (row >= r.row && row < r.row + r.rows));
    const own: Rect = { row: row ?? 0, col: c, rows: 1, cols: 1 };
    const on: Axis | null = row === null ? "col" : col < 0 ? "row" : null;
    setMenu({ x, y, rect: inside ? r : own, cell: row === null || col < 0 ? null : { row, col }, whole: inside ? w ?? on : on });
  };
  const format = (change: Format | null) => {
    const r = range();
    if (!r) return;
    send({ kind: "format", range: r, change });
    ref.current?.focus();
  };

  // Undo and redo are the task's, not the grid's. F12 goes to the definition of the ID in the
  // cell, Shift+F12 finds its references (as in code editors).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F12" && cur && g && document.activeElement?.closest(".sheet-grid")) {
        e.preventDefault();
        const shift = e.shiftKey;
        p.source.reads.idsAt(g.sheet, cur[1], cur[0]).then((ids) => {
          const id = ids.defines ?? ids.names[0];
          if (id) (shift || ids.defines ? p.findRefs : p.goToDefinition)(id, ids.types[id]);
        }, () => {});
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || !document.activeElement?.closest(".sheet-grid")) return;
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) (p.undo(), e.preventDefault());
      else if (k === "y" || (k === "z" && e.shiftKey)) (p.redo(), e.preventDefault());
      else if (k === "b" && p.canEdit) (format({ bold: !g?.cell(cur?.[1] ?? 0, cur?.[0] ?? 0).format?.bold }), e.preventDefault());
      else if ((k === "d" || k === "r") && p.canEdit) {
        // Fill down (Ctrl+D) from the selection's top row, or right (Ctrl+R) from its left column, as in Excel.
        e.preventDefault();
        const r = range();
        if (!r) return;
        const from = k === "d" ? { ...r, rows: 1 } : { ...r, cols: 1 };
        if ((k === "d" ? r.rows : r.cols) > 1) change({ kind: "fill", from, to: r });
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  });

  // IDs suggested as a ref is typed: in the formula bar, and in the cell (through Glide's editor).
  const barText = draft ?? (cur && g ? g.cell(cur[1], cur[0]).input : "");
  const sug = useSuggest({
    reads: p.source.reads,
    target: p.canEdit && cur && g ? g.refAt(cur[1], cur[0]) : null,
    text: barText,
    input: bar,
    set: (t) => setDraft(t),
  });
  // A click on the grid while a formula is typed puts a reference in (Pointing.tsx).
  const pt = usePointing({ grid: ref, box });
  const [barFocused, setBarFocused] = useState(false);
  const barTyped = usePointTarget({ input: bar, active: barFocused, text: barText, set: (t) => setDraft(t), pointing: pt.pointing });
  const editing = useRef<{ reads: Reads; target: RefTarget | null; right?: number } | null>(null);
  const formatsMenu = useRef<HTMLDetailsElement>(null);
  const provideEditor = useCallback<ProvideEditorCallback<GridCell>>(
    (cell) => {
      const at = cell.location;
      if (!g) return undefined;
      // Glide counts the row numbers as column 0 here.
      // The editor grows to fit long text, up to the grid's right edge (less its scrollbar).
      const right = box ? box.getBoundingClientRect().right - 24 : undefined;
      editing.current = { reads: p.source.reads, target: at ? g.refAt(at[1], at[0] - 1) : null, ...(right !== undefined ? { right } : {}) };
      return { editor: RefCellEditor, styleOverride: { maxWidth: "none" } } as unknown as ProvideEditorCallbackResult<GridCell>;
    },
    [g, box],
  );

  const { block, line } = useHeaderDrag({
    editor: ref,
    box,
    grid: g,
    selection,
    select: (s) => (setSelection(s), setDraft(null)),
    topRow,
    canEdit: p.canEdit,
    move: (axis, indices, before) => change({ kind: "moveTo", axis, indices, before }),
  });

  if (!g)
    return (
      <div className="body">
        <p className="muted">This sheet isn't in {p.source === null ? "the project" : "this task"}. </p>
        <button className="button" onClick={p.back}>
          Back to the packs
        </button>
      </div>
    );

  const curView = cur ? g.cell(cur[1], cur[0]) : null;
  // A spill's outline, as in Excel and Sheets, while its formula or one of its cells is selected.
  const spillRange = cur ? g.spillAt(cur[1], cur[0]) : null;
  const spillOutline: Highlight | null = spillRange && { color: `${REF_COLORS[0]}00`, range: spillRange, style: "solid" };
  const types = [...outline.project.schema.types.values()].filter((t) => !t.def.singleton).map((t) => t.def.name);
  const formatTools = (
    <>
      <button className="button quiet b" title="Bold (Ctrl+B)" onClick={() => format({ bold: !curView?.format?.bold })}>
        B
      </button>
      <button className="button quiet i" title="Italic" onClick={() => format({ italic: !curView?.format?.italic })}>
        I
      </button>
      {FILLS.map((c) => (
        <button key={c} className="swatch" style={{ background: c }} title={`Fill ${c}`} onClick={() => format({ fill: c })} />
      ))}
      {INKS.map((c) => (
        <button key={c} className="swatch ink" style={{ color: c }} title={`Text ${c}`} onClick={() => format({ color: c })}>
          A
        </button>
      ))}
      <button className="button quiet" title="Clear formatting" onClick={() => format(null)}>
        Clear
      </button>
    </>
  );
  return (
    <div className="sheet">
      <div className="sheet-bar">
        <button className="button quiet" onClick={p.back} title="Back to the packs">
          ←
        </button>
        <strong>{g.name}</strong>
        {g.kind === "scratch" && <span className="tag">scratch</span>}
        {armSheet && (
          <button className="tag arm-tag" onClick={p.openExperiments} title="This sheet is an experiment arm's: its rows change, add, or with -Type remove entities over the base. Open the experiments page">
            {armSheet}
          </button>
        )}
        {(g.errors > 0 || g.warnings > 0) && (
          <button className={g.errors ? "badge error" : "badge warn"} onClick={p.showIssues} title="Show the issues">
            {[g.errors && plural(g.errors, "error"), g.warnings && plural(g.warnings, "warning")].filter(Boolean).join(", ")}
          </button>
        )}
        <span className="spacer" />
        {p.canEdit && (
          <>
            <span className="formats" aria-label="Formatting">
              {formatTools}
            </span>
            {/* The same, in a menu, when the bar is too narrow for them (a side panel open). */}
            <details className="formats-menu" ref={formatsMenu}>
              <summary className="button quiet" title="Bold, italic, colours">
                Format ▾
              </summary>
              <span className="formats-pop" aria-label="Formatting" onClick={(e) => (e.target as HTMLElement).closest("button") && formatsMenu.current?.removeAttribute("open")}>
                {formatTools}
              </span>
            </details>
          </>
        )}
        {g.kind === "data" && (
          <label className="pin">
            <span className="muted">Header</span>
            <select value={pinned} onChange={(e) => setPinned(e.target.value)} aria-label="Header" title="Header: which type's fields name the columns">
              <option value="">follows the row</option>
              {types.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <div className="formula-bar">
        <span className="addr">{cur ? g.address(cur[1], cur[0]) : ""}</span>
        <span className="formula-input">
        <input
          ref={bar}
          aria-label="Cell contents"
          spellCheck={false}
          readOnly={!p.canEdit || !cur}
          value={draft ?? curView?.input ?? ""}
          onChange={(e) => (setDraft(e.target.value), sug.typed(), barTyped(e.target.value))}
          onFocus={() => setBarFocused(true)}
          onKeyDown={(e) => {
            if (sug.onKeyDown(e)) return;
            if (e.key === "Enter" && cur && draft !== null) {
              write([{ row: cur[1], col: cur[0], input: draft }]);
              setDraft(null);
              ref.current?.focus();
            } else if (e.key === "Escape") {
              setDraft(null);
              ref.current?.focus();
            }
          }}
          onBlur={() => (sug.close(), setDraft(null), setBarFocused(false))}
        />
        {barFocused && <FormulaMirror input={bar} text={barText} />}
        </span>
        {sug.list}
        {curView?.issue ? (
          <span className={`issue ${curView.issue.level}`} title={curView.issue.message}>{curView.issue.message}</span>
        ) : (
          curView?.why && <span className="issue error" title={curView.why}>{curView.why}</span>
        )}
      </div>
      <div className="sheet-grid" ref={setBox}>
        <PointingContext.Provider value={pt.pointing}>
        <RefEditorContext.Provider value={editing}>
        <DataEditor
          highlightRegions={spillOutline ? [...pt.regions, spillOutline] : pt.regions}
          isOutsideClick={pt.isOutsideClick}
          provideEditor={provideEditor}
          ref={ref}
          width="100%"
          height="100%"
          theme={theme.glide}
          columns={columns}
          rows={g.rows}
          getCellContent={getCellContent}
          drawCell={drawCell}
          drawHeader={drawHeader}
          onCellsEdited={(items: readonly EditListItem[]) => {
            write(items.map((it) => ({ row: it.location[1], col: it.location[0], input: String((it.value as { data?: unknown }).data ?? "") })));
            return true;
          }}
          onDelete={(sel) => {
            const r = sel.current?.range;
            if (!r || !p.canEdit) return false;
            const cells: CellEdit[] = [];
            for (let y = r.y; y < r.y + r.height && y < g.liveRows; y++) for (let x = r.x; x < r.x + r.width && x < g.liveCols; x++) if (g.cell(y, x).input !== "") cells.push({ row: y, col: x, input: "" });
            write(cells);
            return false;
          }}
          gridSelection={selection}
          onGridSelectionChange={(s) => {
            setSelection(s);
            setDraft(null);
          }}
          onVisibleRegionChanged={(r) => setTopRow(r.y)}
          keybindings={{ copy: false, cut: false, paste: false }}
          onPaste={false}
          fillHandle={p.canEdit}
          // Glide only lets a fill-handle drag through (to onFillPattern) when this is set.
          getCellsForSelection={true}
          onFillPattern={(e) => {
            e.preventDefault();
            const { patternSource: a, fillDestination: b } = e;
            change({ kind: "fill", from: { row: a.y, col: a.x, rows: a.height, cols: a.width }, to: { row: b.y, col: b.x, rows: b.height, cols: b.width } });
          }}
          onCellContextMenu={([col, row], e) => {
            e.preventDefault();
            menuAt(e.bounds.x + e.localEventX, e.bounds.y + e.localEventY, col, row);
          }}
          onHeaderContextMenu={(col, e) => {
            e.preventDefault();
            menuAt(e.bounds.x + e.localEventX, e.bounds.y + e.localEventY, col, null);
          }}
          onKeyDown={(e) => {
            // Glide 6.0.4-alpha24 doesn't start editing on a key typed in column A when columns
            // are frozen beside the row numbers (its visible-region check is off by one): the
            // key goes to the formula bar instead, and Enter writes it as usual.
            // A struct, union, list or json cell isn't edited in place (Enter opens the panel):
            // a key typed there goes to the formula bar the same way.
            const at = selection.current?.cell;
            if (e.key === "Enter" && !e.shiftKey && at && g.cell(at[1], at[0]).panel) {
              e.cancel();
              openPanel(at[1], at[0]);
              return;
            }
            if (!p.canEdit || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || !at || (at[0] !== 0 && !g.cell(at[1], at[0]).panel)) return;
            e.cancel();
            setDraft(e.key);
            requestAnimationFrame(() => bar.current?.focus());
          }}
          onCellActivated={([col, row]) => openPanel(row, col)}
          onColumnResize={(_c, w, i) => setWidths((x) => ({ ...x, [i]: w }))}
          onItemHovered={(e) => {
            if (e.kind !== "cell") return setTip(null);
            const v = g.cell(e.location[1], e.location[0]);
            const at = { x: e.bounds.x + e.bounds.width, y: e.bounds.y };
            const n = e.location[0] === 1 ? g.newIn(e.location[1]) : null;
            const arms = armsAt(e.location[1], e.location[0]);
            const armTip = arms ? arms.map((a) => `${a.removed ? "Removed" : "Changed"} in ${a.experiment} / ${a.arm}${a.state === "draft" ? " (draft)" : a.state === "archived" ? " (archived: kept running for good)" : ""}`).join("; ") : null;
            setTip(v.issue ? { ...at, level: v.issue.level, message: v.issue.message } : v.why ? { ...at, level: "error", message: v.why } : n ? { ...at, level: "note", message: n.tip } : armTip ? { ...at, level: "note", message: armTip } : null);
          }}
          getRowThemeOverride={(row) => {
            const l = g.rowLevel(row);
            return l ? { textLight: ISSUE[l], markerFontStyle: "700 9px" } : undefined;
          }}
          rowMarkers="number"
          freezeColumns={2}
          smoothScrollX
          smoothScrollY
          rowHeight={26}
        />
        </RefEditorContext.Provider>
        </PointingContext.Provider>
        {/* A move's preview (headerDrag.ts): the block being dragged and where it lands. */}
        <div ref={block} className="drag-block" />
        <div ref={line} className="drag-line" />
      </div>
      {menu && (
        <SheetMenu
          grid={g}
          reads={p.source.reads}
          at={menu}
          canEdit={p.canEdit}
          close={() => setMenu(null)}
          change={change}
          clear={clear}
          navigate={(f) => (setMenu(null), f(p))}
          openPanel={() => (setMenu(null), menu.cell && openPanel(menu.cell.row, menu.cell.col))}
          columnType={menu.cell ? g.rowType(menu.cell.row) : headerType}
          arms={menu.cell ? armsAt(menu.cell.row, menu.cell.col) : undefined}
          rowArms={menu.cell ? armsOnRow(menu.cell.row) : []}
        />
      )}
      {tip && (
        <div className={`tip ${tip.level}`} style={{ left: tip.x + 4, top: tip.y }}>
          {tip.message}
        </div>
      )}
    </div>
  );
}

/** A cell as Glide draws it: the value shown, what was typed for its editor, and its formats. */
export function cellContent(v: CellView, canEdit: boolean, theme: { formula: string }): GridCell {
  const f = v.format;
  const override: Partial<Theme> = {};
  if (v.formula) override.textDark = theme.formula;
  if (v.error) override.textDark = ISSUE.error;
  if (f?.color) override.textDark = String(f.color);
  if (f?.fill) {
    override.bgCell = String(f.fill);
    if (!f.color) override.textDark = v.formula ? "#1a4d8f" : v.error ? ISSUE.error : "#1d1d1b"; // the fills are light, in dark mode too
  }
  if (f?.bold || f?.italic) override.baseFontStyle = `${f.italic ? "italic " : ""}${f.bold ? "600 " : ""}13px`;
  // An automatic ID (§5.2): nothing to type.
  if (v.auto) return { kind: GridCellKind.Text, data: "", displayData: v.text, allowOverlay: false, readonly: true, themeOverride: { textDark: "#9a9a92", baseFontStyle: "italic 13px" } };
  return {
    kind: GridCellKind.Text,
    data: v.input,
    displayData: v.text,
    // A struct, union, list or json cell opens in the panel instead.
    allowOverlay: canEdit && !v.panel,
    readonly: !canEdit,
    contentAlign: v.number ? "right" : "left",
    ...(Object.keys(override).length ? { themeOverride: override } : {}),
  };
}

/** "Spread a list over N columns", with N to choose: at least its longest list. */
function Spread(p: { field: string; start: number; run(n: number): void }) {
  const [n, setN] = useState(p.start);
  const ok = Number.isInteger(n) && n >= p.start && n <= 100;
  return (
    <span className="menu-spread">
      <button role="menuitem" disabled={!ok} onClick={() => p.run(n)}>
        Spread {p.field} over
      </button>
      <input type="number" min={p.start} max={100} value={n} aria-label="Columns" onChange={(e) => setN(Number(e.target.value))} onKeyDown={(e) => e.key === "Enter" && ok && p.run(n)} />
      <span className="muted small">columns</span>
    </span>
  );
}

/** "Add an override of price where [ios]": typed, then added with Enter or the button. */
function AddOverride(p: { field: string; placeholder: string; run(where: string): void }) {
  const [x, setX] = useState("");
  const ok = x.trim() !== "";
  return (
    <span className="menu-spread">
      <button role="menuitem" disabled={!ok} onClick={() => p.run(x.trim())}>
        Add an override of {p.field} where
      </button>
      <input className="menu-where" value={x} spellCheck={false} placeholder={p.placeholder} aria-label="Where it holds" onChange={(e) => setX(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ok && p.run(x.trim())} />
    </span>
  );
}

/** "Add a translation of label into [fr]": one of the locales the sheet has no column for. */
function AddTranslation(p: { field: string; locales: string[]; run(locale: string): void }) {
  const [x, setX] = useState(p.locales[0]!);
  return (
    <span className="menu-spread">
      <button role="menuitem" onClick={() => p.run(x)}>
        Add a translation of {p.field} into
      </button>
      <select value={x} aria-label="Locale" onChange={(e) => setX(e.target.value)}>
        {p.locales.map((l) => (
          <option key={l}>{l}</option>
        ))}
      </select>
    </span>
  );
}

/** Right-click: copy and cut, clear, and inserting and deleting rows and columns. */
function SheetMenu(p: {
  grid: SheetGrid;
  reads: Reads;
  at: { x: number; y: number; rect: Rect; cell: { row: number; col: number } | null; whole: Axis | null };
  navigate(f: (s: SheetProps) => void): void;
  openPanel(): void;
  /** The type whose columns the menu offers to change: the row's, or the header's. */
  columnType: string | null;
  canEdit: boolean;
  close(): void;
  change(e: SheetEdit | Patch[]): void;
  clear(r: Rect): void;
  /** The experiment arms that change the cell (or remove its row). */
  arms?: ArmMarkJson["arms"] | undefined;
  /** Those with a row for the row's entity. */
  rowArms: ArmMarkJson["arms"];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: p.at.x, top: p.at.y });
  // What the cell is about (the ID it defines or names), read through the source.
  const [ids, setIds] = useState<IdsAtJson>({ defines: null, names: [], types: {} });
  const c = p.at.cell;
  const idCell = c && p.grid.kind === "data" ? c : null;
  useEffect(() => {
    if (!idCell) return;
    let gone = false;
    p.reads.idsAt(p.grid.sheet, idCell.row, idCell.col).then((x) => !gone && setIds(x), () => {});
    return () => void (gone = true);
  }, [p.reads, p.grid.sheet, idCell?.row, idCell?.col]);
  // Inside the window: up from the pointer if there's no room below, left if none to the right.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: Math.max(8, p.at.x + width > innerWidth - 8 ? p.at.x - width : p.at.x),
      top: Math.max(8, p.at.y + height > innerHeight - 8 ? p.at.y - height : p.at.y),
    });
  }, [p.at.x, p.at.y, ids]);
  useEffect(() => {
    const away = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && p.close();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && p.close();
    addEventListener("pointerdown", away, true);
    addEventListener("keydown", esc);
    return () => {
      removeEventListener("pointerdown", away, true);
      removeEventListener("keydown", esc);
    };
  });
  const r = p.at.rect;
  const g = p.grid;
  const rows = (n: number) => plural(n, "row");
  const cols = (n: number) => plural(n, "column");
  const item = (label: string, enabled: boolean, run: () => void) => (
    <button role="menuitem" disabled={!enabled} onClick={run}>
      {label}
    </button>
  );
  const insert = (axis: Axis, at: number, n: number) => () => p.change({ kind: "insert", axis, at, count: n });
  // Copying needs a user gesture; a click in this menu is one, and execCommand fires our copy handler.
  const copy = (cut: boolean) => () => {
    p.close();
    document.execCommand(cut ? "cut" : "copy");
  };
  const rowsHere = r.row < g.liveRows;
  const colsHere = r.col < g.liveCols;
  const fixed = g.kind === "data" ? 2 : 0;
  // The row's type.
  const rowType = c ? g.rowType(c.row) : null;
  const type = rowType && !g.project.schema.types.get(rowType)?.def.singleton ? rowType : null;
  const quote = (id: string) => `“${id.length > 24 ? id.slice(0, 23) + "…" : id}”`;
  // Experiments (§15.6): a sub-menu, each experiment's arms: open the arm's row, start changing
  // the field there, remove the entity there or take that back. On an arm's own sheet: remove
  // the row's entity in this arm, or take that back, and go to it in the base.
  const onArm = g.project.doc.sheets.get(g.sheet)?.kind === "arm";
  const entityRow = !!c && g.kind === "data" && g.rowClass(c.row).kind === "entity";
  const rowId = c ? g.rowId(c.row) : undefined;
  const entityId = entityRow ? g.cell(c!.row, 1).input.trim().replace(/@.*$/, "") : "";
  const entityType = c ? g.rowType(c.row) : null;
  const field = entityRow && c!.col >= 2 && !onArm ? (g.columnName(entityType, c!.col) ?? "").split(".")[0]!.replace(/@.*$/, "") : "";
  const spec = field && c ? (g.columnName(entityType, c.col) ?? "").replace(/^[^@.]*(\.[^@]*)?/, field) : "";
  const groups: { experiment: string; state: string; items: ReactElement[] }[] = [];
  if (entityRow && entityId && rowId && entityType && !onArm)
    for (const x of g.project.doc.experiments.values()) {
      const items: ReactElement[] = [];
      // Archived ones (remediation, §15.6) are only opened from here: changing them is done on their sheets.
      const edits = p.canEdit && x.state !== "archived";
      for (const a of x.arms) {
        const arm = `${x.name}/${a.name}`;
        const mine = (m: { experiment: string; arm: string }) => m.experiment === x.name && m.arm === a.name;
        const cell = p.arms?.find(mine);
        const row = p.rowArms.find((m) => mine(m) && !m.removed);
        const removed = p.rowArms.find((m) => mine(m) && m.removed);
        const k = (s: string) => `${arm}:${s}`;
        if (removed) {
          items.push(<span key={k("open")} style={{ display: "contents" }}>{item(`${a.name}: removes ${quote(entityId)}, open it`, true, () => p.navigate((s) => s.openArm?.(removed.sheet, removed.row)))}</span>);
          if (edits) items.push(<span key={k("back")} style={{ display: "contents" }}>{item(`${a.name}: bring ${quote(entityId)} back`, true, () => (p.close(), p.change([{ op: "restoreInArm", arm, id: entityId, type: entityType }])))}</span>);
          continue;
        }
        if (cell || row) {
          const at = cell ?? row!;
          items.push(<span key={k("open")} style={{ display: "contents" }}>{item(`${a.name}: open ${cell ? spec : quote(entityId)}`, true, () => p.navigate((s) => s.openArm?.(at.sheet, at.row)))}</span>);
        }
        if (edits && spec && !cell) items.push(<span key={k("change")} style={{ display: "contents" }}>{item(`${a.name}: change ${spec}`, true, () => p.navigate((s) => s.changeInArm?.(g.sheet, rowId, { op: "copyToArm", arm, id: entityId, type: entityType, field: spec })))}</span>);
        if (edits) items.push(<span key={k("remove")} style={{ display: "contents" }}>{item(`${a.name}: remove ${quote(entityId)}`, true, () => (p.close(), p.change([{ op: "delete", arm, id: entityId, type: entityType }])))}</span>);
      }
      if (items.length) groups.push({ experiment: x.name, state: x.state, items });
    }
  const armSpec = onArm ? armOfSheet(g.project, g.sheet)?.replace(" / ", "/") : undefined;
  const armRemoved = onArm && c ? /^-/.test(g.cell(c.row, 0).input.trim()) : false;
  const armEntityId = onArm && c ? g.cell(c.row, 1).input.trim().replace(/@.*$/, "") : "";
  const armType = onArm && c ? g.cell(c.row, 0).input.trim().replace(/^[-#]/, "") : "";
  // Its mark says where the base has it, or that it's new in the arm.
  const armMark = onArm ? p.rowArms[0] : undefined;
  const armNew = !!armMark?.new;
  const armItems = !armSpec || !armEntityId || !armType ? [] : [
    ...(armMark && !armNew ? [item(`Go to ${quote(armEntityId)} in the base`, true, () => p.navigate((s) => s.openArm?.(armMark.sheet, armMark.row)))] : []),
    ...(p.canEdit ? [armRemoved
      ? item(`Bring ${quote(armEntityId)} back in this arm`, true, () => (p.close(), p.change([{ op: "restoreInArm", arm: armSpec, id: armEntityId, type: armType }])))
      : item(armNew ? `Delete ${quote(armEntityId)}, new in this arm` : `Remove ${quote(armEntityId)} in this arm`, true, () => (p.close(), p.change([{ op: "delete", arm: armSpec, id: armEntityId, type: armType }])))] : []),
  ];
  const about = [
    ...(groups.length ? [<ExperimentsSubmenu key="experiments" groups={groups} />] : []),
    ...armItems,
    ...(c && g.cell(c.row, c.col).panel ? [item(p.canEdit ? "Edit in the panel" : "Show in the panel", true, p.openPanel)] : []),
    ...(ids.defines ? [item(`Find references to ${quote(ids.defines)}`, true, () => p.navigate((s) => s.findRefs(ids.defines!, ids.types[ids.defines!])))] : []),
    ...ids.names.slice(0, 3).flatMap((id) => [
      item(`Go to ${quote(id)}`, true, () => p.navigate((s) => s.goToDefinition(id, ids.types[id]))),
      item(`Find references to ${quote(id)}`, true, () => p.navigate((s) => s.findRefs(id, ids.types[id]))),
    ]),
    ...(c && g.rowClass(c.row).kind === "entity" ? [item("Open in the form", true, () => p.navigate((s) => s.openForm?.({ sheet: g.sheet, row: g.rowId(c.row)! })))] : []),
    ...(type && p.canEdit && !onArm ? [item(`New ${type}…`, true, () => p.navigate((s) => s.newEntity?.(type, g.project.wb.sheet(g.sheet).pack)))] : []),
    ...(type ? [item(`Show every ${type}`, true, () => p.navigate((s) => s.openType(type)))] : []),
    // History: of the entity on this row, and of this cell.
    ...(c && g.rowClass(c.row).kind === "entity" && g.cell(c.row, 1).input.trim() ? [item(`History of “${g.cell(c.row, 1).input.trim()}”`, true, () => p.navigate((s) => s.history?.({ kind: "entity", id: g.cell(c.row, 1).input.trim() })))] : []),
    // Wizards that go where you are: at this row.
    ...(p.canEdit && g.kind === "data" && !onArm && p.at.whole !== "col"
      ? g.project.schema.schema.wizards
          .filter((w) => w.position === "cursor")
          .map((w) => item(`Run “${w.title ?? w.name}” here…`, true, () => p.navigate((s) => s.runWizard?.(w.name, { sheet: g.name, pack: g.project.wb.packName(g.project.wb.sheet(g.sheet).pack), row: r.row + 1 }))))
      : []),
    ...(c && c.row < g.liveRows && g.colId(c.col) ? [item("History of this cell", true, () => p.navigate((s) => s.history?.({ kind: "cell", sheet: g.sheet, row: g.rowId(c.row)!, col: g.colId(c.col)!, label: `${g.name}!${g.address(c.row, c.col)}` })))] : []),
    // The entities in the rows the menu is for: moved to another pack, together.
    ...(() => {
      if (!p.canEdit || g.kind !== "data" || onArm || p.at.whole === "col") return []; // an arm's entities aren't in packs
      const ids: string[] = [];
      // Each with its row's type: types may share an ID.
      const ents: { id: string; type: string }[] = [];
      for (let y = r.row; y < r.row + r.rows && y < g.liveRows; y++) {
        const id = g.rowClass(y).kind === "entity" ? g.cell(y, 1).input.trim() : "";
        const type = id ? g.rowType(y) : null;
        if (id && !ids.includes(id)) ids.push(id);
        if (id && type && !ents.some((e) => e.id === id && e.type === type)) ents.push({ id, type });
      }
      if (!ids.length) return [];
      // Marked "don't suggest moving", or not: the first row says which way the item goes.
      const rowOf = (y: number) => y >= r.row && y < r.row + r.rows && g.rowClass(y).kind === "entity";
      let first = r.row;
      while (first < r.row + r.rows && !rowOf(first)) first++;
      const kept = g.keptHere(first);
      return [
        item(`Move ${ids.length === 1 ? `“${ids[0]}”` : `${ids.length} entities`} to another pack…`, true, () => p.navigate((s) => s.moveEntities?.(ents))),
        item(kept ? `Suggest moving ${ids.length === 1 ? "it" : "them"} again` : `Don't suggest moving ${ids.length === 1 ? "it" : "them"}`, true, () => p.change(ents.map((e): Patch => ({ op: "set", id: e.id, type: e.type, fields: { $keepHere: !kept } })))),
      ];
    })(),
  ];
  // How the column's field sits in the columns (DESIGN §6.3, §6.4): a struct split or not, a list spread or not.
  const fc = p.canEdit && p.at.whole !== "row" ? g.fieldColumnsAt(p.columnType, c?.col ?? r.col) : null;
  const to = (x: FieldColumns) => () => p.change({ kind: "columns", type: fc!.type, field: fc!.field, to: x });
  const columnsItems = !fc ? [] : [
    ...(fc.split && fc.form.kind === "whole" ? [item(`Split ${fc.field} into a column per field`, true, to({ kind: "split" }))] : []),
    ...(fc.spread && fc.form.kind === "whole" ? [<Spread key="spread" field={fc.field} start={Math.max(2, fc.longest)} run={(n) => to({ kind: "spread", columns: n })()} />] : []),
    ...(fc.form.kind === "spread" ? [
      item(`Add a column for ${fc.field}`, true, to({ kind: "spread", columns: fc.form.columns + 1 })),
      item(`Remove the last ${fc.field} column`, fc.form.columns > Math.max(1, fc.longest), to({ kind: "spread", columns: fc.form.columns - 1 })),
    ] : []),
    ...(fc.form.kind === "split" || fc.form.kind === "spread" ? [item(`Put ${fc.field} in one cell`, true, to({ kind: "whole" }))] : []),
  ];
  // The column's field's translations and overrides (DESIGN §15.2, §15.5): one added beside it, or this one taken out.
  const schema = g.project.schema;
  const vt = p.canEdit && p.at.whole !== "row" && g.kind === "data" && p.columnType !== null ? schema.types.get(p.columnType) : undefined;
  const vcol = c?.col ?? r.col;
  const vspec = vt && !vt.def.singleton && vcol >= 2 ? g.columnName(p.columnType, vcol) : "";
  const vdef = /^[A-Za-z_]\w*(?=$|@)/.test(vspec) ? vt!.fieldByName.get(/^[A-Za-z_]\w*/.exec(vspec)![0])?.def : undefined;
  const addColumn = (spec: string) => p.change({ kind: "addColumn", type: p.columnType!, spec });
  const variantItems = !vdef ? [] : (() => {
    const have = new Set(Array.from({ length: Math.max(0, g.liveCols - 2) }, (_, i) => g.columnName(p.columnType, i + 2)));
    const missing = schema.locale && isTranslatable(vdef.type) ? schema.locale.others.filter((l) => !have.has(`${vdef.name}@${l}`)) : [];
    const example = schema.dimensions.map((d) => (d.ordered ? `${d.name}>=${d.values.at(-1)}` : d.values[0])).join(" or ");
    return [
      ...(schema.dimensions.length ? [<AddOverride key="override" field={vdef.name} placeholder={example} run={(w) => addColumn(`${vdef.name}@${w}`)} />] : []),
      ...(missing.length ? [<AddTranslation key="translation" field={vdef.name} locales={missing} run={(l) => addColumn(`${vdef.name}@${l}`)} />] : []),
      ...(vspec.includes("@") ? [item(`Remove the ${vspec} column and its values`, g.canChange("col", vcol, 1), () => p.change({ kind: "remove", axis: "col", from: vcol, count: 1 }))] : []),
    ];
  })();
  return (
    <div className="menu-list sheet-menu" role="menu" ref={ref} style={pos}>
      {variantItems.length > 0 && (
        <>
          <span className="muted small hint">
            {vdef!.name}'s {[schema.locale && isTranslatable(vdef!.type) ? "translations" : "", schema.dimensions.length ? "overrides" : ""].filter(Boolean).join(" and ") || "columns"}
          </span>
          {variantItems.map((x, i) => (
            <span key={i} style={{ display: "contents" }}>
              {x}
            </span>
          ))}
          <hr />
        </>
      )}
      {columnsItems.length > 0 && (
        <>
          <span className="muted small hint">{fc!.type} columns on this sheet</span>
          {columnsItems.map((x, i) => (
            <span key={i} style={{ display: "contents" }}>
              {x}
            </span>
          ))}
          <hr />
        </>
      )}
      {about.length > 0 && (
        <>
          {about.map((x, i) => (
            <span key={i} style={{ display: "contents" }}>
              {x}
            </span>
          ))}
          <hr />
        </>
      )}
      {item("Copy", true, copy(false))}
      {item("Cut", p.canEdit, copy(true))}
      <span className="muted small hint">Paste with Ctrl+V</span>
      {item("Clear", p.canEdit, () => (p.close(), p.clear(r)))}
      {p.at.whole !== "col" && (
        <>
          <hr />
      {item(`Insert ${rows(r.rows)} above`, p.canEdit && rowsHere, insert("row", r.row, r.rows))}
      {item(`Insert ${rows(r.rows)} below`, p.canEdit && rowsHere, insert("row", r.row + r.rows, r.rows))}
      {item(`Delete ${rows(r.rows)}`, p.canEdit && g.canChange("row", r.row, r.rows), () => p.change({ kind: "remove", axis: "row", from: r.row, count: r.rows }))}
        </>
      )}
      {p.at.whole !== "row" && (
        <>
          <hr />
      {item(`Insert ${cols(r.cols)} left`, p.canEdit && colsHere && r.col >= fixed, insert("col", r.col, r.cols))}
      {item(`Insert ${cols(r.cols)} right`, p.canEdit && colsHere && r.col + r.cols >= fixed, insert("col", r.col + r.cols, r.cols))}
      {item(`Delete ${cols(r.cols)}`, p.canEdit && g.canChange("col", r.col, r.cols), () => p.change({ kind: "remove", axis: "col", from: r.col, count: r.cols }))}
        </>
      )}
    </div>
  );
}

/** The cell menu's Experiments item: its sub-menu opens beside it, on hover or click. */
function ExperimentsSubmenu(p: { groups: { experiment: string; state: string; items: ReactElement[] }[] }) {
  const [open, setOpen] = useState(false);
  const [left, setLeft] = useState(false);
  const sub = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = sub.current;
    if (!open || !el) return;
    // Beside the menu, to the left if there's no room to the right.
    setLeft(el.getBoundingClientRect().right > innerWidth - 8);
  }, [open]);
  return (
    <span className="submenu-anchor" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button role="menuitem" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(true)}>
        Experiments <span className="submenu-arrow">▸</span>
      </button>
      {open && (
        <div className={`menu-list sheet-submenu${left ? " left" : ""}`} role="menu" ref={sub}>
          {p.groups.map((x, i) => (
            <span key={x.experiment} style={{ display: "contents" }}>
              {i > 0 && <hr />}
              <span className="muted small hint">
                {x.experiment}
                {x.state === "draft" ? " (draft)" : x.state === "archived" ? " (archived)" : ""}
              </span>
              {x.items}
            </span>
          ))}
        </div>
      )}
    </span>
  );
}

/** An experiment arm's name for one of its sheets: `priceTest / cheap`. */
function armOfSheet(project: Project, sheet: SheetId): string | null {
  const pack = project.doc.sheets.get(sheet)?.pack;
  for (const x of project.doc.experiments.values()) for (const a of x.arms) if (a.id === pack) return `${x.name} / ${a.name}`;
  return null;
}

const ARM_MARK = "#7c4dbf";

/** A small tag at a cell's right: "new in ≥1.4", "new in this arm". */
function drawPill(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, text: string, bg: string, fill: string, ink: string) {
  ctx.save();
  ctx.font = "10px system-ui, sans-serif";
  const w = ctx.measureText(text).width + 8;
  const x = rect.x + rect.width - w - 3;
  ctx.globalAlpha = 0.9;
  ctx.fillStyle = bg;
  ctx.fillRect(x - 2, rect.y + 1, w + 4, rect.height - 2);
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(x, rect.y + 5, w, rect.height - 10, 4);
  ctx.fill();
  ctx.fillStyle = ink;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 4, rect.y + rect.height / 2 + 0.5);
  ctx.restore();
}

/** A line through a cell: a row that removes its entity. */
function drawStrike(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, color: string) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rect.x, rect.y + rect.height / 2 + 0.5);
  ctx.lineTo(rect.x + rect.width, rect.y + rect.height / 2 + 0.5);
  ctx.stroke();
  ctx.restore();
}

/**
 * A base cell an experiment arm changes (§15.6): a solid outline, apart from validation's dashed
 * one; fainter while every arm changing it is a draft, dotted when only archived ones (kept
 * running for good) change it. A row an arm removes: its ID struck through.
 */
export function drawArmMark(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, arms: ArmMarkJson["arms"]) {
  ctx.save();
  ctx.strokeStyle = ARM_MARK;
  ctx.globalAlpha = arms.some((a) => a.state !== "draft") ? 1 : 0.55;
  ctx.lineWidth = 1.5;
  if (!arms.some((a) => a.state === "live") && arms.some((a) => a.state === "archived")) ctx.setLineDash([1.5, 2.5]);
  if (arms.some((a) => a.removed)) {
    ctx.beginPath();
    ctx.moveTo(rect.x + 6, rect.y + rect.height / 2);
    ctx.lineTo(rect.x + rect.width - 6, rect.y + rect.height / 2);
    ctx.stroke();
  }
  if (arms.some((a) => !a.removed)) ctx.strokeRect(rect.x + 1.5, rect.y + 1.5, rect.width - 3, rect.height - 3);
  ctx.restore();
}

/** The reserved validation channel (§6.7): an inset dashed outline and a corner flag. */
export function drawIssue(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, level: "error" | "warning") {
  const color = ISSUE[level];
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 3]);
  ctx.strokeRect(rect.x + 2.5, rect.y + 2.5, rect.width - 5, rect.height - 5);
  ctx.setLineDash([]);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(rect.x + rect.width - 8, rect.y + 1);
  ctx.lineTo(rect.x + rect.width - 1, rect.y + 1);
  ctx.lineTo(rect.x + rect.width - 1, rect.y + 8);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/** The flash: a ring that fades and spreads a little as `t` goes from 0 to 1. */
export function drawPulse(ctx: CanvasRenderingContext2D, rect: { x: number; y: number; width: number; height: number }, color: string, t: number) {
  if (t >= 1) return;
  ctx.save();
  ctx.globalAlpha = 0.35 * (1 - t);
  ctx.fillStyle = color;
  ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
  ctx.globalAlpha = 1 - t;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.strokeRect(rect.x + 1, rect.y + 1, rect.width - 2, rect.height - 2);
  ctx.restore();
}

/** Glide's colors from the page's, light or dark, following the system. */
export function useTheme(): { glide: Partial<Theme>; formula: string } {
  const [dark, setDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setDark(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return useMemo(() => {
    const v = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return {
      formula: dark ? "#8ab4f8" : "#1a4d8f",
      glide: {
        accentColor: v("--accent"),
        accentLight: dark ? "rgba(111, 178, 122, 0.18)" : "rgba(47, 107, 58, 0.12)",
        textDark: v("--text"),
        textMedium: v("--muted"),
        textLight: v("--muted"),
        textHeader: v("--text"),
        textBubble: v("--text"),
        bgIconHeader: v("--muted"),
        fgIconHeader: v("--panel"),
        bgCell: v("--panel"),
        bgCellMedium: v("--bg"),
        bgHeader: v("--bg"),
        bgHeaderHasFocus: v("--line"),
        bgHeaderHovered: v("--line"),
        bgBubble: v("--bg"),
        bgSearchResult: v("--warn-bg"),
        borderColor: v("--line"),
        horizontalBorderColor: v("--line"),
        drilldownBorder: v("--line"),
        linkColor: v("--accent"),
        fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        baseFontStyle: "13px",
        headerFontStyle: "600 12px",
      },
    };
  }, [dark]);
}
