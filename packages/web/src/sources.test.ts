// The grid and the home page read through one interface from either source (DESIGN §12.4
// step 5): the whole project held here, or the server's outline and rows a window at a time.
// The same project read both ways shows the same.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { cloneDoc, docToJson, loadProject, Sapwood, type IdTarget, type Patch, type RuleDef, type WizardCursor, type Project, type SheetEdit, type SheetId } from "@thek42/sapwood-core";
import { Auth, createApp, Db, Repo } from "@thek42/sapwood-server";
import { Api, ApiError, type Place, type TaskInfo } from "./api.ts";
import { SheetGrid } from "./grid.ts";
import { outlineTree } from "./home.ts";
import { ServerSource, STALE, VALIDATING_RECHECK_MS } from "./serverSource.ts";
import { LocalReads, LocalView, ROWS_CHUNK } from "./view.ts";

const fixture = (f: string) => readFileSync(new URL(`../../core/fixtures/krbsg/${f}`, import.meta.url), "utf8");
const krbsg = () => loadProject(fixture("schema.yaml"), fixture("project.yaml")).project;

/** A server, in process: the routes' work, done by the same core calls. Task 1 is `p`. */
function server(p: Project) {
  const s = new Sapwood(p);
  const asked: { sheet: string; from: number }[] = [];
  let hold: Promise<void> | null = null;
  let rev = 0;
  const task = (): TaskInfo => ({ id: 1, rev, state: "open", changes: rev, canUndo: rev > 0, canRedo: false }) as TaskInfo;
  const api = {
    outline: async (at: Place) => ({ ...s.outline(), ...("task" in at ? { task: task() } : {}) }),
    patches: async (_id: number, patches: Patch[], at?: number) => {
      if (at !== undefined && at !== rev) throw new ApiError(409, "stale", "stale");
      s.apply(patches);
      rev++;
      return { task: task(), ops: 1 };
    },
    undo: async () => (s.undo(), rev++, { done: true, ops: [], task: task() }),
    redo: async () => (s.redo(), rev++, { done: true, ops: [], task: task() }),
    issueRows: async (_at: Place, q: Parameters<Sapwood["issueRows"]>[0]) => s.issueRows(q),
    refs: async (_at: Place, id: string) => s.refs(id),
    idsAt: async (_at: Place, sheet: string, row: number, col: number) => s.idsAt(sheet, row, col),
    search: async (_at: Place, q: string) => s.search(q),
    searchCells: async (_at: Place, q: string) => s.searchCells(q),
    form: async (_at: Place, sheet: string, row: string) => s.formAt(sheet, row),
    formById: async (_at: Place, id: string) => s.form(id),
    idSuggestions: async (_at: Place, t: IdTarget, q: string, limit?: number) => s.idSuggestions(t, q, limit),
    forms: async (_at: Place, rows: readonly { sheet: string; row: string }[]) => s.formsAt(rows),
    entityList: async (_at: Place, type: string, q: Parameters<Sapwood["entityList"]>[1]) => s.entityList(type, q),
    typeView: async (_at: Place, type: string) => s.typeView(type),
    typeRows: async (_at: Place, type: string, from: number, count: number) => s.typeRows(type, from, count),
    placing: async (_at: Place, type: string, pack: string) => s.placing(type, pack),
    wizardPreview: async (_at: Place, name: string, params: Record<string, unknown>, cursor?: WizardCursor) => s.previewWizard(name, params, cursor ? { cursor } : {}),
    moveReview: async (_at: Place, ids: readonly string[], pack: string | null, opts: { sheet?: string; choices?: Record<string, boolean> }) => s.reviewMove(ids, pack, opts),
    moveSuggestions: async (_at: Place, pack: string | null) => s.suggestMoves(pack === null ? {} : { pack }),
    schemaPreview: async (_at: Place, yaml: string, issues: boolean) => s.previewSchema(yaml, { issues }),
    ruleCheck: async (_at: Place, rule: RuleDef, yaml?: string) => s.checkRule(rule, yaml),
    rowPos: async (_at: Place, sheet: string, row: string) => s.rowPos(sheet, row),
    translations: async (_at: Place, locale: string, format: "csv" | "xliff", todo: boolean) => s.translations(locale, { format, todo }),
    translationsPreview: async (_at: Place, locale: string, text: string, format?: "csv" | "xliff") => s.previewTranslations(locale, text, format === undefined ? {} : { format }),
    /** Someone else's write. */
    elsewhere: (patches: Patch[]) => (s.apply(patches), rev++),
    rows: async (_at: Place, sheet: string, from: number, count: number) => {
      asked.push({ sheet, from });
      await hold;
      return s.rows(sheet, from, count);
    },
  };
  return { api, asked, holdRows: (h: Promise<void> | null) => (hold = h) };
}

