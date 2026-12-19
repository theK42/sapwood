// What changed between two states of a project (DESIGN §8.7: a task's diff, a commit's),
// said the way people think of it: schema definitions and fields; sheets; on each sheet,
// entities added, removed, commented out or back, and their fields before and after; other
// cells by address; and how many rows and columns were added, removed or moved, and how many
// cells' formats changed.
//
// Rows, columns and cells are matched by their stable IDs, so a moved row is a move, not a
// delete and an add, and an entity whose ID changed is that entity, renamed.
//
// For a large project (DESIGN §12.4 step 5), a diff can be told which sheets may have changed
// (those a commit's or task's ops touch: sheetsTouched), so the others aren't read, and can
// give at most so many entities and cells per sheet, saying how many more there are. Neither
// state needs its formulas computed: Project.shapeOf gives one without the engine's cells.

import type { SheetId } from "../formula/model.ts";

export interface DocDiff {
  /** One line per schema change: "Weapon.range added", "Enemy renamed to Foe". */
  schema: string[];
  sheets: SheetDiff[];
}

export interface SheetDiff {
  /** The sheet's ID, and its name now (or when last seen, if removed). */
  sheet: SheetId;
  name: string;
  status: "added" | "removed" | "changed";
  renamedFrom?: string;
  entities: EntityDiff[];
  /** Cells not on an entity's row, by address now (or before, for a removed row). */
  cells: CellDiff[];
  rows: AxisDiff;
  cols: AxisDiff;
  /** Cells whose format changed. */
  formats: number;
  /** Entities and cells changed past those given (a diff with a limit). */
  more?: number;
}

export interface AxisDiff {
  added: number;
  removed: number;
  moved: number;
}

export interface EntityDiff {
  type: string;
  /** Its ID now (or before, if removed). */
  id: string;
  change: "added" | "removed" | "changed" | "commented out" | "uncommented";
  /** It was called this before. */
  renamedFrom?: string;
  /** Where it is now (0-based row), or null if removed. */
  row: number | null;
  /** Fields as typed, before and after ("" for blank). For an added entity, the ones it has. */
  fields: { name: string; col: number | null; before: string; after: string }[];
}

export interface CellDiff {
  /** "C4"; row and col 0-based, in the state that has it (after, unless removed). */
  where: string;
  row: number;
  col: number;
  before: string;
  after: string;
  /** On a row that's gone: row is where it was. */
  removed?: true;
}

export interface DiffOptions {
  /** Only these sheets may have changed (sheetsTouched); the others aren't read. Absent: any may have. */
  sheets?: Iterable<SheetId> | undefined;
  /** At most this many entities and cells per sheet (entities first); `more` says how many more. */
  limit?: number;
}
