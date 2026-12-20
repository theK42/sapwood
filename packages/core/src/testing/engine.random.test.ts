// The Rust core's engine held to its own invariant: kept up edit by edit, every cell comes to what
// an engine started afresh on the same document works out. Every function on random arguments
// (calls.ts), random formulas (formulas.ts), and projects edited at random, ops of every kind
// among the edits. Arrays that compete for the same cells are left out: which spills is the one
// worked out first. So are formulas for rows' types and IDs (see formulaNames).
//
// RUNS sets how many cases; FN=SUM,IF runs only those functions; QUICK=1 stops at the first
// failure without shrinking it; SEED with FCPATH runs one case again (fast-check's seed and path,
// as a failure says them). TRACE=<file> keeps the last case's edits, one a line.

import { appendFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Op } from "../ops/ops.ts";
import { genAnyOp } from "./anyEdits.ts";
import { CALL_ROWS, genCall } from "./calls.ts";
import { int, pick, type Gen } from "./edits.ts";
import { genFormula } from "./formulas.ts";
import { Project } from "./project.ts";
import { isWasm, type RustEngine } from "./rust.ts";
import { rust } from "./sapwood.ts";

const RUNS = Number(process.env.RUNS ?? 300);
// Functions whose value is new each time they're worked out.
const VOLATILE = new Set(["RAND", "RANDBETWEEN", "RANDARRAY", "NOW", "TODAY"]);

type Seen = [value: unknown, how: number, time: string | null];

/** Every cell of a sheet with something in it, as an engine has it. */
function cells(r: RustEngine, sheet: string): Map<string, Seen> {
  const all = JSON.parse(r.cells(sheet)) as [string, string, ...Seen][];
  return new Map(all.map(([row, col, v, how, time]) => [`${row}|${col}`, [v, how, time]]));
}

/** Whether a cell's value says an array couldn't spill for another's, or for itself. */
const contested = (v: unknown) => /in the way|feeds back|land on/.test((v as { m?: string } | null)?.m ?? "");

/** A cell as text. A pack's new name isn't put in an error that stays. */
const text = (x: Seen | undefined) => JSON.stringify(x)?.replace(/Pack '.*' cannot read pack '[^"]*'/, "A pack cannot read another");

/** What differs between two engines' cells of a sheet, as text; null where arrays compete for cells. */
function differences(r: RustEngine, f: RustEngine, sheet: string): string[] | null {
  const [a, b] = [cells(r, sheet), cells(f, sheet)];
  if ([...a.values(), ...b.values()].some(([v]) => contested(v))) return null;
  const out: string[] = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const [x, y] = [text(a.get(k)), text(b.get(k))];
    if (x !== y) out.push(`${k}: ${x}, afresh ${y}`);
  }
  for (const k of a.keys()) {
    const [row, col] = k.split("|") as [string, string];
    const [x, y] = [`${r.spillArea(sheet, row, col)} ${r.spillNeeds(sheet, row, col)}`, `${f.spillArea(sheet, row, col)} ${f.spillNeeds(sheet, row, col)}`];
    if (x !== y) out.push(`${k} spills ${x}, afresh ${y}`);
  }
  return out;
}

/**
 * Whether a data sheet has a formula for a row's type or ID (columns A and B). One that reads,
 * through ENTITIES, the entities it makes is a loop that settles one way kept up and maybe
 * another afresh: those are left out too.
 */
const formulaNames = (p: Project) =>
  [...p.doc.sheets.values()].some((s) => s.kind === "data" && s.rows.order.some((row) => s.cols.order.slice(0, 2).some((col) => {
    const c = s.cells.at(row, col);
    return !!c && "f" in c;
  })));

/** Every sheet's cells and spills the same, kept up and afresh. */
function sameAfresh(r: RustEngine, sheets: Iterable<string>, why: () => string, p?: Project): void {
  if (p && formulaNames(p)) return;
  const f = new (rust().Engine)(r.doc());
  for (const s of sheets) {
    const apart = differences(r, f, s);
    if (apart === null) return;
    if (apart.length) expect.fail(`${why()}\n${s}: ${apart.slice(0, 6).join("\n")}`);
  }
}