/** The real server, in process, from a copy of `p`'s document with its validation done: the routes, and what they send as JSON. */
async function realServer(p: Project): Promise<Api> {
  const db = new Db(":memory:");
  const repo = new Repo(db);
  const auth = new Auth(db);
  auth.addUser("ada", "admin", "test");
  repo.init(cloneDoc(p.doc), "ada");
  const app = createApp(repo, auth);
  const token = auth.createToken("ada", { name: "test" }, "test").token;
  const fetch = async (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  expect((await fetch("/api/branches/main/validate?wait=1&limit=0")).status).toBe(200);
  return new Api(fetch);
}

/** A server source on `p` at main's head: through the stand-in above, or the real server. The read features are tested through both. */
const opens: [string, (p: Project) => Promise<ServerSource>][] = [
  ["through a stand-in for the server", async (p) => ServerSource.open(server(p).api, { branch: "main" })],
  ["through the real server", async (p) => ServerSource.open(await realServer(p), { branch: "main" })],
];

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
    for (let c = 0; c < g.cols; c++) out.push({ r, c, cell: g.cell(r, c), spill: g.spillAt(r, c), name: g.columnName(type, c), field: g.fieldAt(r, c)?.label ?? null, ref: g.refAt(r, c), issues: g.cellIssues(r, c) });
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

  it("while validation is under way, shows its progress, and its end though no event says so", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const p = krbsg();
      new Sapwood(p).createSheet("Notes", { kind: "scratch" }); // a full validation due
      const src = await ServerSource.open(server(p).api, { branch: "main" });
      expect(src.outline.counts).toBeNull();
      let told = 0;
      src.subscribe(() => told++);
      src.validationHeard({ validating: { done: 1, total: 4 } });
      expect(src.outline.validating).toEqual({ done: 1, total: 4 });
      expect(told).toBe(1);
      // Still validating when read again: read again later.
      await vi.advanceTimersByTimeAsync(VALIDATING_RECHECK_MS);
      expect(src.outline.counts).toBeNull();
      // Done, and the event missed (it came before this source listened).
      new Sapwood(p).validate();
      await vi.advanceTimersByTimeAsync(VALIDATING_RECHECK_MS);
      expect(src.outline.counts).toEqual(expect.objectContaining({ errors: expect.any(Number) }));
      // Nothing more is read once it's done.
      const gen = src.gen;
      await vi.advanceTimersByTimeAsync(10 * VALIDATING_RECHECK_MS);
      expect(src.gen).toBe(gen);
      src.close();
    } finally {
      vi.useRealTimers();
    }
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

describe("the grid, through the real server", () => {
  it("shows the same, cell by cell, as the project held here", async () => {
    const p = krbsg();
    new SheetGrid(p, p.sheetId("Weapons")).edit([{ row: 1, col: 6, input: "=F2/E2" }, { row: 2, col: 4, input: "lots" }, { row: 3, col: 2, input: "[1," }]);
    new Sapwood(p).validate();
    const local = new LocalView(() => p);
    const src = await ServerSource.open(await realServer(p), { branch: "main" });
    for (const id of p.wb.sheets.keys()) {
      const rows = src.sheetRows(id);
      for (let i = 0; i < rows.total; i += ROWS_CHUNK) rows.row(i);
      for (let n = 0; n < 50 && [...Array(rows.total).keys()].some((r) => rows.row(r) === null); n++) await new Promise((r) => setTimeout(r, 5));
      const here = new SheetGrid(p, id, { rows: local.sheetRows(id), counts: local.outline.counts?.sheets[id] ?? [0, 0], whole: p });
      const there = new SheetGrid(src.outline.project, id, { rows, counts: src.outline.counts?.sheets[id] ?? [0, 0], whole: null });
      for (let r = 0; r < here.liveRows; r++) here.cell(r, 0);
      expect(shown(there)).toEqual(shown(here));
    }
  });
});

for (const [via, open] of opens)
  describe(`the home page's tree, from either source, ${via}`, () => {
    it("is the same", async () => {
      const p = krbsg();
      new SheetGrid(p, p.sheetId("Weapons")).edit([{ row: 1, col: 2, input: '["NoSuchBolt"]' }]);
      new Sapwood(p).validate();
      const src = await open(p);
      const local = new LocalView(() => p).outline;
      expect(outlineTree(src.outline)).toEqual(outlineTree(local));
      expect(src.outline.types).toEqual(local.types);
      expect(outlineTree(local).root.errors).toBeGreaterThan(0);
    });
  });

describe("edits, from either source", () => {
  const typing = (name: string): Patch[] => [{ op: "sheet", sheet: name, edit: { kind: "cells", cells: [{ row: 1, col: 4, input: "=E3*2" }, { row: 30, col: 0, input: "# far down" }] } }];
  const more: SheetEdit[] = [
    { kind: "insert", axis: "row", at: 1, count: 1 },
    { kind: "fill", from: { row: 2, col: 4, rows: 1, cols: 1 }, to: { row: 2, col: 4, rows: 3, cols: 1 } },
    { kind: "format", range: { row: 0, col: 0, rows: 2, cols: 3 }, change: { bold: true } },
    { kind: "moveTo", axis: "row", indices: [3, 5], before: 1 },
    { kind: "remove", axis: "row", from: 0, count: 1 },
  ];

  it("leave the same project: run here, or sent to the server", async () => {
    const here = krbsg();
    const there = krbsg();
    const name = "Weapons";
    // Here, as the app does with a task's project it holds: core runs the patch, its ops are sent.
    for (const ps of [typing(name), ...more.map((edit): Patch[] => [{ op: "sheet", sheet: name, edit }])]) new Sapwood(here).apply(ps);
    // There: sent, the server runs them.
    const src = await ServerSource.open(server(there).api, { task: 1 });
    for (const ps of [typing(name), ...more.map((edit): Patch[] => [{ op: "sheet", sheet: name, edit }])]) await src.write(ps);
    expect(JSON.stringify(docToJson(there.doc))).toBe(JSON.stringify(docToJson(here.doc)));
    // And what's shown, once read again, is the edit.
    new Sapwood(there).validate(); // as the server's background does
    await src.reload();
    const w = there.sheetId(name);
    await readAll(src, w);
    const g = new SheetGrid(src.outline.project, w, { rows: src.sheetRows(w), counts: null, whole: null });
    expect(shown(g).out).toEqual(shown(new SheetGrid(here, here.sheetId(name))).out);
  });

  it("through the server, are refused when the task moved on since what's shown, and go once it's read again", async () => {
    const p = krbsg();
    const srv = server(p);
    const src = await ServerSource.open(srv.api, { task: 1 });
    await src.write(typing("Weapons")); // our own write: what's shown moves with it
    expect(src.rev).toBe(1);
    srv.api.elsewhere([{ op: "sheet", sheet: "Weapons", edit: { kind: "insert", axis: "row", at: 0, count: 1 } }]);
    src.heard({ ...src.taskInfo!, rev: 2 }); // its event: not yet read
    const edit: Patch[] = [{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 2, col: 1, input: "Renamed" }] } }];
    await expect(src.write(edit)).rejects.toThrow(STALE);
    await src.reload();
    expect(src.rev).toBe(2);
    expect(new Sapwood(p).get("Blaster").$type).toBe("Weapon");
    await src.write(edit);
    expect(new Sapwood(p).get("Renamed").$type).toBe("Weapon"); // Blaster's row, moved down one
  });

  it("through the server, are undone and redone there", async () => {
    const p = krbsg();
    const w = p.sheetId("Weapons");
    const src = await ServerSource.open(server(p).api, { task: 1 });
    await src.write(typing("Weapons"));
    expect(src.unsent).toBe(0);
    await src.step("undo");
    await src.reload();
    await readAll(src, w);
    expect(src.sheetRows(w).row(1)!.cells[4]).not.toEqual(expect.objectContaining({ input: "=E3*2" }));
    await src.step("redo");
    await src.reload();
    await readAll(src, w);
    expect(src.sheetRows(w).row(1)!.cells[4]).toEqual(expect.objectContaining({ input: "=E3*2" }));
  });

  it("can't be sent from a head: a task is started first", async () => {
    const src = await ServerSource.open(server(krbsg()).api, { branch: "main" });
    await expect(src.write(typing("Weapons"))).rejects.toThrow(/Not in a task/);
  });
});

