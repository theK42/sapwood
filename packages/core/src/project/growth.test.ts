// Formulas hear of rows, columns and sheets that come or go, however they do.

import { expect, it } from "vitest";
import { cloneDoc } from "../ops/doc.ts";
import { schemaNodes } from "../ops/schema.ts";
import { isErr } from "../formula/values.ts";
import { loadProject } from "./load.ts";
import { Project } from "./project.ts";

const make = (rows: (string | number)[][] = [[]]) =>
  loadProject("types:\n  Weapon: { fields: { damage: float } }\n", { packs: [{ name: "dlc", parent: "root" }], sheets: [{ name: "S", rows: [["Weapon", "a", 1], ["Weapon", "b", 2]] }, { name: "T", kind: "scratch", rows }] } as Parameters<typeof loadProject>[1]).project;
const show = (p: Project, sheet: string, a1: string) => {
  const v = p.engine.get(sheet, a1);
  return isErr(v) ? v.code : v;
};

it("typing past a sheet's end tells what reads whole columns, or waits for room to spill", () => {
  const p = make([[1, '=COUNTIF(A:A,"")', "=SEQUENCE(3)"], [2]]);
  const t = p.sheetId("T");
  expect([show(p, t, "B1"), show(p, t, "C1")]).toEqual([0, "#SPILL!"]);
  const other = Project.fromDoc(cloneDoc(p.doc)); // someone else, who gets the edit as ops
  other.apply(p.set(t, "B6", "x").ops);
  for (const q of [p, other]) expect([show(q, t, "B1"), show(q, t, "C1"), show(q, t, "C3")]).toEqual([4, 1, 3]);
});

it("a sheet can go while formulas elsewhere read ranges of it, its empty cells, or can't reach it", () => {
  const p = make([["=UNIQUE(S!A1:A2)", "=SUM(S!C:C)", "=S!D9", "=S!C1"]]);
  const [s, t] = [p.sheetId("S"), p.sheetId("T")];
  p.apply([{ kind: "setSheetPack", sheet: s, pack: "dlc" }]);
  expect(show(p, t, "D1")).toBe("#REACH!");
  const undo = p.apply([{ kind: "removeSheet", sheet: s }]);
  expect(["A1", "B1", "C1", "D1"].map((c) => show(p, t, c))).toEqual(["#REF!", "#REF!", "#REF!", "#REF!"]);
  const gone = Project.fromDoc(cloneDoc(p.doc)); // opened without it
  for (const q of [p, gone]) {
    expect(show(q, t, "B1")).toBe("#REF!");
    q.apply(undo);
    expect(["A1", "B1", "C1", "D1"].map((c) => show(q, t, c))).toEqual(["#REACH!", "#REACH!", "#REACH!", "#REACH!"]);
    q.apply([{ kind: "setSheetPack", sheet: s, pack: "root" }]);
    expect(["B1", "D1"].map((c) => show(q, t, c))).toEqual([3, 1]);
  }
});

it("a list spilled over a type isn't on a cycle with a pack below that reads it", () => {
  const { project: p } = loadProject("types:\n  Weapon: { fields: { damage: float } }\n", {
    packs: [{ name: "dlc", parent: "root" }],
    sheets: [
      { name: "S", rows: [["Weapon", "a", 1], ["Weapon", "b", 2]] },
      { name: "T", kind: "scratch", rows: [['=ENTITIES("Weapon","damage")'], [], []] },
      { name: "U", pack: "dlc", rows: [["Weapon", "c", "=T!A2+1"]] },
    ],
  } as Parameters<typeof loadProject>[1]);
  const [s, t, u] = ["S", "T", "U"].map((n) => [...p.doc.sheets.values()].find((x) => x.name === n)!.id) as [string, string, string];
  const seen = () => [show(p, t, "A1"), show(p, t, "A2"), show(p, u, "C1")];
  expect(seen()).toEqual([1, 2, 3]);
  p.set(s, "C2", "5"); // its list changes while the pack's formula is worked out
  expect(seen()).toEqual([1, 5, 6]);
  p.set(s, "A1", "");
  expect(seen()).toEqual([5, null, 1]);
});

// What's shown live is what's shown once opened again.
const opened = (p: Project) => Project.fromDoc(cloneDoc(p.doc));

it("an ID on a cycle is no ID: its row isn't an entity", () => {
  const p = make([['=ENTITY("b").damage', '=ENTITIES("Weapon")'], [0], [0]]);
  const [s, t] = [p.sheetId("S"), p.sheetId("T")];
  expect([show(p, t, "A1"), show(p, t, "B1"), show(p, t, "B2")]).toEqual([2, "a", "b"]);
  p.set(s, "C1", '=VLOOKUP("a",B1:C2,1,FALSE)');
  p.set(s, "B2", "=C1");
  for (const q of [p, opened(p)]) expect([show(q, s, "B2"), show(q, t, "A1"), show(q, t, "B1"), show(q, t, "B2")]).toEqual(["#CYCLE!", "#REF!", "a", null]);
});

