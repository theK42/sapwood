// The Rust core's Node binding (rust/node/src/lib.rs, docs/rust-core.md): its shape. node.ts loads it.

import { returnedLines, type TranslatorFormat } from "./api/translators.ts";

/** rust/node/src/lib.rs */
export interface RustDoc {
  lines(): string[];
  json(): string;
  fork(): RustDoc;
  apply(opsJson: string): string;
  /** Write it to a file, in lines. */
  writeSync(path: string): void;
  /** `apply`, as `{inverse, keys}`: core's applyIndexed. */
  applyIndexed(opsJson: string): string;
  /** core's entityTouches, each step a list of ops as JSON: `[{index, idBefore, idAfter}]`. */
  entityTouches(steps: string[], id: string): string;
  cellTouches(steps: string[], sheet: string, row: string, col: string): number[];
  /** core's diffProjects, from this to another: on the sheets these ops touch, or any. */
  diff(to: RustDoc, opsJson?: string | null, limit?: number): string;
  /** Its lines, in parts: the first, then each sheet's. */
  header(): string;
  sheets(): string[];
  sheetLines(sheet: string): string[];
  /** Whether a sheet is the very one another version has: nothing on it has been written since. */
  shares(other: RustDoc, sheet: string): boolean;
  schema(): string;
  /** Each one's name and state. */
  experiments(): [string, string][];
  same(other: RustDoc): boolean;
  reconcile(to: RustDoc): string | null;
  /** `named`: the conflicts settled for mine, the rest keeping theirs; or if `mirrored`, named as from the other side, for theirs, the rest mine. */
  rebase(theirs: string, mine: string, named: string[], mineFirst: boolean, mirrored?: boolean): { result: string; state: RustDoc };
  write(path: string): Promise<void>;
  parseInput(sheet: string, input: string, salt: string): string;
  formulaText(sheet: string, row: string, col: string): string | null;
}
export interface RustEngine {
  doc(): RustDoc;
  apply(opsJson: string): string;
  cells(sheet: string): string;
  value(sheet: string, row: string, col: string): string;
  spillArea(sheet: string, row: string, col: string): string | null;
  spillNeeds(sheet: string, row: string, col: string): number[] | null;
  takeChanged(): string[] | null;
  saved(sheet: string): string;
  rule(text: string, id?: string, type?: string): string;
  graph(sheet: string, row: string, col: string): string | null;
  readonly evaluations: number;
  plainArrays(): void;
}
export interface RustProject {
  doc(): RustDoc;
  apply(opsJson: string): string;
  issues(): string;
  /** How many errors, and how many warnings. */
  count(): number[];
  projection(): string;
  references(id: string, type?: string): string;
  /** The project as it is now, validated: to read from while this one changes. */
  version(): RustVersion;
}
/** What a test reads of a project. */
export type RustReadable = Pick<RustProject, "doc" | "issues" | "projection" | "references" | "version">;
/** A project changed by patches: what Sapwood does. */
export interface RustWriter extends RustReadable {
  /** A change by name (rust/core/src/project/write/calls.rs says which there are), its arguments a JSON object: what it gives as JSON, or why not, with nothing changed. */
  call(name: string, args: string): string | Refusal;
  /** `call`, off Node's thread, as UTF-8: ask nothing else of it meanwhile. */
  ask(name: string, args: string): Promise<Uint8Array | Refusal>;
  /** Ops as they are, not a change to undo: their inverse. */
  apply(opsJson: string): string;
  setSalt(salt: string): void;
  /** Forget the changes made: they can't be undone here. */
  forget(): void;
}
/** Why a read gave nothing: an ApiError's. */
export interface Refusal {
  code: string;
  message: string;
}
export interface RustVersion {
  /** A read's answer as JSON (rust/core/src/project/reads.rs says which there are), its arguments a JSON object. */
  read(name: string, args: string): string | Refusal;
  /** `read`, off Node's thread, as UTF-8. */
  ask(name: string, args: string): Promise<Uint8Array | Refusal>;
  export(opts: string): Promise<Exported | Refusal>;
  count(): number[];
}
export interface Exported {
  /** `[{path, bytes, sha256}]` as JSON. */
  files(): string;
  /** How many parts each file's text is in. */
  parts(): number[];
  /** A part of a file's text, as UTF-8; null past the last. */
  part(file: number, part: number): Uint8Array | null;
}
/** A project that moves on with its branch's commits, off Node's thread, each step giving a version to read. Once a step fails, so do the rest. */
export interface RustHead {
  /** Some more of its document's lines: a few at a time, as copying them holds up this thread. */
  add(lines: string[]): void;
  /** Read the document whose lines were given. */
  open(): Promise<RustVersion>;
  apply(ops: string[]): Promise<RustVersion>;
}
export interface RustCore {
  Head: new () => RustHead;
  Project: new (doc: RustDoc) => RustProject;
  Writer: new (doc: RustDoc, salt?: string) => RustWriter;
  Engine: new (doc: RustDoc, saved?: string) => RustEngine;
  functionNames(): string[];
  Doc: {
    fromLines(lines: string[]): RustDoc;
    read(path: string): Promise<RustDoc>;
    /** `read`, on this thread. */
    readSync(path: string): RustDoc;
    /** A new project's document from its definition, both parsed (core's loadProject). */
    load(schemaJson: string, defJson: string): RustDoc;
  };
  /** A new project's document in the rows form, given lines in order (core's docFromRowLines). */
  RowsLoader: new (schemaJson: string) => { lines(lines: string[]): void; finish(): RustDoc };
  moveFormula(input: string, rows: number, cols: number): string;
  formulaR1C1(input: string, row: number, col: number): string | null;
}

/**
 * A change that takes a translator's file, as the Rust core takes one: by its lines, or why it
 * doesn't read (`unread`), as reading CSV and XLIFF stays here.
 */
export function returnedFor({ text, format, ...rest }: { [k: string]: unknown }): { [k: string]: unknown } {
  try {
    return { ...rest, lines: returnedLines(text as string, format as TranslatorFormat | undefined) };
  } catch (e) {
    return { ...rest, unread: (e as Error).message };
  }
}

/** Whether a read was refused: what it gives then says why, as an ApiError would. */
export const isRefusal = (x: object): x is Refusal => "code" in x && "message" in x;
