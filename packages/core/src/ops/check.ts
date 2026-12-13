// Ops from outside (a browser, over HTTP), checked for shape before anything applies them.
// applyOp trusts its input: an op with a missing field could fail halfway through, or a
// formula with a made-up node could reach the engine. checkOps refuses anything that isn't
// exactly an Op, with the place it went wrong, and copies only the fields an Op has.
//
// Schema ops aren't taken here: schema changes come as YAML (Sapwood.applySchema), which
// checks them as a schema.

import { durationSeconds } from "../formula/time.ts";
import type { Content } from "../formula/content.ts";
import type { BoundPoint, Expr } from "../formula/bind.ts";
import { ERROR_CODES, type BinOp, type ErrorCode, type Literal } from "../formula/parse.ts";
import type { Layout, LayoutColumn } from "../project/layout.ts";
import { isRowFlag, OpError, type Format, type SheetContents } from "./doc.ts";
import type { Op } from "./ops.ts";

/** Op kinds that change the schema. */
export const SCHEMA_OP_KINDS: ReadonlySet<Op["kind"]> = new Set(["addSchema", "removeSchema", "setSchema", "moveSchema", "renameType", "renameField", "renameEnumMember"]);
/** Op kinds that make, remove or rename packs: a Developer's (DESIGN §11.2). */
export const PACK_OP_KINDS: ReadonlySet<Op["kind"]> = new Set(["createPack", "removePack", "renamePack", "setPackParent", "orderPack"]);

const MAX_DEPTH = 200;
const BIN_OPS: ReadonlySet<string> = new Set<BinOp>(["+", "-", "*", "/", "^", "&", "=", "<>", "<", ">", "<=", ">="]);
const ERRORS: ReadonlySet<string> = new Set<string>(ERROR_CODES);

type Obj = Record<string, unknown>;

class At {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  in(k: string | number): At {
    return new At(typeof k === "number" ? `${this.path}[${k}]` : `${this.path}.${k}`);
  }
}

function fail(at: At, what: string): never {
  throw new OpError(`${at.path}: ${what}`);
}

function obj(x: unknown, at: At): Obj {
  if (x === null || typeof x !== "object" || Array.isArray(x)) fail(at, "expected an object");
  return x as Obj;
}
function str(o: Obj, k: string, at: At): string {
  const v = o[k];
  if (typeof v !== "string" || v === "") fail(at.in(k), "expected a non-empty string");
  return v;
}
function strOrNull(o: Obj, k: string, at: At): string | null {
  return o[k] === null ? null : str(o, k, at);
}
function bool(o: Obj, k: string, at: At): boolean {
  const v = o[k];
  if (typeof v !== "boolean") fail(at.in(k), "expected true or false");
  return v;
}
function oneOf<T extends string>(o: Obj, k: string, xs: readonly T[], at: At): T {
  const v = o[k];
  if (!xs.includes(v as T)) fail(at.in(k), `expected one of ${xs.join(", ")}`);
  return v as T;
}
function ids(o: Obj, k: string, at: At, mayBeEmpty = false): string[] {
  const v = o[k];
  if (!Array.isArray(v) || (v.length === 0 && !mayBeEmpty)) fail(at.in(k), mayBeEmpty ? "expected a list of IDs" : "expected a non-empty list of IDs");
  return v.map((x, i) => {
    if (typeof x !== "string" || x === "") fail(at.in(k).in(i), "expected an ID");
    return x;
  });
}

function point(x: unknown, at: At): BoundPoint {
  const o = obj(x, at);
  const row = o.row === null ? null : str(o, "row", at);
  const col = o.col === null ? null : str(o, "col", at);
  return { row, col, rowAbs: bool(o, "rowAbs", at), colAbs: bool(o, "colAbs", at) };
}

