// Changes to ask both cores for (docs/rust-core.md, step 5), and what each gives, to compare.

import { ApiError, type Change, type JsonValue, type Patch, type Sapwood } from "../api/sapwood.ts";
import type { SheetEdit } from "../api/sheetedit.ts";
import { OpError } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import type { SchemaPreview } from "../api/schemaPreview.ts";
import type { FieldDef, FieldType, RuleDef, Schema } from "../schema/model.ts";
import { resolveSchema } from "../schema/resolve.ts";
import { formatSchema, parseSchema } from "../schema/yaml.ts";
import { isRefusal, returnedFor, type RustWriter } from "../rust.ts";
import { linesToCsv, linesToXliff } from "../api/translators.ts";
import { int, pick as pickOf, type Gen } from "./edits.ts";
import { canonError, canonOps } from "./rust.ts";
import { FORMULAS, said, VALUES } from "./rust.world.ts";

/** One of these; undefined where there are none, as once every enum is removed. */
const pick = <T,>(g: Gen, xs: readonly T[]): T => (xs.length ? pickOf(g, xs) : (undefined as T));

export interface Call {
  name: string;
  args: Record<string, unknown>;
}

/** These of a call's arguments, where it has them. */
const opt = (args: Record<string, unknown>, ...keys: string[]): Record<string, never> => Object.fromEntries(keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]])) as Record<string, never>;

/** The same change asked of this core. */
function here(s: Sapwood, { name, args }: Call): unknown {
  switch (name) {
    case "patch":
      return s.apply(args["patches"] as Patch[]);
    case "ops":
      return s.applyOps(args["ops"] as Op[]);
    case "undo":
      return s.undo();
    case "redo":
      return s.redo();
    case "applySchema":
      return s.applySchema(args["yaml"] as string, { force: args["force"] === true });
    case "previewSchema":
      return s.previewSchema(args["yaml"] as string, { issues: args["issues"] !== false });
    case "previewRetire":
      return s.previewRetire(args["dimension"] as string, args["value"] as string);
    case "previewMove":
      return s.previewMove(args["ids"] as string[], args["pack"] as string, opt(args, "sheet"));
    case "reviewMove":
      return s.reviewMove(args["ids"] as string[], args["pack"] as string | null, opt(args, "sheet", "choices"));
    case "previewWizard":
      return s.previewWizard(args["wizard"] as string, args["params"] as Record<string, unknown>, opt(args, "cursor"));
    case "previewArchive":
      return s.previewArchive(args["experiment"] as string, args["winner"] as string);
    case "previewTranslations":
      return s.previewTranslations(args["locale"] as string, args["text"] as string, opt(args, "format"));
    case "checkRule":
      return s.checkRule(args["rule"] as RuleDef, args["yaml"] as string | undefined);
    default:
      throw new Error(`No change called ${name}`);
  }
}

const cells = (l: { sheet: string; cell: string }[]) => l.map((f) => `${f.sheet}!${f.cell}`).sort();
const preview = (p: SchemaPreview) => ({ ...p, formulas: cells(p.formulas) });

/** A move's report: the order its cells were written in, which formulas are listed in, means nothing. */
const order = (r: unknown): unknown => {
  const o = r as { lost?: { sheet: string; cell: string }[]; formulas?: { cell: { sheet: string; cell: string }; why: string }[]; report?: unknown } | null;
  if (o?.report) return { ...o, report: order(o.report) };
  if (!o?.lost) return r;
  return { ...o, lost: cells(o.lost), formulas: o.formulas!.map((f) => `${f.cell.sheet}!${f.cell.cell} ${f.why}`).sort() };
};

/** A change as comparable values: its ops in order, but for runs of cells. */
function canon(x: unknown): unknown {
  if (typeof x !== "object" || x === null) return x;
  x = order(JSON.parse(JSON.stringify(x)));
  if (typeof x !== "object" || x === null) return x;
  if ("changes" in x) return preview(JSON.parse(JSON.stringify(x)) as SchemaPreview);
  if (!("ops" in x)) return x;
  const c = JSON.parse(JSON.stringify(x)) as Change;
  return { ...c, ops: canonOps(c.ops), inverse: canonOps(c.inverse), formulas: c.formulas.map((f) => `${f.sheet}!${f.cell}`).sort() };
}

