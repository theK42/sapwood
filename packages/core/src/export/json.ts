// JSON export (DESIGN §10): one file per pack plus a manifest. With locales (§15.5), each
// pack's localized fields go in a file per locale instead, `<pack>.<locale>.json`, in the same
// `types → id → fields` shape, each text already resolved through the locale's fallbacks.
//
// With dimensions other than locale (§15.7), each pack is written for each variant (variants.ts),
// its overrides applied and only the entities that exist there: files named by their content's
// hash under packs/, so variants that see the same pack share its file, and a manifest for
// each variant under variants/ naming its files.
//
// Deterministic: the same project state gives byte-identical files. Types and entity
// IDs are sorted, fields follow schema order, and nothing depends on the clock (the
// caller supplies `exportedAt`). Only active entities and computed values are exported;
// scratch never is. Blank optional fields are omitted, and blank fields with a default
// export the default.

import { type Validation } from "../project/validate.ts";

import { Sha256 } from "./sha256.ts";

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

/** An exported file from its text in parts, as if joined. */
export function exportFileOf(path: string, parts: string[]): ExportFile {
  return fileOf(path, parts);
}

/** A file's whole text: for files known to be small (tests, the manifest). */
export const exportText = (f: ExportFile): string => f.parts.join("");

/** An exported file from its text in parts. */
export const fileOfParts = (path: string, parts: string[]): ExportFile => fileOf(path, parts);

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
