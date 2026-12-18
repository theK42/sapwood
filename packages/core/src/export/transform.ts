// Export plugins (DESIGN §10.4) run over an export as Sapwood writes it without them: each pack's
// file is read back, transformed by the schema's plugins in order, and the files, their hashes
// and the manifests written again, as they'd have been written had the plugins run first. The
// core that made the export (TypeScript, or Rust, which can't run JavaScript) needs to give only
// its packs and where each entity's row is.

import type { ExportDef, Schema } from "../schema/model.ts";
import { exportsOf } from "../schema/model.ts";
import { fileOfParts, prettyParts, type ExportFile, type JsonOut } from "./json.ts";
import { deepFreeze, ExportPluginError, notJson, type ExportTransform, type JsonMap, type RowAt, type TransformLoader } from "./plugins.ts";

/** A pack, by its ID; its parent's ID, null for the root. */
export interface ExportPack {
  id: string;
  name: string;
  parent: string | null;
}

/** Where each exported entity's row is, by pack name (core's rowIndex; the Rust core's exportRows read). */
export type ExportRows = { [pack: string]: { rows: { [type: string]: { [id: string]: RowAt } }; arrays: { [type: string]: RowAt[] } } };

/** The characters of a hash a file under packs/ is named by. */
const HASHED = 16;

/** One exported file before it's written again: a pack's own, or one of its locale files. */
interface PackDoc {
  pack: ExportPack;
  locale: string | null;
  doc: JsonMap;
}
interface PackFiles {
  own: PackDoc;
  locales: PackDoc[];
}
type Listed = { name: string; parent: string | null; file: string; sha256: string; locales?: { [l: string]: { file: string; sha256: string } } };
type Delta = { file: string; sha256: string; archived?: boolean };
type Deltas = { [experiment: string]: { [arm: string]: Delta } };

const text = (f: ExportFile): string => f.parts.join("");

/**
 * An export written without plugins (`skipPlugins`), with the schema's plugins run over it: the
 * files they'd have given. Without plugins, the files as they are.
 */
