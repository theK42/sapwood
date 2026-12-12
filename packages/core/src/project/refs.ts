// Find references and go to definition for entity IDs (DESIGN §9.2).
//
// A reference is a ref value that names the ID, in any entity's or singleton's field (inside
// lists and structs too, and whether typed or computed by a formula), or a formula that
// mentions the ID as text (`ENTITY("Blaster")`). IDs match as validation matches them,
// ignoring case. Commented-out rows count, marked inactive.

import type { ColId, RowId, SheetId } from "../formula/model.ts";
import { idFormulasAmong, type Mention } from "../ops/rename.ts";
import type { Entity, FieldEntry, Location, Project, SingletonEntry } from "./project.ts";
import { heldAnyCase, idCandidates } from "./validate.ts";
import { Ref, type FieldValue } from "./values.ts";
import type { FieldType } from "../schema/model.ts";
import { refAccepts, type ResolvedSchema } from "../schema/resolve.ts";

export interface IdUse {
  at: Location;
  /** A ref in a field, or a formula naming the ID. */
  kind: "field" | "formula";
  /** The entity or singleton whose cell it is, if any. */
  owner: { type: string; id: string | null } | null;
  /** Where in the owner: `projectiles[0]`, `cost.item`. */
  field: string | null;
  active: boolean;
}

export interface IdUses {
  /** The rows defining the ID (more than one is a duplicate). */
  definitions: Entity[];
  references: IdUse[];
}

/**
 * Where an ID is defined and used. While validation is up to date, only the rows it says may
 * hold the ID are read (DESIGN §12.4 step 5: a large project isn't read whole for this);
 * otherwise every row is. Either way the same uses, in document order.
 */
