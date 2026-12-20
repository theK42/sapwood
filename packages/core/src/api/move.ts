// Moving entities to another pack (DESIGN §7.4): which refs a move would put out of reach,
// both ways, and formulas following moved cells. Sapwood.moveEntities and previewMove use
// these; they're apart so they can be tested on their own.

import type { ColId, RowId, SheetId } from "../formula/model.ts";

/** A ref that a move would put out of reach: `from`'s `field` names `to`. */
export interface ReachBreak {
  from: string;
  fromType: string;
  field: string;
  to: string;
  toType: string;
}

/** Where a moved cell went: its new sheet, row and column. */
export interface Moved {
  sheet: SheetId;
  row: RowId;
  col: ColId;
}
