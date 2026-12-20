// The document: a project's state as plain data (DESIGN §8.1). Ops apply to it, and it
// is cheap to copy, so rebase can replay two sides against a base without building
// formula engines. A Project keeps a Doc as its truth and mirrors every op into its
// workbook and engine.
//
// Rows and columns are axes of stable IDs. Deleted IDs stay in the order as tombstones,
// so formulas pointing at them show #REF! and a restore brings them back unchanged.

import { contentKey, stableJson, type Content } from "../formula/content.ts";
import { spliceIn, type ColId, type PackId, type RowId, type SheetId, type SheetKind } from "../formula/model.ts";
import { emptySchema, type Schema } from "../schema/model.ts";
import { resolveSchema, type ResolvedSchema } from "../schema/resolve.ts";
import type { Layout } from "../project/layout.ts";
import { wellFormed } from "../text.ts";
import { CellStore } from "./cellstore.ts";
import { forkMap } from "./cowmap.ts";

export type Axis = "row" | "col";

/** An op that can't apply to the document as it is. The document is unchanged. */
export class OpError extends Error {
  override name = "OpError";
}

/** User formatting for one cell (§6.7): fill, text color, bold, number format… Never validated. */
export type Format = { [k: string]: string | number | boolean };

export interface AxisDoc {
  /** Full order, tombstones included. Change it only through the helpers here and in ops.ts, which keep `index`. */
  order: string[];
  dead: Set<string>;
  /**
   * Cache: ID -> index in `order`, made on demand. It holds every ID in `order`; an index at
   * or past `stale` may be out of date (rows went in or out before it), and is worked out
   * again when asked for, from `stale` on.
   */
  index?: Map<string, number> | undefined;
  stale?: number | undefined;
  /** `index` is shared with a copy (see own): copied before it's changed. */
  indexShared?: boolean | undefined;
}

export interface SheetDoc {
  id: SheetId;
  name: string;
  pack: PackId;
  kind: SheetKind;
  rows: AxisDoc;
  cols: AxisDoc;
  /** `${row}|${col}` -> content. Absent means empty. Kept compactly, by column (cellstore.ts). */
  cells: CellStore;
  formats: Map<string, Format>;
  /** Custom layouts by type name. Types without one use the default (§6.3). */
  layouts: Map<string, Layout>;
  /** Flags on rows, by stable row ID: `keepHere` is "don't suggest moving" (§7.4). */
  rowFlags: Map<RowId, Set<RowFlag>>;
  /**
   * Its rows, columns, cells, formats, layouts and flags are shared with a copy (cloneDoc):
   * `own` copies them before a write. Not part of the document.
   */
  shared?: boolean;
}

/** A flag a row can carry. */
/**
 * A flag a row can carry: `keepHere`, "don't suggest moving" (§7.4); `wizard:<name>`, made by a
 * run of that wizard (§9.3), so the next run can go after the last one.
 */
export type RowFlag = "keepHere" | `wizard:${string}`;
export const isRowFlag = (x: unknown): x is RowFlag => x === "keepHere" || (typeof x === "string" && /^wizard:[A-Za-z_]\w*$/.test(x));

export interface PackDoc {
  id: PackId;
  name: string;
  parent: PackId | null;
}

/** An experiment's arm (§15.6): its sheets are the doc's sheets of kind "arm" whose `pack` is the arm's ID. */
export interface ArmDoc {
  id: string;
  name: string;
}

/**
 * An experiment's state (§15.6): a draft isn't exported; a live one is; an archived one ran on
 * after its good side was promoted (remediation), exported and checked as a live one.
 */
export type ExperimentState = "draft" | "live" | "archived";

/** An experiment (§15.6): arms besides control, which is the base and holds nothing. */
export interface ExperimentDoc {
  id: string;
  name: string;
  state: ExperimentState;
  arms: ArmDoc[];
}

export interface Doc {
  schema: Schema;
  packs: Map<PackId, PackDoc>;
  /** In tab order. */
  sheets: Map<SheetId, SheetDoc>;
  /** In the order they were made (§15.6). */
  experiments: Map<string, ExperimentDoc>;
}

/** The experiment an arm ID belongs to, and the arm; undefined if no experiment has it. */
export function armOf(doc: Doc, arm: string): { experiment: ExperimentDoc; arm: ArmDoc } | undefined {
  for (const x of doc.experiments.values()) {
    const a = x.arms.find((a) => a.id === arm);
    if (a) return { experiment: x, arm: a };
  }
  return undefined;
}

const copyExperiment = (x: ExperimentDoc): ExperimentDoc => ({ ...x, arms: x.arms.map((a) => ({ ...a })) });
export { copyExperiment };

