// For Node only (`@thek42/sapwood-core/node`; the web app never imports it): files read and
// written a line at a time, so a file too large to be one string (V8 caps strings at about
// 512 MB) can still be read and written (DESIGN §12.4). And export plugins' code found and
// loaded (§10.4), and the Rust core's.

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ExportPluginError, transformOf, type TransformLoader } from "./export/plugins.ts";
import { isRowsHeaderLine } from "./project/load.ts";
import type { RustCore, RustDoc } from "./rust.ts";
import { rustProjectDoc, rustRowsDoc } from "./api/served.ts";

export * from "./rust.ts";

const CHUNK = 1 << 20;

/**
 * A file's lines, without their line endings, read a few megabytes at a time. Line ends are
 * found in the bytes (a newline byte is never part of a longer UTF-8 character), and each line
 * is decoded on its own, so every line is a flat string of its own: slices of a larger decoded
 * string are slower for JSON.parse to read, and keep the larger string alive.
 */
export function* readLinesSync(file: string): Generator<string> {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(READ);
    /** Bytes of a line not yet ended, from earlier reads. */
    let carry: Buffer[] = [];
    let first = true;
    const decode = (b: Buffer, from: number, to: number): string => {
      if (to > from && b[to - 1] === 0x0d) to--; // CRLF
      let s = b.toString("utf8", from, to);
      if (first) {
        if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // a byte order mark
        first = false;
      }
      return s;
    };
    for (;;) {
      const n = readSync(fd, buf, 0, READ, null);
      if (n <= 0) break;
      let start = 0;
      for (let i = buf.indexOf(0x0a, 0); i >= 0 && i < n; i = buf.indexOf(0x0a, start)) {
        if (carry.length) {
          const whole = Buffer.concat([...carry, buf.subarray(start, i)]);
          carry = [];
          yield decode(whole, 0, whole.length);
        } else yield decode(buf, start, i);
        start = i + 1;
      }
      if (start < n) carry.push(Buffer.from(buf.subarray(start, n))); // a copy: the buffer is read into again
    }
    if (carry.length) {
      const whole = Buffer.concat(carry);
      if (whole.length) yield decode(whole, 0, whole.length);
    }
  } finally {
    closeSync(fd);
  }
}

/** How much is read at a time. */
const READ = 4 << 20;

/** Whether an error is one Windows gives a rename over a file something else has open for a moment. */
const busy = (e: unknown) => ["EPERM", "EBUSY", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "");

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Lines, each followed by a newline, gathered into parts of about a megabyte. */
function* withNewlines(lines: Iterable<string>): Generator<string> {
  let batch: string[] = [];
  let size = 0;
  for (const line of lines) {
    batch.push(line, "\n");
    size += line.length + 1;
    if (size >= CHUNK) {
      yield batch.join("");
      batch = [];
      size = 0;
    }
  }
  if (batch.length) yield batch.join("");
}

/** Write lines to a file, each followed by a newline, replacing it in one step (writeTextSync). */
export function writeLinesSync(file: string, lines: Iterable<string>): void {
  writeTextSync(file, withNewlines(lines));
}

/**
 * Write text, in parts, to a file, replacing it in one step: written to a temporary file, then
 * renamed over it, so an interrupted save leaves the old file whole. A rename Windows refuses for
 * a moment (a virus scanner, the search indexer) is tried again for up to about two seconds.
 */
