// A project as a server holds it (docs/rust-core.md, step 5): read, previewed and changed, by
// either core. This core's Sapwood is one; RustSapwood is the other, the Rust core's project
// with the same methods, its answers given as JSON and read here. What the Rust core doesn't do
// is done here: reading YAML and translators' files, and exports that run plugins.

import { ExportRefused } from "../export/json.ts";
import { ExportNeedsPlugins } from "../export/plugins.ts";
import { transformExport, type ExportPack, type ExportRows } from "../export/transform.ts";
import { exportsOf } from "../schema/model.ts";
import type { ExportFile, ExportOptions } from "../export/json.ts";
import type { TransformLoader } from "../export/plugins.ts";
import type { Validation } from "../project/validate.ts";
import { OpError, type Doc } from "../ops/doc.ts";
import { docFromLines } from "../ops/doclines.ts";
import type { Op } from "../ops/ops.ts";
import type { RuleDef, Schema } from "../schema/model.ts";
import { resolveSchema, type ResolvedSchema } from "../schema/resolve.ts";
import { formatSchema, parseSchema } from "../schema/yaml.ts";
import { parse as parseYaml } from "yaml";
import type { ProjectDef } from "../project/load.ts";
import { isRefusal, returnedFor, type Refusal, type RustCore, type RustDoc, type RustVersion, type RustWriter } from "../rust.ts";
import { linesToCsv, linesToXliff, type TranslationLinesOptions, type TranslatorFormat } from "./translators.ts";
import { NO_PREVIEW, type SchemaPreview } from "./schemaPreview.ts";
import { ApiError, Sapwood, type ApiErrorCode, type Change, type EntityName, type JsonValue, type MoveReport, type Patch, type Placement, type PromotedMove, type QueryOptions, type RetireReport, type WizardCursor, type WizardReport } from "./sapwood.ts";
import type { FieldColumns } from "../project/layout.ts";
import type { IdTarget } from "./form.ts";
import type { SheetEdit } from "./sheetedit.ts";

/** An exported file to send: its text in parts, as UTF-8, whichever core made it. */
export interface SentFile {
  path: string;
  bytes: number;
  sha256: string;
  parts: number;
  part(i: number): Uint8Array;
}

/** This core's exported files, to send. */
export function sentFiles(files: readonly ExportFile[]): SentFile[] {
  const enc = new TextEncoder();
  return files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, parts: f.parts.length, part: (i) => enc.encode(f.parts[i]) }));
}

type Same<K extends keyof Sapwood> = Sapwood[K];

/** What a server uses of a project. Sapwood has it all. */
export interface Served {
  readonly doc: Doc;
  readonly resolved: ResolvedSchema;
  idSalt: string;
  advance(ops: readonly Op[]): Op[];

  get: Same<"get">;
  query(type: string, opts?: Omit<QueryOptions, "where">): ReturnType<Sapwood["query"]>;
  singleton: Same<"singleton">;
  refs: Same<"refs">;
  validate: Same<"validate">;
  tryValidate: Same<"tryValidate">;
  validationDue: Same<"validationDue">;
  waitingOnValidation: Same<"waitingOnValidation">;
  validateSlice: Same<"validateSlice">;
  outline: Same<"outline">;
  rowPos: Same<"rowPos">;
  cell: Same<"cell">;
  address: Same<"address">;
  cellSearch: Same<"cellSearch">;
  translations: Same<"translations">;
  previewTranslations: Same<"previewTranslations">;
  experiments: Same<"experiments">;
  getInArm: Same<"getInArm">;
  armMarks: Same<"armMarks">;
  variants: Same<"variants">;
  previewArchive: Same<"previewArchive">;
  previewRetire: Same<"previewRetire">;
  previewWizard: Same<"previewWizard">;
  previewMove: Same<"previewMove">;
  reviewMove: Same<"reviewMove">;
  suggestMoves: Same<"suggestMoves">;
  previewSchema: Same<"previewSchema">;
  previewSchemaSteps: Same<"previewSchemaSteps">;
  checkRuleSteps: Same<"checkRuleSteps">;
  schemaYaml: Same<"schemaYaml">;

