import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { rustRowsDoc } from "../api/served.ts";
import { isRowsHeaderLine, type ProjectDef } from "./load.ts";
import { LARGE_SCHEMA, largeRowLines } from "../testing/large.ts";
import { rust, Sapwood } from "../testing/sapwood.ts";

const docFromRowLines = (schema: string, lines: Iterable<string>) => rustRowsDoc(rust(), schema, lines);

const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
const SCHEMA = fixture("schema.yaml");

/** project.yaml in the rows form. */
function asRows(def: ProjectDef): string[] {
  const lines = [JSON.stringify({ format: "sapwood-rows", packs: def.packs ?? [] })];
  for (const s of def.sheets) {
    lines.push(JSON.stringify({ sheet: s.name, ...(s.pack !== undefined && { pack: s.pack }), ...(s.kind !== undefined && { kind: s.kind }), ...(s.layouts && { layouts: s.layouts }) }));
    for (const r of s.rows) lines.push(JSON.stringify(r));
  }
  return lines;
}

describe("the rows form of a project", () => {
  it("makes the same project as project.yaml", () => {
    const def = parseYaml(fixture("project.yaml")) as ProjectDef;
    const yaml = Sapwood.load(SCHEMA, def);
    const rows = Sapwood.fromDoc(docFromRowLines(SCHEMA, asRows(def)));
    expect(rows.state.same(yaml.state)).toBe(true);
    expect(rows.export({ branch: "main" })).toEqual(yaml.export({ branch: "main" }));
    expect(rows.validate().issues).toEqual(yaml.validate().issues);
  });

  it("loads a generated large one, which validates clean", () => {
    const s = Sapwood.fromDoc(docFromRowLines(LARGE_SCHEMA, largeRowLines({ rows: 3000, formulas: 0.2 })));
    expect(s.validate().issues).toEqual([]);
    expect(s.query("Item").length).toBeGreaterThan(0);
  });

  it("binds formulas once every sheet is there, so they can name a later sheet", () => {
    const schema = "types:\n  Item:\n    fields: { price: int, tax: float }\n";
    const s = Sapwood.fromDoc(docFromRowLines(schema, [
      '{"format":"sapwood-rows"}',
      '{"sheet":"Items"}',
      '["Item","sword",100,"=C1*Rates!A1"]',
      '{"sheet":"Rates","kind":"scratch"}',
      "[0.2]",
    ]));
    expect(s.get("sword")).toMatchObject({ price: 100, tax: { $value: 20 } });
  });

  it("says which line is wrong", () => {
    const go = (lines: string[]) => () => docFromRowLines("", lines);
    expect(go(['{"format":"other"}'])).toThrow('Line 1: expected {"format":"sapwood-rows", …}');
    expect(go(['{"format":"sapwood-rows"}', '["a"]'])).toThrow("Line 2: a row before any sheet");
    expect(go(['{"format":"sapwood-rows"}', '{"sheet":"S","pack":"nope"}'])).toThrow("Line 2: no pack nope");
    expect(go(['{"format":"sapwood-rows"}', "{bad"])).toThrow("Line 2:");
    expect(go([])).toThrow("Not a project in rows");
  });

  it("is told apart from project.yaml by its first line", () => {
    expect(isRowsHeaderLine('{"format":"sapwood-rows"}')).toBe(true);
    expect(isRowsHeaderLine("packs:")).toBe(false);
    expect(isRowsHeaderLine("{ sheets: [] }")).toBe(false);
  });
});
