// JSON export (DESIGN §10): one file per pack plus a manifest. With locales (§15.5), each
// pack's localized fields go in a file per locale instead, `<pack>.<locale>.json`, in the same
// `types → id → fields` shape, each text already resolved through the locale's fallbacks.
//
// Deterministic: the same project state gives byte-identical files. Types and entity
// IDs are sorted, fields follow schema order, and nothing depends on the clock (the
// caller supplies `exportedAt`). Only active entities and computed values are exported;
// scratch never is. Blank optional fields are omitted, and blank fields with a default
// export the default.

import type { PackId } from "../formula/model.ts";
import { exportsOf, type FieldDef, type FieldType } from "../schema/model.ts";
import { refAccepts, type ResolvedSchema } from "../schema/resolve.ts";
import { parseCell, Json, Ref, type FieldValue } from "../project/values.ts";
import type { Entity, Project } from "../project/project.ts";
import { validate, type Validation } from "../project/validate.ts";
import { localizedFields, resolveText, rowTranslations, sourceText, translationValue } from "../project/translations.ts";
import { Sha256 } from "./sha256.ts";
import { layerRows } from "../project/overrides.ts";
import { deepFreeze, ExportNeedsPlugins, ExportPluginError, notJson, type JsonMap, type RowAt, type TransformLoader } from "./plugins.ts";

export interface ExportOptions {
  branch?: string;
  commit?: string;
  schemaVersion?: string;
  /** ISO time to stamp the manifest with. Omitted from the manifest when absent. */
  exportedAt?: string;
  /** How refs are written (§10.2): `{ type, id }` objects (default) or bare IDs. */
  refs?: "object" | "id";
  /** Export even with validation errors; the manifest says so. */
  allowInvalid?: boolean;
  /** Export as Sapwood writes it, without the schema's export plugins (§10.4); the manifest says so. */
  skipPlugins?: boolean;
}

/**
 * An exported file. Its text is in parts, to be written or sent one after another: a large
 * pack's file can be past the size one string can be (DESIGN §12.4). `exportText` joins a small one.
 */
export interface ExportFile {
  path: string;
  parts: readonly string[];
  /** Its size in UTF-8 bytes. */
  bytes: number;
  /** The SHA-256 of its UTF-8 bytes, as lowercase hex. */
  sha256: string;
}

/** An exported file from its whole text. */
export function exportFile(path: string, text: string): ExportFile {
  return fileOf(path, [text]);
}

/** An exported file from its text in parts, as if joined. */
export function exportFileOf(path: string, parts: string[]): ExportFile {
  return fileOf(path, parts);
}

/** A file's whole text: for files known to be small (tests, the manifest). */
export const exportText = (f: ExportFile): string => f.parts.join("");

function fileOf(path: string, parts: string[]): ExportFile {
  const h = new Sha256();
  for (const p of parts) h.update(p);
  return { path, parts, bytes: h.bytes, sha256: h.digest() };
}

/** Parts are gathered up to about this many characters. */
const PART = 1 << 20;

/**
 * JSON.stringify(value, null, 2) + "\n", exactly, in parts of about PART characters: objects down
 * to `depth` levels are written a key at a time (a pack's file: its types, then their entities),
 * and what's below them by JSON.stringify, each indented to where it goes.
 */
export function prettyParts(value: JsonOut, depth = 3): string[] {
  const parts: string[] = [];
  let cur: string[] = [];
  let size = 0;
  const put = (s: string) => {
    cur.push(s);
    size += s.length;
    if (size >= PART) {
      parts.push(cur.join(""));
      cur = [];
      size = 0;
    }
  };
  const write = (v: JsonOut, indent: string, d: number) => {
    if (d < depth && v !== null && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v).filter((k) => v[k] !== undefined);
      if (!keys.length) return put("{}");
      const inner = indent + "  ";
      put("{\n");
      keys.forEach((k, i) => {
        put(`${inner}${JSON.stringify(k)}: `);
        write(v[k]!, inner, d + 1);
        put(i < keys.length - 1 ? ",\n" : "\n");
      });
      return put(`${indent}}`);
    }
    const text = JSON.stringify(v, null, 2);
    put(indent ? text.replaceAll("\n", `\n${indent}`) : text);
  };
  write(value, "", 0);
  put("\n");
  if (cur.length) parts.push(cur.join(""));
  return parts;
}

