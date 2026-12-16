// Check a schema's meaning and build the lookups everything else uses (DESIGN §5).
//
// Resolution never throws on a bad schema. It reports issues and still returns
// whatever it could resolve, so a schema editor can show every problem at once.

import type { EnumDef, FieldDef, FieldType, Id, Schema, StructDef, TraitDef, TypeDef, UnionDef } from "./model.ts";
import { formatType, isDimensionValue, isTranslatable, isOrderedValue, isValidName, parseType, PATTERNS, idScopeFor, readPattern, settingsOf } from "./model.ts";
import type { SchemaIssue } from "./yaml.ts";

export interface ResolvedField {
  def: FieldDef;
  /** The type or trait that declares it. */
  from: string;
}

export interface ResolvedType {
  def: TypeDef;
  /** Trait fields first (depth-first, in include order), then the type's own. */
  fields: ResolvedField[];
  fieldByName: Map<string, ResolvedField>;
  /** Every trait it includes, directly or through other traits. */
  traits: Set<string>;
}

/** The `locale` dimension (§15.5), checked. */
export interface ResolvedLocale {
  /** Every locale shipped, the base among them, in the schema's order. */
  values: string[];
  base: string;
  /** The locales other than the base: those a localized field has a column for. */
  others: string[];
  /** Where each locale looks, in order, for a field's text: itself, its fallbacks, then the base. */
  chain: Map<string, string[]>;
  /** Locales still exported but on their way out (§15.8), with their retire-after dates. */
  deprecated: Map<string, { retireAfter?: string }>;
  /** Locales retired. */
  retired: string[];
}

/** A dimension other than locale (§15.1): a platform, an audience, or an ordered one such as clientVersion. */
export interface ResolvedDimension {
  name: string;
  /** In the schema's order: for an ordered dimension, oldest first. */
  values: string[];
  ordered: boolean;
  /** Each value's place in `values`. */
  index: Map<string, number>;
  /** Values still exported but on their way out (§15.8), with their retire-after dates. */
  deprecated: Map<string, { retireAfter?: string }>;
  /** Values retired: no longer valid. */
  retired: string[];
}

export interface ResolvedSchema {
  schema: Schema;
  /** The locales, if the schema declares them. */
  locale: ResolvedLocale | null;
  /** The other dimensions, in the schema's order: what a condition (`ios clientVersion>=1.4`) is written in. */
  dimensions: ResolvedDimension[];
  /** Each unordered dimension's values, to the dimension: a condition names `ios`, not `platform=ios`. */
  dimensionOf: Map<string, ResolvedDimension>;
  types: Map<string, ResolvedType>;
  traits: Map<string, TraitDef>;
  structs: Map<string, StructDef>;
  unions: Map<string, UnionDef>;
  enums: Map<string, EnumDef>;
  issues: SchemaIssue[];
}

type Kind = "type" | "trait" | "struct" | "union" | "enum";

