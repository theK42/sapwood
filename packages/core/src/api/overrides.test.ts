// Override columns through the API (DESIGN §15.2): a field's value where a condition holds,
// in a column of its own (`damage@ios`), read and written as `field@condition`, and checked.

import { describe, expect, it } from "vitest";
import { ApiError, Sapwood, type ApiErrorCode } from "./sapwood.ts";
import { holds, overrideIn, rowOverrides, type Context } from "../project/overrides.ts";
import { columnSpecs, fullLayout } from "../project/layout.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr], base: en }
  platform: { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
types:
  Weapon:
    fields:
      displayName: { type: string, varies: [locale] }
      damage: { type: int, max: 100 }
      speed: { type: int, required: true }
      weight: int
  Step:
    fields:
      label: string
      next: "ref<Step>"
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Weapons",
        layouts: { Weapon: ["displayName", "damage", "speed", "weight", "damage@ios", "damage@clientVersion>=1.4"] },
        rows: [
          ["Weapon", "sword", "Sword", 10, 3, 5, 12, ""],
          ["Weapon", "bow", "Bow", 4, 2, 1, "", 6],
        ],
      },
      {
        name: "Steps",
        rows: [
          ["Step", "s1", "Open", "s2"],
          ["Step", "s2", "Done", ""],
        ],
      },
    ],
  });

function fails(code: ApiErrorCode, fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(code);
    return (e as ApiError).message;
  }
  throw new Error(`expected ${code}`);
}

const issues = (s: Sapwood, code?: string) =>
  s.validate().issues.filter((i) => code === undefined || i.code === code).map((i) => `${i.code}: ${i.message}`);