function expr(x: unknown, at: At, depth: number): Expr {
  if (depth > MAX_DEPTH) fail(at, "formula nested too deeply");
  const o = obj(x, at);
  const sub = (k: string) => expr(o[k], at.in(k), depth + 1);
  switch (o.k) {
    case "num":
      if (typeof o.v !== "number" || !Number.isFinite(o.v)) fail(at.in("v"), "expected a finite number");
      return { k: "num", v: o.v };
    case "dur":
      if (typeof o.text !== "string" || durationSeconds(o.text) === null) fail(at.in("text"), "expected a duration, such as 1h 5m");
      return { k: "dur", text: o.text as string };
    case "str":
      if (typeof o.v !== "string") fail(at.in("v"), "expected a string");
      return { k: "str", v: o.v };
    case "bool":
      return { k: "bool", v: bool(o, "v", at) };
    case "err":
      if (!ERRORS.has(o.v as string)) fail(at.in("v"), "expected an error code");
      return { k: "err", v: o.v as ErrorCode };
    case "ref":
      return { k: "ref", sheet: str(o, "sheet", at), explicit: bool(o, "explicit", at), p: point(o.p, at.in("p")), ...(o.spill === true ? { spill: true as const } : {}) };
    case "omit":
      return { k: "omit" };
    case "array": {
      if (!Array.isArray(o.rows) || o.rows.length === 0) fail(at.in("rows"), "expected rows of values");
      const rows = (o.rows as unknown[]).map((r, i) => {
        if (!Array.isArray(r) || r.length === 0) fail(at.in("rows").in(i), "expected a row of values");
        return (r as unknown[]).map((x, j) => {
          const v = expr(x, at.in("rows").in(i).in(j), depth + 1);
          if (v.k !== "num" && v.k !== "str" && v.k !== "bool" && v.k !== "err") fail(at.in("rows").in(i).in(j), "expected a number, text, TRUE/FALSE or an error");
          return v as Literal;
        });
      });
      if (rows.some((r) => r.length !== rows[0]!.length)) fail(at.in("rows"), "expected rows as long as each other");
      return { k: "array", rows };
    }
    case "range":
      return { k: "range", sheet: str(o, "sheet", at), explicit: bool(o, "explicit", at), a: point(o.a, at.in("a")), b: point(o.b, at.in("b")) };
    case "name":
      return { k: "name", name: str(o, "name", at) };
    case "call": {
      const fn = str(o, "fn", at);
      if (!Array.isArray(o.args)) fail(at.in("args"), "expected a list");
      return { k: "call", fn, args: o.args.map((a, i) => expr(a, at.in("args").in(i), depth + 1)) };
    }
    case "bin":
      if (!BIN_OPS.has(o.op as string)) fail(at.in("op"), "expected an operator");
      return { k: "bin", op: o.op as BinOp, l: sub("l"), r: sub("r") };
    case "neg":
      return { k: "neg", e: sub("e") };
    case "pct":
      return { k: "pct", e: sub("e") };
    case "field":
      return { k: "field", e: sub("e"), field: str(o, "field", at) };
    default:
      return fail(at.in("k"), "expected a formula node");
  }
}

function content(x: unknown, at: At): Content {
  if (x === null) return null;
  const o = obj(x, at);
  if ("v" in o) {
    const v = o.v;
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return { v };
    return fail(at.in("v"), "expected text, a finite number, or true or false");
  }
  if ("f" in o) return { f: expr(o.f, at.in("f"), 0) };
  if ("bad" in o) {
    if (typeof o.bad !== "string" || typeof o.message !== "string" || !ERRORS.has(o.code as string)) fail(at, "expected { bad, code, message }");
    return { bad: o.bad, code: o.code as ErrorCode, message: o.message };
  }
  return fail(at, "expected null, { v }, { f } or { bad, code, message }");
}

function format(x: unknown, at: At): Format | null {
  if (x === null) return null;
  const o = obj(x, at);
  const f: Format = {};
  for (const [k, v] of Object.entries(o)) {
    if (typeof v !== "string" && typeof v !== "boolean" && !(typeof v === "number" && Number.isFinite(v))) fail(at.in(k), "expected text, a number, or true or false");
    f[k] = v;
  }
  return f;
}