for (const [via, open] of opens)
  describe(`the issues panel's pages, from either source, ${via}`, () => {
    it("are the same, filtered and paged alike", async () => {
      const p = krbsg();
      const w = p.sheetId("Weapons");
      new SheetGrid(p, w).edit([1, 2, 3].flatMap((row) => [{ row, col: 0, input: "Weapon" }, { row, col: 1, input: `W${row}` }, { row, col: 2, input: `["Nope${row}"]` }]));
      const here = new LocalReads(() => p);
      const src = await open(p);
      for (const q of [{}, { level: "error" as const }, { level: "warning" as const }, { sheet: w }, { offset: 1, limit: 2 }]) {
        const a = await here.issues(q);
        expect(await src.reads.issues(q)).toEqual(a);
        if ("validating" in a) throw new Error("validating");
        if (q !== undefined && !("level" in q)) expect(a.items.length, JSON.stringify([q, a])).toBeGreaterThan(0);
      }
      const all = await here.issues({});
      const page = await here.issues({ offset: 1, limit: 2 });
      if ("validating" in all || "validating" in page) throw new Error("validating");
      expect(page.items).toEqual(all.items.slice(1, 3));
      expect(page.total).toBe(all.total);
    });
  });

for (const [via, open] of opens)
  describe(`references, from either source, ${via}`, () => {
    it("are the same: what each cell names, and where each ID is defined and used", async () => {
      const p = krbsg();
      const w = p.sheetId("Weapons");
      new SheetGrid(p, w).edit([{ row: 1, col: 0, input: "Weapon" }, { row: 1, col: 1, input: "W1" }, { row: 1, col: 2, input: '=ENTITY("W1").damage' }]);
      const here = new LocalReads(() => p);
      const src = await open(p);
      const ids = new Set<string>();
      let named = 0;
      for (const sheet of p.wb.sheets.values()) {
        if (sheet.kind !== "data") continue;
        for (let r = 0; r < sheet.rows.length; r++)
          for (let c = 0; c < sheet.cols.length; c++) {
            const a = await here.idsAt(sheet.id, r, c);
            expect(await src.reads.idsAt(sheet.id, r, c)).toEqual(a);
            if (a.defines) ids.add(a.defines);
            for (const n of a.names) ids.add(n), named++;
          }
      }
      expect(named).toBeGreaterThan(0);
      let used = 0;
      for (const id of [...ids, "nothing"]) {
        const a = await here.refs(id);
        expect(await src.reads.refs(id)).toEqual(a);
        if ("validating" in a) throw new Error("validating");
        used += a.filter((x) => x.kind !== "definition").length;
      }
      expect(used).toBeGreaterThan(0);
    });
  });

