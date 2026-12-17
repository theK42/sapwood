// Forms (DESIGN §9.3), as the web app shows them: one entity's fields, each with its value as
// JSON, the formula computing it, its cell and its issues; and the IDs a ref may be, for the
// pickers in forms, the value panel and the cell editor. Here so either source answers them:
// the browser for a project held whole, the server for one read through it (DESIGN §12.4 step
// 5). An entity is read by its row (rowView), and IDs come from what validation holds, so
// neither reads every row.

import type { ExperimentState } from "../ops/doc.ts";
import { display } from "../formula/values.ts";
import type { ColId, PackId, RowId, SheetId } from "../formula/model.ts";
import { valueJson, type JsonOut } from "../export/json.ts";
import type { Entity, Issue, Location, Project } from "../project/project.ts";
import { heldAnyCase, heldDown, heldMain, heldNames, heldWithId, idCandidates, sheetEntityCounts } from "../project/validate.ts";
import { entitiesWithId } from "./move.ts";
import { refAccepts } from "../schema/resolve.ts";
import { isStale, localizedFields, rowTranslations } from "../project/translations.ts";
import { mainRow, overrideRowLayers, rowOverrides, rowsWhere, type Override } from "../project/overrides.ts";
import { overrideColumns } from "../project/layout.ts";
import { currentValidation, issuesByRow, sheetOrder } from "./view.ts";

/** A field's cell, by IDs and by position (0-based). */
export interface FormCellJson {
  sheet: SheetId;
  row: RowId;
  col: ColId;
  rowPos: number;
  colPos: number;
}

export interface FormFieldJson {
  name: string;
  /** As JSON, as the API shows it; absent when blank. */
  value?: JsonOut;
  /** The formula computing it (the first, for split columns), or null. */
  formula: string | null;
  /** The cell to show for it: where the formula is, or its first cell. Null: no column. */
  cell: FormCellJson | null;
  /** A cell doesn't read as the field's type: what's in it, as it shows. */
  invalid?: string;
  issues: Issue[];
  /** A localized field (§15.5, declared or with a translation column): its translation into each locale other than the base, in the schema's order. */
  translations?: FormTranslationJson[];
  /** A field declared to vary by platform, version or audience, or with an override column on its sheet (§15.2): its overrides, in column order. */
  overrides?: FormOverrideJson[];
  /** Its values in experiment arms (§15.6). */
  arms?: FormArmJson[];
}

/** A field's value in an experiment arm (§15.6): on the arm's row for the entity, or its @condition row. */
export interface FormArmJson {
  experiment: string;
  arm: string;
  state: ExperimentState;
  /** The arm row's condition (`ios`), for a change that holds only there. */
  condition?: string;
  value?: JsonOut;
  invalid?: string;
  formula: string | null;
  cell: FormCellJson | null;
  issues: Issue[];
}

export interface FormOverrideJson {
  /** Where it holds, as written: `ios clientVersion>=1.4`. */
  condition: string;
  /** Its value; none where it's taken away (=BLANK()) or can't be read. */
  value?: JsonOut;
  /** What the cell holds where it can't be read as the field's value. */
  invalid?: string;
  formula: string | null;
  cell: FormCellJson | null;
  issues: Issue[];
  /** Made by an override row (§15.3), not a column on the entity's row: that row's position, 0-based. */
  rowPos?: number;
}

export interface FormTranslationJson {
  locale: string;
  /** Null: none (the fallback shows). */
  text: string | null;
  formula: string | null;
  /** Made from other text than the field's now (§15.4). */
  stale: boolean;
  /** Its cell; null where the sheet has no column for the locale yet (writing one adds it). */
  cell: FormCellJson | null;
  issues: Issue[];
}

export interface FormJson {
  type: string;
  id: string | null;
  active: boolean;
  pack: PackId;
  sheet: SheetId;
  row: RowId;
  /** Its row's position, 0-based. */
  rowPos: number;
  /** Marked not to be suggested moving to another pack. */
  keepHere: boolean;
  /** Where it exists (§15.3), from its rows' conditions: none, everywhere. */
  where?: string[];
  /** In the schema's order. */
  fields: FormFieldJson[];
  /** The experiment arms with a row for it (§15.6): changing it, or removing it. */
  experiments?: { experiment: string; arm: string; state: ExperimentState; removed?: true; condition?: string; sheet: SheetId; row: RowId; rowPos: number }[];
  /** Issues on the row that no field's cell has: the ID, a missing required field. */
  rowIssues: Issue[];
  /** While a long validation is under way, no issues: how far it has got. */
  validating?: { done: number; total: number };
}

