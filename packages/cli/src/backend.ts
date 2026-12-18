// What the data, schema, validation and export commands work on: a local project file
// (here) or a Sapwood server (remote.ts). The commands don't know which.

import {
  Sapwood, whereFilter,
  type CellAddress, type TranslationImport, type TranslatorFormat, type EntityJson, type ExportFile, type JsonValue, type EntityName, type MoveReport, type RetireReport, type ArchiveReport, type VariantsJson, type ExperimentsJson, type MoveSuggestion, type RefItemJson, type Patch, type WizardCursor, type WizardReport, type ResolvedSchema, type SingletonJson, type ValidationJson, type IssuesQuery,
} from "@thek42/sapwood-core";
import { RustSapwood, transformLoader, type SentFile, type Served } from "@thek42/sapwood-core/node";
import { dirname } from "node:path";
import { saveProjectFile } from "./store.ts";

export type Readable = EntityJson | (SingletonJson & { $id?: undefined });

export interface QueryArgs {
  where: string[];
  pack?: string;
  inactive?: boolean;
  /** As this locale sees them (§15.5). */
  locale?: string;
  /** As this variant sees them (§15.7): `ios,1.4`, maybe with a locale. */
  variant?: string;
}

/** How to read one entity: as a locale or variant sees it, and which type's when types share its ID. */
export interface GetArgs {
  locale?: string | undefined;
  type?: string | undefined;
  variant?: string | undefined;
  /** As this experiment arm has it (`priceTest/cheap`, §15.6). */
  arm?: string | undefined;
}

export interface Written {
  formulas: CellAddress[];
  /** The server task the change went into. */
  task?: number;
}

export interface SchemaWritten extends Written {
  changed: boolean;
  rules: string[];
  scratch: CellAddress[];
  notes: string[];
}

export interface Backend {
  /** An entity, or a singleton named by its type; with a locale or variant, as it sees the entity (§15.5, §15.7). */
  get(id: string, opts?: GetArgs): Promise<Readable>;
  query(type: string, q: QueryArgs): Promise<EntityJson[]>;
  schema(): Promise<ResolvedSchema>;
  schemaYaml(): Promise<string>;
  patch(patches: Patch[]): Promise<Written>;
  applySchema(yaml: string, force: boolean): Promise<SchemaWritten>;
  /** Validation's counts and a page of its issues. */
  validate(q?: IssuesQuery): Promise<ValidationJson>;
  /** The export; the schema's export plugins run unless `skipPlugins` (locally from the project's folder, on a server from its plugins folder). */
  export(allowInvalid: boolean, skipPlugins?: boolean): Promise<ExportFile[]>;
  /** A locale's text for translators (§15.5). */
  translations(locale: string, format: TranslatorFormat, todo: boolean): Promise<string>;
  /** A translator's file back in, as one change. */
  importTranslations(locale: string, text: string, format?: TranslatorFormat): Promise<Written & { report: TranslationImport }>;
  /** What moving entities to a pack would do, changing nothing. */
  previewMove(ids: EntityName[], pack: string, sheet?: string): Promise<MoveReport>;
  /** Entities that could move down the pack tree (in a pack and below, if named). */
  suggestMoves(pack?: string): Promise<MoveSuggestion[]>;
  /** Where an entity is defined and used (find references). */
  refs(id: string, type?: string): Promise<RefItemJson[]>;
  variants(): Promise<VariantsJson>;
  /** The experiments (§15.6). */
  experiments(): Promise<ExperimentsJson>;
  previewRetire(dimension: string, value: string): Promise<RetireReport>;
  previewArchive(experiment: string, winner: string): Promise<ArchiveReport>;
  /** What running a wizard would make, changing nothing. */
  previewWizard(name: string, params: Record<string, unknown>, cursor?: WizardCursor): Promise<WizardReport>;
}

/** A project in a local file. Each write saves it. */
export class LocalBackend implements Backend {
  readonly file: string;
  readonly s: Served;

  constructor(file: string, s: Served) {
    this.file = file;
    this.s = s;
  }

  async get(id: string, opts: GetArgs = {}): Promise<Readable> {
    if (opts.arm !== undefined) return this.s.getInArm(opts.arm, id, opts.type === undefined ? {} : { type: opts.type });
    const o = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as { locale?: string; type?: string; variant?: string };
    return Object.keys(o).length === 0 ? readOne(this.s, id) : this.s.get(id, o);
  }