for (const [via, open] of opens)
  describe(`search, from either source, ${via}`, () => {
    it("finds the same names and cells", async () => {
      const p = krbsg();
      const here = new LocalReads(() => p);
      const src = await open(p);
      let names = 0;
      let cells = 0;
      for (const q of ["s", "star", "sprite", "Textured", "bolt lua", ".lua", "spr_", "nothing at all"]) {
        const a = await here.search(q);
        expect(await src.reads.search(q)).toEqual(a);
        if ("validating" in a) throw new Error("validating");
        names += a.hits.length;
        const c = await here.searchCells(q);
        expect(await src.reads.searchCells(q)).toEqual(c);
        cells += c.hits.length;
      }
      expect([names > 0, cells > 0]).toEqual([true, true]);
    });
  });

for (const [via, open] of opens)
  describe(`forms, from either source, ${via}`, () => {
    it("are the same: each row's form, each ID's, and the IDs each ref may be", async () => {
      const p = krbsg();
      const here = new LocalReads(() => p);
      const src = await open(p);
      let forms = 0;
      const ids = new Set<string>();
      for (const sheet of p.wb.sheets.values())
        for (const row of sheet.rows.liveIds()) {
          const a = await here.form(sheet.id, row as never);
          expect(await src.reads.form(sheet.id, row as never)).toEqual(a);
          if (a) (forms++, a.id && ids.add(a.id));
        }
      expect(forms).toBeGreaterThan(20);
      for (const id of ids) expect(await src.reads.formById(id)).toEqual(await here.formById(id));
      let offered = 0;
      for (const t of p.schema.types.keys())
        for (const prefix of ["", "s", "bolt"]) {
          const target = { targets: [t], from: p.wb.root };
          const a = await here.idSuggestions(target, prefix, 20);
          expect(await src.reads.idSuggestions(target, prefix, 20)).toEqual(a);
          if ("items" in a) offered += a.items.length;
        }
      expect(offered).toBeGreaterThan(0);
    });
  });

