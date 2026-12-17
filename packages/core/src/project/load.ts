// Build a project from text: schema YAML plus a project definition (packs, sheets,
// rows of cell inputs). Used for test fixtures now, and for import and seeding later.

import { parse as parseYaml } from "yaml";
import type { SheetId, SheetKind } from "../formula/model.ts";
import { cellKey, cloneDoc, primeResolved, type Doc } from "../ops/doc.ts";
import { CellStore } from "../ops/cellstore.ts";
import { formatNumber } from "../formula/values.ts";
import { resolveSchema } from "../schema/resolve.ts";
import { parseSchema, type SchemaIssue } from "../schema/yaml.ts";
import { Project } from "./project.ts";
import { readJson } from "../text.ts";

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

/** Load a project. Schema issues are returned; a schema with errors still loads as far as it can. */
export function loadProject(schemaYaml: string, def: ProjectDef | string): { project: Project; schemaIssues: SchemaIssue[] } {
  const parsed = parseSchema(schemaYaml);
  const schema = resolveSchema(parsed.schema);
  schema.issues.unshift(...parsed.issues); // validation reports both
  const project = new Project(schema);
  const d: ProjectDef = typeof def === "string" ? (parseYaml(def) as ProjectDef) : def;
  for (const p of d.packs ?? []) project.addPack(p.name, p.parent ?? project.wb.root);
  project.engine.batch(() => {
    for (const s of d.sheets) {
      const id = project.addSheet(s.name, s.pack ?? project.wb.root, s.kind ?? "data");
      for (const [type, specs] of Object.entries(s.layouts ?? {})) project.setLayout(id, type, specs);
      project.setRows(id, s.rows.map((r) => r.map(toInput)));
    }
  });
  return { project, schemaIssues: schema.issues };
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

/** A project's document from the rows form. Schema issues are returned, as loadProject returns them. */
export function docFromRowLines(schemaYaml: string, lines: Iterable<string>): { doc: Doc; schemaIssues: SchemaIssue[] } {
  const parsed = parseSchema(schemaYaml);
  const schema = resolveSchema(parsed.schema);
  schema.issues.unshift(...parsed.issues);
  const p = new Project(schema);
  const formulas: [SheetId, string, string, string][] = [];
  // Each sheet's cells, kept apart until every sheet is made: in the document, the project's
  // engine would read them (it reads the document's cells) each time another sheet is added.
  const stores = new Map<SheetId, CellStore>();
  let header = false;
  let sheet: { id: SheetId; rows: unknown[][] } | null = null;
  const flush = () => {
    if (!sheet) return;
    const { id, rows } = sheet;
    sheet = null;
    const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
    if (!rows.length || !width) return;
    // Added after any the sheet has already (a layout can make columns).
    const s = p.wb.sheet(id);
    if (rows.length > s.rows.length) p.insert(id, "row", s.rows.length + 1, rows.length - s.rows.length);
    if (width > s.cols.length) p.insert(id, "col", s.cols.length + 1, width - s.cols.length);
    const rowIds = s.rows.order();
    const colIds = s.cols.order();
    const cells = new CellStore();
    stores.set(id, cells);
    rows.forEach((r, i) =>
      r.forEach((v, j) => {
        const input = toInput(v);
        if (input === "") return;
        if (input.startsWith("=") && input.length > 1) formulas.push([id, rowIds[i]!, colIds[j]!, input]);
        else {
          const c = p.parseInput(id, input);
          if (c !== null) cells.set(cellKey(rowIds[i]!, colIds[j]!), c);
        }
      }),
    );
  };
  let n = 0;
  for (const raw of lines) {
    n++;
    const text = raw.trim();
    if (!text) continue;
    let j: unknown;
    try {
      j = readJson(text);
    } catch (e) {
      throw new Error(`Line ${n}: ${(e as Error).message}`);
    }
    if (!header) {
      const h = j as RowsHeader;
      if (h?.format !== "sapwood-rows") throw new Error('Line 1: expected {"format":"sapwood-rows", …}');
      for (const pk of h.packs ?? []) p.addPack(pk.name, pk.parent === undefined ? p.wb.root : (p.wb.packByName(pk.parent)?.id ?? pk.parent));
      header = true;
    } else if (Array.isArray(j)) {
      if (!sheet) throw new Error(`Line ${n}: a row before any sheet`);
      (sheet as { rows: unknown[][] }).rows.push(j);
    } else if (j !== null && typeof j === "object" && typeof (j as { sheet?: unknown }).sheet === "string") {
      flush();
      const d = j as { sheet: string; pack?: string; kind?: SheetKind; layouts?: Record<string, string[]> };
      const pack = d.pack === undefined ? p.wb.root : p.wb.packByName(d.pack)?.id;
      if (pack === undefined) throw new Error(`Line ${n}: no pack ${d.pack}`);
      const id = p.addSheet(d.sheet, pack, d.kind ?? "data");
      for (const [type, specs] of Object.entries(d.layouts ?? {})) p.setLayout(id, type, specs);
      sheet = { id, rows: [] };
    } else throw new Error(`Line ${n}: expected a row (a JSON list) or a sheet ({"sheet": name, …})`);
  }
  flush();
  if (!header) throw new Error("Not a project in rows: it's empty");
  for (const [id, cells] of stores) p.doc.sheets.get(id)!.cells = cells;
  for (const [id, row, col, input] of formulas) p.doc.sheets.get(id)!.cells.set(cellKey(row, col), p.parseInput(id, input));
  p.takeAppends(); // cells a formula names past a sheet's end
  primeResolved(schema); // so a project built from the document keeps the parse issues too
  return { doc: cloneDoc(p.doc), schemaIssues: schema.issues };
}

/** A YAML scalar as cell input: numbers and booleans as they'd be typed. */
function toInput(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return formatNumber(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  return JSON.stringify(v); // a YAML list or map in a cell: JSON, as a list/struct cell holds
}
