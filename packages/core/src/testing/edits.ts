// Random documents and edits, for property tests: cells, formats, rows, columns and ID renames,
// each op valid on the document it applies to. Used by rebase.props.test.ts, and to compare the
// Rust core with this one (rust.test.ts).

import fc from "fast-check";
import type { Content } from "../formula/content.ts";
import { CellStore } from "../ops/cellstore.ts";
import { axisOf, cellKey, cloneDoc, emptyDoc, liveIds, type Axis, type Doc, type Format } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { applyOp } from "./docs.ts";
import { parseSchema } from "../schema/yaml.ts";

export type Gen = fc.GeneratorValue;
export const int = (g: Gen, max: number): number => g(fc.integer, { min: 0, max });
export const pick = <T,>(g: Gen, xs: readonly T[]): T => xs[int(g, xs.length - 1)]!;

const SCHEMA = parseSchema(`
types:
  Weapon: { fields: { main: "ref<Weapon>", shots: "list<ref<Weapon>>", note: string } }
  Projectile: { fields: { speed: float } }
`).schema;

export const IDS = ["a", "b", "c", "d"];
export const lit = (v: string | number): Content => ({ v });
const CONTENT: Content[] = [null, lit(1), lit(2), ...IDS.map(lit), lit('["a", "b"]'), lit('[ "c","d" ]'), { f: { k: "str", v: "a" } }, { f: { k: "num", v: 3 } }];
const FORMATS: (Format | null)[] = [null, { bold: true }, { fill: "red" }];
export const sys = (sh: string) => [`${sh}_type`, `${sh}_id`];

export function genDoc(g: Gen): Doc {
  const doc = emptyDoc(SCHEMA);
  for (const sh of ["S", "T"]) {
    const rows = Array.from({ length: 2 + int(g, 3) }, (_, i) => `${sh}r${i}`);
    const cols = [...sys(sh), `${sh}c1`, `${sh}c2`, `${sh}c3`];
    const cells = new CellStore();
    for (const r of rows)
      for (const [i, c] of cols.entries()) {
        const v = i === 0 ? pick(g, [null, lit("Weapon")]) : i === 1 ? pick(g, [null, ...IDS.map(lit)]) : pick(g, CONTENT);
        if (v) cells.set(cellKey(r, c), v);
      }
    doc.sheets.set(sh, { id: sh, name: sh, pack: "root", kind: "data", rows: { order: rows, dead: new Set() }, cols: { order: cols, dead: new Set() }, cells, formats: new Map(), layouts: new Map(), rowFlags: new Map() });
  }
  return doc;
}

/** A sequence of ops, each valid on the document it is applied to. Fresh IDs start with `prefix`. */
export function genOps(g: Gen, base: Doc, prefix: string, maxLen = 6): Op[] {
  const doc = cloneDoc(base);
  const ops: Op[] = [];
  let fresh = 0;
  for (let i = int(g, maxLen); i > 0; i--) {
    const op = genOp(g, doc, () => `${prefix}_${++fresh}`);
    if (!op) continue;
    applyOp(doc, op);
    ops.push(op);
  }
  return ops;
}

function genOp(g: Gen, doc: Doc, freshId: () => string): Op | null {
  const sh = pick(g, ["S", "S", "T"]);
  const s = doc.sheets.get(sh)!;
  const axis: Axis = int(g, 3) === 0 ? "col" : "row";
  const movable = liveIds(axisOf(s, axis)).filter((id) => !sys(sh).includes(id));
  const kind = pick(g, ["setCell", "setCell", "setCell", "setCell", "setFormat", "insert", "insert", "delete", "move", "move", "renameId"] as const);
  switch (kind) {
    case "setCell":
    case "setFormat": {
      const rows = liveIds(s.rows);
      if (!rows.length) return null;
      const row = pick(g, rows);
      const col = pick(g, liveIds(s.cols));
      if (kind === "setFormat") return { kind, sheet: sh, row, col, format: pick(g, FORMATS) };
      const [tCol, idCol] = sys(sh);
      const content = col === tCol ? pick(g, [null, lit("Weapon"), lit("Projectile")]) : col === idCol ? pick(g, [null, ...[...IDS, "e"].map(lit)]) : pick(g, CONTENT);
      return { kind, sheet: sh, row, col, content };
    }
    case "insert":
      return { kind, sheet: sh, axis, after: anchorFor(g, sh, axis, axisOf(s, axis).order, []), ids: Array.from({ length: 1 + int(g, 1) }, freshId) };
    case "delete":
      return movable.length ? { kind, sheet: sh, axis, ids: some(g, movable) } : null;
    case "move": {
      if (!movable.length) return null;
      const ids = some(g, movable);
      return { kind, sheet: sh, axis, after: anchorFor(g, sh, axis, axisOf(s, axis).order, ids), ids };
    }
    case "renameId": {
      const from = pick(g, IDS);
      return { kind, from, to: pick(g, [...IDS, "e"].filter((x) => x !== from)) };
    }
  }
}

function some(g: Gen, xs: string[]): string[] {
  const first = pick(g, xs);
  const rest = xs.filter((x) => x !== first);
  return rest.length && int(g, 2) === 0 ? [first, pick(g, rest)] : [first];
}

/** Any position, tombstones included; columns never before B. */
function anchorFor(g: Gen, sh: string, axis: Axis, ord: readonly string[], moving: string[]): string | null {
  const candidates = ord.filter((id) => !moving.includes(id) && (axis === "row" || id !== sys(sh)[0]));
  if (axis === "col") return pick(g, candidates);
  return int(g, candidates.length) === 0 ? null : pick(g, candidates);
}
