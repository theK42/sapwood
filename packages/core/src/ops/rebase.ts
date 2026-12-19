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

import { stableJson, type Content } from "../formula/content.ts";
import type { SheetId } from "../formula/model.ts";
import { type Axis, type Doc, type Format } from "./doc.ts";

import { type Op } from "./ops.ts";
import type { Id } from "../schema/model.ts";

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