describe.skipIf(isWasm)("the Rust core's engine, kept up", () => {
  const SCHEMA = `
types:
  Weapon: { fields: { damage: float, tier: int, next: "ref<Weapon>", start: datetime, wait: duration } }
`;
  const only = process.env.FN?.split(",");
  for (const fn of only ?? rust().functionNames().filter((f) => !VOLATILE.has(f)))
    it(`${fn} comes to what it does afresh`, () => {
      fc.assert(
        fc.property(fc.gen(), (g) => {
          const p = Project.load(SCHEMA, {
            sheets: [
              { name: "W", rows: [["Weapon", "sword", 10, 3, "axe", "2026-01-01", "30s"], ["Weapon", "axe", '=ENTITY("sword").damage*2', 1]] },
              // Apart, so that arrays spill: a row of data, then calls far to the right.
              { name: "D", kind: "scratch", rows: [...CALL_ROWS.map((r) => [...r]), ...Array.from({ length: 200 }, () => [])] },
            ],
          } as Parameters<typeof Project.load>[1]);
          const r = new (rust().Engine)(p.state);
          const d = p.sheetId("D");
          const typed: string[] = [];
          for (let i = 0; i < 12; i++) {
            const input = `=${genCall(g, fn)}`;
            typed.push(input);
            r.apply(JSON.stringify(p.set(d, `${String.fromCharCode(76 + i)}${1 + 15 * i}`, input).ops));
          }
          sameAfresh(r, [d], () => typed.join("\n"));
        }),
        { numRuns: Math.max(1, Math.round(RUNS / 100)), seed: 1 },
      );
    });
});

// ------------------------------------------------------------ edits

/** Formulas that read one another across sheets, by place, name, column and type, and spill. */
const READS = [
  "=C1", "=C1+D1", "=D2*2", "=E1&\"!\"", "=S!C1", "=S!F1+1", "=SUM(C1:C6)", "=SUM(C:C)", "=SUM(S!C:D)", "=COUNT(S!A:H)", "=COUNTIF(C:C,\"\")", "=COUNTIF(S!A:A,\"Weapon\")", "=MAX(C1:E3)", "=IF(C1>2,D1,E1)",
  '=ENTITY("a").damage', '=ENTITY("a").damage+ENTITY("b").damage', '=ENTITY("c").n', '=ENTITY("b").next', '=ENTITY(ENTITY("a").next).damage', '=ENTITY("a","Weapon").damage', '=ENTITY("nope").damage',
  '=ENTITIES("Weapon")', '=ENTITIES("Weapon","damage")', '=SUM(ENTITIES("Weapon","damage"))', '=COUNTA(ENTITIES("Ammo"))', '=TEXTJOIN(",",TRUE,ENTITIES("Weapon"))', '=SUM(ENTITIES("Seen","n"))', "=ENTITY(B1).damage",
  "=SEQUENCE(2,2)", "=SEQUENCE(C1)", "=C1:C3", "=C1:D2*2", "=C1#", "=SUM(D1#)", "=SORT(C1:C4)", "=FILTER(S!C1:D6,S!C1:C6>1)", "=TRANSPOSE(C1:D2)", "=UNIQUE(S!A1:A6)", "={1,2;3,4}", "=S!F4#", "=HSTACK(C1:C2,S!D1:D2)",
  "=ROW()", "=COLUMN()+ROW(C3)", "=ROWS(C:C)", "=SHEET()", "=SHEETS()", "=SHEET(S!A1)", "=FORMULATEXT(C1)", "=ISFORMULA(D1)", "=INDEX(S!C:C,2)", "=INDEX(C1:E4,2,2)", "=MATCH(2,C:C,0)", "=VLOOKUP(\"a\",S!B:D,2,FALSE)", "=XLOOKUP(\"b\",S!B1:B6,S!C1:C6,\"none\")",
  "=LET(x,C1,x*x+D1)", "=MAP(C1:C3,LAMBDA(v,v+1))", "=REDUCE(0,C1:C4,LAMBDA(a,b,a+N(b)))", "=G1+7", "=H1*2", "=G1-G2", "=S!G1+S!H1", "=C1:C5", "=@C1:C5", "=1/0", "=IFERROR(C1,0)", "=1+", "=Nope(1)",
  "=SUM(C1:C6", "=T!C2+1", "=U!D1", "=SUM('dlc/U'!C:C)", "=SUM(1:1)", "=OFFSET(C1,1,0)", "=INDIRECT(\"C1\")", "=CELL(\"row\",C1)",
];
const VALUES = ["0", "1", "2", "3", "5", "1.5", "-4", "x", "a", "b", "", "", "TRUE", "2026-01-05", "1h 30m", "30s", "12", "Weapon", "Ammo", "#Weapon"];

