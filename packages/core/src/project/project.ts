// A project: schema + workbook (packs, sheets, cells) + formula engine, and the
// entities derived from them (DESIGN §4.1). Sheets are the truth; entities and
// singletons are a projection, recomputed from the sheets.
//
// The document (ops/doc.ts) is the truth. Every edit is an op (DESIGN §8.1), applied to
// the document and mirrored into the workbook and formula engine, which validation and
// export read. Edits written against positions (`set`, `insert`, …) return the ops
// they made and their inverse, for a task to record and undo.

import { bind, BindError, render, type Host } from "../formula/bind.ts";
import { stableJson, type Content } from "../formula/content.ts";
import { Engine, parseInput, type FieldsChanged, type SavedValue } from "../formula/engine.ts";
import { Workbook, type ColId, type PackId, type RowId, type SheetId, type SheetKind } from "../formula/model.ts";
import { colToNumber, FormulaSyntaxError, parseFormula } from "../formula/parse.ts";
import { formatNumber, isErr, type Scalar } from "../formula/values.ts";
import { cellKey, cloneDoc, emptyDoc, liveIds, primeResolved, resolvedOf, resolvedSchema, rootPack, splitCellKey, type Axis, type Doc, type Format } from "../ops/doc.ts";
import { applyOp, applyPlain, expand, undoAll, type Op } from "../ops/ops.ts";
import {
  renameFieldMentions, renameIdFormulas, renameMemberMentions, renameTypeMentions, type RenameReport,
} from "../ops/rename.ts";
import { defByName, schemaNodes, siblings, type SchemaDef, type Section } from "../ops/schema.ts";
import { autoId, idPatternFor, isTranslatable, parseType, type FieldDef, type FieldType, type Id, type Schema } from "../schema/model.ts";
import type { ResolvedField, ResolvedSchema, ResolvedType } from "../schema/resolve.ts";
import { sharingOf } from "../schema/resolve.ts";
import { buildLayout, declaredColumns, isDeclared, isOverlay, keptOverlays, sheetLayout, type DeclaredColumn, type Layout, type LayoutColumn } from "./layout.ts";
import { classify, type RowClass } from "./rows.ts";
import { parseCell, type FieldValue } from "./values.ts";

/** Where something is: a sheet, a row, and optionally a column, all by stable ID. */
export interface Location {
  sheet: SheetId;
  row: RowId;
  col?: ColId;
}

/** Per schema: the entity types with a field that declares columns (§15.2). */
const declaringTypes = new WeakMap<ResolvedSchema, ReadonlySet<string>>();

export interface Issue {
  level: "error" | "warning";
  /** Stable kind, for tests and filtering: "row.unknown-type", "cell.parse", … */
  code: string;
  message: string;
  /** Absent for issues that aren't about one place, such as a missing required singleton field. */
  at?: Location;
  /** Other cells of the same row it's about, marked as `at` is (two overrides that clash). */
  also?: ColId[];
}

/** One field of one entity or singleton, as read from its cells. */
export interface FieldEntry {
  field: FieldDef;
  /** Absent when the cells are blank or don't parse. */
  value?: FieldValue;
  /** The cells it came from (several for split columns). */
  readonly cells: readonly Location[];
  /** Any of its cells holds a formula. */
  formula: boolean;
  /** A cell failed to parse (already reported), so a missing value isn't "blank". */
  invalid?: boolean;
}

export interface Entity {
  type: string;
  /** null when column B is blank or isn't text. On an override row (`s3@clientVersion>=1.4`, §15.3), the part before the @. */
  id: string | null;
  /** On an override row, its condition as written after the @ (`clientVersion>=1.4`): the row is a layer of its entity, not one of its own. */
  cond?: string;
  /** An experiment arm's `-Weapon` row (§15.6): the entity is removed in that arm. */
  removed?: true;
  pack: PackId;
  at: Location;
  active: boolean;
  /** By field name. */
  fields: ReadonlyMap<string, FieldEntry>;
}

export interface SingletonEntry {
  type: string;
  /** Field name, then struct sub-fields. */
  path: string[];
  field: FieldDef;
  at: Location;
  active: boolean;
  qualified: boolean;
  value?: FieldValue;
  formula: boolean;
  invalid?: boolean;
}

/**
 * The fields an entity of a type has on a sheet, with their columns: the same for every
 * entity of the type there, so shared by them all (FieldList).
 */
interface FieldShape {
  fields: ResolvedField[];
  cols: LayoutColumn[][];
  ids: (readonly ColId[])[];
  /** Field name -> index in the lists above. */
  index: Map<string, number>;
}

/** A field's entry as asked for from a FieldList: made when asked for, not kept. */
class FieldView implements FieldEntry {
  readonly field: FieldDef;
  readonly value?: FieldValue;
  readonly formula: boolean;
  readonly invalid?: boolean;
  private readonly at: Location;
  private readonly cols: readonly ColId[];
  constructor(field: FieldDef, value: FieldValue | undefined, flags: number, at: Location, cols: readonly ColId[]) {
    this.field = field;
    if (value !== undefined) this.value = value;
    this.formula = (flags & FORMULA) !== 0;
    if (flags & INVALID) this.invalid = true;
    this.at = at;
    this.cols = cols;
  }
  get cells(): Location[] {
    return this.cols.map((col) => ({ sheet: this.at.sheet, row: this.at.row, col }));
  }
}

const FORMULA = 1;
const INVALID = 2;

/**
 * An entity's fields by name, as read. There is one for every entity, kept while its row is
 * unchanged (RowRead), so it keeps just each field's value and two flags; the fields and
 * their columns are its shape's, and entries (FieldView) are made when asked for.
 */
class FieldList implements ReadonlyMap<string, FieldEntry> {
  private readonly shape: FieldShape;
  private readonly at: Location;
  private readonly vals: (FieldValue | undefined)[];
  /** FORMULA and INVALID per field; null when none has either. */
  private readonly flags: number[] | null;
  constructor(shape: FieldShape, at: Location, vals: (FieldValue | undefined)[], flags: number[] | null) {
    this.shape = shape;
    this.at = at;
    this.vals = vals;
    this.flags = flags;
  }
  get size(): number {
    return this.vals.length;
  }
  private view(i: number): FieldEntry {
    return new FieldView(this.shape.fields[i]!.def, this.vals[i], this.flags?.[i] ?? 0, this.at, this.shape.ids[i]!);
  }
  get(name: string): FieldEntry | undefined {
    const i = this.shape.index.get(name);
    return i === undefined ? undefined : this.view(i);
  }
  has(name: string): boolean {
    return this.shape.index.has(name);
  }
  *entries(): MapIterator<[string, FieldEntry]> {
    for (let i = 0; i < this.vals.length; i++) yield [this.shape.fields[i]!.def.name, this.view(i)];
  }
  *keys(): MapIterator<string> {
    for (let i = 0; i < this.vals.length; i++) yield this.shape.fields[i]!.def.name;
  }
  *values(): MapIterator<FieldEntry> {
    for (let i = 0; i < this.vals.length; i++) yield this.view(i);
  }
  [Symbol.iterator](): MapIterator<[string, FieldEntry]> {
    return this.entries();
  }
  forEach(fn: (value: FieldEntry, key: string, map: ReadonlyMap<string, FieldEntry>) => void, self?: unknown): void {
    for (const [k, v] of this.entries()) fn.call(self, v, k, this);
  }
}

/** No issues: shared by the rows that have none. */
const NO_ISSUES: Issue[] = [];
Object.freeze(NO_ISSUES);

/** A row as last read, kept until one of its cells changes (or the schema, layouts or columns do). */
type RowRead =
  | { kind: "skip" }
  | { kind: "issue"; issue: Issue }
  | { kind: "header"; type: string; active: boolean }
  | { kind: "entity"; entity: Entity; issues: Issue[] }
  | { kind: "field"; type: string | null; path: string[]; active: boolean };

/**
 * Rows whose reading may have changed since validation last asked (Project.takeReadChanges):
 * everything, whole sheets, or rows (with their sheets).
 */
/** What a trial leaves to be put back (Project.trialMark). */
export interface TrialMark {
  readonly schema: Doc["schema"];
  readonly log: ReadChanges;
}

export interface ReadChanges {
  all: boolean;
  sheets: Set<SheetId>;
  rows: Map<RowId, SheetId>;
  /**
   * Rows moved (with their sheets): read as they were, but in another place in document
   * order, which decides the order of entities sharing an ID (and so a reference's target).
   */
  moved: Map<RowId, SheetId>;
}
/**
 * Ops after which every row is read again (Project.mirror): names in messages, document order
 * and pack reach may all differ. A sheet made or removed has just its own rows read again
 * (formulas naming it are told by the engine), and a pack made or removed is empty, which
 * changes nothing read: so a wizard or move preview that makes a sheet or pack and takes it
 * back leaves no full validation due.
 */
/** Ops that change no sheet's or pack's name, place or existence, nor the schema: the rest move `Workbook.names` on. */
const CELLS_AND_AXES: ReadonlySet<Op["kind"]> = new Set(["setCell", "setFormat", "insert", "purge", "delete", "restore", "move", "setRowFlag", "setLayout"]);
const EVERYTHING_READ_AGAIN: ReadonlySet<Op["kind"]> = new Set(["orderSheet", "renameSheet", "setSheetPack", "orderPack", "renamePack", "setPackParent"]);
// Experiment ops (§15.6) aren't here: the base reads the same without them, and validation checks every arm each time.
/**
 * Past this many rows, ReadChanges says "all". Reading again only the rows changed costs about
 * what reading them all does, row for row (at 2M rows, about 0.3 s for 20k changed against 18 s
 * for all), so this is where keeping the list costs more than it saves: well past what a
 * branch or task shown over a head changes (OVERLAY_OPS).
 */
const READ_CHANGES_LIMIT = 500_000;

/** A row as validation sees it (Project.rowView): its entity, if it holds one, the issues found reading it, and whether it's part of a singleton block. */
export interface RowView {
  entity: Entity | null;
  issues: readonly Issue[];
  singleton: boolean;
}

export interface Projection {
  entities: Entity[];
  singletons: SingletonEntry[];
  /** Problems found while reading: row classification and cell parsing. */
  issues: Issue[];
}

/** What an edit did: the ops it applied, and the ops that undo it. */
export interface Edit {
  ops: Op[];
  inverse: Op[];
}

/** A field as given to the schema edits: the type may be written as text (`list<ref<Projectile>>`). */
export type FieldInput = Omit<FieldDef, "id" | "type"> & { id?: Id; type: string | FieldType };