/** Translators' files are read here for both: the Rust core is given their lines. */
function forRust(args: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(args["patches"])) return { ...args, patches: (args["patches"] as Record<string, unknown>[]).map(forRust) };
  return typeof args["text"] === "string" ? returnedFor(args) : args;
}

/** What both cores make of a change: null for `here` where this core failed by accident. */
export function bothChanges(s: Sapwood, w: RustWriter, call: Call): { here: unknown; there: unknown } {
  let mine: unknown;
  // An edited schema's YAML is read and checked here for both: the Rust core is given what it says.
  let { args } = call;
  if (typeof args["yaml"] === "string") {
    const { schema, issues } = parseSchema(args["yaml"], { existing: s.project.doc.schema });
    if (issues.length || resolveSchema(schema).issues.length) {
      if (call.name !== "checkRule") return { here: 0, there: 0 };
      args = { ...args, yaml: undefined };
    } else args = { ...args, yaml: undefined, schema };
  }
  try {
    mine = canon(here(s, call));
  } catch (e) {
    if (e instanceof ApiError) mine = { refused: e.code, message: said(e.message) };
    else if (e instanceof OpError) mine = { refused: "op", message: canonError(e.message) };
    else return { here: null, there: (e as Error).stack };
  }
  const r = w.call(call.name, JSON.stringify(forRust(args)));
  return { here: mine, there: typeof r === "string" ? canon(JSON.parse(r)) : isRefusal(r) ? { refused: r.code, message: canonError(said(r.message)) } : r };
}

const IDS = ["a", "a", "b", "c", "n", "t", "A", "old", "fresh", "d", "e", "n1", "n2", "zz", "~s1.s1r7", "~s1.s1r8"];
const TYPES = ["Weapon", "Weapon", "Weapon", "Ammo", "Drop", "Config", "Nope"];
const FIELDS = [
  "power", "power", "title", "next", "also", "cost", "shape", "when", "wait", "code", "tags", "extra", "by", "element", "item", "n", "nope",
  "title@fr", "title@ja", "title@en", "tags@fr", "power@fr", "power@ios", "power@ios", "power@clientVersion>=1.4", "power@ios clientVersion>=1.4", "next@android", "title@ios", "cost@ios", "power@nope", "power@", "nope@ios", "@fr", "wait@web",
];
const JSONS: JsonValue[] = [
  null, null, 1, 2, 5, 60, 1.5, -1, true, false, "a", "b", "t", "zz", "x", "Axe", "fire", "2026-03-01", "2026-03-01T10:00:00+02:00", "30s", "", " ", "=C1", "'q", "12", "TRUE",
  ["a", "c"], ["x"], [], ["a", "b", "t"], [1], { currency: "gold", amount: 2 }, { currency: "x", nope: 1 }, { amount: 3, for: "b" }, { for: null }, { kind: "Box", w: 1, items: ["a"] }, { kind: "No" }, {}, { n: 1 }, { n: 1, s: "xy" },
  { $formula: "=C1+1" }, { $formula: '=ENTITY("a","Weapon").power' }, { $formula: "=BLANK()" }, { $formula: "=Z9" }, { $formula: "=T!AB12" }, { $formula: "=1+" }, { $formula: "nope" }, { $formula: 3 },
];
const PACKS = ["root", "dlc", "more", "extra", "dlc", "nope", "", "a/b", " spaced "];
const SHEETS = ["S", "S", "T", "U", "N", "Weapon", "Ammo", "New", "nope", "Drop"];
const PLACES: JsonValue[] = [null, "ios", "clientVersion>=1.4", "", "nope", ["ios"], ["ios", "android"], 3, "clientVersion<1.0", "android clientVersion<2.0", ["clientVersion>=1.4", ""]];

