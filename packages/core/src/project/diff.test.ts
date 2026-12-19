import { describe, expect, it } from "vitest";
import type { Op } from "../ops/ops.ts";
import type { RustDoc } from "../rust.ts";
import { Project } from "../testing/project.ts";
import type { DocDiff as ProjectDiff } from "./diff.ts";

/** The diff from one state to another: on the sheets these ops touch, if given. */
const diffProjects = (a: Project | RustDoc, b: Project | RustDoc, opts: { ops?: Op[]; limit?: number } = {}): ProjectDiff => {
  const doc = (x: Project | RustDoc) => (x instanceof Project ? x.state : x);
  return JSON.parse(doc(a).diff(doc(b), opts.ops ? JSON.stringify(opts.ops) : null, opts.limit)) as ProjectDiff;
};

const SCHEMA = `
types:
  Weapon: { fields: { damage: float, note: string } }
`;

const start = () =>
  Project.load(SCHEMA, {
    sheets: [
      { name: "W", rows: [["# weapons"], ["Weapon", "a", 1], ["Weapon", "b", 2, "x"], ["Weapon", "c", 3], ["Weapon", "d", 4]] },
      { name: "Notes", kind: "scratch", rows: [["hello", 1]] },
    ],
  });

describe("a diff", () => {
  it("says what changed to entities, cells, rows, formats and sheets", () => {
    const p = start();
    const before = p.state;
    const w = p.sheetId("W");
    p.set(w, "C2", "10"); // a's damage
    p.set(w, "D3", ""); // b's note cleared
    p.set(w, "A4", "#Weapon"); // c commented out
    p.set(w, "B5", "dd"); // d renamed
    p.set(w, "A1", "# all the weapons"); // not an entity row
    p.insert(w, "row", 6);
    p.setRows(w, [["Weapon", "e", "5", "new"]], 6);
    p.move(w, "row", 2, 1, 5); // a moves down, below d
    p.setFormat(w, "C3", { bold: true });
    p.set(p.sheetId("Notes"), "B1", "2");
    p.addSheet("Extra");

    const d = diffProjects(before, p);
    expect(d.schema).toEqual([]);
    const W = d.sheets.find((x) => x.name === "W")!;
    expect(W.status).toBe("changed");
    // In order down the sheet as it is now: b, c, dd, a, e.
    expect(W.entities.map((e) => [e.id, e.change, e.renamedFrom ?? null, e.fields.map((f) => `${f.name}: ${f.before} -> ${f.after}`)])).toEqual([
      ["b", "changed", null, ["note: x -> "]],
      ["c", "commented out", null, []],
      ["dd", "changed", "d", []],
      ["a", "changed", null, ["damage: 1 -> 10"]],
      ["e", "added", null, ["damage:  -> 5", "note:  -> new"]],
    ]);
    expect(W.cells).toEqual([{ where: "A1", row: 0, col: 0, before: "# weapons", after: "# all the weapons" }]);
    expect(W.rows).toEqual({ added: 1, removed: 0, moved: 1 });
    expect(W.formats).toBe(1);
    expect(d.sheets.find((x) => x.name === "Notes")!.cells).toEqual([{ where: "B1", row: 0, col: 1, before: "1", after: "2" }]);
    expect(d.sheets.find((x) => x.name === "Extra")!.status).toBe("added");
    expect(diffProjects(p, p)).toEqual({ schema: [], sheets: [] });
  });

  it("says an entity was given an ID where it had none, and the other way round", () => {
    const p = start();
    p.set(p.sheetId("W"), "B2", "");
    const blank = p.state;
    p.set(p.sheetId("W"), "B2", "a");
    const ids = (d: ReturnType<typeof diffProjects>) => d.sheets.flatMap((x) => x.entities.map((e) => [e.id, e.renamedFrom]));
    expect(ids(diffProjects(blank, p))).toEqual([["a", ""]]);
    expect(ids(diffProjects(p, blank))).toEqual([["", "a"]]);
  });

  it("says what changed in the schema, and an entity removed", () => {
    const p = start();
    const before = p.state;
    p.renameField("Weapon", "damage", "dmg");
    p.setField("Weapon", "dmg", { type: "int" });
    p.addField("Weapon", { name: "range", type: "float" });
    p.addDef("types", { name: "Shield", fields: [{ name: "hp", type: "int" }] });
    p.s.delete("a");
    const d = diffProjects(before, p);
    expect(d.schema).toEqual(expect.arrayContaining(["field Weapon.range added", "type Shield added", "field Shield.hp added", "field Weapon.damage renamed to dmg", "Weapon.dmg: type float → int"]));
    expect(d.sheets.find((x) => x.name === "W")!.entities.find((e) => e.id === "a")).toMatchObject({ change: "removed", row: null });
  });
});

describe("a diff for a large project", () => {
  it("reads only the sheets the ops touch, and gives so many per sheet", () => {
    const p = start();
    const before = p.state;
    const w = p.sheetId("W");
    const ops = [...p.set(w, "C2", "10").ops, ...p.set(w, "C3", "=C2*3").ops, ...p.set(w, "C4", "30").ops];
    p.set(p.sheetId("Notes"), "B1", "2"); // not among the ops given
    const d = diffProjects(before, p, { ops, limit: 2 });
    expect(d.sheets.map((x) => x.name)).toEqual(["W"]);
    const W = d.sheets[0]!;
    expect(W.entities.map((e) => [e.id, e.fields.map((f) => [f.before, f.after])])).toEqual([
      ["a", [["1", "10"]]],
      ["b", [["2", "=C2*3"]]], // formulas as typed: nothing is computed
    ]);
    expect(W.more).toBe(1);
    expect(diffProjects(before, p).sheets.map((x) => x.name)).toEqual(["W", "Notes"]);
    // A rename may rewrite cells on any sheet.
    expect(diffProjects(before, p, { ops: [...ops, { kind: "renameId", from: "a", to: "b" } as Op] }).sheets.map((x) => x.name)).toEqual(["W", "Notes"]);
  });
});