export function findReferences(project: Project, id: string, type?: string): IdUses {
  const lower = id.toLowerCase();
  const c = idCandidates(project, id);
  let defining: Entity[];
  let using: Entity[];
  let singletons: SingletonEntry[];
  let ownerAt: (sheet: SheetId, row: RowId) => Entity | null;
  if (c) {
    const order = new Map([...project.wb.sheets.keys()].map((k, i) => [k, i]));
    const read = (ats: readonly Location[]) => {
      const seen = new Set<string>();
      const out: { e: Entity; s: number; r: number }[] = [];
      for (const at of ats) {
        const k = `${at.sheet}|${at.row}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const e = project.rowView(at.sheet, at.row)?.entity;
        if (e) out.push({ e, s: order.get(at.sheet) ?? 0, r: project.wb.sheet(at.sheet).rows.posOf(at.row) ?? 0 });
      }
      return out.sort((x, y) => x.s - y.s || x.r - y.r).map((x) => x.e);
    };
    defining = read(c.defining);
    using = read(c.referring);
    singletons = c.singletonSheets.sort((x, y) => (order.get(x) ?? 0) - (order.get(y) ?? 0)).flatMap((sh) => project.sheetSingletons(sh).singletons);
    ownerAt = (sheet, row) => project.rowView(sheet, row)?.entity ?? null;
  } else {
    const p = project.project();
    defining = p.entities;
    using = p.entities;
    singletons = p.singletons;
    ownerAt = (sheet, row) => p.entities.find((e) => e.at.sheet === sheet && e.at.row === row) ?? null;
  }
  // With a type, of its entity: other types may share the ID (§5.2), and only refs that may point at the type count.
  const definitions = defining.filter((e) => e.id !== null && e.id.toLowerCase() === lower && (type === undefined || e.type === type));
  const schema = project.schema;
  const refPaths = (v: FieldValue | undefined, t: FieldType, label: string, l: string): string[] =>
    type === undefined ? anyRefPaths(v, label, l) : typedRefPaths(schema, v, t, label, l, type);
  const references: IdUse[] = [];
  const seen = new Set<string>();
  const add = (u: IdUse) => {
    const k = `${u.at.sheet}|${u.at.row}|${u.at.col ?? ""}`;
    if (!seen.has(k)) seen.add(k), references.push(u);
  };

  for (const e of using)
    for (const f of e.fields.values()) {
      const paths = refPaths(f.value, f.field.type, f.field.name, lower);
      if (paths.length === 0) continue;
      add({ at: cellFor(project, f, id), kind: "field", owner: { type: e.type, id: e.id }, field: paths[0]!, active: e.active });
    }
  for (const s of singletons) {
    const paths = refPaths(s.value, s.field.type, s.path.join("."), lower);
    const b = project.wb.sheet(s.at.sheet).cols.liveIds()[1]; // a singleton's value is in column B
    if (paths.length) add({ at: b === undefined || s.at.col !== undefined ? s.at : { ...s.at, col: b }, kind: "field", owner: { type: s.type, id: null }, field: paths[0]!, active: s.active });
  }
  // Formulas: by the exact text, and by any other spelling a ref would match.
  const spellings = new Set([id, ...definitions.map((d) => d.id!)]);
  const sheetNo = new Map([...project.wb.sheets.keys()].map((k, i) => [k, i]));
  const pos = (m: Mention) => {
    const s = project.wb.sheet(m.sheet);
    return [sheetNo.get(m.sheet) ?? 0, s.rows.posOf(m.row) ?? 0, s.cols.posOf(m.col) ?? 0] as const;
  };
  const inOrder = (ms: Mention[]) =>
    ms.map((m) => ({ m, p: pos(m) })).sort((a, b) => a.p[0] - b.p[0] || a.p[1] - b.p[1] || a.p[2] - b.p[2]).map((x) => x.m);
  // Formulas naming it: those the engine knows read the entity, with the ID in their text.
  const reading = project.engine.formulasReadingEntity(id);
  for (const sp of spellings)
    for (const m of inOrder(idFormulasAmong(project.doc, sp, reading))) {
      const owner = ownerAt(m.sheet, m.row);
      add({ at: { sheet: m.sheet, row: m.row, col: m.col }, kind: "formula", owner: owner && { type: owner.type, id: owner.id }, field: null, active: owner?.active ?? true });
    }
  return { definitions, references };
}

/** The IDs a value's refs name, with where each is, in order. */
export function refsIn(value: FieldValue | undefined): string[] {
  const out: string[] = [];
  const walk = (v: FieldValue | undefined) => {
    if (v instanceof Ref) out.push(v.id);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v as Record<string, FieldValue>).forEach(walk);
  };
  walk(value);
  return out;
}

/** Where in a value its refs to `lower` sit, as `name[1].sub`. */
function anyRefPaths(v: FieldValue | undefined, label: string, lower: string): string[] {
  if (v instanceof Ref) return v.id.toLowerCase() === lower ? [label] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => anyRefPaths(x, `${label}[${i}]`, lower));
  if (v !== null && typeof v === "object") return Object.entries(v as Record<string, FieldValue>).flatMap(([k, x]) => anyRefPaths(x, `${label}.${k}`, lower));
  return [];
}

/** The refs in a value of type `t`, each with the types it may point at ("any" where the schema doesn't say). */
export function refsWithTargets(schema: ResolvedSchema, v: FieldValue | undefined, t: FieldType | undefined): { id: string; targets: string[] | "any" }[] {
  if (v instanceof Ref) return [{ id: v.id, targets: t?.kind === "ref" ? t.targets : "any" }];
  if (Array.isArray(v)) return v.flatMap((x) => refsWithTargets(schema, x, t?.kind === "list" ? t.of : undefined));
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, FieldValue>;
    const struct = t?.kind === "struct" ? t.name : t?.kind === "union" ? o[schema.unions.get(t.name)?.discriminator ?? ""] : undefined;
    const fields = typeof struct === "string" ? schema.structs.get(struct)?.fields : undefined;
    return Object.entries(o).flatMap(([k, x]) => refsWithTargets(schema, x, fields?.find((f) => f.name === k)?.type));
  }
  return [];
}

/** The type of the entity a ref to `id` means, if it's one: of the entities with the ID, those of a type it may point at (§5.2). */
export function refTargetType(project: Project, id: string, targets: string[] | "any"): string | null {
  const held = heldAnyCase(project, id);
  const found = held ?? project.project().entities.filter((e) => e.id?.toLowerCase() === id.toLowerCase());
  const kinds = new Set(found.filter((e) => e.id === id && refAccepts(project.schema, targets, e.type)).map((e) => e.type));
  return kinds.size === 1 ? kinds.values().next().value! : null;
}

/** anyRefPaths, of the refs (of type `t`, as declared) that may point at an entity of type `of`. */
function typedRefPaths(schema: ResolvedSchema, v: FieldValue | undefined, t: FieldType | undefined, label: string, lower: string, of: string): string[] {
  if (v instanceof Ref) return v.id.toLowerCase() === lower && (t?.kind !== "ref" || refAccepts(schema, t.targets, of)) ? [label] : [];
  if (Array.isArray(v)) return v.flatMap((x, i) => typedRefPaths(schema, x, t?.kind === "list" ? t.of : undefined, `${label}[${i}]`, lower, of));
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, FieldValue>;
    let struct: string | undefined;
    if (t?.kind === "struct") struct = t.name;
    else if (t?.kind === "union") {
      const tag = o[schema.unions.get(t.name)?.discriminator ?? ""];
      if (typeof tag === "string") struct = tag;
    }
    const fields = struct === undefined ? undefined : schema.structs.get(struct)?.fields;
    return Object.entries(o).flatMap(([k, x]) => typedRefPaths(schema, x, fields?.find((f) => f.name === k)?.type, `${label}.${k}`, lower, of));
  }
  return [];
}

/** The cell a field's ref is in: of its cells (a split field has several), the one naming the ID. */
function cellFor(project: Project, f: FieldEntry, id: string): Location {
  if (f.cells.length === 1) return f.cells[0]!;
  const lower = id.toLowerCase();
  const hit = f.cells.find((c) => c.col !== undefined && project.inputAt(c.sheet, c.row, c.col as ColId).toLowerCase().includes(lower));
  return hit ?? f.cells[0]!;
}