export const cellKey = (row: RowId, col: ColId): string => `${row}|${col}`;
export const splitCellKey = (k: string): [RowId, ColId] => {
  const i = k.indexOf("|");
  return [k.slice(0, i), k.slice(i + 1)];
};

export function emptyDoc(schema: Schema, rootPack = "root"): Doc {
  return { schema, packs: new Map([[rootPack, { id: rootPack, name: rootPack, parent: null }]]), sheets: new Map(), experiments: new Map() };
}

export function rootPack(doc: Doc): PackId {
  for (const p of doc.packs.values()) if (p.parent === null) return p.id;
  throw new Error("no root pack");
}

export const axisOf = (s: SheetDoc, axis: Axis): AxisDoc => (axis === "row" ? s.rows : s.cols);
export const liveIds = (a: AxisDoc): string[] => a.order.filter((id) => !a.dead.has(id));

function indexOf(a: AxisDoc): Map<string, number> {
  if (!a.index) {
    a.index = new Map(a.order.map((id, i) => [id, i]));
    a.indexShared = false;
    a.stale = undefined;
  }
  return a.index;
}

/** The index, to change: copied first if a copy of the axis shares it. */
function writable(a: AxisDoc): Map<string, number> {
  if (a.indexShared) {
    a.index = new Map(a.index);
    a.indexShared = false;
  }
  return a.index!;
}

/** An ID's index in `order`, -1 if it isn't there: as kept, unless out of date (then the rest are worked out again). */
function placeOf(a: AxisDoc, id: string): number {
  const m = indexOf(a);
  const i = m.get(id);
  if (i === undefined) return -1;
  if (a.order[i] === id) return i;
  const w = writable(a);
  for (let j = a.stale ?? 0; j < a.order.length; j++) w.set(a.order[j]!, j);
  a.stale = undefined;
  return w.get(id)!;
}

/** Positions from `i` on may now be out of date. */
const staleFrom = (a: AxisDoc, i: number): void => void (a.stale = Math.min(a.stale ?? Infinity, i));

/**
 * Put `ids` right after `after` (null: at the start), keeping the index: the new IDs get
 * theirs, and those after them are out of date (but still there). A row inserted after the
 * last one inserted, as when entities are created one after another, costs the rows after it
 * shifting, not the whole index made again.
 */
export function insertInto(a: AxisDoc, after: string | null, ids: readonly string[]): void {
  const at = after === null ? 0 : placeOf(a, after) + 1;
  if (at === 0 && after !== null) throw new Error(`no anchor ${after}`);
  spliceIn(a.order, at, ids);
  if (!a.index) return;
  const w = writable(a);
  ids.forEach((id, k) => w.set(id, at + k));
  if (at + ids.length < a.order.length) staleFrom(a, at + ids.length);
}

/** Take an ID out of `order`, keeping the index; its old index. */
export function takeOut(a: AxisDoc, id: string): number {
  const i = placeOf(a, id);
  a.order.splice(i, 1);
  writable(a).delete(id);
  if (i < a.order.length) staleFrom(a, i);
  return i;
}
/** A sheet that's about to be written: its parts, if shared with a copy, are copied first. */
export function own(s: SheetDoc): SheetDoc {
  if (!s.shared) return s;
  // Each keeps the other's index, if it has one, until either changes it: a large sheet's takes a while to make again.
  const axis = (a: AxisDoc): AxisDoc => {
    if (a.index) a.indexShared = true;
    return { order: [...a.order], dead: new Set(a.dead), index: a.index, stale: a.stale, indexShared: a.index !== undefined };
  };
  s.rows = axis(s.rows);
  s.cols = axis(s.cols);
  // Cells and formats can be large: copy-on-write maps, which copy only their recent changes.
  s.cells = s.cells.fork();
  s.formats = forkMap(s.formats);
  s.layouts = new Map(s.layouts);
  s.rowFlags = new Map([...s.rowFlags].map(([r, f]) => [r, new Set(f)]));
  s.shared = false;
  return s;
}

/**
 * What a sheet holds, as plain data an op can carry: a removed sheet's contents, so undoing
 * the removal (a createSheet with them) brings it all back at once.
 */
export interface SheetContents {
  rows: { order: string[]; dead: string[] };
  cols: { order: string[]; dead: string[] };
  cells: [string, Content][];
  formats: [string, Format][];
  layouts: [string, Layout][];
  rowFlags: [RowId, RowFlag[]][];
}

