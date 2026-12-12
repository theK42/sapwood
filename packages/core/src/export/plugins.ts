// Export plugins (DESIGN §10.4): transforms, named in the schema's `export` section, that
// reshape each exported file. Sapwood still does everything around them: packs, locale
// files, content hashes and the manifest.
//
// Data in, data out: a transform sees JSON and the schema, never Sapwood's internals, so the
// same plugin runs in the CLI and on the server, and can later run in a worker or in a
// process of its own. Its code is loaded by the caller (`TransformLoader`): core does no I/O.

import type { ExportDef, Schema } from "../schema/model.ts";

/** A JSON map, as files are made of. */
export type JsonMap = { [k: string]: unknown };

/** Where an entity's row is, for transforms that keep sheet order (an array per sheet, in row order). */
export interface RowAt {
  /** The sheet's name (unique within its pack). */
  sheet: string;
  /** The row's position on its sheet, 0-based. */
  row: number;
  /** Its place across the whole workbook: sheets in workbook order, then rows. Sorting by it keeps sheet and row order. */
  order: number;
}

/** What a transform is given: one exported file, and what it may read to reshape it. */
export interface TransformInput {
  /** The pack the file is for. */
  pack: string;
  /** Its parent pack; null for the root. */
  parent: string | null;
  /** null for the pack's own file; a locale for its `<pack>.<locale>.json` (§15.5). */
  locale: string | null;
  /** The file as Sapwood wrote it, or as the transform before this one left it. Yours to change. */
  file: JsonMap;
  /**
   * The same file of each ancestor pack, nearest first, as Sapwood wrote it (before any
   * transform), so refs into them can be followed. Read-only (frozen).
   */
  ancestors: { pack: string; file: JsonMap }[];
  /** Where each entity of the pack and its ancestors is: type → ID → its row. Read-only. */
  rows: { [type: string]: { [id: string]: RowAt } };
  /**
   * For each `ids: auto` type (§5.2), whose entities are an array with no IDs: where each
   * element's row is, in the array's order (this pack's file, and each of its locale files).
   */
  arrays: { [type: string]: RowAt[] };
  /** The schema as stored (its YAML's sections, with IDs). Read-only. */
  schema: Schema;
  /** The plugin's options from the schema; {} when it gives none. */
  options: JsonMap;
}

/**
 * A transform plugin: a module whose default export (or `transform` export) is this, or is the
 * function itself. It returns the file reshaped, a JSON map, or a promise of one.
 */
export interface ExportTransform {
  transform(input: TransformInput): JsonMap | Promise<JsonMap>;
}

/** Finds a transform's code: the CLI from the project's folder, a server from its plugins folder. */
export type TransformLoader = (def: ExportDef) => Promise<ExportTransform>;

/** A module, as `import()` gives it, read as a transform: a default or `transform` export, a function or `{ transform }`. */
export function transformOf(mod: unknown, def: ExportDef): ExportTransform {
  const m = mod as { default?: unknown; transform?: unknown } | null;
  for (const x of [m?.default, m?.transform, (m?.default as { transform?: unknown } | undefined)?.transform]) {
    if (typeof x === "function") return { transform: x as ExportTransform["transform"] };
    if (x && typeof x === "object" && typeof (x as ExportTransform).transform === "function") return x as ExportTransform;
  }
  throw new ExportPluginError(def.name, `${def.transform} exports no transform: export a function as default, or as "transform"`);
}

/** An export plugin failed: it couldn't be loaded, it threw, or what it returned isn't JSON. */
export class ExportPluginError extends Error {
  readonly plugin: string;
  constructor(plugin: string, message: string) {
    super(`Export plugin ${plugin}: ${message}`);
    this.plugin = plugin;
  }
}

/** The project's export runs plugins, and this export can't run them (it's synchronous, or has no loader). */
export class ExportNeedsPlugins extends Error {
  readonly plugins: string[];
  constructor(plugins: string[]) {
    super(`This project's export runs plugins (${plugins.join(", ")}): export where they're installed (the CLI in the project's folder, or a server with --plugins), or skip them`);
    this.plugins = plugins;
  }
}

/** Why a value isn't JSON a file can hold, or null if it is: no undefined, functions, NaN, cycles or class instances. */
export function notJson(v: unknown, path = "", seen = new Set<object>()): string | null {
  if (v === null || typeof v === "string" || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : `${path || "the file"} is ${v}, which JSON can't hold`;
  if (typeof v !== "object") return `${path || "the file"} is ${typeof v === "undefined" ? "undefined" : `a ${typeof v}`}, which JSON can't hold`;
  if (seen.has(v)) return `${path || "the file"} holds itself`;
  const proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return `${path || "the file"} is a ${proto?.constructor?.name ?? "class instance"}, not plain JSON`;
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const why = notJson(v[i], `${path}[${i}]`, seen);
        if (why) return why;
      }
    } else
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined) continue; // left out, as JSON.stringify does
        const why = notJson(x, path ? `${path}.${k}` : k, seen);
        if (why) return why;
      }
    return null;
  } finally {
    seen.delete(v);
  }
}

/** Freeze a value and everything in it. */
export function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}
