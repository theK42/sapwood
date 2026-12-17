// The Rust core's project against this one (docs/rust-core.md, step 3): a document read as its
// schema's entities, every issue validation finds in its order, and where each ID is used, as
// random edits go by: kept between edits, and from nothing. Skipped if the Rust core isn't built (npm run rust).

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Sapwood } from "../api/sapwood.ts";
import { cloneDoc, emptyDoc, type Doc } from "../ops/doc.ts";
import { applyOp, type Op } from "../ops/ops.ts";
import { schemaNodes } from "../ops/schema.ts";
import { numberToCol } from "../formula/parse.ts";
import { loadProject } from "../project/load.ts";
import { valueBasis } from "../project/overrides.ts";
import { Project, type Issue } from "../project/project.ts";
import { findReferences } from "../project/refs.ts";
import { basisOf } from "../project/translations.ts";
import { Ref } from "../project/values.ts";
import { validate } from "../project/validate.ts";
import type { FieldType, Schema } from "../schema/model.ts";
import { genAnyOp } from "./anyEdits.ts";
import { int, pick, type Gen } from "./edits.ts";
import { loadRust, outcome, toRust, type RustProject } from "./rust.ts";
import { bothAnswers, bothExports, readsOf } from "./rust.reads.ts";

const rust = loadRust()!;
const RUNS = Number(process.env.RUNS ?? 400);

const json = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
// V8 says in its own words what's wrong with a regular expression.
const said = (m: string) => m.replace(/(Invalid regular expression: \/.*\/u): .*/s, "$1").toWellFormed();

function issuesHere(p: Project): unknown[] {
  return json(validate(p).issues.map((i: Issue) => ({ ...i, message: said(i.message) }))) as unknown[];
}
const issuesThere = (r: RustProject): unknown[] => (JSON.parse(r.issues()) as Issue[]).map((i) => ({ ...i, message: said(i.message) }));

function entity(e: ReturnType<Project["project"]>["entities"][number]): unknown {
  const fields: Record<string, unknown> = {};
  for (const [name, f] of e.fields) fields[name] = { ...(f.value !== undefined ? { value: f.value } : {}), ...(f.formula ? { formula: true } : {}), ...(f.invalid ? { invalid: true } : {}), cells: f.cells.map((c) => c.col) };
  return { type: e.type, id: e.id, ...(e.cond !== undefined ? { cond: e.cond } : {}), ...(e.removed ? { removed: true } : {}), active: e.active, pack: e.pack, at: { sheet: e.at.sheet, row: e.at.row }, fields };
}
function projectionHere(p: Project): unknown {
  const { entities, singletons } = p.project();
  return json({
    entities: entities.map(entity),
    singletons: singletons.map((s) => ({ type: s.type, path: s.path, active: s.active, at: { sheet: s.at.sheet, row: s.at.row }, ...(s.value !== undefined ? { value: s.value } : {}), ...(s.formula ? { formula: true } : {}), ...(s.invalid ? { invalid: true } : {}) })),
  });
}
function refsHere(p: Project, id: string, type?: string): unknown {
  const { definitions, references } = findReferences(p, id, type);
  return json({ definitions: definitions.map(entity), references });
}