function layout(x: unknown, at: At): Layout | null {
  if (x === null) return null;
  if (!Array.isArray(x)) return fail(at, "expected a list of columns, or null");
  return x.map((c, i) => {
    const a = at.in(i);
    const o = obj(c, a);
    if (!Array.isArray(o.path) || o.path.some((p) => typeof p !== "string" || p === "")) fail(a.in("path"), "expected a list of field IDs");
    const col: LayoutColumn = { col: str(o, "col", a), field: str(o, "field", a), path: [...(o.path as string[])] };
    if (o.index !== undefined) {
      if (!Number.isInteger(o.index) || (o.index as number) < 0) fail(a.in("index"), "expected a whole number, 0 or more");
      col.index = o.index as number;
    }
    // A translation's locale (§15.5) and an override's condition (§15.2).
    for (const k of ["locale", "condition"] as const)
      if (o[k] !== undefined) {
        if (typeof o[k] !== "string" || o[k] === "") fail(a.in(k), "expected text");
        col[k] = o[k] as string;
      }
    return col;
  });
}

/** A removed sheet's contents, as an undo brings them back (doc.ts, SheetContents). */
function contents(x: unknown, at: At): SheetContents {
  const o = obj(x, at);
  const axis = (k: string) => {
    const a = obj(o[k], at.in(k));
    const order = ids(a, "order", at.in(k), true);
    const dead = ids(a, "dead", at.in(k), true);
    const known = new Set(order);
    for (const id of dead) if (!known.has(id)) fail(at.in(k).in("dead"), `${id} isn't in the order`);
    return { order, dead };
  };
  const pairs = (k: string): [string, unknown][] => {
    const v = o[k];
    if (!Array.isArray(v)) return fail(at.in(k), "expected a list of [key, value] pairs");
    return v.map((p, i) => {
      if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== "string") return fail(at.in(k).in(i), "expected [key, value]");
      return [p[0], p[1]];
    });
  };
  return {
    rows: axis("rows"),
    cols: axis("cols"),
    cells: pairs("cells").map(([k, v], i) => [k, content(v, at.in("cells").in(i).in(1))]),
    formats: pairs("formats").map(([k, v], i) => [k, format(v, at.in("formats").in(i).in(1)) ?? {}]),
    layouts: pairs("layouts").map(([k, v], i) => [k, layout(v, at.in("layouts").in(i).in(1)) ?? []]),
    rowFlags: pairs("rowFlags").map(([k, v], i) => {
      if (!Array.isArray(v) || !v.every(isRowFlag)) return fail(at.in("rowFlags").in(i).in(1), "expected a list of row flags");
      return [k, [...v]];
    }),
  };
}

