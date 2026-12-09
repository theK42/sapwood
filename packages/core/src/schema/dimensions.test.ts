// The locale dimension in the schema (DESIGN §15.1, §15.5): declared, checked, printed.

import { describe, expect, it } from "vitest";
import { resolveSchema } from "./resolve.ts";
import { formatSchema, parseSchema } from "./yaml.ts";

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
  platform: { values: [ios] }
`);
    expect(p).toContainEqual('dimensions.locale.values: "fr" is listed twice');
    expect(p).toContainEqual('dimensions.locale.values: "x y" isn\'t a valid value: use letters, digits, - and _');
    expect(p).toContainEqual('dimensions.locale.base: The base, "es", isn\'t one of the values');
    expect(p).toContainEqual('dimensions.locale.fallback: "de" falls back to "it", which isn\'t one of the values');
    expect(p).toContainEqual('dimensions.platform: "platform" isn\'t a dimension Sapwood knows: so far there is only locale');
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
    expect(p).toContainEqual("types.A.fields.n.varies: Only string fields can be localized, not int");
    expect(p).toContainEqual('types.A.fields.s.varies: "platform" isn\'t a dimension Sapwood knows: so far there is only locale');
    expect(p).toContainEqual('types.A.fields.t.varies: "varies" is a list of dimensions, such as [locale]');
    expect(p).toContainEqual("structs.Cost.fields.label.varies: A struct's fields can't vary: make the field that holds the struct vary instead");
    expect(problems("types: { A: { fields: { s: { type: string, varies: [locale] } } } }")).toContainEqual(
      "types.A.fields.s.varies: The schema declares no locale dimension: add it under dimensions",
    );
  });
});