/** A sheet's contents, or null when it has none (no rows, columns or layouts). */
export function sheetContents(s: SheetDoc): SheetContents | null {
  if (!s.rows.order.length && !s.cols.order.length && !s.layouts.size) return null;
  const axis = (a: AxisDoc) => ({ order: [...a.order], dead: a.order.filter((id) => a.dead.has(id)) });
  return {
    rows: axis(s.rows),
    cols: axis(s.cols),
    cells: [...s.cells].filter(([, c]) => c !== null),
    formats: [...s.formats],
    layouts: [...s.layouts],
    rowFlags: [...s.rowFlags].filter(([, f]) => f.size).map(([r, f]) => [r, [...f]]),
  };
}

/**
 * Put `key` right after `after` in a map's order (null: just before the first entry `group`
 * says is its sibling), keeping the rest as they are. The map is reordered in place.
 */
export function placeInMap<K, V>(map: Map<K, V>, key: K, after: K | null, group: (v: V) => boolean): void {
  const v = map.get(key);
  if (v === undefined) return;
  const rest = [...map].filter(([k]) => k !== key);
  let i: number;
  if (after !== null) i = rest.findIndex(([k]) => k === after) + 1;
  else {
    i = rest.findIndex(([, x]) => group(x));
    if (i < 0) i = rest.length;
  }
  rest.splice(i, 0, [key, v]);
  map.clear();
  for (const [k, x] of rest) map.set(k, x);
}

/** The entry before `key` among those `group` says are its siblings, in map order; null if first. */
export function siblingBefore<K, V>(map: Map<K, V>, key: K, group: (v: V) => boolean): K | null {
  let prev: K | null = null;
  for (const [k, v] of map) {
    if (k === key) return prev;
    if (group(v)) prev = k;
  }
  return null;
}

/** Position in the full order, or -1. */
export const posIn = (a: AxisDoc, id: string): number => placeOf(a, id);
export const hasId = (a: AxisDoc, id: string): boolean => indexOf(a).has(id);
export const isLive = (a: AxisDoc, id: string): boolean => !a.dead.has(id) && hasId(a, id);

/**
 * A copy of a document. Copy-on-write by sheet: each sheet's rows, columns, cells and the
 * rest are shared with the original until either writes to that sheet (ops.ts takes each
 * sheet it writes through `own`), so copying a large document costs little, and a change
 * copies only the sheets it touches.
 */
export function cloneDoc(doc: Doc): Doc {
  const sheets = new Map<SheetId, SheetDoc>();
  for (const [id, s] of doc.sheets) {
    s.shared = true;
    sheets.set(id, { ...s });
  }
  const packs = new Map<PackId, PackDoc>();
  for (const [id, p] of doc.packs) packs.set(id, { ...p });
  return { schema: doc.schema, packs, sheets, experiments: new Map([...doc.experiments].map(([k, x]) => [k, copyExperiment(x)])) };
}

/** Each pack's place among its parent's packs (their order is part of the document; packs under different parents don't compare). */
function packPlaces(doc: Doc): Map<PackId, number> {
  const n = new Map<PackId | null, number>();
  const out = new Map<PackId, number>();
  for (const p of doc.packs.values()) {
    const i = n.get(p.parent) ?? 0;
    out.set(p.id, i);
    n.set(p.parent, i + 1);
  }
  return out;
}

/** A plain, ordered form of the document, for comparing and printing. */
export function canonDoc(doc: Doc): unknown {
  const sorted = <V>(m: Map<string, V>, f: (v: V) => unknown) =>
    [...m].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => [k, f(v)]);
  return {
    schema: stableJson(doc.schema),
    packs: sorted(doc.packs, (p) => [p.name, p.parent, packPlaces(doc).get(p.id)]),
    experiments: [...doc.experiments.values()].map((x) => stableJson(x)),
    sheets: [...doc.sheets.values()].map((s) => ({
      id: s.id,
      name: s.name,
      pack: s.pack,
      kind: s.kind,
      rows: s.rows.order.map((r) => (s.rows.dead.has(r) ? `~${r}` : r)),
      cols: s.cols.order.map((c) => (s.cols.dead.has(c) ? `~${c}` : c)),
      cells: sorted(s.cells, contentKey),
      formats: sorted(s.formats, stableJson),
      layouts: sorted(s.layouts, stableJson),
      rowFlags: sorted(s.rowFlags, (f) => [...f].sort()),
    })),
  };
}

/**
 * Whether two documents are the same: what comparing their canonDoc()s says, without
 * building them. Cells still the same object (cloneDoc keeps them) aren't compared as JSON,
 * and it stops at the first difference, so it costs little more than walking the cells.
 */
