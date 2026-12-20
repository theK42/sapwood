// Reading as a variant (DESIGN §15.7, §15.10): get and query as one variant's export has it.

import { describe, expect, it } from "vitest";
import { Sapwood } from "../testing/sapwood.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr], base: en }
  platform: { values: [ios, android] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
types:
  Step:
    fields:
      label: { type: string, varies: [locale] }
      next: "ref<Step>"
      cost: int
      double: int
`;

const load = () =>
  Sapwood.load(SCHEMA, {
    sheets: [
      {
        name: "Steps",
        layouts: { Step: ["label", "next", "cost", "double", "label@fr", "cost@ios"] },
        rows: [
          ["Step", "s1", "Open", "s2", 1, "=E1*2", "Ouvrir", 5],
          ["Step", "s2", "Done", "", 2, "", "", ""],
          ["Step", "s2@clientVersion>=1.4", "", "s3", "", "", "", ""],
          ["Step", "s3@clientVersion>=1.4", "Review", "", 3, "", "Revoir", ""],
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

describe("reading as a variant", () => {
  it("gives each field its value there, overrides applied and gone", () => {
    const s = load();
    expect(s.get("s1")).toMatchObject({ cost: 1, "cost@ios": 5 });
    const ios = s.get("s1", { variant: "ios,1.0" });
    expect(ios).toMatchObject({ $id: "s1", cost: 5, $variant: { platform: "ios", clientVersion: "1.0" } });
    expect(ios).not.toHaveProperty("cost@ios");
    expect(s.get("s1", { variant: "android 1.0" }).cost).toBe(1);
    // A formula from the main row's own cell stays as it's stored: computed in the base context.
    expect(s.get("s1", { variant: "ios+2.0" }).double).toEqual({ $value: 2, $formula: "=E1*2" });
    // Override rows: s2 goes on to s3 from 1.4.
    expect(s.get("s2", { variant: "ios,1.0" })).not.toHaveProperty("next");
    expect(s.get("s2", { variant: "android,1.4" })).toMatchObject({ label: "Done", next: "s3", cost: 2 });
    expect(s.get("s2")).toMatchObject({ "next@clientVersion>=1.4": "s3" });
  });

  it("finds only what exists there", () => {
    const s = load();
    expect(err(() => s.get("s3", { variant: "ios,1.0" }))).toBe("s3 doesn't exist in ios+1.0: it exists clientVersion>=1.4");
    expect(s.get("s3", { variant: "ios,1.4" })).not.toHaveProperty("$where");
    expect(s.query("Step", { variant: "ios,1.0" }).map((e) => e.$id)).toEqual(["s1", "s2"]);
    expect(s.query("Step", { variant: "android,2.0" }).map((e) => e.$id)).toEqual(["s1", "s2", "s3"]);
    // Filters see the values there.
    expect(s.query("Step", { variant: "ios,1.0", where: (e) => e.cost === 5 }).map((e) => e.$id)).toEqual(["s1"]);
  });

  it("may name a locale too", () => {
    const s = load();
    expect(s.get("s3", { variant: "ios,1.4,fr" })).toMatchObject({ label: "Revoir", $locale: "fr", $variant: { platform: "ios", clientVersion: "1.4" } });
    expect(s.get("s1", { variant: "ios,1.4", locale: "fr" }).label).toBe("Ouvrir");
    expect(err(() => s.get("s1", { variant: "ios,1.4,fr", locale: "en" }))).toBe("The variant names fr, and the locale is en: say one");
  });

  it("says what's wrong with the variant asked for", () => {
    const s = load();
    expect(err(() => s.get("s1", { variant: "ios" }))).toBe("A variant has a value of every dimension: say which clientVersion (1.0, 1.4, 2.0)");
    expect(err(() => s.get("s1", { variant: "ios,android,1.0" }))).toBe("Two values of platform: ios and android");
    expect(err(() => s.get("s1", { variant: "ios,1.5" }))).toMatch(/"1.5" isn't a value of any dimension: platform is one of ios, android; clientVersion is one of 1.0, 1.4, 2.0/);
    expect(err(() => s.get("s1", { variant: "platform=ios,clientVersion=9" }))).toBe('"9" isn\'t a clientVersion: it\'s one of 1.0, 1.4, 2.0');
    expect(s.get("s1", { variant: "platform=ios clientVersion=1.4" }).cost).toBe(5);
    expect(err(() => Sapwood.load("types: { A: { fields: { x: int } } }", { sheets: [{ name: "A", rows: [["A", "x", 1]] }] }).get("x", { variant: "ios" }))).toMatch(/no dimensions other than locale/);
  });
});
