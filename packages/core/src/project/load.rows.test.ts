import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { Sapwood } from "../api/sapwood.ts";
import { exportJson } from "../export/json.ts";
import { validate } from "./validate.ts";
import { docFromRowLines, isRowsHeaderLine, loadProject, type ProjectDef } from "./load.ts";
import { Project } from "./project.ts";
import { LARGE_SCHEMA, largeDoc, largeRowLines } from "../testing/large.ts";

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
    const yaml = loadProject(SCHEMA, def).project;
    const rows = Project.fromDoc(docFromRowLines(SCHEMA, asRows(def)).doc);
    expect(exportJson(rows, { branch: "main" })).toEqual(exportJson(yaml, { branch: "main" }));
    expect(validate(rows).issues).toEqual(validate(yaml).issues);
  });

  it("makes the same project as a generated large one's document", () => {
    const o = { rows: 3000, formulas: 0.2 };
    const fromRows = docFromRowLines(LARGE_SCHEMA, largeRowLines(o)).doc;
    expect(exportJson(Project.fromDoc(fromRows))).toEqual(exportJson(Project.fromDoc(largeDoc(o))));
  });

  it("binds formulas once every sheet is there, so they can name a later sheet", () => {
    const schema = "types:\n  Item:\n    fields: { price: int, tax: float }\n";
    const s = Sapwood.loadRowsChecked(schema, [
      '{"format":"sapwood-rows"}',
      '{"sheet":"Items"}',
      '["Item","sword",100,"=C1*Rates!A1"]',
      '{"sheet":"Rates","kind":"scratch"}',
      "[0.2]",
    ]);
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
