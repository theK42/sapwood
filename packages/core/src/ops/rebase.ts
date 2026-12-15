// Rebase a task's ops ("mine") onto a branch head that has moved on ("theirs"). Both
// sequences were written against the same base. This is S3's algorithm on the real
// document; docs/spikes/S3-op-rebase.md has the reasoning.
//
// Conflicts are decided on each side's net effect, a three-way comparison of base,
// mine and theirs, so writing a cell and then writing it back is not a change. The
// rebased ops are then produced op by op against the head, so a task keeps its own
// history (undo, per-op blame):
//
//  - Cell writes on cells theirs also changed are dropped, then re-added as a fix-up
//    only where a conflict is resolved for mine.
//  - Inserts and moves keep their anchor row. Rows theirs placed at the same anchor
//    stay first: the earlier-landed side goes first (DESIGN §8.5).
//  - renameId is an intent op (§8.2). It is re-run against the head, so it also
//    rewrites references theirs added.
//  - Formats are last-write-wins, and mine lands last.
//  - Sheet, pack and layout ops are last-write-wins too. One that no longer applies
//    (say, a sheet name theirs took) is dropped and reported as an `op` conflict.
//  - Schema ops work like cells and rows, on schema nodes by stable ID: one property
//    changed differently by both sides conflicts, and so does a definition or field one
//    side removed and the other changed. Lists of names (enum members, traits, union
//    variants) merge item by item instead, so two tasks adding members keep both.
//    Fields added at the same place keep the earlier-landed side first. renameType,
//    renameField and renameEnumMember are intent ops, re-run on the head.

import { contentKey, stableJson, type Content } from "../formula/content.ts";
import type { PackId, SheetId } from "../formula/model.ts";
import {
  axisOf, cellKey, cloneDoc, hasId, isLive, posIn, sheetContents, siblingBefore, splitCellKey,
  type Axis, type Doc, type Format, type SheetDoc,
} from "./doc.ts";
import { differingKeys } from "./cowmap.ts";
import { applyOp, OpError, type Op } from "./ops.ts";
import type { Id } from "../schema/model.ts";
import { isSection, LIST_KEYS, mapDefNames, mergeList, propsOf, schemaNodes, siblings, subtreeIds, type SchemaParent } from "./schema.ts";

export type Side = "mine" | "theirs";

export type Conflict =
  | { kind: "cell"; sheet: SheetId; row: string; col: string; base: Content; mine: Content; theirs: Content }
  | { kind: "deleted"; sheet: SheetId; axis: Axis; id: string; deletedBy: Side }
  | { kind: "move"; sheet: SheetId; axis: Axis; id: string; mine: string | null; theirs: string | null }
  | { kind: "rename"; from: string; mine: string; theirs: string }
  /** Both sides set one property of a schema node (a field's type, a type's name…) differently. */
  | { kind: "schema"; id: Id; key: string; base: unknown; mine: unknown; theirs: unknown }
  /** One side removed a schema definition or field that the other changed (or added fields to). */
  | { kind: "schemaDeleted"; id: Id; deletedBy: Side }
  /** Both sides renamed the same enum member to different names. */
  | { kind: "enumRename"; enum: Id; from: string; mine: string; theirs: string }
  /** One side removed a sheet that the other changed. `name` is the sheet's name in the base. */
  | { kind: "sheetDeleted"; sheet: SheetId; name: string; deletedBy: Side }
  /** One of mine's ops no longer applies on the head. It is dropped. */
  | { kind: "op"; op: Op; message: string };

export type Resolve = (c: Conflict) => Side;

/** What one side's ops did, relative to the base. */
export interface Analysis {
  final: Doc;
  /** Net cell changes: `${sheet}/${row}|${col}` -> final content. */
  cells: Map<string, Content>;
  formats: Map<string, Format | null>;
  /** `${sheet}/${axis}/${id}` for base rows and columns that are gone (deleted or purged). */
  deleted: Set<string>;
  /** Base rows and columns with a net cell change, or that were moved. */
  edited: Set<string>;
  /** Moved base rows and columns -> the anchor of their last move. */
  moved: Map<string, string | null>;
  /** Every row or column placed by an insert or move -> the anchor it was placed at. */
  placed: Map<string, string | null>;
  /** Base ID -> what it was finally renamed to. */
  renames: Map<string, string>;
  /** Net changes to properties of base schema nodes: `${id}#${key}` -> final value (undefined: cleared). */
  schema: Map<string, unknown>;
  /** Base schema nodes that are gone. */
  schemaDeleted: Set<Id>;
  /** Schema nodes with a net change of their own or to their fields (added ones included). */
  schemaEdited: Set<Id>;
  /** Schema nodes added -> the sibling they were added after. */
  schemaPlaced: Map<Id, Id | null>;
  /** Schema nodes moved among their siblings. */
  schemaMoved: Set<Id>;
  /** `${enum}/${base member}` -> what it was finally renamed to. */
  enumRenames: Map<string, string>;
  /** Base sheets that are gone. */
  sheetsDeleted: Set<SheetId>;
  /** Base sheets still there with a change to what they hold: cells, formats, rows or columns, layouts or row flags. */
  sheetsEdited: Set<SheetId>;
}

const axisKey = (sheet: SheetId, axis: Axis, id: string) => `${sheet}/${axis}/${id}`;
const cellAt = (sheet: SheetId, row: string, col: string) => `${sheet}/${cellKey(row, col)}`;
const splitAt = (k: string): [SheetId, string] => {
  const i = k.indexOf("/");
  return [k.slice(0, i), k.slice(i + 1)];
};
const START = "^"; // the anchor "before everything"