  apply: Same<"apply">;
  applyOps: Same<"applyOps">;
  applySchema: Same<"applySchema">;
  importTranslations: Same<"importTranslations">;
  set: Same<"set">;
  create: Same<"create">;
  delete: Same<"delete">;
  setSingleton: Same<"setSingleton">;
  createSheet: Same<"createSheet">;
  undo: Same<"undo">;
  redo: Same<"redo">;
}

/** An edited schema's YAML, read and checked as Sapwood does: what it says, or why not. */
function edited(yaml: string, existing?: Schema): Schema | ApiError {
  const { schema, issues } = parseSchema(yaml, existing ? { existing } : {});
  const bad = issues.length ? issues : resolveSchema(schema).issues;
  if (!bad.length) return schema;
  return new ApiError("bad-schema", `The schema has problems:\n${bad.map((i) => `- ${i.path ? `${i.path}: ` : ""}${i.message}`).join("\n")}`);
}

/** A new project's schema: refused with its problems (`bad-schema`) if `checked`, else read as far as it goes. */
function newSchema(yaml: string, checked: boolean): Schema {
  if (!checked) return parseSchema(yaml).schema;
  const schema = edited(yaml);
  if (schema instanceof ApiError) throw schema;
  return schema;
}

/** A read's answer: the Rust core works out what's asked before it answers, never "still validating". */
type Done<T> = Exclude<T, { validating: unknown }>;

/**
 * A new project's document, by the Rust core, from schema YAML and a project definition, as
 * project.yaml has it (core's loadProject). `checked`: a schema with problems is refused, as for
 * `init`, where a problem let through would be saved and then no longer said.
 */
export function rustProjectDoc(core: RustCore, schemaYaml: string, def: ProjectDef | string, opts: { checked?: boolean } = {}): RustDoc {
  const d = typeof def === "string" ? (parseYaml(def) as ProjectDef) : def;
  return core.Doc.load(JSON.stringify(newSchema(schemaYaml, opts.checked ?? false)), JSON.stringify(d ?? { sheets: [] }));
}

/** A new project's document, by the Rust core, from the rows form, a line at a time (core's docFromRowLines). */
export function rustRowsDoc(core: RustCore, schemaYaml: string, lines: Iterable<string>, opts: { checked?: boolean } = {}): RustDoc {
  const l = new core.RowsLoader(JSON.stringify(newSchema(schemaYaml, opts.checked ?? false)));
  let batch: string[] = [];
  for (const line of lines) {
    batch.push(line);
    if (batch.length === 10_000) (l.lines(batch), (batch = []));
  }
  l.lines(batch);
  return l.finish();
}

/** A refusal as this core says it: an ApiError, or an OpError for an op that didn't apply. */
function thrown(r: Refusal): Error {
  if (r.code === "op") return new OpError(r.message);
  if (r.code === "error") return new Error(r.message);
  return new ApiError(r.code as ApiErrorCode, r.message);
}

/** Calls that change the project. */
const CHANGES = new Set(["patch", "ops", "undo", "redo", "applySchema", "importTranslations"]);

/** A translator's file, or a patch list with one, as the Rust core takes it: by its lines (returnedFor). */
const withLines = (p: Record<string, unknown>): Record<string, unknown> => (typeof p["text"] === "string" ? returnedFor(p) : p);

/**
 * The Rust core's project, as a server holds it: the methods of Sapwood a server uses (Served).
 * Reads are of a version of it, made when first read after a change and kept until the next.
 */
export class RustSapwood implements Served {
  readonly w: RustWriter;
  private v: RustVersion | null = null;
  private schemaJson: Schema | null = null;
  private resolvedSchema: ResolvedSchema | null = null;
  private salt: string;

  constructor(core: RustCore, doc: RustDoc, salt = "") {
    this.salt = salt;
    this.w = new core.Writer(doc, salt);
  }

  // ------------------------------------------------------------ the project

