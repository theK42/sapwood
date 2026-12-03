import { describe, expect, it } from "vitest";
import { Sapwood } from "../api/sapwood.ts";
import { cloneDoc, type Doc } from "../ops/doc.ts";
import { largeDoc } from "../testing/large.ts";
import { Project } from "./project.ts";
import { validate } from "./validate.ts";

// Saved values (DESIGN §12.4 step 3): a project built from its formulas' values, as another
// project of the same document worked them out, is the same project, before and after edits.

const SCHEMA = `
types:
  Unit: { fields: { hp: int, speed: float, boss: ref<Unit>, tag: string } }
`;

const sample = () =>
  Sapwood.load(SCHEMA, {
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
  }).project.doc;

const dumps = (p: Project) => Object.fromEntries([...p.wb.sheets.values()].map((s) => [s.name, p.engine.dump(s.id)]));
const issues = (p: Project) => validate(p).issues.map((i) => `${i.code} ${i.message}`).sort();
const restored = (doc: Doc, from: Project) => Project.fromDoc(cloneDoc(doc), (sheet) => from.engine.savedValues(sheet));

describe("a project from saved values", () => {
  it("is the project worked out from scratch", () => {
    const doc = sample();
    const fresh = Project.fromDoc(cloneDoc(doc));
    const again = restored(doc, fresh);
    expect(dumps(again)).toEqual(dumps(fresh));
    expect(issues(again)).toEqual(issues(fresh));
    // Only what isn't saved is worked out: ranges, ROW(), spills, SHEETS(), a cycle, and what reads them.
    expect(again.engine.lastEvaluations).toBeLessThan(fresh.engine.lastEvaluations);
  });

  it("and stays it through edits", () => {
    const doc = sample();
    const fresh = Project.fromDoc(cloneDoc(doc));
    const again = restored(doc, Project.fromDoc(cloneDoc(doc)));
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
    const doc = largeDoc({ rows: 2000, formulas: 0.3 });
    const fresh = Project.fromDoc(cloneDoc(doc));
    const again = restored(doc, fresh);
    expect(again.engine.lastEvaluations).toBe(0);
    expect(dumps(again)).toEqual(dumps(fresh));
    const items = (p: Project) => [...p.wb.sheets.values()].find((s) => s.name === "Items1")!.id;
    for (const p of [fresh, again]) p.set(items(p), "D1", "123");
    expect(dumps(again)).toEqual(dumps(fresh));
  });

  it("ignores values that match no formula", () => {
    const doc = sample();
    const fresh = Project.fromDoc(cloneDoc(doc));
    const u = fresh.sheetId("U");
    const again = Project.fromDoc(cloneDoc(doc), (sheet) =>
      sheet === u ? [["nope", "nope", 1, 0, 0], ...fresh.engine.savedValues(sheet).filter(([, col]) => col !== fresh.wb.sheet(u).cols.idAt(3))] : undefined,
    );
    expect(dumps(again)).toEqual(dumps(fresh));
  });
});

describe("a sheet's values epoch", () => {
  it("stays while nothing changes, and changes on each sheet a change reaches", () => {
    const p = Project.fromDoc(sample());
    const u = p.sheetId("U");
    const calc = p.sheetId("Calc");
    const [e1, c1] = [p.engine.valuesEpoch(u), p.engine.valuesEpoch(calc)];
    validate(p);
    expect([p.engine.valuesEpoch(u), p.engine.valuesEpoch(calc)]).toEqual([e1, c1]);
    p.set(u, "C1", "11"); // a's hp: b's hp on U, and Calc!B1 through it, read it
    expect(p.engine.valuesEpoch(u)).not.toBe(e1);
    expect(p.engine.valuesEpoch(calc)).not.toBe(c1);
  });
});
