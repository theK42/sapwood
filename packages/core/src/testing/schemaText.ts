// Schema edits one at a time, each applied as an edited schema's text (applySchema): what tests
// compare a whole edit applied at once with.

import type { FieldDef, FieldType, Schema } from "../schema/model.ts";
import { formatSchema, parseSchema } from "../schema/yaml.ts";
import type { Sapwood } from "./sapwood.ts";

/** A field type as the schema's text writes it ("list<ref<Ammo>>"), read. */
export function fieldType(text: string): FieldType {
  const { schema, issues } = parseSchema(`types:\n  X: { fields: { f: ${JSON.stringify(text)} } }\n`);
  if (issues.length) throw new Error(issues.map((i) => i.message).join("; "));
  return schema.types[0]!.fields[0]!.type;
}

type Def = { name: string; fields?: FieldDef[] };
const sections = (s: Schema): Def[][] => [s.types, s.structs, s.traits, s.unions as Def[], s.enums as Def[]];

function def(s: Schema, name: string): Def {
  for (const list of sections(s)) {
    const d = list.find((x) => x.name === name);
    if (d) return d;
  }
  throw new Error(`No ${name}`);
}
function field(s: Schema, type: string, name: string): FieldDef {
  const f = def(s, type).fields?.find((x) => x.name === name);
  if (!f) throw new Error(`${type} has no field ${name}`);
  return f;
}
/** Every ref to a definition by name, in a field type, renamed. */
function renameIn(t: FieldType, from: string, to: string): FieldType {
  switch (t.kind) {
    case "ref":
      return t.targets === "any" ? t : { kind: "ref", targets: t.targets.map((x) => (x === from ? to : x)) };
    case "list":
      return { kind: "list", of: renameIn(t.of, from, to) };
    case "enum":
    case "struct":
    case "union":
      return t.name === from ? { ...t, name: to } : t;
    default:
      return t;
  }
}

/**
 * An ID no schema here has had: given to what an edit adds, as an editor that numbers them
 * would. (Left to applySchema, a new node may take the ID of one removed in an earlier edit.)
 */
let made = 0;
const unused = (prefix: string): string => `${prefix}new${++made}`;

/** Schema edits as the text says them: each changes a copy of the schema. Throws where it doesn't apply. */
export const schemaEdits = {
  addField: (s: Schema, type: string, f: { name: string; type: string; [k: string]: unknown }, after?: string) => {
    const fields = def(s, type).fields;
    if (!fields) throw new Error(`${type} has no fields`);
    const at = after === undefined ? fields.length : fields.findIndex((x) => x.name === after) + 1;
    if (at === 0) throw new Error(`${type} has no field ${after}`);
    fields.splice(at, 0, { ...f, id: unused("f"), type: fieldType(f.type) } as FieldDef);
  },
  removeField: (s: Schema, type: string, name: string) => {
    const fields = def(s, type).fields!;
    fields.splice(fields.indexOf(field(s, type, name)), 1);
  },
  renameField: (s: Schema, type: string, name: string, to: string) => {
    field(s, type, name).name = to;
  },
  renameType: (s: Schema, name: string, to: string) => {
    def(s, name).name = to;
    for (const list of sections(s)) for (const d of list) for (const f of d.fields ?? []) f.type = renameIn(f.type, name, to);
    for (const t of s.types) t.traits = t.traits.map((x) => (x === name ? to : x));
    for (const u of s.unions) u.variants = u.variants.map((x) => (x === name ? to : x));
  },
  setField: (s: Schema, type: string, name: string, props: Record<string, unknown>) => {
    const f = field(s, type, name) as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(props)) {
      if (v === null) delete f[k];
      else if (k === "type") f[k] = fieldType(v as string);
      else f[k] = v;
    }
  },
  renameEnumMember: (s: Schema, e: string, member: string, to: string) => {
    const m = s.enums.find((x) => x.name === e)?.members.find((x) => x.name === member);
    if (!m) throw new Error(`${e} has no ${member}`);
    m.name = to;
  },
  addStruct: (s: Schema, name: string) => {
    if (sections(s).some((l) => l.some((x) => x.name === name))) throw new Error(`${name} is taken`);
    s.structs.push({ id: unused("s"), name, fields: [{ id: unused("f"), name: "x", type: { kind: "int" } }] } as Schema["structs"][number]);
  },
  /** A definition added to a section (`types`, `enums`...) after another, or last; fields' types as the text writes them. */
  addDef: (s: Schema, section: "types" | "structs" | "traits" | "unions" | "enums", d: { name: string; fields?: { name: string; type: string; [k: string]: unknown }[]; [k: string]: unknown }, after?: string) => {
    const list = s[section] as unknown as { name: string }[];
    const prefix = { types: "t", structs: "s", traits: "tr", unions: "u", enums: "e" }[section];
    const made = { traits: [], ...d, id: unused(prefix), ...(d.fields ? { fields: d.fields.map((f) => ({ ...f, id: unused("f"), type: fieldType(f.type) })) } : {}) };
    if (section === "enums") (made as { members?: { name: string }[] }).members ??= [];
    if (section !== "types") delete (made as { traits?: unknown }).traits;
    list.splice(after === undefined ? list.length : list.findIndex((x) => x.name === after) + 1, 0, made);
  },
  /** A definition's own properties set: an enum's members, a union's variants. */
  setDef: (s: Schema, name: string, props: Record<string, unknown>) => {
    Object.assign(def(s, name), props);
  },
  removeDef: (s: Schema, name: string) => {
    for (const list of sections(s)) {
      const i = list.findIndex((x) => x.name === name);
      if (i >= 0) return void list.splice(i, 1);
    }
    throw new Error(`No ${name}`);
  },
};

/** An edit made to a project's schema, applied as its text (forced: data a removal drops goes). */
export function editSchema(s: Sapwood, edit: (schema: Schema) => void) {
  const next = structuredClone(s.schema);
  edit(next);
  return s.applySchema(formatSchema(next), { force: true });
}