const formulaViews = new WeakMap<ResolvedSchema, Map<string, string>>();
/**
 * What formulas see of each type in a schema, as text to compare: whether it's an entity type
 * (`e`; a singleton isn't) and how each field's literals read (Project's setFieldKinds).
 */
function formulaView(schema: ResolvedSchema): Map<string, string> {
  let v = formulaViews.get(schema);
  if (v) return v;
  v = new Map();
  for (const [name, t] of schema.types) v.set(name, `${t.def.singleton ? "s" : "e"}|${t.fields.map((f) => `${f.def.name}:${fieldKindOf(f.def.type.kind)}`).join(",")}`);
  formulaViews.set(schema, v);
  return v;
}

const readViews = new WeakMap<ResolvedSchema, Map<string, string>>();
/**
 * What reading and checking each type's rows depends on in a schema, as text to compare
 * (DESIGN §12.4 step 5): the type, its fields as resolved (traits' too), its traits, and the
 * structs, unions and enums its fields use. Descriptions aside: they change nothing read.
 */
function readView(schema: ResolvedSchema): Map<string, string> {
  let v = readViews.get(schema);
  if (v) return v;
  v = new Map();
  for (const [name, t] of schema.types) {
    const deps = new Map<string, unknown>();
    const walk = (ft: FieldType): void => {
      if (ft.kind === "list") return walk(ft.of);
      if (ft.kind !== "enum" && ft.kind !== "struct" && ft.kind !== "union") return;
      const key = `${ft.kind}:${ft.name}`;
      if (deps.has(key)) return;
      if (ft.kind === "enum") return void deps.set(key, schema.enums.get(ft.name) ?? null);
      if (ft.kind === "struct") {
        const s = schema.structs.get(ft.name);
        deps.set(key, s ?? null);
        for (const f of s?.fields ?? []) walk(f.type);
        return;
      }
      const u = schema.unions.get(ft.name);
      deps.set(key, u ?? null);
      for (const name of u?.variants ?? []) walk({ kind: "struct", name });
    };
    for (const f of t.fields) walk(f.def.type);
    // Its translation columns read by the locales (§15.5): which there are, and which is the base.
    const locale = schema.locale && t.fields.some((f) => isTranslatable(f.def.type)) ? [schema.locale.base, ...schema.locale.others] : null;
    // The pattern its IDs must match, its own or the project's (§5.2): validation checks it per
    // row. And how widely they're unique, which other types' checks read too (sharingOf).
    const view = { def: { ...t.def, fields: undefined }, idPattern: idPatternFor(schema.schema, t.def), sharing: sharingOf(schema, name), fields: t.fields.map((f) => [f.from, f.def]), traits: [...t.traits].sort(), deps: [...deps].sort((a, b) => (a[0] < b[0] ? -1 : 1)), locale };
    v.set(name, JSON.stringify(view, (k, x) => (k === "description" ? undefined : x)));
  }
  readViews.set(schema, v);
  return v;
}

/**
 * What changed between two of a type's formula views: every field if it came, went, or became
 * or stopped being an entity type; else the fields that came, went or read differently, and
 * whether any of those may read, or have read, dates or durations another way.
 */
function fieldsChanged(a: string | undefined, b: string | undefined): FieldsChanged {
  if (a === undefined || b === undefined || a[0] !== b[0]) return { fields: "all", time: true };
  const kinds = (v: string) => new Map(v.slice(2).split(",").filter(Boolean).map((x) => x.split(":") as [string, string]));
  const ka = kinds(a), kb = kinds(b);
  const fields = new Set<string>();
  let time = false;
  for (const f of new Set([...ka.keys(), ...kb.keys()])) {
    const x = ka.get(f), y = kb.get(f);
    if (x === y) continue;
    fields.add(f);
    time = true; // text never reads as a time, and any other kind may
  }
  return { fields, time };
}

/** How a field's literals read in formulas (DESIGN §5.3): dates and durations as numbers, text-like fields as typed. */
function fieldKindOf(k: FieldType["kind"] | undefined): "datetime" | "duration" | "text" | "other" {
  if (k === "datetime" || k === "duration") return k;
  return k === "string" || k === "enum" || k === "ref" || k === "list" || k === "struct" || k === "union" || k === "json" ? "text" : "other";
}

export class Project {
  /** The truth: every change is an op applied here, then mirrored into the workbook and engine. */
  readonly doc: Doc;
  readonly wb: Workbook;
  readonly engine: Engine;
  /** Each data sheet's rows as last read (see RowRead). */
  private reads = new Map<SheetId, Map<RowId, RowRead>>();
  /** Each data sheet's types' fields and columns, shared by the entities read with them; dropped with the sheet's reads. */
  private shapes = new Map<SheetId, Map<string, FieldShape>>();
  /** Goes up with every change applied: for caches of what's read from the project. */
  changes = 0;
  /** What's been read again since validation last asked (takeReadChanges). */
  private readLog: ReadChanges = { all: true, sheets: new Set(), rows: new Map(), moved: new Map() };
  /** Every schema ID this project has held, so none is given out again (see freshSchemaId). */
  private heldSchemaIds = new Set<Id>();

  constructor(schema: ResolvedSchema, rootPack = "root") {
    primeResolved(schema);
    this.doc = emptyDoc(schema.schema, rootPack);
    this.wb = new Workbook(rootPack);
    // The engine reads constants from the document's cells (DESIGN §12.4): one copy of each.
    this.engine = new Engine(this.wb, (id) => this.doc.sheets.get(id)?.cells);
    this.engine.setEntityTypes((name) => {
      const t = this.schema.types.get(name);
      return t !== undefined && !t.def.singleton;
    });
    // How a field's literals read in formulas (DESIGN §5.3): dates and durations as numbers,
    // text-like fields as typed. Read from the schema as it is, so schema edits need only a recalc.
    this.engine.setFieldKinds((type, field) => fieldKindOf(this.schema.types.get(type)?.fieldByName.get(field)?.def.type.kind));
    // ENTITY(id, "Trait") and REFS find entities by these: types may share an ID (§5.2).
    this.engine.setTypeInfo({
      traits: (type) => this.schema.types.get(type)?.traits,
      refTargets: (type, field) => {
        let t = this.schema.types.get(type)?.fieldByName.get(field)?.def.type;
        if (t?.kind === "list") t = t.of;
        return t?.kind === "ref" ? t.targets : undefined;
      },
    });
  }

  /** A project showing a document. The engine is built from it, and everything recalculates. */
  /**
   * A project from a document. `saved`, given, has each sheet's formulas as savedValues gave
   * them for this same document (with VALUES_VERSION): those aren't worked out again.
   */
  /**
   * A document's shape, for reading what it holds (a diff) without computing it: its packs,
   * sheets, rows, columns, layouts and cells as typed, but no cell in the formula engine, so
   * no value is computed. Far quicker than fromDoc for a large project.
   */
  static shapeOf(doc: Doc): Project {
    return Project.fromDoc(doc, undefined, false);
  }

  static fromDoc(doc: Doc, saved?: (sheet: SheetId) => Iterable<SavedValue> | undefined, compute = true): Project {
    const root = doc.packs.get(rootPack(doc))!;
    const p = new Project(resolvedSchema(doc), root.id);
    const ops: Op[] = [];
    if (root.name !== root.id) ops.push({ kind: "renamePack", pack: root.id, name: root.name });
    const placed = new Set([root.id]);
    while (placed.size < doc.packs.size)
      for (const x of doc.packs.values())
        if (!placed.has(x.id) && x.parent !== null && placed.has(x.parent)) {
          ops.push({ kind: "createPack", pack: x.id, name: x.name, parent: x.parent });
          placed.add(x.id);
        }
    for (const x of doc.experiments.values()) ops.push({ kind: "createExperiment", experiment: x.id, name: x.name, state: x.state, arms: x.arms.map((a) => ({ ...a })) });
    for (const s of doc.sheets.values()) {
      ops.push({ kind: "createSheet", sheet: s.id, name: s.name, pack: s.pack, sheetKind: s.kind });
      for (const axis of ["row", "col"] as const) {
        const a = axis === "row" ? s.rows : s.cols;
        if (a.order.length) ops.push({ kind: "insert", sheet: s.id, axis, after: null, ids: [...a.order] });
      }
      for (const [type, layout] of s.layouts) ops.push({ kind: "setLayout", sheet: s.id, type, layout });
      for (const [row, flags] of s.rowFlags) for (const flag of flags) ops.push({ kind: "setRowFlag", sheet: s.id, row, flag, on: true });
    }
    // The cells all at once, rather than as an op each: into the document as they are (contents
    // are values, shared safely), and into the engine in bulk. Cells on tombstones go in while
    // their rows are live, and are hidden as they're deleted.
    const dead: Op[] = [];
    for (const s of doc.sheets.values())
      for (const axis of ["row", "col"] as const) {
        const a = axis === "row" ? s.rows : s.cols;
        if (a.dead.size) dead.push({ kind: "delete", sheet: s.id, axis, ids: [...a.dead] });
      }
    p.engine.batch(() => {
      p.apply(ops);
      // Packs were made parents first; their order is the document's, where one moved under a later one comes before it.
      const packs = [...doc.packs.keys()].map((id) => p.doc.packs.get(id)!);
      p.doc.packs.clear();
      for (const x of packs) p.doc.packs.set(x.id, x);
      p.syncOrder();
      for (const s of doc.sheets.values()) {
        // Shared with the document given, copy-on-write (doc.ts, `own`): neither writes the other's.
        const mine = p.doc.sheets.get(s.id)!;
        s.shared = true;
        mine.shared = true;
        mine.cells = s.cells;
        mine.formats = s.formats;
        if (compute) p.engine.loadCells(s.id, s.cells);
      }
      p.apply(dead);
      if (saved)
        for (const s of doc.sheets.values()) {
          const v = saved(s.id);
          if (v) p.engine.restoreValues(s.id, v);
        }
    });
    return p;
  }

  get schema(): ResolvedSchema {
    return resolvedSchema(this.doc);
  }

  // ------------------------------------------------------------ ops

