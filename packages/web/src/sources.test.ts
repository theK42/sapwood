// The grid and the home page read through one interface from either source (DESIGN §12.4
// step 5): the whole project held here, or the server's outline and rows a window at a time.
// The same project read both ways shows the same.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadProject, Sapwood, type Project, type SheetId } from "@thek42/sapwood-core";
import type { Place } from "./api.ts";
import { SheetGrid } from "./grid.ts";
import { outlineTree } from "./home.ts";
import { ServerSource } from "./serverSource.ts";
import { LocalView, ROWS_CHUNK } from "./view.ts";

const fixture = (f: string) => readFileSync(new URL(`../../core/fixtures/krbsg/${f}`, import.meta.url), "utf8");
const krbsg = () => loadProject(fixture("schema.yaml"), fixture("project.yaml")).project;

/** A server, in process: the routes' work, done by the same core calls. */
function server(p: Project) {
  const s = new Sapwood(p);
  const asked: { sheet: string; from: number }[] = [];
  let hold: Promise<void> | null = null;
  const api = {
    outline: async (_at: Place) => s.outline(),
    rows: async (_at: Place, sheet: string, from: number, count: number) => {
      asked.push({ sheet, from });
      await hold;
      return s.rows(sheet, from, count);
    },
  };
  return { api, asked, holdRows: (h: Promise<void> | null) => (hold = h) };
}

/** Every row read, waiting for the server's answers. */
async function readAll(src: ServerSource, sheet: SheetId) {
  const rows = src.sheetRows(sheet);
  for (let i = 0; i < rows.total; i += ROWS_CHUNK) rows.row(i);
  await new Promise((r) => setTimeout(r, 0));
}

/** What the grid shows of every cell and row. */
function shown(g: SheetGrid) {
  const out: unknown[] = [];
  for (let r = 0; r < g.liveRows; r++) {
    const type = g.rowType(r);
    out.push({ r, id: g.rowId(r), class: g.rowClass(r), level: g.rowLevel(r), kept: g.keptHere(r) });
    for (let c = 0; c < g.cols; c++) out.push({ r, c, cell: g.cell(r, c), spill: g.spillAt(r, c), name: g.columnName(type, c), field: g.fieldAt(r, c)?.label ?? null, ref: g.refAt(r, c) });
  }
  return { out, counts: g.counts, issues: g.issueCells(), rows: g.rows, cols: g.cols, name: g.name, kind: g.kind };
}

