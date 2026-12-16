// The Rust core's engine against this one (docs/rust-core.md, step 2): every function on random
// arguments, and whole projects edited at random. Each cell must come to the same value, error and
// message. Skipped if the Rust core isn't built (npm run rust).

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { FError } from "../formula/values.ts";
import { functionNames } from "../formula/functions.ts";
import { loadProject } from "../project/load.ts";
import { Project } from "../project/project.ts";
import { Sapwood } from "../api/sapwood.ts";
import { cloneDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { genAnyOp } from "./anyEdits.ts";
import { CALL_ROWS, genCall } from "./calls.ts";
import { int, pick, type Gen } from "./edits.ts";
import { genFormula } from "./formulas.ts";
import { loadRust, outcome, toRust, type RustEngine } from "./rust.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 1000);

type Seen = [value: unknown, how: number, time: string | null];
// The Rust core's text is UTF-8: half of a character beyond the first 65,536 (LEFT("😀", 1)) is U+FFFD there.
const shown = (v: unknown): unknown => (v instanceof FError ? (v.detail === undefined ? { e: v.code } : { e: v.code, m: v.detail }) : typeof v === "number" ? (Number.isFinite(v) ? v + 0 : { n: String(v) }) : typeof v === "string" ? v.toWellFormed() : (v ?? null));

/** Every cell of a sheet with something in it, as this core's engine has it. */
function cellsHere(p: Project, sheet: string): Map<string, Seen> {
  const out = new Map<string, Seen>();
  const s = p.doc.sheets.get(sheet)!;
  for (const row of s.rows.order)
    for (const col of s.cols.order) {
      const c = p.engine.cellById(sheet, row, col);
      if (c.value === null && !c.formula && !c.spilled) continue;
      out.set(`${row}|${col}`, [shown(c.value), c.spilled ? 2 : c.formula ? 1 : 0, p.engine.timeKind(sheet, row, col)]);
    }
  return out;
}
function cellsThere(r: RustEngine, sheet: string): Map<string, Seen> {
  const all = JSON.parse(r.cells(sheet)) as [string, string, ...Seen][];
  return new Map(all.map(([row, col, v, how, time]) => [`${row}|${col}`, [v, how, time]]));
}
const spiller = (p: Project, sheet: string, row: string, col: string) => {
  const a = p.engine.spillArea(sheet, row, col);
  return a && p.engine.formulaById(sheet, a.row, a.col);
};
/**
 * What differs, as text: `cell: here, there`. Numbers within `near` (relatively) are the same: the
 * two's `**` differ in the last place now and then, and sums of such carry it on.
 */
function differences(a: Map<string, Seen>, b: Map<string, Seen>, near = 1e-12): [string, string][] {
  // Of several cells in an array's way, the one named is the first when it was last worked out: another filled since needn't be. And a pack's new name isn't put in an error that stays.
  const text = (x: Seen | undefined) => JSON.stringify(x)?.replace(/[A-Z]+\d+ is in the way|Row \d+, which holds data, is in the way/, "something is in the way").replace(/Pack '.*' cannot read pack '[^"]*'/, "A pack cannot read another");
  const same = (x: Seen | undefined, y: Seen | undefined) => {
    if (near && typeof x?.[0] === "number" && typeof y?.[0] === "number" && Math.abs(x[0] - y[0]) <= near * Math.max(Math.abs(x[0]), Math.abs(y[0]), 1e-300)) return x[1] === y[1] && x[2] === y[2];
    return text(x) === text(y);
  };
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => !same(a.get(k), b.get(k))).map((k) => [k, `${JSON.stringify(a.get(k))}  Rust: ${JSON.stringify(b.get(k))}`]);
}

describe.skipIf(!rust)("the Rust core's engine", () => {
  const SCHEMA = `
types:
  Weapon: { fields: { damage: float, tier: int, next: "ref<Weapon>", start: datetime, wait: duration } }
`;
  const only = process.env.FN?.split(",");
  for (const fn of only ?? functionNames())
    it(`${fn} gives what this one's does`, () => {
      const faults = new Map<string, string>();
      fc.assert(
        fc.property(fc.gen(), (g) => {
          const calls = Array.from({ length: 12 }, () => `=${genCall(g, fn)}`);
          const p = loadProject(SCHEMA, {
            sheets: [
              { name: "W", rows: [["Weapon", "sword", 10, 3, "axe", "2026-01-01", "30s"], ["Weapon", "axe", "=ENTITY(\"sword\").damage*2", 1]] },
              // Apart, so that arrays spill: a row of data, then calls far to the right.
              { name: "D", kind: "scratch", rows: [...CALL_ROWS.map((r) => [...r]), ...Array.from({ length: 200 }, () => [])] },
            ],
          } as Parameters<typeof loadProject>[1]).project;
          const d = [...p.doc.sheets.values()].find((s) => s.name === "D")!;
          calls.forEach((c, i) => p.set(d.id, `${String.fromCharCode(76 + i)}${1 + 15 * i}`, c));
          const r = new rust.Engine(toRust(rust, p.doc));
          for (const [k, why] of differences(cellsHere(p, d.id), cellsThere(r, d.id))) {
            const [row, col] = k.split("|") as [string, string];
            const text = p.engine.formulaById(d.id, row, col) ?? `${k} in ${spiller(p, d.id, row, col)}`;
            if (!faults.has(text) && faults.size < 8) faults.set(text, why);
          }
        }),
        { numRuns: Math.max(1, Math.round(RUNS / 50)), seed: 1 },
      );
      expect([...faults].map(([t, w]) => `${t}: ${w}`)).toEqual([]);
    }, 600_000);
});

