// The Rust core beside this one (docs/rust-core.md): its Node binding, and what tests compare the
// two with. This core is the specification: both are given the same document and ops, and must
// give the same document (its lines, byte for byte), inverses, conflicts and messages.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { stableJson } from "../formula/content.ts";
import { OpError, type Doc } from "../ops/doc.ts";
import { docLines } from "../ops/doclines.ts";
import type { Op } from "../ops/ops.ts";
import { conflictId, type Conflict, type RebaseResult } from "../ops/rebase.ts";

/** rust/node/src/lib.rs */
export interface RustDoc {
  lines(): string[];
  json(): string;
  fork(): RustDoc;
  apply(opsJson: string): string;
  same(other: RustDoc): boolean;
  reconcile(to: RustDoc): string | null;
  rebase(theirs: string, mine: string, mineWins: string[], mineFirst: boolean): { result: string; state: RustDoc };
  write(path: string): Promise<void>;
  parseInput(sheet: string, input: string, salt: string): string;
  formulaText(sheet: string, row: string, col: string): string | null;
}
export interface RustEngine {
  doc(): RustDoc;
  apply(opsJson: string): string;
  cells(sheet: string): string;
  value(sheet: string, row: string, col: string): string;
  spillArea(sheet: string, row: string, col: string): string | null;
  spillNeeds(sheet: string, row: string, col: string): number[] | null;
  takeChanged(): string[] | null;
  saved(sheet: string): string;
  rule(text: string, id?: string, type?: string): string;
  graph(sheet: string, row: string, col: string): string | null;
  readonly evaluations: number;
  plainArrays(): void;
}
export interface RustProject {
  doc(): RustDoc;
  apply(opsJson: string): string;
  issues(): string;
  /** How many errors, and how many warnings. */
  count(): number[];
  projection(): string;
  references(id: string, type?: string): string;
}
export interface RustCore {
  Project: new (doc: RustDoc) => RustProject;
  Engine: new (doc: RustDoc, saved?: string) => RustEngine;
  functionNames(): string[];
  Doc: { fromLines(lines: string[]): RustDoc; read(path: string): Promise<RustDoc> };
  moveFormula(input: string, rows: number, cols: number): string;
  formulaR1C1(input: string, row: number, col: number): string | null;
}

const path = join(import.meta.dirname, "../../../../rust/sapwood.node");

/** The Rust core, or null if it isn't built (`npm run rust`). With SAPWOOD_RUST=1, as in CI, that's an error. */
export function loadRust(): RustCore | null {
  if (!existsSync(path)) {
    if (process.env.SAPWOOD_RUST === "1") throw new Error("The Rust core isn't built: npm run rust");
    return null;
  }
  const m = { exports: {} as RustCore };
  process.dlopen(m, path);
  return m.exports;
}

export const toRust = (rust: RustCore, doc: Doc): RustDoc => rust.Doc.fromLines([...docLines(doc)]);

/**
 * Lines as comparable text. Equal formats whose keys are in another order are one object here,
 * written as whichever came first; the Rust core keeps each as it was given.
 */
export const canonLines = (lines: Iterable<string>): string[] =>
  [...lines].map((l) => {
    const at = l.lastIndexOf(',"formats":[[');
    return at < 0 ? l : l.slice(0, at) + stableJson(JSON.parse(`{${l.slice(at + 1)}`));
  });

/**
 * Ops as comparable text. The order of writes to different cells, one after another, says
 * nothing (it's the order cells happen to be kept in), so each run of them is sorted; and so
 * are a removed sheet's cells.
 */
export function canonOps(ops: readonly Op[]): string[] {
  const key = (op: Op) => (op.kind === "setCell" || op.kind === "setFormat" ? `${op.kind} ${op.sheet} ${op.row}|${op.col}` : op.kind === "setRowFlag" ? `${op.kind} ${op.sheet} ${op.row} ${op.flag}` : null);
  const out: string[] = [];
  let run: { key: string; text: string }[] = [];
  const flush = () => {
    out.push(...run.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((x) => x.text));
    run = [];
  };
  for (const op of ops) {
    const k = key(op);
    if (k !== null) run.push({ key: k, text: stableJson(op) });
    else {
      flush();
      const byKey = <T,>(xs: [string, T][]): [string, T][] => [...xs].sort(([a], [b]) => (a < b ? -1 : 1));
      const c = op.kind === "createSheet" ? op.contents : undefined;
      out.push(stableJson(c ? { ...op, contents: { ...c, cells: byKey(c.cells), formats: byKey(c.formats), rowFlags: byKey(c.rowFlags) } } : op));
    }
  }
  flush();
  return out;
}

/** An error as comparable text: which of several full cells stops a purge isn't said the same way. */
export const canonError = (message: string): string => message.replace(/^purge: .* is not empty$/, "purge: a cell is not empty");

const canonConflict = (c: Conflict): string => (c.kind === "op" ? stableJson({ ...c, message: canonError(c.message) }) : stableJson(c));

export interface Outcome {
  inverse?: string[];
  error?: string;
}
/** What applying gave, or the error; null when this core failed by accident rather than with an OpError. */
export function outcome(f: () => readonly Op[]): Outcome | null {
  try {
    return { inverse: canonOps(f()) };
  } catch (e) {
    return e instanceof OpError || (e as { code?: string }).code === "OpError" ? { error: canonError((e as Error).message) } : null;
  }
}

export const applyRust = (doc: RustDoc, ops: readonly Op[]): Outcome | null => outcome(() => JSON.parse(doc.apply(JSON.stringify(ops))) as Op[]);

/** A rebase's result as comparable values. Conflicts are sorted: cells' come in the order they were written or kept. */
export function canonRebase(r: Pick<RebaseResult, "ops" | "origins" | "conflicts">): unknown {
  return { ops: canonOps(r.ops), origins: r.origins, conflicts: r.conflicts.map((c) => `${conflictId(c)}: ${canonConflict(c)}`).sort() };
}

/** The same rebase by the Rust core: conflicts named in `mineWins` settled for mine. */
export function rebaseRust(base: RustDoc, theirs: readonly Op[], mine: readonly Op[], mineWins: string[], mineFirst: boolean): { result: unknown; state: RustDoc } {
  const r = base.rebase(JSON.stringify(theirs), JSON.stringify(mine), mineWins, mineFirst);
  return { result: canonRebase(JSON.parse(r.result) as RebaseResult), state: r.state };
}