  /**
   * Apply ops: to the document, then to the workbook and engine. Atomic: if one fails,
   * the ones before it are undone and the error is rethrown. That holds for the
   * recalculation the ops cause too. Returns the inverse.
   */
  apply(ops: readonly Op[]): Op[] {
    const done: Op[][] = [];
    const schema = this.doc.schema;
    let undone = false;
    const undo = (): void => {
      undone = true;
      for (const op of undoAll(done)) {
        applyPlain(this.doc, op);
        this.mirror(op);
      }
    };
    try {
      this.engine.batch(() => {
        try {
          for (const op of ops)
            for (const plain of expand(this.doc, op)) {
              done.push(applyPlain(this.doc, plain));
              this.mirror(plain);
            }
        } catch (e) {
          undo();
          throw e;
        } finally {
          if (this.doc.schema !== schema) this.schemaChanged(schema);
        }
      });
    } catch (e) {
      // The recalculation that ends the batch threw, after every op went in: take them back
      // out, so the document is as it was and the caller sees this error, not a later one.
      if (!undone)
        this.engine.batch(() => {
          const now = this.doc.schema;
          undo();
          if (this.doc.schema !== now) this.schemaChanged(now);
        });
      throw e;
    }
    return undoAll(done);
  }

  /** Bring the workbook and engine in line with an op just applied to the document. */
  private mirror(op: Op): void {
    this.changes++;
    if (!CELLS_AND_AXES.has(op.kind)) this.wb.names++;
    const e = this.engine;
    // Sheets and packs moving or renamed: validation goes over everything (sheet names are in
    // its messages, and packs decide what references reach).
    if (EVERYTHING_READ_AGAIN.has(op.kind)) this.forgetReads();
    switch (op.kind) {
      case "setCell":
        return e.setContent(op.sheet, op.row, op.col, op.content);
      case "setFormat":
        // Formats live in the document only; a translation's or override's holds its basis (§15.4), which validation reads.
        if (this.isOverlayCol(op.sheet, op.col) || this.isOverrideRow(op.sheet, op.row)) this.forgetReads(op.sheet, [op.row]);
        return;
      case "insert":
        e.insertIds(op.sheet, op.axis, op.after, op.ids);
        break;
      case "purge":
        e.purgeIds(op.sheet, op.axis, op.ids);
        break;
      case "delete":
        e.killIds(op.sheet, op.axis, op.ids);
        break;
      case "restore":
        e.restoreIds(op.sheet, op.axis, op.ids);
        break;
      case "move":
        e.moveIds(op.sheet, op.axis, op.after, op.ids);
        if (op.axis === "row") this.rowsMoved(op.sheet, op.ids);
        break;
      case "createSheet": {
        this.wb.addSheet(op.name, op.pack, op.sheetKind, op.sheet);
        this.forgetReads(op.sheet);
        if (op.after !== undefined) this.syncOrder();
        e.sheetsChanged();
        const c = op.contents;
        if (c) {
          // Back as it was: rows and columns, layouts, every cell (as edits, so formulas that
          // read it are told), then what was deleted on it.
          if (c.rows.order.length) e.insertIds(op.sheet, "row", null, [...c.rows.order]);
          if (c.cols.order.length) e.insertIds(op.sheet, "col", null, [...c.cols.order]);
          this.syncLayouts(op.sheet);
          for (const [k, content] of c.cells) {
            const bar = k.indexOf("|");
            e.setContent(op.sheet, k.slice(0, bar), k.slice(bar + 1), content);
          }
          if (c.rows.dead.length) e.killIds(op.sheet, "row", [...c.rows.dead]);
          if (c.cols.dead.length) e.killIds(op.sheet, "col", [...c.cols.dead]);
          return;
        }
        return this.syncLayouts(op.sheet);
      }
      case "removeSheet":
        e.clearSheet(op.sheet);
        e.dropSheet(op.sheet);
        this.wb.sheets.delete(op.sheet);
        this.forgetReads(op.sheet);
        return e.sheetsChanged();
      case "orderSheet":
      case "orderPack":
        this.syncOrder();
        return e.sheetsReordered();
      case "renameSheet":
        this.wb.sheet(op.sheet).name = op.name;
        return e.sheetsChanged();
      case "setSheetPack":
        this.forgetReads(op.sheet); // entities carry their pack
        return e.setSheetPack(op.sheet, op.pack);
      case "setLayout":
        return this.syncLayouts(op.sheet);
      case "setRowFlag":
        return; // read from the document
      case "createPack":
        this.wb.addPack(op.name, op.parent, op.pack);
        if (op.after !== undefined) this.syncOrder();
        return;
      case "removePack":
        this.wb.packs.delete(op.pack);
        return;
      case "renamePack":
        this.wb.packs.get(op.pack)!.name = op.name;
        return e.sheetsChanged(); // SHEET("Pack/Sheet")
      case "setPackParent":
        return e.setPackParent(op.pack, op.parent);
      case "createExperiment":
      case "removeExperiment":
      case "setExperiment":
        return this.syncArms();
      case "addSchema":
      case "removeSchema":
      case "setSchema":
      case "moveSchema":
        return; // see schemaChanged, once per apply
      case "renameId":
      case "renameType":
      case "renameField":
      case "renameEnumMember":
        throw new Error(`${op.kind} is expanded before it is mirrored`);
    }
    // Default layouts follow the columns, so a column change can move fields.
    if (op.axis === "col") this.syncLayouts(op.sheet);
    // A row whose cells were all empty has nothing to report; one brought back is read again;
    // and validation hears of rows that come, go or move (singleton blocks follow the order).
    else this.forgetReads(op.sheet, op.ids);
  }

  /** The workbook's sheets and packs in the document's order (which orderSheet and orderPack set). */
  /** The workbook's arm packs (§15.6), one for each arm of the document's experiments, under root. */
  private syncArms(): void {
    const want = new Set<string>();
    for (const x of this.doc.experiments.values()) for (const a of x.arms) want.add(a.id);
    for (const [id, p] of this.wb.packs) if (p.arm && !want.has(id)) this.wb.packs.delete(id);
    for (const id of want) if (!this.wb.packs.has(id)) this.wb.packs.set(id, { id, name: id, parent: this.wb.root, arm: true });
    this.engine.sheetsChanged();
  }

  private syncOrder(): void {
    for (const [map, order] of [
      [this.wb.sheets, [...this.doc.sheets.keys()]],
      [this.wb.packs, [...this.doc.packs.keys()]],
    ] as const) {
      const m = map as Map<string, unknown>;
      // Experiments' arms are packs here and not in the document: they stay, after the rest.
      const entries = [...new Set([...order.filter((k) => m.has(k)), ...m.keys()])].map((k) => [k, m.get(k)] as const);
      m.clear();
      for (const [k, v] of entries) m.set(k, v);
    }
  }

  /**
   * The schema changed from `before`: cells are read under the new one (§5.9). Default layouts
   * follow the fields, column A may name different types, formulas reading fields by name may
   * see different columns, and a field's literals may read differently (a date now). What
   * reads a type that changed in any of these ways recalculates (DESIGN §12.4 step 5: on the
   * largest projects, every formula is tens of seconds), and the rows' entities are read
   * again only if the entity types changed. Validation reads again only the sheets with rows
   * of a type read differently now, or whose column A reads differently (schemaTouched).
   */
  private schemaChanged(before: Schema): void {
    for (const id of schemaNodes(this.doc.schema).keys()) this.heldSchemaIds.add(id);
    // Rows as read hold the schema's fields: read them all again as they're asked for.
    this.reads.clear();
    this.shapes.clear();
    const touched = this.schemaTouched(resolvedOf(before));
    if (touched === "all") this.forgetReads();
    else for (const sheet of touched) this.forgetReads(sheet);
    const was = formulaView(resolvedOf(before)), now = formulaView(this.schema);
    const changed = new Map<string, FieldsChanged>();
    for (const t of new Set([...was.keys(), ...now.keys()])) {
      const a = was.get(t), b = now.get(t);
      if (a !== b) changed.set(t, fieldsChanged(a, b));
    }
    const entityTypes = [...changed.keys()].some((t) => was.get(t)?.startsWith("e") !== now.get(t)?.startsWith("e"));
    const types = new Set([...now].filter(([, v]) => v.startsWith("e")).map(([t]) => t));
    for (const s of this.wb.sheets.values()) {
      if (s.kind === "scratch") continue;
      this.engine.keepLayouts(s.id, types);
      this.syncLayouts(s.id, false);
    }
    this.engine.schemaTypesChanged(changed, entityTypes);
  }

  /**
   * The data sheets whose rows validation would read differently under this schema than under
   * `before`: those with rows of a type read differently (readView), or column A texts that
   * name another type, or none, or say so otherwise (an unknown type's hint lists the types).
   */
  private schemaTouched(before: ResolvedSchema): Set<SheetId> | "all" {
    // Dimensions (§15.1) say how every override and condition reads, and which warn (§15.8).
    const dims = (s: ResolvedSchema) => JSON.stringify(s.schema.dimensions, (k, x) => (k === "description" ? undefined : x));
    if (dims(before) !== dims(this.schema)) return "all";
    const was = readView(before), now = readView(this.schema);
    const touched = new Set<string>();
    for (const t of new Set([...was.keys(), ...now.keys()])) if (was.get(t) !== now.get(t)) touched.add(t);
    // Column A reads by the types' names and which are singletons: with those the same, the same.
    const names = (s: ResolvedSchema) => [...s.types].map(([n, t]) => `${n}${t.def.singleton ? "!" : ""}`).sort().join(",");
    const sameNames = names(before) === names(this.schema);
    if (sameNames && !touched.size) return new Set();
    const out = new Set<SheetId>();
    const reads = new Map<string, boolean>(); // column A's text → whether its rows read differently
    const differs = (text: string): boolean => {
      let d = reads.get(text);
      if (d === undefined) {
        const a = classify(before, text), b = classify(this.schema, text);
        d = ("type" in a && a.type !== null && touched.has(a.type)) || ("type" in b && b.type !== null && touched.has(b.type)) || (!sameNames && JSON.stringify(a) !== JSON.stringify(b));
        reads.set(text, d);
      }
      return d;
    };
    for (const s of this.wb.sheets.values()) {
      if (s.kind === "scratch" || s.cols.length < 1) continue;
      for (const text of this.columnATexts(s.id))
        if (differs(text)) {
          out.add(s.id);
          break;
        }
    }
    return out;
  }

  /** Each data sheet's different texts in column A, as last read, and what they were read from. */
  private colATexts = new Map<SheetId, { epoch: number; rows: readonly RowId[]; count: number; colA: ColId; texts: ReadonlySet<string> }>();