describe("the grid, from either source", () => {
  it("shows the same, cell by cell", async () => {
    const p = krbsg();
    // Formulas, a spill, an error, a kept row, a scratch sheet.
    const w = p.sheetId("Weapons");
    new SheetGrid(p, w).edit([
      { row: 1, col: 6, input: "=F2/E2" },
      { row: 2, col: 4, input: "lots" },
      { row: 1, col: 2, input: '["NoSuchBolt"]' },
    ]);
    new SheetGrid(p, w).keepHere(["Blaster"], true);
    new Sapwood(p).createSheet("Notes", { kind: "scratch" });
    const notes = p.sheetId("Notes");
    new SheetGrid(p, notes).edit([{ row: 0, col: 0, input: "=SEQUENCE(3)" }, { row: 2, col: 1, input: "x" }]);

    const local = new LocalView(() => p);
    const { api } = server(p);
    const early = await ServerSource.open(api, { branch: "main" });
    expect(early.outline.counts).toBeNull(); // a new sheet: a full validation is due, and not waited for
    expect(early.outline.validating).not.toBeNull();
    new Sapwood(p).validate(); // as the server's background does
    const src = await ServerSource.open(api, { branch: "main" });
    for (const id of p.wb.sheets.keys()) {
      await readAll(src, id);
      const here = new SheetGrid(p, id, { rows: local.sheetRows(id), counts: local.outline.counts?.sheets[id] ?? [0, 0], whole: p });
      const there = new SheetGrid(src.outline.project, id, { rows: src.sheetRows(id), counts: src.outline.counts?.sheets[id] ?? [0, 0], whole: null });
      for (let r = 0; r < here.liveRows; r++) here.cell(r, 0); // read every row, as the grid does as it scrolls
      expect(shown(there)).toEqual(shown(here));
      expect(shown(here)).toEqual(shown(new SheetGrid(p, id))); // and as the grid read the project before
    }
    expect(shown(new SheetGrid(p, w)).out).toContainEqual(expect.objectContaining({ r: 1, c: 6, cell: expect.objectContaining({ text: "2", formula: true }) }));
    expect(shown(new SheetGrid(p, w)).issues.length).toBeGreaterThan(0);
  });

  it("from the server, reads only the rows asked for, a chunk at a time, saying which are on their way", async () => {
    const p = krbsg();
    const w = p.sheetId("Weapons");
    const rows = Array.from({ length: 2 * ROWS_CHUNK + 10 }, (_, i) => ({ row: i + 20, col: 0, input: "# filler" }));
    new SheetGrid(p, w).edit(rows);
    const { api, asked } = server(p);
    const src = await ServerSource.open(api, { branch: "main" });
    const g = () => new SheetGrid(src.outline.project, w, { rows: src.sheetRows(w), counts: null, whole: null });
    expect(g().pending(ROWS_CHUNK + 5)).toBe(true);
    expect(g().cell(ROWS_CHUNK + 5, 0).text).toBe("");
    g().cell(ROWS_CHUNK + 6, 0); // the same chunk: asked once
    expect(asked).toEqual([{ sheet: w, from: ROWS_CHUNK }]);
    let told = 0;
    src.subscribe(() => told++);
    await new Promise((r) => setTimeout(r, 0));
    expect(told).toBe(1);
    expect(g().pending(ROWS_CHUNK + 5)).toBe(false);
    expect(g().cell(ROWS_CHUNK + 5, 0).input).toBe("# filler");
    expect(g().pending(0)).toBe(true); // not asked for yet
  });

  it("from the server, reads the rows on show again when it's told of a change, showing those it had meanwhile", async () => {
    const p = krbsg();
    const w = p.sheetId("Weapons");
    const { api, holdRows } = server(p);
    const src = await ServerSource.open(api, { branch: "main" });
    await readAll(src, w);
    const g = () => new SheetGrid(src.outline.project, w, { rows: src.sheetRows(w), counts: null, whole: null });
    expect(g().cell(1, 1).input).toBe("Blaster");
    new SheetGrid(p, w).edit([{ row: 1, col: 1, input: "Blaster2" }]);
    let let_go!: () => void;
    holdRows(new Promise<void>((r) => (let_go = r)));
    await src.reload();
    expect(g().cell(1, 1).input).toBe("Blaster"); // what it had, while the row is read again
    expect(g().pending(1)).toBe(false);
    let_go();
    await new Promise((r) => setTimeout(r, 0));
    expect(g().cell(1, 1).input).toBe("Blaster2");
  });

  it("can't be edited through the server, yet", async () => {
    const p = krbsg();
    const w = p.sheetId("Weapons");
    const src = await ServerSource.open(server(p).api, { branch: "main" });
    const g = new SheetGrid(src.outline.project, w, { rows: src.sheetRows(w), counts: null, whole: null });
    expect(() => g.edit([{ row: 1, col: 1, input: "x" }])).toThrow(/read through the server/);
    expect(() => g.insert("row", 0, 1)).toThrow(/read through the server/);
    expect(src.outline.project.wb.sheet(w).rows.length).toBe(0); // nothing went into the outline
  });
});

describe("the home page's tree, from either source", () => {
  it("is the same", async () => {
    const p = krbsg();
    new SheetGrid(p, p.sheetId("Weapons")).edit([{ row: 1, col: 2, input: '["NoSuchBolt"]' }]);
    new Sapwood(p).validate();
    const src = await ServerSource.open(server(p).api, { branch: "main" });
    const local = new LocalView(() => p).outline;
    expect(outlineTree(src.outline)).toEqual(outlineTree(local));
    expect(src.outline.types).toEqual(local.types);
    expect(outlineTree(local).root.errors).toBeGreaterThan(0);
  });
});
