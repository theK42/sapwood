// Cell parsing (DESIGN §5.3): turn what a bound cell holds into a typed field value.
//
// A cell's value comes from the formula engine: a literal the user typed (already
// read as a number, boolean or text), or a formula result. Lists, structs, unions and
// json fields hold JSON text in one cell; their elements are parsed from JSON values.
//
// Parsing checks the shape only: "is this an int?". Constraints such as min, max and
// whether a ref's target exists are validation's job.

import { durationSeconds, isoMs, isoText } from "../formula/time.ts";
import { formatNumber, type Scalar } from "../formula/values.ts";
import type { FieldDef, FieldType } from "../schema/model.ts";

import type { ResolvedSchema } from "../schema/resolve.ts";

/** A reference to an entity by ID. Kept distinct from text so export can shape it (§10.2). */
export class Ref {
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
}

/** The value of a `json` field: any JSON, kept as is. */
export class Json {
  readonly value: unknown;
  constructor(value: unknown) {
    this.value = value;
  }
}

export type FieldValue = string | number | boolean | Ref | Json | FieldValue[] | { [field: string]: FieldValue };

export type Parsed = { ok: true; value: FieldValue } | { ok: false; message: string };

const ok = (value: FieldValue): Parsed => ({ ok: true, value });
const fail = (message: string): Parsed => ({ ok: false, message });

/** Parse a JSON value as a field type: list elements, struct fields, union variants. */
export function parseJson(schema: ResolvedSchema, type: FieldType, j: unknown, path = ""): Parsed {
  const at = (p: string, r: Parsed): Parsed => (r.ok || !p ? r : fail(`${p}: ${r.message}`));
  switch (type.kind) {
    case "string":
      return typeof j === "string" ? ok(j) : at(path, fail(`Expected text, got ${showJson(j)}`));
    case "int":
    case "float":
      return typeof j === "number" ? at(path, number(type.kind, j)) : at(path, fail(`Expected a number, got ${showJson(j)}`));
    case "bool":
      return typeof j === "boolean" ? ok(j) : at(path, fail(`Expected true or false, got ${showJson(j)}`));
    case "enum":
      return typeof j === "string" ? at(path, enumMember(schema, type.name, j)) : at(path, fail(`Expected a member name, got ${showJson(j)}`));
    case "ref":
      return typeof j === "string" && j !== "" ? ok(new Ref(j)) : at(path, fail(`Expected an ID, got ${showJson(j)}`));
    case "datetime":
      return typeof j === "string" ? at(path, datetime(j)) : at(path, fail(`Expected a date, got ${showJson(j)}`));
    case "duration":
      if (typeof j === "number") return ok(j); // inside JSON, durations are seconds, as exported
      return typeof j === "string" ? at(path, duration(j)) : at(path, fail(`Expected a duration, got ${showJson(j)}`));
    case "json":
      return ok(new Json(j));
    case "list": {
      if (!Array.isArray(j)) return at(path, fail(`Expected a list, got ${showJson(j)}`));
      const out: FieldValue[] = [];
      for (const [i, x] of j.entries()) {
        const r = parseJson(schema, type.of, x, `${path}[${i}]`);
        if (!r.ok) return r;
        out.push(r.value);
      }
      return ok(out);
    }
    case "struct": {
      const s = schema.structs.get(type.name);
      if (!s) return fail(`Unknown struct ${type.name}`);
      return structFields(schema, s.fields, j, path, null);
    }
    case "union": {
      const u = schema.unions.get(type.name);
      if (!u) return fail(`Unknown union ${type.name}`);
      if (!isObj(j)) return at(path, fail(`Expected an object with "${u.discriminator}", got ${showJson(j)}`));
      const tag = j[u.discriminator];
      const variant = typeof tag === "string" ? u.variants.find((v) => v === tag) : undefined;
      if (!variant)
        return at(path, fail(`"${u.discriminator}" must be one of ${u.variants.join(", ")}${tag === undefined ? "" : `, not ${showJson(tag)}`}`));
      const s = schema.structs.get(variant);
      if (!s) return fail(`Unknown struct ${variant}, a variant of ${u.name}`); // the schema reports it too
      return structFields(schema, s.fields, j, path, { key: u.discriminator, value: variant });
    }
  }
}

