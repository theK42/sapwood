// The Rust core as WebAssembly (rust/wasm/src/lib.rs, docs/rust-core.md step 6), for the web
// app: the Node binding's classes over it, so RustSapwood runs on it as on the server. What a
// browser has no use for (files, threads, a head that moves on) isn't here, and says so.
//
// The module is one thread's: each call runs to the end before the next. It holds documents,
// writers and versions by number; they're let go when this side's objects are collected.

import type { Exported, Refusal, RustCore, RustDoc, RustVersion, RustWriter } from "./rust.ts";

export { RustSapwood, rustProjectDoc, type Served } from "./api/served.ts";
export type { RustCore, RustDoc } from "./rust.ts";

// What of WebAssembly's API this uses: core is compiled without the browser's types.
type BufferSource = ArrayBuffer | ArrayBufferView;
interface Instance {
  readonly exports: unknown;
}
declare const WebAssembly: {
  Module: new (bytes: BufferSource) => object;
  Instance: new (module: object, imports: object) => Instance;
  instantiate(bytes: BufferSource, imports: object): Promise<{ instance: Instance }>;
  instantiateStreaming(source: Response | Promise<Response>, imports: object): Promise<{ instance: Instance }>;
};

interface Exports {
  memory: { readonly buffer: ArrayBuffer };
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  out_ptr(): number;
  out_len(): number;
  let_go(h: number): void;
  run(op: number, opN: number, h: number, a: number, aN: number, b: number, bN: number): number;
}

const DONE = 0;
const REFUSED = 1;

/** The core failed partway through a call (a fault in it, or out of memory): it can't go on, and the page must be loaded again. */
export class WasmCoreFailed extends Error {}

class Module {
  private readonly x: Exports;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();
  private failed: unknown = null;
  /** What's held for objects here, let go once they're collected. */
  readonly held = new FinalizationRegistry<number>((h) => {
    if (!this.failed) this.x.let_go(h);
  });

  constructor(x: Exports) {
    this.x = x;
  }

  private put(s: string): [number, number] {
    if (s === "") return [0, 0];
    const bytes = this.enc.encode(s);
    const p = this.x.alloc(bytes.length);
    new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
    return [p, bytes.length];
  }

  /** What `op` gave, or its refusal; an error it threw is thrown. */
  run(op: string, h = 0, a = "", b = ""): string | Refusal {
    if (this.failed) throw new WasmCoreFailed(`The core failed before, and can't go on: load the page again (${String(this.failed)})`);
    const args = [this.put(op), this.put(a), this.put(b)] as const;
    let code: number;
    try {
      code = this.x.run(args[0][0], args[0][1], h, args[1][0], args[1][1], args[2][0], args[2][1]);
    } catch (e) {
      // A trap: its state is part way through a change.
      this.failed = e;
      throw new WasmCoreFailed(`The core failed: load the page again (${String(e)})`);
    } finally {
      for (const [p, n] of args) if (n) this.x.dealloc(p, n);
    }
    const out = this.dec.decode(new Uint8Array(this.x.memory.buffer, this.x.out_ptr(), this.x.out_len()));
    if (code === DONE) return out;
    if (code === REFUSED) return JSON.parse(out) as Refusal;
    throw new Error(out);
  }

  /** `run`, where a refusal is an error. */
  text(op: string, h = 0, a = "", b = ""): string {
    const r = this.run(op, h, a, b);
    if (typeof r !== "string") throw Object.assign(new Error(r.message), { code: r.code === "op" ? "OpError" : r.code });
    return r;
  }

  /** Something held, let go when `o` is. */
  own<T extends object>(o: T, h: number): T {
    this.held.register(o, h);
    return o;
  }
}

const absent = (what: string) => (): never => {
  throw new Error(`${what} isn't in the browser's core`);
};

class WasmDoc implements RustDoc {
  readonly m: Module;
  readonly h: number;
  constructor(m: Module, h: number) {
    this.m = m;
    this.h = h;
    m.own(this, h);
  }
  static of(m: Module, h: string): WasmDoc {
    return new WasmDoc(m, Number(h));
  }
  lines(): string[] {
    return this.m.text("docLines", this.h).split("\n");
  }
  json(): string {
    return this.m.text("docJson", this.h);
  }
  header(): string {
    return this.m.text("docHeader", this.h);
  }
  schema(): string {
    return this.m.text("docSchema", this.h);
  }
  diff(to: RustDoc, opsJson?: string | null, limit?: number): string {
    if (limit !== undefined) throw new Error("A diff's limit isn't in the browser's core");
    return this.m.text("docDiff", this.h, String((to as WasmDoc).h), opsJson ?? "");
  }
  fork = absent("fork");
  apply = absent("A document's apply");
  writeSync = absent("Writing files");
  write = absent("Writing files");
  applyIndexed = absent("applyIndexed");
  entityTouches = absent("entityTouches");
  cellTouches = absent("cellTouches");
  sheets = absent("sheets");
  sheetLines = absent("sheetLines");
  shares = absent("shares");
  experiments = absent("experiments");
  same = absent("same");
  reconcile = absent("reconcile");
  rebase = absent("rebase");
  parseInput = absent("parseInput");
  formulaText = absent("formulaText");
}

