// A project kept in a local file, `sapwood.json`: the document in lines (core's doclines.ts),
// read and written a line at a time so a large project never becomes one string (DESIGN §12.4).
// Files from before (version 1: the whole document as one JSON value) are read too, and are
// written in lines when next saved. Without a server this is where the CLI reads and writes;
// each command loads the file, and a command that changes the project saves it again.

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { docFromAnyLines, docLines, Sapwood, type Doc } from "@thek42/sapwood-core";
import { loadRustCore, readLinesSync, RustSapwood, writeLinesSync, writeRustDocSync, type RustCore, type Served } from "@thek42/sapwood-core/node";
import { UsageError } from "./values.ts";

export const PROJECT_FILE = "sapwood.json";

/** The project file: `--project` (a file, or a folder holding one), else the nearest one at or above `cwd`. */
export function findProject(cwd: string, explicit?: string): string {
  if (explicit !== undefined) {
    const p = resolve(cwd, explicit);
    const file = existsSync(p) && statSync(p).isDirectory() ? join(p, PROJECT_FILE) : p;
    if (!existsSync(file)) throw new UsageError(`No project at ${file}`);
    return file;
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, PROJECT_FILE);
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) throw new UsageError(`No ${PROJECT_FILE} here or in any folder above: run sapwood init, or pass --project`);
  }
}

/**
 * The core projects are held by: the Rust core (docs/rust-core.md), unless it isn't built here,
 * or $SAPWOOD_CORE is typescript.
 */
export const rustCore: RustCore | null = process.env.SAPWOOD_CORE === "typescript" ? null : loadRustCore();

export function loadProjectFile(file: string): Served {
  try {
    if (rustCore) return new RustSapwood(rustCore, rustCore.Doc.readSync(file));
    const doc: Doc = docFromAnyLines(readLinesSync(file));
    return Sapwood.fromDoc(doc);
  } catch (e) {
    throw new UsageError(`Can't read ${file}: ${(e as Error).message}`);
  }
}

/** Save, replacing the file in one step so an interrupted save leaves the old one whole. */
export function saveProjectFile(file: string, s: Served): void {
  if (s instanceof RustSapwood) writeRustDocSync(file, s.state);
  else writeLinesSync(file, docLines(s.doc));
}
