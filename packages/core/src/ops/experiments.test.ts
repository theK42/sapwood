// Experiments in the document (DESIGN §15.6): their ops, arm sheets, and the file forms.

import { describe, expect, it } from "vitest";
import { cloneDoc, docFromJson, docsEqual, docToJson, emptyDoc, type Doc } from "./doc.ts";
import { docFromLines, docLines } from "./doclines.ts";
import { checkOps } from "./check.ts";
import { applyOp, type Op } from "./ops.ts";
import { emptySchema } from "../schema/model.ts";
import { Project } from "../project/project.ts";

const make: Op = { kind: "createExperiment", experiment: "x1", name: "priceTest", state: "draft", arms: [{ id: "x1a1", name: "cheap" }, { id: "x1a2", name: "pricey" }] };
const armSheet: Op = { kind: "createSheet", sheet: "s9", name: "Weapons", pack: "x1a1", sheetKind: "arm" };

/** Apply ops, checking each one's inverse takes the document back. */
function run(doc: Doc, ...ops: Op[]): void {
  for (const op of ops) {
    const before = cloneDoc(doc);
    const back = applyOp(doc, op);
    const again = cloneDoc(doc);
    for (const b of back) applyOp(again, b);
    expect(docsEqual(again, before)).toBe(true);
    for (const o of checkOps([op])) expect(o).toEqual(op); // they come through the HTTP check as they are
  }
}

describe("experiments in the document", () => {
  it("are made, changed and removed, each with an exact inverse", () => {
    const doc = emptyDoc(emptySchema());
    run(doc, make, armSheet);
    expect(doc.experiments.get("x1")!.arms.map((a) => a.name)).toEqual(["cheap", "pricey"]);
    run(doc, { kind: "setExperiment", experiment: "x1", state: "live", name: "priceTest2" });
    expect(doc.experiments.get("x1")).toMatchObject({ name: "priceTest2", state: "live" });
    expect(() => applyOp(doc, { kind: "setExperiment", experiment: "x1", arms: [{ id: "x1a2", name: "pricey" }] })).toThrow(/arm cheap still has sheets/);
    run(doc, { kind: "setExperiment", experiment: "x1", arms: [{ id: "x1a1", name: "cheap" }] });
    expect(() => applyOp(doc, { kind: "removeExperiment", experiment: "x1" })).toThrow(/still has sheets/);
    run(doc, { kind: "removeSheet", sheet: "s9" }, { kind: "removeExperiment", experiment: "x1" });
    expect(doc.experiments.size).toBe(0);
  });

  it("are checked: names, arms, IDs", () => {
    const doc = emptyDoc(emptySchema());
    const bad = (arms: { id: string; name: string }[], name = "t") => () => applyOp(cloneDoc(doc), { ...make, name, arms } as Op);
    expect(bad([{ id: "a", name: "x" }], "1t")).toThrow(/letter or _/);
    expect(bad([])).toThrow(/needs an arm/);
    expect(bad([{ id: "a", name: "control" }])).toThrow(/control is the base/);
    expect(bad([{ id: "a", name: "x" }, { id: "b", name: "X" }])).toThrow(/two arms called X/);
    expect(bad([{ id: "root", name: "x" }])).toThrow(/a pack's/);
    applyOp(doc, make);
    expect(() => applyOp(doc, { ...make, experiment: "x2", arms: [{ id: "x2a1", name: "a" }] } as Op)).toThrow(/already an experiment called priceTest/);
    expect(() => applyOp(doc, { kind: "createPack", pack: "x1a1", name: "p", parent: "root" })).toThrow(/exists/);
    expect(() => applyOp(doc, { kind: "createSheet", sheet: "s1", name: "W", pack: "nope", sheetKind: "arm" })).toThrow(/no experiment arm nope/);
    applyOp(doc, armSheet);
    expect(() => applyOp(doc, { kind: "setSheetPack", sheet: "s9", pack: "root" })).toThrow(/stays in its arm/);
    // An arm's sheet names are its own: the base may have a Weapons too.
    applyOp(doc, { kind: "createSheet", sheet: "s1", name: "Weapons", pack: "root", sheetKind: "data" });
    expect(() => applyOp(doc, { ...armSheet, sheet: "s8" } as Op)).toThrow(/already a sheet called Weapons/);
  });

  it("are kept in both file forms, and older documents have none", () => {
    const doc = emptyDoc(emptySchema());
    applyOp(doc, make);
    applyOp(doc, armSheet);
    expect(docsEqual(docFromJson(JSON.parse(JSON.stringify(docToJson(doc)))), doc)).toBe(true);
    expect(docsEqual(docFromLines([...docLines(doc)]), doc)).toBe(true);
    const old = { ...docToJson(emptyDoc(emptySchema())), version: 2 } as Record<string, unknown>;
    delete old.experiments;
    expect(docFromJson(old).experiments.size).toBe(0);
  });

  it("arm sheets' formulas read their own arm's sheets, then the base's; the base never sees an arm's", () => {
    const p = Project.fromDoc(emptyDoc(emptySchema()));
    const base = p.addSheet("Base", p.wb.root, "scratch");
    p.set(base, "A1", "10");
    p.apply([make, { kind: "createSheet", sheet: "s9", name: "Arm", pack: "x1a1", sheetKind: "arm" }]);
    p.set("s9", "A1", "=Base!A1+1");
    p.set(base, "A2", "=Arm!A1");
    expect(p.engine.get("s9", "A1")).toBe(11);
    expect(String(p.engine.get(base, "A2"))).toMatch(/REF/);
    // Removing the experiment takes its arm out of what formulas can reach.
    p.apply([{ kind: "removeSheet", sheet: "s9" }, { kind: "removeExperiment", experiment: "x1" }]);
    expect(p.wb.projectPacks().map((x) => x.id)).toEqual(["root"]);
    expect(p.wb.packs.has("x1a1")).toBe(false);
  });
});
