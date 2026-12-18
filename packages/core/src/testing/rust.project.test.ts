// The Rust core's project against this one (docs/rust-core.md, step 3): a document read as its
// schema's entities, every issue validation finds in its order, and where each ID is used, as
// random edits go by: kept between edits, and from nothing. Skipped if the Rust core isn't built (npm run rust).

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Sapwood } from "../api/sapwood.ts";
import { cloneDoc, emptyDoc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { schemaNodes } from "../ops/schema.ts";
import { Project } from "../project/project.ts";
import { validate } from "../project/validate.ts";
import type { FieldType, Schema } from "../schema/model.ts";
import { int, pick, type Gen } from "./edits.ts";
import { loadRust, outcome, toRust } from "./rust.ts";
import { genOp, issuesHere, issuesThere, same, start } from "./rust.world.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 400);

/** A schema with much wrong with it. Few names, so that they're often another's, or a struct where a type should be. */
function genSchema(g: Gen): Schema {
  const some = <T>(max: number, f: (i: number) => T): T[] => Array.from({ length: int(g, max) }, (_, i) => f(i));
  const maybe = (p: number, o: () => object): object => (int(g, p) ? {} : o());
  const name = () => pick(g, ["A", "B", "C", "D", "E", "F", "G", "H", "A", "B", "C", "D", "E", "F", "2x", "", "ä"]);
  const id = (p: string, i: number) => (int(g, 30) ? `${p}${i}` : "i1");
  const pattern = () => pick(g, ["^a", "(", "[b-a]", "identifier", "a{2,1}", "any", "\\p{L}"]);
  const type = (deep = 0): FieldType => {
    switch (int(g, deep > 2 ? 5 : 12)) {
      case 0: return { kind: "string" };
      case 1: return { kind: "int" };
      case 2: return { kind: "float" };
      case 3: return { kind: "datetime" };
      case 4: return { kind: "duration" };
      case 5: return { kind: "bool" };
      case 6: return { kind: "json" };
      case 7: return { kind: "enum", name: name() };
      case 8: return { kind: "struct", name: name() };
      case 9: return { kind: "union", name: name() };
      case 10: return { kind: "ref", targets: int(g, 3) ? some(3, name) : "any" };
      default: return { kind: "list", of: type(deep + 1) };
    }
  };
  const limit = () => pick(g, [1, 5, -1, 1.5, "3", "2026-01-01", "nope"]);
  const field = (p: string, i: number) => ({
    id: id(p, i), name: int(g, 12) ? pick(g, ["f", "g", "h", "i", "kind"]) : pick(g, ["2f", "", "a b"]), type: type(),
    ...maybe(4, () => ({ required: true })), ...maybe(9, () => ({ nonEmpty: true })), ...maybe(9, () => ({ unique: true })), ...maybe(9, () => ({ finite: false })), ...maybe(9, () => ({ reach: "descendants" })),
    ...maybe(5, () => ({ min: limit() })), ...maybe(5, () => ({ max: limit() })), ...maybe(9, () => ({ minLength: limit() })), ...maybe(9, () => ({ maxLength: limit() })), ...maybe(9, () => ({ minItems: limit() })), ...maybe(9, () => ({ maxItems: limit() })),
    ...maybe(6, () => ({ pattern: pattern() })), ...maybe(5, () => ({ default: pick(g, ["a", "x", 1, 1.5, true, "2026-01-01", "30s", "2026-02-30", null, [], {}]) })), ...maybe(9, () => ({ jsonSchema: pick(g, [{ type: "object" }, true, { pattern: "(" }]) })),
    ...maybe(4, () => ({ varies: some(3, () => pick(g, ["locale", "platform", "version", "nope"])) })),
  });
  const fields = (p: string) => some(4, (i) => field(p, i));
  const value = () => pick(g, ["en", "fr", "ja", "ios", "web", "1.0", "2", "1", "a b", "x"]);
  const template = () => pick(g, ["x", "", "a_{key}", "{item.n}", "{row.ids}", "{row.x}", "{nope}", "{list}", "{it}", 3]);
  return {
    dimensions: some(3, (i) => ({
      id: id("d", i), name: pick(g, ["locale", "locale", "platform", "platform", "version", "2d", "x"]), values: some(5, value),
      ...maybe(3, () => ({ ordered: true })), ...maybe(2, () => ({ base: value() })), ...maybe(2, () => ({ fallback: Object.fromEntries(some(5, () => [value(), value()])) })),
      ...maybe(2, () => ({ deprecated: Object.fromEntries(some(2, () => [value(), pick(g, [{}, { retireAfter: "2027-01-01" }, { retireAfter: "soon" }])])) })), ...maybe(2, () => ({ retired: some(3, value) })),
    })),
    enums: some(2, (i) => ({ id: id("e", i), name: name(), members: some(3, () => ({ name: pick(g, ["a", "b", "c", "a,b", " c", ""]) })) })),
    traits: some(4, (i) => ({ id: id("r", i), name: name(), traits: some(2, name), fields: fields(`r${i}f`), ...maybe(3, () => ({ idScope: "trait" })) })),
    structs: some(3, (i) => ({ id: id("s", i), name: name(), fields: fields(`s${i}f`) })),
    unions: some(2, (i) => ({ id: id("u", i), name: name(), discriminator: pick(g, ["kind", "kind", "f", "2k"]), variants: some(3, name) })),
    types: some(5, (i) => ({
      id: id("t", i), name: name(), traits: some(2, name), fields: fields(`t${i}f`),
      ...maybe(3, () => ({ singleton: true })), ...maybe(5, () => ({ pack: pick(g, ["", "root", "dlc"]) })), ...maybe(3, () => ({ ids: "auto" })), ...maybe(4, () => ({ split: pick(g, ["sheets", "packs"]) })), ...maybe(4, () => ({ idPattern: pattern() })), ...maybe(4, () => ({ idScope: pick(g, ["type", "universal"]) })),
    })),
    rules: some(2, (i) => ({ id: id("r", i), severity: "error", expr: "=TRUE", message: "m", ...maybe(1, () => ({ type: name() })) })),
    wizards: some(2, (i) => ({
      id: id("w", i), name: pick(g, ["make", "Mk 2"]),
      params: Object.fromEntries(some(4, () => [pick(g, ["key", "list", "n", "1"]), { type: pick(g, ["string", "list<string>", "pack", "lst<", "ref<A>", "list<list<int>>", "enum<>", "strin g", "int>", "ref<any|A>"]), ...maybe(2, () => ({ pattern: pattern() })) }])),
      sheet: { name: template(), ...maybe(2, () => ({ pack: template() })) },
      ...maybe(1, () => ({ steps: some(2, () => ({ createPack: template(), when: "key" })) })),
      rows: some(3, () => ({
        type: name(), id: template(), ...maybe(1, () => ({ fields: Object.fromEntries(some(3, () => [pick(g, ["f", "g", "zz"]), pick(g, [template(), [template()], { a: template() }, 1])])) })),
        ...maybe(1, () => ({ forEach: pick(g, ["key", "list", "nope"]) })), ...maybe(3, () => ({ as: "it" })), ...maybe(2, () => ({ name: "row" })), ...maybe(2, () => ({ when: pick(g, ["key", "!key", "nope == 2", "! list", "9"]) })), ...maybe(2, () => ({ sheet: template() })), ...maybe(2, () => ({ pack: template() })),
      })),
    })),
    settings: int(g, 5) ? [{ id: "$settings", ...maybe(1, () => ({ idPattern: pattern() })) }] : [],
    export: [],
  } as unknown as Schema;
}

describe.skipIf(!rust)("the Rust core's project", () => {
  const runEdits = async (g: Gen, steps: number) => {
    const p = Project.fromDoc(cloneDoc(start));
    const r = new rust.Project(toRust(rust, p.doc));
    const log: string[] = [];
    if (process.env.TRACE) writeFileSync(process.env.TRACE, "");
    const why = () => log.slice(-12).join("\n");
    if (int(g, 3)) await same(p, r, g, why);
    let n = 0;
    for (let i = 0; i < steps; i++) {
      for (let k = int(g, 2); k >= 0; k--) {
        const op = genOp(g, p, () => `n${++n}`);
        if (!op) continue;
        log.push(JSON.stringify(op));
        if (process.env.TRACE) appendFileSync(process.env.TRACE, `${log.at(-1)}\n`);
        if (!("kind" in op)) {
          r.apply(JSON.stringify(p.set(op.sheet, op.at, op.typed).ops));
          continue;
        }
        const want = outcome(() => p.apply([op]));
        if (want === null) expect.fail(`this core failed: ${why()}`);
        expect(outcome(() => JSON.parse(r.apply(JSON.stringify([op]))) as Op[]), why()).toEqual(want);
      }
      if (int(g, 2)) await same(p, r, g, why);
    }
    await same(p, r, g, why);
    // As read from nothing: which array of two wanting the same cells spills hangs on what came first, so a project with one is left out.
    if ([...p.doc.sheets.values()].some((s) => s.rows.order.some((row) => s.cols.order.some((col) => /in the way|feeds back/.test((p.engine.cellById(s.id, row, col).value as { detail?: string } | null)?.detail ?? ""))))) return;
    await same(Project.fromDoc(cloneDoc(p.doc)), new rust.Project(r.doc()), g, () => `from nothing: ${why()}`);
  };

  it("finds what this one does at the start", async () => {
    const p = Project.fromDoc(cloneDoc(start));
    expect(validate(p).issues.length).toBeGreaterThan(20);
    expect(schemaNodes(p.doc.schema).size).toBeGreaterThan(20);
    await same(p, new rust.Project(toRust(rust, p.doc)), null, () => "as loaded");
  });
  it("agrees on KRBSG", async () => {
    const fixture = (f: string) => readFileSync(new URL(`../../fixtures/krbsg/${f}`, import.meta.url), "utf8");
    const p = Sapwood.load(fixture("schema.yaml"), fixture("project.yaml")).project;
    await same(p, new rust.Project(toRust(rust, p.doc)), null, () => "as loaded");
  }, 60_000);
  it("finds the same wrong with random schemas", () => {
    const run = (g: Gen) => {
      const doc = emptyDoc(genSchema(g));
      const want = issuesHere(Project.fromDoc(cloneDoc(doc)));
      expect(issuesThere(new rust.Project(toRust(rust, doc))), JSON.stringify(doc.schema)).toEqual(want);
    };
    fc.assert(fc.property(fc.gen(), run), process.env.RUNS ? { numRuns: RUNS } : { numRuns: 1000, seed: 1 });
  }, 120_000);
  it("finds the same after random edits, kept between them and from nothing", async () => {
    await fc.assert(fc.asyncProperty(fc.gen(), (g) => runEdits(g, 8)), process.env.RUNS ? { numRuns: RUNS, interruptAfterTimeLimit: 540_000, endOnFailure: process.env.QUICK === "1" } : { numRuns: RUNS, seed: 1 });
  }, 600_000);
});