for (const [via, open] of opens)
  describe(`the entity page and type view, from either source, ${via}`, () => {
    it("are the same: each type's list, columns and rows, several forms at once, and where a new one goes", async () => {
      const p = krbsg();
      const here = new LocalReads(() => p);
      const src = await open(p);
      let listed = 0;
      for (const [type, t] of p.schema.types) {
        if (t.def.singleton) continue;
        for (const q of [{}, { search: "s" }, { offset: 1, limit: 2 }]) {
          const a = await here.entityList(type, q);
          expect(await src.reads.entityList(type, q)).toEqual(a);
          if ("items" in a) listed += a.items.length;
        }
        const v = await here.typeView(type);
        expect(await src.reads.typeView(type)).toEqual(v);
        expect(await src.reads.typeRows(type, 0, 50)).toEqual(await here.typeRows(type, 0, 50));
        for (const pack of p.wb.packs.keys()) expect(await src.reads.placing(type, pack)).toEqual(await here.placing(type, pack));
      }
      expect(listed).toBeGreaterThan(20);
      const rows = [...p.wb.sheets.values()].flatMap((s) => s.rows.liveIds().slice(0, 4).map((row) => ({ sheet: s.id, row })));
      const a = await here.forms(rows);
      expect(a.some((f) => f !== null)).toBe(true);
      expect(await src.reads.forms(rows)).toEqual(a);
    });
  });

for (const [via, open] of opens)
  describe(`wizard and move previews, from either source, ${via}`, () => {
    it("are the same: what a wizard makes, a move reviewed, and what could move", async () => {
      const p = krbsg();
      const here = new LocalReads(() => p);
      const src = await open(p);
      /** What it gave, or the message it was refused with. */
      const outcome = (x: Promise<unknown>) => x.then((r) => ({ r }), (e: Error) => ({ refused: e.message }));
      for (const params of [{ name: "Raiders", enemy: "raider" }, { name: "Raiders", enemy: "raider", weapon: "Ion", bolt: "IonBolt" }, { name: "bad name" }]) {
        const a = await outcome(here.wizardPreview("NewDLC", params));
        expect(await outcome(src.reads.wizardPreview("NewDLC", params))).toEqual(a);
      }
      expect(await outcome(here.wizardPreview("NewDLC", { name: "bad name" }))).toMatchObject({ refused: expect.stringContaining("enemy is required") });
      expect(await here.wizardPreview("NewDLC", { name: "Raiders", enemy: "raider" })).toMatchObject({ packs: ["Raiders"], sheets: ["Art", "Ships"] });
      const ids = p.project().entities.flatMap((e) => (e.id ? [e.id] : [])).slice(0, 3);
      for (const pack of [null, "root"]) {
        const a = await here.moveReview(ids, pack, {});
        expect(await src.reads.moveReview(ids, pack, {})).toEqual(a);
      }
      expect(await src.reads.moveSuggestions(null)).toEqual(await here.moveSuggestions(null));
    });
  });

