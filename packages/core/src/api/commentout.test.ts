// Commenting out an entity with its override rows (DESIGN §15.3).

import { describe, expect, it } from "vitest";
import { Sapwood } from "./sapwood.ts";

const SCHEMA = `
dimensions:
  platform: { values: [ios, android] }
  clientVersion: { ordered: true, values: ["1.0", "1.4"] }
types:
  Weapon:
    fields:
      damage: int
`;

const load = (rows: unknown[][] = [
  ["Weapon", "w1", 10],
  ["Weapon", "w2", 20],
  ["Weapon", "w1@ios", 12],
  ["Weapon", "w1@clientVersion>=1.4", 14],
]) => Sapwood.load(SCHEMA, { sheets: [{ name: "Weapons", layouts: { Weapon: ["damage"] }, rows: rows as never }] });

/** Column A of every row. */
function typeCol(s: Sapwood): unknown[] {
  const p = s.project;
  const sheet = [...p.wb.sheets.values()].find((x) => x.name === "Weapons")!;
  return sheet.rows.liveIds().map((r) => p.engine.cellById(sheet.id, r, sheet.cols.idAt(1)).value);
}
const cell = (row: number, input: string) => ({ op: "sheet" as const, sheet: "Weapons", edit: { kind: "cells" as const, cells: [{ row, col: 0, input }] } });

describe("commenting out an entity with override rows", () => {
  it("takes its override rows along, and brings them back, as one change", () => {
    const s = load();
    s.commentOut("w1");
    expect(typeCol(s)).toEqual(["#Weapon", "Weapon", "#Weapon", "#Weapon"]);
    expect(s.get("w1").$active).toBe(false);
    expect(s.validate().issues).toEqual([]);
    s.uncomment("w1");
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "Weapon", "Weapon"]);
    expect(s.get("w1")["damage@ios"]).toBe(12);
    s.set("w1", { $active: false });
    s.undo();
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "Weapon", "Weapon"]);
  });

  it("in the grid: column A of its main row", () => {
    const s = load();
    s.apply([cell(0, "#Weapon")]);
    expect(typeCol(s)).toEqual(["#Weapon", "Weapon", "#Weapon", "#Weapon"]);
    s.apply([cell(0, "Weapon")]);
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "Weapon", "Weapon"]);
    // Pasted over several of its rows at once: the rest follow.
    s.apply([{ op: "sheet", sheet: "Weapons", edit: { kind: "cells", cells: [{ row: 0, col: 0, input: "#Weapon" }, { row: 3, col: 0, input: "#Weapon" }] } }]);
    expect(typeCol(s)).toEqual(["#Weapon", "Weapon", "#Weapon", "#Weapon"]);
    s.undo();
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "Weapon", "Weapon"]);
  });

  it("an override row alone comments out alone, and isn't brought back by its entity unless all were out", () => {
    const s = load();
    s.apply([cell(2, "#Weapon")]);
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "#Weapon", "Weapon"]);
    expect(s.get("w1")["damage@ios"]).toBeUndefined();
    // Bringing back the main row of an entity whose override rows aren't all out: they stay as they are.
    s.apply([cell(0, "#Weapon"), cell(3, "Weapon")]);
    s.apply([cell(0, "Weapon")]);
    expect(typeCol(s)).toEqual(["Weapon", "Weapon", "#Weapon", "Weapon"]);
  });

  it("with no plain row, its widest row stands for it", () => {
    const s = load([
      ["Weapon", "w4@clientVersion>=1.4", 40],
      ["Weapon", "w4@clientVersion>=1.4 ios", 44],
    ]);
    s.commentOut("w4");
    expect(typeCol(s)).toEqual(["#Weapon", "#Weapon"]);
    s.uncomment("w4");
    expect(typeCol(s)).toEqual(["Weapon", "Weapon"]);
    s.apply([cell(1, "#Weapon")]); // the narrower one alone
    expect(typeCol(s)).toEqual(["Weapon", "#Weapon"]);
  });
});