export class ExportRefused extends Error {
  readonly validation: Validation;
  constructor(validation: Validation) {
    super(`Export refused: ${validation.errors} validation error${validation.errors === 1 ? "" : "s"}. Fix them, or export with allowInvalid.`);
    this.validation = validation;
  }
}

export type JsonOut = null | boolean | number | string | JsonOut[] | { [k: string]: JsonOut };

/**
 * A field value as JSON, as export writes it: lists, structs in schema order with a
 * union's discriminator first, json as is. `ref` shapes a reference; with `defaults`,
 * blank struct fields that have a default get it.
 */
export function valueJson(schema: ResolvedSchema, type: FieldType, x: FieldValue, opts: { ref: (id: string, targets: string[] | "any") => JsonOut; defaults: boolean }): JsonOut {
  const out = (t: FieldType, y: FieldValue): JsonOut => valueJson(schema, t, y, opts);
  const struct = (fields: FieldDef[], o: Record<string, FieldValue>, tag: { key: string; value: string } | null): JsonOut => {
    const res: { [k: string]: JsonOut } = {};
    if (tag) res[tag.key] = tag.value;
    for (const f of fields) {
      const val = o[f.name] ?? (opts.defaults ? fieldDefault(schema, f) : undefined);
      if (val !== undefined) res[f.name] = out(f.type, val);
    }
    return res;
  };
  if (x instanceof Ref) return opts.ref(x.id, type.kind === "ref" ? type.targets : "any");
  if (x instanceof Json) return x.value as JsonOut;
  switch (type.kind) {
    case "list":
      // Not a list only when the schema has errors (two fields of one name): export as read.
      return Array.isArray(x) ? x.map((el) => out(type.of, el)) : (x as JsonOut);
    case "struct":
      return struct(schema.structs.get(type.name)?.fields ?? [], x as Record<string, FieldValue>, null);
    case "union": {
      const u = schema.unions.get(type.name)!;
      const o = x as Record<string, FieldValue>;
      const variant = o[u.discriminator] as string;
      return struct(schema.structs.get(variant)?.fields ?? [], o, { key: u.discriminator, value: variant });
    }
    default:
      return x as JsonOut;
  }
}

/** A field's default, parsed as a cell would be; undefined when it has none. */
export function fieldDefault(schema: ResolvedSchema, f: FieldDef): FieldValue | undefined {
  if (f.default === undefined) return undefined;
  const r = parseCell(schema, f.type, f.default, false);
  return r?.ok ? r.value : undefined;
}

/**
 * The export (§10). Refused with validation errors unless `allowInvalid`. A project whose
 * schema names export plugins needs `exportJsonWith`, which can run them, unless `skipPlugins`.
 */
export function exportJson(project: Project, opts: ExportOptions = {}): ExportFile[] {
  const built = buildExport(project, opts);
  const plugins = exportsOf(project.schema.schema);
  if (plugins.length && !opts.skipPlugins) throw new ExportNeedsPlugins(plugins.map((p) => p.name));
  return writeExport(built);
}

/** The export (§10), with the schema's export plugins run (§10.4), their code found by `load`. */
export async function exportJsonWith(project: Project, opts: ExportOptions, load: TransformLoader): Promise<ExportFile[]> {
  const built = buildExport(project, opts);
  if (!opts.skipPlugins) await runTransforms(project, built, load);
  return writeExport(built);
}

