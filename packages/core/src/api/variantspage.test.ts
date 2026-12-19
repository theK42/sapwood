// The variants page (DESIGN §15.8): values' states, what depends on each, adding and deprecating.

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr, de], base: en }
  platform: { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
types:
  Step:
    fields:
      label: { type: string, varies: [locale] }
      cost: int
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Steps",
        layouts: { Step: ["label", "cost", "label@fr", "cost@switch", "cost@clientVersion>=1.4"] },
        rows: [
          ["Step", "s1", "Open", 1, "Ouvrir", 9, ""],
          ["Step", "s2", "Done", 2, "", "", 5],
          ["Step", "s3@switch", "Switch only", 3, "", "", ""],
          ["Step", "s4@clientVersion<1.4", "Old", 4, "Vieux", "", ""],
        ],
      },
    ],
  });

const err = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("the variants page", () => {
  it("lists each dimension's values, with what depends on each", () => {
    const v = load().variants({ today: "2026-12-12" });
    expect(v.variants).toBe(9);
    expect(v.files).toEqual([{ pack: "root", files: 4 }]); // switch or not, before 1.4 or from it
    const dim = (n: string) => v.dimensions.find((d) => d.name === n)!;
    expect(dim("locale")).toMatchObject({ base: "en", retired: [] });
    expect(dim("locale").values.map((x) => [x.value, x.translations])).toEqual([
      ["en", undefined],
      ["fr", { done: 2, stale: 0, missing: 2 }],
      ["de", { done: 0, stale: 0, missing: 4 }],
    ]);
    expect(dim("platform").values.map((x) => [x.value, x.state, x.overrides, x.onlyHere])).toEqual([
      ["ios", "active", 0, 0],
      ["android", "active", 0, 0],
      ["switch", "active", 2, 1], // s1's cost@switch, s3's row; s3 exists only there
    ]);
    expect(dim("clientVersion").values.map((x) => [x.value, x.overrides, x.onlyHere])).toEqual([
      ["1.0", 0, 1], // s4 exists only before 1.4
      ["1.4", 2, 0], // s2's cost@clientVersion>=1.4, s4's <1.4
      ["2.0", 0, 0],
    ]);
  });

  it("deprecates a value, with a date to retire it after, and makes it active again", () => {
    const s = load();
    s.setVariantState("clientVersion", "1.0", "deprecated", { retireAfter: "2027-03-01" });
    expect(s.schemaYaml()).toContain('deprecated: { "1.0": { retireAfter: "2027-03-01" } }');
    const value = (today: string) => s.variants({ today }).dimensions.find((d) => d.name === "clientVersion")!.values[0]!;
    expect(value("2026-12-12")).toMatchObject({ state: "deprecated", retireAfter: "2027-03-01" });
    expect(value("2026-12-12").due).toBeUndefined();
    expect(value("2027-03-02").due).toBe(true);
    // Still exported, marked: deprecated values ship.
    expect(s.variants().variants).toBe(9);
    const files = s.export({ allowInvalid: true });
    const manifest = JSON.parse(files.find((f) => f.path === "manifest.json")!.parts.join(""));
    expect(manifest.dimensions[1]).toEqual({ name: "clientVersion", values: ["1.0", "1.4", "2.0"], ordered: true, deprecated: ["1.0"] });
    expect(manifest.variants.filter((x: { deprecated?: true }) => x.deprecated).map((x: { name: string }) => x.name)).toEqual(["ios+1.0", "android+1.0", "switch+1.0"]);
    expect(JSON.parse(files.find((f) => f.path === "variants/ios+1.0.json")!.parts.join("")).deprecated).toBe(true);
    // An override holding only there is warned of; s4 exists only before 1.4.
    expect(s.validate().issues.filter((i) => i.code === "variant.deprecated").map((i) => i.message)).toEqual([
      "s4@clientVersion<1.4 holds only for clientVersion 1.0, which is deprecated: it goes when that's retired",
    ]);
    s.apply([{ op: "setVariantState", dimension: "platform", value: "switch", state: "deprecated" }]);
    expect(s.validate().issues.filter((i) => i.code === "variant.deprecated").map((i) => i.message)).toEqual([
      "cost@switch holds only for switch, which is deprecated: it goes when that's retired",
      "s3@switch holds only for switch, which is deprecated: it goes when that's retired",
      "s4@clientVersion<1.4 holds only for clientVersion 1.0, which is deprecated: it goes when that's retired",
    ]);
    s.setVariantState("clientVersion", "1.0", "active");
    s.setVariantState("platform", "switch", "active");
    expect(s.schemaYaml()).not.toContain("deprecated");
    expect(err(() => s.setVariantState("locale", "en", "deprecated"))).toMatch(/en is the base locale/);
    expect(err(() => s.setVariantState("platform", "xbox", "deprecated"))).toBe("platform has no value xbox");
    expect(err(() => s.setVariantState("clientVersion", "1.0", "deprecated", { retireAfter: "soon" }))).toMatch(/isn't a date/);
  });

  it("adds values: a client version goes last", () => {
    const s = load();
    s.apply([{ op: "addVariantValue", dimension: "clientVersion", value: "2.1" }]);
    s.addVariantValue("platform", "xbox");
    s.addVariantValue("locale", "ja");
    const v = s.variants();
    expect(v.dimensions.map((d) => d.values.map((x) => x.value))).toEqual([["en", "fr", "de", "ja"], ["ios", "android", "switch", "xbox"], ["1.0", "1.4", "2.0", "2.1"]]);
    expect(v.variants).toBe(16);
    // cost@clientVersion>=1.4 already covers 2.1.
    expect(s.get("s2", { variant: "ios,2.1" }).cost).toBe(5);
    expect(err(() => s.addVariantValue("platform", "ios"))).toBe("platform has ios already");
    expect(err(() => s.addVariantValue("store", "x"))).toBe("The schema has no store dimension: it has locale, platform, clientVersion");
    expect(err(() => s.addVariantValue("platform", "fr"))).toMatch(/"fr" is a locale too/);
  });

  it("refuses retired values in conditions, and lists them", () => {
    const s = Sapwood.load(SCHEMA.replace(`values: ["1.0", "1.4", "2.0"]`, `values: ["1.4", "2.0"], retired: ["1.0"]`), { sheets: [{ name: "Steps", rows: [["Step", "s1", "Open", 1]] }] });
    expect(s.variants().dimensions.find((d) => d.name === "clientVersion")!.retired).toEqual(["1.0"]);
    expect(err(() => s.set("s1", { "cost@clientVersion>=1.0": 3 }))).toMatch(/clientVersion 1.0 is retired: it's no longer shipped/);
  });
});

describe("retiring a value", () => {
  const RETIRE = SCHEMA.replace(`values: [ios, android, switch]`, `values: [ios, android, switch], deprecated: { switch: {} }`);
  const load2 = () =>
    Sapwood.load(RETIRE, {
      sheets: [
        {
          name: "Steps",
          layouts: { Step: ["label", "cost", "label@fr", "cost@switch", "cost@clientVersion>=1.4", "cost@ios clientVersion>=1.4", "cost@ios"] },
          rows: [
            ["Step", "s1", "Open", 1, "Ouvrir", 9, "", "", ""],
            ["Step", "s2", "Done", 2, "", "", 5, 7, ""],
            ["Step", "s3@switch", "Switch only", 3, "", "", "", "", ""],
            ["Step", "s4@clientVersion<1.4", "Old", 4, "Vieux", "", "", "", ""],
            ["Step", "s5", "Both", 5, "", "", "", "", 50],
            ["Step", "s5@clientVersion>=1.4", "", 6, "", "", "", "", ""],
            ["Step", "s6", "Uses s3", "=Steps!D3+1", "", "", "", "", ""],
          ],
        },
      ],
    });

  it("an unordered value: its overrides go, and what existed only there", () => {
    const s = load2();
    const preview = s.previewRetire("platform", "switch");
    expect(preview).toMatchObject({
      dimension: "platform",
      value: "switch",
      columns: [{ sheet: "Steps", type: "Step", column: "cost@switch" }],
      deleted: [{ type: "Step", id: "s3" }],
      rewritten: [],
    });
    expect(preview.formulas.map((i) => i.cell)).toEqual(["D6"]); // s6 read s3's cost; on row 6 once s3's row goes
    expect(s.schemaYaml()).not.toContain("retired"); // the preview took it back
    s.apply([{ op: "retireVariantValue", dimension: "platform", value: "switch" }]);
    expect(s.schemaYaml()).toContain("platform: { id: d2, values: [ios, android], retired: [switch] }");
    expect(() => s.get("s3")).toThrow(/s3/);
    expect(s.get("s1").cost).toBe(1);
    expect(Object.keys(s.get("s1"))).not.toContain("cost@switch");
    expect(err(() => s.get("s1", { variant: "switch,1.4" }))).toMatch(/switch/);
    s.undo();
    expect(s.get("s3", { variant: "switch,1.4" }).cost).toBe(3);
    expect(s.get("s1")["cost@switch"]).toBe(9);
  });

  it("the oldest client version: what held only there goes, and bounds from the next are dropped", () => {
    const s = load2();
    const r = s.retireVariantValue("clientVersion", "1.0").report;
    expect(r.deleted).toEqual([{ type: "Step", id: "s4" }]);
    expect(r.columns).toEqual([
      { sheet: "Steps", type: "Step", column: "cost@clientVersion>=1.4", into: "cost" },
      { sheet: "Steps", type: "Step", column: "cost@ios clientVersion>=1.4", into: "cost@ios" },
    ]);
    expect(r.rows).toEqual([{ type: "Step", id: "s5", from: "s5@clientVersion>=1.4", to: "s5" }]);
    expect(s.schemaYaml()).toContain(`clientVersion: { id: d3, ordered: true, values: ["1.4", "2.0"], retired: ["1.0"] }`);
    // s2: >=1.4 was 5, ios >=1.4 was 7: now the base and the ios override.
    expect(s.get("s2")).toMatchObject({ cost: 5, "cost@ios": 7 });
    // s5's layer row held from 1.4 on, so everywhere now: its cost is the base; its ios override stays.
    expect(s.get("s5")).toMatchObject({ cost: 6, "cost@ios": 50, label: "Both" });
    expect(s.validate().issues.filter((i) => i.level === "error")).toEqual([]);
    expect(err(() => s.retireVariantValue("clientVersion", "1.4"))).toBe("Retiring 1.4 would leave clientVersion with one value, 2.0, which every player has: remove the dimension from the schema instead");
  });

  it("refuses what can't be retired", () => {
    const s = load2();
    expect(err(() => s.previewRetire("clientVersion", "1.4"))).toBe("Retire clientVersion's oldest value first, 1.0: a version is retired with every one before it");
    expect(err(() => s.previewRetire("locale", "en"))).toBe("en is the base locale: its text is the source, so it can't be retired");
    expect(err(() => s.previewRetire("platform", "xbox"))).toBe("platform has no value xbox");
    s.retireVariantValue("platform", "switch");
    expect(err(() => s.previewRetire("platform", "switch"))).toBe("platform switch is retired already");
    expect(err(() => s.previewRetire("platform", "ios"))).toMatch(/one value, android/);
  });

  it("a locale: its translations go", () => {
    const s = load2();
    const r = s.retireVariantValue("locale", "fr").report;
    expect(r.columns).toEqual([{ sheet: "Steps", type: "Step", column: "label@fr" }]);
    expect(s.schemaYaml()).toContain("locale: { id: d1, values: [en, de], base: en, retired: [fr] }");
    expect(Object.keys(s.get("s1"))).not.toContain("label@fr");
  });
});