function structFields(
  schema: ResolvedSchema,
  fields: FieldDef[],
  j: unknown,
  path: string,
  tag: { key: string; value: string } | null,
): Parsed {
  if (!isObj(j)) return fail(`${path ? path + ": " : ""}Expected an object, got ${showJson(j)}`);
  const out: { [k: string]: FieldValue } = {};
  if (tag) out[tag.key] = tag.value;
  const known = new Set(fields.map((f) => f.name));
  for (const k of Object.keys(j))
    if (k !== tag?.key && !known.has(k)) return fail(`${path ? path + ": " : ""}Unknown field "${k}"`);
  for (const f of fields) {
    const p = path ? `${path}.${f.name}` : f.name;
    const x = j[f.name];
    if (x === undefined || x === null) continue; // presence is validation's job
    const r = parseJson(schema, f.type, x, p);
    if (!r.ok) return r;
    out[f.name] = r.value;
  }
  return ok(out);
}

// ------------------------------------------------------------ scalars

function number(kind: "int" | "float", v: Scalar | number): Parsed {
  if (typeof v !== "number") return fail(`Expected a number, got ${show(v as Scalar)}`);
  if (!Number.isFinite(v)) return ok(v); // `finite` is a constraint, checked by validation
  if (kind === "int") {
    // An integral formula result counts (3.0 → 3); float noise from arithmetic is tolerated.
    const r = Math.round(v);
    if (Math.abs(v - r) > 1e-9) return fail(`Expected a whole number, got ${formatNumber(v)}`);
    if (!Number.isSafeInteger(r)) return fail(`${formatNumber(v)} is outside the int range (±2^53)`);
    return ok(r);
  }
  return ok(v);
}

function enumMember(schema: ResolvedSchema, name: string, v: Scalar): Parsed {
  const e = schema.enums.get(name);
  if (!e) return fail(`Unknown enum ${name}`);
  const text = typeof v === "string" ? v : typeof v === "number" ? formatNumber(v) : String(v);
  if (e.members.some((m) => m.name === text)) return ok(text);
  const near = e.members.find((m) => m.name.toLowerCase() === text.toLowerCase());
  return fail(`"${text}" isn't a ${name}${near ? ` (did you mean "${near.name}"?)` : `: use ${e.members.map((m) => m.name).join(", ")}`}`);
}

// ------------------------------------------------------------ time (UTC everywhere, §5.3)

/** Parse an ISO 8601 date or date-time; no offset means UTC. Returns the UTC ISO string. */
export function datetime(text: string): Parsed {
  if (!/^\s*\d{4}-\d{2}-\d{2}/.test(text) || isoMs(text) === null) {
    const looks = /^(\d{4})-(\d{2})-(\d{2})/.test(text.trim());
    return fail(looks ? `"${text}" isn't a real date` : `"${text}" isn't a date: write 2026-11-14, 2026-11-14 18:00, or with an offset (+02:00)`);
  }
  return ok(isoText(isoMs(text)!));
}

/** Parse `1d 2h 30m`, `90s`, `1.5h`, `250ms` or ISO 8601 `PT1H30M` into seconds. */
export function duration(text: string): Parsed {
  const s = durationSeconds(text);
  return s === null ? fail(`"${text}" isn't a duration: write 90s, 5m, 1d 2h 30m or PT1H30M`) : ok(s);
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function show(v: Scalar): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return formatNumber(v);
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v);
}

function showJson(j: unknown): string {
  const s = JSON.stringify(j);
  return s === undefined ? String(j) : s.length > 40 ? s.slice(0, 40) + "…" : s;
}