/** One exported file before it's written: a pack's own, or one of its locale files. */
interface PackDoc {
  pack: PackId;
  name: string;
  parent: string | null;
  locale: string | null;
  doc: { [k: string]: JsonOut };
}

interface Built {
  opts: ExportOptions;
  v: Validation;
  locale: ResolvedSchema["locale"];
  project: Project;
  /** Packs in tree order, each with its own file then its locale files. */
  docs: PackDoc[];
  /** The plugins that ran, in order. */
  ran: string[];
}

function buildExport(project: Project, opts: ExportOptions): Built {
  const v = validate(project);
  if (v.errors > 0 && !opts.allowInvalid) throw new ExportRefused(v);
  const schema = project.schema;
  const refsAs = opts.refs ?? "object";

  // Ref targets' types, for `{ type, id }`. Types may share an ID (§5.2), but once validation
  // passes, only one of those a ref may point at has it.
  const typeOf = new Map<string, string[]>();
  for (const e of v.projection.entities)
    if (e.active && e.id !== null) {
      const ts = typeOf.get(e.id);
      if (!ts) typeOf.set(e.id, [e.type]);
      else if (!ts.includes(e.type)) ts.push(e.type);
    }
  const ref = (id: string, targets: string[] | "any"): JsonOut =>
    refsAs === "id" ? id : { type: typeOf.get(id)?.find((t) => refAccepts(schema, targets, t)) ?? typeOf.get(id)?.[0] ?? null, id };
  const out = (type: FieldType, x: FieldValue): JsonOut => valueJson(schema, type, x, { ref, defaults: true });
  const defaultOf = (f: FieldDef): FieldValue | undefined => fieldDefault(schema, f);

  // ---- entities by pack, then type, then ID; localized fields by locale, then pack, type and ID
  const locale = schema.locale;
  const localizedOf = new Map<string, ReadonlySet<string>>();
  const localized = (type: string, f: FieldDef): boolean =>
    locale !== null && (localizedOf.get(type) ?? localizedOf.set(type, localizedFields(project, type)).get(type)!).has(f.id);
  const packs = new Map<PackId, Map<string, Map<string, JsonOut>>>();
  const texts = new Map<string, Map<PackId, Map<string, Map<string, JsonOut>>>>();
  for (const p of project.wb.packs.keys()) packs.set(p, new Map());
  for (const l of locale?.values ?? []) texts.set(l, new Map([...project.wb.packs.keys()].map((p) => [p, new Map()])));
  const layers = layerRows(schema, v.projection.entities); // override rows (§15.3): exported per variant, not yet
  // An ids: auto type's entities (§5.2) export as an array, in sheet order then row order.
  const sheetPos = new Map([...project.wb.sheets.keys()].map((s, i) => [s, i]));
  const place = new Map<string, number[]>();
  for (const e of v.projection.entities) {
    if (!e.active || e.id === null || layers.has(e)) continue;
    if (schema.types.get(e.type)!.def.ids === "auto") place.set(e.id, [sheetPos.get(e.at.sheet) ?? 0, project.wb.sheet(e.at.sheet).rows.posOf(e.at.row) ?? 0]);
    const byType = packs.get(e.pack)!;
    if (!byType.has(e.type)) byType.set(e.type, new Map());
    byType.get(e.type)!.set(e.id, entityJson(e));
    if (locale && schema.types.get(e.type)!.fields.some((f) => localized(e.type, f.def))) localize(e);
  }
  function entityJson(e: Entity): JsonOut {
    const t = schema.types.get(e.type)!;
    const res: { [k: string]: JsonOut } = {};
    for (const f of t.fields) {
      if (localized(e.type, f.def)) continue;
      const val = e.fields.get(f.def.name)?.value ?? defaultOf(f.def);
      if (val !== undefined) res[f.def.name] = out(f.def.type, val);
    }
    return res;
  }
  /** An entity's localized fields into each locale's file, through the fallbacks. */
  function localize(e: Entity): void {
    const t = schema.types.get(e.type)!;
    const byField = new Map<string, Map<string, string | string[]>>();
    for (const tr of rowTranslations(project, e.at.sheet, e.at.row, e.type)) {
      const v = tr.text === null ? undefined : translationValue(tr.field, tr.text);
      if (v !== undefined) (byField.get(tr.field.name) ?? byField.set(tr.field.name, new Map()).get(tr.field.name)!).set(tr.locale, v);
    }
    for (const l of locale!.values) {
      const res: { [k: string]: JsonOut } = {};
      for (const f of t.fields) {
        if (!localized(e.type, f.def)) continue;
        const val = e.fields.get(f.def.name)?.value ?? defaultOf(f.def);
        const base = val === undefined ? null : Array.isArray(val) ? (val as string[]) : sourceText(val);
        const text = resolveText<string | string[]>(schema, l, base, byField.get(f.def.name) ?? new Map());
        if (text !== null) res[f.def.name] = text;
      }
      if (!Object.keys(res).length) continue;
      const byType = texts.get(l)!.get(e.pack)!;
      if (!byType.has(e.type)) byType.set(e.type, new Map());
      byType.get(e.type)!.set(e.id!, res);
    }
  }

  // ---- singletons, into their pack; a singleton with no entries is omitted (§10.1)
  const singletons = new Map<PackId, Map<string, JsonOut>>();
  for (const [name, t] of schema.types) {
    if (!t.def.singleton) continue;
    const entries = v.projection.singletons.filter((s) => s.active && s.type === name && s.value !== undefined);
    if (!entries.length) continue;
    // Rebuild the nested value: `.reviveCost.amount` rows become { reviveCost: { amount } }.
    const raw: Record<string, FieldValue> = {};
    for (const s of entries) {
      let o = raw as Record<string, FieldValue>;
      for (const k of s.path.slice(0, -1)) o = (o[k] ??= {}) as Record<string, FieldValue>;
      o[s.path[s.path.length - 1]!] = s.value!;
    }
    const res: { [k: string]: JsonOut } = {};
    for (const f of t.fields) {
      const val = raw[f.def.name] ?? defaultOf(f.def);
      if (val !== undefined) res[f.def.name] = out(f.def.type, val);
    }
    const pack = t.def.pack ?? project.wb.root;
    if (!singletons.has(pack)) singletons.set(pack, new Map());
    singletons.get(pack)!.set(name, res);
  }

  const isAuto = (type: string) => schema.types.get(type)?.def.ids === "auto";
  const inOrder = (byId: Map<string, unknown>): string[] =>
    [...byId.keys()].sort((a, b) => {
      const x = place.get(a)!, y = place.get(b)!;
      return x[0]! - y[0]! || x[1]! - y[1]!;
    });
  // ---- files' contents, packs in tree order (parents first, siblings by name)
  const docs: PackDoc[] = [];
  for (const pack of treeOrder(project)) {
    const p = project.wb.packs.get(pack)!;
    const doc: { [k: string]: JsonOut } = { pack: p.name, parent: p.parent };
    if (opts.commit !== undefined) doc.commit = opts.commit;
    doc.types = sorted(packs.get(pack)!, (byId, type) => (isAuto(type) ? inOrder(byId).map((id) => byId.get(id)!) : sorted(byId, (x) => x)));
    const s = singletons.get(pack);
    if (s) doc.singletons = sorted(s, (x) => x);
    docs.push({ pack, name: p.name, parent: p.parent, locale: null, doc });
    for (const l of locale?.values ?? []) {
      const ld: { [k: string]: JsonOut } = { pack: p.name, locale: l };
      if (opts.commit !== undefined) ld.commit = opts.commit;
      // An array's locale file has an element for each of the pack file's, {} for one with no text, so they line up.
      ld.types = sorted(texts.get(l)!.get(pack)!, (byId, type) => (isAuto(type) ? inOrder(packs.get(pack)!.get(type)!).map((id) => byId.get(id) ?? {}) : sorted(byId, (x) => x)));
      docs.push({ pack, name: p.name, parent: p.parent, locale: l, doc: ld });
    }
  }
  return { project, opts, v, locale, docs, ran: [] };
}