/** The form of the entity whose row this is, active or commented out; null for any other row. */
export function formAt(project: Project, sheet: SheetId, row: RowId): FormJson | null {
  const e = project.rowView(sheet, row)?.entity;
  if (!e) return null;
  // An override row's form is its entity's (§15.3).
  const rows = entityRows(project, e);
  const main = e.cond === undefined ? e : (mainRow(project.schema, rows) ?? e);
  return formJson(project, main, rows.filter((r) => r !== main && r.cond !== undefined && r.active));
}

/** The rows of an entity with this one's ID and type, this one among them. */
function entityRows(project: Project, e: Entity): Entity[] {
  if (e.id === null || !project.schema.dimensions.length) return [e];
  const at = heldWithId(project, e.id);
  if (at && at.length < 2) return [e];
  const out = entitiesWithId(project, e.id).filter((x) => x.type === e.type && !(x.at.sheet === e.at.sheet && x.at.row === e.at.row));
  return [e, ...out];
}

/**
 * The form of the entity with an ID (any case): the first active one with it, in document
 * order, or the first commented-out one. Null if there's none; undefined while a full
 * validation is due (the rows come from it).
 */
export function formById(project: Project, id: string, type?: string): FormJson | null | undefined {
  const c = idCandidates(project, id);
  if (!c) return undefined;
  const found = c.defining.map((at) => project.rowView(at.sheet, at.row)?.entity).filter((e): e is Entity => !!e && (type === undefined || e.type === type));
  const first = found.find((x) => x.active) ?? found[0];
  return first ? formAt(project, first.at.sheet, first.at.row) : null;
}

