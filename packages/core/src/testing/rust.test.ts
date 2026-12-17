// The Rust core against this one (docs/rust-core.md, step 1): the same documents and ops given to
// both must give the same documents, inverse ops, conflicts and messages. Skipped if the Rust core
// isn't built (npm run rust).

import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cloneDoc, docFromJson, docToJson, docsEqual, OpError, type Doc } from "../ops/doc.ts";
import { docFromLines, docLines } from "../ops/doclines.ts";
import { applyOp, type Op } from "../ops/ops.ts";
import { conflictId, rebase } from "../ops/rebase.ts";
import { reconcile } from "../ops/reconcile.ts";
import { isSection, schemaNodes } from "../ops/schema.ts";
import { Sapwood } from "../api/sapwood.ts";
import { anyStart, genAnyOp, genAnyOps } from "./anyEdits.ts";
import { genDoc, genOps, int, type Gen } from "./edits.ts";
import { largeDoc } from "./large.ts";
import { applyRust, canonLines, canonOps, canonRebase, loadRust, outcome, rebaseRust, toRust, type RustCore, type RustDoc } from "./rust.ts";
import { genSchemaOps, schemaStart } from "./schemaEdits.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 1000);
const prop = (name: string, body: (g: Gen) => void) => it(name, () => fc.assert(fc.property(fc.gen(), body), { numRuns: RUNS }), 600_000);

/** Which kinds of op, and which refusals, the two were compared on. */
const reached = { ok: new Map<string, number>(), refused: new Map<string, number>(), conflicts: new Map<string, number>() };
const count = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

/** The two's documents, line by line; what differs first, said shortly. */
function sameLines(r: RustDoc, doc: Doc, why = ""): void {
  const [got, want] = [canonLines(r.lines()), canonLines(docLines(doc))];
  const i = want.findIndex((l, k) => l !== got[k]);
  if (i < 0 && got.length === want.length) return;
  const [a, b] = [want[i] ?? "", got[i] ?? ""];
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const part = (l: string) => l.slice(Math.max(0, at - 80), at + 200);
  expect.fail(`${why}\nline ${i + 1} of ${want.length} (${got.length}), at ${at}\n  here: ${part(a)}\n  Rust: ${part(b)}`);
}

function checkApply(doc: Doc, ops: Iterable<Op> | ((d: Doc) => Op), n = Infinity): void {
  const r = toRust(rust, doc);
  expect(canonLines(r.lines())).toEqual(canonLines(docLines(doc)));
  const before = r.fork();
  const was = before.lines();
  const start = cloneDoc(doc);
  const inverses: Op[][] = [];
  const one = (op: Op) => {
    const next = cloneDoc(doc);
    let inverse: Op[] = [];
    const want = outcome(() => (inverse = applyOp(next, op)));
    expect(want, `core failed on ${JSON.stringify(op)}`).not.toBeNull();
    const got = applyRust(r, [op]);
    expect(got, JSON.stringify(op)).toEqual(want);
    count(want!.error ? reached.refused : reached.ok, op.kind);
    if (want!.error === undefined) {
      doc = next;
      inverses.unshift(inverse);
    }
    sameLines(r, doc, JSON.stringify(op));
  };
  if (typeof ops === "function") for (let i = 0; i < n; i++) one(ops(doc));
  else for (const op of ops) one(op);
  expect(before.lines()).toEqual(was); // the version it started as hasn't moved
  for (const inv of inverses) {
    for (const op of inv) applyOp(doc, op);
    expect(applyRust(r, inv)!.error).toBeUndefined();
  }
  sameLines(r, doc, "undone");
  expect(r.same(before)).toBe(docsEqual(doc, start));
}

function checkRebase(g: Gen, base: Doc, theirs: Op[], mine: Op[]): void {
  const mineFirst = int(g, 3) === 0;
  const wins: string[] = [];
  let want: ReturnType<typeof rebase>;
  try {
    want = rebase(base, theirs, mine, (c) => (int(g, 1) === 0 ? "theirs" : (wins.push(conflictId(c)), "mine")), { mineFirst });
  } catch (e) {
    // An op this core's rebase can't place stops it. The Rust one must stop too, and say the same.
    if (!(e instanceof OpError)) throw e;
    expect(() => rebaseRust(toRust(rust, base), theirs, mine, wins, mineFirst)).toThrow(e.message);
    return;
  }
  for (const c of want.conflicts) count(reached.conflicts, c.kind);
  const got = rebaseRust(toRust(rust, base), theirs, mine, wins, mineFirst);
  expect(got.result).toEqual(canonRebase(want));
  sameLines(got.state, want.state, JSON.stringify({ theirs, mine, wins, mineFirst }));

  // And the difference between the two sides, as ops.
  const [a, b] = [cloneDoc(base), want.state];
  for (const op of mine) applyOp(a, op);
  const ops = reconcile(a, b);
  const [ra, rb] = [toRust(rust, a), got.state];
  const rops = ra.reconcile(rb);
  expect(rops === null).toBe(ops === null);
  if (ops && rops) expect(canonOps(JSON.parse(rops) as Op[])).toEqual(canonOps(ops));
  expect(ra.same(rb)).toBe(docsEqual(a, b));
}