  /**
   * The different texts in a data sheet's column A (as its values read): what a schema edit asks
   * of each row (pinLayouts, schemaTouched), on the largest projects millions of rows. Kept
   * until a cell on the sheet changes, or its rows or first column do.
   */
  /** The entity types with rows on a data sheet, commented out or not, as column A reads now. */
  entityTypesOn(sheet: SheetId): Set<string> {
    const out = new Set<string>();
    if (this.wb.sheet(sheet).kind === "scratch" || this.wb.sheet(sheet).cols.length < 1) return out;
    for (const text of this.columnATexts(sheet)) {
      const rc = classify(this.schema, text);
      if (rc.kind === "entity") out.add(rc.type);
    }
    return out;
  }

  private columnATexts(sheet: SheetId): ReadonlySet<string> {
    const s = this.wb.sheet(sheet);
    const colA = s.cols.idAt(1);
    const rows = s.rows.liveIds();
    const epoch = this.engine.cellsEpoch(sheet);
    const had = this.colATexts.get(sheet);
    if (had && had.epoch === epoch && had.rows === rows && had.count === rows.length && had.colA === colA) return had.texts;
    const texts = new Set<string>();
    for (const row of rows) texts.add(String(this.engine.cellById(sheet, row, colA).value ?? ""));
    this.colATexts.set(sheet, { epoch, rows, count: rows.length, colA, texts });
    return texts;
  }

  /**
   * Run an edit written against positions. Reading a position past the end of a sheet
   * creates its rows or columns in the workbook (grids are unbounded); those become
   * insert ops, ahead of the edit's own.
   */
  private edit(fn: () => Op[]): Edit {
    const appendInverse: Op[] = [];
    const appends = this.syncAppends(appendInverse);
    let own: Op[];
    try {
      own = fn();
      appends.push(...this.syncAppends(appendInverse));
    } catch (e) {
      this.dropAppends(appendInverse);
      throw e;
    }
    try {
      const inverse = this.apply(own);
      return { ops: [...appends, ...own], inverse: [...inverse, ...appendInverse] };
    } catch (e) {
      this.dropAppends(appendInverse);
      throw e;
    }
  }

  /**
   * Rows and columns the workbook created past the end of a sheet, added to the
   * document as insert ops. The workbook already has them, so they aren't mirrored; the engine
   * is told, so formulas come to what they do wherever the ops are applied.
   */
  private syncAppends(inverse: Op[]): Op[] {
    const out: Op[] = [];
    for (const s of this.wb.sheets.values()) {
      const d = this.doc.sheets.get(s.id)!;
      for (const axis of ["row", "col"] as const) {
        const have = (axis === "row" ? d.rows : d.cols).order;
        const all = (axis === "row" ? s.rows : s.cols).order();
        if (all.length <= have.length) continue;
        const op: Op = { kind: "insert", sheet: s.id, axis, after: have.at(-1) ?? null, ids: all.slice(have.length) };
        inverse.unshift(...applyPlain(this.doc, op));
        out.push(op);
        this.engine.idsAppended(s.id, axis, op.ids);
        if (axis === "col") this.syncLayouts(s.id);
      }
    }
    return out;
  }

  /**
   * Rows and columns a formula just read (parseInput) named past a sheet's end, added to the
   * document: null if there are none. For a change built outside `edit` (Sapwood's).
   */
  takeAppends(): Edit | null {
    const inverse: Op[] = [];
    const ops = this.syncAppends(inverse);
    return ops.length ? { ops, inverse } : null;
  }

  private dropAppends(inverse: Op[]): void {
    if (inverse.length) this.apply(inverse);
    inverse.length = 0;
  }

  // ------------------------------------------------------------ structure

  addPack(name: string, parent: PackId = this.wb.root): PackId {
    let id = name;
    for (let n = 1; this.doc.packs.has(id); n++) id = `p${this.wb.idSalt}${n}`;
    this.apply([{ kind: "createPack", pack: id, name, parent }]);
    return id;
  }

  addSheet(name: string, pack: PackId = this.wb.root, kind: SheetKind = "data"): SheetId {
    const id = this.wb.freshSheetId();
    this.apply([{ kind: "createSheet", sheet: id, name, pack, sheetKind: kind }]);
    return id;
  }

  sheetId(name: string, pack: PackId = this.wb.root): SheetId {
    const s = this.wb.findSheet(pack, name);
    if (!s) throw new Error(`No sheet "${name}" in pack ${pack}`);
    return s.id;
  }

  /** Set the columns (from C) for a type on a sheet, as field specs: `cooldown`, `price.amount`, `projectiles[0]`. */
  setLayout(sheet: SheetId, type: string, specs: readonly string[]): Edit {
    return this.edit(() => {
      const t = this.schema.types.get(type);
      if (!t) throw new Error(`Unknown type ${type}`);
      const cols = this.wb.sheet(sheet).cols;
      const ids = Array.from({ length: specs.length }, (_, i) => cols.idAt(3 + i));
      const { layout, errors } = buildLayout(this.schema, t, specs, ids);
      if (errors.length) throw new Error(errors.map((e) => e.message).join("; "));
      return [{ kind: "setLayout", sheet, type, layout }];
    });
  }

  layout(sheet: SheetId, type: string): Layout {
    return sheetLayout(this.schema, this.doc.sheets.get(sheet)!, type);
  }

  /** Whether a column holds translations (§15.5) or overrides (§15.2) for some type on the sheet. */
  /** A row whose ID says where it holds (`s3@ios`, §15.3): its cells are overrides, whose basis validation reads. */
  private isOverrideRow(sheet: SheetId, row: RowId): boolean {
    const s = this.wb.sheets.get(sheet);
    if (!s || s.kind === "scratch" || !this.schema.dimensions.length || s.cols.length < 2) return false;
    const id = this.engine.cellById(sheet, row, s.cols.idAt(2)).value;
    return typeof id === "string" && id.includes("@");
  }

  private isOverlayCol(sheet: SheetId, col: ColId): boolean {
    for (const l of this.doc.sheets.get(sheet)?.layouts.values() ?? []) for (const c of l) if (c.col === col && isOverlay(c)) return true;
    return false;
  }

  /** Tell the engine which column holds each single-cell field, for `ENTITY(id).field`. */
  private syncLayouts(sheet: SheetId, reread = true): void {
    if (reread) this.forgetReads(sheet); // rows are read through the layouts, an arm's too
    if (this.wb.sheet(sheet).kind !== "data") return;
    for (const [name, t] of this.schema.types) {
      if (t.def.singleton) continue;
      // Every field is known to formulas; one without a single column of its own reads as blank.
      const cols = new Map<string, ColId | null>(t.fields.map((f) => [f.def.name, null]));
      for (const c of this.layout(sheet, name)) {
        if (c.path.length || c.index !== undefined) continue;
        cols.set(t.fields.find((f) => f.def.id === c.field)!.def.name, c.col);
      }
      this.engine.setLayoutColumns(sheet, name, cols);
    }
  }

  // ------------------------------------------------------------ edits by position

  // ------------------------------------------------------------ schema edits (§5.9)

  /** A schema ID no node uses yet, with this project's salt: `f1`, `t2`… */
  /**
   * A schema ID that isn't in use, numbered past the highest in use, and never one this
   * project has held before: a removed field's ID given to a new field would make any copy
   * of the old state read the new field as the old one.
   */
  freshSchemaId(prefix: string, taken: ReadonlySet<Id> = new Set()): Id {
    const nodes = schemaNodes(this.doc.schema);
    for (const id of nodes.keys()) this.heldSchemaIds.add(id);
    const stem = `${prefix}${this.wb.idSalt}`;
    let n = 0;
    for (const id of this.heldSchemaIds) {
      if (!id.startsWith(stem)) continue;
      const k = Number(id.slice(stem.length));
      if (Number.isInteger(k) && k > n) n = k;
    }
    for (;;) {
      const id = `${stem}${++n}`;
      if (!this.heldSchemaIds.has(id) && !taken.has(id)) return id;
    }
  }

  private fieldDef(f: FieldInput, taken: Set<Id>): SchemaDef {
    const id = f.id ?? this.freshSchemaId("f", taken);
    taken.add(id);
    return { ...f, id, type: typeof f.type === "string" ? parseType(f.type) : f.type };
  }

  /**
   * A schema edit. Default layouts follow the schema's field order, so adding or removing
   * a field (or a trait) would shift every later column on sheets already holding rows of
   * the type. On those sheets the layout is pinned first, as it is: removed fields' columns
   * drop out of it (their cells become scratch) and new fields are appended (§5.9). Where
   * the result is just the new default, nothing is pinned. Custom layouts get new fields
   * appended too.
   */
  private schemaEdit(make: () => Op[]): Edit {
    return this.edit(() => this.withPinnedLayouts(make()));
  }

  /** Schema ops (renames included), preceded by the layout pins they need here (see schemaEdit). */
  withPinnedLayouts(ops: Op[]): Op[] {
    const after = cloneDoc(this.doc);
    for (const op of ops) applyOp(after, op);
    const next = resolvedSchema(after);
    const pinned = [...this.pinLayouts(next), ...ops];
    return [...pinned, ...this.declaredColumnOps(next, pinned)];
  }

  /**
   * The columns a schema edit newly declares (§15.2): a field given `varies: [locale]` or
   * `[platform]`, or a declared dimension given a value, gets a column for each new one on each
   * sheet with rows of its type, just after the field's columns. Columns already there stay as
   * they are; one taken out by hand comes back only when it's declared afresh.
   */
  private declaredColumnOps(next: ResolvedSchema, done: readonly Op[]): Op[] {
    const now = this.schema;
    const nowById = new Map([...now.types.values()].map((t) => [t.def.id, t]));
    const nextById = new Map([...next.types.values()].map((t) => [t.def.id, t]));
    const key = (d: DeclaredColumn) => `${d.field}\u0000${d.locale ?? ""}\u0000${d.condition ?? ""}`;
    const fresh = new Map<string, DeclaredColumn[]>(); // by the type's name after the edit
    for (const t of next.types.values()) {
      if (t.def.singleton) continue;
      const before = nowById.get(t.def.id);
      const had = new Set(before && !before.def.singleton ? declaredColumns(now, before).map(key) : []);
      const add = declaredColumns(next, t).filter((d) => !had.has(key(d)));
      if (add.length) fresh.set(t.def.name, add);
    }
    if (!fresh.size) return [];
    const doc = cloneDoc(this.doc);
    for (const op of done) applyOp(doc, op);
    const out: Op[] = [];
    const run = (op: Op) => (out.push(op), applyOp(doc, op));
    for (const s of this.wb.sheets.values()) {
      if (s.kind === "scratch" || s.cols.length < 1) continue;
      // The types of its rows once the edit is done: by ID, so a rename keeps them.
      const types = new Set<string>();
      for (const text of this.columnATexts(s.id)) {
        const rc = classify(now, text);
        const same = rc.kind === "entity" ? nextById.get(now.types.get(rc.type)!.def.id) : undefined;
        if (same) types.add(same.def.name);
        else {
          const rn = classify(next, text);
          if (rn.kind === "entity") types.add(rn.type);
        }
      }
      this.declaredOnSheet(next, doc, run, s, types, fresh);
    }
    return out;
  }