function formJson(project: Project, e: Entity, layers: readonly Entity[] = []): FormJson {
  const schema = project.schema;
  const wb = project.wb;
  const sheet = wb.sheet(e.at.sheet);
  const v = currentValidation(project);
  const issues = v ? (issuesByRow(v, e.at.sheet).get(e.at.row) ?? []) : [];
  const cellOf = (c: Location): FormCellJson | null => {
    if (c.col === undefined) return null;
    const s = wb.sheet(c.sheet);
    const r = s.rows.posOf(c.row);
    const k = s.cols.posOf(c.col);
    return r === null || k === null ? null : { sheet: c.sheet, row: c.row, col: c.col, rowPos: r - 1, colPos: k - 1 };
  };
  const used = new Set<Issue>();
  const fields: FormFieldJson[] = [];
  let translations: ReturnType<typeof rowTranslations> | undefined;
  let overrides: ReturnType<typeof rowOverrides> | undefined;
  const localized = schema.locale ? localizedFields(project, e.type) : new Set<string>();
  const doc = project.doc.sheets.get(e.at.sheet);
  const overridden = new Set(doc && schema.dimensions.length ? overrideColumns(schema, doc, e.type).map((c) => c.field) : []);
  // Override rows' overrides (§15.3), with their cells' issues, and their rows' others.
  const fromRows: { o: Override; rowPos: number; issues: Issue[] }[] = [];
  const layerIssues: Issue[] = [];
  for (const r of layers) {
    const theirs = v ? (issuesByRow(v, r.at.sheet).get(r.at.row) ?? []) : [];
    const pos = (wb.sheet(r.at.sheet).rows.posOf(r.at.row) ?? 1) - 1;
    const told = new Set<Issue>();
    for (const o of overrideRowLayers(project, r)) {
      const mine = theirs.filter((i) => i.at?.col === o.col);
      for (const i of mine) told.add(i);
      fromRows.push({ o, rowPos: pos, issues: mine });
      overridden.add(o.field.id);
    }
    for (const i of theirs) if (!told.has(i)) layerIssues.push(i);
  }
  for (const f of schema.types.get(e.type)?.fields ?? []) {
    const name = f.def.name;
    const entry = e.fields.get(name);
    const cols = new Set(entry?.cells.map((c) => c.col));
    const mine = issues.filter((i) => (i.at?.col !== undefined && cols.has(i.at.col)) || (i.at?.col === undefined && i.message.startsWith(`${name} `)));
    for (const i of mine) used.add(i);
    let formula: string | null = null;
    let cell = entry?.cells[0] ? cellOf(entry.cells[0]) : null;
    if (entry?.formula)
      for (const c of entry.cells) {
        const text = c.col === undefined ? null : project.engine.formulaById(c.sheet, c.row, c.col);
        if (text) {
          formula = text;
          cell = cellOf(c);
          break;
        }
      }
    const out: FormFieldJson = { name, formula, cell, issues: mine };
    const value = entry?.value === undefined ? null : valueJson(schema, f.def.type, entry.value, { ref: (id) => id, defaults: false });
    if (value !== null && value !== undefined) out.value = value;
    else if (entry?.invalid) {
      const raw = entry.cells.map((c) => (c.col === undefined ? null : project.engine.cellById(c.sheet, c.row, c.col).value)).find((x) => x !== null);
      if (raw !== undefined && raw !== null) out.invalid = display(raw);
    }
    if (schema.locale && localized.has(f.def.id)) {
      const trs = (translations ??= rowTranslations(project, e.at.sheet, e.at.row, e.type)).filter((t) => t.field.id === f.def.id);
      out.translations = schema.locale.others.map((locale): FormTranslationJson => {
        const tr = trs.find((t) => t.locale === locale);
        if (!tr) return { locale, text: null, formula: null, stale: false, cell: null, issues: [] };
        const at: Location = { sheet: e.at.sheet, row: e.at.row, col: tr.col };
        const theirs = issues.filter((i) => i.at?.col === tr.col);
        for (const i of theirs) used.add(i);
        return { locale, text: tr.text, formula: tr.formula ? project.engine.formulaById(at.sheet, at.row, tr.col) : null, stale: isStale(tr, entry?.value), cell: cellOf(at), issues: theirs };
      });
    }
    if (schema.dimensions.length && (overridden.has(f.def.id) || f.def.varies?.some((d) => d !== "locale"))) {
      out.overrides = (overrides ??= rowOverrides(project, e.at.sheet, e.at.row, e.type)).filter((o) => o.field.id === f.def.id).map((o): FormOverrideJson => {
        const at: Location = { sheet: e.at.sheet, row: e.at.row, col: o.col };
        const theirs = issues.filter((i) => i.at?.col === o.col);
        for (const i of theirs) used.add(i);
        const r: FormOverrideJson = { condition: o.text, formula: o.formula ? project.engine.formulaById(at.sheet, at.row, o.col) : null, cell: cellOf(at), issues: theirs };
        if (o.value !== undefined) r.value = valueJson(schema, f.def.type, o.value, { ref: (id) => id, defaults: false });
        else if (o.error !== undefined) r.invalid = display(project.engine.cellById(at.sheet, at.row, o.col).value);
        return r;
      });
      for (const { o, rowPos, issues: theirs } of fromRows) {
        if (o.field.id !== f.def.id) continue;
        const at = o.at!;
        const r: FormOverrideJson = { condition: o.text, formula: o.formula ? project.engine.formulaById(at.sheet, at.row, o.col) : null, cell: cellOf(at), issues: theirs, rowPos };
        if (o.value !== undefined) r.value = valueJson(schema, f.def.type, o.value, { ref: (id) => id, defaults: false });
        else if (o.error !== undefined) r.invalid = display(project.engine.cellById(at.sheet, at.row, o.col).value);
        out.overrides.push(r);
      }
    }
    fields.push(out);
  }
  // Experiment arms (§15.6): their rows for this entity, read off the arms' sheets.
  const experiments: NonNullable<FormJson["experiments"]> = [];
  if (e.id !== null && project.doc.experiments.size && project.doc.sheets.get(e.at.sheet)?.kind !== "arm")
    for (const x of project.doc.experiments.values())
      for (const a of x.arms)
        for (const { entity: r } of project.armRows(a.id)) {
          if (!r?.active || r.id !== e.id || r.type !== e.type) continue;
          const rowPos = (wb.sheet(r.at.sheet).rows.posOf(r.at.row) ?? 1) - 1;
          experiments.push({ experiment: x.name, arm: a.name, state: x.state, ...(r.removed ? { removed: true as const } : {}), ...(r.cond === undefined ? {} : { condition: r.cond }), sheet: r.at.sheet, row: r.at.row, rowPos });
          if (r.removed) continue;
          const theirs = v ? (issuesByRow(v, r.at.sheet).get(r.at.row) ?? []) : [];
          for (const [name, entry] of r.fields) {
            if (entry.value === undefined && !entry.formula && !entry.invalid) continue;
            const field = fields.find((f) => f.name === name);
            const def = schema.types.get(e.type)?.fieldByName.get(name)?.def;
            if (!field || !def) continue;
            const c = entry.cells[0];
            const fa: FormArmJson = {
              experiment: x.name, arm: a.name, state: x.state, ...(r.cond === undefined ? {} : { condition: r.cond }),
              formula: entry.formula && c?.col !== undefined ? project.engine.formulaById(c.sheet, c.row, c.col) : null,
              cell: c ? cellOf(c) : null,
              issues: theirs.filter((i) => i.at?.col !== undefined && entry.cells.some((k) => k.col === i.at!.col)),
            };
            if (entry.value !== undefined) fa.value = valueJson(schema, def.type, entry.value, { ref: (id) => id, defaults: false });
            else if (entry.invalid && c?.col !== undefined) fa.invalid = display(project.engine.cellById(c.sheet, c.row, c.col).value);
            (field.arms ??= []).push(fa);
          }
        }
  const out: FormJson = {
    type: e.type, id: e.id, active: e.active, pack: e.pack, sheet: e.at.sheet, row: e.at.row, rowPos: (sheet.rows.posOf(e.at.row) ?? 1) - 1,
    keepHere: project.doc.sheets.get(e.at.sheet)?.rowFlags.get(e.at.row)?.has("keepHere") ?? false,
    fields, rowIssues: [...issues.filter((i) => !used.has(i)), ...layerIssues],
  };
  const where = rowsWhere(schema, [e, ...layers]);
  if (where) out.where = where;
  if (experiments.length) out.experiments = experiments;
  if (!v) out.validating = { done: 0, total: 0 };
  return out;
}