/** A value that fits a field, mostly. */
function fitting(g: Gen, s: Sapwood, t: FieldType, deep = 0): JsonValue {
  if (int(g, 11) === 0) return pick(g, JSONS);
  if (int(g, 9) === 0) return { $formula: pick(g, ["=C1+1", "=C2", '=B1', '="x"', "=BLANK()", "=Z9", "=T!AB12", '=ENTITY("a","Weapon").power', '="30s"', "=1/0"]) };
  if (int(g, 9) === 0) return null;
  const some = (n: number, f: () => JsonValue) => Array.from({ length: int(g, n) }, f);
  switch (t.kind) {
    case "int": return pick(g, [1, 2, 5, 60, 99, 4, 7]);
    case "float": return pick(g, [1, 2.5, 0.1]);
    case "bool": return pick(g, [true, false]);
    case "datetime": return pick(g, ["2026-03-01", "2026-03-01T10:00:00+02:00", "2026-11-14 18:00"]);
    case "duration": return pick(g, ["30s", "2h", 30, 1.5]);
    case "json": return pick(g, [{ n: 1 }, { n: 1, s: "xy" }, [1, 2], "t", 3, true]);
    case "enum": return pick(g, ["fire", "ice"]);
    case "ref": return pick(g, ["a", "b", "t", "c", "zz"]);
    case "list": return deep > 2 ? [] : some(3, () => fitting(g, s, t.of, deep + 1)).filter((x) => x !== null && typeof x !== "object");
    case "struct": {
      const fields = s.project.schema.structs.get(t.name)?.fields ?? [];
      return Object.fromEntries(fields.filter(() => int(g, 2)).map((f) => [f.name, deep > 2 ? null : fitting(g, s, f.type, deep + 1)]));
    }
    case "union": return pick(g, [{ kind: "Box", w: 1, items: ["a"] }, { kind: "Cost", currency: "x" }]);
    default: return pick(g, ["x", "ab", "Axe", "Bow", "1", "TRUE", "=q", "'q", "a\nb"]);
  }
}

function genFields(g: Gen, s: Sapwood, type: string | undefined, create: boolean): Record<string, JsonValue> {
  const f: Record<string, JsonValue> = {};
  const auto = type !== undefined && s.project.schema.types.get(type)?.def.ids === "auto";
  if (create ? int(g, 12) && (!auto || !int(g, 9)) : int(g, 9) === 0) f["$id"] = pick(g, ["n1", "n2", "n3", "n4", "n5", "n6", "a", "b", "A", "x@ios", "", 3, "fresh", " sp "]);
  const fields = s.project.schema.types.get(type ?? "")?.fields.map((x) => x.def) ?? [];
  for (let i = int(g, 3); i > 0; i--) {
    if (!fields.length || int(g, 11) === 0) f[pick(g, FIELDS)] = pick(g, JSONS);
    else {
      const x = pick(g, fields);
      const at = int(g, 3) ? "" : x.type.kind === "string" || x.type.kind === "list" ? pick(g, ["@fr", "@ja", "@ios", "@fr"]) : pick(g, ["@ios", "@android", "@clientVersion>=1.4", "@ios clientVersion>=1.4", "@clientVersion<2.0"]);
      f[x.name + at] = fitting(g, s, x.type);
    }
  }
  if (int(g, 6) === 0) f["$active"] = pick(g, [true, false, false, null, "x"]);
  if (int(g, 9) === 0) f["$keepHere"] = pick(g, [true, false, 1]);
  if (int(g, 7) === 0) f["$where"] = pick(g, PLACES);
  if (int(g, 7) === 0) f["$confirmed"] = pick(g, [["title@fr"], ["power@ios"], ["power@clientVersion>=1.4", "next@android"], ["nope"], ["title@ja"], "title@fr", ["power@nope"], [1]]);
  if (int(g, 25) === 0) f[pick(g, ["$type", "$pack", "$sheet", "$stale", "$odd"])] = "Weapon";
  return f;
}

