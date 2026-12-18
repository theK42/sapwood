// New projects built by the Rust core against this one (docs/rust-core.md, step 6): from a
// definition, as project.yaml has it, and from the rows form, the same documents or the same
// refusal. Skipped if the Rust core isn't built (npm run rust).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { docLines } from "../ops/doclines.ts";
import { docFromRowLines, loadProject, type ProjectDef } from "../project/load.ts";
import { parseSchema } from "../schema/yaml.ts";
import { int, pick, type Gen } from "./edits.ts";
import { canonLines, isWasm, loadRust } from "./rust.ts";
import { SCHEMA } from "./rust.world.ts";

const rust = loadRust();
const RUNS = Number(process.env.RUNS ?? 300);
const KRBSG = join(import.meta.dirname, "../../fixtures/krbsg");
const schemaYaml = readFileSync(join(KRBSG, "schema.yaml"), "utf8");
const schemaJson = JSON.stringify(parseSchema(schemaYaml).schema);
/** The other schema: dimensions, a locale, structs, lists, an array type. */
const worldJson = JSON.stringify(parseSchema(SCHEMA).schema);

type Out = { lines: string[] } | { error: string };
const outcome = (f: () => Iterable<string>): Out => {
  try {
    return { lines: canonLines(f()) };
  } catch (e) {
    return { error: said((e as Error).message) };
  }
};
/** A line that isn't JSON is refused by both, at the same line, in words of their own (V8's or serde's). */
const said = (m: string) => (/^Line \d+: /.test(m) && /JSON|token/.test(m) ? `${m.split(":")[0]}: not JSON` : m);
const here = (def: ProjectDef, yaml = schemaYaml) => outcome(() => docLines(loadProject(yaml, def).project.doc));
const there = (def: ProjectDef, json = schemaJson) => outcome(() => rust!.Doc.load(json, JSON.stringify(def)).lines());
const rowsHere = (lines: string[], yaml = schemaYaml) => outcome(() => docLines(docFromRowLines(yaml, lines).doc));
const rowsThere = (lines: string[], json = schemaJson) =>
  outcome(() => {
    const l = new rust!.RowsLoader(json);
    for (let i = 0; i < lines.length; i += 7) l.lines(lines.slice(i, i + 7));
    return l.finish().lines();
  });

/** A project definition at random, over the sample's schema: layouts right and wrong, cells of every kind, formulas naming cells past the end and other sheets. */
function genDef(g: Gen, world: boolean): ProjectDef {
  const fields = world
    ? ["title", "title@fr", "title@de", "power", "power@ios", "power@clientVersion>=1.4", "power@ios clientVersion<2.0", "power@nope", "cost", "cost.amount", "cost.currency", "tags[0]", "tags[1]", "tags", "next", "nope", "", " power ", "cost[0]", "title.x", "power@ios", "n", "item", "first"]
    : ["filename", "shader", "texture", "width", "height", "shapes", "shapes[0]", "shapes[2]", "sprite", "collider", "nope", "", "x.y", "width[0]", "width@fr"];
  const types = world ? ["Weapon", "Ammo", "Drop", "Config", "Nope"] : ["Texture", "Sprite", "CollisionShape", "Enemy", "Nope"];
  const packs = int(g, 2) ? [{ name: "dlc" }, ...(int(g, 1) ? [{ name: "dlc2", parent: "dlc" }] : [])] : [];
  const names = ["A", "B", "C"];
  const cell = (): unknown => {
    switch (int(g, 11)) {
      case 0: return null;
      case 1: return int(g, 1000) - 500;
      case 2: return (int(g, 100000) - 50000) / 7;
      case 3: return int(g, 1) === 1;
      case 4: return pick(g, ["text", "", " spaced ", "TRUE", "1e3", "'quoted"]);
      case 5: return [1, "a", int(g, 1) === 1];
      case 6: return { x: 1, y: "z" };
      case 7: return `=${pick(g, ["A", "B", "C", "D", "Z"])}${1 + int(g, 30)}+1`;
      case 8: return `=${pick(g, names)}!C${1 + int(g, 12)}`;
      case 9: return pick(g, ["=", "=1+", "=SUM(C1:C9)", "=ENTITY(\"x\").hp"]);
      default: return pick(g, types);
    }
  };
  const sheets = Array.from({ length: 1 + int(g, 2) }, (_, i) => {
    const layouts: Record<string, string[]> = {};
    for (let k = int(g, 2); k > 0; k--) layouts[pick(g, types)] = Array.from({ length: int(g, 4) }, () => pick(g, fields));
    const rows = Array.from({ length: int(g, 6) }, () => Array.from({ length: int(g, 7) }, cell));
    const s: ProjectDef["sheets"][number] = { name: names[i]!, rows };
    if (Object.keys(layouts).length && int(g, 3)) s.layouts = layouts;
    if (packs.length && int(g, 1)) s.pack = pick(g, packs).name;
    if (int(g, 6) === 0) s.kind = "scratch";
    return s;
  });
  if (int(g, 15) === 0) sheets.push({ ...sheets[0]! });
  return packs.length ? { packs, sheets } : { sheets };
}