// ------------------------------------------------------------ the IDs a ref may be

/** What a place where an ID is typed accepts. */
export interface IdTarget {
  targets: string[] | "any";
  reach?: "descendants";
  /** The pack it's written in, for reach. */
  from: PackId;
}

export interface IdCandidateJson {
  id: string;
  type: string;
  /** Where it's defined, to tell IDs apart: "Weapons", "level1 / Enemies". */
  where: string;
}

export interface IdSuggestionsJson {
  /** Best first: those the text starts, then those with it after a word break, then any holding it; each in document order. */
  items: IdCandidateJson[];
  /** An ID it may be is the text exactly: typed in full. */
  exact: boolean;
}

export const ID_SUGGESTIONS = 8;
export const MAX_ID_SUGGESTIONS = 500;
/** Rows read down from the tops of sheets, over all of them, for IDs a text starts, before their IDs are looked through whole (idSuggestions). */
const ID_WALK = 4096;

/**
 * The IDs a ref may point at that hold `prefix` (any case; blank for all): active entities of
 * an accepted type or trait, in a pack it can reach; an ID defined twice is offered once. Null
 * while a long validation is due (the IDs come from it).
 */
export function idSuggestions(project: Project, t: IdTarget, prefix: string, limit = ID_SUGGESTIONS): IdSuggestionsJson | null {
  // What validation holds (DESIGN §12.4 step 5): each sheet's IDs, lowered once and kept
  // (heldNames), and how many of each type each sheet has, so a keystroke reads no rows and
  // lowers no IDs. At 2M rows, reading every entity took 140-630 ms a keystroke.
  const names = heldNames(project);
  const counts = sheetEntityCounts(project);
  if (!names || !counts) return null;
  const n = Math.max(0, Math.min(MAX_ID_SUGGESTIONS, Math.floor(limit) || 0));
  const wb = project.wb;
  const p = prefix.toLowerCase();
  const reach = new Map<PackId, boolean>();
  const reachable = (to: PackId) => {
    let ok = reach.get(to);
    if (ok === undefined) reach.set(to, (ok = to === t.from || wb.canReach(t.from, to) || (t.reach === "descendants" && wb.canReach(to, t.from))));
    return ok;
  };
  const accepts = new Map<string, boolean>();
  const accepted = (type: string) => {
    let ok = accepts.get(type);
    if (ok === undefined) accepts.set(type, (ok = refAccepts(project.schema, t.targets, type)));
    return ok;
  };
  type Held = { at: Location; type: string; id: string | null; active: boolean; pack: PackId };
  const offered = (e: Held): e is Held & { id: string } => e.active && e.id !== null && accepted(e.type) && reachable(e.pack);
  // Typed in full (looked up by the ID, as the reading below may stop before it's met): it isn't offered again.
  const exact = (heldAnyCase(project, prefix) ?? []).some((e) => e.id === prefix && offered(e));
  const order = sheetOrder(project.doc);
  const o = (sheet: SheetId) => order.get(sheet) ?? 0;
  // The sheets that may hold one, in document order.
  const sheets = [...counts]
    .filter(([sheet, types]) => reachable(wb.sheet(sheet).pack) && Object.keys(types).some(accepted))
    .map(([sheet]) => sheet)
    .sort((a, b) => o(a) - o(b));
  const seen = new Set<string>();
  const items: IdCandidateJson[] = [];
  const add = (e: Held & { id: string }) => {
    if (seen.has(e.id)) return;
    seen.add(e.id);
    const sheet = wb.sheet(e.at.sheet);
    items.push({ id: e.id, type: e.type, where: e.pack === wb.root ? sheet.name : `${wb.packName(e.pack)} / ${sheet.name}` });
  };

  // Blank: every one, in document order; rows read down from the top until there are enough.
  if (p === "") {
    for (const sheet of sheets)
      for (const e of heldDown(project, sheet) ?? []) {
        if (items.length >= n) return { items, exact };
        if (offered(e) && heldMain(project, e)) add(e);
      }
    return { items, exact };
  }

  // Else each sheet's IDs are looked through all at once for the text, and only those holding
  // it looked at further: those it starts first, then those with it after a word break, then
  // any; each in document order. Once enough it starts are found, later sheets can't do better.
  type Found = { e: Held & { id: string }; s: number; o: number; r: number };
  const by = (a: Found, b: Found) => a.s - b.s || a.o - b.o || a.r - b.r;
  let found: Found[] = [];
  let worst: Found | null = null; // once some are let go: none worse than this is kept
  const cut = Math.max(4 * n, 256);
  const enough = 2 * n; // starting with it, with room for an ID defined twice
  const wanted = new Set(sheets);
  const entries = names.filter((x) => x.recs.length > 0 && wanted.has(x.recs[0]!.at.sheet)).sort((a, b) => o(a.recs[0]!.at.sheet) - o(b.recs[0]!.at.sheet));
  let walked: SheetId | null = null;
  let walk = ID_WALK; // rows to read down, over all the sheets
  for (const { recs, text, starts, skip } of entries) {
    const sheet = recs[0]!.at.sheet;
    const so = o(sheet);
    found.sort(by);
    if (found.length >= enough && found[enough - 1]!.s === 0 && found[enough - 1]!.o < so) break;
    if (walked !== sheet && walk > 0) {
      // Its rows down from the top first, a few: when many start with it (a short text, on a
      // large sheet), the first are the answer, and the rest needn't be looked through.
      walked = sheet;
      const zeros = found.filter((f) => f.s === 0).length;
      const hits: Found[] = [];
      let k = 0;
      for (const e of heldDown(project, sheet) ?? []) {
        if (zeros + hits.length >= enough || walk-- <= 0) break;
        k++;
        if (offered(e) && e.id !== prefix && e.id.toLowerCase().startsWith(p) && heldMain(project, e)) hits.push({ e, s: 0, o: so, r: k });
      }
      if (zeros + hits.length >= enough) {
        found.push(...hits);
        break;
      }
    }
    const rows = wb.sheet(sheet).rows;
    let i = 0;
    for (let at = text.indexOf(p); at >= 0; ) {
      // The ID holding it: the last to start at or before it (met in order, so from the last on).
      let lo = i;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid]! <= at) lo = mid;
        else hi = mid - 1;
      }
      i = lo;
      const start = starts[i]!;
      const end = i + 1 < starts.length ? starts[i + 1]! - 1 : text.length;
      const k0 = at - start; // the first place this ID holds it
      at = text.indexOf(p, end + 1);
      const e = recs[i]!;
      if (skip?.has(e.at.row) || !offered(e) || e.id === prefix || !heldMain(project, e)) continue;
      const id = e.id;
      const k = end - start === id.length ? k0 : id.toLowerCase().indexOf(p); // lowering moved its characters: the long way
      // A word break: after _ or . or the like, or where camelCase starts a word (HeavyBolt).
      const s = k === 0 ? 0 : /[^A-Za-z0-9]/.test(id[k - 1]!) || (/[A-Z]/.test(id[k]!) && /[a-z0-9]/.test(id[k - 1]!)) ? 1 : 2;
      if (worst && (s > worst.s || (s === worst.s && so > worst.o))) continue;
      const f: Found = { e, s, o: so, r: rows.posOf(e.at.row) ?? 0 };
      if (worst && by(f, worst) >= 0) continue;
      found.push(f);
      if (found.length > cut) {
        found = found.sort(by).slice(0, cut / 2);
        worst = found[found.length - 1]!;
      }
    }
  }
  for (const f of found.sort(by)) {
    if (items.length >= n) break;
    add(f.e);
  }
  return { items, exact };
}