/** One of the grid's edits. */
export function genSheetEdit(g: Gen): SheetEdit {
  const axis = pick(g, ["row", "col"] as const);
  const at = () => int(g, axis === "row" ? 15 : 12);
  const rect = () => ({ row: int(g, 12), col: int(g, 9), rows: 1 + int(g, 2), cols: 1 + int(g, 2) });
  const typed = () => String(int(g, 3) ? pick(g, [...VALUES, "a, b", "1, 2", "x,y,", "Wave 1", "Wave 2", "Wave 08", "Wave 09", "1", "2", "3.5"]) : pick(g, [...FORMULAS, "=SEQUENCE(20,3)", "=Z40", "=A1:B99"]));
  const format = () => pick(g, [null, { bold: true }, { bold: false }, { bg: "#fff", bold: true }, { bg: "" }, {}]);
  switch (int(g, 9)) {
    case 0:
      return { kind: "insert", axis, at: at(), count: int(g, 3) };
    case 1:
      return { kind: "remove", axis, from: at(), count: int(g, 3) };
    case 2:
      return { kind: "move", axis, from: at(), count: 1 + int(g, 2), to: at() };
    case 3:
      return { kind: "moveTo", axis, indices: Array.from({ length: int(g, 3) }, at), before: int(g, 5) ? at() : 20 + int(g, 5) };
    case 4: {
      const from = rect();
      const to = { ...from };
      if (int(g, 1)) to.rows += int(g, 3);
      else to.cols += int(g, 3);
      if (int(g, 4) === 0) (to.row = Math.max(0, from.row - 1)), (to.rows = from.rows + 1);
      return { kind: "fill", from, to: int(g, 6) ? to : rect() };
    }
    case 5:
      return { kind: "format", range: rect(), change: format() };
    case 6:
      return { kind: "columns", type: pick(g, TYPES), field: pick(g, ["also", "cost", "tags", "power", "shape", "nope", "title"]), to: pick(g, [{ kind: "whole" }, { kind: "split" }, { kind: "spread", columns: pick(g, [1, 2, 3, 0, 1.5, 200]) }, { kind: "none" }]) };
    case 7:
      return { kind: "addColumn", type: pick(g, TYPES), spec: pick(g, [...FIELDS, " power @ android ", "tags@ja", "code@web"]) };
    default:
      return {
        kind: "cells",
        cells: Array.from({ length: int(g, 4) }, () => ({ row: int(g, 5) ? int(g, 14) : 14 + int(g, 8), col: int(g, 5) ? int(g, 13) : 13 + int(g, 4), input: typed(), ...(int(g, 4) ? {} : { format: format() }) })),
      };
  }
}

