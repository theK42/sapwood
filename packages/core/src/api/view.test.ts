// What the web app reads, as JSON (DESIGN §12.4 step 5): the outline and a sheet's rows.
import { describe, expect, it } from "vitest";
import { docFromJson } from "../ops/doc.ts";
import { Project } from "../project/project.ts";
import { longValidationDue, validationSlice } from "../project/validate.ts";
import { ROWS_PAGE, Sapwood } from "./sapwood.ts";

const SCHEMA = `
types:
  Weapon: { fields: { damage: int, double: int, next: "ref<Weapon>" } }
`;
const project = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Weapons",
        rows: [
          ["Weapon", "w1", 10, "=C1*2", "w2"],
          ["Weapon", "w2", "lots", "", "nowhere"],
          ["#Weapon", "w3", 5],
          ["# a comment"],
          ["Weapon", "w1"],
        ],
      },
      { name: "Notes", kind: "scratch", rows: [["=SEQUENCE(2)", "x"], ["", "y"]] },
    ],
  });
const sheetId = (s: Sapwood, name: string) => [...s.project.wb.sheets.values()].find((x) => x.name === name)!.id;

describe("the outline", () => {
  it("is the project without its rows, with counts", () => {
    const s = project();
    s.validate();
    const o = s.outline();
    const back = Project.fromDoc(docFromJson(o.doc));
    expect([...back.wb.sheets.values()].map((x) => [x.name, x.kind, x.rows.length, x.cols.length])).toEqual([
      ["Weapons", "data", 0, 5],
      ["Notes", "scratch", 0, 2],
    ]);
    expect(back.schema.types.has("Weapon")).toBe(true);
    expect(o.rows).toEqual({ [sheetId(s, "Weapons")]: 5, [sheetId(s, "Notes")]: 2 });
    expect(o.types).toEqual({ Weapon: 4 }); // the commented-out one too
    const v = s.validate();
    expect(o.validation).toEqual({ errors: v.errors, warnings: v.warnings, sheets: { [sheetId(s, "Weapons")]: [v.errors, v.warnings] }, project: [0, 0] });
  });

  it("says how far a long validation has got rather than wait for it", () => {
    const s = project();
    expect(s.outline().validation).toEqual({ validating: { done: 0, total: 0 } });
    expect(s.rows(sheetId(s, "Weapons"), 0, 10).validating).toBeDefined();
    while (validationSlice(s.project, 50));
    expect("errors" in s.outline().validation).toBe(true);
  });
});

describe("a sheet's rows", () => {
  it("show what the grid shows: as typed, as shown, formulas, issues", () => {
    const s = project();
    s.validate();
    const r = s.rows(sheetId(s, "Weapons"), 0, 10);
    expect(r.total).toBe(5);
    expect(r.rows.map((x) => x.id)).toEqual(s.project.wb.sheet(sheetId(s, "Weapons")).rows.liveIds());
    expect(r.rows[0]!.cells[3]).toEqual({ input: "=C1*2", text: "20", formula: true, number: true });
    expect(r.rows[0]!.cells[2]).toEqual({ input: "10", text: "10", number: true });
    expect(r.rows[0]!.issues).toEqual([{ col: 1, level: "error", code: "id.duplicate", message: expect.any(String) }]); // w1 twice
    expect(r.rows[1]!.cells[3]).toBe(0); // empty
    expect(r.rows[1]!.issues!.map((i) => [i.col, i.code])).toEqual(
      expect.arrayContaining([
        [2, expect.stringMatching(/parse|int/)],
        [4, expect.stringContaining("ref")],
      ]),
    );
    expect(r.rows[3]!.cells).toEqual([{ input: "# a comment", text: "# a comment" }]);
    expect(r.rows[4]!.issues!.some((i) => i.code.startsWith("id.duplicate"))).toBe(true);
  });

  it("come a window at a time", () => {
    const s = project();
    const all = s.rows(sheetId(s, "Weapons"), 0, 10).rows;
    expect(s.rows(sheetId(s, "Weapons"), 2, 2)).toMatchObject({ from: 2, total: 5, rows: all.slice(2, 4) });
    expect(s.rows(sheetId(s, "Weapons"), 9, 2).rows).toEqual([]);
    expect(ROWS_PAGE).toBeGreaterThan(0);
  });

  it("show spills, with where the spill is", () => {
    const s = project();
    const r = s.rows(sheetId(s, "Notes"), 0, 10);
    expect(r.rows[0]!.cells[0]).toMatchObject({ input: "=SEQUENCE(2)", text: "1", formula: true, spill: { x: 0, y: 0, width: 1, height: 2 } });
  });

  it("refuse a sheet that isn't there", () => {
    expect(() => project().rows("nope", 0, 1)).toThrow(/No sheet/);
  });
});

describe("the outline's entities per type", () => {
  it("are the same counted from column A (a full validation due) as from what validation holds, edits and all", () => {
    const s = project();
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 6, col: 0, input: "Weapon" }, { row: 6, col: 1, input: "w9" }, { row: 7, col: 0, input: "#Weapon" }, { row: 8, col: 0, input: "Nope" }] } }]);
    expect(longValidationDue(s.project)).toBe(true);
    const fromA = s.outline().types;
    s.validate();
    expect(longValidationDue(s.project)).toBe(false);
    expect(s.outline().types).toEqual(fromA);
    expect(fromA).toEqual({ Weapon: 6 });
    // An edit after: the changed sheet counted again, the rest kept.
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "remove", axis: "row", from: 0, count: 2 } }]);
    expect(s.outline().types).toEqual({ Weapon: 4 });
  });
});