  /**
   * Add a sheet's declared columns that `fresh` lists for its types (§15.2), working on `doc`
   * (a copy, brought up to date as each op is `run`): every type on the sheet is pinned to its
   * columns first, since inserting shifts default layouts.
   */
  private declaredOnSheet(next: ResolvedSchema, doc: Doc, run: (op: Op) => void, s: { id: SheetId; cols: { freshIds(n: number): string[] } }, types: ReadonlySet<string>, fresh: ReadonlyMap<string, DeclaredColumn[]>): void {
    const sd = () => doc.sheets.get(s.id)!;
    // Types with a declared column to add here: for a field with a column (a default layout has one for each).
    const wanted = [...types].filter((t) => {
      const custom = sd().layouts.get(t);
      const kept = keptOverlays(sd(), t);
      return fresh.get(t)?.some((d) => !kept.some((c) => isDeclared(c, d)) && (!custom || custom.some((c) => c.field === d.field && !isOverlay(c))));
    });
    if (!wanted.length) return;
    // Inserting columns shifts default layouts: every type on the sheet keeps its columns, those
    // past the sheet's end (fields it has no column for yet) made first.
    const reach = Math.max(0, ...[...types].filter((t) => !sd().layouts.has(t) && next.types.has(t)).map((t) => next.types.get(t)!.fields.length + 2));
    const short = reach - liveIds(sd().cols).length;
    if (short > 0) run({ kind: "insert", sheet: s.id, axis: "col", after: sd().cols.order.at(-1) ?? null, ids: s.cols.freshIds(short) });
    for (const name of types) if (!sd().layouts.has(name) && next.types.has(name)) run({ kind: "setLayout", sheet: s.id, type: name, layout: sheetLayout(next, sd(), name) });
    for (const name of wanted) {
      const base = sheetLayout(next, sd(), name);
      const kept = keptOverlays(sd(), name);
      const added: LayoutColumn[] = [];
      const byField = new Map<string, DeclaredColumn[]>();
      for (const d of fresh.get(name)!) {
        if (!base.some((c) => c.field === d.field)) continue; // the field has no column here
        if (kept.some((c) => isDeclared(c, d))) continue;
        (byField.get(d.field) ?? byField.set(d.field, []).get(d.field)!).push(d);
      }
      for (const [field, list] of byField) {
        const live = liveIds(sd().cols);
        const at = new Map(live.map((c, i) => [c, i]));
        const anchor = [...base, ...kept].filter((c) => c.field === field).reduce((a, c) => ((at.get(c.col) ?? -1) > (at.get(a) ?? -1) ? c.col : a), live[1]!);
        const ids = s.cols.freshIds(list.length);
        run({ kind: "insert", sheet: s.id, axis: "col", after: anchor, ids });
        list.forEach((d, i) => added.push(d.locale !== undefined ? { col: ids[i]!, field, path: [], locale: d.locale } : { col: ids[i]!, field, path: [], condition: d.condition! }));
      }
      if (added.length) run({ kind: "setLayout", sheet: s.id, type: name, layout: [...base, ...kept, ...added] });
    }
  }

  /**
   * The declared columns (§15.2) for types whose first rows on a sheet a change just wrote:
   * `written` holds, by sheet, the rows whose column A it wrote ("all" for a sheet it made). A
   * type with other rows there was there before, and keeps its columns as they are, so one
   * taken out by hand stays out.
   */
  arrivedColumnOps(written: ReadonlyMap<SheetId, ReadonlySet<RowId> | "all">): Op[] {
    const schema = this.schema;
    const out: Op[] = [];
    let declaring = declaringTypes.get(schema);
    if (!declaring) declaringTypes.set(schema, (declaring = new Set([...schema.types.values()].filter((t) => !t.def.singleton && declaredColumns(schema, t).length).map((t) => t.def.name))));
    if (!declaring.size) return out;
    let doc: Doc | null = null;
    for (const [id, rows] of written) {
      const s = this.wb.sheets.get(id);
      if (!s || s.kind === "scratch" || s.cols.length < 1) continue;
      const colA = s.cols.idAt(1);
      const typeAt = (row: RowId) => {
        const rc = classify(schema, String(this.engine.cellById(id, row, colA).value ?? ""));
        return rc.kind === "entity" ? rc.type : null;
      };
      const live = s.rows.liveIds();
      const arrived = new Set<string>();
      for (const row of rows === "all" ? live : rows) {
        const t = s.rows.has(row) && !s.rows.isDead(row) ? typeAt(row) : null;
        if (t !== null && declaring.has(t)) arrived.add(t);
      }
      if (rows !== "all" && arrived.size)
        for (const row of live) {
          if (rows.has(row)) continue;
          const t = typeAt(row);
          if (t !== null) arrived.delete(t);
          if (!arrived.size) break;
        }
      if (!arrived.size) continue;
      const fresh = new Map([...arrived].map((t) => [t, declaredColumns(schema, schema.types.get(t)!)]));
      const d = (doc ??= cloneDoc(this.doc));
      this.declaredOnSheet(schema, d, (op) => (out.push(op), applyOp(d, op)), s, this.entityTypesOn(id), fresh);
    }
    return out;
  }

  private pinLayouts(next: ResolvedSchema): Op[] {
    const out: Op[] = [];
    const now = this.schema;
    // By ID: a type renamed in the same edit is still the same type. Pins use the name it has
    // now; the rename moves them.
    const byId = new Map([...next.types.values()].map((t) => [t.def.id, t]));
    for (const s of this.wb.sheets.values()) {
      if (s.kind === "scratch" || s.cols.length < 1) continue;
      const doc = this.doc.sheets.get(s.id)!;
      // Each type to pin, by the name its layout is kept under: the type's name now, or, for
      // rows that only become it in this edit (their type removed, and another renamed to its
      // name), its new name, as the rows' layout is found once the edit is done.
      const types = new Map<string, string>(); // layout key → the type's name now
      // What follows depends only on column A's text: each different one once.
      for (const text of this.columnATexts(s.id)) {
        const rc = classify(now, text);
        if (rc.kind === "entity") types.set(rc.type, rc.type);
        const rn = classify(next, text);
        if (rn.kind !== "entity") continue;
        const id = next.types.get(rn.type)!.def.id;
        if (rc.kind === "entity" && byId.has(now.types.get(rc.type)!.def.id)) continue; // their type stays theirs
        const name = [...now.types.values()].find((x) => x.def.id === id)?.def.name;
        if (name !== undefined && !doc.layouts.has(rn.type) && !doc.layouts.has(name)) types.set(rn.type, name);
      }
      const extra: ColId[] = [];
      const pins: Op[] = [];
      // A removed type's layouts go with it: left behind, they'd apply to a type given its
      // name later (in this edit or another), with columns for fields it doesn't have.
      for (const t of now.types.values()) if (!byId.has(t.def.id) && doc.layouts.has(t.def.name)) pins.push({ kind: "setLayout", sheet: s.id, type: t.def.name, layout: null });
      for (const [key, type] of types) {
        const old = now.types.get(type)!;
        const t = byId.get(old.def.id);
        if (!t) continue;
        const custom = doc.layouts.has(key);
        const ids = new Set(t.fields.map((f) => f.def.id));
        // Rows that become the type here take it as removals have left it (they come before
        // renames): its default layout, of the fields it keeps.
        const layout = key === type
          ? this.layout(s.id, type).filter((c) => ids.has(c.field))
          : old.fields.filter((f) => ids.has(f.def.id)).flatMap((f, i): LayoutColumn[] => (3 + i <= s.cols.length ? [{ col: s.cols.idAt(3 + i), field: f.def.id, path: [] }] : []));
        // New fields go after the last column. A custom layout keeps hiding the fields it hid.
        const known = custom ? new Set(old.fields.map((f) => f.def.id)) : new Set(layout.map((c) => c.field));
        const fresh = t.fields.filter((f) => !known.has(f.def.id));
        const live = s.cols.liveIds();
        const at = (c: LayoutColumn) => live.indexOf(c.col) + 1;
        // A custom layout's translation columns (§15.5) stay, and new fields go after them too.
        const translations = custom ? keptOverlays(doc, key) : [];
        let pos = Math.max(2, ...layout.map(at), ...translations.map(at)) + 1;
        const freshAt = fresh.map(() => pos++);
        if (custom && !fresh.length) continue; // removed fields already drop out of custom layouts
        // Already the new default: fields in order, one whole column each, from C.
        const slots = [...layout.map((c) => ({ field: c.field, whole: !c.path.length && c.index === undefined, pos: at(c) })), ...fresh.map((f, i) => ({ field: f.def.id, whole: true, pos: freshAt[i]! }))];
        const isDefault = !custom && slots.length === t.fields.length && slots.every((c, i) => c.field === t.fields[i]!.def.id && c.whole && c.pos === 3 + i);
        if (isDefault) continue;
        // Past the sheet's last column, new fields get columns of their own.
        fresh.forEach((f, i) => {
          const p = freshAt[i]!;
          while (s.cols.length + extra.length < p) extra.push(...s.cols.freshIds(1));
          layout.push({ col: p <= s.cols.length ? s.cols.idAt(p) : extra[p - s.cols.length - 1]!, field: f.def.id, path: [] });
        });
        pins.push({ kind: "setLayout", sheet: s.id, type: key, layout: [...layout, ...translations] });
      }
      if (extra.length) out.push({ kind: "insert", sheet: s.id, axis: "col", after: doc.cols.order.at(-1) ?? null, ids: extra });
      out.push(...pins);
    }
    return out;
  }

  /** A definition by name, or a rule by ID. */
  private defNode(name: string): { section: Section; def: SchemaDef } {
    const d = defByName(this.doc.schema, name);
    if (d) return d;
    const rule = siblings(this.doc.schema, "rules").find((r) => r.id === name);
    if (rule) return { section: "rules", def: rule };
    throw new Error(`No type, trait, struct, union, enum or rule called ${name}`);
  }

