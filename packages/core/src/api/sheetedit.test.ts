// The grid's edits as patches (DESIGN §12.4 step 5): `sheet` patches, by position, run by the
// same code in the browser and on the server. The web app's grid tests cover each edit in
// depth (grid.test.ts runs this code); these cover the patch.
import { describe, expect, it } from "vitest";
import { docToJson } from "../ops/doc.ts";
import { ApiError, Sapwood, type Patch } from "./sapwood.ts";
import type { SheetEdit } from "./sheetedit.ts";

const SCHEMA = `
types:
  Weapon: { fields: { damage: int, tags: "list<string>" } }
`;
const project = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      { name: "Weapons", rows: [["Weapon", "w1", 10], ["Weapon", "w2", 20]] },
      { name: "Notes", kind: "scratch", rows: [["1"], ["2"]] },
    ],
  });
const sheet = (edit: SheetEdit, name = "Weapons"): Patch => ({ op: "sheet", sheet: name, edit });
const rows = (s: Sapwood, name = "Weapons") => {
  const id = [...s.project.wb.sheets.values()].find((x) => x.name === name)!.id;
  const sh = s.project.wb.sheet(id);
  return sh.rows.liveIds().map((r) => sh.cols.liveIds().map((c) => s.project.inputAt(id, r, c)));
};

describe("a sheet patch", () => {
  it("types one cell by its row's and column's IDs, wherever it is now; refused if it's gone", () => {
    const s = project();
    const id = s.project.sheetId("Weapons");
    const sh = s.project.wb.sheet(id);
    const [row, col] = [sh.rows.idAt(2), sh.cols.idAt(3)]; // w2's damage
    s.apply([sheet({ kind: "cells", cells: [] }), sheet({ kind: "insert", axis: "row", at: 0, count: 1 })]);
    s.apply([sheet({ kind: "cell", row, col, input: "25" })]);
    expect(s.get("w2").damage).toBe(25);
    s.apply([sheet({ kind: "remove", axis: "row", from: 2, count: 1 })]);
    expect(() => s.apply([sheet({ kind: "cell", row, col, input: "1" })])).toThrow(/isn't there now/);
  });

  it("types cells, making the rows and columns they need, and reads a plain list as its JSON", () => {
    const s = project();
    s.apply([sheet({ kind: "cells", cells: [{ row: 2, col: 0, input: "Weapon" }, { row: 2, col: 1, input: "w3" }, { row: 2, col: 3, input: "a, b" }, { row: 0, col: 2, input: "=C2+1", format: { bold: true } }] })]);
    expect(rows(s)).toEqual([
      ["Weapon", "w1", "=C2+1", ""],
      ["Weapon", "w2", "20", ""],
      ["Weapon", "w3", "", '["a","b"]'],
    ]);
    expect(s.get("w1").damage).toEqual({ $value: 21, $formula: "=C2+1" });
  });

  it("inserts, moves, fills and formats, each one change undone whole", () => {
    const s = project();
    const before = JSON.stringify(docToJson(s.project.doc));
    const edits: SheetEdit[] = [
      { kind: "insert", axis: "row", at: 1, count: 2 },
      { kind: "moveTo", axis: "row", indices: [0], before: 4 },
      { kind: "fill", from: { row: 0, col: 0, rows: 2, cols: 1 }, to: { row: 0, col: 0, rows: 4, cols: 1 } },
      { kind: "format", range: { row: 0, col: 0, rows: 2, cols: 2 }, change: { fill: "#fff3b0" } },
      { kind: "remove", axis: "col", from: 2, count: 1 },
    ];
    for (const e of edits) s.apply([sheet(e, e.kind === "fill" ? "Notes" : "Weapons")]);
    expect(rows(s, "Notes")).toEqual([["1"], ["2"], ["3"], ["4"]]);
    expect(rows(s)).toEqual([["", ""], ["", ""], ["Weapon", "w2"], ["Weapon", "w1"]]);
    for (let i = 0; i < edits.length; i++) expect(s.undo()).toBe(true);
    expect(JSON.stringify(docToJson(s.project.doc))).toBe(before);
  });

  it("sets how a field sits in the columns", () => {
    const s = project();
    s.apply([sheet({ kind: "cells", cells: [{ row: 0, col: 3, input: "a, b" }] })]);
    s.apply([sheet({ kind: "columns", type: "Weapon", field: "tags", to: { kind: "spread", columns: 2 } })]);
    expect(rows(s)[0]).toEqual(["Weapon", "w1", "10", "a", "b"]);
  });

  it("is refused for a sheet that isn't there, or a cell that can't be, changing nothing", () => {
    const s = project();
    const before = JSON.stringify(docToJson(s.project.doc));
    expect(() => s.apply([sheet({ kind: "cells", cells: [{ row: 0, col: 2, input: "1" }] }, "Nope")])).toThrow(ApiError);
    expect(() => s.apply([sheet({ kind: "cells", cells: [{ row: 0, col: 2, input: "5" }, { row: -1, col: 0, input: "x" }] })])).toThrow(/No cell/);
    expect(JSON.stringify(docToJson(s.project.doc))).toBe(before);
  });
});
