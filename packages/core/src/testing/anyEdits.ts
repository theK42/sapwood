// Random ops of every kind, right and wrong, with nothing to say they'll apply: for comparing
// the Rust core with this one, refusals and their messages among the rest (rust.test.ts).

import type { Content } from "../formula/content.ts";
import { axisOf, cloneDoc, type Axis, type Doc } from "../ops/doc.ts";
import { OpError } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { applyOp } from "./docs.ts";
import { schemaNodes, SECTIONS } from "../ops/schema.ts";
import { Project } from "./project.ts";
import { int, pick, type Gen } from "./edits.ts";

const SCHEMA = `
dimensions:
  locale: { values: [en, fr], base: en }
  platform: { values: [ios, android] }
enums:
  Element: { members: [fire, ice, "très, froid"] }
structs:
  Cost: { fields: { currency: string, amount: int, for: "ref<Weapon>" } }
  Box: { fields: { w: float, e: "enum<Element>" } }
unions:
  Shape: { variants: [Box, Cost] }
traits:
  Visual: { fields: { sprite: string } }
  Seen: { traits: [Visual], fields: { alt: string } }
types:
  Weapon:
    traits: [Seen]
    fields: { element: { type: "enum<Element>", default: fire }, next: "ref<Weapon>", also: "list<ref<any>>", cost: "struct<Cost>", shape: "union<Shape>", shapes: "list<union<Shape>>" }
  Ammo: { fields: { by: "ref<Seen>", n: int } }
  Config: { singleton: true, fields: { first: "ref<Weapon>", cost: "struct<Cost>", shape: "union<Shape>" } }
rules:
  - { id: r1, type: Weapon, severity: error, expr: "TRUE", message: m }
`;

const TEXT = [
  "a", "b", "é😀", "fire", "ice", "Box", "Cost", '["a", "b","a" ]', '{ "currency":"gold", "for": "a", "amount": 1 }', '{"kind":"Box", "w": 2, "e":"fire"}', '{"kind": "Cost", "for":"b"}',
  '[{"kind":"Box","e":"ice"},{"kind":"Cost","for":"a"}]', '{"for": "a"', '["a" "b"]', '{"\\u0066or": "a"}', "", " a", "a@ios",
];
const FORMULAS = ["=C1+1", '=ENTITY("a").cost', "=SUM(C:C)*1.50", "=T!C1", "=1+", "=#REF!"];

/** A project with sheets in packs, a custom layout, translations, an experiment, formats and flags. */
export const anyStart: Doc = (() => {
  const p = Project.load(SCHEMA, {
    packs: [{ name: "dlc", parent: "root" }, { name: "more", parent: "root" }],
    sheets: [
      { name: "S", rows: [
        ["Weapon", "a", "s.png", "alt", "fire", "b", '["a","b"]', '{"currency":"gold","for":"a"}', '{"kind":"Box","w":1,"e":"fire"}', '[{"kind":"Cost","for":"b"}]'],
        ["#Weapon", "b", "", "", "ice", "a"],
        ["Ammo", "c", "", "", "a", "=C1+1"],
        ["Config"],
        [".first", "a"],
        [".cost.for", "b"],
        ["Config.shape", '{"kind":"Box","e":"ice"}'],
        [" # Weapon a"],
        ["Weapon", "a@ios", "", "", "ice", '=ENTITY("a").cost'],
      ] },
      { name: "T", pack: "dlc", rows: [["Weapon", "d", "x"], ["Weapon", "a"], [true, 4, "y"]] },
      { name: "U", pack: "dlc", rows: [["Ammo", "e", "=S!C1", 2]] },
      { name: "N", kind: "scratch", rows: [["a", 1.5, true, "=1+"]] },
    ],
  } as Parameters<typeof Project.load>[1]);
  const doc = p.doc;
  const s = [...doc.sheets.values()];
  const row = s[0]!.rows.order[0]!;
  const fields = schemaNodes(doc.schema);
  const of = (name: string) => [...fields.values()].find((n) => n.def.name === name)!.id;
  const ops: Op[] = [
    { kind: "setFormat", sheet: s[0]!.id, row, col: s[0]!.cols.order[2]!, format: { bold: true } },
    { kind: "setRowFlag", sheet: s[0]!.id, row, flag: "keepHere", on: true },
    { kind: "setLayout", sheet: s[1]!.id, type: "Weapon", layout: [{ col: s[1]!.cols.order[2]!, field: of("alt"), path: [] }] },
    { kind: "createExperiment", experiment: "x1", name: "price", state: "draft", arms: [{ id: "x1a", name: "cheap" }] },
    { kind: "createSheet", sheet: "xs", name: "S", pack: "x1a", sheetKind: "arm" },
  ];
  p.apply(ops);
  return p.doc;
})();

