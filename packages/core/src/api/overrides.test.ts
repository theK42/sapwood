// Override columns through the API (DESIGN §15.2): a field's value where a condition holds,
// in a column of its own (`damage@ios`), read and written as `field@condition`, and checked.

import { describe, expect, it } from "vitest";
import { ApiError, Sapwood, type ApiErrorCode } from "./sapwood.ts";
import { holds, overrideIn, rowOverrides, type Context } from "../project/overrides.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr], base: en }
  platform: { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
types:
  Weapon:
    fields:
      displayName: { type: string, varies: [locale] }
      damage: { type: int, varies: [platform, clientVersion], max: 100 }
      speed: { type: int, varies: [platform], required: true }
      weight: int
  Step:
    fields:
      label: string
      next: { type: "ref<Step>", varies: [clientVersion] }
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Weapons",
        layouts: { Weapon: ["displayName", "damage", "speed", "weight", "damage@ios", "damage@>=1.4"] },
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
  it("read as field@condition, apart from the field's own value", () => {
    const s = load();
    expect(s.get("sword")).toMatchObject({ damage: 10, "damage@ios": 12 });
    expect(s.get("sword")).not.toHaveProperty("damage@>=1.4");
    expect(s.get("bow")).toMatchObject({ damage: 4, "damage@>=1.4": 6 });
    expect(issues(s)).toEqual([]);
  });

  it("are written in one order however they're typed, and refused where the field doesn't vary so", () => {
    const err = (layout: string[]) => {
      try {
        Sapwood.load(SCHEMA, { sheets: [{ name: "W", layouts: { Weapon: layout }, rows: [] }] });
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    expect(err(["damage", "damage@>=1.4 ios", "damage@ios ≥1.4"])).toMatch(/"damage@ios ≥1.4" appears twice/);
    expect(err(["damage", "weight@ios"])).toMatch(/weight@ios: "weight" doesn't vary: add varies/);
    expect(err(["damage", "speed@>=1.4"])).toMatch(/speed@>=1.4: speed doesn't vary by clientVersion: it varies by platform/);
    expect(err(["damage", "damage@xbox"])).toMatch(/"xbox" isn't a value of any dimension/);
    expect(err(["damage", "damage@"])).toMatch(/name where it holds, as in damage@ios/);
    expect(err(["damage", "displayName@ios"])).toMatch(/"displayName" doesn't vary/);
    expect(err(["damage", "damage@fr"])).toMatch(/"damage" isn't localized/);
  });

  it("are added by a set, as the field's values are, and taken out with null", () => {
    const s = load();
    s.set("sword", { "damage@switch": 8, "speed@android": 4, "damage@>=1.4 ios": 20 });
    expect(s.get("sword")).toMatchObject({ "damage@switch": 8, "speed@android": 4, "damage@ios >=1.4": 20, "damage@ios": 12 });
    expect(s.get("bow")).not.toHaveProperty("damage@switch");
    s.set("sword", { "damage@switch": null });
    expect(s.get("sword")).not.toHaveProperty("damage@switch");
    expect(fails("bad-value", () => s.set("sword", { "weight@ios": 3 }))).toMatch(/weight@ios: "weight" doesn't vary/);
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
    s.set("s2", { "next@<1.4": { $formula: "=BLANK()" } });
    expect(s.get("s2")).toMatchObject({ "next@<1.4": { $value: null, $formula: "=BLANK()" } });
    expect(issues(s)).toEqual([]);
    s.set("sword", { "speed@switch": { $formula: "=BLANK()" } });
    expect(issues(s)).toEqual(["field.required: speed is required, but speed@switch takes it away"]);
  });

  it("check their refs as the field's are", () => {
    const s = load();
    s.set("s2", { "next@>=1.4": "s3" });
    expect(issues(s)).toEqual([expect.stringMatching(/^ref\.\S+: .*s3/)]);
    s.create("Step", { $id: "s3", label: "Review" });
    expect(issues(s)).toEqual([]);
  });

  it("that overlap with neither inside the other are an error until one says what holds where both do", () => {
    const s = load();
    // damage@ios and damage@>=1.4 overlap for iOS from 1.4 on.
    s.set("sword", { "damage@>=1.4": 15 });
    expect(issues(s)).toEqual(["override.overlap: damage@ios and damage@>=1.4 both hold for ios >=1.4: add damage@ios >=1.4 to say which value it has there"]);
    s.set("sword", { "damage@ios >=1.4": 18 });
    expect(issues(s)).toEqual([]);
    // Inside one another is no overlap: the more specific wins.
    s.set("bow", { "damage@>=2.0": 9 });
    expect(issues(s)).toEqual([]);
  });

  it("apply in a context: the most specific that holds wins", () => {
    const s = load();
    s.set("sword", { "damage@>=1.4": 15, "damage@ios >=1.4": 18, "damage@>=2.0": 30 });
    const p = s.project;
    const e = p.project().entities.find((x) => x.id === "sword")!;
    const os = rowOverrides(p, e.at.sheet, e.at.row, e.type).filter((o) => o.field.name === "damage");
    const v = (ctx: Context) => {
      const o = overrideIn(os, ctx);
      return o === null ? "base" : o === "unsettled" ? o : o.value;
    };
    expect(v({ is: { platform: "android" }, version: 0 })).toBe("base");
    expect(v({ is: { platform: "ios" }, version: 0 })).toBe(12);
    expect(v({ is: { platform: "android" }, version: 1 })).toBe(15);
    expect(v({ is: { platform: "ios" }, version: 1 })).toBe(18);
    expect(v({ is: { platform: "android" }, version: 2 })).toBe(30);
    // ios >=1.4 and >=2.0 overlap from 2.0 on iOS, with nothing for ios >=2.0.
    expect(v({ is: { platform: "ios" }, version: 2 })).toBe("unsettled");
    expect(issues(s, "override.overlap")).toEqual([
      "override.overlap: damage@ios and damage@>=2.0 both hold for ios >=2.0: add damage@ios >=2.0 to say which value it has there",
    ]);
    expect(holds(os[0]!.condition, { is: {} })).toBe(false);
  });

  it("show in the sheet's header, and stay when the layout is written again", () => {
    const s = load();
    s.set("bow", { "damage@switch": 3 });
    s.applySchema(SCHEMA.replace("      weight: int\n", "      weight: int\n      rarity: int\n"));
    expect(s.get("bow")).toMatchObject({ "damage@switch": 3, "damage@>=1.4": 6 });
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
});