/** A patch of any kind, right or wrong, of what the project has mostly. */
export function genPatch(g: Gen, s: Sapwood): Patch {
  const there = int(g, 9) ? s.project.project().entities : [];
  const e = there.length ? pick(g, there) : null;
  const id = e?.id ?? pick(g, IDS);
  const named = e ? { type: e.type } : int(g, 3) ? {} : { type: pick(g, TYPES) };
  const type = int(g, 5) ? named : {};
  const sheets = [...s.project.doc.sheets.values()];
  const packName = (id: string) => s.project.wb.packName(id);
  const packs = [...s.project.doc.packs.values()].map((p) => p.name);
  const aPack = () => (int(g, 6) ? pick(g, packs) : pick(g, PACKS));
  // A sheet there, by its name and pack; or any.
  const a = sheets.length && int(g, 7) ? pick(g, sheets) : null;
  const sheet = a?.name ?? pick(g, SHEETS);
  const pack = a ? { pack: packName(a.pack) } : int(g, 2) ? {} : { pack: pick(g, PACKS) };
  const beside = () => (a && int(g, 4) ? (pick(g, sheets.filter((x) => x.pack === a.pack)).name) : pick(g, SHEETS));
  const newName = () => pick(g, ["New", "New2", "Q", "a!b", "", ...SHEETS]);
  const p = ((): object => {
    switch (int(g, 34)) {
      case 25: case 26: case 27: case 28: case 29: case 30:
        return genArms(g, s, id, named.type);
      case 31:
        return { op: pick(g, ["commentOut", "uncomment"]), id, ...type };
      case 32:
        return { op: "moveEntities", ...genMove(g, s) };
      case 33:
        return { op: "runWizard", ...genWizard(g, s) };
      case 34:
        return { op: "importTranslations", ...genReturned(g, s) };
      case 0: case 1: case 2: case 3: case 4: case 5:
        return { op: "set", id, ...type, fields: genFields(g, s, named.type, false), ...(int(g, 2) ? {} : { force: true }) };
      case 6: case 7: case 8: {
        const t = pick(g, TYPES);
        return { op: "create", type: t, fields: genFields(g, s, t, true), ...(int(g, 1) ? {} : pack), ...(int(g, 2) || (a && a.kind !== "data") ? {} : { sheet, ...pack }), ...(int(g, 4) ? {} : { after: int(g, 1) ? id : { id, ...named } }) };
      }
      case 9:
        return { op: "delete", id, ...type };
      case 10: case 11: {
        const fields = Object.fromEntries(Array.from({ length: 1 + int(g, 2) }, (): [string, JsonValue] => {
          const all = s.project.schema.types.get("Config")?.fields.map((x) => x.def) ?? [];
          const f = all.length && int(g, 7) ? pick(g, all) : undefined;
          return f ? [f.name, fitting(g, s, f.type)] : [pick(g, ["first", "cost", "on", "nope", "$id"]), pick(g, JSONS)];
        }));
        return { op: "setSingleton", type: int(g, 9) ? "Config" : pick(g, ["Weapon", "Nope"]), fields, ...(int(g, 2) ? {} : { force: true }) };
      }
      case 12:
        return pick(g, [{ op: "createPack", name: pick(g, ["extra", "q", "r", ...PACKS]), ...(int(g, 1) ? { parent: aPack() } : {}) }, { op: "renamePack", name: aPack(), to: pick(g, ["extra", "q", "r", ...PACKS]) }, { op: "movePack", name: aPack(), parent: aPack() }]);
      case 13:
        return { op: "createSheet", name: newName(), ...pack, ...(int(g, 2) ? {} : { kind: pick(g, ["data", "scratch", "arm"]) }) };
      case 14:
        return pick(g, [{ op: "renameSheet", name: sheet, to: newName(), ...pack }, { op: "moveSheet", name: sheet, to: aPack(), ...pack }]);
      case 15:
        return int(g, 2) ? { op: "orderSheet", name: sheet, after: int(g, 3) ? beside() : null, ...pack } : { op: "orderPack", name: aPack(), after: int(g, 3) ? aPack() : null };
      case 16:
        return int(g, 3) ? { op: "deleteSheet", name: sheet, ...pack } : { op: "deletePack", name: aPack() };
      case 17: {
        const { dimension, value } = genValue(g, s);
        return pick(g, [
          { op: "addVariantValue", dimension, value: int(g, 2) ? pick(g, ["de", "3.0", "steam", "1.0"]) : value },
          { op: "setVariantState", dimension, value, state: pick(g, ["active", "deprecated", "deprecated", "gone"]), ...(int(g, 2) ? {} : { retireAfter: pick(g, ["2027-03-01", null, ""]) }) },
          { op: "retireVariantValue", dimension, value },
        ]);
      }
      default:
        return { op: "sheet", sheet, ...pack, edit: genSheetEdit(g) };
    }
  })();
  return p as Patch;
}

