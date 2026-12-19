import { describe, expect, it } from "vitest";
import { Project } from "./testing/project.ts";
import { docFromLines, docLines } from "./ops/doclines.ts";
import { docFromJson, docToJson } from "./ops/doc.ts";
import { parseSchema } from "./schema/yaml.ts";
import { readJson, wellFormed } from "./text.ts";

const HALF = "\ud83d"; // the first half of 😀
const SCHEMA = "types:\n  Item:\n    fields:\n      name: string\n      words: list<string>\n";
const project = () => Project.load(SCHEMA, { sheets: [{ name: "Items", layouts: { Item: ["name", "words"] }, rows: [["", "", "name", "words"], ["Item", "a", "x"]] }] });

describe("broken text (half of a surrogate pair) becomes � as it comes in", () => {
  it("in any JSON, and what has none is the same object", () => {
    const fine = { a: ["😀", 1, null], b: { c: true } };
    expect(wellFormed(fine)).toBe(fine);
    expect(wellFormed({ a: [HALF, "b"], [HALF]: 1 })).toEqual({ a: ["�", "b"], "�": 1 });
    expect(readJson(`["\\ud83d", "\\ud83d\\ude00", "${HALF}", "\\\\ud83d"]`)).toEqual(["�", "😀", "�", "\\ud83d"]);
  });

  it("in what's typed, ops, documents, schemas and formulas' results", () => {
    const p = project();
    const s = p.s;
    const sheet = [...p.doc.sheets.values()][0]!;
    const [row, col] = [sheet.rows.order[1]!, sheet.cols.order[2]!];
    const at = () => p.inputAt(sheet.id, row, col);
    const parseInput = (sheet: string, input: string) => (JSON.parse(p.state.parseInput(sheet, input, "")) as { content: unknown }).content;
    p.apply([{ kind: "setCell", sheet: sheet.id, row, col, content: { v: `a${HALF}` } }]);
    expect(at()).toBe("a�");
    s.set("a", { name: `b${HALF}`, words: [HALF] });
    expect(s.get("a")).toMatchObject({ name: "b�", words: ["�"] });
    p.apply([{ kind: "renameId", from: "a", to: `c${HALF}` }]);
    expect(s.get("c�").name).toBe("b�");
    expect(parseInput(sheet.id, `="${HALF}"`)).toEqual({ f: { k: "str", v: "�" } });
    p.apply([{ kind: "setCell", sheet: sheet.id, row, col, content: parseInput(sheet.id, '=LEFT("😀", 1)') } as never]);
    expect(s.get("c�").name).toEqual({ $value: "�", $formula: '=LEFT("😀", 1)' });
    const lines = [...docLines(project().doc)].map((l) => l.replaceAll('"x"', '"\\ud83d"'));
    expect([...docFromLines(lines).sheets.values()][0]!.cells.get(`${row}|${col}`)).toEqual({ v: "�" });
    const json = JSON.parse(JSON.stringify(docToJson(project().doc)).replaceAll('"x"', '"\\ud83d"')) as unknown;
    expect([...docFromJson(json).sheets.values()][0]!.cells.get(`${row}|${col}`)).toEqual({ v: "�" });
    expect(parseSchema('types:\n  Item:\n    description: "\\uD83D"\n    fields: {}\n').schema.types[0]!.description).toBe("�");
  });
});
