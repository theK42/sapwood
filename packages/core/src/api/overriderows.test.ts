// Override rows through the API (DESIGN §15.3): rows whose ID is an entity's ID, @, and a
// condition (`s3@clientVersion>=1.4`) are layers of that entity, not entities of their own.

import { describe, expect, it } from "vitest";
import { Sapwood } from "./sapwood.ts";
import { sheetRows } from "./view.ts";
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
  ["Step", "s3@clientVersion>=1.4", "", "s4", ""],
  ["Step", "s4@clientVersion>=1.4", "Review", "", 4],
];

const issues = (s: Sapwood, code?: string) =>
  s.validate().issues.filter((i) => code === undefined || i.code === code).map((i) => `${i.code}: ${i.message}`);

describe("override rows", () => {
  it("are layers of their entity: read as its overrides, not entities of their own", () => {
    const s = load(base);
    expect(issues(s)).toEqual([]);
    expect(s.get("s3")).toMatchObject({ $id: "s3", label: "Done", cost: 3, "next@clientVersion>=1.4": "s4" });
    expect(s.get("s3")).not.toHaveProperty("$where");
    expect(s.get("s4")).toMatchObject({ $id: "s4", label: "Review", $where: ["clientVersion>=1.4"] });
    expect(s.query("Step").map((e) => e.$id)).toEqual(["s1", "s2", "s3", "s4"]);
  });

  it("are checked: values, the condition, duplicates, and refs to them", () => {
    const s = load([
      ...base,
      ["Step", "s1@ios", "", "", 500],
      ["Step", "s2@nowhere", "", "", ""],
      ["Step", "s3@clientVersion>=1.4", "", "s1", ""],
      ["Step", "s5", "Five", "s3@clientVersion>=1.4", 5],
    ]);
    expect(issues(s).sort()).toEqual([
      'id.condition: s2@nowhere: "nowhere" isn\'t a value of any dimension: try ios, android, switch',
      'id.duplicate: ID "s3@clientVersion>=1.4" is also used by Step on Steps',
      'id.duplicate: ID "s3@clientVersion>=1.4" is also used by Step on Steps',
      "ref.condition: next: refer to an entity by its plain ID, s3, not one of its override rows",
      "field.constraint: cost: must be at most 100",
    ].sort());
  });

  it("clash with each other, and with override columns, as override columns do", () => {
    const s = load([
      ...base.slice(0, 3),
      ["Step", "s3@ios", "", "s1", ""],
      ["Step", "s3@clientVersion>=1.4", "", "s2", ""],
    ]);
    expect(issues(s, "override.overlap")).toHaveLength(2); // marked on both rows
    expect(issues(s, "override.overlap")[0]).toContain("both hold for ios clientVersion>=1.4: add next@ios clientVersion>=1.4");
    s.set("s3", { "next@ios clientVersion>=1.4": "s1" });
    expect(issues(s)).toEqual([]);
  });

  it("take what's written for their condition, and ignore a missing required value", () => {
    const s = load(base);
    s.set("s3", { "cost@clientVersion>=1.4": 9, "next@ios": "s1" });
    expect(row(s, 4)).toEqual(["Step", "s3@clientVersion>=1.4", null, "s4", null, 9]); // into the row (next@ios's column came before cost)
    expect(s.get("s3")).toMatchObject({ "cost@clientVersion>=1.4": 9, "next@ios": "s1", "next@clientVersion>=1.4": "s4" });
    s.set("s3", { "cost@clientVersion>=1.4": null });
    expect(s.get("s3")).not.toHaveProperty("cost@clientVersion>=1.4");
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
    expect(row(s, 4)[1]).toBe("done@clientVersion>=1.4");
    expect(s.get("s2").next).toBe("done");
    expect(s.get("done")).toMatchObject({ "next@clientVersion>=1.4": "s4" });

    s.createPack("dlc");
    s.moveEntities(["done"], "dlc");
    expect(s.get("done")).toMatchObject({ $pack: "dlc", label: "Done", "next@clientVersion>=1.4": "s4" });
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
    const f = formAt(p, sheet.id, sheet.rows.idAt(4))!; // s3@clientVersion>=1.4's row
    expect(f).toMatchObject({ id: "s3", rowPos: 2 });
    expect(f.fields.find((x) => x.name === "next")!.overrides).toMatchObject([{ condition: "clientVersion>=1.4", value: "s4", rowPos: 3 }]);
    expect(f).not.toHaveProperty("where");
    expect(formAt(p, sheet.id, sheet.rows.idAt(5))).toMatchObject({ id: "s4", rowPos: 4, where: ["clientVersion>=1.4"] });
  });

  it("are listed once on the entity page, with their rows' issues", () => {
    const s = load([...base, ["Step", "s3@ios", "", "", 500]]);
    s.validate();
    const list = s.entityList("Step") as { total: number; items: { id: string | null; rowPos: number; errors: number }[] };
    expect(list.total).toBe(4);
    expect(list.items.map((x) => [x.id, x.rowPos, x.errors])).toEqual([["s1", 0, 0], ["s2", 1, 0], ["s3", 2, 1], ["s4", 4, 0]]);
  });

  it("are exported per variant, as their entity where each holds", () => {
    const s = load([...base, ["Step", "s1@switch", "", "", 9]]);
    const files = new Map(exportJson(s.project).map((f) => [f.path, JSON.parse(f.parts.join(""))]));
    const manifest = files.get("manifest.json");
    expect(manifest.dimensions).toEqual([{ name: "platform", values: ["ios", "android", "switch"] }, { name: "clientVersion", values: ["1.0", "1.4", "2.0"], ordered: true }]);
    expect(manifest.variants.map((x: { name: string }) => x.name)).toEqual(["ios+1.0", "ios+1.4", "ios+2.0", "android+1.0", "android+1.4", "android+2.0", "switch+1.0", "switch+1.4", "switch+2.0"]);
    expect(manifest.variants[1]).toMatchObject({ values: { platform: "ios", clientVersion: "1.4" }, file: "variants/ios+1.4.json" });
    const steps = (variant: string) => {
      const vm = files.get(`variants/${variant}.json`);
      expect(vm.variant).toEqual(manifest.variants.find((x: { name: string }) => x.name === variant).values);
      return files.get(vm.packs[0].file).types.Step;
    };
    // Before 1.4: s3 ends it, and s4 doesn't exist.
    expect(steps("ios+1.0")).toEqual({ s1: { label: "Open", next: { type: "Step", id: "s2" }, cost: 1 }, s2: { label: "Fill", next: { type: "Step", id: "s3" }, cost: 2 }, s3: { label: "Done", cost: 3 } });
    // From 1.4: s3 goes on to s4, its override row filling in only next.
    expect(steps("android+2.0")).toMatchObject({ s3: { label: "Done", next: { type: "Step", id: "s4" }, cost: 3 }, s4: { label: "Review", cost: 4 } });
    expect(steps("switch+1.0").s1.cost).toBe(9);
    // Files are named by their hash, and variants that see the pack the same share one: 1.0, 1.4+, and switch's two.
    const packFiles = [...files.keys()].filter((p) => p.startsWith("packs/"));
    expect(packFiles).toHaveLength(4);
    for (const p of packFiles) expect(p).toMatch(/^packs\/root\.[0-9a-f]{16}\.json$/);
    expect(files.get("variants/ios+1.4.json").packs[0].file).toBe(files.get("variants/android+2.0.json").packs[0].file);
    expect([...files.keys()].join(" ")).not.toContain("@");
  });

  it("are checked the same kept, after edits, and restored from saved checks", () => {
    const s = load(base);
    const said = (p: Project) => validate(p).issues.map((i) => `${i.code} ${i.message} ${JSON.stringify(i.at ?? null)}`).sort();
    const fresh = (p: Project) => Project.fromDoc(cloneDoc(p.doc));
    said(s.project);
    s.set("s3", { "next@ios": "s1" }); // a column, overlapping the clientVersion>=1.4 row
    expect(said(s.project)).toHaveLength(2);
    expect(said(s.project)).toEqual(said(fresh(s.project)));
    s.set("s3", { "next@ios clientVersion>=1.4": "s4" });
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

describe("setting $where", () => {
  const ids = (s: Sapwood) => [1, 2, 3, 4, 5, 6].map((n) => row(s, n)[1] ?? null).filter((x) => x !== null);

  it("narrows an entity: its main row, and its other rows to fit", () => {
    const s = load(base);
    s.set("s3", { $where: "clientVersion<2.0" });
    expect(ids(s)).toEqual(["s1", "s2", "s3@clientVersion<2.0", "s3@clientVersion>=1.4 clientVersion<2.0", "s4@clientVersion>=1.4"]);
    expect(s.get("s3")).toMatchObject({ $where: ["clientVersion<2.0"], label: "Done", "next@clientVersion>=1.4 clientVersion<2.0": "s4" });
    s.set("s3", { $where: "ios clientVersion<2.0" });
    expect(ids(s)).toEqual(["s1", "s2", "s3@ios clientVersion<2.0", "s3@ios clientVersion>=1.4 clientVersion<2.0", "s4@clientVersion>=1.4"]);
    // s2 still goes on to s3 everywhere.
    expect(issues(s)).toEqual(['ref.where: next: "s3" exists only for ios clientVersion<2.0, so it\'s missing for ios clientVersion>=2.0: override next there, or make s3 exist there too']);
  });

  it("widens one back to everywhere, and leaves its other rows", () => {
    const s = load(base);
    s.set("s4", { $where: null });
    expect(ids(s)).toEqual(["s1", "s2", "s3", "s3@clientVersion>=1.4", "s4"]);
    expect(s.get("s4")).not.toHaveProperty("$where");
    s.set("s4", { $where: "clientVersion>=2.0" });
    s.set("s4", { $where: "" });
    expect(row(s, 5)[1]).toBe("s4");
  });

  it("is unchanged when what a get says is set back, whatever the rows say", () => {
    const s = load([...base, ["Step", "s5@ios", "Five", "", 5], ["Step", "s5@clientVersion>=1.4", "", "", 6], ["Step", "s5@ios clientVersion>=1.4", "", "", 7]]);
    const before = s.project.changes;
    expect(s.get("s5")).toMatchObject({ $where: ["ios", "clientVersion>=1.4"] });
    s.set("s5", { $where: s.get("s5").$where! });
    s.set("s4", { $where: s.get("s4").$where! });
    s.set("s3", { $where: null });
    expect(s.project.changes).toBe(before);
  });

  it("refuses what would lose or muddle a row, and what isn't one condition", () => {
    const s = load([...base, ["Step", "s3@android", "", "", 8]]);
    const bad = (id: string, v: unknown) => expect(() => s.set(id, { $where: v as never })).toThrow();
    bad("s3", "ios"); // s3@android would never hold
    bad("s3", "clientVersion>=1.4"); // s3@clientVersion>=1.4 would hold wherever s3 does
    bad("s3", ["ios", "clientVersion>=1.4"]);
    bad("s3", "nowhere");
    bad("s3", 4);
    expect(() => s.set("s3", { $where: "ios" })).toThrow(/s3@android would never hold/);
    expect(ids(s)).toEqual(["s1", "s2", "s3", "s3@clientVersion>=1.4", "s4@clientVersion>=1.4", "s3@android"]);
  });

  it("makes an entity that exists only somewhere, and IDs have no @", () => {
    const s = load(base);
    s.create("Step", { $id: "s9", $where: "switch clientVersion>=1.4", label: "Nine" });
    expect(row(s, 6)[1]).toBe("s9@switch clientVersion>=1.4");
    expect(s.get("s9")).toMatchObject({ label: "Nine", $where: ["switch clientVersion>=1.4"] });
    expect(() => s.create("Step", { $id: "s8@ios", label: "Eight" })).toThrow(/has no @/);
    expect(() => s.set("s9", { $id: "s9@ios" })).toThrow(/has no @/);
    s.set("s9", { $id: "nine", $where: "switch" });
    expect(row(s, 6)[1]).toBe("nine@switch");
    s.undo();
    expect(row(s, 6)[1]).toBe("s9@switch clientVersion>=1.4");
  });

  it("needs dimensions", () => {
    const s = Sapwood.load("types:\n  T:\n    fields:\n      n: int\n", { sheets: [{ name: "T", rows: [["T", "a", 1]] as never }] });
    expect(() => s.set("a", { $where: "ios" })).toThrow(/no dimensions/);
    s.set("a", { $where: null });
  });
});

describe("a ref to an entity that exists only somewhere", () => {
  const said = (p: Project) => validate(p).issues.map((i) => `${i.code} ${i.message} ${JSON.stringify(i.at ?? null)}`).sort();
  const fresh = (p: Project) => Project.fromDoc(cloneDoc(p.doc));
  const same = (s: Sapwood) => {
    const now = said(s.project);
    expect(now).toEqual(said(fresh(s.project)));
    const back = fresh(s.project);
    restoreChecks(back, (sheet) => savedChecks(s.project, sheet));
    expect(said(back)).toEqual(now);
    return now;
  };

  it("is fine where the ref holds only where it exists", () => {
    const s = load(base); // s3@clientVersion>=1.4 → s4, which exists from 1.4 on
    expect(issues(s)).toEqual([]);
  });

  it("is an error where the ref holds where it doesn't exist, until overridden there", () => {
    const s = load(base);
    s.set("s1", { next: "s4" });
    expect(issues(s, "ref.where")).toEqual(['ref.where: next: "s4" exists only for clientVersion>=1.4, so it\'s missing for clientVersion<1.4: override next there, or make s4 exist there too']);
    expect(same(s)).toHaveLength(1);
    s.set("s1", { "next@clientVersion<1.4": "s2" }); // a column
    expect(same(s)).toEqual([]);
  });

  it("is overridden by an override row as well", () => {
    const s = load([...base.slice(0, 1).map((r) => ["Step", "s1", "Open", "s4", 1]), ...base.slice(1), ["Step", "s1@clientVersion<1.4", "", "s2", ""]]);
    expect(issues(s)).toEqual([]);
    s.set("s1", { "next@clientVersion<1.4": null });
    expect(issues(s, "ref.where")).toHaveLength(1);
    expect(same(s)).toHaveLength(1);
  });

  it("counts rows that together cover where it's needed", () => {
    const s = load([
      ...base,
      ["Step", "s6@ios", "Six", "", ""],
      ["Step", "s6@android", "Six", "", ""],
      ["Step", "s1@clientVersion>=2.0", "", "s6", ""],
    ]);
    expect(issues(s, "ref.where")).toEqual(['ref.where: next: "s6" exists only for ios or android, so it\'s missing for switch clientVersion>=2.0: override next there, or make s6 exist there too']);
  });

  it("is checked again as either side's rows change", () => {
    const s = load(base);
    s.set("s4", { $where: "clientVersion>=2.0" });
    expect(same(s)).toEqual([expect.stringContaining('ref.where next: "s4" exists only for clientVersion>=2.0, so it\'s missing for clientVersion>=1.4 clientVersion<2.0')]);
    s.set("s4", { $where: null });
    expect(same(s)).toEqual([]);
    s.set("s4", { $where: "ios" });
    expect(same(s)).toHaveLength(1);
    s.set("s3", { $where: "ios" }); // s3@clientVersion>=1.4 becomes s3@ios clientVersion>=1.4, and s2 → s3 misses it elsewhere
    expect(same(s)).toEqual([expect.stringContaining('ref.where next: "s3" exists only for ios, so it\'s missing for android')]);
    s.set("s2", { "next@android": "s1", "next@switch": "s1" });
    expect(same(s)).toEqual([]);
  });
});

describe("the grid's new-in mark", () => {
  it("is on the main row of an entity with no plain row, with where it exists", () => {
    const s = load([...base, ["Step", "s33@clientVersion>=1.4", "", "s1", ""], ["Step", "s6@ios", "Six", "", ""], ["Step", "s6@android", "Six", "", ""], ["Step", "s6@ios clientVersion>=1.4", "", "", 9]]);
    const sheet = [...s.project.wb.sheets.values()].find((x) => x.name === "Steps")!;
    const marks = () => (s.validate(), sheetRows(s.project, sheet.id, 0, 20)).rows.map((r) => r.newIn ?? null);
    expect(marks()).toEqual([null, null, null, null, ["clientVersion>=1.4"], ["clientVersion>=1.4"], ["ios", "android"], null, null]);
    s.set("s4", { $where: null });
    expect(marks()[4]).toBeNull();
  });
});

describe("search and suggestions", () => {
  it("list an entity with no plain row once, by its main row", () => {
    const s = load([...base, ["Step", "s6@ios", "Six", "", ""], ["Step", "s6@android", "Six", "", ""]]);
    const sheet = [...s.project.wb.sheets.values()][0]!;
    const search = (q: string) => ("hits" in (s.validate(), s.search(q)) ? (s.search(q) as { hits: { kind: string }[] }).hits : []).filter((h) => h.kind === "entity") as unknown as { id: string; rowPos: number }[];
    expect(search("s").map((h) => [h.id, h.rowPos])).toEqual([["s1", 0], ["s2", 1], ["s3", 2], ["s4", 4], ["s6", 5]]);
    const suggest = (p: string) => (s.idSuggestions({ targets: ["Step"], from: sheet.pack }, p) as { items: { id: string }[] }).items.map((x) => x.id);
    expect(suggest("")).toEqual(["s1", "s2", "s3", "s4", "s6"]);
    expect(suggest("S")).toEqual(["s1", "s2", "s3", "s4", "s6"]);
    s.project.apply([{ kind: "delete", sheet: sheet.id, axis: "row", ids: [sheet.rows.idAt(6)] }]); // s6@ios: its other row stands for it now
    expect(search("s6").map((h) => [h.id, h.rowPos])).toEqual([["s6", 5]]);
    expect(suggest("s6")).toEqual([]);
    expect(suggest("S6")).toEqual(["s6"]);
  });

  it("suggest an entity on a sheet with only override rows of its type", () => {
    const s = load([["Step", "s6@ios", "Six", "", ""], ["Step", "s6@android", "Six", "", ""]]);
    s.validate();
    const from = [...s.project.wb.sheets.values()][0]!.pack;
    for (const p of ["", "s"]) expect((s.idSuggestions({ targets: ["Step"], from }, p) as { items: { id: string }[] }).items.map((x) => x.id)).toEqual(["s6"]);
  });
});