describe("override columns", () => {
  it("bound any of several ordered dimensions, each by name", () => {
    const schema = SCHEMA.replace(`clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }`, `clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }\n  contentVersion: { ordered: true, values: ["1", "2", "3"] }`);
    const s = Sapwood.load(schema, { sheets: [{ name: "W", rows: [["Weapon", "sword", "Sword", 10, 3, 5]] }] });
    s.set("sword", { "damage@contentVersion>=2": 20, "damage@clientVersion>=1.4": 15 });
    expect(s.get("sword")).toMatchObject({ "damage@clientVersion>=1.4": 15, "damage@contentVersion>=2": 20 });
    const p = s.project;
    const e = p.project().entities.find((x) => x.id === "sword")!;
    const os = rowOverrides(p, e.at.sheet, e.at.row, e.type).filter((o) => o.field.name === "damage");
    const v = (ctx: Context) => {
      const o = overrideIn(os, ctx);
      return o === null ? "base" : o === "unsettled" ? o : o.value;
    };
    expect(v({ is: {}, at: { clientVersion: 1, contentVersion: 0 } })).toBe(15);
    expect(v({ is: {}, at: { clientVersion: 0, contentVersion: 1 } })).toBe(20);
    expect(v({ is: {}, at: { clientVersion: 0, contentVersion: 0 } })).toBe("base");
    // Both hold from client 1.4 with content 2: neither is inside the other.
    expect(v({ is: {}, at: { clientVersion: 1, contentVersion: 1 } })).toBe("unsettled");
    expect(s.validate().issues.filter((i) => i.code === "override.overlap").map((i) => i.message)).toEqual([
      "damage@contentVersion>=2 and damage@clientVersion>=1.4 both hold for clientVersion>=1.4 contentVersion>=2: add damage@clientVersion>=1.4 contentVersion>=2 to say which value it has there",
    ]);
    s.set("sword", { "damage@contentVersion>=2 clientVersion>=1.4": 25 });
    expect(s.validate().issues.filter((i) => i.code === "override.overlap")).toEqual([]);
    expect(() => s.set("sword", { "damage@>=2": 1 })).toThrow(/name the dimension it bounds, as in contentVersion>=2/);
  });

  it("are applied per variant in the export, the most specific winning", () => {
    const s = load();
    s.set("sword", { "damage@clientVersion>=1.4": 15, "damage@ios clientVersion>=1.4": 18, "damage@switch": { $formula: "=BLANK()" } });
    const files = new Map(s.export({ allowInvalid: true }).map((f) => [f.path, JSON.parse(f.parts.join(""))]));
    const sword = (v: string) => files.get(files.get(`variants/${v}.json`).packs[0].file).types.Weapon.sword;
    expect(sword("android+1.0").damage).toBe(10);
    expect(sword("ios+1.0").damage).toBe(12);
    expect(sword("android+1.4").damage).toBe(15);
    expect(sword("ios+2.0").damage).toBe(18);
    expect(sword("switch+1.0")).not.toHaveProperty("damage"); // taken away (switch from 1.4 on is unsettled: an error, hence allowInvalid)
    expect(files.get("variants/ios+1.0.json").packs[0].locales.fr.file).toMatch(/^packs\/root\.fr\.[0-9a-f]{16}\.json$/);
  });

  it("read as field@condition, apart from the field's own value", () => {
    const s = load();
    expect(s.get("sword")).toMatchObject({ damage: 10, "damage@ios": 12 });
    expect(s.get("sword")).not.toHaveProperty("damage@clientVersion>=1.4");
    expect(s.get("bow")).toMatchObject({ damage: 4, "damage@clientVersion>=1.4": 6 });
    expect(issues(s)).toEqual([]);
  });

  it("are written in one order however they're typed, for any field, with no declaration", () => {
    const err = (layout: string[]) => {
      try {
        Sapwood.load(SCHEMA, { sheets: [{ name: "W", layouts: { Weapon: layout }, rows: [] }] });
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    expect(err(["damage", "damage@clientVersion>=1.4 ios", "damage@ios clientVersion≥1.4"])).toMatch(/"damage@ios clientVersion≥1.4" appears twice/);
    expect(err(["damage", "weight@ios", "speed@clientVersion>=1.4", "displayName@ios"])).toBe("");
    expect(err(["damage", "damage@xbox"])).toMatch(/"xbox" isn't a value of any dimension/);
    expect(err(["damage", "damage@"])).toMatch(/name where it holds, as in damage@ios/);
    expect(err(["damage", "damage@fr"])).toMatch(/Only text and lists of text are translated: damage is an int/);
  });

  it("are added by a set, as the field's values are, and taken out with null", () => {
    const s = load();
    s.set("sword", { "damage@switch": 8, "speed@android": 4, "damage@clientVersion>=1.4 ios": 20 });
    expect(s.get("sword")).toMatchObject({ "damage@switch": 8, "speed@android": 4, "damage@ios clientVersion>=1.4": 20, "damage@ios": 12 });
    expect(s.get("bow")).not.toHaveProperty("damage@switch");
    s.set("sword", { "damage@switch": null });
    expect(s.get("sword")).not.toHaveProperty("damage@switch");
    s.set("sword", { "weight@ios": 3 });
    expect(s.get("sword")).toMatchObject({ weight: 5, "weight@ios": 3 });
    expect(fails("bad-value", () => s.set("sword", { "damage@ios": "lots" }))).toMatch(/damage@ios/);
    expect(fails("unknown-field", () => s.set("sword", { "nope@ios": 1 }))).toMatch(/no field nope/);
  });

  it("are checked as their field's values are", () => {
    const s = load();
    s.set("sword", { "damage@switch": 500 });
    expect(issues(s)).toEqual(["field.constraint: damage@switch: must be at most 100"]);
    s.set("sword", { "damage@switch": { $formula: '="x"' } });
    expect(issues(s)).toEqual(["field.parse: damage@switch: Expected a number, got \"x\""]);
  });

  it("take a value away only when written =BLANK(), which a required field refuses", () => {
    const s = load();
    s.set("s2", { "next@clientVersion<1.4": { $formula: "=BLANK()" } });
    expect(s.get("s2")).toMatchObject({ "next@clientVersion<1.4": { $value: null, $formula: "=BLANK()" } });
    expect(issues(s)).toEqual([]);
    s.set("sword", { "speed@switch": { $formula: "=BLANK()" } });
    expect(issues(s)).toEqual(["field.required: speed is required, but speed@switch takes it away"]);
  });

  it("check their refs as the field's are", () => {
    const s = load();
    s.set("s2", { "next@clientVersion>=1.4": "s3" });
    expect(issues(s)).toEqual([expect.stringMatching(/^ref\.\S+: .*s3/)]);
    s.create("Step", { $id: "s3", label: "Review" });
    expect(issues(s)).toEqual([]);
  });

  it("that overlap with neither inside the other are an error until one says what holds where both do", () => {
    const s = load();
    // damage@ios and damage@clientVersion>=1.4 overlap for iOS from 1.4 on.
    s.set("sword", { "damage@clientVersion>=1.4": 15 });
    expect(issues(s)).toEqual(["override.overlap: damage@ios and damage@clientVersion>=1.4 both hold for ios clientVersion>=1.4: add damage@ios clientVersion>=1.4 to say which value it has there"]);
    // The grid marks both cells, columns G and H (0-based 6 and 7).
    const sheet = [...s.project.wb.sheets.values()].find((x) => x.name === "Weapons")!.id;
    expect(s.rows(sheet, 0, 1).rows[0]!.issues!.map((i) => [i.col, i.code])).toEqual([[7, "override.overlap"], [6, "override.overlap"]]);
    s.set("sword", { "damage@ios clientVersion>=1.4": 18 });
    expect(issues(s)).toEqual([]);
    // Inside one another is no overlap: the more specific wins.
    s.set("bow", { "damage@clientVersion>=2.0": 9 });
    expect(issues(s)).toEqual([]);
  });

  it("apply in a context: the most specific that holds wins", () => {
    const s = load();
    s.set("sword", { "damage@clientVersion>=1.4": 15, "damage@ios clientVersion>=1.4": 18, "damage@clientVersion>=2.0": 30 });
    const p = s.project;
    const e = p.project().entities.find((x) => x.id === "sword")!;
    const os = rowOverrides(p, e.at.sheet, e.at.row, e.type).filter((o) => o.field.name === "damage");
    const v = (ctx: Context) => {
      const o = overrideIn(os, ctx);
      return o === null ? "base" : o === "unsettled" ? o : o.value;
    };
    expect(v({ is: { platform: "android" }, at: { clientVersion: 0 } })).toBe("base");
    expect(v({ is: { platform: "ios" }, at: { clientVersion: 0 } })).toBe(12);
    expect(v({ is: { platform: "android" }, at: { clientVersion: 1 } })).toBe(15);
    expect(v({ is: { platform: "ios" }, at: { clientVersion: 1 } })).toBe(18);
    expect(v({ is: { platform: "android" }, at: { clientVersion: 2 } })).toBe(30);
    // ios clientVersion>=1.4 and clientVersion>=2.0 overlap from 2.0 on iOS, with nothing for ios clientVersion>=2.0.
    expect(v({ is: { platform: "ios" }, at: { clientVersion: 2 } })).toBe("unsettled");
    expect(issues(s, "override.overlap")).toEqual([
      "override.overlap: damage@ios and damage@clientVersion>=2.0 both hold for ios clientVersion>=2.0: add damage@ios clientVersion>=2.0 to say which value it has there",
    ]);
    expect(holds(os[0]!.condition, { is: {} })).toBe(false);
  });

  it("show in the sheet's header, and stay when the layout is written again", () => {
    const s = load();
    s.set("bow", { "damage@switch": 3 });
    s.applySchema(SCHEMA.replace("      weight: int\n", "      weight: int\n      rarity: int\n"));
    expect(s.get("bow")).toMatchObject({ "damage@switch": 3, "damage@clientVersion>=1.4": 6 });
  });

  it("show in the form, under their field, with their issues", () => {
    const s = load();
    s.set("sword", { "damage@switch": 500, "speed@android": { $formula: "=BLANK()" } });
    s.validate(); // forms read their rows from validation
    const fields = (s.form("sword") as { fields: { name: string; overrides?: { condition: string; value?: unknown; formula: string | null; issues: { message: string }[] }[] }[] }).fields;
    const of = (name: string) => fields.find((f) => f.name === name)!.overrides;
    expect(of("damage")!.map((o) => [o.condition, o.value, o.formula, o.issues.map((i) => i.message)])).toEqual([
      ["ios", 12, null, []],
      ["switch", 500, null, ["damage@switch: must be at most 100"]],
    ]);
    expect(of("speed")).toMatchObject([{ condition: "android", formula: "=BLANK()", issues: [{ message: "speed is required, but speed@android takes it away" }] }]);
    expect(of("weight")).toBeUndefined();
    expect(of("displayName")).toBeUndefined();
  });

  it("are added from the sheet, beside their field, blank, and refused twice", () => {
    const s = load();
    s.editSheet("Weapons", { kind: "addColumn", type: "Weapon", spec: "weight@clientVersion<2.0" });
    expect(header(s, "Weapons", "Weapon")).toEqual(["displayName", "damage", "speed", "weight", "weight@clientVersion<2.0", "damage@ios", "damage@clientVersion>=1.4"]);
    expect(s.get("sword")).not.toHaveProperty("weight@clientVersion<2.0");
    expect(fails("bad-value", () => s.editSheet("Weapons", { kind: "addColumn", type: "Weapon", spec: "weight@clientVersion<2.0" }))).toMatch(/has that column already/);
    expect(fails("bad-value", () => s.editSheet("Weapons", { kind: "addColumn", type: "Weapon", spec: "weight@xbox" }))).toMatch(/"xbox" isn't a value/);
    s.editSheet("Weapons", { kind: "addColumn", type: "Weapon", spec: "displayName@fr" });
    expect(header(s, "Weapons", "Weapon").slice(0, 2)).toEqual(["displayName", "displayName@fr"]);
    s.undo();
    expect(header(s, "Weapons", "Weapon")).not.toContain("displayName@fr");
  });

  it("are made on each sheet of the type when the schema declares a dimension, and once only", () => {
    const s = load();
    const declared = SCHEMA.replace("speed: { type: int, required: true }", "speed: { type: int, required: true, varies: [platform] }");
    expect(s.previewSchema(declared).changes).toContain("columns added for speed@ios, speed@android, speed@switch");
    expect(s.previewSchema(declared, { issues: false }).changes).toContain("columns added for speed@ios, speed@android, speed@switch");
    s.applySchema(declared);
    expect(header(s, "Weapons", "Weapon")).toEqual(["displayName", "damage", "speed", "speed@ios", "speed@android", "speed@switch", "weight", "damage@ios", "damage@clientVersion>=1.4"]);
    expect(s.get("sword")).toMatchObject({ speed: 3, weight: 5, "damage@ios": 12 });
    // Taken out by hand, it stays out; a new value gets its column.
    const at = header(s, "Weapons", "Weapon").indexOf("speed@switch") + 2;
    s.editSheet("Weapons", { kind: "remove", axis: "col", from: at, count: 1 });
    const more = s.schemaYaml().replace("[ios, android, switch]", "[ios, android, switch, web]");
    s.applySchema(more);
    expect(header(s, "Weapons", "Weapon").filter((x) => x.startsWith("speed"))).toEqual(["speed", "speed@ios", "speed@android", "speed@web"]);
    // The other sheet's rows keep their columns.
    expect(s.get("s1")).toMatchObject({ label: "Open", next: "s2" });
  });

  it("are made on a sheet a type's first rows come onto, however they come", () => {
    const s = load();
    s.applySchema(SCHEMA.replace("speed: { type: int, required: true }", "speed: { type: int, required: true, varies: [platform] }"));
    const declared = ["displayName", "displayName@fr", "damage", "speed", "speed@ios", "speed@android", "speed@switch", "weight"];
    // Created through the API onto a new sheet.
    s.createSheet("More");
    s.create("Weapon", { $id: "axe", displayName: "Axe", "displayName@fr": "Hache", damage: 7, speed: 2, "speed@ios": 3 }, { sheet: "More" });
    expect(header(s, "More", "Weapon")).toEqual(declared);
    expect(s.get("axe")).toMatchObject({ damage: 7, speed: 2, "speed@ios": 3 });
    // Typed into an empty sheet's column A: one change, taken back by one undo.
    s.createSheet("Typed");
    s.editSheet("Typed", { kind: "cells", cells: [{ row: 0, col: 0, input: "Weapon" }, { row: 0, col: 1, input: "club" }, { row: 0, col: 2, input: "Club" }] });
    expect(header(s, "Typed", "Weapon")).toEqual(declared);
    // Its columns have moved over for displayName@fr: damage is E now.
    s.editSheet("Typed", { kind: "cells", cells: [{ row: 0, col: 4, input: "9" }, { row: 0, col: 5, input: "1" }] });
    expect(s.get("club")).toMatchObject({ displayName: "Club", damage: 9, speed: 1 });
    s.undo();
    s.undo();
    expect(header(s, "Typed", "Weapon")).toEqual([]);
    expect(s.project.doc.sheets.get([...s.project.wb.sheets.values()].find((x) => x.name === "Typed")!.id)!.layouts.size).toBe(0);
    // Moved to another pack, onto a sheet of its own there, with its overrides.
    s.createPack("dlc");
    s.moveEntities(["axe"], "dlc");
    const moved = s.get("axe") as { $sheet: string };
    expect(moved).toMatchObject({ $pack: "dlc", speed: 2, "speed@ios": 3, "displayName@fr": "Hache" });
    expect(moved).not.toHaveProperty("$stale");
    expect(header(s, moved.$sheet, "Weapon")).toEqual(declared);
    // A sheet the type has a layout on keeps it: what was taken out stays out.
    s.create("Weapon", { $id: "mace", displayName: "Mace", damage: 6, speed: 2 }, { sheet: "Weapons" });
    expect(header(s, "Weapons", "Weapon").filter((x) => x.startsWith("displayName"))).toEqual(["displayName"]);
  });

  it("are made for a new field the sheet has no column for yet", () => {
    const s = load();
    s.applySchema(SCHEMA.replace('next: "ref<Step>"', 'next: "ref<Step>"\n      tier: { type: int, varies: [platform] }'));
    expect(header(s, "Steps", "Step")).toEqual(["label", "next", "tier", "tier@ios", "tier@android", "tier@switch"]);
    s.set("s1", { tier: 2, "tier@ios": 3 });
    expect(s.get("s1")).toMatchObject({ label: "Open", next: "s2", tier: 2, "tier@ios": 3 });
  });
});

/** A sheet's header for a type, in column order from C. */
function header(s: Sapwood, sheet: string, type: string): string[] {
  const p = s.project;
  const id = [...p.wb.sheets.values()].find((x) => x.name === sheet)!.id;
  const specs = columnSpecs(p.schema, p.schema.types.get(type)!, fullLayout(p.schema, p.doc.sheets.get(id)!, type));
  return p.wb.sheet(id).cols.liveIds().slice(2).map((c) => specs.get(c) ?? "");
}