describe.skipIf(!rust)("the Rust core", () => {
  prop("applies cell, row and column ops as this one does", (g) => {
    const base = genDoc(g);
    checkApply(base, genOps(g, base, "x", 10));
  });
  prop("applies schema ops and renames as this one does", (g) => checkApply(cloneDoc(schemaStart), genSchemaOps(g, schemaStart, "", 8).ops));
  prop("applies, or refuses, any op as this one does", (g) => {
    let n = 0;
    checkApply(cloneDoc(anyStart), (doc) => genAnyOp(g, doc, () => `n${++n}`), 12);
  });

  prop("rebases cell, row and column ops as this one does", (g) => {
    const base = genDoc(g);
    checkRebase(g, base, genOps(g, base, "t"), genOps(g, base, "m"));
  });
  prop("rebases schema ops and renames as this one does", (g) => checkRebase(g, schemaStart, genSchemaOps(g, schemaStart, "t").ops, genSchemaOps(g, schemaStart, "m").ops));
  prop("rebases any ops as this one does", (g) => checkRebase(g, anyStart, genAnyOps(g, anyStart, "t", 8), genAnyOps(g, anyStart, "m", 8)));

  it("was compared on every kind of op, refusal and conflict", () => {
    if (RUNS < 3000) return; // fewer may miss a rare one
    if (process.env.SHOW) console.log(reached);
    const kinds = ["setCell", "setFormat", "insert", "delete", "move", "purge", "restore", "createSheet", "removeSheet", "orderSheet", "renameSheet", "setSheetPack", "setLayout", "setRowFlag", "createPack", "removePack", "orderPack", "renamePack", "setPackParent", "createExperiment", "removeExperiment", "setExperiment", "addSchema", "removeSchema", "setSchema", "moveSchema", "renameId", "renameType", "renameField", "renameEnumMember"];
    for (const k of kinds) {
      expect(reached.ok.get(k) ?? 0, k).toBeGreaterThan(0);
      expect(reached.refused.get(k) ?? 0, `${k} refused`).toBeGreaterThan(0);
    }
    for (const k of ["cell", "deleted", "move", "rename", "schema", "schemaDeleted", "enumRename", "sheetDeleted", "op"]) expect(reached.conflicts.get(k) ?? 0, k).toBeGreaterThan(0);
  });

  it("reads and writes a document's lines, and its whole JSON, byte for byte", () => {
    const doc = largeDoc({ rows: 20_000, formulas: 0.2 });
    const lines = [...docLines(doc)];
    const r = rust.Doc.fromLines(lines);
    expect(r.lines()).toEqual(lines);
    expect(JSON.parse(toRust(rust, anyStart).json())).toEqual(JSON.parse(JSON.stringify(docToJson(anyStart))));
    expect(docsEqual(docFromJson(JSON.parse(toRust(rust, anyStart).json())), docFromLines([...docLines(anyStart)]))).toBe(true);
  });

  it("agrees on KRBSG whole, with every entity and definition renamed", () => {
    const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
    const doc = Sapwood.load(fixture("schema.yaml"), fixture("project.yaml")).project.doc;
    const ids = new Set<string>();
    for (const s of doc.sheets.values()) if (s.kind === "data") for (const r of s.rows.order) {
      const id = s.cells.get(`${r}|${s.cols.order[1]}`);
      if (id && "v" in id && typeof id.v === "string" && /^\w+$/.test(id.v)) ids.add(id.v);
    }
    const ops: Op[] = [...ids].map((id) => ({ kind: "renameId", from: id, to: `${id}_2` }));
    for (const [id, n] of schemaNodes(doc.schema)) {
      if (["types", "traits", "structs", "enums", "unions"].includes(n.parent)) ops.push({ kind: "renameType", id, name: `${n.def.name as string}2` });
      else if (!isSection(n.parent)) ops.push({ kind: "renameField", id, name: `${n.def.name as string}2` });
    }
    expect(ops.length).toBeGreaterThan(30);
    checkApply(cloneDoc(doc), ops);
  }, 60_000);

  it("takes JSON nested thousands deep, and refuses more rather than crash", () => {
    const deep = (n: number) => `${'{"k":"neg","e":'.repeat(n)}{"k":"num","v":1}${"}".repeat(n)}`;
    const [head, sheet] = toRust(rust, anyStart).lines() as [string, string];
    const piece = (n: number) => `{"piece":"s1","rows":["r"],"dead":[],"cells":[["r",[["s1c2",{"f":${deep(n)}}]]]],"formats":[],"rowFlags":[]}`;
    const r = rust.Doc.fromLines([head, sheet, piece(9900)]);
    expect(r.lines()[2]).toBe(piece(9900));
    const set = (n: number) => `[{"kind":"setCell","sheet":"s1","row":"r","col":"s1c3","content":{"f":${deep(n)}}}]`;
    r.apply(r.apply(set(9900)));
    expect(r.json()).toContain(deep(9900));
    for (const n of [20_000, 1_000_000]) expect(() => r.apply(set(n))).toThrow(/nested too deeply/);
    expect(() => rust.Doc.fromLines([head, sheet, piece(20_000)])).toThrow(/Line 3: .*nested too deeply/);
  });

  it("refuses what isn't a document as this one does", () => {
    const [head, sheet, piece] = [...docLines(anyStart)] as [string, string, string];
    const cases = [[], ["{}"], ["{"], [head.replace('"version":3', '"version":99')], [head.replace('"version":3', '"version":"1"')], [head, piece], [head, sheet, "{}"], [head, sheet, "[1"]];
    const message = (f: () => unknown) => {
      try {
        f();
        return null;
      } catch (e) {
        return (e as Error).message.replace(/^(Line \d+): .*JSON.*/, "$1: not JSON");
      }
    };
    for (const c of cases) {
      const want = message(() => docFromLines(c));
      expect(want).not.toBeNull();
      expect(message(() => (rust as RustCore).Doc.fromLines(c))).toBe(want);
    }
  });
});