  /** Its document as the Rust core has it: a version, which changes here don't move. */
  get state(): RustDoc {
    return this.w.doc();
  }
  /** Its document, read into this core's: for tests, and what only this core does. */
  get doc(): Doc {
    return docFromLines(this.w.doc().lines());
  }
  get schema(): Schema {
    return (this.schemaJson ??= JSON.parse(this.w.doc().schema()) as Schema);
  }
  get resolved(): ResolvedSchema {
    return (this.resolvedSchema ??= resolveSchema(this.schema));
  }
  get idSalt(): string {
    return this.salt;
  }
  set idSalt(salt: string) {
    this.salt = salt;
    this.w.setSalt(salt);
  }
  /** The project as it is now, validated, to read: the same one until it changes. */
  version(): RustVersion {
    return (this.v ??= this.w.version());
  }
  private moved(): void {
    this.v = null;
    this.schemaJson = null;
    this.resolvedSchema = null;
  }
  advance(ops: readonly Op[]): Op[] {
    this.moved();
    try {
      return JSON.parse(this.w.apply(JSON.stringify(ops))) as Op[];
    } catch (e) {
      throw (e as { code?: string }).code === "OpError" ? new OpError((e as Error).message) : e;
    }
  }

  /** A read by name (reads.ts), answered as JSON. */
  read<T>(name: string, args: Record<string, unknown> = {}): T {
    const r = this.version().read(name, JSON.stringify(args));
    if (typeof r !== "string") throw thrown(r);
    return JSON.parse(r) as T;
  }
  /** `read`, off Node's thread, as UTF-8. */
  ask(name: string, args: Record<string, unknown> = {}): Promise<Uint8Array | Refusal> {
    return this.version().ask(name, JSON.stringify(args));
  }
  /** A change, or a preview, by name (rust/core/src/project/write/calls.rs). */
  call<T>(name: string, args: Record<string, unknown> = {}): T {
    if (CHANGES.has(name)) this.moved();
    const r = this.w.call(name, JSON.stringify(args));
    if (typeof r !== "string") throw thrown(r);
    return JSON.parse(r) as T;
  }

  // ------------------------------------------------------------ reads

  get(id: string, opts: { locale?: string; type?: string; variant?: string } = {}) {
    return this.read<ReturnType<Sapwood["get"]>>("get", { id, ...opts });
  }
  query(type: string, opts: Omit<QueryOptions, "where"> & { where?: string[] } = {}) {
    return this.read<ReturnType<Sapwood["query"]>>("query", { type, ...opts });
  }
  refs(id: string, type?: string) {
    return this.read<ReturnType<Sapwood["refs"]>>("refs", { id, ...(type === undefined ? {} : { type }) });
  }
  singleton(type: string) {
    return this.read<ReturnType<Sapwood["singleton"]>>("singleton", { type });
  }
  validate(q: Parameters<Sapwood["validate"]>[0] = {}) {
    return this.read<ReturnType<Sapwood["validate"]>>("validate", { ...q });
  }
  /** Never long: validation keeps up as the project changes. */
  tryValidate(q: Parameters<Sapwood["tryValidate"]>[0] = {}) {
    return this.validate(q);
  }
  validationDue(): boolean {
    return false;
  }
  waitingOnValidation(): null {
    return null;
  }
  validateSlice(): null {
    return null;
  }
  outline() {
    return this.read<ReturnType<Sapwood["outline"]>>("outline");
  }
  rowPos(sheet: string, row: string) {
    return this.read<number | null>("rowPos", { sheet, row });
  }
  cell(sheet: string, row: string, col: string) {
    return this.read<ReturnType<Sapwood["cell"]>>("cell", { sheet, row, col });
  }
  address(sheet: string, row: string, col: string) {
    const c = this.cell(sheet, row, col);
    return c ? { sheet: c.sheet, cell: c.cell } : { sheet: this.sheetName(sheet), cell: "A0" };
  }
  private sheetName(id: string): string {
    return this.read<{ sheets: { id: string; name: string }[] }>("outline").sheets.find((s) => s.id === id)?.name ?? id;
  }
  *cellSearch(query: string, limit?: number): Generator<void, ReturnType<Sapwood["searchCells"]>> {
    return this.read("searchCells", { query, limit });
  }
  translations(locale: string, opts: TranslationLinesOptions & { format?: TranslatorFormat } = {}): string {
    const lines = this.read<ReturnType<Sapwood["translationLines"]>>("translationLines", { locale, todo: opts.todo });
    return opts.format === "xliff" ? linesToXliff(lines, this.resolved.locale!.base, locale) : linesToCsv(lines);
  }
  experiments() {
    return this.read<ReturnType<Sapwood["experiments"]>>("experiments");
  }
  getInArm(arm: string, id: string, opts: { type?: string } = {}) {
    return this.read<ReturnType<Sapwood["getInArm"]>>("getInArm", { arm, id, ...opts });
  }
  armMarks(sheet: string) {
    return this.read<ReturnType<Sapwood["armMarks"]>>("armMarks", { sheet });
  }
  variants(opts: { today?: string } = {}) {
    return this.read<ReturnType<Sapwood["variants"]>>("variants", { today: opts.today ?? new Date().toISOString().slice(0, 10) });
  }
  suggestMoves(opts: { pack?: string } = {}) {
    return this.read<ReturnType<Sapwood["suggestMoves"]>>("suggestMoves", opts);
  }
  schemaYaml(): string {
    return formatSchema(this.schema);
  }