/** A change to an experiment, or in one of its arms. */
function genArms(g: Gen, s: Sapwood, id: string, type: string | undefined): object {
  const all = [...s.project.doc.experiments.values()];
  const x = all.length && int(g, 9) ? pick(g, all) : undefined;
  const a = x?.arms.length && int(g, 14) ? pick(g, x.arms).name : pick(g, ["control", "nope", " Cheap "]);
  const experiment = x?.name ?? pick(g, ["nope", "price", " PRICE "]);
  const arm = `${experiment}/${a}`;
  const there = s.project.doc.experiments.size && int(g, 2) ? s.project.armRows(x?.arms.find((y) => y.name === a)?.id ?? "").flatMap((r) => (r.entity?.id ? [r.entity] : [])) : [];
  // One of the arm's own rows, or one of the base's.
  const e = there.length ? pick(g, there) : undefined;
  const of = { id: e?.id ?? id, ...(int(g, 3) ? ((e?.type ?? type) ? { type: e?.type ?? type } : {}) : {}) };
  const inArm = (create: boolean): Record<string, JsonValue> => Object.fromEntries(Object.entries(genFields(g, s, create ? type ?? "Weapon" : e?.type ?? type, create)).filter(([k]) => !k.startsWith("$") || (create && k === "$id") || k === "$confirmed" ? !create || k !== "$confirmed" : int(g, 14) === 0));
  switch (int(g, 15)) {
    case 0: case 1: case 2: case 3: case 4:
      return { op: "set", arm, ...of, fields: inArm(false), ...(int(g, 2) ? {} : { force: true }) };
    case 5: case 6:
      return { op: "create", arm, type: type ?? "Weapon", fields: inArm(true) };
    case 7: case 8:
      return { op: "delete", arm, ...of };
    case 9:
      return { op: "restoreInArm", arm, ...of };
    case 10:
      return { op: "copyToArm", arm, ...of, field: pick(g, FIELDS) };
    case 11:
      return { op: "createExperiment", name: pick(g, ["third", "price", " new ", "", "a/b"]), arms: pick(g, [["b"], ["b", "c"], ["control"], [], "b", ["b", "B"]]) };
    case 12: case 13:
      return { op: "setExperiment", experiment, ...pick(g, [{ state: "live" }, { state: "draft" }, { state: "archived" }, { name: "renamed" }, { arms: ["cheap", "extra"] }, { arms: ["Dear"], name: " again " }, { arms: [] }, {}]) };
    case 14:
      return int(g, 2) ? { op: "promoteArm", experiment, arm: a } : { op: "discardExperiment", experiment };
    default:
      return { op: "archiveExperiment", experiment, winner: int(g, 3) ? a : "control" };
  }
}

/** Some entities, and where to. */
function genMove(g: Gen, s: Sapwood): { ids: JsonValue[]; pack: string; sheet?: string } {
  const all = s.project.project().entities.filter((e) => e.id !== null);
  const ids = Array.from({ length: int(g, 12) ? 1 + int(g, 2) : 0 }, (): JsonValue => {
    const e = all.length && int(g, 9) ? pick(g, all) : undefined;
    return e ? (int(g, 2) ? { id: e.id!, type: e.type } : e.id!) : pick(g, ["a", "zz", { id: "a" }, { id: "a", type: "Nope" }] as JsonValue[]);
  });
  return { ids, pack: int(g, 9) ? pick(g, [...s.project.doc.packs.values()]).name : pick(g, PACKS), ...(int(g, 4) ? {} : { sheet: pick(g, SHEETS) }) };
}

function genWizard(g: Gen, s: Sapwood): { wizard: string; params: Record<string, JsonValue>; cursor?: JsonValue } {
  if (int(g, 2) === 0) {
    const cursor = { sheet: pick(g, ["S", "S", "T", "N", "nope"]), row: pick(g, [1, 3, 6, 20, 0, 1.5]), ...(int(g, 3) ? {} : { pack: pick(g, PACKS) }) };
    return { wizard: "Here", params: { id: pick(g, ["w", "a", "x y", ""]), ...(int(g, 1) ? { n: pick(g, ["4", 2, "x", ""]) } : {}) }, ...(int(g, 4) ? { cursor } : {}) };
  }
  const params: Record<string, JsonValue> = { key: pick(g, ["one", "two", "three", "a", "", "X"]), items: pick(g, [["fire"], ["ice", "fire"], ["fire", "zz"], [], "fire", ["fire", "fire"]] as JsonValue[]) };
  if (int(g, 1)) params["power"] = pick(g, ["5", 7, "x", null, " ", 1.5]);
  if (int(g, 1)) params["boss"] = pick(g, [true, false, "TRUE", ""]);
  if (int(g, 1)) params["pack"] = int(g, 4) ? pick(g, [...s.project.doc.packs.values()]).name : "nope";
  if (int(g, 14) === 0) params["odd"] = 1;
  return { wizard: int(g, 14) ? "Set" : "Nope", params };
}

