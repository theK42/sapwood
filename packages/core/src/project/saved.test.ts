import { describe, expect, it } from "vitest";
import type { RustDoc } from "../rust.ts";
import { largeRustDoc } from "../testing/large.ts";
import { Project } from "../testing/project.ts";

// Saved values (DESIGN §12.4 step 3): a project built from its formulas' values, as another
// project of the same document worked them out, is the same project, before and after edits.

const SCHEMA = `
types:
  Unit: { fields: { hp: int, speed: float, boss: ref<Unit>, tag: string } }
`;

const sample = () =>
  Project.load(SCHEMA, {
    sheets: [
      {
        name: "U",
        rows: [
          ["Unit", "a", 10, 1.5, "", "x"],
          ["Unit", "b", "=ENTITY(\"a\").hp*2", "=C1+C2", "a", "=B2&\"!\""],
          ["Unit", "c", "=SUM(C1:C2)", "=ROW()", "b", "=IF(C3>20,\"big\",\"small\")"],
          ["Unit", "d", "=1/0", "=ENTITY(E4).speed", "zz", "=COUNTA(ENTITIES(\"Unit\"))"],
          ["Unit", "e", "=C5", 2, "", ""],
        ],
      },
      { name: "Calc", kind: "scratch", rows: [["=SEQUENCE(3)", "=U!C2+1", "=SHEETS()"], ["", "=B1*2", "=RAND()"]] },
    ],
  }).state;

// The time each was worked out (last) differs from one engine to another.
const dumps = (p: Project) => Object.fromEntries([...p.wb.sheets.values()].map((s) => [s.name, (p.engine.dump(s.id) as unknown[][]).map((c) => c.slice(0, 4))]));
const issues = (p: Project) => p.s.said();
const restored = (doc: RustDoc, from: Project) => Project.fromDoc(doc, from.engine.savedValues());

describe("a project from saved values", () => {
  it("is the project worked out from scratch", () => {
    const doc = sample();
    const fresh = Project.fromDoc(doc);
    const again = restored(doc, fresh);
    expect(dumps(again)).toEqual(dumps(fresh));
    expect(issues(again)).toEqual(issues(fresh));
    // Only what isn't saved is worked out: ranges, ROW(), spills, SHEETS(), a cycle, and what reads them.
    expect(again.engine.evaluations).toBeLessThan(fresh.engine.evaluations);
  });

  it("and stays it through edits", () => {
    const doc = sample();
    const fresh = Project.fromDoc(doc);
    const again = restored(doc, Project.fromDoc(doc));
    for (const p of [fresh, again]) {
      const u = p.sheetId("U");
      p.set(u, "C1", "50"); // a's hp: b's, c's and Calc's read it
      p.set(u, "B1", "aa"); // a renamed: ENTITY("a") is #REF now
      p.set(u, "E4", "c"); // d's boss is c
      p.set(p.sheetId("Calc"), "A1", "=SEQUENCE(2)");
    }
    expect(dumps(again)).toEqual(dumps(fresh));
    expect(issues(again)).toEqual(issues(fresh));
  });

  it("on a generated project, works out nothing again", () => {
    const doc = largeRustDoc({ rows: 2000, formulas: 0.3 });
    const fresh = Project.fromDoc(doc);
    const again = restored(doc, fresh);
    expect(again.engine.evaluations).toBe(0);
    expect(dumps(again)).toEqual(dumps(fresh));
    const items = (p: Project) => [...p.wb.sheets.values()].find((s) => s.name === "Items1")!.id;
    for (const p of [fresh, again]) p.set(items(p), "D1", "123");
    expect(dumps(again)).toEqual(dumps(fresh));
  });

  it("ignores values that match no formula", () => {
    const doc = sample();
    const fresh = Project.fromDoc(doc);
    const u = fresh.sheetId("U");
    const c = fresh.wb.sheet(u).cols.idAt(3);
    const saved = (JSON.parse(fresh.engine.savedValues()) as [string, unknown[][]][]).map(([sheet, values]) =>
      [sheet, sheet === u ? [["nope", "nope", ...values[0]!.slice(2)], ...values.filter(([, col]) => col !== c)] : values]);
    const again = Project.fromDoc(doc, JSON.stringify(saved));
    expect(dumps(again)).toEqual(dumps(fresh));
  });
});

describe("what an edit changes", () => {
  it("is nothing while nothing changes, and on each sheet a change reaches", () => {
    const p = Project.fromDoc(sample());
    const u = p.sheetId("U");
    const calc = p.sheetId("Calc");
    p.engine.takeChanged();
    p.s.validate();
    expect(p.engine.takeChanged()).toEqual([]);
    p.set(u, "C1", "11"); // a's hp: b's hp on U, and Calc!B1 through it, read it
    const sheets = new Set(p.engine.takeChanged()!.map((k) => k.split("|")[0]));
    expect(sheets.has(u) && sheets.has(calc)).toBe(true);
  });
});