export function resolveSchema(schema: Schema): ResolvedSchema {
  const issues: SchemaIssue[] = [];
  const issue = (path: string, message: string) => issues.push({ path, message });
  const out: ResolvedSchema = {
    schema,
    types: new Map(),
    traits: new Map(),
    structs: new Map(),
    unions: new Map(),
    enums: new Map(),
    locale: null,
    dimensions: [],
    dimensionOf: new Map(),
    issues,
  };

  // ---- names and IDs: one namespace for every named thing, one for every ID.
  const kindOf = new Map<string, Kind>();
  const ids = new Map<Id, string>();
  const claimId = (id: Id, path: string) => {
    const prev = ids.get(id);
    if (prev !== undefined) issue(path, `ID "${id}" is already used by ${prev}`);
    else ids.set(id, path);
  };
  const declare = (kind: Kind, plural: string, def: { id: Id; name: string }) => {
    const path = `${plural}.${def.name}`;
    claimId(def.id, path);
    if (!isValidName(def.name)) issue(path, `"${def.name}" isn't a valid name: use letters, digits and _, not starting with a digit`);
    const prev = kindOf.get(def.name);
    if (prev) {
      issue(path, `The name "${def.name}" is already used by a ${prev}`);
      return false;
    }
    kindOf.set(def.name, kind);
    return true;
  };
  for (const e of schema.enums) if (declare("enum", "enums", e)) out.enums.set(e.name, e);
  for (const t of schema.traits) if (declare("trait", "traits", t)) out.traits.set(t.name, t);
  for (const s of schema.structs) if (declare("struct", "structs", s)) out.structs.set(s.name, s);
  for (const u of schema.unions) if (declare("union", "unions", u)) out.unions.set(u.name, u);
  for (const t of schema.types) declare("type", "types", t);

  // ---- dimensions (§15.1)
  const dimNames = new Set<string>();
  for (const d of schema.dimensions) {
    const p = `dimensions.${d.name}`;
    claimId(d.id, p);
    if (!isValidName(d.name)) {
      issue(p, `"${d.name}" isn't a valid dimension name: use letters, digits and _, not starting with a digit`);
      continue;
    }
    dimNames.add(d.name);
    const values = new Set<string>();
    for (const v of d.values) {
      if (d.ordered ? !isOrderedValue(v) : !isDimensionValue(v)) issue(`${p}.values`, `"${v}" isn't a valid value: use letters, digits, ${d.ordered ? ". " : ""}- and _`);
      if (values.has(v)) issue(`${p}.values`, `"${v}" is listed twice`);
      values.add(v);
    }
    if (!d.values.length) issue(`${p}.values`, "A dimension needs at least one value");
    // States (§15.8): deprecated values are values; retired ones aren't any more.
    for (const [v, o] of Object.entries(d.deprecated ?? {})) {
      if (!values.has(v)) issue(`${p}.deprecated`, `"${v}" isn't one of the values${d.retired?.includes(v) ? ": it's retired" : ""}`);
      else if (d.name === "locale" && v === d.base) issue(`${p}.deprecated`, `${v} is the base locale: its text is the source, so it can't be deprecated`);
      if (o.retireAfter !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(o.retireAfter)) issue(`${p}.deprecated`, `${v}'s retireAfter, "${o.retireAfter}", isn't a date such as "2027-03-01"`);
    }
    const retired = new Set<string>();
    for (const v of d.retired ?? []) {
      if (values.has(v)) issue(`${p}.retired`, `"${v}" is retired, so it can't be one of the values too`);
      if (retired.has(v)) issue(`${p}.retired`, `"${v}" is listed twice`);
      retired.add(v);
    }
    if (d.name !== "locale") {
      // Values are exhaustive (§15.7): every player has one, so with one its overrides would hold everywhere.
      if (d.values.length === 1)
        issue(
          `${p}.values`,
          d.ordered
            ? `${d.name} has one value, which every player has: add the next, or remove the dimension until there is one`
            : `${d.name} has one value, which every player has, so its overrides would hold everywhere: list the other side too, as in [${d.values[0]}, not_${d.values[0]}], or remove the dimension`,
        );
      if (d.base !== undefined) issue(`${p}.base`, `Only locale has a base: ${d.name}'s base is its cells' values, which hold everywhere without an override`);
      if (d.fallback !== undefined) issue(`${p}.fallback`, `Only locale falls back: where ${d.name} has no override, the base value holds`);
      const dim: ResolvedDimension = {
        name: d.name,
        values: [...values],
        ordered: !!d.ordered,
        index: new Map([...values].map((v, i) => [v, i])),
        deprecated: new Map(Object.entries(d.deprecated ?? {})),
        retired: [...(d.retired ?? [])],
      };
      out.dimensions.push(dim);
      if (d.ordered) continue; // bounds name it: clientVersion>=1.4
      for (const v of values) {
        const other = out.dimensionOf.get(v);
        if (other) issue(`${p}.values`, `"${v}" is a value of ${other.name} too: a condition names a value alone, so each may be in only one dimension`);
        else out.dimensionOf.set(v, dim);
      }
      continue;
    }
    if (d.ordered) issue(`${p}.ordered`, "Locales aren't ordered");
    if (d.base === undefined) issue(`${p}.base`, "Name the base locale: the one fields' cells are written in");
    else if (!values.has(d.base)) issue(`${p}.base`, `The base, "${d.base}", isn't one of the values`);
    const fallback = d.fallback ?? {};
    for (const [from, to] of Object.entries(fallback)) {
      if (!values.has(from)) issue(`${p}.fallback`, `"${from}" isn't one of the values`);
      else if (!values.has(to)) issue(`${p}.fallback`, `"${from}" falls back to "${to}", which isn't one of the values`);
      else if (from === d.base) issue(`${p}.fallback`, "The base locale has nothing to fall back to");
    }
    if (d.name !== "locale" || d.base === undefined || !values.has(d.base)) continue;
    const base = d.base;
    const chain = new Map<string, string[]>();
    for (const v of values) {
      const seen = [v];
      for (let next = fallback[v]; next !== undefined && values.has(next) && next !== base; next = fallback[next]) {
        if (seen.includes(next)) {
          issue(`${p}.fallback`, `Fallbacks go round in a circle: ${[...seen, next].join(" → ")}`);
          break;
        }
        seen.push(next);
      }
      if (v !== base) seen.push(base);
      chain.set(v, seen);
    }
    out.locale = { values: [...values], base, others: [...values].filter((v) => v !== base), chain, deprecated: new Map(Object.entries(d.deprecated ?? {})), retired: [...(d.retired ?? [])] };
  }
  for (const v of out.locale?.values ?? [])
    if (out.dimensionOf.has(v)) issue(`dimensions.${out.dimensionOf.get(v)!.name}.values`, `"${v}" is a locale too: in name@${v}, it has to be one or the other`);

  // ---- enums
  for (const e of schema.enums) {
    const seen = new Set<string>();
    if (!e.members.length) issue(`enums.${e.name}`, "An enum needs at least one member");
    for (const m of e.members) {
      if (m.name === "" || m.name !== m.name.trim() || m.name.includes(","))
        issue(`enums.${e.name}.members`, `"${m.name}" isn't a valid member name: no commas or surrounding spaces`);
      if (seen.has(m.name)) issue(`enums.${e.name}.members`, `"${m.name}" is listed twice`);
      seen.add(m.name);
    }
  }

  // ---- fields, wherever they are declared
  const checkFields = (fields: FieldDef[], path: string) => {
    const seen = new Set<string>();
    for (const f of fields) {
      const p = `${path}.fields.${f.name}`;
      claimId(f.id, p);
      if (!isValidName(f.name)) issue(p, `"${f.name}" isn't a valid field name: use letters, digits and _, not starting with a digit`);
      if (seen.has(f.name)) issue(p, `Field "${f.name}" is declared twice`);
      seen.add(f.name);
      checkType(f.type, p);
      checkConstraints(f, p);
      checkVaries(f, p, path.startsWith("structs."));
    }
  };
  const checkVaries = (f: FieldDef, p: string, inStruct: boolean) => {
    if (f.varies === undefined) return;
    if (inStruct) return issue(`${p}.varies`, "A struct's fields can't vary: make the field that holds the struct vary instead");
    const seen = new Set<string>();
    for (const d of f.varies) {
      if (seen.has(d)) issue(`${p}.varies`, `"${d}" is listed twice`);
      seen.add(d);
      if (!dimNames.has(d)) issue(`${p}.varies`, `The schema declares no ${d} dimension: add it under dimensions`);
      else if (schema.dimensions.find((x) => x.name === d)?.ordered)
        issue(`${p}.varies`, `${d} is ordered: its overrides are ranges, added as columns such as ${f.name}@${d}>=${schema.dimensions.find((x) => x.name === d)!.values.at(-1) ?? "1.4"}, not declared`);
      if (d === "locale" && !isTranslatable(f.type)) issue(`${p}.varies`, `Only string and list<string> fields can be localized, not ${formatType(f.type)}`);
    }
  };
  const checkType = (t: FieldType, p: string): void => {
    const want = (name: string, kind: Kind, label: string) => {
      const k = kindOf.get(name);
      if (k === undefined) issue(`${p}.type`, `Unknown ${label} "${name}"`);
      else if (k !== kind) issue(`${p}.type`, `"${name}" is a ${k}, not a ${label}`);
    };
    switch (t.kind) {
      case "enum":
        return want(t.name, "enum", "enum");
      case "struct":
        return want(t.name, "struct", "struct");
      case "union":
        return want(t.name, "union", "union");
      case "list":
        return checkType(t.of, p);
      case "ref":
        if (t.targets === "any") return;
        for (const name of t.targets) {
          const k = kindOf.get(name);
          if (k === undefined) issue(`${p}.type`, `Unknown type or trait "${name}"`);
          else if (k !== "type" && k !== "trait") issue(`${p}.type`, `"${name}" is a ${k}; refs point at types or traits`);
          else if (k === "type" && schema.types.find((x) => x.name === name)?.singleton)
            issue(`${p}.type`, `"${name}" is a singleton, and refs can't point at singletons`);
          else if (k === "type" && schema.types.find((x) => x.name === name)?.ids === "auto")
            issue(`${p}.type`, `"${name}" has automatic IDs, and refs can't point at it: give it IDs, or hold its entries in a list field`);
        }
        return;
      default:
        return;
    }
  };
  const checkConstraints = (f: FieldDef, p: string) => {
    const k = f.type.kind;
    const elem = k === "list" ? (f.type as { of: FieldType }).of : f.type;
    const misplaced = (key: string, allowed: string) => issue(`${p}.${key}`, `"${key}" only applies to ${allowed}, not ${formatType(f.type)}`);
    const ordered = ["int", "float", "datetime", "duration"];
    if (f.min !== undefined && !ordered.includes(k)) misplaced("min", "int, float, datetime and duration fields");
    if (f.max !== undefined && !ordered.includes(k)) misplaced("max", "int, float, datetime and duration fields");
    if (typeof f.min === "number" && typeof f.max === "number" && f.min > f.max) issue(p, `min (${f.min}) is greater than max (${f.max})`);
    if ((k === "int" || k === "float") && ((f.min !== undefined && typeof f.min !== "number") || (f.max !== undefined && typeof f.max !== "number")))
      issue(p, "min and max must be numbers here");
    if (f.finite !== undefined && k !== "float") misplaced("finite", "float fields");
    for (const key of ["minLength", "maxLength", "pattern", "nonEmpty"] as const) if (f[key] !== undefined && k !== "string") misplaced(key, "string fields");
    for (const key of ["minItems", "maxItems", "unique"] as const) if (f[key] !== undefined && k !== "list") misplaced(key, "list fields");
    if (f.reach !== undefined && elem.kind !== "ref") misplaced("reach", "ref and list<ref> fields");
    if (f.jsonSchema !== undefined && k !== "json") misplaced("jsonSchema", "json fields");
    if (f.pattern !== undefined)
      try {
        readPattern(f.pattern);
      } catch (e) {
        issue(`${p}.pattern`, `Not a valid regular expression: ${(e as Error).message}`);
      }
    for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
      const v = f[key];
      if (v !== undefined && (!Number.isInteger(v) || v < 0)) issue(`${p}.${key}`, `"${key}" must be a whole number, 0 or more`);
    }
    if (f.required && f.default !== undefined) issue(p, "A field can't be both required and have a default");
    if (f.default !== undefined) {
      const d = f.default;
      const bad = (what: string) => issue(`${p}.default`, `The default must be ${what}`);
      if (["list", "struct", "union", "json"].includes(k)) issue(`${p}.default`, `${formatType(f.type)} fields can't have a default`);
      else if (k === "int" && !(typeof d === "number" && Number.isInteger(d))) bad("a whole number");
      else if (k === "float" && typeof d !== "number") bad("a number");
      else if (k === "bool" && typeof d !== "boolean") bad("true or false");
      else if (["string", "ref", "datetime", "duration"].includes(k) && typeof d !== "string") bad("text");
      else if (k === "enum") {
        const e = out.enums.get((f.type as { name: string }).name);
        if (e && !e.members.some((m) => m.name === d)) bad(`a member of ${e.name}`);
      }
    }
  };
  for (const t of schema.traits) checkFields(t.fields, `traits.${t.name}`);
  for (const s of schema.structs) checkFields(s.fields, `structs.${s.name}`);
  for (const t of schema.types) checkFields(t.fields, `types.${t.name}`);

  // ---- unions
  for (const u of schema.unions) {
    const p = `unions.${u.name}`;
    if (!isValidName(u.discriminator)) issue(`${p}.discriminator`, `"${u.discriminator}" isn't a valid field name`);
    if (!u.variants.length) issue(`${p}.variants`, "A union needs at least one variant");
    const seen = new Set<string>();
    for (const v of u.variants) {
      if (seen.has(v)) issue(`${p}.variants`, `"${v}" is listed twice`);
      seen.add(v);
      const k = kindOf.get(v);
      if (k === undefined) issue(`${p}.variants`, `Unknown struct "${v}"`);
      else if (k !== "struct") issue(`${p}.variants`, `"${v}" is a ${k}; a union's variants are structs`);
      else if (out.structs.get(v)!.fields.some((f) => f.name === u.discriminator))
        issue(`${p}.variants`, `Struct "${v}" has a field named "${u.discriminator}", which is this union's discriminator`);
    }
  }

  // ---- traits: includes must exist and must not form a cycle
  const includes = (path: string, list: string[]) => {
    for (const name of list) {
      const k = kindOf.get(name);
      if (k === undefined) issue(`${path}.traits`, `Unknown trait "${name}"`);
      else if (k !== "trait") issue(`${path}.traits`, `"${name}" is a ${k}, not a trait`);
    }
    if (new Set(list).size !== list.length) issue(`${path}.traits`, "A trait is listed twice");
  };
  for (const t of schema.traits) includes(`traits.${t.name}`, t.traits);
  for (const t of schema.types) includes(`types.${t.name}`, t.traits);
  const inCycle = new Set<string>();
  {
    const state = new Map<string, "visiting" | "done">();
    const visit = (name: string, stack: string[]) => {
      const t = out.traits.get(name);
      if (!t) return;
      if (state.get(name) === "done") return;
      if (state.get(name) === "visiting") {
        const cycle = [...stack.slice(stack.indexOf(name)), name];
        if (!cycle.some((c) => inCycle.has(c))) issue(`traits.${name}.traits`, `Traits include each other in a cycle: ${cycle.join(" → ")}`);
        cycle.forEach((c) => inCycle.add(c));
        return;
      }
      state.set(name, "visiting");
      for (const inc of t.traits) visit(inc, [...stack, name]);
      state.set(name, "done");
    };
    for (const t of schema.traits) visit(t.name, []);
  }

  // ---- settings
  const idPattern = settingsOf(schema).idPattern;
  if (idPattern !== undefined)
    try {
      readPattern(idPattern);
    } catch (e) {
      issue("settings.idPattern", `Not a valid regular expression: ${(e as Error).message}`);
    }

  // ---- types: flatten traits, check collisions, singleton rules
  const flatten = (owner: string, path: string, traitNames: string[], own: FieldDef[]): Omit<ResolvedType, "def"> => {
    const fields: ResolvedField[] = [];
    const byName = new Map<string, ResolvedField>();
    const traits = new Set<string>();
    const add = (def: FieldDef, from: string) => {
      const prev = byName.get(def.name);
      if (prev) {
        if (prev.def.id !== def.id) issue(path, `Field "${def.name}" comes from both ${prev.from} and ${from}`);
        return;
      }
      const f = { def, from };
      fields.push(f);
      byName.set(def.name, f);
    };
    const walk = (name: string) => {
      const t = out.traits.get(name);
      if (!t || traits.has(name) || inCycle.has(name)) return;
      traits.add(name); // diamonds: a trait reached twice contributes its fields once
      t.traits.forEach(walk);
      t.fields.forEach((f) => add(f, `trait ${name}`));
    };
    traitNames.forEach(walk);
    own.forEach((f) => add(f, owner));
    return { fields, fieldByName: byName, traits };
  };
  for (const t of schema.types) {
    const path = `types.${t.name}`;
    if (kindOf.get(t.name) !== "type") continue; // name clash, already reported
    if (t.pack !== undefined && !t.singleton) issue(`${path}.pack`, '"pack" only applies to singletons; other types live wherever their rows are');
    if (t.singleton && t.pack !== undefined && t.pack === "") issue(`${path}.pack`, "Name the pack");
    if (t.ids !== undefined && t.singleton) issue(`${path}.ids`, "A singleton has no ID");
    if (t.split !== undefined && t.ids !== "auto") issue(`${path}.split`, "Only a type with ids: auto is an array that could be split");
    if (t.ids === "auto" && t.idPattern !== undefined) issue(`${path}.idPattern`, "Its IDs are automatic: they have no pattern to match");
    if (t.idScope !== undefined && (t.singleton || t.ids === "auto")) issue(`${path}.idScope`, t.singleton ? "A singleton has no ID" : "Its IDs are automatic, and no other entity's are like them");
    if (t.idPattern !== undefined) {
      if (t.singleton) issue(`${path}.idPattern`, "A singleton has no ID");
      else
        try {
          readPattern(t.idPattern);
        } catch (e) {
          issue(`${path}.idPattern`, `Not a valid regular expression: ${(e as Error).message}`);
        }
    }
    out.types.set(t.name, { def: t, ...flatten(t.name, path, t.traits, t.fields) });
    if (t.singleton)
      for (const f of out.types.get(t.name)!.fields)
        if (f.def.varies?.length) issue(`${path}.fields.${f.def.name}.varies`, "A singleton's fields can't vary yet: put the text in an entity, and refer to it");
  }
  // A trait's own flattened set must also be collision-free, even if no type uses it yet.
  for (const t of schema.traits) if (!inCycle.has(t.name)) flatten(`trait ${t.name}`, `traits.${t.name}`, t.traits, t.fields);

  // ---- rules
  for (const r of schema.rules) {
    const p = `rules.${r.id}`;
    claimId(r.id, p);
    if (r.type !== undefined) {
      const k = kindOf.get(r.type);
      if (k !== "type" && k !== "trait") issue(`${p}.type`, `Unknown type or trait "${r.type}"`);
    }
  }
  // ---- wizards (§9.3)
  for (const w of schema.wizards) {
    const p = `wizards.${w.name}`;
    claimId(w.id, p);
    const params = new Set(Object.keys(w.params));
    for (const [name, d] of Object.entries(w.params)) {
      if (d.pattern !== undefined)
        try {
          readPattern(String(d.pattern));
        } catch (e) {
          issue(`${p}.params.${name}.pattern`, `Not a valid regular expression, nor a preset (${Object.keys(PATTERNS).join(", ")}): ${(e as Error).message}`);
        }
      if (d.type === "pack") continue;
      try {
        parseType(d.type);
      } catch (e) {
        issue(`${p}.params.${name}.type`, (e as Error).message);
      }
    }
    const named = new Set(w.rows.map((r) => r.name).filter((x): x is string => typeof x === "string"));
    // `{a}` or `{a.b}`: a parameter, the row's item, or a named row's `.ids`.
    const placeholders = (v: unknown, path: string, item: string | null) => {
      const walk = (x: unknown) => {
        if (typeof x === "string")
          for (const m of x.matchAll(/\{([A-Za-z_]\w*)((?:\.\w+)*)\}/g)) {
            const root = m[1]!;
            if (params.has(root) || root === item) continue;
            if (named.has(root)) {
              if (m[2] !== ".ids") issue(path, `{${root}${m[2]}}: a named row gives {${root}.ids}, the IDs it makes`);
              continue;
            }
            issue(path, `{${root}${m[2]}} names no parameter${item ? `, nor the row's item (${item})` : ""}`);
          }
        else if (Array.isArray(x)) x.forEach(walk);
        else if (x && typeof x === "object") Object.values(x).forEach(walk);
      };
      walk(v);
    };
    placeholders(w.sheet, `${p}.sheet`, null);
    (w.steps ?? []).forEach((st, i) => placeholders(st, `${p}.steps.${i}`, null));
    w.rows.forEach((r, i) => {
      const rp = `${p}.rows.${i}`;
      const t = typeof r.type === "string" ? out.types.get(r.type) : undefined;
      if (!t) issue(`${rp}.type`, `Unknown type "${String(r.type)}"`);
      else if (t.def.singleton) issue(`${rp}.type`, `${r.type} is a singleton: a wizard makes entities`);
      if (typeof r.id !== "string" || r.id === "") issue(`${rp}.id`, "Each row needs an ID, a template such as mail_{key}");
      let item: string | null = null;
      if (r.forEach !== undefined) {
        const d = w.params[r.forEach];
        if (!d) issue(`${rp}.forEach`, `forEach names no parameter: ${r.forEach}`);
        else if (!/^list</.test(d.type)) issue(`${rp}.forEach`, `${r.forEach} isn't a list`);
        item = r.as ?? "item";
      }
      if (r.when !== undefined) {
        const root = /^!?\s*([A-Za-z_]\w*)/.exec(String(r.when))?.[1];
        if (!root || !params.has(root)) issue(`${rp}.when`, `when names no parameter: ${String(r.when)}`);
      }
      if (t && r.fields) for (const f of Object.keys(r.fields)) if (!t.fieldByName.has(f)) issue(`${rp}.fields.${f}`, `${r.type} has no field "${f}"`);
      for (const k of ["sheet", "pack"] as const)
        if (r[k] !== undefined && (typeof r[k] !== "string" || r[k] === "")) issue(`${rp}.${k}`, `A row's ${k} is a name, or a template such as level_{n}`);
      placeholders(r.sheet, `${rp}.sheet`, item);
      placeholders(r.pack, `${rp}.pack`, item);
      placeholders(r.id, `${rp}.id`, item);
      placeholders(r.fields, `${rp}.fields`, item);
    });
  }
  return out;
}