it("an array doesn't spill in a row whose type is a formula, worked out yet or not", () => {
  const p = make();
  const s = p.sheetId("S");
  p.set(s, "D4", "");
  p.set(s, "A1", "=C2");
  p.set(s, "C1", "=SEQUENCE(2,2)");
  for (const q of [p, opened(p)]) expect([show(q, s, "C1"), show(q, s, "D1")]).toEqual([1, null]);
});

it("FORMULATEXT follows the sheets and positions its formula names", () => {
  const p = make([["=FORMULATEXT(B1)", "=S!C2"]]);
  const [s, t] = [p.sheetId("S"), p.sheetId("T")];
  p.apply([{ kind: "renameSheet", sheet: s, name: "Arms" }]);
  expect(show(p, t, "A1")).toBe("=Arms!C2");
  p.apply([{ kind: "insert", sheet: s, axis: "row", after: null, ids: ["new"] }]);
  for (const q of [p, opened(p)]) expect(show(q, t, "A1")).toBe("=Arms!C3");
});

it("whether an ID may depend on ENTITY() is looked at again as what decides it changes", () => {
  const p = make();
  const s = p.sheetId("S");
  const both = (a1: string, want: unknown) => [p, opened(p)].forEach((q) => expect(show(q, s, a1)).toBe(want));
  p.set(s, "C1", '=ENTITY("b").damage');
  p.set(s, "B1", "=C1");
  both("B1", "#CYCLE!");
  p.set(s, "C1", "=1+"); // unreadable: it depends on nothing now
  both("B1", "#ERROR!");
  p.set(s, "C1", '=ENTITY("b").damage');
  both("B1", "#CYCLE!");
  const type = [...schemaNodes(p.doc.schema)].find(([, n]) => n.parent === "types")![0];
  p.apply([{ kind: "removeSchema", id: type }]); // no type, so no ID
  both("B1", "#REF!");
});

it("ENTITIES() follows the order of the sheets", () => {
  const p = make([['=ENTITIES("Weapon")'], [0], [0]]);
  const [s, t] = [p.sheetId("S"), p.sheetId("T")];
  p.apply([{ kind: "createSheet", sheet: "x", name: "X", pack: p.doc.sheets.get(s)!.pack, sheetKind: "data" }]);
  ["Weapon", "c"].forEach((v, i) => p.set("x", `${"AB"[i]}1`, v));
  p.set(s, "A2", "");
  p.set(t, "A2", "");
  expect([show(p, t, "A1"), show(p, t, "A2")]).toEqual(["a", "c"]);
  p.apply([{ kind: "orderSheet", sheet: "x", after: null }]);
  for (const q of [p, opened(p)]) expect([show(q, t, "A1"), show(q, t, "A2")]).toEqual(["c", "a"]);
});

it("a formula that ends on a cycle takes back what it had spilled", () => {
  const p = make([["=SEQUENCE(2,1,C1)", "=A2", 1], ["", 0]]);
  const t = p.sheetId("T");
  expect([show(p, t, "A2"), show(p, t, "B1")]).toEqual([2, 2]);
  p.set(t, "C1", "=A1");
  for (const q of [p, opened(p)]) expect([show(q, t, "A1"), show(q, t, "A2"), show(q, t, "B1")]).toEqual(["#CYCLE!", null, null]);
});

it("a range a formula is in itself isn't what others read: they'd miss that it's on a cycle", () => {
  const p = make([['=XLOOKUP("b",A1:A3,B1:B3,"none")', '=XLOOKUP("b",A1:A3,B1:B3,"none")'], ["b", 2], ["", "=SUM(B1:B2)"]]);
  const t = p.sheetId("T");
  const restored = Project.fromDoc(cloneDoc(p.doc), (s) => p.engine.savedValues(s));
  for (const q of [p, opened(p), restored]) expect([show(q, t, "A1"), show(q, t, "B1"), show(q, t, "B3")]).toEqual(["#CYCLE!", "#CYCLE!", "#CYCLE!"]);
});

it("a date typed in a field reads as text once the field's type holds text, and back", () => {
  const p = make([["=S!C1"]]);
  const [s, t] = [p.sheetId("S"), p.sheetId("T")];
  p.set(s, "C1", "2026-01-05");
  expect(show(p, t, "A1")).toBe(46027);
  const field = [...schemaNodes(p.doc.schema)].find(([, n]) => n.def.name === "damage")![0];
  const undo = p.apply([{ kind: "setSchema", id: field, key: "type", value: { kind: "string" } }]);
  for (const q of [p, opened(p)]) expect(show(q, t, "A1")).toBe("2026-01-05");
  p.apply(undo);
  expect(show(p, t, "A1")).toBe(46027);
});

it("the same row twice in a purge counts once", () => {
  const p = make([[0], [0], [0], ["=ROW()"]]);
  const t = p.sheetId("T");
  const row = p.doc.sheets.get(t)!.rows.order[1]!;
  p.apply([{ kind: "setCell", sheet: t, row, col: p.doc.sheets.get(t)!.cols.order[0]!, content: null }, { kind: "purge", sheet: t, axis: "row", ids: [row, row] }]);
  expect(show(p, t, "A3")).toBe(3);
});
