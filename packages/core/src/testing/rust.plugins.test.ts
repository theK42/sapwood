// Exports that run plugins (DESIGN §10.4), from the Rust core against this one (docs/rust-core.md,
// step 6): the Rust core writes the export without them, and they run here over its files. On
// projects edited at random, with locales, variants and experiments, the same files must come
// of both, or the same refusal. Skipped if the Rust core isn't built (npm run rust).

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RustSapwood } from "../api/served.ts";
import { Sapwood } from "../api/sapwood.ts";
import type { ExportOptions } from "../export/json.ts";
import type { TransformInput, TransformLoader } from "../export/plugins.ts";
import { cloneDoc } from "../ops/doc.ts";
import { Project } from "../project/project.ts";
import { int, pick, type Gen } from "./edits.ts";
import { loadRust, toRust } from "./rust.ts";
import { start } from "./rust.world.ts";
import { genPatch } from "./rust.writes.ts";

const rust = loadRust();
const RUNS = Number(process.env.RUNS ?? 150);

/** Plugins that read everything they're given, and reshape the file by it. */
const load: TransformLoader = async (def) => ({
  transform(x: TransformInput) {
    if (def.options?.["fail"] && x.pack === "dlc") throw new Error("no dlc");
    const counts = Object.fromEntries(Object.entries(x.rows).map(([t, ids]) => [t, Object.values(ids).map((r) => `${r.sheet}:${r.row}:${r.order}`).join(",")]));
    const arrays = Object.fromEntries(Object.entries(x.arrays).map(([t, l]) => [t, l.map((r) => r.order)]));
    const file = def.options?.["flip"] ? Object.fromEntries(Object.entries(x.file).reverse()) : x.file;
    return { ...file, [`$${def.name}`]: { pack: x.pack, parent: x.parent, locale: x.locale, ancestors: x.ancestors.map((a) => `${a.pack}:${Object.keys(a.file).join("|")}`), counts, arrays, options: x.options, types: x.schema.types.length } };
  },
});

const outcome = async (f: () => Promise<{ path: string; sha256: string; text: string }[]>) => {
  try {
    return await f();
  } catch (e) {
    return { refused: (e as Error).constructor.name, message: (e as Error).message };
  }
};

describe.skipIf(!rust)("exports with plugins, by the Rust core", () => {
  it("are the same as this core's", () =>
    fc.assert(
      fc.asyncProperty(fc.gen(), async (g: Gen) => {
        const s = new Sapwood(Project.fromDoc(cloneDoc(start)));
        for (let i = int(g, 8); i > 0; i--)
          try {
            s.apply([genPatch(g, s)]);
          } catch {
            // refused: as good as nothing
          }
        const plugins = Array.from({ length: 1 + int(g, 1) }, (_, i) => ({ id: `x${i + 1}`, name: `p${i + 1}`, transform: "./p.ts", options: { flip: int(g, 1) === 1, ...(int(g, 12) === 0 ? { fail: true } : {}) } }));
        s.project.doc.schema = { ...s.project.doc.schema, export: plugins };
        const t = Sapwood.fromDoc(cloneDoc(s.project.doc));
        const r = new RustSapwood(rust!, toRust(rust!, t.project.doc));
        const opts: ExportOptions = { allowInvalid: int(g, 3) > 0, ...(int(g, 1) ? { refs: "id" as const } : {}), ...(int(g, 4) === 0 ? { skipPlugins: true } : {}), commit: "c1" };
        const dec = new TextDecoder();
        const here = await outcome(async () => (await t.exportWith(load, opts)).map((f) => ({ path: f.path, sha256: f.sha256, text: f.parts.join("") })));
        const there = await outcome(async () =>
          (await r.exportFiles(opts, load)).map((f) => ({ path: f.path, sha256: f.sha256, text: Array.from({ length: f.parts }, (_, k) => dec.decode(f.part(k), { stream: k < f.parts - 1 })).join("") })),
        );
        expect(there).toEqual(here);
        if (pick(g, [0, 1, 2]) === 0) expect(Array.isArray(here) && here.some((f) => f.text.includes("$p1"))).toBe(Array.isArray(here) && !opts.skipPlugins);
      }),
      { numRuns: RUNS },
    ), 600_000);
});