/** Does an entity of this type satisfy a ref target list? */
export function refAccepts(schema: ResolvedSchema, targets: string[] | "any", typeName: string): boolean {
  const t = schema.types.get(typeName);
  if (!t || t.def.singleton) return false;
  if (targets === "any") return true;
  return targets.some((name) => name === typeName || t.traits.has(name));
}

/**
 * Why entities of types `a` and `b` can't share an ID (§5.2), or null if they may: they're of
 * one type, either type's IDs are universal (its own idScope, else the settings'), or a trait
 * of both has `idScope: trait`. IDs are compared regardless of case.
 */
export function idClash(schema: ResolvedSchema, a: string, b: string): string | null {
  if (a === b) return "";
  const ta = schema.types.get(a), tb = schema.types.get(b);
  if (!ta || !tb) return null;
  // Universal by the settings or by default: the rule every ID follows, nothing more to say.
  let quiet = false;
  for (const t of [ta, tb]) {
    if (idScopeFor(schema.schema, t.def) !== "universal") continue;
    if (t.def.idScope === "universal") return `${t.def.name} IDs are unique among every entity`;
    quiet = true;
  }
  if (quiet) return "";
  for (const name of ta.traits) if (tb.traits.has(name) && schema.traits.get(name)?.idScope === "trait") return `${name} IDs are unique among all of its entities`;
  return null;
}

/**
 * What others' checks read of a type, as text to compare: its traits (a ref may point at any
 * of them) and how widely its IDs are unique (idClash). Empty for a type that isn't there.
 */
export function sharingOf(schema: ResolvedSchema, type: string): string {
  const t = schema.types.get(type);
  if (!t) return "";
  return `${t.def.idScope ?? ""}:${idScopeFor(schema.schema, t.def)}|${[...t.traits].sort().map((n) => (schema.traits.get(n)?.idScope === "trait" ? `${n}!` : n)).join(",")}`;
}

/**
 * The entities a lookup by ID alone finds, of those with the ID: those of the types (or
 * traits) asked for, all of them when none are. When they're of more than one type, the ID
 * alone doesn't say which is meant (§5.2).
 */
export function ofTypes<T extends { type: string }>(schema: ResolvedSchema, found: readonly T[], types: string | readonly string[] | "any" | undefined): readonly T[] {
  if (types === undefined || types === "any") return found;
  const want = typeof types === "string" ? [types] : types;
  return found.filter((e) => want.some((n) => n === e.type || schema.types.get(e.type)?.traits.has(n)));
}