export function analyze(base: Doc, ops: readonly Op[]): Analysis {
  const final = cloneDoc(base);
  const moved = new Map<string, string | null>();
  const placed = new Map<string, string | null>();
  const renames = new Map<string, string>(); // current name -> base name
  const enumRenames = new Map<string, string>(); // `${enum}/${current}` -> base member
  const schemaPlaced = new Map<Id, Id | null>();
  const schemaMoved = new Set<Id>();
  for (const op of ops) {
    if (op.kind === "addSchema") schemaPlaced.set(op.def.id, op.after);
    if (op.kind === "moveSchema") schemaMoved.add(op.id);
    if (op.kind === "renameEnumMember") {
      const origin = enumRenames.get(`${op.enum}/${op.from}`) ?? op.from;
      enumRenames.delete(`${op.enum}/${op.from}`);
      enumRenames.set(`${op.enum}/${op.to}`, origin);
    }
    if (op.kind === "move" || op.kind === "insert") {
      const b = base.sheets.get(op.sheet);
      for (const id of op.ids) {
        placed.set(axisKey(op.sheet, op.axis, id), op.after);
        if (op.kind === "move" && b && hasId(axisOf(b, op.axis), id)) moved.set(axisKey(op.sheet, op.axis, id), op.after);
      }
    }
    if (op.kind === "renameId") {
      const origin = renames.get(op.from) ?? op.from;
      renames.delete(op.from);
      renames.set(op.to, origin);
    }
    applyOp(final, op);
  }

  const cells = new Map<string, Content>();
  const formats = new Map<string, Format | null>();
  const deleted = new Set<string>();
  const edited = new Set<string>();
  // Only a row or column a delete or purge names can be gone, unless its sheet was removed and
  // made again: so the others, millions on a large project, aren't each looked at.
  const named = new Map<string, Set<string>>();
  const remade = new Set<SheetId>();
  for (const op of ops) {
    if (op.kind === "delete" || op.kind === "purge") {
      const k = `${op.sheet}/${op.axis}`;
      let ids = named.get(k);
      if (!ids) named.set(k, (ids = new Set()));
      for (const id of op.ids) ids.add(id);
    }
    if (op.kind === "createSheet" || op.kind === "removeSheet") remade.add(op.sheet);
  }
  for (const [id, b] of base.sheets) {
    const f = final.sheets.get(id);
    if (!f) continue;
    for (const axis of ["row", "col"] as const) {
      const ba = axisOf(b, axis), fa = axisOf(f, axis);
      const ids = remade.has(id) ? ba.order : [...(named.get(`${id}/${axis}`) ?? [])].filter((x) => hasId(ba, x)).sort((x, y) => posIn(ba, x) - posIn(ba, y));
      for (const x of ids) if (!ba.dead.has(x) && !isLive(fa, x)) deleted.add(axisKey(id, axis, x));
    }
    // cloneDoc keeps the cells' objects, so one that's still the same object is unchanged:
    // only the few that were written are compared as JSON.
    const cell = (k: string) => {
      const v = f.cells.get(k) ?? null;
      const was = b.cells.get(k) ?? null;
      if (v === was || contentKey(v) === contentKey(was)) return;
      cells.set(`${id}/${k}`, v);
      const [r, c] = splitCellKey(k);
      edited.add(axisKey(id, "row", r));
      edited.add(axisKey(id, "col", c));
    };
    // Copies share their cells but for what each changed (cowmap.ts): only those can differ.
    const changedCells = differingKeys(f.cells, b.cells);
    if (changedCells) for (const k of changedCells) cell(k);
    else {
      for (const k of f.cells.keys()) cell(k);
      for (const k of b.cells.keys()) if (!f.cells.has(k)) cell(k);
    }
    const format = (k: string) => {
      const v = f.formats.get(k) ?? null;
      const was = b.formats.get(k) ?? null;
      if (v !== was && stableJson(v) !== stableJson(was)) formats.set(`${id}/${k}`, v);
    };
    const changedFormats = differingKeys(f.formats, b.formats);
    if (changedFormats) for (const k of changedFormats) format(k);
    else {
      for (const k of f.formats.keys()) format(k);
      for (const k of b.formats.keys()) if (!f.formats.has(k)) format(k);
    }
  }
  for (const k of moved.keys()) edited.add(k);
  const sheetsDeleted = new Set<SheetId>();
  const sheetsEdited = new Set<SheetId>();
  for (const k of [...cells.keys(), ...formats.keys(), ...deleted, ...placed.keys()]) sheetsEdited.add(splitAt(k)[0]);
  for (const [id, b] of base.sheets) {
    const f = final.sheets.get(id);
    if (!f) {
      sheetsDeleted.add(id);
      sheetsEdited.delete(id);
      continue;
    }
    const flags = (s: SheetDoc) => stableJson([...s.rowFlags].filter(([, x]) => x.size).map(([r, x]) => [r, [...x].sort()]).sort(([x], [y]) => (x! < y! ? -1 : x! > y! ? 1 : 0)));
    const layouts = (s: SheetDoc) => stableJson([...s.layouts].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
    if (b.layouts !== f.layouts && layouts(b) !== layouts(f)) sheetsEdited.add(id);
    if (b.rowFlags !== f.rowFlags && flags(b) !== flags(f)) sheetsEdited.add(id);
  }
  const finalRenames = new Map<string, string>();
  for (const [to, from] of renames) if (to !== from) finalRenames.set(from, to);
  const finalEnumRenames = new Map<string, string>();
  for (const [k, from] of enumRenames) {
    const [e, to] = splitAt(k);
    if (to !== from) finalEnumRenames.set(`${e}/${from}`, to);
  }
  return { final, cells, formats, deleted, edited, moved, placed, renames: finalRenames, ...schemaDiff(base, final), schemaPlaced, schemaMoved, enumRenames: finalEnumRenames, sheetsDeleted, sheetsEdited };
}

/** What changed in the schema between two documents, node by node. */
function schemaDiff(base: Doc, final: Doc): Pick<Analysis, "schema" | "schemaDeleted" | "schemaEdited"> {
  const b = schemaNodes(base.schema);
  const f = schemaNodes(final.schema);
  const schema = new Map<string, unknown>();
  const schemaDeleted = new Set<Id>();
  const schemaEdited = new Set<Id>();
  const edit = (id: Id, parent: SchemaParent) => {
    schemaEdited.add(id);
    if (!isSection(parent)) schemaEdited.add(parent);
  };
  for (const [id, bn] of b) {
    const fn = f.get(id);
    if (!fn) {
      schemaDeleted.add(id);
      continue;
    }
    const bp = propsOf(bn.def);
    const fp = propsOf(fn.def);
    for (const k of new Set([...Object.keys(bp), ...Object.keys(fp)]))
      if (stableJson(bp[k]) !== stableJson(fp[k])) {
        schema.set(`${id}#${k}`, fp[k]);
        edit(id, bn.parent);
      }
  }
  for (const [id, fn] of f) if (!b.has(id) && !isSection(fn.parent)) edit(fn.parent, "types");
  return { schema, schemaDeleted, schemaEdited };
}

/** The conflicts of DESIGN §8.5, from both sides' net effects. Symmetric in the two sides. */
export function detect(mine: Analysis, theirs: Analysis, base: Doc): Conflict[] {
  const out: Conflict[] = [];
  const goneEither = (k: string) => mine.deleted.has(k) || theirs.deleted.has(k);

  for (const [k, m] of mine.cells) {
    const t = theirs.cells.get(k);
    if (t === undefined || contentKey(t) === contentKey(m)) continue;
    const [sh, rc] = splitAt(k);
    const [row, col] = splitCellKey(rc);
    if (goneEither(axisKey(sh, "row", row)) || goneEither(axisKey(sh, "col", col))) continue;
    out.push({ kind: "cell", sheet: sh, row, col, base: base.sheets.get(sh)?.cells.get(rc) ?? null, mine: m, theirs: t });
  }
  for (const [by, other, side] of [[theirs, mine, "theirs"], [mine, theirs, "mine"]] as const)
    for (const k of by.deleted) {
      if (other.deleted.has(k) || !other.edited.has(k)) continue;
      const [sh, axis, id] = k.split("/") as [string, Axis, string];
      out.push({ kind: "deleted", sheet: sh, axis, id, deletedBy: side });
    }
  for (const [by, other, side] of [[theirs, mine, "theirs"], [mine, theirs, "mine"]] as const)
    for (const sheet of by.sheetsDeleted) {
      if (other.sheetsDeleted.has(sheet) || !other.sheetsEdited.has(sheet)) continue;
      out.push({ kind: "sheetDeleted", sheet, name: base.sheets.get(sheet)!.name, deletedBy: side });
    }
  for (const [k, m] of mine.moved) {
    if (!theirs.moved.has(k) || goneEither(k)) continue;
    const t = theirs.moved.get(k)!;
    if (t === m) continue;
    const [sh, axis, id] = k.split("/") as [string, Axis, string];
    out.push({ kind: "move", sheet: sh, axis, id, mine: m, theirs: t });
  }
  for (const [from, m] of mine.renames) {
    const t = theirs.renames.get(from);
    if (t !== undefined && t !== m) out.push({ kind: "rename", from, mine: m, theirs: t });
  }

  // Schema: properties, then removals against changes, then enum member renames.
  const nodes = schemaNodes(base.schema);
  const goneSchema = (id: Id) => mine.schemaDeleted.has(id) || theirs.schemaDeleted.has(id);
  for (const [k, m] of mine.schema) {
    if (!theirs.schema.has(k)) continue;
    const t = theirs.schema.get(k);
    const i = k.lastIndexOf("#");
    const id = k.slice(0, i);
    const key = k.slice(i + 1);
    if (LIST_KEYS.has(key) || stableJson(t) === stableJson(m) || goneSchema(id)) continue;
    out.push({ kind: "schema", id, key, base: nodes.get(id)!.def[key], mine: m, theirs: t });
  }
  for (const [by, other, side] of [[theirs, mine, "theirs"], [mine, theirs, "mine"]] as const)
    for (const id of by.schemaDeleted) {
      if (other.schemaDeleted.has(id) || !other.schemaEdited.has(id)) continue;
      const parent = nodes.get(id)!.parent;
      if (!isSection(parent) && by.schemaDeleted.has(parent)) continue; // reported on the definition
      out.push({ kind: "schemaDeleted", id, deletedBy: side });
    }
  for (const [k, m] of mine.enumRenames) {
    const t = theirs.enumRenames.get(k);
    if (t === undefined || t === m) continue;
    const [e, from] = splitAt(k);
    out.push({ kind: "enumRename", enum: e, from, mine: m, theirs: t });
  }
  return out;
}

/** A side-independent name for a conflict, for comparing detections. */
export function conflictId(c: Conflict, swap = false): string {
  const side = (s: Side): Side => (swap ? (s === "mine" ? "theirs" : "mine") : s);
  switch (c.kind) {
    case "cell":
      return `cell ${c.sheet}/${c.row}|${c.col}`;
    case "deleted":
      return `deleted ${c.sheet}/${c.axis}/${c.id} by ${side(c.deletedBy)}`;
    case "move":
      return `move ${c.sheet}/${c.axis}/${c.id}`;
    case "rename":
      return `rename ${c.from}`;
    case "sheetDeleted":
      return `sheetDeleted ${c.sheet} by ${side(c.deletedBy)}`;
    case "schema":
      return `schema ${c.id}#${c.key}`;
    case "schemaDeleted":
      return `schemaDeleted ${c.id} by ${side(c.deletedBy)}`;
    case "enumRename":
      return `enumRename ${c.enum}/${c.from}`;
    case "op":
      return `op ${stableJson(c.op)}`;
  }
}

export interface RebaseResult {
  /** Mine, rewritten to apply on top of theirs. */
  ops: Op[];
  /**
   * For each of `ops`, the index in `mine` of the op it came from, or null for an op that
   * settles a conflict (a restored row, a fix-up for a cell resolved as mine). They are in
   * order, so a caller can regroup the ops into the changes mine was written as.
   */
  origins: (number | null)[];
  conflicts: Conflict[];
  /** The head with the rebased ops applied. */
  state: Doc;
}

export interface RebaseOptions {
  /**
   * Count mine as the side that landed first, though it is rebased over theirs: its rows
   * go before theirs' at the same spot, theirs wins last-write-wins ties, and a row both
   * deleted keeps mine's contents. With conflicts settled the same way, rebasing B over A
   * and rebasing A over B with this set end in exactly the same document.
   */
  mineFirst?: boolean;
}

/**
 * Rebase `mine` onto `theirs`; both were written against `base`. Each conflict is
 * settled by `resolve` (default: keep theirs, i.e. the head as landed).
 */
export function rebase(base: Doc, theirs: readonly Op[], mine: readonly Op[], resolve: Resolve = () => "theirs", opts: RebaseOptions = {}): RebaseResult {
  const mineFirst = opts.mineFirst ?? false;
  const T = analyze(base, theirs);
  const M = analyze(base, mine);
  const conflicts = detect(M, T, base);
  const cur = cloneDoc(T.final);
  const out: Op[] = [];
  const origins: (number | null)[] = [];
  let origin: number | null = null; // the op of mine being replayed, if any
  const emit = (op: Op) => {
    applyOp(cur, op);
    out.push(op);
    origins.push(origin);
  };
  const sheetOf = (id: SheetId): SheetDoc | undefined => cur.sheets.get(id);

  const noDelete = new Set<string>(); // rows and columns mine must not delete or purge
  const noMove = new Set<string>(); // ... or move
  const restore: { sheet: SheetId; axis: Axis; id: string }[] = [];
  const renameSwap = new Map<string, Op | null>(); // mine's renames: replaced or dropped
  const swapped = new Set<string>();
  const fixups: Extract<Conflict, { kind: "cell" }>[] = [];
  const schemaFixups: Extract<Conflict, { kind: "schema" }>[] = [];
  const schemaSide = new Map<string, Side>(); // `${id}#${key}` -> the side that won it
  const schemaKeep = new Set<Id>(); // schema nodes mine must not remove
  const schemaRestore: Id[] = []; // ... or must bring back
  const enumSwap = new Map<string, Op | null>();
  // Sheets theirs removed: mine's ops on them are dropped, unless mine keeps the sheet (it
  // comes back as it was in the base, and mine's ops replay on it). Sheets mine removed that
  // theirs changed, and theirs keeps: mine's removal is dropped.
  const sheetBack: SheetId[] = [];
  const sheetKeep = new Set<SheetId>();
  for (const c of conflicts) {
    const side = resolve(c);
    if (c.kind === "sheetDeleted") {
      if (c.deletedBy === "theirs" && side === "mine") sheetBack.push(c.sheet);
      if (c.deletedBy === "mine" && side === "theirs") sheetKeep.add(c.sheet);
    }
    if (c.kind === "schema") {
      schemaFixups.push(side === "mine" ? c : { ...c, mine: c.theirs });
      schemaSide.set(`${c.id}#${c.key}`, side);
    } else if (c.kind === "schemaDeleted") {
      if (c.deletedBy === "theirs" && side === "mine") schemaRestore.push(c.id);
      if (c.deletedBy === "mine" && side === "theirs") for (const id of subtreeIds(schemaNodes(base.schema).get(c.id)!.def)) schemaKeep.add(id);
    } else if (c.kind === "enumRename")
      enumSwap.set(`${c.enum}/${c.from}`, side === "theirs" ? null : { kind: "renameEnumMember", enum: c.enum, from: c.theirs, to: c.mine });
    if (c.kind === "cell") fixups.push(side === "mine" ? c : { ...c, mine: c.theirs });
    else if (c.kind === "deleted") {
      if (c.deletedBy === "theirs" && side === "mine") restore.push(c);
      if (c.deletedBy === "mine" && side === "theirs") noDelete.add(axisKey(c.sheet, c.axis, c.id)); // keep the row
    } else if (c.kind === "move") {
      if (side === "theirs") noMove.add(axisKey(c.sheet, c.axis, c.id));
    } else if (c.kind === "rename") renameSwap.set(c.from, side === "theirs" ? null : { kind: "renameId", from: c.theirs, to: c.mine });
  }
  // Both moved it to the same place: nothing left for mine to do.
  for (const [k, m] of M.moved) if (T.moved.has(k) && T.moved.get(k) === m) noMove.add(k);

  const tryEmit = (op: Op) => {
    try {
      emit(op);
    } catch (e) {
      if (!(e instanceof OpError)) throw e;
      conflicts.push({ kind: "op", op, message: e.message });
    }
  };
  /** An experiment's arm (§15.6) theirs discarded, with its experiment if that's gone too. */
  const armBack = (arm: string) => {
    const x = [...base.experiments.values()].find((x) => x.arms.some((a) => a.id === arm))!;
    const now = cur.experiments.get(x.id);
    const was = siblingBefore(base.experiments, x.id, () => true);
    if (!now) tryEmit({ kind: "createExperiment", experiment: x.id, name: x.name, state: x.state, arms: x.arms, ...(was === null || cur.experiments.has(was) ? { after: was } : {}) });
    else if (!now.arms.some((a) => a.id === arm)) tryEmit({ kind: "setExperiment", experiment: x.id, arms: [...now.arms, x.arms.find((a) => a.id === arm)!] });
  };
  const sheetDrop = new Set([...T.sheetsDeleted].filter((id) => !sheetBack.includes(id)));
  // Sheets theirs removed that mine keeps come back first, as they were in the base, in their
  // old place (their packs or experiments too, if theirs removed those).
  for (const id of sheetBack) {
    const b = base.sheets.get(id)!;
    if (b.kind === "arm") armBack(b.pack);
    const chain: PackId[] = [];
    for (let p: PackId | null = b.pack; p !== null && b.kind !== "arm" && !cur.packs.has(p); p = base.packs.get(p)?.parent ?? null) chain.unshift(p);
    for (const p of chain) {
      const bp = base.packs.get(p)!;
      tryEmit({ kind: "createPack", pack: p, name: bp.name, parent: bp.parent! });
    }
    // After the sheet before it in the base, if that's still there; else at the end.
    const was = siblingBefore(base.sheets, id, () => true);
    const contents = sheetContents(b);
    tryEmit({ kind: "createSheet", sheet: id, name: b.name, pack: b.pack, sheetKind: b.kind, ...(was === null || cur.sheets.has(was) ? { after: was } : {}), ...(contents ? { contents } : {}) });
  }

  // Rows theirs deleted that mine resolved to keep come back first, with their cells.
  for (const r of restore) {
    const s = sheetOf(r.sheet);
    if (s && axisOf(s, r.axis).dead.has(r.id)) emit({ kind: "restore", sheet: r.sheet, axis: r.axis, ids: [r.id] });
  }

  // Schema nodes theirs removed that mine resolved to keep come back as they were in the base,
  // in their old place: after nodes theirs added there, whichever side landed first, as a
  // node never removed would be.
  const curHas = (id: Id) => schemaNodes(cur.schema).has(id);
  const parentHere = (p: SchemaParent) => isSection(p) || curHas(p);
  const ctx = cloneDoc(base); // the document as mine saw it when writing each op
  for (const id of schemaRestore) {
    const n = schemaNodes(base.schema).get(id)!;
    if (!curHas(id) && parentHere(n.parent)) emit({ kind: "addSchema", parent: n.parent, def: n.def, after: placeSchema(cur, ctx, T, false, n.parent, before(base, n.parent, id)) });
  }
  const swappedSchema = new Set<string>();
  const mineRenamed = new Map<Id, "renameType" | "renameField">(); // replayed renames, by node
  const enumBase = new Map<string, string>(); // `${enum}/${mine's current}` -> base member
  // A definition name in one of mine's schema values names, as mine saw it, some
  // definition; on the head it is called whatever that one is called now (theirs may have
  // renamed it). Mine's own renames are re-run, so they need nothing here.
  const nowNamed = (parent: SchemaParent, key: string | null, value: unknown): unknown => {
    const ctxNames = new Map<string, Id>();
    for (const [id, n] of schemaNodes(ctx.schema)) if (isSection(n.parent) && n.parent !== "rules") ctxNames.set(n.def.name as string, id);
    const here = schemaNodes(cur.schema);
    return mapDefNames(parent, key, value, (name) => {
      const id = ctxNames.get(name);
      const now = id === undefined ? undefined : here.get(id)?.def.name;
      return typeof now === "string" ? now : name;
    });
  };

  const live = (sheet: SheetId, row: string, col: string) => {
    const s = sheetOf(sheet);
    return !!s && isLive(s.rows, row) && isLive(s.cols, col);
  };
  const baseName = new Map<string, string>(); // mine's current name -> base name, for renames
  const mineMoved = new Set<string>(); // rows mine' really moved on the head
  const ctxMoved = new Set<string>(); // rows mine moved as written
  const place = (sh: SheetId, axis: Axis, after: string | null, moving: string[]) => {
    const at = anchor(cur, ctx, T, mineFirst, (k) => (T.moved.has(k) || ctxMoved.has(k)) && !mineMoved.has(k), (k) => mineMoved.has(k), sh, axis, after, moving);
    for (const id of moving) mineMoved.add(axisKey(sh, axis, id));
    return at;
  };
  for (const [i, op] of mine.entries()) {
    origin = i;
    // On a sheet theirs removed (and mine let go), or mine's removal of one theirs keeps (or
    // removed too): nothing to replay.
    const onSheet = "sheet" in op && typeof op.sheet === "string" && op.kind !== "createSheet" ? op.sheet : null;
    if ((onSheet !== null && sheetDrop.has(onSheet)) || (op.kind === "removeSheet" && (sheetKeep.has(op.sheet) || !cur.sheets.has(op.sheet)))) {
      applyOp(ctx, op);
      continue;
    }
    switch (op.kind) {
      case "setCell": {
        // Cells theirs changed are settled by the fix-ups, unless theirs deleted the row or
        // column and mine chose to keep it: then mine's writes apply as made.
        const restored = T.deleted.has(axisKey(op.sheet, "row", op.row)) || T.deleted.has(axisKey(op.sheet, "col", op.col));
        const k = cellAt(op.sheet, op.row, op.col);
        if (T.cells.has(k) && !(restored && M.cells.has(k))) break;
        if (live(op.sheet, op.row, op.col)) emit(op);
        break;
      }
      case "setFormat": {
        // Last write wins, but only for a real change: a format set and then cleared must not wipe theirs.
        const k = cellAt(op.sheet, op.row, op.col);
        if (M.formats.has(k) && !(mineFirst && T.formats.has(k)) && live(op.sheet, op.row, op.col)) emit(op);
        break;
      }
      case "insert": {
        // Rows theirs already has (both brought one back, by revert or restore) stay as theirs has them.
        const s = sheetOf(op.sheet);
        const ids = s ? op.ids.filter((id) => !hasId(axisOf(s, op.axis), id)) : [];
        if (ids.length) emit({ ...op, ids, after: place(op.sheet, op.axis, op.after, []) });
        break;
      }
      case "move": {
        const s = sheetOf(op.sheet);
        // A row theirs deleted still moves, as a tombstone: where it lies doesn't show, but
        // both landing orders must leave it in the same place.
        const ids = s ? op.ids.filter((id) => hasId(axisOf(s, op.axis), id) && !noMove.has(axisKey(op.sheet, op.axis, id))) : [];
        if (ids.length) emit({ ...op, ids, after: place(op.sheet, op.axis, op.after, ids) });
        break;
      }
      case "delete": {
        const s = sheetOf(op.sheet);
        const ids = s ? op.ids.filter((id) => isLive(axisOf(s, op.axis), id) && !noDelete.has(axisKey(op.sheet, op.axis, id))) : [];
        if (ids.length) emit({ ...op, ids });
        break;
      }
      case "purge": {
        const s = sheetOf(op.sheet);
        if (!s) break;
        const a = axisOf(s, op.axis);
        const present = op.ids.filter((id) => hasId(a, id) && !noDelete.has(axisKey(op.sheet, op.axis, id)));
        // Rows theirs wrote into can't be purged without losing data: delete them instead.
        const side = op.axis === "row" ? 0 : 1;
        const busy = (id: string) =>
          [...s.cells.keys(), ...s.formats.keys()].some((k) => splitCellKey(k)[side] === id) ||
          (op.axis === "col" && [...s.layouts.values()].some((l) => l.some((c) => c.col === id)));
        const purge = present.filter((id) => !busy(id) && !a.dead.has(id));
        const del = present.filter((id) => busy(id) && !a.dead.has(id));
        // Not if they're columns A and B, with others after them on the head.
        if (purge.length) tryEmit({ ...op, ids: purge });
        if (del.length) tryEmit({ kind: "delete", sheet: op.sheet, axis: op.axis, ids: del });
        break;
      }
      case "restore": {
        const s = sheetOf(op.sheet);
        const ids = s ? op.ids.filter((id) => axisOf(s, op.axis).dead.has(id)) : [];
        if (ids.length) emit({ ...op, ids });
        break;
      }
      case "renameId": {
        const origin = baseName.get(op.from) ?? op.from;
        baseName.delete(op.from);
        baseName.set(op.to, origin);
        const swap = renameSwap.get(origin);
        if (swap === undefined) emit(op);
        else if (swap !== null && !swapped.has(origin)) {
          emit(swap); // once for the whole chain a -> b -> c
          swapped.add(origin);
        }
        break;
      }
      case "setSchema": {
        // Gone on the head: theirs removed it (a conflict, if mine changed it).
        const now = schemaNodes(cur.schema).get(op.id);
        if (!now) break;
        // Mine removed it, but theirs kept it: mine's changes to it go with the removal, as
        // theirs' would if it were the other way round (it comes back as it was in the base).
        if (schemaKeep.has(op.id)) break;
        if (LIST_KEYS.has(op.key)) {
          const was = schemaNodes(ctx.schema).get(op.id)?.def[op.key];
          // Mine removing an item it added itself mustn't take away the same item theirs added.
          const baseList = asList(schemaNodes(base.schema).get(op.id)?.def[op.key]).map(itemName);
          const theirsAdded = new Set(asList(schemaNodes(T.final.schema).get(op.id)?.def[op.key]).map(itemName).filter((k) => !baseList.includes(k)));
          const merged = mergeList(asList(was), asList(op.value), asList(now.def[op.key]), theirsAdded, mineFirst);
          if (stableJson(merged) !== stableJson(now.def[op.key] ?? [])) emit({ kind: "setSchema", id: op.id, key: op.key, value: merged });
          break;
        }
        if (T.schema.has(`${op.id}#${op.key}`)) break; // settled by the fix-ups
        if (!("value" in op)) emit(op);
        else emit({ ...op, value: nowNamed(now.parent, op.key, op.value) });
        break;
      }
      case "addSchema":
        if (parentHere(op.parent))
          tryEmit({ ...op, def: nowNamed(op.parent, null, op.def) as typeof op.def, after: placeSchema(cur, ctx, T, mineFirst, op.parent, op.after) });
        break;
      case "removeSchema":
        if (curHas(op.id) && !schemaKeep.has(op.id)) emit(op);
        break;
      case "moveSchema": {
        // Last write wins the order (theirs, when mine counts as landed first). After the
        // same sibling if it's still beside it, else the one before that as mine saw them.
        const n = schemaNodes(cur.schema).get(op.id);
        if (!n || (mineFirst && T.schemaMoved.has(op.id))) break;
        const here = siblings(cur.schema, n.parent).map((d) => d.id);
        const was = siblings(ctx.schema, n.parent).map((d) => d.id);
        let a = op.after;
        while (a !== null && !here.includes(a)) {
          const i = was.indexOf(a);
          a = i > 0 ? was[i - 1]! : null;
        }
        if (a === op.id) break;
        tryEmit({ kind: "moveSchema", id: op.id, after: a });
        break;
      }
      case "renameType":
      case "renameField": {
        if (!curHas(op.id) || schemaKeep.has(op.id)) break;
        const k = `${op.id}#name`;
        const side = schemaSide.get(k);
        if (side === "theirs") break;
        if (side === "mine") {
          // Once, straight to mine's final name.
          if (swappedSchema.has(k)) break;
          swappedSchema.add(k);
          tryEmit({ ...op, name: M.schema.get(k) as string });
        } else {
          tryEmit(op);
          mineRenamed.set(op.id, op.kind);
        }
        break;
      }
      case "renameEnumMember": {
        const origin = enumBase.get(`${op.enum}/${op.from}`) ?? op.from;
        enumBase.delete(`${op.enum}/${op.from}`);
        enumBase.set(`${op.enum}/${op.to}`, origin);
        const swap = enumSwap.get(`${op.enum}/${origin}`);
        // A chain of mine's that ends where it began (fire -> x -> fire) changes nothing; if
        // theirs renamed that member, replaying it would only fail.
        if (!M.enumRenames.has(`${op.enum}/${origin}`) && T.enumRenames.has(`${op.enum}/${origin}`)) break;
        if (swap === undefined) tryEmit(op);
        else if (swap !== null && !swappedSchema.has(`${op.enum}/${origin}`)) {
          tryEmit(swap);
          swappedSchema.add(`${op.enum}/${origin}`);
        }
        break;
      }
      default:
        // Sheet, pack and layout ops: last write wins, if they still apply.
        if (!(mineFirst && theirsSet(base, T.final, op))) tryEmit(op);
    }
    if (op.kind === "move") for (const id of op.ids) ctxMoved.add(axisKey(op.sheet, op.axis, id));
    applyOp(ctx, op);
  }
  origin = null;

  // Settle conflicted cells explicitly: a re-run rename may have touched them.
  for (const c of fixups) {
    if (!live(c.sheet, c.row, c.col)) continue;
    const now = sheetOf(c.sheet)!.cells.get(cellKey(c.row, c.col)) ?? null;
    if (contentKey(now) !== contentKey(c.mine)) emit({ kind: "setCell", sheet: c.sheet, row: c.row, col: c.col, content: c.mine });
  }
  // Mine renamed something and back again (net, no rename), while theirs renamed it: the
  // replayed renames took theirs' name away, so it comes back, rewriting as a rename does.
  for (const [id, kind] of mineRenamed) {
    const k = `${id}#name`;
    const want = schemaNodes(T.final.schema).get(id)?.def.name;
    const now = schemaNodes(cur.schema).get(id)?.def.name;
    if (!M.schema.has(k) && T.schema.has(k) && typeof want === "string" && now !== undefined && now !== want) tryEmit({ kind, id, name: want });
  }
  for (const c of schemaFixups) {
    const n = schemaNodes(cur.schema).get(c.id);
    if (!n || stableJson(n.def[c.key]) === stableJson(c.mine)) continue;
    emit(c.mine === undefined ? { kind: "setSchema", id: c.id, key: c.key } : { kind: "setSchema", id: c.id, key: c.key, value: c.mine });
  }
  // Under a deletion that stands, the cells keep what the deleting side left there (what a
  // restore brings back); deleted by both, the side that landed first. Ops can't write
  // there, so without this they'd hold whichever side's state the rebase started from.
  for (const [sh, s] of cur.sheets) {
    const owner = new Map<string, Analysis>(); // `${axis}/${id}` -> the side whose contents it keeps
    for (const axis of ["row", "col"] as const)
      for (const id of axisOf(s, axis).dead) {
        const k = axisKey(sh, axis, id);
        const t = T.deleted.has(k), m = M.deleted.has(k);
        if (t || m) owner.set(`${axis}/${id}`, t && m ? (mineFirst ? M : T) : t ? T : M);
      }
    if (!owner.size) continue;
    const ownerOf = (k: string) => {
      const [r, c] = splitCellKey(k);
      return owner.get(`row/${r}`) ?? owner.get(`col/${c}`);
    };
    const sheetIn = (a: Analysis) => a.final.sheets.get(sh);
    const keys = (f: (d: SheetDoc) => Map<string, unknown>) => new Set([s, sheetIn(T), sheetIn(M)].flatMap((d) => (d ? [...f(d).keys()] : [])));
    for (const k of keys((d) => d.cells)) {
      const o = ownerOf(k);
      if (!o) continue;
      const want = sheetIn(o)?.cells.get(k) ?? null;
      const [row, col] = splitCellKey(k);
      if (contentKey(s.cells.get(k) ?? null) !== contentKey(want)) emit({ kind: "setCell", sheet: sh, row, col, content: want, hidden: true });
    }
    for (const k of keys((d) => d.formats)) {
      const o = ownerOf(k);
      if (!o) continue;
      const want = sheetIn(o)?.formats.get(k) ?? null;
      const [row, col] = splitCellKey(k);
      if (stableJson(s.formats.get(k) ?? null) !== stableJson(want)) emit({ kind: "setFormat", sheet: sh, row, col, format: want, hidden: true });
    }
  }
  return { ops: out, origins, conflicts, state: cur };
}

/** Theirs changed what this sheet, pack or layout op sets (for last-write-wins ties). */
function theirsSet(base: Doc, final: Doc, op: Op): boolean {
  switch (op.kind) {
    case "renameSheet":
      return base.sheets.has(op.sheet) && base.sheets.get(op.sheet)!.name !== final.sheets.get(op.sheet)?.name;
    case "setSheetPack":
      return base.sheets.has(op.sheet) && base.sheets.get(op.sheet)!.pack !== final.sheets.get(op.sheet)?.pack;
    case "setLayout":
      return stableJson(base.sheets.get(op.sheet)?.layouts.get(op.type) ?? null) !== stableJson(final.sheets.get(op.sheet)?.layouts.get(op.type) ?? null);
    case "renamePack":
      return base.packs.has(op.pack) && base.packs.get(op.pack)!.name !== final.packs.get(op.pack)?.name;
    case "setPackParent":
      return base.packs.has(op.pack) && base.packs.get(op.pack)!.parent !== final.packs.get(op.pack)?.parent;
    case "orderSheet": {
      const b = base.sheets.get(op.sheet);
      const f = final.sheets.get(op.sheet);
      return !!b && !!f && siblingBefore(base.sheets, op.sheet, (x) => x.pack === b.pack) !== siblingBefore(final.sheets, op.sheet, (x) => x.pack === f.pack);
    }
    case "orderPack": {
      const b = base.packs.get(op.pack);
      const f = final.packs.get(op.pack);
      return !!b && !!f && siblingBefore(base.packs, op.pack, (x) => x.parent === b.parent) !== siblingBefore(final.packs, op.pack, (x) => x.parent === f.parent);
    }
    case "setRowFlag":
      return (base.sheets.get(op.sheet)?.rowFlags.get(op.row)?.has(op.flag) ?? false) !== (final.sheets.get(op.sheet)?.rowFlags.get(op.row)?.has(op.flag) ?? false);
    default:
      return false;
  }
}

const asList = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const itemName = (x: unknown): string => (typeof x === "string" ? x : String((x as { name?: unknown })?.name));

/** The sibling before a schema node, in a document. */
function before(doc: Doc, parent: SchemaParent, id: Id): Id | null {
  const list = siblings(doc.schema, parent);
  const i = list.findIndex((d) => d.id === id);
  return i > 0 ? list[i - 1]!.id : null;
}

/**
 * Where a schema node added after `after` goes on the head: after the same sibling if it
 * is still there, else after the sibling before it as mine saw them. Then past nodes
 * theirs added at the same place, so the earlier-landed side comes first (§8.5).
 */
function placeSchema(cur: Doc, ctx: Doc, T: Analysis, mineFirst: boolean, parent: SchemaParent, after: Id | null): Id | null {
  const list = siblings(cur.schema, parent).map((d) => d.id);
  const ctxList = siblings(ctx.schema, parent).map((d) => d.id);
  let a = after;
  while (a !== null && !list.includes(a)) {
    const i = ctxList.indexOf(a);
    a = i > 0 ? ctxList[i - 1]! : null;
  }
  const skipped = new Set<string>([a ?? START]);
  let i = a === null ? -1 : list.indexOf(a);
  while (!mineFirst) {
    const next = list[i + 1];
    if (next === undefined || !T.schemaPlaced.has(next) || !skipped.has(T.schemaPlaced.get(next) ?? START)) break;
    skipped.add(next);
    i++;
  }
  return i < 0 ? null : list[i]!;
}

/**
 * Where an insert or move anchored after `after` goes on the head.
 *
 * - If the anchor is still where mine saw it, the rows go right after it.
 * - If it isn't (theirs moved it, or it's gone), they stay put: the anchor becomes its
 *   predecessor as mine saw the sheet, repeatedly. Following the moved anchor instead
 *   would make the result depend on which side landed first.
 * - On a data sheet, columns never go before A and B.
 * - Then they skip past rows theirs placed at the same spot (recursively), so the
 *   earlier-landed side comes first (DESIGN §8.5). Rows being moved are passed over, as
 *   they leave the spot; they must not stop the skip, or a row moved to where it already
 *   is would land before theirs' rows. A row mine has since moved itself is mine's now,
 *   not theirs' placement, so it ends the skip like any other row.
 */
function anchor(
  cur: Doc,
  ctx: Doc,
  T: Analysis,
  /** Mine landed first: it goes before theirs' rows placed at the same spot. */
  mineFirst: boolean,
  /** The row is not where mine saw it: theirs moved it, or mine's own move of it was dropped. */
  movedAway: (k: string) => boolean,
  /** Mine moved the row on the head, overriding wherever theirs placed it. */
  mineMoved: (k: string) => boolean,
  sh: SheetId,
  axis: Axis,
  after: string | null,
  moving: string[],
): string | null {
  const s = cur.sheets.get(sh)!;
  const ord = axisOf(s, axis).order;
  const ctxSheet = ctx.sheets.get(sh);
  const ctxOrd = ctxSheet ? axisOf(ctxSheet, axis).order : [];
  const displaced = (id: string) => !hasId(axisOf(s, axis), id) || moving.includes(id) || movedAway(axisKey(sh, axis, id));
  let a = after;
  while (a !== null && displaced(a)) {
    const i = ctxOrd.indexOf(a);
    a = i > 0 ? ctxOrd[i - 1]! : null;
  }
  if (axis === "col" && s.kind === "data") {
    const sys = ord.filter((id) => !moving.includes(id)).slice(0, 2);
    if (sys.length && (a === null || sys.indexOf(a) === 0)) a = sys.at(-1)!;
  }
  const skipped = new Set<string>([a ?? START]);
  let i = a === null ? -1 : ord.indexOf(a);
  for (let j = i + 1; !mineFirst && j < ord.length; j++) {
    const next = ord[j]!;
    if (moving.includes(next)) continue;
    const k = axisKey(sh, axis, next);
    if (!T.placed.has(k) || mineMoved(k) || !skipped.has(T.placed.get(k) ?? START)) break;
    skipped.add(next);
    i = j;
  }
  return i < 0 ? null : ord[i]!;
}