export function writeTextSync(file: string, parts: Iterable<string>): void {
  const tmp = `${file}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    for (const part of parts) writeSync(fd, part);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  replaceWith(tmp, file);
}

/** A document of the Rust core's, written to a file in lines, replacing it in one step as writeTextSync does. */
export function writeRustDocSync(file: string, doc: RustDoc): void {
  const tmp = `${file}.tmp`;
  try {
    doc.writeSync(tmp);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  replaceWith(tmp, file);
}

/** A file renamed over another: tried again for up to about two seconds while Windows refuses it for a moment. */
function replaceWith(tmp: string, file: string): void {
  for (let wait = 10; ; wait *= 2) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (!busy(e) || wait > 1000) {
        rmSync(tmp, { force: true });
        throw e;
      }
      pause(wait);
    }
  }
}

/**
 * The document of a project definition file, as `init --from` reads it, by the Rust core: the
 * rows form (docFromRowLines), read a line at a time, or project.yaml, read whole. A schema with
 * problems is refused.
 */
export function rustDefinitionFileDoc(core: RustCore, schemaYaml: string, file: string): RustDoc {
  if (isRowsFile(file)) return rustRowsDoc(core, schemaYaml, readLinesSync(file), { checked: true });
  return rustProjectDoc(core, schemaYaml, readFileSync(file, "utf8"), { checked: true });
}

function isRowsFile(file: string): boolean {
  const lines = readLinesSync(file);
  const first = lines.next();
  lines.return(undefined); // closes the file
  return !first.done && isRowsHeaderLine(first.value);
}

/**
 * Export plugins' code (§10.4), found from a folder: a path in the schema (`./export/arrays.ts`)
 * is from there, and a package (`@game/sapwood-arrays`) is resolved as a module there would
 * resolve it (its node_modules, then its parents'). TypeScript runs as Node runs it (type
 * stripping), so a package under node_modules is JavaScript. Each module is loaded once.
 *
 * `confined` (a server's plugins folder): paths and packages must be inside the folder, so a
 * schema can't name other code on the machine.
 */
export function transformLoader(dir: string, opts: { confined?: boolean } = {}): TransformLoader {
  const root = resolve(dir);
  const req = createRequire(join(root, "noop.js"));
  const inside = (p: string) => {
    const r = relative(realpathSync(root), realpathSync(p));
    return r !== "" && !r.startsWith("..") && !isAbsolute(r);
  };
  const cache = new Map<string, Promise<unknown>>();
  return async (def) => {
    const spec = def.transform;
    let file: string;
    if (spec.startsWith("./") || spec.startsWith("../") || isAbsolute(spec)) {
      if (opts.confined && isAbsolute(spec)) throw new ExportPluginError(def.name, `${spec}: name a package, or a path inside this server's plugins folder`);
      file = resolve(root, spec);
    } else
      try {
        file = req.resolve(spec);
      } catch {
        throw new ExportPluginError(def.name, `${spec} isn't installed in ${root}`);
      }
    try {
      if (opts.confined && !inside(file)) throw new ExportPluginError(def.name, `${spec} is outside this server's plugins folder`);
    } catch (e) {
      if (e instanceof ExportPluginError) throw e;
      throw new ExportPluginError(def.name, `${spec} isn't there (${file})`);
    }
    const url = pathToFileURL(file).href;
    let mod = cache.get(url);
    if (!mod) cache.set(url, (mod = import(url)));
    try {
      return transformOf(await mod, def);
    } catch (e) {
      cache.delete(url);
      if (e instanceof ExportPluginError) throw e;
      throw new ExportPluginError(def.name, `${spec} couldn't be loaded: ${(e as Error).message}`);
    }
  };
}

/**
 * The npm package holding the Rust core's Node binding for a platform (docs/rust-core.md,
 * shipping): `@thek42/sapwood-linux-x64-gnu` and the like, one of @thek42/sapwood's optional
 * dependencies, of which npm installs the one for the machine it's on. Linux's are for glibc;
 * there's none yet for musl (Alpine).
 */
export function nativePackage(platform: string = process.platform, arch: string = process.arch, musl = isMusl()): string {
  return `@thek42/sapwood-${platform}-${arch}${platform === "linux" ? (musl ? "-musl" : "-gnu") : ""}`;
}
function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return !header?.glibcVersionRuntime;
}

/**
 * Where the Rust core is, in the order looked for: beside a bundle (from it or its chunks), where
 * `npm run rust` builds it in a checkout, and in the platform's package, as installed with
 * @thek42/sapwood.
 */
function builtCore(): string | undefined {
  const beside = [join(import.meta.dirname, "sapwood.node"), join(import.meta.dirname, "../sapwood.node"), join(import.meta.dirname, "../../../rust/sapwood.node")];
  const found = beside.find((f) => existsSync(f));
  if (found) return found;
  try {
    return createRequire(import.meta.url).resolve(`${nativePackage()}/sapwood.node`);
  } catch {
    return undefined;
  }
}

/** Why there's no Rust core, and what to do: in a checkout, build it; installed, its platform's package is missing. */
export function noRustCore(): string {
  if (existsSync(join(import.meta.dirname, "../../../rust/Cargo.toml"))) return "The Rust core isn't built: npm run rust in the Sapwood folder";
  return `The Rust core for this platform (${nativePackage()}) isn't installed. npm installs it with @thek42/sapwood on Windows, macOS and Linux (glibc), x64 and ARM; if it was left out, reinstall without --omit=optional`;
}

/** The Rust core from a file (by default, where it's installed or built), or null if there's none. */
export function loadRustCore(path = builtCore()): RustCore | null {
  if (path === undefined) return null;
  const had = loaded.get(path);
  if (had) return had;
  if (!existsSync(path)) return null;
  const m = { exports: {} as RustCore };
  process.dlopen(m, path);
  loaded.set(path, m.exports);
  return m.exports;
}
/** Each file loaded once: its documents are of its own classes, which others' don't take. */
const loaded = new Map<string, RustCore>();
export * from "./api/served.ts";