export function docsEqual(a: Doc, b: Doc): boolean {
  if (a === b) return true;
  if (a.schema !== b.schema && stableJson(a.schema) !== stableJson(b.schema)) return false;
  if (a.packs.size !== b.packs.size) return false;
  const pa = packPlaces(a), pb = packPlaces(b);
  for (const [id, p] of a.packs) {
    const q = b.packs.get(id);
    if (!q || q.name !== p.name || q.parent !== p.parent || pa.get(id) !== pb.get(id)) return false;
  }
  if (stableJson([...a.experiments.values()]) !== stableJson([...b.experiments.values()])) return false;
  if (a.sheets.size !== b.sheets.size) return false;
  const others = b.sheets.values();
  for (const s of a.sheets.values()) {
    const t = others.next().value!; // in order, as canonDoc lists them
    if (s.id !== t.id || s.name !== t.name || s.pack !== t.pack || s.kind !== t.kind) return false;
    // Parts still shared between copies (cloneDoc) are the same without looking.
    if ((s.rows !== t.rows && !sameAxis(s.rows, t.rows)) || (s.cols !== t.cols && !sameAxis(s.cols, t.cols))) return false;
    if (s.cells !== t.cells && !sameEntries(s.cells, t.cells, (x, y) => contentKey(x) === contentKey(y))) return false;
    if (s.formats !== t.formats && !sameEntries(s.formats, t.formats, (x, y) => stableJson(x) === stableJson(y))) return false;
    if (s.layouts !== t.layouts && !sameEntries(s.layouts, t.layouts, (x, y) => stableJson(x) === stableJson(y))) return false;
    if (s.rowFlags !== t.rowFlags && !sameEntries(s.rowFlags, t.rowFlags, (x, y) => x.size === y.size && [...x].every((f) => y.has(f)))) return false;
  }
  return true;
}

/** The same order, with the same of it deleted (what canonDoc writes as `~id`). */
function sameAxis(a: AxisDoc, b: AxisDoc): boolean {
  if (a.order.length !== b.order.length) return false;
  for (let i = 0; i < a.order.length; i++) {
    const x = a.order[i]!;
    if (x !== b.order[i] || a.dead.has(x) !== b.dead.has(x)) return false;
  }
  return true;
}

function sameEntries<V>(a: Map<string, V>, b: Map<string, V>, same: (x: V, y: V) => boolean): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k)) return false;
    const w = b.get(k)!;
    if (v !== w && !same(v, w)) return false;
  }
  return true;
}

const resolved = new WeakMap<Schema, ResolvedSchema>();
/** The resolved form of a doc's schema, cached per schema object (schemas are replaced, never mutated). */
export function resolvedSchema(doc: Doc): ResolvedSchema {
  return resolvedOf(doc.schema);
}

/** The resolved form of a schema, cached per schema object. */
export function resolvedOf(schema: Schema): ResolvedSchema {
  let r = resolved.get(schema);
  if (!r) resolved.set(schema, (r = resolveSchema(schema)));
  return r;
}

/** Seed the cache with a schema that was resolved elsewhere (it may carry parse issues). */
export function primeResolved(schema: ResolvedSchema): void {
  resolved.set(schema.schema, schema);
}

// ------------------------------------------------------------ as JSON

/**
 * The version of DocJson this Sapwood writes. A change to the form is a new version, with a
 * step in DOC_STEPS that turns the one before into it: older documents (project files, and the
 * server's snapshots) are read through the steps, and newer ones refused.
 */
export const DOC_VERSION = 3;

/**
 * Steps between versions: DOC_STEPS[n] turns a version n document into version n + 1. Never changed once released.
 * A step works on the whole-JSON form; a change to the lines form (doclines.ts) will need a step for its lines too.
 */
const DOC_STEPS: Record<number, (json: Record<string, unknown>) => Record<string, unknown>> = {
  // 2 (2026-12-02): the lines form (doclines.ts) for files and snapshots. The document itself didn't change.
  1: (j) => j,
  // 3 (2026-12-12): experiments (§15.6), and sheets of kind "arm". None before.
  2: (j) => ({ ...j, experiments: [] }),
};

/**
 * A document as JSON, exactly: tombstones, cell contents (formulas as bound expressions,
 * over stable row and column IDs), formats and layouts. For a project kept in a file.
 */
export interface DocJson {
  format: "sapwood-doc";
  version: typeof DOC_VERSION;
  schema: Schema;
  packs: PackDoc[];
  experiments: ExperimentDoc[];
  sheets: {
    id: SheetId;
    name: string;
    pack: PackId;
    kind: SheetKind;
    rows: { order: string[]; dead: string[] };
    cols: { order: string[]; dead: string[] };
    /** [row|col key, content], in key order. */
    cells: [string, Content][];
    formats: [string, Format][];
    layouts: [string, Layout][];
    /** [row, flags]; absent in documents from before row flags. */
    rowFlags?: [string, RowFlag[]][];
  }[];
}