const SCHEMA = `
settings: { idScope: type }
dimensions:
  locale: { values: [en, fr, ja], base: en }
  platform: { values: [ios, android, web], deprecated: { web: {} } }
  clientVersion: { values: ["1.0", "1.4", "2.0"], ordered: true, deprecated: { "1.0": {} } }
enums:
  Element: { members: [fire, ice] }
structs:
  Cost: { fields: { currency: { type: string, required: true }, amount: { type: int, min: 1 }, for: "ref<Weapon>" } }
  Box: { fields: { w: { type: float, max: 10 }, items: "list<ref<any>>" } }
unions:
  Shape: { variants: [Box, Cost] }
traits:
  Hit: { fields: { power: { type: int, min: 0, max: 100 } } }
types:
  Weapon:
    traits: [Hit]
    fields:
      title: { type: string, required: true, nonEmpty: true, maxLength: 8, varies: [locale] }
      next: "ref<Weapon>"
      also: { type: "list<ref<Hit>>", maxItems: 2, unique: true }
      cost: "struct<Cost>"
      shape: "union<Shape>"
      when: { type: datetime, min: "2026-01-01", max: "2026-12-31" }
      wait: { type: duration, max: 1h }
      code: { type: string, pattern: "^[a-z]+$", minLength: 2 }
      tags: { type: "list<string>", minItems: 1 }
      extra: { type: json, jsonSchema: { type: object, required: [n], properties: { n: { type: integer, minimum: 1 }, s: { pattern: "^x" } }, additionalProperties: false } }
  Ammo: { idPattern: "^[a-z]+$", traits: [Hit], fields: { by: { type: "ref<Hit>", required: true, reach: descendants }, element: "enum<Element>" } }
  Drop: { ids: auto, fields: { item: "ref<any>", n: { type: int, required: true } } }
  Config: { singleton: true, fields: { first: { type: "ref<Weapon>", required: true }, cost: "struct<Cost>", on: bool } }
rules:
  - { id: r1, type: Weapon, severity: warning, expr: "=power < 50", message: strong }
  - { id: r2, type: Hit, severity: error, expr: "=ISBLANK(power) + 1/power > 0", message: odd }
  - { id: r3, severity: error, expr: "=COUNTA(ENTITIES(\\"Weapon\\")) < 6", message: many }
`;

const start: Doc = (() => {
  const p = loadProject(SCHEMA, {
    packs: [{ name: "dlc", parent: "root" }, { name: "more", parent: "root" }],
    sheets: [
      { name: "S", rows: [
        ["Weapon", "a", 5, "Axe", "b", '["a","c"]', '{"currency":"gold","amount":2,"for":"b"}', '{"kind":"Box","w":1,"items":["a"]}', "2026-03-01", "30s", "ab", '["x"]', '{"n":2}'],
        ["Weapon", "b", "=C1*2", "Bow", "a", "", "", "", "=I1+7", "=J1*2"],
        ["#Weapon", "old", 1, "Old", "a"],
        ["Weapon", "b@ios", 7, "", "a"],
        ["Weapon", "n@clientVersion>=1.4", 3, "New"],
        ["Ammo", "c", 2, "a", "fire"],
        ["Drop", "", "a", 1],
        ["Drop", "", "c", "x"],
        ["Config"],
        [".first", "a"],
        [".cost.amount", "0"],
        ["Config.on", "yes"],
      ] },
      { name: "T", pack: "dlc", rows: [["Weapon", "t", 1, "Top", "a"], ["Ammo", "d", "", "t"], ["Ammo", "a", 3, "n"], ["Drop", "", "t", 2]] },
      { name: "U", pack: "more", rows: [["Ammo", "e", "=S!C1", "t", "ice"], ["Weapon", "A", 60, "x"]] },
      { name: "N", kind: "scratch", rows: [['=ENTITY("a","Weapon").power', 1.5, true, "x"]] },
    ],
  } as Parameters<typeof loadProject>[1]).project;
  const { doc } = p;
  const t = [...doc.sheets.values()][1];
  const field = (type: string, name: string) => doc.schema.types.concat(doc.schema.traits as never).find((x) => x.name === type)!.fields.find((f) => f.name === name)!.id;
  // T's weapons have a custom layout: a spread list, a split struct, translations and overrides.
  const cols = t!.cols.order;
  const ops: Op[] = [
    { kind: "insert", sheet: t!.id, axis: "col", after: cols.at(-1)!, ids: ["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9"] },
    { kind: "setLayout", sheet: t!.id, type: "Weapon", layout: [
      { col: cols[2]!, field: field("Hit", "power"), path: [] }, { col: cols[3]!, field: field("Weapon", "title"), path: [] }, { col: cols[4]!, field: field("Weapon", "next"), path: [] },
      { col: "k1", field: field("Weapon", "also"), path: [], index: 0 }, { col: "k2", field: field("Weapon", "also"), path: [], index: 1 },
      { col: "k3", field: field("Weapon", "cost"), path: [field2("Cost", "currency")] }, { col: "k4", field: field("Weapon", "cost"), path: [field2("Cost", "amount")] },
      { col: "k5", field: field("Weapon", "title"), path: [], locale: "fr" }, { col: "k6", field: field("Hit", "power"), path: [], condition: "ios" },
      { col: "k7", field: field("Hit", "power"), path: [], condition: "clientVersion>=1.4" }, { col: "k8", field: field("Weapon", "next"), path: [], condition: "android" },
    ] },
    ...([["k5", "Haut", basisOf("Top")], ["k6", 4, valueBasis(1)], ["k7", 6, valueBasis(1)], ["k8", "b", valueBasis(new Ref("a"))]] as const).flatMap(([col, v, $basis]): Op[] => [
      { kind: "setCell", sheet: t!.id, row: t!.rows.order[0]!, col, content: { v } },
      { kind: "setFormat", sheet: t!.id, row: t!.rows.order[0]!, col, format: { $basis } },
    ]),
    { kind: "createExperiment", experiment: "x1", name: "price", state: "live", arms: [{ id: "x1a", name: "cheap" }, { id: "x1b", name: "dear" }] },
    { kind: "createExperiment", experiment: "x2", name: "two", state: "live", arms: [{ id: "x2a", name: "more" }] },
    ...(["x1a", "x2a"] as const).flatMap((pack): Op[] => [
      { kind: "createSheet", sheet: `${pack}s`, name: "S", pack, sheetKind: "arm" },
      { kind: "insert", sheet: `${pack}s`, axis: "row", after: null, ids: ["1", "2", "3", "4", "5"].map((n) => pack + n) },
      { kind: "insert", sheet: `${pack}s`, axis: "col", after: null, ids: [..."ABCDEFGH"].map((c) => pack + c) },
      ...([["Weapon", "a", 9], ["-Ammo", "c"], ["Weapon", "fresh", 1, "New", "c"], ["Weapon", "a@ios", 4]] as const).flatMap((r, i) => r.map((v, j): Op => ({ kind: "setCell", sheet: `${pack}s`, row: `${pack}${i + 1}`, col: `${pack}${"ABCDEFGH"[j]}`, content: { v } }))),
    ]),
  ];
  function field2(struct: string, name: string): string {
    return doc.schema.structs.find((x) => x.name === struct)!.fields.find((f) => f.name === name)!.id;
  }
  for (const op of ops) applyOp(doc, op);
  return cloneDoc(doc);
})();

