// Dimensions in the schema (DESIGN §15.1, §15.5), and the conditions written in them (§15.2).

import { describe, expect, it } from "vitest";
import { resolveSchema } from "./resolve.ts";
import { formatSchema, parseSchema } from "./yaml.ts";
import { contains, EVERYWHERE, formatCondition, intersect, isEverywhere, parseCondition, sameCondition, type Condition } from "./condition.ts";

const YAML = `
dimensions:
  locale: { values: [en, fr, pt, pt-BR], base: en, fallback: { pt-BR: pt } }

types:
  Weapon:
    fields:
      displayName: { type: string, varies: [locale], required: true }
      damage: int
`;

function problems(yaml: string): string[] {
  const { schema, issues } = parseSchema(yaml);
  return [...issues, ...resolveSchema(schema).issues].map((i) => `${i.path}: ${i.message}`);
}

describe("the locale dimension", () => {
  it("parses, resolves and reads back the same", () => {
    expect(problems(YAML)).toEqual([]);
    const { schema } = parseSchema(YAML);
    const text = formatSchema(schema);
    expect(text).toContain("locale: { id: d1, values: [en, fr, pt, pt-BR], base: en, fallback: { pt-BR: pt } }");
    expect(text).toContain("varies: [locale]");
    expect(parseSchema(text).schema).toEqual(schema);
    expect(formatSchema(parseSchema(text).schema)).toBe(text);
  });

  it("works out each locale's fallback chain, ending at the base", () => {
    const loc = resolveSchema(parseSchema(YAML).schema).locale!;
    expect(loc.base).toBe("en");
    expect(loc.others).toEqual(["fr", "pt", "pt-BR"]);
    expect(loc.chain.get("pt-BR")).toEqual(["pt-BR", "pt", "en"]);
    expect(loc.chain.get("fr")).toEqual(["fr", "en"]);
    expect(loc.chain.get("en")).toEqual(["en"]);
  });

  it("has none without a dimensions section", () => {
    expect(resolveSchema(parseSchema("types: { A: { fields: { x: int } } }").schema).locale).toBeNull();
  });

  it("reports what's wrong with a dimension", () => {
    const p = problems(`
dimensions:
  locale: { values: [en, fr, fr, "x y", de], base: es, fallback: { de: it, fr: de } }
  2d: { values: [ios] }
`);
    expect(p).toContainEqual('dimensions.locale.values: "fr" is listed twice');
    expect(p).toContainEqual('dimensions.locale.values: "x y" isn\'t a valid value: use letters, digits, - and _');
    expect(p).toContainEqual('dimensions.locale.base: The base, "es", isn\'t one of the values');
    expect(p).toContainEqual('dimensions.locale.fallback: "de" falls back to "it", which isn\'t one of the values');
    expect(p).toContainEqual('dimensions.2d: "2d" isn\'t a valid dimension name: use letters, digits and _, not starting with a digit');
    expect(problems("dimensions: { locale: { values: [en, fr] } }")).toContainEqual("dimensions.locale.base: Name the base locale: the one fields' cells are written in");
  });

  it("refuses fallbacks in a circle, and a fallback for the base", () => {
    const p = problems("dimensions: { locale: { values: [en, a, b], base: en, fallback: { a: b, b: a, en: a } } }");
    expect(p.some((x) => x.includes("go round in a circle"))).toBe(true);
    expect(p).toContainEqual("dimensions.locale.fallback: The base locale has nothing to fall back to");
  });

  it("checks what varies", () => {
    const p = problems(`
dimensions:
  locale: { values: [en, fr], base: en }
structs:
  Cost: { fields: { label: { type: string, varies: [locale] } } }
types:
  A:
    fields:
      n: { type: int, varies: [locale] }
      s: { type: string, varies: [platform] }
      t: { type: string, varies: locale }
`);
    expect(p).toContainEqual("types.A.fields.n.varies: Only string and list<string> fields can be localized, not int");
    expect(p).toContainEqual("types.A.fields.s.varies: The schema declares no platform dimension: add it under dimensions");
    expect(p).toContainEqual('types.A.fields.t.varies: "varies" is a list of dimensions, such as [locale]');
    expect(p).toContainEqual("structs.Cost.fields.label.varies: A struct's fields can't vary: make the field that holds the struct vary instead");
    expect(problems("types: { A: { fields: { s: { type: string, varies: [locale] } } } }")).toContainEqual(
      "types.A.fields.s.varies: The schema declares no locale dimension: add it under dimensions",
    );
  });
});

const VARIANTS = `
dimensions:
  locale: { values: [en, fr], base: en }
  platform: { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
  tutorial: { values: [tutorialDone] }
types:
  A: { fields: { x: int } }
`;