export function docToJson(doc: Doc): DocJson {
  const sorted = <V>(m: Map<string, V>): [string, V][] => [...m].filter(([, v]) => v !== null).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  const axis = (a: AxisDoc) => ({ order: [...a.order], dead: a.order.filter((id) => a.dead.has(id)) });
  return {
    format: "sapwood-doc",
    version: DOC_VERSION,
    schema: doc.schema,
    packs: [...doc.packs.values()].map((p) => ({ ...p })),
    experiments: [...doc.experiments.values()].map(copyExperiment),
    sheets: [...doc.sheets.values()].map((s) => ({
      id: s.id,
      name: s.name,
      pack: s.pack,
      kind: s.kind,
      rows: axis(s.rows),
      cols: axis(s.cols),
      cells: sorted(s.cells),
      formats: sorted(s.formats),
      layouts: sorted(s.layouts),
      rowFlags: [...s.rowFlags].filter(([, f]) => f.size).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([r, f]) => [r, [...f].sort()]),
    })),
  };
}

/** A document's JSON at DOC_VERSION: an older one is taken through the steps; a newer one is refused. */
export function upgradeDocJson(json: unknown, steps: Record<number, (json: Record<string, unknown>) => Record<string, unknown>> = DOC_STEPS, latest: number = DOC_VERSION): DocJson {
  let j = json as Record<string, unknown> | null;
  if (!j || typeof j !== "object" || j.format !== "sapwood-doc") throw new Error("Not a Sapwood document");
  const version = j.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw new Error(`Unreadable Sapwood document version: ${String(version)}`);
  if (version > latest) throw new Error(`This Sapwood document is version ${version}; this Sapwood reads up to version ${latest}. Use a newer Sapwood.`);
  for (let v = version; v < latest; v++) {
    const step = steps[v];
    if (!step) throw new Error(`No step from Sapwood document version ${v} to ${v + 1}`);
    j = { ...step(j), version: v + 1 };
  }
  return j as unknown as DocJson;
}

export function docFromJson(json: unknown): Doc {
  const j: Partial<DocJson> = upgradeDocJson(wellFormed(json));
  const axis = (a: { order: string[]; dead: string[] }): AxisDoc => ({ order: [...a.order], dead: new Set(a.dead) });
  return {
    // Sections added since (wizards) are missing from older documents: empty, then.
    schema: { ...emptySchema(), ...j.schema! },
    packs: new Map(j.packs!.map((p) => [p.id, { ...p }])),
    experiments: new Map((j.experiments ?? []).map((x) => [x.id, copyExperiment(x)])),
    sheets: new Map(
      j.sheets!.map((s) => [
        s.id,
        { id: s.id, name: s.name, pack: s.pack, kind: s.kind, rows: axis(s.rows), cols: axis(s.cols), cells: new CellStore(s.cells), formats: internedFormats(s.formats), layouts: new Map(s.layouts), rowFlags: new Map((s.rowFlags ?? []).map(([r, f]) => [r, new Set(f)])) },
      ]),
    ),
  };
}

/**
 * Formats as they're stored: one equal to the last one given is that one, so a row's
 * translations, each holding the same stale mark (§15.5), share one object instead of 15.
 * Shared ones are frozen: a stored format is replaced, never changed in place.
 */
export function formatInterner(): (f: Format) => Format {
  let last: Format | null = null;
  return (f) => {
    if (last !== null && sameFlat(f, last)) return last;
    return (last = Object.isFrozen(f) ? f : Object.freeze({ ...f }));
  };
}

/** The same keys with the same values, compared as stableJson would compare them; without serializing either (12M of them on a large project). */
function sameFlat(a: Format, b: Format): boolean {
  if (a === b) return true;
  let n = 0;
  for (const k in a) {
    const x = a[k];
    const y = b[k];
    if (x !== y && (typeof x !== "object" || x === null || typeof y !== "object" || y === null || stableJson(x) !== stableJson(y))) return false;
    n++;
  }
  for (const k in b) if (--n < 0 || !(k in a)) return false;
  return n === 0;
}

function internedFormats(entries: Iterable<[string, Format]>): Map<string, Format> {
  const intern = formatInterner();
  const out = new Map<string, Format>();
  for (const [k, f] of entries) out.set(k, intern(f));
  return out;
}