const VALUES: readonly (string | number | boolean)[] = [
  "Weapon", "Weapon", "#Weapon", "Ammo", "Drop", "Config", "-Weapon", "-Ammo", "weapon", "Wepon", ".first", ".cost.amount", ".cost", ".nope", "Config.first", "Config.cost.for", "#Config.on", " # Weapon a", "Nope.x",
  "a", "a", "b", "c", "A", "t", "n", "fresh", "a@ios", "b@ios", "b@clientVersion>=1.4", "b@ios clientVersion>=1.4", "a@android", "a@web", "a@nope", "@ios", "a@", " a", "a@clientVersion<1.4", "n@ios", "zz", "~s1.s1r7",
  "fire", "ice", "Fire", "gold", "", "", "true", "TRUE", "yes", "maybe", "x", "toolongatitle", "ab", "AB", " ",
  "2026-01-05", "2025-01-01", "2026-02-30", "2026-11-14 18:00", "2027-01-01T00:00:00+02:00", "30s", "2h", "PT1H", "1x", "12", "1.5", "-3",
  '["a","c"]', '["a","a"]', '["a","b","c"]', '["x","y"]', "[]", '["a"', '{"currency":"gold","amount":0,"for":"zz"}', '{"amount":3}', '{"x":1}', '{"kind":"Box","w":20,"items":["zz","a"]}', '{"kind":"Cost","currency":"x","for":"b"}', '{"kind":"No"}', "{}",
  '{"n":0}', '{"n":1.5,"s":"a"}', '{"n":1,"s":"xy"}', '{"n":"q","z":1}', "[1,2]", "null", "3",
  0, 1, 2, 5, 60, 101, -1, 1.5, true, false, 46340,
];
const FORMULAS = [
  "=C1", "=C1+1", "=C2*10", '="a"', '="a"&ROW()', "=B1", "=BLANK()", "=BLANK()", "=1/0", "=NOPE", '=ENTITY("a","Weapon").power', '=ENTITY("a").power', '=ENTITIES("Weapon")', "=SEQUENCE(2,2)", '=ENTITY("b","Weapon").next', "=I1+7", "=1E+300", "=3000000", '="30s"',
  '=IF(C1>2,"a","zz")', '=COUNTIF(B:B,"a")', "=TRUE", "=S!C1", "=T!C1", '="[""a"",""c""]"', '="ios"', '="Weapon"',
];

