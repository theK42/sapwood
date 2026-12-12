// Dimensions in the schema (DESIGN §15.1, §15.5), and the conditions written in them (§15.2).

import { describe, expect, it } from "vitest";
import { resolveSchema } from "./resolve.ts";
import { formatSchema, parseSchema } from "./yaml.ts";
import { contains, EVERYWHERE, formatCondition, intersect, isEverywhere, parseCondition, sameCondition, uncovered, type Condition } from "./condition.ts";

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
  tutorial: { values: [tutorialPending, tutorialDone] }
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
    expect(r.dimensions.filter((d) => d.ordered).map((d) => d.name)).toEqual(["clientVersion"]);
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
    // Several may be ordered (a bound names its own), but none may have just one value: every player has it.
    expect(p.filter((x) => x.startsWith("dimensions.build"))).toEqual(["dimensions.build.values: build has one value, which every player has: add the next, or remove the dimension until there is one"]);
    expect(p).toContainEqual("dimensions.store.values: store has one value, which every player has, so its overrides would hold everywhere: list the other side too, as in [ios, not_ios], or remove the dimension");
    expect(problems("dimensions: { v: { ordered: true, values: [1.0, 1.4] } }")).toContainEqual('dimensions.v.values: Quote versions, so 1.10 stays 1.10: ["1.0", "1.4"]');
  });

  it("can be declared by a field of any type, but not the ordered one", () => {
    expect(problems(VARIANTS.replace("x: int", "x: { type: int, varies: [platform] }"))).toEqual([]);
    expect(problems(VARIANTS.replace("x: int", "x: { type: int, varies: [platform, clientVersion] }"))).toEqual([
      "types.A.fields.x.varies: clientVersion is ordered: its overrides are ranges, added as columns such as x@clientVersion>=2.0, not declared",
    ]);
  });

  it("reads and writes conditions", () => {
    const r = rs();
    const read = (text: string) => {
      const c = parseCondition(r, text);
      return "error" in c ? c.error : formatCondition(r, c.condition);
    };
    expect(read("ios")).toBe("ios");
    expect(read("clientVersion>=1.4")).toBe("clientVersion>=1.4");
    expect(read("  clientVersion≥1.4   ios ")).toBe("ios clientVersion>=1.4");
    expect(read("clientVersion<2.0 clientVersion>=1.0 tutorialDone android")).toBe("android tutorialDone clientVersion>=1.0 clientVersion<2.0");
    expect(read("")).toBe("");
    expect(read("ios android")).toBe("ios and android are both platforms: a condition holds for one of each");
    expect(read("1.4")).toBe("1.4: say clientVersion>=1.4 for from 1.4 on, or clientVersion<1.4 for before it");
    expect(read("clientVersion>=1.5")).toBe('"1.5" isn\'t a clientVersion: it\'s one of 1.0, 1.4, 2.0');
    expect(read("clientVersion>=")).toBe("clientVersion>=: name a clientVersion, as in clientVersion>=2.0");
    // The dimension is named, even when it's the only ordered one.
    expect(read(">=1.4")).toBe(">=1.4: name the dimension it bounds, as in clientVersion>=1.4");
    expect(read("<2.0 ios")).toBe("<2.0: name the dimension it bounds, as in clientVersion<2.0");
    expect(read("clientVersion >=1.4")).toBe("clientVersion: give it a bound, with no spaces, as in clientVersion>=2.0");
    expect(read("platform>=ios")).toBe("platform>=ios: platform isn't ordered, so it has no ranges: name one of its values, as in ios");
    expect(read("build>=1.4")).toBe("build>=1.4: the schema has no build dimension: its ordered one is clientVersion");
    expect(read("platform")).toBe("platform is a dimension: name one of its values, as in ios");
    expect(read("clientVersion>1.4")).toBe("clientVersion>1.4: a bound is >= (from a value on) or < (before it), after the dimension's name, with no spaces: clientVersion>=2.0");
    expect(read("clientVersion>=1.0 clientVersion>=1.4")).toBe("clientVersion>=1.4: there's already a clientVersion>= bound");
    expect(read("clientVersion>=2.0 clientVersion<1.4")).toBe("clientVersion>=2.0 clientVersion<1.4 is never: the range is empty");
    expect(read("fr")).toBe("fr is a locale: a translation is a column, as in displayName@fr");
    expect(read("xbox")).toBe('"xbox" isn\'t a value of any dimension: try ios, android, switch, tutorialPending, tutorialDone, or a locale, such as fr');
    const noOrder = resolveSchema(parseSchema("dimensions: { platform: { values: [ios] } }").schema);
    expect(parseCondition(noOrder, "clientVersion>=1.4")).toEqual({ error: "clientVersion>=1.4: the schema has no clientVersion dimension" });
  });

  it("compares conditions: containment and overlap", () => {
    const r = rs();
    const c = (text: string) => {
      const x = parseCondition(r, text);
      if ("error" in x) throw new Error(x.error);
      return x.condition;
    };
    const fmt = (x: Condition | null) => (x ? formatCondition(r, x) : null);
    expect(contains(EVERYWHERE, c("ios clientVersion>=1.4"))).toBe(true);
    expect(contains(c("ios"), c("ios clientVersion>=1.4"))).toBe(true);
    expect(contains(c("ios clientVersion>=1.4"), c("ios"))).toBe(false);
    expect(contains(c("clientVersion>=1.0"), c("clientVersion>=1.4 clientVersion<2.0"))).toBe(true);
    expect(contains(c("clientVersion>=1.4"), c("clientVersion>=1.0"))).toBe(false);
    expect(contains(c("clientVersion<2.0"), c("clientVersion<1.4"))).toBe(true);
    expect(contains(c("clientVersion<1.4"), c("clientVersion>=1.0"))).toBe(false);
    expect(fmt(intersect(c("ios"), c("clientVersion>=1.4")))).toBe("ios clientVersion>=1.4");
    expect(fmt(intersect(c("clientVersion>=1.0 clientVersion<2.0"), c("clientVersion>=1.4")))).toBe("clientVersion>=1.4 clientVersion<2.0");
    expect(fmt(intersect(c("ios"), c("android")))).toBeNull();
    expect(fmt(intersect(c("clientVersion<1.4"), c("clientVersion>=1.4")))).toBeNull();
    expect(isEverywhere(c(""))).toBe(true);
    expect(sameCondition(c("ios clientVersion>=1.4"), c("clientVersion>=1.4 ios"))).toBe(true);
  });

  describe("with two ordered dimensions", () => {
    const two = resolveSchema(parseSchema(`
dimensions:
  platform: { values: [ios, android] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
  contentVersion: { ordered: true, values: ["1", "2", "3"] }
`).schema);
    const c = (text: string) => {
      const x = parseCondition(two, text);
      if ("error" in x) throw new Error(x.error);
      return x.condition;
    };
    const fmt = (x: Condition | null) => (x ? formatCondition(two, x) : null);

    it("resolves both, and bounds each by name", () => {
      expect(two.issues).toEqual([]);
      expect(fmt(c("contentVersion>=2 ios clientVersion<2.0"))).toBe("ios clientVersion<2.0 contentVersion>=2");
      expect(c("clientVersion>=1.4 contentVersion<3")).toEqual({ is: {}, ranges: { clientVersion: { from: 1 }, contentVersion: { until: 2 } } });
      const err = (t: string) => (parseCondition(two, t) as { error: string }).error;
      expect(err(">=2")).toBe(">=2: name the dimension it bounds, as in contentVersion>=2");
      expect(err("1.4")).toBe("1.4: say clientVersion>=1.4 for from 1.4 on, or clientVersion<1.4 for before it");
      expect(err("contentVersion>=1.4")).toBe('"1.4" isn\'t a contentVersion: it\'s one of 1, 2, 3');
      expect(err("build>=1")).toBe("build>=1: the schema has no build dimension: its ordered ones are clientVersion, contentVersion");
    });

    it("compares ranges of each apart", () => {
      expect(contains(c("clientVersion>=1.4"), c("clientVersion>=1.4 contentVersion>=2"))).toBe(true);
      expect(contains(c("contentVersion>=2"), c("clientVersion>=1.4"))).toBe(false);
      expect(fmt(intersect(c("clientVersion>=1.4"), c("contentVersion<3")))).toBe("clientVersion>=1.4 contentVersion<3");
      expect(fmt(intersect(c("contentVersion>=3"), c("contentVersion<3")))).toBeNull();
      expect(sameCondition(c("clientVersion>=1.4 contentVersion>=2"), c("contentVersion>=2 clientVersion>=1.4"))).toBe(true);
      expect(isEverywhere(c("contentVersion>=1"))).toBe(false);
    });

    it("finds what overrides of each leave uncovered", () => {
      expect(uncovered(two, EVERYWHERE, [c("clientVersion>=1.4"), c("clientVersion<1.4")])).toBeNull();
      expect(fmt(uncovered(two, EVERYWHERE, [c("clientVersion>=1.4"), c("contentVersion<3")]))).toBe("clientVersion<1.4 contentVersion>=3");
      expect(uncovered(two, c("ios"), [c("ios contentVersion<2"), c("contentVersion>=2")])).toBeNull();
    });
  });
});