/** A translator's file: what there is to translate, some of it done. */
function genReturned(g: Gen, s: Sapwood): { locale: string; text: string; format?: string } {
  const locale = pick(g, ["fr", "fr", "ja", "ja", "en", "xx"]);
  const text = ((): string => {
    if (int(g, 14) === 0) return pick(g, ["", "id,nope\n", "<xliff", "x"]);
    let lines: ReturnType<Sapwood["translationLines"]> = [];
    try {
      lines = s.translationLines(locale);
    } catch {
      // not a locale to translate into
    }
    const done = lines.map((l): (typeof lines)[number] => ({ ...l, ...(int(g, 2) ? { target: pick(g, ["Un", "Deux", "[\"x\"]", l.target, l.target, ""]) } : {}), ...(int(g, 9) ? {} : { hash: "0" }), ...(int(g, 14) ? {} : { id: "zz" }), ...(int(g, 14) ? {} : { field: pick(g, ["power", "nope"]) }), state: pick(g, ["done" as const, l.state]) }));
    return int(g, 2) ? linesToCsv(done) : linesToXliff(done, "en", locale);
  })();
  return { locale, text, ...(int(g, 4) ? {} : { format: pick(g, ["csv", "xliff"]) }) };
}

/** What a change would do, asked without making it. */
export function genPreview(g: Gen, s: Sapwood): Call {
  const experiment = pick(g, [...[...s.project.doc.experiments.values()].map((x) => x.name), "price"]);
  switch (int(g, 6)) {
    case 0: case 1:
      return { name: "previewMove", args: { ...genMove(g, s) } };
    case 2: case 3: {
      const keys = s.project.project().entities.map((e) => `${e.type}:${e.id}`);
      const choices = Object.fromEntries(keys.filter(() => int(g, 3) === 0).map((k) => [k, int(g, 1) > 0]));
      const m = genMove(g, s);
      return { name: "reviewMove", args: { ...m, pack: int(g, 3) ? m.pack : null, choices } };
    }
    case 4:
      return { name: "previewWizard", args: { ...genWizard(g, s) } };
    case 5:
      return { name: "previewTranslations", args: { ...genReturned(g, s) } };
    default:
      return { name: "previewArchive", args: { experiment, winner: pick(g, ["cheap", "dear", "more", "control", "b", "nope"]) } };
  }
}

/** A dimension and one of its values, mostly. */
export function genValue(g: Gen, s: Sapwood): { dimension: string; value: string } {
  const dims = s.project.doc.schema.dimensions;
  const d = dims.length ? pick(g, dims) : undefined;
  if (!d || int(g, 9) === 0) return { dimension: pick(g, ["locale", "platform", "nope"]), value: pick(g, ["fr", "nope", "1.0"]) };
  // Mostly the oldest version: the one that may be retired.
  return { dimension: d.name, value: (d.ordered && int(g, 2) ? d.values[0] : pick(g, d.values)) ?? "" };
}

const NEW_TYPES = ["int", "string", "bool", "float", "list<int>", "list<string>", "ref<Weapon>", "struct<Cost>", "enum<Element>", "json", "duration"];