// ------------------------------------------------------------ edits

/** Formulas that read one another across sheets, by place, name, column and type, and spill. */
const READS = [
  "=C1", "=C1+D1", "=D2*2", "=E1&\"!\"", "=S!C1", "=S!F1+1", "=SUM(C1:C6)", "=SUM(C:C)", "=SUM(S!C:D)", "=COUNT(S!A:H)", "=COUNTIF(C:C,\"\")", "=COUNTIF(S!A:A,\"Weapon\")", "=MAX(C1:E3)", "=IF(C1>2,D1,E1)",
  '=ENTITY("a").damage', '=ENTITY("a").damage+ENTITY("b").damage', '=ENTITY("c").n', '=ENTITY("b").next', '=ENTITY(ENTITY("a").next).damage', '=ENTITY("a","Weapon").damage', '=ENTITY("nope").damage',
  '=ENTITIES("Weapon")', '=ENTITIES("Weapon","damage")', '=SUM(ENTITIES("Weapon","damage"))', '=COUNTA(ENTITIES("Ammo"))', '=TEXTJOIN(",",TRUE,ENTITIES("Weapon"))', '=SUM(ENTITIES("Seen","n"))', "=ENTITY(B1).damage",
  "=SEQUENCE(2,2)", "=SEQUENCE(C1)", "=C1:C3", "=C1:D2*2", "=C1#", "=SUM(D1#)", "=SORT(C1:C4)", "=FILTER(S!C1:D6,S!C1:C6>1)", "=TRANSPOSE(C1:D2)", "=UNIQUE(S!A1:A6)", "={1,2;3,4}", "=S!F4#", "=HSTACK(C1:C2,S!D1:D2)",
  "=ROW()", "=COLUMN()+ROW(C3)", "=ROWS(C:C)", "=SHEET()", "=SHEETS()", "=SHEET(S!A1)", "=FORMULATEXT(C1)", "=ISFORMULA(D1)", "=INDEX(S!C:C,2)", "=INDEX(C1:E4,2,2)", "=MATCH(2,C:C,0)", "=VLOOKUP(\"a\",S!B:D,2,FALSE)", "=XLOOKUP(\"b\",S!B1:B6,S!C1:C6,\"none\")",
  "=LET(x,C1,x*x+D1)", "=MAP(C1:C3,LAMBDA(v,v+1))", "=REDUCE(0,C1:C4,LAMBDA(a,b,a+N(b)))", "=RAND()>2", "=G1+7", "=H1*2", "=G1-G2", "=S!G1+S!H1", "=C1:C5", "=@C1:C5", "=1/0", "=IFERROR(C1,0)", "=NOW()", "=1+", "=Nope(1)",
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
const startRows = () => ({
  packs: [{ name: "dlc", parent: "root" }],
  sheets: [
    { name: "S", rows: [["Weapon", "a", 1, 10, "b", "2026-01-01", "30s", "fire"], ["Weapon", "b", 2, "=D1*2", "a", "=F1+7", "=G1*2"], ["Ammo", "c", "=SUM(C1:C2)", "a"], ["Weapon", "d", "=ENTITY(\"a\").damage", "=C4+1"], ["Config"], [".scale", "=ENTITY(\"d\").damage"]] },
    { name: "T", kind: "scratch", rows: [[1, "=S!D2+A1", "=ENTITIES(\"Weapon\",\"damage\")"], [2, "=SUM(A:A)"], ["=A1+A2", "", "", "=SEQUENCE(2,3)"], [], [], []] },
    { name: "U", pack: "dlc", rows: [["Weapon", "e", "=S!C1", "=ENTITY(\"b\").damage"], ["Ammo", "f", 4, "e"]] },
  ],
});

/** Every cell of every sheet, and the spills, must be the same in both. */
function sameEverywhere(p: Project, r: RustEngine, why: () => string): void {
  for (const s of p.doc.sheets.values()) {
    const [a, b] = [cellsHere(p, s.id), cellsThere(r, s.id)];
    const apart = differences(a, b).map(([k, w]) => `${s.name} ${k} ${p.engine.formulaById(s.id, ...(k.split("|") as [string, string])) ?? ""}: ${w}`);
    if (apart.length) expect.fail(`${why()}\n${apart.slice(0, 6).join("\n")}`);
    for (const [k, [, how]] of a) {
      if (how === 0) continue;
      const [row, col] = k.split("|") as [string, string];
      const [area, needs] = [p.engine.spillArea(s.id, row, col), p.engine.spillNeeds(s.id, row, col)];
      expect(JSON.parse(r.spillArea(s.id, row, col) ?? "null"), why()).toEqual(area && [area.row, area.col, area.rows, area.cols]);
      expect(r.spillNeeds(s.id, row, col), why()).toEqual(needs && [needs.rows, needs.cols]);
    }
  }
}

describe.skipIf(!rust)("the Rust core's engine, edited", () => {
  const runEdits = (g: Gen, steps: number) => {
    const p = loadProject(EDIT_SCHEMA, startRows() as Parameters<typeof loadProject>[1]).project;
    const r = new rust.Engine(toRust(rust, p.doc));
    const log: string[] = [];
    if (process.env.TRACE) log.push = (...x) => (appendFileSync(process.env.TRACE!, `${x.join("\n")}\n`), Array.prototype.push.apply(log, x)); // to see the one that never ends
    if (process.env.TRACE) writeFileSync(process.env.TRACE, "");
    const why = () => log.slice(-12).join("\n");
    sameEverywhere(p, r, why);
    let n = 0;
    for (let i = 0; i < steps; i++) {
      let ops: readonly Op[];
      if (int(g, 4) > 0) {
        const sheets = [...p.doc.sheets.values()].filter((s) => s.kind !== "arm");
        if (!sheets.length) return;
        const s = pick(g, sheets);
        const at = `${"ABCDEFGHIJ"[int(g, 9)]}${1 + int(g, 8)}`;
        const typed = int(g, 2) === 0 ? pick(g, VALUES) : int(g, 12) === 0 ? genFormula(g, { sheets: ["S", "T", "'dlc/U'"], rows: 8, cols: 8 }) : pick(g, READS);
        const input = typed.replace(/\d{5,}/g, "7"); // naming a row past a sheet's end makes it that long
        log.push(`${s.name}!${at}: ${input}`);
        ops = p.set(s.id, at, input).ops;
      } else {
        const op = genAnyOp(g, p.doc, () => `n${++n}`);
        log.push(JSON.stringify(op));
        const want = outcome(() => p.apply([op]));
        if (want === null) expect.fail(`this core failed: ${why()}`);
        const got = outcome(() => JSON.parse(r.apply(JSON.stringify([op]))) as Op[]);
        expect(got, why()).toEqual(want);
        ops = [];
      }
      if (ops.length) r.apply(JSON.stringify(ops));
      if (int(g, 1) === 0) sameEverywhere(p, r, why);
    }
    sameEverywhere(p, r, why);
    // As worked out from nothing, and from the values saved. Which of two arrays wanting the same
    // cells spills is whichever was worked out first, in this core alone too: those are left out.
    const contested = [...p.doc.sheets.keys()].some((s) => [...cellsHere(p, s).values()].some(([v]) => /in the way|feeds back|land on/.test((v as { m?: string } | null)?.m ?? "")));
    if (contested) return;
    const here = Project.fromDoc(cloneDoc(p.doc));
    sameEverywhere(here, new rust.Engine(r.doc()), () => `from nothing: ${why()}`);
    const saved = JSON.stringify([...p.doc.sheets.keys()].map((s) => [s, JSON.parse(r.saved(s))]));
    sameEverywhere(here, new rust.Engine(r.doc(), saved), () => `from saved values: ${why()}`);
  };
  it("agrees on KRBSG whole, and as its numbers change", () => {
    const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
    const p = Sapwood.load(fixture("schema.yaml"), fixture("project.yaml")).project;
    const r = new rust.Engine(toRust(rust, p.doc));
    sameEverywhere(p, r, () => "as loaded");
    const ops: Op[] = [];
    for (const s of p.doc.sheets.values()) s.cells.forEach((c, k) => {
      const [row, col] = k.split("|") as [string, string];
      if (c && "v" in c && typeof c.v === "number") ops.push({ kind: "setCell", sheet: s.id, row, col, content: { v: c.v * 2 + 1 } });
    });
    expect(ops.length).toBeGreaterThan(30);
    const half = ops.filter((_, i) => i % 2 === 0);
    p.apply(half);
    r.apply(JSON.stringify(half));
    sameEverywhere(p, r, () => "with half its numbers changed");
    for (const op of ops.slice(0, 60)) {
      p.apply([op]);
      r.apply(JSON.stringify([op]));
    }
    sameEverywhere(p, r, () => "and 60 more, one by one");
  }, 120_000);
  it("works out what edits change as this one does", () => {
    fc.assert(fc.property(fc.gen(), (g) => runEdits(g, 12)), process.env.RUNS ? { numRuns: RUNS } : { numRuns: RUNS, seed: 1 });
  }, 600_000);
});
