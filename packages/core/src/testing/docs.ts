// Documents as this core holds them (ops/doc.ts), changed by the Rust core: for tests that make a
// document by hand and look inside it. Each op, rebase and comparison is the Rust core's; the
// document is read back from its lines.

import { OpError, type Doc } from "../ops/doc.ts";
import { docFromLines } from "../ops/doclines.ts";
import type { Op } from "../ops/ops.ts";
import type { Conflict } from "../ops/rebase.ts";
import type { RustDoc } from "../rust.ts";
import { toRust } from "./rust.ts";
import { rebase as rustRebase, rust } from "./sapwood.ts";

export const rustDoc = (doc: Doc): RustDoc => toRust(rust(), doc);
export const fromRust = (doc: RustDoc): Doc => docFromLines(doc.lines());

/** Ops applied to a document, in place, all or none: their inverse. */
export function applyOps(doc: Doc, ops: readonly Op[]): Op[] {
  const r = rustDoc(doc);
  let inverse: Op[];
  try {
    inverse = JSON.parse(r.apply(JSON.stringify(ops))) as Op[];
  } catch (e) {
    throw new OpError((e as Error).message);
  }
  Object.assign(doc, fromRust(r));
  return inverse;
}
export const applyOp = (doc: Doc, op: Op): Op[] => applyOps(doc, [op]);

/** Mine rebased onto theirs, each conflict settled as `resolve` says: the head as a document. */
export function rebase(base: Doc, theirs: readonly Op[], mine: readonly Op[], resolve: (c: Conflict) => "mine" | "theirs" = () => "theirs", opts: { mineFirst?: boolean } = {}) {
  const r = rustRebase(base, theirs, mine, resolve, opts);
  return { ...r, rust: r.state, state: fromRust(r.state) };
}

/** Whether two documents are the same, as the Rust core compares them. */
export const sameDoc = (a: Doc, b: Doc): boolean => rustDoc(a).same(rustDoc(b));

/** The ops that put `a`'s sheets, packs and schema in `b`'s order: null where they're the same. */
export function reconcile(a: Doc, b: Doc): Op[] | null {
  const r = rustDoc(a).reconcile(rustDoc(b));
  return r === null ? null : (JSON.parse(r) as Op[]);
}