for (const [via, open] of opens)
  describe(`the schema page's preview and rule check, and a row's position, from either source, ${via}`, () => {
    it("are the same", async () => {
      const p = krbsg();
      const here = new LocalReads(() => p);
      const src = await open(p);
      const yaml = new Sapwood(p).schemaYaml();
      const edited = [
        yaml,
        yaml.replace('type: "ref<Shader>"', 'type: "ref<Nope>"'),
        yaml.replace(/\n\s*cooldown:[^\n]*/, "").replace(/, cooldown: "\{cooldown\}"/, ""),
        yaml.replace(/(\n(\s*)height:[^\n]*)/, "$1\n$2frames: { type: int }"),
      ];
      for (const y of edited) for (const issues of [false, true]) expect(await src.reads.schemaPreview(y, issues)).toEqual(await here.schemaPreview(y, issues));
      expect(await here.schemaPreview(edited[2]!, true)).toMatchObject({ problems: [], scratch: [expect.objectContaining({ sheet: "Weapons" })] });
      const rule = { id: "r9", type: "Sprite", severity: "warning" as const, expr: "=frames < 64", message: "Small" };
      for (const y of [undefined, edited[3]]) expect(await src.reads.ruleCheck(rule, y)).toEqual(await here.ruleCheck(rule, y));
      expect(await here.ruleCheck(rule, edited[3])).toMatchObject({ invalid: null, unchecked: 0 });
      const w = p.sheetId("Weapons");
      const rows = p.wb.sheet(w).rows.liveIds();
      for (const r of [rows[0]!, rows.at(-1)!]) expect(await src.reads.rowPos(w, r)).toBe(await here.rowPos(w, r));
      expect(await here.rowPos(w, rows.at(-1)!)).toBe(rows.length - 1);
      expect(await src.reads.rowPos(w, "nope")).toBeNull();
      // Nothing was changed by them.
      expect(new Sapwood(p).schemaYaml()).toBe(yaml);
    });
  });

describe("the outline's shape, through the real server", () => {
  it("is sent once: a task shares its head's, an edit of cells keeps it, a new column brings a new one", async () => {
    const p = krbsg();
    const api = await realServer(p);
    const asked: boolean[] = [];
    const outline = api.outline;
    api.outline = async (at, shape) => {
      const o = await outline(at, shape);
      asked.push(o.doc !== undefined);
      return o;
    };
    const head = await ServerSource.open(api, { branch: "main" });
    const t = await api.newTask("main");
    const task = await ServerSource.open(api, { task: t.id });
    expect(task.outline.project).toBe(head.outline.project);
    await task.write([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 1, col: 3, input: "99" }] } }]);
    await task.reload();
    expect(task.outline.project).toBe(head.outline.project);
    const cols = head.outline.project.wb.sheet(p.sheetId("Weapons")).cols.length;
    const before = asked.length;
    await task.write([{ op: "sheet", sheet: "Weapons", edit: { kind: "insert", axis: "col", at: 3, count: 1 } }]);
    await task.reload();
    expect(task.outline.project).not.toBe(head.outline.project);
    expect(task.outline.project.wb.sheet(p.sheetId("Weapons")).cols.length).toBe(cols + 1);
    // The shape sent at most once before the column (the head's; none if built here already, by an earlier test), and once after it.
    expect([asked.slice(1, before).some((x) => x), asked.slice(before).filter((x) => x).length]).toEqual([false, 1]);
  });
});