/** The files: each pack's, its locale files, and the manifest first. */
function writeExport(b: Built): ExportFile[] {
  const { opts, v, locale } = b;
  const files: ExportFile[] = [];
  const listed: { name: string; parent: string | null; file: string; sha256: string; locales?: { [l: string]: JsonOut } }[] = [];
  for (const d of b.docs) {
    if (d.locale === null) {
      const f = fileOf(`${d.name}.json`, prettyParts(d.doc));
      files.push(f);
      listed.push({ name: d.name, parent: d.parent, file: f.path, sha256: f.sha256, ...(locale ? { locales: {} } : {}) });
    } else {
      const lf = fileOf(`${d.name}.${d.locale}.json`, prettyParts(d.doc));
      files.push(lf);
      listed.at(-1)!.locales![d.locale] = { file: lf.path, sha256: lf.sha256 };
    }
  }
  const manifest: { [k: string]: JsonOut } = {};
  if (opts.branch !== undefined) manifest.branch = opts.branch;
  if (opts.commit !== undefined) manifest.commit = opts.commit;
  if (opts.exportedAt !== undefined) manifest.exportedAt = opts.exportedAt;
  if (opts.schemaVersion !== undefined) manifest.schemaVersion = opts.schemaVersion;
  if (v.errors > 0) manifest.invalid = { errors: v.errors };
  if (locale) manifest.locales = { base: locale.base, values: locale.values };
  if (b.ran.length) manifest.plugins = b.ran;
  manifest.packs = listed;
  files.unshift(exportFile("manifest.json", JSON.stringify(manifest, null, 2) + "\n"));
  return files;
}

