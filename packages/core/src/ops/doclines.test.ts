import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { largeDoc } from "../testing/large.ts";
import { Project } from "../testing/project.ts";
import { applyOps } from "../testing/docs.ts";
import { readLinesSync, writeLinesSync } from "../node.ts";
import { cloneDoc, DOC_VERSION, docsEqual, docToJson, type Doc } from "./doc.ts";
import { docFromAnyLines, docFromLines, docLines, PIECE_ROWS } from "./doclines.ts";

const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
const krbsg = () => Project.load(fixture("schema.yaml"), fixture("project.yaml")).doc;
const roundTrip = (doc: Doc) => docFromLines(docLines(doc));

const dir = mkdtempSync(join(tmpdir(), "sapwood-lines-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the document in lines", () => {
  it("reads back the same document", () => {
    for (const doc of [krbsg(), largeDoc({ rows: 3000, formulas: 0.2 })]) expect(docsEqual(roundTrip(doc), doc)).toBe(true);
  });

  it("starts with a header at the current version, and writes the same lines each time", () => {
    const doc = krbsg();
    const lines = [...docLines(doc)];
    expect(JSON.parse(lines[0]!)).toMatchObject({ format: "sapwood-doc", version: DOC_VERSION, lines: true });
    expect([...docLines(roundTrip(doc))]).toEqual(lines);
  });

  it("keeps tombstones, formats and row flags", () => {
    const doc = cloneDoc(largeDoc({ rows: 2000, formulas: 0.1 }));
    const s = [...doc.sheets.values()].find((x) => x.name === "Items1")!;
    const [r1, r2, r3] = s.rows.order;
    const [, , c3, c4] = s.cols.order;
    applyOps(doc, [
      { kind: "setFormat", sheet: s.id, row: r1!, col: c4!, format: { bold: true, fill: "#ffcc00" } },
      { kind: "setRowFlag", sheet: s.id, row: r2!, flag: "keepHere", on: true },
      { kind: "delete", sheet: s.id, axis: "row", ids: [r3!] },
      { kind: "delete", sheet: s.id, axis: "col", ids: [c3!] },
    ]);
    const back = roundTrip(doc);
    expect(docsEqual(back, doc)).toBe(true);
    const t = back.sheets.get(s.id)!;
    expect(t.rows.dead.has(r3!) && t.cols.dead.has(c3!)).toBe(true);
    expect(t.rowFlags.get(r2!)).toEqual(new Set(["keepHere"]));
  });

  it("cuts large sheets into pieces at rows, so an insert changes only the piece it's in", () => {
    const doc = cloneDoc(largeDoc({ rows: 100_000, formulas: 0 }));
    const before = [...docLines(doc)];
    const strings = [...doc.sheets.values()].find((x) => x.name === "Strings")!;
    const pieces = (lines: string[]) => lines.filter((l) => l.startsWith(`{"piece":"${strings.id}"`));
    // 40k rows: several pieces of about PIECE_ROWS each.
    expect(pieces(before).length).toBeGreaterThan(40_000 / (4 * PIECE_ROWS));
    applyOps(doc, [
      { kind: "insert", sheet: strings.id, axis: "row", after: strings.rows.order[20_000]!, ids: ["fresh"] },
      { kind: "setCell", sheet: strings.id, row: "fresh", col: strings.cols.order[1]!, content: { v: "str_new" } },
    ]);
    const after = [...docLines(doc)];
    const was = new Set(before);
    expect(after.filter((l) => !was.has(l))).toHaveLength(1);
    expect(docsEqual(docFromLines(after), doc)).toBe(true);
  }, 60_000);

  it("refuses a newer document, and what isn't one", () => {
    const lines = [...docLines(krbsg())];
    const newer = [JSON.stringify({ ...JSON.parse(lines[0]!), version: DOC_VERSION + 1 }), ...lines.slice(1)];
    expect(() => docFromLines(newer)).toThrow(`reads up to version ${DOC_VERSION}`);
    expect(() => docFromLines(['{"format":"other"}'])).toThrow("Not a Sapwood document in lines");
    expect(() => docFromLines([lines[0]!, "{nope"])).toThrow("Line 2:");
  });
});

describe("files in lines", () => {
  it("writes a document to a file and reads it back, a line at a time", () => {
    const doc = largeDoc({ rows: 5000, formulas: 0.2 });
    const file = join(dir, "doc.jsonl");
    writeLinesSync(file, docLines(doc));
    expect(docsEqual(docFromAnyLines(readLinesSync(file)), doc)).toBe(true);
  });

  it("reads a whole-JSON document (version 1's project files), written across lines or not", () => {
    const doc = krbsg();
    const v1 = { ...docToJson(doc), version: 1 };
    for (const [name, text] of [["pretty.json", JSON.stringify(v1, null, 1)], ["one.json", JSON.stringify(v1)]] as const) {
      writeFileSync(join(dir, name), text + "\r\n");
      expect(docsEqual(docFromAnyLines(readLinesSync(join(dir, name))), doc)).toBe(true);
    }
  });

  it("reads lines across chunk boundaries, with CRLF endings, multibyte text and a byte order mark", () => {
    const long = "é".repeat(700_000); // 1.4 MB: across the 1 MB reads
    const file = join(dir, "text.txt");
    writeFileSync(file, `﻿a\r\n${long}\r\n€b\n\nlast`);
    expect([...readLinesSync(file)]).toEqual(["a", long, "€b", "", "last"]);
  });
});