class WasmVersion implements RustVersion {
  private readonly m: Module;
  private readonly h: number;
  private readonly enc = new TextEncoder();
  constructor(m: Module, h: number) {
    this.m = m;
    this.h = h;
    m.own(this, h);
  }
  read(name: string, args: string): string | Refusal {
    return this.m.run("versionRead", this.h, name, args);
  }
  ask(name: string, args: string): Promise<Uint8Array | Refusal> {
    try {
      const r = this.read(name, args);
      return Promise.resolve(typeof r === "string" ? this.enc.encode(r) : r);
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }
  count(): number[] {
    return JSON.parse(this.m.text("versionCount", this.h)) as number[];
  }
  export(opts: string): Promise<Exported | Refusal> {
    try {
      const r = this.m.run("versionExport", this.h, opts);
      if (typeof r !== "string") return Promise.resolve(r);
      const files = JSON.parse(r) as { path: string; bytes: number; sha256: string; parts: string[] }[];
      const enc = new TextEncoder();
      return Promise.resolve({
        files: () => JSON.stringify(files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))),
        parts: () => files.map((f) => f.parts.length),
        part: (file, part) => {
          const t = files[file]?.parts[part];
          return t === undefined ? null : enc.encode(t);
        },
      });
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }
}

class WasmWriter implements RustWriter {
  private readonly m: Module;
  private readonly h: number;
  constructor(m: Module, doc: RustDoc, salt = "") {
    this.m = m;
    this.h = Number(m.text("writerNew", (doc as WasmDoc).h, salt));
    m.own(this, this.h);
  }
  doc(): RustDoc {
    return WasmDoc.of(this.m, this.m.text("writerDoc", this.h));
  }
  version(): RustVersion {
    return new WasmVersion(this.m, Number(this.m.text("writerVersion", this.h)));
  }
  setSalt(salt: string): void {
    this.m.text("writerSetSalt", this.h, salt);
  }
  apply(opsJson: string): string {
    return this.m.text("writerApply", this.h, opsJson);
  }
  call(name: string, args: string): string | Refusal {
    return this.m.run("writerCall", this.h, name, args);
  }
  ask(name: string, args: string): Promise<Uint8Array | Refusal> {
    try {
      const r = this.call(name, args);
      return Promise.resolve(typeof r === "string" ? new TextEncoder().encode(r) : r);
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }
  forget(): void {
    this.m.text("writerForget", this.h);
  }
  issues(): string {
    return this.m.text("writerIssues", this.h);
  }
  projection(): string {
    return this.m.text("writerProjection", this.h);
  }
  references(id: string, type?: string): string {
    return this.m.text("writerReferences", this.h, id, type ?? "");
  }
}

/** The Rust core as WebAssembly: a document can come as JSON too (core's DocJson), as the server sends it. */
export type WasmCore = RustCore & { Doc: RustCore["Doc"] & { fromJson(json: string): RustDoc } };

/**
 * The Rust core from its WebAssembly (rust/sapwood.wasm, `npm run rust`): what of the Node
 * binding's RustCore a browser uses, the rest throwing if asked.
 */
export async function wasmCore(source: BufferSource | Response | Promise<Response>): Promise<WasmCore> {
  const { instance } =
    source instanceof Response || source instanceof Promise
      ? await WebAssembly.instantiateStreaming(source, {})
      : await WebAssembly.instantiate(source, {});
  return coreOf(instance);
}

/** `wasmCore`, at once: for tests in Node, which may make a large module on its own thread. */
export function wasmCoreSync(bytes: BufferSource): WasmCore {
  return coreOf(new WebAssembly.Instance(new WebAssembly.Module(bytes), {}));
}

function coreOf(instance: Instance): WasmCore {
  const m = new Module(instance.exports as unknown as Exports);
  const doc = (op: string, a = "", b = "") => WasmDoc.of(m, m.text(op, 0, a, b));
  const rowCol = (n: number, k: number) => `${n},${k}`;
  return {
    Writer: class {
      constructor(d: RustDoc, salt?: string) {
        return new WasmWriter(m, d, salt);
      }
    } as unknown as RustCore["Writer"],
    Doc: {
      fromLines: (lines: string[]) => doc("docFromLines", lines.join("\n")),
      fromJson: (json: string) => doc("docFromJson", json),
      load: (schemaJson: string, defJson: string) => doc("docLoad", schemaJson, defJson),
      read: absent("Reading files"),
      readSync: absent("Reading files"),
    },
    functionNames: () => JSON.parse(m.text("functionNames")) as string[],
    moveFormula: (input: string, rows: number, cols: number) => m.text("moveFormula", 0, input, rowCol(rows, cols)),
    formulaR1C1: (input: string, row: number, col: number) => JSON.parse(m.text("formulaR1C1", 0, input, rowCol(row, col))) as string | null,
    Head: absent("A head") as unknown as RustCore["Head"],
    Project: absent("Project") as unknown as RustCore["Project"],
    Engine: absent("Engine") as unknown as RustCore["Engine"],
    RowsLoader: absent("The rows form") as unknown as RustCore["RowsLoader"],
  };
}