const EDIT_SCHEMA = `
enums:
  Element: { members: [fire, ice] }
structs:
  Cost: { fields: { currency: string, amount: int } }
traits:
  Seen: { fields: { n: int } }
types:
  Weapon: { traits: [Seen], fields: { damage: float, next: "ref<Weapon>", start: datetime, wait: duration, element: "enum<Element>" } }
  Ammo: { traits: [Seen], fields: { by: "ref<Weapon>", cost: "struct<Cost>" } }
  Config: { singleton: true, fields: { first: "ref<Weapon>", scale: float } }
`;
const START = {
  packs: [{ name: "dlc", parent: "root" }],
  sheets: [
    { name: "S", rows: [["Weapon", "a", 1, 10, "b", "2026-01-01", "30s", "fire"], ["Weapon", "b", 2, "=D1*2", "a", "=F1+7", "=G1*2"], ["Ammo", "c", "=SUM(C1:C2)", "a"], ["Weapon", "d", "=ENTITY(\"a\").damage", "=C4+1"], ["Config"], [".scale", "=ENTITY(\"d\").damage"]] },
    { name: "T", kind: "scratch", rows: [[1, "=S!D2+A1", "=ENTITIES(\"Weapon\",\"damage\")"], [2, "=SUM(A:A)"], ["=A1+A2", "", "", "=SEQUENCE(2,3)"], [], [], []] },
    { name: "U", pack: "dlc", rows: [["Weapon", "e", "=S!C1", "=ENTITY(\"b\").damage"], ["Ammo", "f", 4, "e"]] },
  ],
};

describe.skipIf(isWasm)("the Rust core's engine, edited", () => {
  const run = (g: Gen, steps: number) => {
    const p = Project.load(EDIT_SCHEMA, START as Parameters<typeof Project.load>[1]);
    const r = new (rust().Engine)(p.state);
    const log: string[] = [];
    if (process.env.TRACE) writeFileSync(process.env.TRACE, "");
    const note = (x: string) => {
      log.push(x);
      if (process.env.TRACE) appendFileSync(process.env.TRACE, `${x}\n`);
    };
    const why = () => log.slice(-12).join("\n");
    const sheets = () => [...p.doc.sheets.values()];
    let n = 0;
    for (let i = 0; i < steps; i++) {
      let ops: readonly Op[] = [];
      if (int(g, 4) > 0) {
        const there = sheets().filter((s) => s.kind !== "arm");
        if (!there.length) return;
        const s = pick(g, there);
        const at = `${"ABCDEFGHIJ"[int(g, 9)]}${1 + int(g, 8)}`;
        const typed = int(g, 2) === 0 ? pick(g, VALUES) : int(g, 12) === 0 ? genFormula(g, { sheets: ["S", "T", "'dlc/U'"], rows: 8, cols: 8 }) : pick(g, READS);
        const input = typed.replace(/\d{5,}/g, "7"); // naming a row past a sheet's end makes it that long
        note(`${s.name}!${at}: ${input}`);
        ops = p.set(s.id, at, input).ops;
      } else {
        const op = genAnyOp(g, p.doc, () => `n${++n}`);
        note(JSON.stringify(op));
        try {
          p.apply([op]);
          ops = [op];
        } catch {
          // refused: nothing changed
        }
      }
      if (ops.length) r.apply(JSON.stringify(ops));
      if (int(g, 1) === 0) sameAfresh(r, sheets().map((s) => s.id), why, p);
    }
    sameAfresh(r, sheets().map((s) => s.id), why, p);
  };
  it("comes to what it does afresh, edited at random", () => {
    fc.assert(fc.property(fc.gen(), (g) => run(g, 16)), process.env.SEED ? { seed: Number(process.env.SEED), path: process.env.FCPATH ?? "", endOnFailure: true } : { numRuns: RUNS, endOnFailure: process.env.QUICK === "1", ...(process.env.RUNS ? {} : { seed: 1 }) });
  }, 600_000);
});
