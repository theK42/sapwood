// Ops (DESIGN §8.1): every change to a document, against stable IDs, each with an
// exact inverse. `applyOp` returns the ops that take the new state back to the old
// one; applying them gives a document equal to the original (see docsEqual).
//
// Inserting rows and then undoing it removes them entirely (purge), so an undone
// insert leaves no tombstone. Deleting tombstones them (restore brings them back).

import { type Content } from "../formula/content.ts";

import { type ColId, type PackId, type RowId, type SheetId, type SheetKind } from "../formula/model.ts";
import type { Layout } from "../project/layout.ts";

import { OpError, type Axis, type ExperimentState, type Format, type RowFlag, type SheetContents } from "./doc.ts";
import type { Id } from "../schema/model.ts";

import { type SchemaDef, type SchemaParent } from "./schema.ts";

export type Op =
  // cells
  // `hidden`: the cell is under a deleted row or column, and stays so. A rebase writes these so
  // both landing orders keep the same contents under a deletion (what comes back on restore).
  | { kind: "setCell"; sheet: SheetId; row: RowId; col: ColId; content: Content; hidden?: true }
  | { kind: "setFormat"; sheet: SheetId; row: RowId; col: ColId; format: Format | null; hidden?: true }
  // structure
  | { kind: "insert"; sheet: SheetId; axis: Axis; after: string | null; ids: string[] }
  | { kind: "delete"; sheet: SheetId; axis: Axis; ids: string[] }
  | { kind: "move"; sheet: SheetId; axis: Axis; after: string | null; ids: string[] }
  /** Undo an insert: the IDs go entirely. Their cells must be empty. */
  | { kind: "purge"; sheet: SheetId; axis: Axis; ids: string[] }
  /** Undo a delete. */
  | { kind: "restore"; sheet: SheetId; axis: Axis; ids: string[] }
  // sheets and packs
  /**
   * A new sheet, last of all or right after `after` in the document's order (null: first),
   * holding `contents` if given: how undoing a removal brings a sheet back as it was, where it was.
   */
  | { kind: "createSheet"; sheet: SheetId; name: string; pack: PackId; sheetKind: SheetKind; after?: SheetId | null; contents?: SheetContents }
  /** Remove a sheet and everything on it; the inverse brings it all back. */
  | { kind: "removeSheet"; sheet: SheetId }
  /** Put a sheet right after another of its pack's sheets (null: first of them). */
  | { kind: "orderSheet"; sheet: SheetId; after: SheetId | null }
  | { kind: "renameSheet"; sheet: SheetId; name: string }
  | { kind: "setSheetPack"; sheet: SheetId; pack: PackId }
  | { kind: "setLayout"; sheet: SheetId; type: string; layout: Layout | null }
  /** Set or clear a flag on a row (§7.4: `keepHere` is "don't suggest moving"). */
  | { kind: "setRowFlag"; sheet: SheetId; row: RowId; flag: RowFlag; on: boolean }
  /** A new pack, last of its parent's packs or after `after` (one of them; null: first). */
  | { kind: "createPack"; pack: PackId; name: string; parent: PackId; after?: PackId | null }
  /** Remove a pack: it must have no sheets or sub-packs (remove those first). */
  | { kind: "removePack"; pack: PackId }
  /** Put a pack right after another with the same parent (null: first of them). */
  | { kind: "orderPack"; pack: PackId; after: PackId | null }
  | { kind: "renamePack"; pack: PackId; name: string }
  /** Move a pack under another (not the root, and not under itself or its own sub-packs). */
  | { kind: "setPackParent"; pack: PackId; parent: PackId }
  // experiments (§15.6)
  /** A new experiment with its arms, last of them or after `after` (null: first). */
  | { kind: "createExperiment"; experiment: string; name: string; state: ExperimentState; arms: { id: string; name: string }[]; after?: string | null }
  /** Remove an experiment: its arms must have no sheets (remove those first). */
  | { kind: "removeExperiment"; experiment: string }
  /** Set an experiment's name, state or arms (an arm taken out must have no sheets). */
  | { kind: "setExperiment"; experiment: string; name?: string; state?: ExperimentState; arms?: { id: string; name: string }[] }
  // schema (§5.9): see schema.ts
  /** Add a definition to a section, or a field to its type, trait or struct, after a sibling (null: first). */
  | { kind: "addSchema"; parent: SchemaParent; def: SchemaDef; after: Id | null }
  /** Remove a definition (with its fields) or a field. */
  | { kind: "removeSchema"; id: Id }
  /** Set one property of a definition or field; without `value`, clear it. */
  | { kind: "setSchema"; id: Id; key: string; value?: unknown }
  /** Put a definition or field right after one of its siblings (null: first). */
  | { kind: "moveSchema"; id: Id; after: Id | null }
  // refactors with intent (§8.2): see rename.ts
  /** `type`: the entity's, when other types may share its ID (§5.2); left out by older ops. */
  | { kind: "renameId"; from: string; to: string; type?: string }
  /** Rename a type, trait, struct, union or enum, and rewrite what names it. */
  | { kind: "renameType"; id: Id; name: string }
  | { kind: "renameField"; id: Id; name: string }
  | { kind: "renameEnumMember"; enum: Id; from: string; to: string };

export { OpError };