/**
 * Run the schema's transforms (§10.4) over every file, each in the schema's order: a pack's
 * own file, then its locale files. Each sees the file as the one before left it, its
 * ancestors' files as Sapwood wrote them, and where each entity's row is.
 */
async function runTransforms(project: Project, b: Built, load: TransformLoader): Promise<void> {
  const defs = exportsOf(project.schema.schema);
  if (!defs.length) return;
  const loaded = [];
  for (const def of defs) {
    try {
      loaded.push({ def, t: await load(def) });
    } catch (e) {
      throw e instanceof ExportPluginError ? e : new ExportPluginError(def.name, `couldn't be loaded: ${(e as Error).message}`);
    }
  }
  const wb = project.wb;
  // As Sapwood wrote them, read-only: what ancestors are read as.
  const raw = new Map<string, JsonMap>();
  for (const d of b.docs) raw.set(`${d.pack}|${d.locale ?? ""}`, deepFreeze(structuredClone(d.doc)) as JsonMap);
  const chain = (pack: PackId): PackId[] => {
    const out: PackId[] = [];
    for (let p = wb.packs.get(pack)!.parent; p !== null; p = wb.packs.get(p)!.parent) out.push(p);
    return out;
  };
  const rowsOf = rowIndex(project, b.v);
  const schema = deepFreeze(structuredClone(project.schema.schema));
  for (const d of b.docs) {
    const up = chain(d.pack);
    const rows: { [type: string]: { [id: string]: RowAt } } = {};
    for (const p of [d.pack, ...up]) for (const [type, ids] of rowsOf.rows.get(p) ?? []) Object.assign((rows[type] ??= {}), ids);
    deepFreeze(rows);
    const arrays = deepFreeze(rowsOf.arrays.get(d.pack) ?? {});
    let file = raw.get(`${d.pack}|${d.locale ?? ""}`)!;
    let first = true;
    for (const { def, t } of loaded) {
      const input = {
        pack: d.name,
        parent: wb.packs.get(d.pack)!.parent === null ? null : wb.packs.get(wb.packs.get(d.pack)!.parent!)!.name,
        locale: d.locale,
        file: first ? structuredClone(file) : file,
        ancestors: up.map((p) => ({ pack: wb.packs.get(p)!.name, file: raw.get(`${p}|${d.locale ?? ""}`)! })),
        rows,
        arrays,
        schema,
        options: (def.options ?? {}) as JsonMap,
      };
      first = false;
      let out: unknown;
      try {
        out = await t.transform(input);
      } catch (e) {
        throw new ExportPluginError(def.name, `failed on ${d.name}${d.locale ? `.${d.locale}` : ""}.json: ${(e as Error)?.message ?? String(e)}`);
      }
      if (out === null || typeof out !== "object" || Array.isArray(out))
        throw new ExportPluginError(def.name, `returned ${Array.isArray(out) ? "a list" : String(out)} for ${d.name}${d.locale ? `.${d.locale}` : ""}.json: return the file, a JSON map`);
      const why = notJson(out);
      if (why) throw new ExportPluginError(def.name, `returned what isn't JSON for ${d.name}${d.locale ? `.${d.locale}` : ""}.json: ${why}`);
      file = out as JsonMap;
    }
    d.doc = file as { [k: string]: JsonOut };
  }
  b.ran = defs.map((d) => d.name);
}