describe("platform, clientVersion and other dimensions", () => {
  const rs = () => resolveSchema(parseSchema(VARIANTS).schema);

  it("parses, resolves and reads back the same", () => {
    expect(problems(VARIANTS)).toEqual([]);
    const { schema } = parseSchema(VARIANTS);
    const text = formatSchema(schema);
    expect(text).toContain('clientVersion: { id: d3, ordered: true, values: ["1.0", "1.4", "2.0"] }');
    expect(parseSchema(text).schema).toEqual(schema);
    const r = rs();
    expect(r.dimensions.map((d) => d.name)).toEqual(["platform", "clientVersion", "tutorial"]);
    expect(r.ordered?.name).toBe("clientVersion");
    expect(r.dimensionOf.get("ios")?.name).toBe("platform");
    expect(r.dimensionOf.get("tutorialDone")?.name).toBe("tutorial");
  });

  it("reports what's wrong with one", () => {
    const p = problems(`
dimensions:
  locale: { values: [en, fr], base: en, ordered: true }
  platform: { values: [ios, fr, "1.4"], base: ios, fallback: { fr: ios } }
  store: { values: [ios] }
  clientVersion: { ordered: true, values: ["1.0", "1.4"] }
  build: { ordered: true, values: [a1] }
`);
    expect(p).toContainEqual("dimensions.locale.ordered: Locales aren't ordered");
    expect(p).toContainEqual('dimensions.platform.values: "1.4" isn\'t a valid value: use letters, digits, - and _');
    expect(p).toContainEqual("dimensions.platform.base: Only locale has a base: platform's base is its cells' values, which hold everywhere without an override");
    expect(p).toContainEqual("dimensions.platform.fallback: Only locale falls back: where platform has no override, the base value holds");
    expect(p).toContainEqual('dimensions.store.values: "ios" is a value of platform too: a condition names a value alone, so each may be in only one dimension');
    expect(p).toContainEqual('dimensions.platform.values: "fr" is a locale too: in name@fr, it has to be one or the other');
    expect(p).toContainEqual("dimensions.build.ordered: Only one dimension can be ordered, and clientVersion already is: >=1.4 has to say which it bounds");
    expect(problems("dimensions: { v: { ordered: true, values: [1.0, 1.4] } }")).toContainEqual('dimensions.v.values: Quote versions, so 1.10 stays 1.10: ["1.0", "1.4"]');
  });

  it("can be declared by a field of any type, but not the ordered one", () => {
    expect(problems(VARIANTS.replace("x: int", "x: { type: int, varies: [platform] }"))).toEqual([]);
    expect(problems(VARIANTS.replace("x: int", "x: { type: int, varies: [platform, clientVersion] }"))).toEqual([
      "types.A.fields.x.varies: clientVersion is ordered: its overrides are ranges, added as columns such as x@>=2.0, not declared",
    ]);
  });

  it("reads and writes conditions", () => {
    const r = rs();
    const read = (text: string) => {
      const c = parseCondition(r, text);
      return "error" in c ? c.error : formatCondition(r, c.condition);
    };
    expect(read("ios")).toBe("ios");
    expect(read(">=1.4")).toBe(">=1.4");
    expect(read("  ≥1.4   ios ")).toBe("ios >=1.4");
    expect(read("<2.0 >=1.0 tutorialDone android")).toBe("android tutorialDone >=1.0 <2.0");
    expect(read("")).toBe("");
    expect(read("ios android")).toBe("ios and android are both platforms: a condition holds for one of each");
    expect(read("1.4")).toBe("1.4: say >=1.4 for from 1.4 on, or <1.4 for before it");
    expect(read(">=1.5")).toBe('"1.5" isn\'t a clientVersion: it\'s one of 1.0, 1.4, 2.0');
    expect(read(">=")).toBe(">=: name a clientVersion, as in >=2.0");
    expect(read(">1.4")).toBe(">1.4: a bound is >= (from a version on) or < (before it)");
    expect(read(">=1.0 >=1.4")).toBe(">=1.4: there's already a >= bound");
    expect(read(">=2.0 <1.4")).toBe(">=2.0 <1.4 is never: the range is empty");
    expect(read("fr")).toBe("fr is a locale: a translation is a column, as in displayName@fr");
    expect(read("xbox")).toBe('"xbox" isn\'t a value of any dimension: try ios, android, switch, tutorialDone, or a locale, such as fr');
    const noOrder = resolveSchema(parseSchema("dimensions: { platform: { values: [ios] } }").schema);
    expect(parseCondition(noOrder, ">=1.4")).toEqual({ error: ">=1.4: the schema has no ordered dimension, such as clientVersion, for it to bound" });
  });

  it("compares conditions: containment and overlap", () => {
    const r = rs();
    const c = (text: string) => {
      const x = parseCondition(r, text);
      if ("error" in x) throw new Error(x.error);
      return x.condition;
    };
    const fmt = (x: Condition | null) => (x ? formatCondition(r, x) : null);
    expect(contains(EVERYWHERE, c("ios >=1.4"))).toBe(true);
    expect(contains(c("ios"), c("ios >=1.4"))).toBe(true);
    expect(contains(c("ios >=1.4"), c("ios"))).toBe(false);
    expect(contains(c(">=1.0"), c(">=1.4 <2.0"))).toBe(true);
    expect(contains(c(">=1.4"), c(">=1.0"))).toBe(false);
    expect(contains(c("<2.0"), c("<1.4"))).toBe(true);
    expect(contains(c("<1.4"), c(">=1.0"))).toBe(false);
    expect(fmt(intersect(c("ios"), c(">=1.4")))).toBe("ios >=1.4");
    expect(fmt(intersect(c(">=1.0 <2.0"), c(">=1.4")))).toBe(">=1.4 <2.0");
    expect(fmt(intersect(c("ios"), c("android")))).toBeNull();
    expect(fmt(intersect(c("<1.4"), c(">=1.4")))).toBeNull();
    expect(isEverywhere(c(""))).toBe(true);
    expect(sameCondition(c("ios >=1.4"), c(">=1.4 ios"))).toBe(true);
  });
});
