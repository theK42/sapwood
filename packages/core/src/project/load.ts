// Build a project from text: schema YAML plus a project definition (packs, sheets,
// rows of cell inputs). Used for test fixtures now, and for import and seeding later.

import type { SheetKind } from "../formula/model.ts";

export interface SheetDef {
  name: string;
  pack?: string;
  kind?: SheetKind;
  /** Per type: column specs from C (see Project.setLayout). Missing types use the default. */
  layouts?: Record<string, string[]>;
  /** Cell inputs from A1, as typed: "=C2*2", "0.5", "TRUE", "text". */
  rows: unknown[][];
}

export interface ProjectDef {
  /** Packs below root, parents first. Root is always there. */
  packs?: { name: string; parent?: string }[];
  sheets: SheetDef[];
}

/**
 * The rows form of a project definition, for imports too large for YAML (DESIGN §12.4): one
 * JSON value a line, read a line at a time.
 *
 *   {"format":"sapwood-rows","packs":[{"name":"dlc","parent":"root"}]}   first; packs optional
 *   {"sheet":"Weapons","pack":"dlc","kind":"data","layouts":{"Weapon":["C","D"]}}   a sheet; then
 *   ["Weapon","blaster",10,"=C1*2"]                                       its rows, from row 1
 *
 * Cells are as in project.yaml: text as typed, numbers, booleans, a list or map as JSON. The
 * document is built directly, not through the formula engine, and formulas are bound once every
 * sheet is there, so they may name sheets that come later.
 */
export interface RowsHeader {
  format: "sapwood-rows";
  packs?: { name: string; parent?: string }[];
}

/** Whether a file's first line is the header of the rows form. */
export function isRowsHeaderLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    return (JSON.parse(line) as { format?: unknown }).format === "sapwood-rows";
  } catch {
    return false;
  }
}