/** Where each exported entity's row is, by pack, then type, then ID. */
function rowIndex(project: Project, v: Validation): { rows: Map<PackId, Map<string, { [id: string]: RowAt }>>; arrays: Map<PackId, { [type: string]: RowAt[] }> } {
  const wb = project.wb;
  const sheetPos = new Map([...wb.sheets.keys()].map((s, i) => [s, i]));
  const all: { e: Entity; sheet: number; row: number }[] = [];
  const layers = layerRows(project.schema, v.projection.entities);
  for (const e of v.projection.entities) {
    if (!e.active || e.id === null || layers.has(e)) continue;
    all.push({ e, sheet: sheetPos.get(e.at.sheet) ?? 0, row: (wb.sheets.get(e.at.sheet)?.rows.posOf(e.at.row) ?? 1) - 1 });
  }
  all.sort((a, b) => a.sheet - b.sheet || a.row - b.row);
  const out = new Map<PackId, Map<string, { [id: string]: RowAt }>>();
  const arrays = new Map<PackId, { [type: string]: RowAt[] }>();
  all.forEach(({ e, row }, order) => {
    const at: RowAt = { sheet: wb.sheets.get(e.at.sheet)!.name, row, order };
    if (project.schema.types.get(e.type)?.def.ids === "auto") {
      // An array's elements, in the order the file has them: its IDs are hidden.
      const byType = arrays.get(e.pack) ?? arrays.set(e.pack, {}).get(e.pack)!;
      (byType[e.type] ??= []).push(at);
      return;
    }
    const byType = out.get(e.pack) ?? out.set(e.pack, new Map()).get(e.pack)!;
    const ids = byType.get(e.type) ?? byType.set(e.type, {}).get(e.type)!;
    ids[e.id!] = at;
  });
  return { rows: out, arrays };
}

/** A map as a JSON object with keys in code-point order (stable everywhere, unlike locale order). */
function sorted<V>(m: Map<string, V>, f: (v: V, k: string) => JsonOut): { [k: string]: JsonOut } {
  const res: { [k: string]: JsonOut } = {};
  for (const k of [...m.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) res[k] = f(m.get(k)!, k);
  return res;
}

function treeOrder(project: Project): PackId[] {
  const kids = new Map<PackId | null, PackId[]>();
  for (const p of project.wb.packs.values()) kids.set(p.parent, [...(kids.get(p.parent) ?? []), p.id]);
  const out: PackId[] = [];
  const walk = (id: PackId) => {
    out.push(id);
    for (const k of (kids.get(id) ?? []).sort()) walk(k);
  };
  walk(project.wb.root);
  return out;
}