/** The schema edited, in one or several ways, as YAML: right or wrong. */
export function genSchema(g: Gen, s: Sapwood): string {
  const x: Schema = structuredClone(s.project.doc.schema);
  const owners = () => [...x.types, ...x.traits, ...x.structs];
  const text: ((t: string) => string)[] = [];
  const word = (from: string, to: string) => text.push((t) => t.replace(new RegExp(`(?<![\\w-])${from}(?![\\w-])`, "g"), to));
  const swap = <T>(l: T[], i: number, j: number) => ([l[i], l[j]] = [l[j]!, l[i]!]);
  for (let i = int(g, 2); i >= 0; i--) {
    const o = pick(g, owners());
    if (!o) break;
    const f: FieldDef | undefined = o.fields.length ? pick(g, o.fields) : undefined;
    switch (int(g, 16)) {
      case 0: case 1:
        if (f) f.name = pick(g, ["power", "title", "renamed", "other", "label", "cost"]);
        break;
      case 2:
        // Two fields swap names, or three go round.
        if (o.fields.length > 2) {
          const [a, b, c] = [f!, pick(g, o.fields), pick(g, o.fields)];
          [a.name, b.name, c.name] = [b.name, c.name, a.name];
        }
        break;
      case 3: {
        const [a, b] = [pick(g, [o, ...owners(), ...x.enums]).name, pick(g, ["Gun", "Thing", "Cost", "Weapon", "Ammo", "Zed"])];
        if (![...owners(), ...x.enums, ...x.unions].some((d) => d.name === b)) word(a, b);
        else if (int(g, 1) && a !== b) word(a, "Aside"), word(b, a), word("Aside", b);
        break;
      }
      case 4: {
        const e = pick(g, x.enums);
        if (e?.members.length) pick(g, e.members).name = pick(g, ["fire", "hot", "water", "ice"]);
        break;
      }
      case 5: case 6:
        if (f) o.fields.splice(o.fields.indexOf(f), 1);
        break;
      case 7: case 8: {
        const type = pick(g, NEW_TYPES);
        const name = pick(g, ["extra2", "power", "count", "words", "label"]);
        o.fields.splice(int(g, o.fields.length), 0, { id: "", name, type: parseSchema(`types: { T: { fields: { a: "${type}" } } }`).schema.types[0]!.fields[0]!.type, ...(type.includes("string") && int(g, 1) ? { varies: ["locale"] } : type === "int" && int(g, 1) ? { varies: ["platform"] } : {}) });
        break;
      }
      case 9:
        if (f) {
          if (f.varies) delete f.varies;
          else f.varies = pick(g, [["locale"], ["platform"], ["platform"], ["clientVersion"]]);
        }
        break;
      case 10:
        if (f) Object.assign(f, pick(g, [{ required: true }, { description: "said \"so\"" }, { default: 3 }, { type: { kind: "string" } }, { type: { kind: "int" } }, { min: 3 }]));
        break;
      case 11: {
        const l: unknown[] = pick(g, [x.types, x.traits, x.structs, x.enums, x.rules, x.unions, o.fields, o.fields]);
        if (l.length > 1) swap(l, int(g, l.length - 1), int(g, l.length - 1));
        break;
      }
      case 12: {
        const l: unknown[] = pick(g, [x.types, x.types, x.rules, x.enums, x.unions]);
        if (l.length > 1) l.splice(int(g, l.length - 1), 1);
        break;
      }
      case 13:
        x.types.splice(int(g, x.types.length), 0, { id: "", name: pick(g, ["Extra", "More", "Gun"]), traits: int(g, 1) ? ["Hit"] : [], fields: [{ id: "", name: "label", type: { kind: "string" }, ...(int(g, 1) ? { varies: ["locale"] } : {}) }] });
        break;
      case 14: {
        const d = pick(g, x.dimensions);
        if (d) int(g, 2) ? d.values.push(pick(g, ["de", "3.0", "steam"])) : d.values.splice(int(g, d.values.length - 1), 1);
        break;
      }
      case 15:
        x.rules.push(genRule(g, ""));
        break;
      default: {
        const t = pick(g, x.types);
        if (t) Object.assign(t, pick(g, [{ idPattern: "^[a-z]+$" }, { description: "x" }, { idScope: "universal" }, { traits: [] }, { traits: ["Hit"] }]));
      }
    }
  }
  return text.reduce((t, f) => f(t), formatSchema(x));
}

export function genRule(g: Gen, id = "r9"): RuleDef {
  const type = pick(g, [undefined, "Weapon", "Hit", "Ammo", "Nope"]);
  return { id, ...(type ? { type } : {}), severity: pick(g, ["error", "warning"]), message: "it's odd", expr: pick(g, ["=power < 5", "=LEN(title) > 2", "=1/power > 0", "=1+", "=COUNTA(ENTITIES(\"Weapon\")) < 3", "=power", '=title <> "Axe"', '="x"', "=nope = 1", "=ISBLANK(next)"]) };
}

/** A schema change, or what one would do. */
export function genSchemaCall(g: Gen, s: Sapwood): Call {
  const k = int(g, 9);
  if (k < 5) return { name: "applySchema", args: { yaml: genSchema(g, s), force: int(g, 2) > 0 } };
  if (k < 7) return { name: "previewSchema", args: { yaml: genSchema(g, s), ...(int(g, 1) ? { issues: false } : {}) } };
  if (k < 8) return { name: "previewRetire", args: { ...genValue(g, s) } };
  return { name: "checkRule", args: { rule: genRule(g), ...(int(g, 1) ? { yaml: genSchema(g, s) } : {}) } };
}