  private fieldNode(owner: string, field: string): SchemaDef {
    const f = (this.defNode(owner).def.fields as SchemaDef[] | undefined)?.find((x) => x.name === field);
    if (!f) throw new Error(`${owner} has no field ${field}`);
    return f;
  }

  /**
   * Add a type, trait, struct, union, enum or rule, after the one named `after` (default:
   * last). Fields may be given with it.
   */
  addDef(section: Exclude<Section, "settings">, def: { id?: Id; fields?: FieldInput[]; [k: string]: unknown }, after?: string): Edit & { id: Id } {
    const prefix = { dimensions: "d", enums: "e", traits: "tr", structs: "s", unions: "u", types: "t", rules: "r", wizards: "w", export: "x" }[section];
    const id = def.id ?? this.freshSchemaId(prefix);
    const taken = new Set([id]);
    const full: SchemaDef = { ...def, id };
    if (def.fields) full.fields = def.fields.map((f) => this.fieldDef(f, taken));
    const list = siblings(this.doc.schema, section);
    const anchor = after === undefined ? (list.at(-1)?.id ?? null) : this.defNode(after).def.id;
    return { ...this.schemaEdit(() => [{ kind: "addSchema", parent: section, def: full, after: anchor }]), id };
  }

  /** Add a field to a type, trait or struct, after the field named `after` (default: last). */
  addField(owner: string, field: FieldInput, after?: string): Edit & { id: Id } {
    const o = this.defNode(owner).def;
    const fields = o.fields as SchemaDef[] | undefined;
    if (!fields) throw new Error(`${owner} can't have fields`);
    if (fields.some((f) => f.name === field.name)) throw new Error(`${owner} already has a field ${field.name}`);
    const def = this.fieldDef(field, new Set());
    const anchor = after === undefined ? (fields.at(-1)?.id ?? null) : this.fieldNode(owner, after).id;
    return { ...this.schemaEdit(() => [{ kind: "addSchema", parent: o.id, def, after: anchor }]), id: def.id };
  }

  /** Set properties of a definition; `null` clears one. Use renameType for the name. */
  setDef(name: string, props: Record<string, unknown>): Edit {
    return this.setProps(this.defNode(name).def.id, props, "renameType");
  }

  /** Set properties of a field (`type` may be text); `null` clears one. Use renameField for the name. */
  setField(owner: string, field: string, props: Record<string, unknown>): Edit {
    const p: Record<string, unknown> = { ...props };
    if (typeof p.type === "string") p.type = parseType(p.type);
    return this.setProps(this.fieldNode(owner, field).id, p, "renameField");
  }

  private setProps(id: Id, props: Record<string, unknown>, rename: string): Edit {
    if ("name" in props) throw new Error(`Use ${rename} to change a name`);
    return this.schemaEdit(() =>
      Object.entries(props).map(([key, value]): Op => (value === null || value === undefined ? { kind: "setSchema", id, key } : { kind: "setSchema", id, key, value })),
    );
  }

  /**
   * Remove a definition. Rows of a removed type become invalid until deleted or commented
   * out (§5.9); `affected` lists them, for the user to confirm first.
   */
  removeDef(name: string): Edit & { affected: Location[] } {
    const d = this.defNode(name);
    const affected = d.section === "types" ? this.project().entities.filter((e) => e.type === name).map((e) => e.at) : [];
    return { ...this.schemaEdit(() => [{ kind: "removeSchema", id: d.def.id }]), affected };
  }

  /**
   * Remove a field. Its cells stay, as scratch (§5.9). `affected` lists the ones holding
   * data in entity and singleton rows, for the user to confirm first.
   */
  removeField(owner: string, field: string): Edit & { affected: Location[] } {
    const f = this.fieldNode(owner, field);
    const p = this.project();
    const affected: Location[] = [];
    for (const e of p.entities)
      for (const entry of e.fields.values())
        if (entry.field.id === f.id && (entry.value !== undefined || entry.formula || entry.invalid)) affected.push(...entry.cells);
    for (const s of p.singletons) if (s.field.id === f.id) affected.push(s.at);
    return { ...this.schemaEdit(() => [{ kind: "removeSchema", id: f.id }]), affected };
  }

  /** Rename a type, trait, struct, union or enum (§8.2). Reports the formulas and rules it can't rewrite. */
  renameType(name: string, to: string): Edit & RenameReport {
    const id = this.defNode(name).def.id;
    const report = renameTypeMentions(this.doc, id);
    return { ...this.edit(() => [{ kind: "renameType", id, name: to }]), ...report };
  }

  /** Rename a field of a type, trait or struct (§8.2). Reports the formulas and rules it can't rewrite. */
  renameField(owner: string, field: string, to: string): Edit & RenameReport {
    const id = this.fieldNode(owner, field).id;
    const report = renameFieldMentions(this.doc, id);
    return { ...this.edit(() => [{ kind: "renameField", id, name: to }]), ...report };
  }

  /** Rename an enum member, rewriting every cell that holds it (§8.2). */
  renameEnumMember(enumName: string, from: string, to: string): Edit & RenameReport {
    const id = this.defNode(enumName).def.id;
    const report = renameMemberMentions(this.doc, from);
    return { ...this.edit(() => [{ kind: "renameEnumMember", enum: id, from, to }]), ...report };
  }

  /** Set a cell from user input, by A1 address. */
  set(sheet: SheetId, a1: string, input: string): Edit {
    return this.edit(() => {
      const { row, col } = this.locate(sheet, a1);
      return [{ kind: "setCell", sheet, row, col, content: this.parseInput(sheet, input) }];
    });
  }

  /** Write rows of inputs starting at row 1 (or `fromRow`). Values are typed as in a cell. */
  setRows(sheet: SheetId, rows: readonly (readonly string[])[], fromRow = 1): Edit {
    return this.edit(() => {
      const s = this.wb.sheet(sheet);
      const ops: Op[] = [];
      rows.forEach((r, i) =>
        r.forEach((v, j) => {
          if (v !== "") ops.push({ kind: "setCell", sheet, row: s.rows.idAt(fromRow + i), col: s.cols.idAt(j + 1), content: this.parseInput(sheet, v) });
        }),
      );
      return ops;
    });
  }

  /** Set a cell's format (null clears it). */
  setFormat(sheet: SheetId, a1: string, format: Format | null): Edit {
    return this.edit(() => {
      const { row, col } = this.locate(sheet, a1);
      return [{ kind: "setFormat", sheet, row, col, format }];
    });
  }

  /** What a formula bar shows for a cell: the text that, typed in, gives what it holds. */
  inputAt(sheet: SheetId, row: RowId, col: ColId): string {
    return contentInput(this.doc.sheets.get(sheet)?.cells.get(cellKey(row, col)) ?? null, { wb: this.wb, sheet });
  }

  format(sheet: SheetId, row: RowId, col: ColId): Format | null {
    return this.doc.sheets.get(sheet)?.formats.get(cellKey(row, col)) ?? null;
  }

  /** Insert `count` rows (or columns) before position `pos`. */
  insert(sheet: SheetId, axis: Axis, pos: number, count = 1): Edit {
    return this.edit(() => {
      const a = this.axisOf(sheet, axis);
      const after = pos > 1 ? a.idAt(pos - 1) : null;
      return [{ kind: "insert", sheet, axis, after, ids: a.freshIds(count) }];
    });
  }

  /**
   * Keep every type's columns where they are on a data sheet, before columns are inserted,
   * deleted or moved: a type with no custom layout maps its fields by position from C
   * (§6.3), so a column put before them would move each field to the next column's data.
   * Each such type used on the sheet gets its default layout as a custom one, by column ID.
   */
  pinColumns(sheet: SheetId): Edit {
    return this.edit(() => {
      const s = this.wb.sheet(sheet);
      if (s.kind === "scratch" || s.cols.length < 1) return [];
      const doc = this.doc.sheets.get(sheet)!;
      const colA = s.cols.idAt(1);
      const types = new Set<string>();
      for (const row of s.rows.liveIds()) {
        const rc = classify(this.schema, String(this.engine.cellById(sheet, row, colA).value ?? ""));
        if (rc.kind === "entity" && !doc.layouts.has(rc.type)) types.add(rc.type);
      }
      return [...types].map((type): Op => ({ kind: "setLayout", sheet, type, layout: this.layout(sheet, type) }));
    });
  }

  /** Delete `count` rows (or columns) from position `pos`. */
  remove(sheet: SheetId, axis: Axis, pos: number, count = 1): Edit {
    return this.edit(() => [{ kind: "delete", sheet, axis, ids: this.axisOf(sheet, axis).liveIds().slice(pos - 1, pos - 1 + count) }]);
  }

  /** Move `count` rows (or columns) at `pos` so they start at position `to` (counted once they're taken out). */
  move(sheet: SheetId, axis: Axis, pos: number, count: number, to: number): Edit {
    return this.edit(() => {
      const live = this.axisOf(sheet, axis).liveIds();
      const ids = live.slice(pos - 1, pos - 1 + count);
      const rest = live.filter((id) => !ids.includes(id));
      const at = Math.min(to - 1, rest.length);
      return [{ kind: "move", sheet, axis, after: at > 0 ? rest[at - 1]! : null, ids }];
    });
  }

  /**
   * Move the rows (or columns) at these positions, in their order, so they land just before
   * position `before` (as they are now; one past the last for the end). They needn't be
   * next to each other: they come together. No ops if nothing would move.
   */
  moveSet(sheet: SheetId, axis: Axis, positions: readonly number[], before: number): Edit {
    return this.edit(() => {
      const live = this.axisOf(sheet, axis).liveIds();
      const at = new Set(positions.filter((x) => x >= 1 && x <= live.length));
      if (at.size === 0) return [];
      const ids = live.filter((_, i) => at.has(i + 1));
      let after: string | null = null;
      for (let i = Math.min(before, live.length + 1) - 2; i >= 0; i--)
        if (!at.has(i + 1)) {
          after = live[i]!;
          break;
        }
      const rest = live.filter((_, i) => !at.has(i + 1));
      const k = after === null ? 0 : rest.indexOf(after) + 1;
      const result = [...rest.slice(0, k), ...ids, ...rest.slice(k)];
      if (result.every((id, i) => id === live[i])) return [];
      return [{ kind: "move", sheet, axis, after, ids }];
    });
  }

  /** Rename an entity ID and every literal reference to it (§8.2). Lists the formulas that mention it, which it leaves alone. */
  renameId(from: string, to: string): Edit & { formulas: { sheet: SheetId; row: RowId; col: ColId }[] } {
    const e = this.edit(() => [{ kind: "renameId", from, to }]);
    return { ...e, formulas: renameIdFormulas(this.doc, from) };
  }

