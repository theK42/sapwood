// The Rust core's Node binding (rust/node/src/lib.rs, docs/rust-core.md): its shape. node.ts loads it.

/** rust/node/src/lib.rs */
export interface RustDoc {
  lines(): string[];
  json(): string;
  fork(): RustDoc;
  apply(opsJson: string): string;
  same(other: RustDoc): boolean;
  reconcile(to: RustDoc): string | null;
  rebase(theirs: string, mine: string, mineWins: string[], mineFirst: boolean): { result: string; state: RustDoc };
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
  Engine: new (doc: RustDoc, saved?: string) => RustEngine;
  functionNames(): string[];
  Doc: { fromLines(lines: string[]): RustDoc; read(path: string): Promise<RustDoc> };
  moveFormula(input: string, rows: number, cols: number): string;
  formulaR1C1(input: string, row: number, col: number): string | null;
}

/** Whether a read was refused: what it gives then says why, as an ApiError would. */
export const isRefusal = (x: object): x is Refusal => "code" in x && "message" in x;