/** One op of any kind. Its names are the document's own, mostly, and now and then nothing's. */
export function genAnyOp(g: Gen, doc: Doc, fresh: () => string): Op {
  const sometimes = <T,>(n: number, a: () => T, b: () => T): T => (int(g, n) === 0 ? a() : b());
  const one = (xs: readonly string[]) => (xs.length ? sometimes(30, () => "nope", () => pick(g, xs)) : "nope");
  const sheet = one([...doc.sheets.keys()]);
  const s = doc.sheets.get(sheet) ?? [...doc.sheets.values()][0];
  const axis: Axis = int(g, 2) === 0 ? "col" : "row";
  const order = s ? axisOf(s, axis).order : [];
  const some = () => Array.from({ length: int(g, 12) === 0 ? 0 : 1 + int(g, 2) }, () => one(order));
  const apart = (ids: string[]) => sometimes(10, () => ids, () => [...new Set(ids)]);
  const anchor = () => sometimes(5, () => null, () => one(order));
  const nodes = schemaNodes(doc.schema);
  const ids = [...nodes.keys()];
  const names = ["Weapon", "Ammo", "Alpha", "Cost", "Box", "Element", "speed", "cost", "for", "currency", "1x", "kind"];
  const anyName = () => pick(g, ["S", "T", "s", "New", " ", "root", "dlc", "price", "cheap", "Control", "é"]);
  const content = (): Content => {
    const k = int(g, 9);
    if (k === 0) return null;
    if (k === 1) return { v: pick(g, [0, -0, 1, 1.5, 1e21, 1e-7, 123456789012345680000]) };
    if (k === 2) return { v: int(g, 1) === 1 };
    const held = s ? [...s.cells.values()].filter((c) => c && !("v" in c)) : [];
    if (k <= 4 && held.length) return pick(g, held);
    return { v: pick(g, [...TEXT, "Weapon", "#Weapon", "Ammo", "Config", ".first", ".cost.for", "Config.cost.for"]) };
  };
  const value = (key: string): unknown =>
    key === "type" ? pick(g, [{ kind: "int" }, { kind: "ref", targets: ["Ammo"] }, { kind: "ref", targets: "any" }, { kind: "list", of: { kind: "enum", name: "Element" } }, { kind: "struct", name: "Cost" }, { kind: "union", name: "Shape" }, { kind: "list", of: { kind: "struct", name: "Box" } }])
    : key === "members" ? [{ name: "fire" }, { name: pick(g, ["ice", "void"]), description: "d" }]
    : key === "traits" ? pick(g, [["Visual"], ["Seen"], ["Seen", "Visual"], []])
    : key === "variants" ? pick(g, [["Box"], ["Cost", "Box"]])
    : key === "varies" ? pick(g, [["locale"], ["platform"], []])
    : pick(g, ["fire", "x", 3, true, { "10": 1, b: 2, "2": [null] }, null]);
  const state = () => pick(g, ["draft", "live", "archived"] as const);
  const arms = () => Array.from({ length: int(g, 2) }, () => ({ id: pick(g, ["x1a", "x1b", "x2a", "root"]), name: pick(g, ["cheap", "dear", "Control", "2x"]) }));
  const pack = one([...doc.packs.keys()]);
  const maybe = <K extends string, T>(k: K, f: () => T): { [k in K]?: T } => (int(g, 1) === 0 ? { [k]: f() } as { [k in K]: T } : {});
  const kinds: Op["kind"][] = [
    "setCell", "setCell", "setCell", "setCell", "setFormat", "insert", "insert", "delete", "move", "purge", "restore", "createSheet", "removeSheet", "orderSheet", "renameSheet", "setSheetPack", "setLayout",
    "setRowFlag", "createPack", "removePack", "orderPack", "renamePack", "setPackParent", "createExperiment", "removeExperiment", "setExperiment", "addSchema", "removeSchema", "setSchema", "setSchema", "moveSchema",
    "renameId", "renameId", "renameType", "renameField", "renameField", "renameEnumMember",
  ];
  const kind = pick(g, kinds);
  switch (kind) {
    case "setCell":
      return { kind, sheet, row: one(s?.rows.order ?? []), col: one(s?.cols.order ?? []), content: content(), ...(int(g, 8) === 0 ? { hidden: true } : {}) };
    case "setFormat":
      return { kind, sheet, row: one(s?.rows.order ?? []), col: one(s?.cols.order ?? []), format: pick(g, [null, {}, { bold: true }, { fill: "#f00", bold: false }, { bold: false, fill: "#f00" }]), ...(int(g, 8) === 0 ? { hidden: true } : {}) };
    case "insert":
      return { kind, sheet, axis, after: anchor(), ids: int(g, 12) === 0 ? apart([...some(), fresh()]) : Array.from({ length: 1 + int(g, 1) }, fresh) };
    case "delete":
    case "purge":
    case "restore":
      return { kind, sheet, axis, ids: apart(some()) };
    case "move":
      return { kind, sheet, axis, after: anchor(), ids: apart(some()) };
    case "createSheet":
      return { kind, sheet: sometimes(8, () => sheet, fresh), name: anyName(), pack: sometimes(4, () => "x1a", () => pack), sheetKind: pick(g, ["data", "scratch", "arm"]), ...maybe("after", () => sometimes(3, () => null, () => one([...doc.sheets.keys()]))) };
    case "removeSheet":
      return { kind, sheet };
    case "orderSheet":
      return { kind, sheet, after: sometimes(3, () => null, () => one([...doc.sheets.keys()])) };
    case "renameSheet":
      return { kind, sheet, name: anyName() };
    case "setSheetPack":
      return { kind, sheet, pack };
    case "setLayout": {
      const cols = s?.cols.order ?? [];
      const column = () => ({ col: sometimes(6, () => one(cols), () => cols[2 + int(g, 2)] ?? "nope"), field: one(ids), path: [], ...pick(g, [{}, {}, {}, { index: 1 }, { locale: "fr" }, { condition: "ios" }]) });
      return { kind, sheet, type: pick(g, ["Weapon", "Ammo"]), layout: int(g, 3) === 0 ? null : Array.from({ length: 1 + int(g, 2) }, column) };
    }
    case "setRowFlag":
      return { kind, sheet, row: one(s?.rows.order ?? []), flag: pick(g, ["keepHere", "wizard:a"]), on: int(g, 1) === 0 };
    case "createPack":
      return { kind, pack: sometimes(8, () => pack, fresh), name: sometimes(4, anyName, fresh), parent: pack, ...maybe("after", () => sometimes(3, () => null, () => one([...doc.packs.keys()]))) };
    case "removePack":
      return { kind, pack };
    case "orderPack":
      return { kind, pack, after: sometimes(3, () => null, () => one([...doc.packs.keys()])) };
    case "renamePack":
      return { kind, pack, name: anyName() };
    case "setPackParent":
      return { kind, pack, parent: one([...doc.packs.keys()]) };
    case "createExperiment":
      return { kind, experiment: pick(g, ["x1", "x2"]), name: anyName(), state: state(), arms: arms(), ...maybe("after", () => pick(g, [null, "x1"])) };
    case "removeExperiment":
      return { kind, experiment: pick(g, ["x1", "x2"]) };
    case "setExperiment":
      return { kind, experiment: pick(g, ["x1", "x2"]), ...maybe("name", anyName), ...maybe("state", state), ...maybe("arms", arms) };
    case "addSchema": {
      const parent = sometimes(2, () => pick(g, SECTIONS), () => one(ids));
      const own = () => (int(g, 2) === 0 ? [{ id: fresh(), name: "f", type: { kind: "int" } }] : []);
      // Whole definitions: core reads a schema as if they are.
      const rest = nodes.has(parent) || parent === "nope" ? { type: value("type") }
        : parent === "enums" ? { members: value("members") }
        : parent === "unions" ? { discriminator: "kind", variants: value("variants") }
        : parent === "types" || parent === "traits" ? { traits: value("traits"), fields: own() }
        : parent === "structs" ? { fields: own() }
        : parent === "wizards" ? { params: {}, rows: [], sheet: "S" }
        : parent === "rules" ? { severity: "error", expr: "TRUE", message: "m" }
        : parent === "dimensions" ? { values: ["a", "b"] }
        : {};
      const def = { id: sometimes(12, () => one(ids), fresh), name: pick(g, names), ...rest };
      return { kind, parent, def, after: sometimes(2, () => null, () => one((nodes.has(parent) ? ((nodes.get(parent)!.def.fields ?? []) as { id: string }[]) : ((doc.schema as unknown as Record<string, { id: string }[]>)[parent] ?? [])).map((x) => x.id))) };
    }
    case "removeSchema":
      return { kind, id: one(ids) };
    case "setSchema": {
      const id = one(ids);
      const parent = nodes.get(id)?.parent;
      // Values that fit the node: core reads a schema as if they do.
      const key = pick(g, parent === "enums" ? ["members", "description", "id"] : parent === "types" || parent === "traits" ? ["traits", "description", "fields"] : parent === "unions" ? ["variants"] : parent && !(SECTIONS as readonly string[]).includes(parent) ? ["type", "default", "varies", "description", "min"] : ["description"]);
      return { kind, id, key, ...(int(g, 4) === 0 && key !== "type" && key !== "members" && key !== "traits" && key !== "variants" ? {} : { value: value(key) }) };
    }
    case "moveSchema": {
      const id = one(ids);
      const n = nodes.get(id);
      const near = n ? [...nodes.values()].filter((x) => x.parent === n.parent).map((x) => x.id) : ids;
      return { kind, id, after: sometimes(3, () => null, () => one(near)) };
    }
    case "renameId":
      return { kind, from: pick(g, ["a", "b", "c", "d", "zz"]), to: pick(g, ["a", "b", "é\"q", "e"]), ...(int(g, 2) === 0 ? { type: pick(g, ["Weapon", "Ammo"]) } : {}) };
    case "renameType":
    case "renameField":
      return { kind, id: one(ids), name: pick(g, [...names, "Beta", "other"]) };
    case "renameEnumMember":
      return { kind, enum: sometimes(6, () => one(ids), () => [...nodes.values()].find((n) => n.parent === "enums")?.id ?? "nope"), from: pick(g, ["fire", "ice", "très, froid"]), to: pick(g, ["frost", "ice", "a,b", ""]) };
  }
}

/** Ops of every kind, each of which applied (the refused ones left out), and the document after them. */
export function genAnyOps(g: Gen, base: Doc, prefix: string, max = 6): Op[] {
  let doc = cloneDoc(base);
  const ops: Op[] = [];
  let n = 0;
  for (let i = int(g, max); i > 0; i--) {
    const op = genAnyOp(g, doc, () => `${prefix}_${++n}`);
    const next = cloneDoc(doc);
    try {
      applyOp(next, op);
    } catch (e) {
      if (!(e instanceof OpError)) throw e;
      continue;
    }
    doc = next;
    ops.push(op);
  }
  return ops;
}