  async query(type: string, q: QueryArgs): Promise<EntityJson[]> {
    const opts: { pack?: string; inactive?: boolean; locale?: string; variant?: string } = {};
    if (q.pack !== undefined) opts.pack = q.pack;
    if (q.inactive) opts.inactive = true;
    if (q.locale !== undefined) opts.locale = q.locale;
    if (q.variant !== undefined) opts.variant = q.variant;
    if (this.s instanceof RustSapwood) return this.s.query(type, { ...opts, where: q.where });
    const conds = q.where.map(whereFilter);
    return (this.s as Sapwood).query(type, { ...opts, where: (e) => conds.every((c) => c(e)) });
  }

  async schema(): Promise<ResolvedSchema> {
    return this.s.resolved;
  }

  async schemaYaml(): Promise<string> {
    return this.s.schemaYaml();
  }

  async patch(patches: Patch[]): Promise<Written> {
    const c = this.s.apply(patches);
    saveProjectFile(this.file, this.s);
    return { formulas: c.formulas };
  }

  async applySchema(yaml: string, force: boolean): Promise<SchemaWritten> {
    const c = this.s.applySchema(yaml, { force });
    if (c.ops.length) saveProjectFile(this.file, this.s);
    return { changed: c.ops.length > 0, formulas: c.formulas, rules: c.rules, scratch: c.scratch, notes: c.notes };
  }

  async validate(q: IssuesQuery = {}): Promise<ValidationJson> {
    return this.s.validate(q);
  }

  async previewMove(ids: EntityName[], pack: string, sheet?: string): Promise<MoveReport> {
    return this.s.previewMove(ids, pack, sheet === undefined ? {} : { sheet });
  }

  async suggestMoves(pack?: string): Promise<MoveSuggestion[]> {
    return this.s.suggestMoves(pack === undefined ? {} : { pack });
  }

  async refs(id: string, type?: string): Promise<RefItemJson[]> {
    return (this.s instanceof RustSapwood ? this.s.refs(id, type) : (this.s as Sapwood).refs(id, type, { wait: true })) as RefItemJson[];
  }

  async variants(): Promise<VariantsJson> {
    return this.s.variants();
  }

  async experiments(): Promise<ExperimentsJson> {
    return this.s.experiments();
  }

  async previewArchive(experiment: string, winner: string): Promise<ArchiveReport> {
    return this.s.previewArchive(experiment, winner);
  }

  async previewRetire(dimension: string, value: string): Promise<RetireReport> {
    return this.s.previewRetire(dimension, value);
  }

  async previewWizard(name: string, params: Record<string, unknown>, cursor?: WizardCursor): Promise<WizardReport> {
    return this.s.previewWizard(name, params, cursor ? { cursor } : {});
  }

  async export(allowInvalid: boolean, skipPlugins = false): Promise<ExportFile[]> {
    const load = transformLoader(dirname(this.file));
    if (this.s instanceof RustSapwood) return textOf(await this.s.exportFiles({ allowInvalid, skipPlugins }, load));
    return (this.s as Sapwood).exportWith(load, { allowInvalid, skipPlugins });
  }

  async translations(locale: string, format: TranslatorFormat, todo: boolean): Promise<string> {
    return this.s.translations(locale, { format, todo });
  }

  async importTranslations(locale: string, text: string, format?: TranslatorFormat): Promise<Written & { report: TranslationImport }> {
    const c = this.s.importTranslations(locale, text, format === undefined ? {} : { format });
    if (c.ops.length) saveProjectFile(this.file, this.s);
    return { formulas: c.formulas, report: c.report };
  }
}

/** Exported files, to write: their text in parts. */
function textOf(files: readonly SentFile[]): ExportFile[] {
  return files.map((f) => {
    const dec = new TextDecoder();
    return { path: f.path, bytes: f.bytes, sha256: f.sha256, parts: Array.from({ length: f.parts }, (_, k) => dec.decode(f.part(k), { stream: k < f.parts - 1 })) };
  });
}

/** An entity, or a singleton named by its type (they have no ID). */
export function readOne(s: Served, id: string): Readable {
  try {
    return s.get(id);
  } catch (e) {
    if ((e as { code?: unknown }).code === "singleton") return s.singleton(id);
    throw e;
  }
}

export type { JsonValue };