  /**
   * Its export, as files to send; the schema's plugins run here, on a project of this core's
   * made for it (with `load`, else refused as Sapwood refuses them).
   */
  async exportFiles(opts: ExportOptions, load?: TransformLoader): Promise<SentFile[]> {
    const v = this.version();
    const plugins = exportsOf(this.schema);
    const skip = opts.skipPlugins || !plugins.length;
    if (!skip && !load) throw new ExportNeedsPlugins(plugins.map((p) => p.name));
    const r = await v.export(JSON.stringify({ ...opts, skipPlugins: true }));
    if (isRefusal(r)) {
      if (r.code !== "invalid") throw thrown(r);
      const [errors, warnings] = v.count();
      throw new ExportRefused({ errors, warnings } as Validation);
    }
    const parts = r.parts();
    const sent: SentFile[] = (JSON.parse(r.files()) as { path: string; bytes: number; sha256: string }[]).map((f, i) => ({ ...f, parts: parts[i]!, part: (k) => r.part(i, k)! }));
    if (skip) return sent;
    // The plugins run here, over the files as the Rust core wrote them.
    const text = (f: SentFile): string[] => {
      const dec = new TextDecoder();
      return Array.from({ length: f.parts }, (_, k) => dec.decode(f.part(k), { stream: k < f.parts - 1 }));
    };
    const files: ExportFile[] = sent.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, parts: text(f) }));
    const packs = (JSON.parse(this.w.doc().header()) as { packs: ExportPack[] }).packs;
    return sentFiles(await transformExport(files, packs, this.read<ExportRows>("exportRows"), this.schema, load!));
  }

  // ------------------------------------------------------------ previews

  previewTranslations(locale: string, text: string, opts: { format?: TranslatorFormat } = {}) {
    return this.call<ReturnType<Sapwood["previewTranslations"]>>("previewTranslations", withLines({ locale, text, ...opts }));
  }
  previewArchive(experiment: string, winner: string) {
    return this.call<ReturnType<Sapwood["previewArchive"]>>("previewArchive", { experiment, winner });
  }
  previewRetire(dimension: string, value: string) {
    return this.call<ReturnType<Sapwood["previewRetire"]>>("previewRetire", { dimension, value });
  }
  previewWizard(wizard: string, params: Record<string, unknown>, opts: Parameters<Sapwood["previewWizard"]>[2] = {}) {
    return this.call<ReturnType<Sapwood["previewWizard"]>>("previewWizard", { wizard, params, ...opts });
  }
  previewMove(ids: Parameters<Sapwood["previewMove"]>[0], pack: string, opts: { sheet?: string } = {}) {
    return this.call<ReturnType<Sapwood["previewMove"]>>("previewMove", { ids, pack, ...opts });
  }
  reviewMove(ids: Parameters<Sapwood["reviewMove"]>[0], pack: string | null, opts: Parameters<Sapwood["reviewMove"]>[2] = {}) {
    return this.call<ReturnType<Sapwood["reviewMove"]>>("reviewMove", { ids, pack, ...opts });
  }
  previewSchema(yaml: string, opts: { issues?: boolean } = {}): SchemaPreview {
    const schema = edited(yaml, this.schema);
    if (schema instanceof ApiError) return problems(schema);
    return this.call<SchemaPreview>("previewSchema", { schema, issues: opts.issues !== false });
  }
  // eslint-disable-next-line require-yield
  *previewSchemaSteps(yaml: string, opts: { issues?: boolean } = {}): Generator<void, SchemaPreview, void> {
    return this.previewSchema(yaml, opts);
  }
  checkRule(rule: RuleDef, yaml?: string) {
    const schema = yaml === undefined ? undefined : edited(yaml, this.schema);
    return this.call<ReturnType<Sapwood["checkRule"]>>("checkRule", { rule, ...(schema && !(schema instanceof ApiError) ? { schema } : {}) });
  }
  // eslint-disable-next-line require-yield
  *checkRuleSteps(rule: RuleDef, yaml?: string): Generator<void, ReturnType<Sapwood["checkRule"]>, void> {
    return this.checkRule(rule, yaml);
  }

  // ------------------------------------------------------------ changes

  apply(patches: readonly Patch[]): Change {
    return this.call<Change>("patch", { patches: patches.map((p) => withLines(p as Record<string, unknown>)) });
  }
  applyOps(ops: readonly Op[]): Change {
    return this.call<Change>("ops", { ops });
  }
  applySchema(yaml: string, opts: { force?: boolean } = {}) {
    const schema = edited(yaml, this.schema);
    if (schema instanceof ApiError) throw schema;
    return this.call<ReturnType<Sapwood["applySchema"]>>("applySchema", { schema, force: opts.force === true });
  }
  importTranslations(locale: string, text: string, opts: { format?: TranslatorFormat } = {}) {
    return this.call<ReturnType<Sapwood["importTranslations"]>>("importTranslations", withLines({ locale, text, ...opts }));
  }
  set(id: string, fields: Record<string, JsonValue>, opts: { force?: boolean; type?: string } = {}): Change {
    return this.apply([{ op: "set", id, fields, ...opts }]);
  }
  create(type: string, fields: Record<string, JsonValue>, where: Placement = {}): Change {
    return this.apply([{ op: "create", type, fields, ...where }]);
  }
  delete(id: string, opts: { type?: string } = {}): Change {
    return this.apply([{ op: "delete", id, ...opts }]);
  }
  setSingleton(type: string, fields: Record<string, JsonValue>, opts: { force?: boolean } = {}): Change {
    return this.apply([{ op: "setSingleton", type, fields, ...opts }]);
  }
  createSheet(name: string, opts: Parameters<Sapwood["createSheet"]>[1] = {}): Change {
    return this.apply([{ op: "createSheet", name, ...opts }]);
  }
  undo(): boolean {
    return this.call<boolean>("undo");
  }
  redo(): boolean {
    return this.call<boolean>("redo");
  }

  // ------------------------------------------------------------ the rest of Sapwood's

  /** A single patch, with what it reports. */
  private one<T = Change>(p: Patch): T {
    return this.apply([p]) as T;
  }
  commentOut(id: string, opts: { type?: string } = {}): Change {
    return this.one({ op: "commentOut", id, ...opts });
  }
  uncomment(id: string, opts: { type?: string } = {}): Change {
    return this.one({ op: "uncomment", id, ...opts });
  }
  createPack(name: string, parent?: string): Change {
    return this.one({ op: "createPack", name, ...(parent === undefined ? {} : { parent }) });
  }
  renamePack(name: string, to: string): Change {
    return this.one({ op: "renamePack", name, to });
  }
  movePack(name: string, parent: string): Change {
    return this.one({ op: "movePack", name, parent });
  }
  deletePack(name: string): Change {
    return this.one({ op: "deletePack", name });
  }
  orderPack(name: string, after: string | null): Change {
    return this.one({ op: "orderPack", name, after });
  }
  renameSheet(name: string, to: string, where: { pack?: string } = {}): Change {
    return this.one({ op: "renameSheet", name, to, ...where });
  }
  moveSheet(name: string, to: string, where: { pack?: string } = {}): Change {
    return this.one({ op: "moveSheet", name, to, ...where });
  }
  deleteSheet(name: string, where: { pack?: string } = {}): Change {
    return this.one({ op: "deleteSheet", name, ...where });
  }
  orderSheet(name: string, after: string | null, where: { pack?: string } = {}): Change {
    return this.one({ op: "orderSheet", name, after, ...where });
  }
  editSheet(sheet: string, edit: SheetEdit, where: { pack?: string } = {}): Change {
    return this.one({ op: "sheet", sheet, edit, ...where });
  }
  setColumns(sheet: string, type: string, field: string, to: FieldColumns, where: { pack?: string } = {}): Change {
    return this.editSheet(sheet, { kind: "columns", type, field, to }, where);
  }
  addVariantColumn(sheet: string, type: string, spec: string, where: { pack?: string } = {}): Change {
    return this.editSheet(sheet, { kind: "addColumn", type, spec }, where);
  }
  moveEntities(ids: readonly EntityName[], pack: string, opts: { sheet?: string } = {}): Change & { report: MoveReport } {
    return this.one({ op: "moveEntities", ids: [...ids], pack, ...opts });
  }
  runWizard(wizard: string, params: Record<string, unknown>, opts: { cursor?: WizardCursor } = {}): Change & { report: WizardReport } {
    return this.one({ op: "runWizard", wizard, params: params as Record<string, JsonValue>, ...opts });
  }
  addVariantValue(dimension: string, value: string): Change {
    return this.one({ op: "addVariantValue", dimension, value });
  }
  setVariantState(dimension: string, value: string, state: "active" | "deprecated", opts: { retireAfter?: string | null } = {}): Change {
    return this.one({ op: "setVariantState", dimension, value, state, ...opts });
  }
  retireVariantValue(dimension: string, value: string): Change & { report: RetireReport } {
    return this.one({ op: "retireVariantValue", dimension, value });
  }
  createExperiment(name: string, arms: string[]): Change {
    return this.one({ op: "createExperiment", name, arms });
  }
  setExperiment(experiment: string, opts: { state?: "draft" | "live"; name?: string; arms?: string[] }): Change {
    return this.one({ op: "setExperiment", experiment, ...opts });
  }
  promoteArm(experiment: string, arm: string): Change & { moved: PromotedMove[] } {
    return this.one({ op: "promoteArm", experiment, arm });
  }
  discardExperiment(experiment: string): Change {
    return this.one({ op: "discardExperiment", experiment });
  }
  archiveExperiment(experiment: string, winner: string): Change & { moved: PromotedMove[] } {
    return this.one({ op: "archiveExperiment", experiment, winner });
  }
  setInArm(arm: string, id: string, fields: Record<string, JsonValue>, opts: { force?: boolean; type?: string } = {}): Change {
    return this.one({ op: "set", arm, id, fields, ...opts });
  }
  createInArm(arm: string, type: string, fields: Record<string, JsonValue>): Change {
    return this.one({ op: "create", arm, type, fields });
  }
  removeInArm(arm: string, id: string, opts: { type?: string } = {}): Change {
    return this.one({ op: "delete", arm, id, ...opts });
  }
  copyToArm(arm: string, id: string, field: string, opts: { type?: string } = {}): Change {
    return this.one({ op: "copyToArm", arm, id, field, ...opts });
  }
  restoreInArm(arm: string, id: string, opts: { type?: string } = {}): Change {
    return this.one({ op: "restoreInArm", arm, id, ...opts });
  }

  rows(sheet: string, from: number, count: number) {
    return this.read<ReturnType<Sapwood["rows"]>>("rows", { sheet, from, count });
  }
  issueRows(q: Parameters<Sapwood["issueRows"]>[0]) {
    return this.read<ReturnType<Sapwood["issueRows"]>>("issueRows", { ...q });
  }
  idsAt(sheet: string, row: number, col: number) {
    return this.read<ReturnType<Sapwood["idsAt"]>>("idsAt", { sheet, row, col });
  }
  search(query: string, limits: { types?: number; sheets?: number; entities?: number } = {}) {
    return this.read<ReturnType<Sapwood["search"]>>("search", { query, ...limits });
  }
  searchCells(query: string, limit?: number) {
    return this.read<ReturnType<Sapwood["searchCells"]>>("searchCells", { query, limit });
  }
  form(id: string, type?: string) {
    return this.read<ReturnType<Sapwood["form"]>>("form", { id, type });
  }
  formAt(sheet: string, row: string) {
    return this.read<ReturnType<Sapwood["formAt"]>>("formAt", { sheet, row });
  }
  formsAt(rows: readonly { sheet: string; row: string }[]) {
    return this.read<ReturnType<Sapwood["formsAt"]>>("formsAt", { rows });
  }
  idSuggestions(target: IdTarget, prefix: string, limit?: number) {
    return this.read<Done<ReturnType<Sapwood["idSuggestions"]>>>("idSuggestions", { targets: target.targets, from: target.from, reach: target.reach ? "yes" : undefined, prefix, limit });
  }
  entityList(type: string, q: { search?: string; offset?: number; limit?: number } = {}) {
    return this.read<Done<ReturnType<Sapwood["entityList"]>>>("entityList", { type, ...q });
  }
  typeView(type: string) {
    return this.read<Done<ReturnType<Sapwood["typeView"]>>>("typeView", { type });
  }
  typeRows(type: string, from: number, count: number) {
    return this.read<Done<ReturnType<Sapwood["typeRows"]>>>("typeRows", { type, from, count });
  }
  placing(type: string, pack: string) {
    return this.read<Done<ReturnType<Sapwood["placing"]>>>("placing", { type, pack });
  }
  translationLines(locale: string, opts: TranslationLinesOptions = {}) {
    return this.read<ReturnType<Sapwood["translationLines"]>>("translationLines", { locale, todo: opts.todo });
  }
  /** Its export, the schema's plugins run with `load`: as Sapwood's exportWith. */
  async exportWith(load: TransformLoader, opts: ExportOptions = {}): Promise<ExportFile[]> {
    const dec = new TextDecoder();
    return (await this.exportFiles(opts, load)).map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, parts: Array.from({ length: f.parts }, (_, k) => dec.decode(f.part(k), { stream: k < f.parts - 1 })) }));
  }
  /** Its export, its files' text whole; refused as Sapwood refuses it. */
  export(opts: ExportOptions = {}): ExportFile[] {
    const plugins = exportsOf(this.schema);
    if (plugins.length && !opts.skipPlugins) throw new ExportNeedsPlugins(plugins.map((p) => p.name));
    const r = this.version().read("export", JSON.stringify({ ...opts, skipPlugins: true, text: true }));
    if (typeof r !== "string") {
      if (r.code !== "invalid") throw thrown(r);
      const [errors, warnings] = this.version().count();
      throw new ExportRefused({ errors, warnings } as Validation);
    }
    return (JSON.parse(r) as (Omit<ExportFile, "parts"> & { text: string })[]).map(({ text, ...f }) => ({ ...f, parts: [text] }));
  }
}

/** A schema text refused, as a preview says it. */
function problems(e: ApiError): SchemaPreview {
  const lines = e.message.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  return { ...NO_PREVIEW, problems: lines.length ? lines : [e.message] };
}

/** This core's project is one (checked here). */
export const served = (s: Sapwood): Served => s;
