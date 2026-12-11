// Override rows through the API (DESIGN §15.3): rows whose ID is an entity's ID, @, and a
// condition (`s3@>=1.4`) are layers of that entity, not entities of their own.

import { describe, expect, it } from "vitest";
import { Sapwood } from "./sapwood.ts";
import { formAt } from "./form.ts";
import { exportJson } from "../export/json.ts";
import { Project } from "../project/project.ts";
import { restoreChecks, savedChecks, validate } from "../project/validate.ts";
import { cloneDoc } from "../ops/doc.ts";

const SCHEMA = `
dimensions:
  platform: { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
types:
  Step:
    fields:
      label: { type: string, required: true }
      next: "ref<Step>"
      cost: { type: int, max: 100 }
`;

const load = (rows: unknown[][]) => Sapwood.load(SCHEMA, { sheets: [{ name: "Steps", rows: rows as never }] });

const base = [
  ["Step", "s1", "Open", "s2", 1],
  ["Step", "s2", "Fill", "s3", 2],
  ["Step", "s3", "Done", "", 3],
  ["Step", "s3@>=1.4", "", "s4", ""],
  ["Step", "s4@>=1.4", "Review", "", 4],
];

const issues = (s: Sapwood, code?: string) =>
  s.validate().issues.filter((i) => code === undefined || i.code === code).map((i) => `${i.code}: ${i.message}`);

describe("override rows", () => {
  it("are layers of their entity: read as its overrides, not entities of their own", () => {
    const s = load(base);
    expect(issues(s)).toEqual([]);
    expect(s.get("s3")).toMatchObject({ $id: "s3", label: "Done", cost: 3, "next@>=1.4": "s4" });
    expect(s.get("s3")).not.toHaveProperty("$where");
    expect(s.get("s4")).toMatchObject({ $id: "s4", label: "Review", $where: [">=1.4"] });
    expect(s.query("Step").map((e) => e.$id)).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("are checked: values, the condition, duplicates, and refs to them", () => {
    const s = load([
      ...base,
      ["Step", "s1@ios", "", "", 500],
      ["Step", "s2@nowhere", "", "", ""],
      ["Step", "s3@>=1.4", "", "s1", ""],
      ["Step", "s5", "Five", "s3@>=1.4", 5],
    ]);
    expect(issues(s).sort()).toEqual([
      'id.condition: s2@nowhere: "nowhere" isn\'t a value of any dimension: try ios, android, switch',
      'id.duplicate: ID "s3@>=1.4" is also used by Step on Steps',
      'id.duplicate: ID "s3@>=1.4" is also used by Step on Steps',
      "ref.condition: next: refer to an entity by its plain ID, s3, not one of its override rows",
      "field.constraint: cost: must be at most 100",
    ].sort());
  });

  it("clash with each other, and with override columns, as override columns do", () => {
    const s = load([
      ...base.slice(0, 3),
      ["Step", "s3@ios", "", "s1", ""],
      ["Step", "s3@>=1.4", "", "s2", ""],
    ]);
    expect(issues(s, "override.overlap")).toHaveLength(2); // marked on both rows
    expect(issues(s, "override.overlap")[0]).toContain("both hold for ios >=1.4: add next@ios >=1.4");
    s.set("s3", { "next@ios >=1.4": "s1" });
    expect(issues(s)).toEqual([]);
  });

  it("take what's written for their condition, and ignore a missing required value", () => {
    const s = load(base);
    s.set("s3", { "cost@>=1.4": 9, "next@ios": "s1" });
    expect(row(s, 4)).toEqual(["Step", "s3@>=1.4", null, "s4", null, 9]); // into the row (next@ios's column came before cost)
    expect(s.get("s3")).toMatchObject({ "cost@>=1.4": 9, "next@ios": "s1", "next@>=1.4": "s4" });
    s.set("s3", { "cost@>=1.4": null });
    expect(s.get("s3")).not.toHaveProperty("cost@>=1.4");
  });
});

/** A row of Steps, as its cells' values. */
function row(s: Sapwood, pos: number): unknown[] {
  const p = s.project;
  const sheet = [...p.wb.sheets.values()].find((x) => x.name === "Steps")!;
  const r = sheet.rows.liveIds()[pos - 1]!;
  return sheet.cols.liveIds().map((c) => p.engine.cellById(sheet.id, r, c).value);
}

describe("an entity with override rows", () => {
  it("is renamed, deleted and moved with them", () => {
    const s = load(base);
    s.set("s3", { $id: "done" });
    expect(row(s, 4)[1]).toBe("done@>=1.4");
    expect(s.get("s2").next).toBe("done");
    expect(s.get("done")).toMatchObject({ "next@>=1.4": "s4" });

    s.createPack("dlc");
    s.moveEntities(["done"], "dlc");
    expect(s.get("done")).toMatchObject({ $pack: "dlc", label: "Done", "next@>=1.4": "s4" });
    expect(s.query("Step").filter((e) => e.$id === "done")).toHaveLength(1);

    s.delete("done");
    expect(s.query("Step").map((e) => e.$id)).toEqual(["s1", "s2", "s4"]);
    expect(issues(s, "id.missing")).toEqual([]);
  });
});

describe("override rows elsewhere", () => {
  it("show in their entity's form, opened on any of its rows", () => {
    const s = load(base);
    const p = s.project;
    const sheet = [...p.wb.sheets.values()].find((x) => x.name === "Steps")!;
    const f = formAt(p, sheet.id, sheet.rows.idAt(4))!; // s3@>=1.4's row
    expect(f).toMatchObject({ id: "s3", rowPos: 2 });
    expect(f.fields.find((x) => x.name === "next")!.overrides).toMatchObject([{ condition: ">=1.4", value: "s4", rowPos: 3 }]);
    expect(formAt(p, sheet.id, sheet.rows.idAt(5))).toMatchObject({ id: "s4", rowPos: 4 });
  });

  it("are exported once, as their entity", () => {
    const s = load(base);
    const text = exportJson(s.project).map((f) => f.parts.join("")).join("");
    expect(text.match(/"s3"/g)?.length).toBe(2); // its key, and s2's ref to it: once each, not twice
    expect(text).toContain('"s4"');
    expect(text).toContain('"Done"'); // s3 is its plain row, not its override row
    expect(text).not.toContain("@");
  });

  it("are checked the same kept, after edits, and restored from saved checks", () => {
    const s = load(base);
    const said = (p: Project) => validate(p).issues.map((i) => `${i.code} ${i.message} ${JSON.stringify(i.at ?? null)}`).sort();
    const fresh = (p: Project) => Project.fromDoc(cloneDoc(p.doc));
    said(s.project);
    s.set("s3", { "next@ios": "s1" }); // a column, overlapping the >=1.4 row
    expect(said(s.project)).toHaveLength(2);
    expect(said(s.project)).toEqual(said(fresh(s.project)));
    s.set("s3", { "next@ios >=1.4": "s4" });
    expect(said(s.project)).toEqual([]);
    const again = fresh(s.project);
    restoreChecks(again, (sheet) => savedChecks(s.project, sheet));
    expect(said(again)).toEqual([]);
    s.undo();
    const back = fresh(s.project);
    restoreChecks(back, (sheet) => savedChecks(s.project, sheet));
    expect(said(back)).toEqual(said(fresh(s.project)));
    expect(said(back)).toHaveLength(2);
  });
});