/** An edit of a kind validation cares for, as an op, or as something typed in a cell. Null if there's nowhere for it. */
function genOp(g: Gen, p: Project, fresh: () => string): Op | { sheet: string; at: string; typed: string } | null {
  const sheets = [...p.doc.sheets.values()].filter((s) => s.rows.order.length && s.cols.order.length);
  if (!sheets.length) return null;
  const s = pick(g, sheets);
  const row = pick(g, s.rows.order), col = s.cols.order[Math.min(int(g, 14), s.cols.order.length - 1)]!;
  const schema = p.doc.schema;
  const fields = [...schema.types, ...schema.traits, ...schema.structs].flatMap((t) => t.fields);
  switch (pick(g, ["cell", "cell", "cell", "cell", "system", "system", "basis", "layout", "field", "field", "type", "settings", "dimension", "def", "any", "any", "any"] as const)) {
    case "cell":
      return { sheet: s.id, at: `${numberToCol(1 + int(g, 14))}${1 + int(g, Math.min(15, s.rows.order.length))}`, typed: String(int(g, 3) ? pick(g, VALUES) : pick(g, FORMULAS)) };
    case "system": {
      const c = s.cols.order[int(g, 1)] ?? col;
      return { kind: "setCell", sheet: s.id, row, col: c, content: { v: pick(g, VALUES.slice(0, int(g, 1) ? 19 : 41)) } };
    }
    case "basis": {
      const base = pick(g, [5, 10, 1, "Axe", "Top", "a"]);
      return { kind: "setFormat", sheet: s.id, row, col, format: pick(g, [null, { $basis: typeof base === "string" && int(g, 1) ? basisOf(base) : valueBasis(base) }, { $basis: "0", bold: true }]) };
    }
    case "layout": {
      const t = pick(g, schema.types);
      const all = [...t.fields, ...schema.traits.flatMap((x) => x.fields)];
      if (!all.length || s.cols.order.length < 4) return null;
      const layout = Array.from({ length: 1 + int(g, 6) }, (_, i) => {
        const f = pick(g, all);
        const struct = f.type.kind === "struct" ? schema.structs.find((x) => x.name === (f.type as { name: string }).name) : undefined;
        const sub = struct?.fields.length && int(g, 1) ? [pick(g, struct.fields).id] : [];
        return { col: s.cols.order[2 + i] ?? s.cols.order.at(-1)!, field: f.id, path: sub, ...(sub.length ? {} : pick(g, [{}, {}, f.type.kind === "list" ? { index: int(g, 2) } : {}, { locale: pick(g, ["fr", "ja", "en", "xx"]) }, { condition: pick(g, ["ios", "android", "clientVersion>=1.4", "clientVersion<2.0", "ios clientVersion>=1.4", "web", "nope", "ios android", "clientVersion>=1.0 clientVersion<1.4"]) }])) };
      });
      return { kind: "setLayout", sheet: s.id, type: t.name, layout: int(g, 4) ? layout : null };
    }
    case "field": {
      if (!fields.length) return null;
      const f = pick(g, fields);
      const [key, value] = pick(g, [
        ["required", true], ["required", undefined], ["nonEmpty", true], ["unique", true], ["min", 2], ["min", "2026-06-01"], ["min", "1m"], ["min", undefined], ["max", 3], ["max", "nope"], ["minLength", 3], ["maxLength", 1], ["minItems", 2], ["maxItems", 1], ["pattern", "^a"], ["pattern", "("], ["pattern", "identifier"], ["pattern", undefined],
        ["reach", "descendants"], ["reach", undefined], ["finite", false], ["varies", ["locale"]], ["varies", ["platform"]], ["default", 1], ["default", "fire"], ["jsonSchema", { type: "array", items: { enum: [1, 2] }, minItems: 2 }], ["jsonSchema", { anyOf: [{ type: "string" }, { type: "object", properties: { n: { const: 3 } } }] }], ["description", "d"],
        ["type", { kind: "int" }], ["type", { kind: "string" }], ["type", { kind: "datetime" }], ["type", { kind: "ref", targets: ["Hit"] }], ["type", { kind: "ref", targets: ["Nope"] }], ["type", { kind: "ref", targets: "any" }], ["type", { kind: "list", of: { kind: "ref", targets: ["Weapon"] } }], ["type", { kind: "struct", name: "Cost" }], ["type", { kind: "union", name: "Shape" }], ["type", { kind: "json" }], ["type", { kind: "enum", name: "Element" }], ["type", { kind: "duration" }], ["type", { kind: "list", of: { kind: "string" } }],
      ] as [string, unknown][]);
      return { kind: "setSchema", id: f.id, key, ...(value === undefined ? {} : { value }) } as Op;
    }
    case "type": {
      const t = pick(g, schema.types);
      const [key, value] = pick(g, [["idScope", "universal"], ["idScope", "type"], ["idScope", undefined], ["ids", "auto"], ["ids", undefined], ["split", "sheets"], ["split", "packs"], ["split", undefined], ["idPattern", "identifier"], ["idPattern", "^a"], ["idPattern", "any"], ["idPattern", undefined], ["traits", []], ["traits", ["Hit"]], ["singleton", true], ["singleton", undefined], ["pack", "dlc"], ["pack", undefined]] as [string, unknown][]);
      return { kind: "setSchema", id: t.id, key, ...(value === undefined ? {} : { value }) } as Op;
    }
    case "settings": {
      const [key, value] = pick(g, [["idScope", "universal"], ["idScope", "type"], ["idScope", undefined], ["idPattern", "identifier"], ["idPattern", undefined]] as [string, unknown][]);
      const t = schema.traits[0];
      if (t && int(g, 2) === 0) return { kind: "setSchema", id: t.id, key: "idScope", ...(int(g, 1) ? { value: "trait" } : {}) } as Op;
      return { kind: "setSchema", id: "$settings", key, ...(value === undefined ? {} : { value }) } as Op;
    }
    case "dimension": {
      const d = schema.dimensions?.length ? pick(g, schema.dimensions) : null;
      if (!d) return null;
      const [key, value] = pick(g, [["deprecated", { [d.values[0]!]: {} }], ["deprecated", undefined], ["retired", ["old"]], ["values", d.values.slice(1)], ["values", [...d.values, "z"]], ["ordered", true], ["ordered", undefined]] as [string, unknown][]);
      return { kind: "setSchema", id: d.id, key, ...(value === undefined ? {} : { value }) } as Op;
    }
    case "def": {
      const rule = schema.rules.length ? pick(g, schema.rules) : null;
      if (!rule) return null;
      return { kind: "setSchema", id: rule.id, key: "expr", value: pick(g, ["=power > 3", "=TRUE", "=1+", "=power", "=SUM(", "power", '=title <> "x"', "=next.power > 1", '=ENTITY("a","Weapon").power = 5']) };
    }
    case "any":
      return genAnyOp(g, p.doc, fresh);
  }
}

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
  const same = async (p: Project, r: RustProject, g: Gen | null, why: () => string) => {
    expect(issuesThere(r), why()).toEqual(issuesHere(p));
    expect(JSON.parse(r.projection()), why()).toEqual(projectionHere(p));
    for (const id of g ? [pick(g, ["a", "b", "c", "n", "t", "A"])] : ["a", "b"])
      for (const type of [undefined, "Weapon"]) expect(JSON.parse(r.references(id, type)), `refs of ${id}, ${type}: ${why()}`).toEqual(refsHere(p, id, type));
    const s = new Sapwood(p), v = r.version();
    for (const q of readsOf(p, g)) {
      const { here, there } = bothAnswers(s, v, q);
      expect(there, `${JSON.stringify(q)}: ${why()}`).toEqual(here);
    }
    for (const opts of [{ allowInvalid: true, skipPlugins: true, commit: "c1", branch: "main" }, g && int(g, 1) ? { allowInvalid: true, skipPlugins: true, refs: "id" } : {}]) {
      const { here, there } = await bothExports(s, v, opts);
      expect(there, `export ${JSON.stringify(opts)}: ${why()}`).toEqual(here);
    }
  };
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