  /** User input as stored content: a formula bound against stable IDs, or a literal. */
  parseInput(sheet: SheetId, input: string): Content {
    input = input.toWellFormed(); // text.ts
    if (input.startsWith("=") && input.length > 1) {
      try {
        return { f: bind(parseFormula(input), { wb: this.wb, sheet }) };
      } catch (e) {
        if (e instanceof FormulaSyntaxError) return { bad: input, code: "#ERROR!", message: e.message };
        if (e instanceof BindError) return { bad: input, code: e.code, message: e.message };
        throw e;
      }
    }
    const v = parseInput(input);
    return v === null || isErr(v) ? null : { v };
  }

  private locate(sheet: SheetId, a1: string): { row: RowId; col: ColId } {
    const m = /^([A-Za-z]{1,3})([0-9]+)$/.exec(a1);
    if (!m) throw new Error(`bad cell address ${a1}`);
    const s = this.wb.sheet(sheet);
    return { row: s.rows.idAt(Number(m[2])), col: s.cols.idAt(colToNumber(m[1]!)) };
  }

  private axisOf(sheet: SheetId, axis: Axis) {
    const s = this.wb.sheet(sheet);
    return axis === "row" ? s.rows : s.cols;
  }

  // ------------------------------------------------------------ projection

  /** Forget rows as read (all of them; a sheet's; or some rows), so they're read again, and log it for validation. */
  private forgetReads(sheet?: SheetId, rows?: Iterable<RowId>): void {
    const log = this.readLog;
    if (sheet === undefined) {
      this.reads.clear();
      this.shapes.clear();
      log.all = true;
    } else if (rows === undefined) {
      this.reads.delete(sheet);
      this.shapes.delete(sheet);
      if (!log.all) log.sheets.add(sheet);
    } else {
      const reads = this.reads.get(sheet);
      for (const row of rows) {
        reads?.delete(row);
        if (!log.all) log.rows.set(row, sheet);
      }
    }
    if (log.rows.size + log.moved.size > READ_CHANGES_LIMIT) log.all = true;
    if (log.all) {
      log.sheets.clear();
      log.rows.clear();
      log.moved.clear();
    }
  }

  /** Log rows moved, for validation: the order of entities sharing an ID may have changed. */
  private rowsMoved(sheet: SheetId, rows: readonly RowId[]): void {
    const log = this.readLog;
    if (log.all || log.sheets.has(sheet)) return;
    for (const row of rows) log.moved.set(row, sheet);
    if (log.rows.size + log.moved.size > READ_CHANGES_LIMIT) {
      log.all = true;
      log.sheets.clear();
      log.rows.clear();
      log.moved.clear();
    }
  }

  /** Take the engine's news of rows whose cells changed. */
  private refreshReads(): void {
    const changed = this.engine.takeChangedRows();
    if (changed === "all") this.forgetReads();
    else {
      const bySheet = new Map<SheetId, RowId[]>();
      for (const [row, sheet] of changed) {
        const l = bySheet.get(sheet);
        if (l) l.push(row);
        else bySheet.set(sheet, [row]);
      }
      for (const [sheet, rows] of bySheet) this.forgetReads(sheet, rows);
    }
  }

  /**
   * Before a trial (Sapwood's previews: a change made and taken back at once), what validation
   * relies on: the schema and the rows still to be read again. See trialTakenBack.
   */
  trialMark(): TrialMark {
    this.refreshReads();
    const log = this.readLog;
    return { schema: this.doc.schema, log: { all: log.all, sheets: new Set(log.sheets), rows: new Map(log.rows), moved: new Map(log.moved) } };
  }

  /**
   * After a trial taken back: if it changed the schema and changed it back, the schema as it
   * was (the same object, so validation's index holds) and only the rows that were to be read
   * again before it. A schema change has every row read again, and so would its undoing:
   * seconds on a large project, for each preview. Content is as it was, so what validation
   * holds is still true: put it back too (putBackValidation). Whether it did.
   */
  trialTakenBack(mark: TrialMark): boolean {
    if (this.doc.schema === mark.schema || stableJson(this.doc.schema) !== stableJson(mark.schema)) return false;
    this.doc.schema = mark.schema;
    this.engine.takeChangedRows(); // the recalculations of the change and its undoing: values as they were
    this.reads.clear();
    this.shapes.clear();
    this.readLog = mark.log;
    return true;
  }

  /** How many rows takeReadChanges would have read again (Infinity: everything), without taking the changes. */
  pendingReads(): number {
    this.refreshReads();
    const log = this.readLog;
    if (log.all) return Infinity;
    let n = log.rows.size;
    for (const sheet of log.sheets) n += this.wb.sheets.get(sheet)?.rows.length ?? 0;
    return n;
  }

  /** Whether takeReadChanges would say everything is to be read again, without taking the changes. */
  readsAllPending(): boolean {
    this.refreshReads();
    return this.readLog.all;
  }

  /** Rows whose reading may have changed since the last call (the first call: all), for validation by what changed. */
  takeReadChanges(): ReadChanges {
    this.refreshReads();
    const out = this.readLog;
    this.readLog = { all: false, sheets: new Set(), rows: new Map(), moved: new Map() };
    return out;
  }

  /** A row as validation sees it; null for a row that isn't live on a data sheet. */
  rowView(sheet: SheetId, row: RowId): RowView | null {
    const s = this.wb.sheets.get(sheet);
    if (!s || s.kind !== "data" || s.cols.length < 1 || !s.rows.has(row) || s.rows.isDead(row)) return null;
    const r = this.readCached(sheet, row);
    switch (r.kind) {
      case "entity":
        return { entity: r.entity, issues: r.issues, singleton: false };
      case "issue":
        return { entity: null, issues: [r.issue], singleton: false };
      case "header":
      case "field":
        return { entity: null, issues: NO_ISSUES, singleton: true };
      default:
        return { entity: null, issues: NO_ISSUES, singleton: false };
    }
  }

  /**
   * The rows of an experiment's arm (§15.6), each read as an entity row is: `entity.removed` for
   * `-Weapon`. Commented-out and blank rows are left out; issues found reading them are kept.
   */
  armRows(arm: string): { entity: Entity | null; issues: readonly Issue[] }[] {
    const out: { entity: Entity | null; issues: readonly Issue[] }[] = [];
    this.refreshReads(); // rows whose cells changed are read again
    for (const d of this.doc.sheets.values()) {
      if (d.kind !== "arm" || d.pack !== arm) continue;
      const s = this.wb.sheet(d.id);
      if (s.cols.length < 1) continue;
      for (const row of s.rows.liveIds()) {
        const r = this.readCached(d.id, row);
        if (r.kind === "entity") out.push({ entity: r.entity, issues: r.issues });
        else if (r.kind === "issue") out.push({ entity: null, issues: [r.issue] });
        else if (r.kind === "header" || r.kind === "field") out.push({ entity: null, issues: [{ level: "error", code: "arm.singleton", message: "An experiment's arm changes entities, not singletons", at: { sheet: d.id, row } }] });
      }
    }
    return out;
  }

  /** A sheet's singleton entries and the issues found placing them, read by walking its rows. */
  sheetSingletons(sheet: SheetId): { singletons: SingletonEntry[]; issues: Issue[] } {
    const out: Projection = { entities: [], singletons: [], issues: [] };
    if (this.wb.sheets.get(sheet)?.kind === "data") this.projectSheet(sheet, out, true);
    return { singletons: out.singletons, issues: out.issues };
  }

  private readCached(sheet: SheetId, row: RowId): RowRead {
    let reads = this.reads.get(sheet);
    if (!reads) this.reads.set(sheet, (reads = new Map()));
    let r = reads.get(row);
    if (!r) {
      const s = this.wb.sheet(sheet);
      reads.set(row, (r = this.readRow(sheet, row, s.cols.idAt(1), s.cols.length >= 2 ? s.cols.idAt(2) : null, (type) => this.shapeOf(sheet, type))));
    }
    return r;
  }

  /** A type's fields and their columns on a sheet, as its rows are read (shared by them). */
  private shapeOf(sheet: SheetId, type: string): FieldShape {
    let shapes = this.shapes.get(sheet);
    if (!shapes) this.shapes.set(sheet, (shapes = new Map()));
    let l = shapes.get(type);
    if (!l) {
      const byField = groupBy(this.layout(sheet, type), (c) => c.field);
      l = { fields: [], cols: [], ids: [], index: new Map() };
      for (const f of this.schema.types.get(type)!.fields) {
        const cols = byField.get(f.def.id);
        if (!cols) continue;
        l.index.set(f.def.name, l.fields.length);
        l.fields.push(f);
        l.cols.push(cols);
        l.ids.push(cols.map((c) => c.col));
      }
      shapes.set(type, l);
    }
    return l;
  }

  /**
   * Read every data sheet into entities and singleton entries. Rows are read once and kept
   * until one of their cells changes, so after an edit only its rows are read again. An
   * entity that wasn't re-read is the same object as last time.
   */
  project(): Projection {
    this.refreshReads();
    const out: Projection = { entities: [], singletons: [], issues: [] };
    for (const s of this.wb.sheets.values()) if (s.kind === "data") this.projectSheet(s.id, out);
    return out;
  }

  /** Walk a sheet's rows into `out`; `singletonsOnly`, just the singleton entries and the issues placing them. */
  private projectSheet(sheet: SheetId, out: Projection, singletonsOnly = false): void {
    const s = this.wb.sheet(sheet);
    if (s.cols.length < 1) return;
    const colA = s.cols.idAt(1);
    const colB = s.cols.length >= 2 ? s.cols.idAt(2) : null;
    let reads = this.reads.get(sheet);
    if (!reads) this.reads.set(sheet, (reads = new Map()));
    let block: { type: string; active: boolean } | null = null;
    const layoutOf = (type: string) => this.shapeOf(sheet, type);
    for (const row of s.rows.liveIds()) {
      let r = reads.get(row);
      if (!r) reads.set(row, (r = this.readRow(sheet, row, colA, colB, layoutOf)));
      const at: Location = { sheet, row };
      switch (r.kind) {
        case "skip":
          break;
        case "issue":
          if (!singletonsOnly) out.issues.push(r.issue);
          break;
        case "header":
          block = { type: r.type, active: r.active };
          break;
        case "entity":
          block = null;
          if (singletonsOnly) break;
          out.entities.push(r.entity);
          for (const i of r.issues) out.issues.push(i);
          break;
        case "field": {
          const rc = r;
          let type = rc.type;
          let active = rc.active;
          if (type === null) {
            if (!block) {
              out.issues.push({ level: "error", code: "row.field-outside-block", message: `".${rc.path.join(".")}" isn't inside a singleton block: add a header row naming the singleton, or write Type.${rc.path.join(".")}`, at: { ...at, col: colA } });
              break;
            }
            type = block.type;
            active = active && block.active;
          }
          const e = this.readSingletonField(sheet, row, colB, type, rc.path, active, rc.type !== null, out.issues);
          if (e) out.singletons.push(e);
          break;
        }
      }
    }
  }