/** A definition in the rows form. */
const rowLines = (d: ProjectDef): string[] => [
  JSON.stringify({ format: "sapwood-rows", ...(d.packs ? { packs: d.packs } : {}) }),
  ...d.sheets.flatMap((s) => [JSON.stringify({ sheet: s.name, ...(s.pack ? { pack: s.pack } : {}), ...(s.kind ? { kind: s.kind } : {}), ...(s.layouts ? { layouts: s.layouts } : {}) }), ...s.rows.map((r) => JSON.stringify(r))]),
];

describe.skipIf(!rust)("new projects, by the Rust core", () => {
  it("the sample", () => {
    const def = parseYaml(readFileSync(join(KRBSG, "project.yaml"), "utf8")) as ProjectDef;
    const want = here(def);
    expect("lines" in want).toBe(true);
    expect(there(def)).toEqual(want);
  });

  it("an empty project, and one with no schema", () => {
    expect(there({ sheets: [] })).toEqual(here({ sheets: [] }));
    expect(there({ sheets: [] }, JSON.stringify(parseSchema("").schema))).toEqual(here({ sheets: [] }, ""));
  });

  it("from definitions at random", () =>
    fc.assert(
      fc.property(fc.gen(), (g) => {
        const world = int(g, 1) === 1;
        const def = genDef(g, world);
        expect(there(def, world ? worldJson : schemaJson), JSON.stringify(def)).toEqual(here(def, world ? SCHEMA : schemaYaml));
      }),
      { numRuns: RUNS },
    ), 600_000);

  // The rows form is an import, which only a server does: not in the browser's core.
  it.skipIf(isWasm)("from the rows form at random", () =>
    fc.assert(
      fc.property(fc.gen(), (g) => {
        const world = int(g, 1) === 1;
        const lines = rowLines(genDef(g, world));
        if (int(g, 10) === 0) lines.splice(1 + int(g, lines.length - 1), 0, pick(g, ["", "  ", "[1,2]", "{\"x\":1}", "nope", "{\"sheet\":\"Q\",\"pack\":\"zz\"}"]));
        expect(rowsThere(lines, world ? worldJson : schemaJson), lines.join("\n")).toEqual(rowsHere(lines, world ? SCHEMA : schemaYaml));
      }),
      { numRuns: RUNS },
    ), 600_000);

  it.skipIf(isWasm)("refusals of the rows form", () => {
    for (const lines of [[], [""], ["[1]"], ['{"format":"x"}'], ['{"format":"sapwood-rows"}', "[1]"], ['{"format":"sapwood-rows"}', "{"]])
      expect(rowsThere(lines), JSON.stringify(lines)).toEqual(rowsHere(lines));
  });
});