function op(x: unknown, at: At): Op {
  const o = obj(x, at);
  const kind = o.kind;
  const sheet = () => str(o, "sheet", at);
  const axis = () => oneOf(o, "axis", ["row", "col"] as const, at);
  const hidden = () => {
    if (o.hidden === undefined) return {};
    if (o.hidden !== true) fail(at.in("hidden"), "expected true, or nothing");
    return { hidden: true as const };
  };
  switch (kind) {
    case "setCell":
      return { kind, sheet: sheet(), row: str(o, "row", at), col: str(o, "col", at), content: content(o.content, at.in("content")), ...hidden() };
    case "setFormat":
      return { kind, sheet: sheet(), row: str(o, "row", at), col: str(o, "col", at), format: format(o.format, at.in("format")), ...hidden() };
    case "insert":
    case "move":
      return { kind, sheet: sheet(), axis: axis(), after: strOrNull(o, "after", at), ids: ids(o, "ids", at) };
    case "delete":
    case "purge":
    case "restore":
      return { kind, sheet: sheet(), axis: axis(), ids: ids(o, "ids", at) };
    case "createSheet":
      return {
        kind, sheet: sheet(), name: str(o, "name", at), pack: str(o, "pack", at), sheetKind: oneOf(o, "sheetKind", ["data", "scratch", "arm"] as const, at),
        ...(o.after !== undefined ? { after: strOrNull(o, "after", at) } : {}),
        ...(o.contents !== undefined ? { contents: contents(o.contents, at.in("contents")) } : {}),
      };
    case "removeSheet":
      return { kind, sheet: sheet() };
    case "orderSheet":
      return { kind, sheet: sheet(), after: strOrNull(o, "after", at) };
    case "renameSheet":
      return { kind, sheet: sheet(), name: str(o, "name", at) };
    case "setSheetPack":
      return { kind, sheet: sheet(), pack: str(o, "pack", at) };
    case "setLayout":
      return { kind, sheet: sheet(), type: str(o, "type", at), layout: layout(o.layout, at.in("layout")) };
    case "setRowFlag": {
      const on = o.on;
      if (typeof on !== "boolean") return fail(at.in("on"), "expected true or false");
      if (!isRowFlag(o.flag)) return fail(at.in("flag"), 'expected "keepHere" or "wizard:<name>"');
      return { kind, sheet: sheet(), row: str(o, "row", at), flag: o.flag, on };
    }
    case "createPack":
      return { kind, pack: str(o, "pack", at), name: str(o, "name", at), parent: str(o, "parent", at), ...(o.after !== undefined ? { after: strOrNull(o, "after", at) } : {}) };
    case "orderPack":
      return { kind, pack: str(o, "pack", at), after: strOrNull(o, "after", at) };
    case "removePack":
      return { kind, pack: str(o, "pack", at) };
    case "renamePack":
      return { kind, pack: str(o, "pack", at), name: str(o, "name", at) };
    case "setPackParent":
      return { kind, pack: str(o, "pack", at), parent: str(o, "parent", at) };
    case "createExperiment":
      return { kind, experiment: str(o, "experiment", at), name: str(o, "name", at), state: oneOf(o, "state", ["draft", "live", "archived"] as const, at), arms: arms(o.arms, at.in("arms")), ...(o.after !== undefined ? { after: strOrNull(o, "after", at) } : {}) };
    case "removeExperiment":
      return { kind, experiment: str(o, "experiment", at) };
    case "setExperiment":
      return {
        kind, experiment: str(o, "experiment", at),
        ...(o.name !== undefined ? { name: str(o, "name", at) } : {}),
        ...(o.state !== undefined ? { state: oneOf(o, "state", ["draft", "live", "archived"] as const, at) } : {}),
        ...(o.arms !== undefined ? { arms: arms(o.arms, at.in("arms")) } : {}),
      };
    case "renameId":
      return o.type === undefined ? { kind, from: str(o, "from", at), to: str(o, "to", at) } : { kind, from: str(o, "from", at), to: str(o, "to", at), type: str(o, "type", at) };
    default:
      if (SCHEMA_OP_KINDS.has(kind as Op["kind"])) return fail(at.in("kind"), `${String(kind)} changes the schema: send the schema as YAML instead`);
      return fail(at.in("kind"), "not an op");
  }
}

/** An experiment's arms: `[{ id, name }]`. */
function arms(x: unknown, at: At): { id: string; name: string }[] {
  if (!Array.isArray(x)) return fail(at, "expected a list of arms");
  return x.map((a, i) => {
    if (!a || typeof a !== "object" || Array.isArray(a)) return fail(at.in(i), "expected { id, name }");
    return { id: str(a as Obj, "id", at.in(i)), name: str(a as Obj, "name", at.in(i)) };
  });
}

/** The ops in `x`, checked and copied; an OpError naming the first thing wrong otherwise. */
export function checkOps(x: unknown): Op[] {
  if (!Array.isArray(x)) throw new OpError("ops: expected a list of ops");
  return x.map((o, i) => op(o, new At(`ops[${i}]`)));
}