  /**
   * Classify a row and read what doesn't depend on the rows around it: an entity, or the
   * class of a singleton row (which block a field row belongs to is the walk's business).
   */
  private readRow(sheet: SheetId, row: RowId, colA: ColId, colB: ColId | null, layoutOf: (type: string) => FieldShape): RowRead {
    const a = this.engine.cellById(sheet, row, colA);
    const at: Location = { sheet, row, col: colA };
    if (a.formula) return { kind: "issue", issue: { level: "error", code: "row.formula-type", message: "Column A holds the row type and can't be a formula", at } };
    const text = a.value === null ? "" : typeof a.value === "string" ? a.value : String(a.value);
    const rc: RowClass = classify(this.schema, text);
    switch (rc.kind) {
      case "scratch":
      case "comment":
        return { kind: "skip" };
      case "error":
        return { kind: "issue", issue: { level: "error", code: "row.unknown-type", message: rc.message, at } };
      case "header":
        return { kind: "header", type: rc.type, active: rc.active };
      case "entity": {
        if (rc.removed && this.wb.sheet(sheet).kind !== "arm")
          return { kind: "issue", issue: { level: "error", code: "row.removed", message: `${text} removes an entity in an experiment's arm (§15.6): only an arm's sheets can have it. Write ${rc.type}, or #${rc.type} to comment it out`, at } };
        const issues: Issue[] = [];
        const entity = this.readEntity(sheet, row, colB, rc.type, rc.active, layoutOf(rc.type), issues);
        if (rc.removed) entity.removed = true;
        return { kind: "entity", entity, issues: issues.length ? issues : NO_ISSUES };
      }
      case "field":
        return { kind: "field", type: rc.type, path: rc.path, active: rc.active };
    }
  }

  private readEntity(
    sheet: SheetId,
    row: RowId,
    colB: ColId | null,
    type: string,
    active: boolean,
    shape: FieldShape,
    issues: Issue[],
  ): Entity {
    const pack = this.wb.sheet(sheet).pack;
    let id: string | null = null;
    if (this.schema.types.get(type)?.def.ids === "auto") {
      // Automatic IDs (§5.2): hidden, from the sheet and row; column B stays blank.
      id = autoId(sheet, row);
      const b = colB ? this.engine.cellById(sheet, row, colB) : null;
      if (b && b.value !== null && b.value !== "" && active)
        issues.push({ level: "error", code: "id.auto", message: `${type} IDs are automatic: clear this cell (nothing can refer to a ${type})`, at: { sheet, row, col: colB! } });
    } else if (colB) {
      const b = this.engine.cellById(sheet, row, colB);
      if (isErr(b.value)) {
        if (active) issues.push({ level: "error", code: "id.error", message: `The ID formula fails: ${b.value.code}${b.value.detail ? " " + b.value.detail : ""}`, at: { sheet, row, col: colB } });
      } else if (typeof b.value === "string" && b.value !== "") id = b.value;
      else if (b.value !== null && b.value !== "" && active)
        issues.push({ level: "error", code: "id.not-text", message: `IDs are text, not ${typeof b.value === "number" ? "numbers" : "TRUE/FALSE"}: name it ${type.toLowerCase()}_${display(b.value)}, or type '${display(b.value)} to keep it as text`, at: { sheet, row, col: colB } });
    }
    const n = shape.fields.length;
    const vals = new Array<FieldValue | undefined>(n);
    let flags: number[] | null = null;
    for (let i = 0; i < n; i++) {
      const e = this.readField(sheet, row, shape.fields[i]!, shape.cols[i]!, active, issues);
      vals[i] = e.value;
      const fl = (e.formula ? FORMULA : 0) | (e.invalid ? INVALID : 0);
      if (fl) (flags ??= new Array<number>(n).fill(0))[i] = fl;
    }
    const at: Location = { sheet, row };
    const e: Entity = { type, id, pack, at, active, fields: new FieldList(shape, at, vals, flags) };
    // An override row (§15.3): its ID, @, and where it holds.
    const cut = id === null ? -1 : id.indexOf("@");
    if (cut >= 0) {
      e.id = id!.slice(0, cut).trim();
      e.cond = id!.slice(cut + 1).trim();
    }
    return e;
  }

  /** Read one field from its column(s): whole, split struct, or repeated list. */
  private readField(sheet: SheetId, row: RowId, f: ResolvedField, cols: LayoutColumn[], active: boolean, issues: Issue[]): { value?: FieldValue; formula: boolean; invalid?: boolean } {
    const entry: { value?: FieldValue; formula: boolean; invalid?: boolean } = { formula: false };
    const cell = (col: ColId, type: FieldType) => {
      const c = this.engine.cellById(sheet, row, col);
      if (c.formula) entry.formula = true;
      const r = parseCell(this.schema, type, c.value, c.formula);
      if (r && !r.ok) {
        entry.invalid = true;
        if (active) issues.push({ level: "error", code: "cell.parse", message: `${f.def.name}: ${r.message}`, at: { sheet, row, col } });
      }
      return r;
    };
    const whole = cols.find((c) => !c.path.length && c.index === undefined);
    if (whole) {
      const r = cell(whole.col, f.def.type);
      if (r?.ok) entry.value = r.value;
      return entry;
    }
    if (cols[0]!.index !== undefined) {
      // Repeated columns (§6.4): trailing blanks are trimmed; a blank before a filled one is an error.
      if (f.def.type.kind !== "list") return entry;
      const of = f.def.type.of;
      const sorted = [...cols].sort((x, y) => x.index! - y.index!);
      const items: (FieldValue | undefined)[] = [];
      let bad = false;
      for (const c of sorted) {
        const r = cell(c.col, of);
        if (r && !r.ok) bad = true;
        items[c.index!] = r?.ok ? r.value : undefined;
      }
      while (items.length && items[items.length - 1] === undefined) items.pop();
      const gap = items.findIndex((x) => x === undefined);
      if (gap >= 0) entry.invalid = true;
      if (gap >= 0 && !bad && active)
        issues.push({ level: "error", code: "cell.list-gap", message: `${f.def.name}[${gap}] is blank but a later column is filled`, at: { sheet, row, col: sorted.find((c) => c.index === gap)?.col ?? sorted[0]!.col } });
      if (!bad && gap < 0 && items.length) entry.value = items as FieldValue[];
      return entry;
    }
    // Flattened struct sub-columns (§5.6): build the object from its parts.
    let obj: { [k: string]: FieldValue } | undefined;
    let bad = false;
    for (const c of cols) {
      const defs = this.subFields(f.def, c.path);
      if (!defs) continue;
      const r = cell(c.col, defs[defs.length - 1]!.type);
      if (r && !r.ok) bad = true;
      if (!r?.ok) continue;
      obj ??= {};
      let o = obj;
      for (const d of defs.slice(0, -1)) o = (o[d.name] ??= {}) as { [k: string]: FieldValue };
      o[defs[defs.length - 1]!.name] = r.value;
    }
    if (obj && !bad) entry.value = obj;
    return entry;
  }

  /** The field definitions along a struct path of field IDs. */
  private subFields(top: FieldDef, path: string[]): FieldDef[] | null {
    const out: FieldDef[] = [];
    let def = top;
    for (const id of path) {
      if (def.type.kind !== "struct") return null;
      const f = this.schema.structs.get(def.type.name)?.fields.find((x) => x.id === id);
      if (!f) return null;
      out.push(f);
      def = f;
    }
    return out;
  }

  private readSingletonField(
    sheet: SheetId,
    row: RowId,
    colB: ColId | null,
    type: string,
    path: string[],
    active: boolean,
    qualified: boolean,
    issues: Issue[],
  ): SingletonEntry | null {
    const t: ResolvedType = this.schema.types.get(type)!;
    const colA = this.wb.sheet(sheet).cols.idAt(1);
    const top = t.fieldByName.get(path[0]!);
    if (!top) {
      if (active) issues.push({ level: "error", code: "row.unknown-field", message: `${type} has no field "${path[0]}"`, at: { sheet, row, col: colA } });
      return null;
    }
    let def = top.def;
    for (const name of path.slice(1)) {
      const s = def.type.kind === "struct" ? this.schema.structs.get(def.type.name) : undefined;
      const f = s?.fields.find((x) => x.name === name);
      if (!f) {
        if (active) issues.push({ level: "error", code: "row.unknown-field", message: s ? `${s.name} has no field "${name}"` : `"${def.name}" isn't a struct, so it has no "${name}"`, at: { sheet, row, col: colA } });
        return null;
      }
      def = f;
    }
    const entry: SingletonEntry = { type, path, field: def, at: { sheet, row }, active, qualified, formula: false };
    if (!colB) return entry;
    const c = this.engine.cellById(sheet, row, colB);
    entry.formula = c.formula;
    const r = parseCell(this.schema, def.type, c.value, c.formula);
    if (r && !r.ok) entry.invalid = true;
    if (r && !r.ok && active) issues.push({ level: "error", code: "cell.parse", message: `${path.join(".")}: ${r.message}`, at: { sheet, row, col: colB } });
    if (r?.ok) entry.value = r.value;
    return entry;
  }
}

function groupBy<T, K>(xs: readonly T[], key: (x: T) => K): Map<K, T[]> {
  const m = new Map<K, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = m.get(k);
    if (list) list.push(x);
    else m.set(k, [x]);
  }
  return m;
}

function display(v: Scalar): string {
  return typeof v === "number" ? formatNumber(v) : String(v);
}

/**
 * A cell's content as a person would type it: a formula as A1 text from `host`, a literal as
 * written, with a leading ' when text would otherwise read as a number, TRUE or a formula.
 */
export function contentInput(c: Content, host: Host): string {
  if (c === null) return "";
  if ("f" in c) return render(c.f, host);
  if ("bad" in c) return c.bad;
  const v = c.v;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number") return String(v);
  return v.startsWith("=") || v.startsWith("'") || parseInput(v) !== v ? `'${v}` : v;
}