export async function transformExport(files: readonly ExportFile[], packs: readonly ExportPack[], rows: ExportRows, schema: Schema, load: TransformLoader): Promise<ExportFile[]> {
  const defs = exportsOf(schema);
  if (!defs.length) return [...files];
  const loaded: { def: ExportDef; t: ExportTransform }[] = [];
  for (const def of defs) {
    try {
      loaded.push({ def, t: await load(def) });
    } catch (e) {
      throw e instanceof ExportPluginError ? e : new ExportPluginError(def.name, `couldn't be loaded: ${(e as Error).message}`);
    }
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  const manifest = JSON.parse(text(files[0]!)) as { [k: string]: JsonOut };
  const variants = manifest.variants as { name: string; file: string }[] | undefined;
  const vms = variants?.map((x) => JSON.parse(text(byPath.get(x.file)!)) as { [k: string]: JsonOut }) ?? null;
  const lists = (vms ? vms.map((vm) => vm.packs) : [manifest.packs]) as Listed[][];

  const packByName = new Map(packs.map((p) => [p.name, p]));
  const packById = new Map(packs.map((p) => [p.id, p]));
  const chain = (p: ExportPack): ExportPack[] => {
    const out: ExportPack[] = [];
    for (let q = p.parent; q !== null; q = packById.get(q)!.parent) out.push(packById.get(q)!);
    return out;
  };
  // Each file once, as Sapwood wrote it: files the same for several variants are one.
  const docs = new Map<string, PackDoc>();
  const docAt = (path: string, pack: ExportPack, locale: string | null): PackDoc =>
    docs.get(path) ?? docs.set(path, { pack, locale, doc: JSON.parse(text(byPath.get(path)!)) as JsonMap }).get(path)!;
  const raws: PackFiles[][] = lists.map((list) =>
    list.map((l) => {
      const pack = packByName.get(l.name)!;
      return { own: docAt(l.file, pack, null), locales: Object.entries(l.locales ?? {}).map(([loc, f]) => docAt(f.file, pack, loc)) };
    }),
  );

  // As Sapwood wrote them, read-only: what ancestors are read as.
  const raw = new Map<PackDoc, JsonMap>();
  const rawOf = (d: PackDoc): JsonMap => raw.get(d) ?? raw.set(d, deepFreeze(structuredClone(d.doc))).get(d)!;
  const ids = new Map<PackDoc, number>();
  const idOf = (d: PackDoc) => ids.get(d) ?? ids.set(d, ids.size).get(d)!;
  const frozen = deepFreeze(structuredClone(schema));
  const rowsFor = new Map<ExportPack, { rows: ExportRows[string]["rows"]; arrays: ExportRows[string]["arrays"] }>();
  const rowsAt = (pack: ExportPack) => {
    let r = rowsFor.get(pack);
    if (r) return r;
    const all: ExportRows[string]["rows"] = {};
    for (const p of [pack, ...chain(pack)]) for (const [type, of] of Object.entries(rows[p.name]?.rows ?? {})) Object.assign((all[type] ??= {}), of);
    rowsFor.set(pack, (r = { rows: deepFreeze(all), arrays: deepFreeze(rows[pack.name]?.arrays ?? {}) }));
    return r;
  };
  const name = (d: PackDoc) => `${d.pack.name}${d.locale ? `.${d.locale}` : ""}.json`;
  async function transformDoc(d: PackDoc, anc: PackDoc[]): Promise<PackDoc> {
    const { rows, arrays } = rowsAt(d.pack);
    let file = rawOf(d);
    let first = true;
    for (const { def, t } of loaded) {
      const parent = d.pack.parent === null ? null : packById.get(d.pack.parent)!.name;
      const input = { pack: d.pack.name, parent, locale: d.locale, file: first ? structuredClone(file) : file, ancestors: anc.map((a) => ({ pack: a.pack.name, file: rawOf(a) })), rows, arrays, schema: frozen, options: (def.options ?? {}) as JsonMap };
      first = false;
      let out: unknown;
      try {
        out = await t.transform(input);
      } catch (e) {
        throw new ExportPluginError(def.name, `failed on ${name(d)}: ${(e as Error)?.message ?? String(e)}`);
      }
      if (out === null || typeof out !== "object" || Array.isArray(out))
        throw new ExportPluginError(def.name, `returned ${Array.isArray(out) ? "a list" : String(out)} for ${name(d)}: return the file, a JSON map`);
      const why = notJson(out);
      if (why) throw new ExportPluginError(def.name, `returned what isn't JSON for ${name(d)}: ${why}`);
      file = out as JsonMap;
    }
    return { ...d, doc: file };
  }
  // Each file is transformed once for each set of ancestors' files it's seen with.
  const done = new Map<string, PackDoc>();
  const out: PackFiles[][] = [];
  for (const packsAt of raws) {
    const byPack = new Map(packsAt.map((p) => [p.own.pack, p]));
    const now: PackFiles[] = [];
    for (const p of packsAt) {
      const up = chain(p.own.pack);
      const one = async (d: PackDoc, li: number): Promise<PackDoc> => {
        const anc = up.map((q) => (li < 0 ? byPack.get(q)!.own : byPack.get(q)!.locales[li]!));
        const key = [d, ...anc].map(idOf).join(",");
        const hit = done.get(key);
        if (hit) return hit;
        const r = await transformDoc(d, anc);
        done.set(key, r);
        return r;
      };
      now.push({ own: await one(p.own, -1), locales: await Promise.all(p.locales.map((d, li) => one(d, li))) });
    }
    out.push(now);
  }

  // Written again, as the export writes them (core's writeExport).
  const written: ExportFile[] = [];
  const paths = new Set<string>();
  const done2 = new Map<PackDoc, ExportFile>();
  const push = (f: ExportFile) => {
    if (!paths.has(f.path)) (paths.add(f.path), written.push(f));
  };
  const write = (d: PackDoc): ExportFile => {
    let f = done2.get(d);
    if (f) return f;
    const tail = d.locale === null ? "" : `.${d.locale}`;
    if (!variants) f = fileOfParts(`${d.pack.name}${tail}.json`, prettyParts(d.doc as JsonOut));
    else {
      const h = fileOfParts("", prettyParts(d.doc as JsonOut));
      f = { ...h, path: `packs/${d.pack.name}${tail}.${h.sha256.slice(0, HASHED)}.json` };
    }
    done2.set(d, f);
    push(f);
    return f;
  };
  const list = (packsAt: readonly PackFiles[], was: readonly Listed[]): Listed[] =>
    packsAt.map((p, k) => {
      const f = write(p.own);
      const l: Listed = { name: was[k]!.name, parent: was[k]!.parent, file: f.path, sha256: f.sha256 };
      if (was[k]!.locales) {
        l.locales = {};
        for (const d of p.locales) {
          const lf = write(d);
          l.locales[d.locale!] = { file: lf.path, sha256: lf.sha256 };
        }
      }
      return l;
    });
  // Experiments' deltas aren't transformed: the same files, in the same places.
  const deltas = (m: JsonOut | undefined) => {
    for (const arms of Object.values((m ?? {}) as Deltas)) for (const d of Object.values(arms)) push(byPath.get(d.file)!);
  };
  /** The manifest with the plugins that ran, where the export says them: after locales. */
  const withPlugins = (m: { [k: string]: JsonOut }, rest: { [k: string]: JsonOut }): { [k: string]: JsonOut } => {
    const res: { [k: string]: JsonOut } = {};
    for (const [k, v] of Object.entries(m)) {
      if ((k === "packs" || k === "dimensions") && !("plugins" in res)) res.plugins = loaded.map((x) => x.def.name);
      res[k] = k in rest ? rest[k]! : v;
    }
    return res;
  };
  if (!variants) {
    const packsList = list(out[0]!, lists[0]!);
    deltas(manifest.experiments);
    written.unshift(fileOfParts("manifest.json", [JSON.stringify(withPlugins(manifest, { packs: packsList }), null, 2) + "\n"]));
    return written;
  }
  const manifests: ExportFile[] = [];
  const listed = variants.map((x, at) => {
    const vm = vms![at]!;
    const packsList = list(out[at]!, lists[at]!);
    deltas(vm.experiments);
    const res: { [k: string]: JsonOut } = {};
    for (const [k, v] of Object.entries(vm)) res[k] = k === "packs" ? packsList : v;
    const f = fileOfParts(`variants/${x.name}.json`, [JSON.stringify(res, null, 2) + "\n"]);
    manifests.push(f);
    return { ...x, sha256: f.sha256 };
  });
  written.push(...manifests);
  written.unshift(fileOfParts("manifest.json", [JSON.stringify(withPlugins(manifest, { variants: listed }), null, 2) + "\n"]));
  return written;
}
