// The schema as authored (DESIGN §5): types, traits, structs, unions, enums and rules.
//
// Every named thing has a stable internal ID. Names are labels: renaming a field changes
// its name, never its ID, so layouts and stored data keep pointing at the same field.
// This module is plain data. `resolve.ts` checks it and builds the lookups.

export type Id = string;

/** A parsed field type expression, such as `list<ref<Projectile>>` (§5.3). */
export type FieldType =
  | { kind: "string" }
  | { kind: "int" }
  | { kind: "float" }
  | { kind: "bool" }
  | { kind: "datetime" }
  | { kind: "duration" }
  | { kind: "json" }
  | { kind: "enum"; name: string }
  /** Target type or trait names, or "any". */
  | { kind: "ref"; targets: string[] | "any" }
  | { kind: "list"; of: FieldType }
  | { kind: "struct"; name: string }
  | { kind: "union"; name: string };

/** Whether a field of this type can be translated (§15.5): text, or a list of text, each locale's list whole. */
export const isTranslatable = (t: FieldType): boolean => t.kind === "string" || (t.kind === "list" && t.of.kind === "string");

export type Scalar = string | number | boolean;

export interface FieldDef {
  id: Id;
  name: string;
  type: FieldType;
  description?: string;
  /** Blank is an error. Mutually exclusive with `default`. */
  required?: boolean;
  /** What a blank cell exports as. Written as the cell would be (§5.3 "Presence"). */
  default?: Scalar;
  // Constraints. Which ones apply depends on the type; resolve.ts reports misplaced ones.
  min?: number | string; // numbers; datetimes and durations as their text form
  max?: number | string;
  finite?: boolean;
  minLength?: number;
  maxLength?: number;
  /** A regular expression, or a preset's name (PATTERNS: `identifier`). */
  pattern?: string;
  nonEmpty?: boolean;
  minItems?: number;
  maxItems?: number;
  unique?: boolean;
  /** `ref` and `list<ref>` only: allow targets in descendant packs (§7.2). */
  reach?: "descendants";
  /** `json` only: a JSON Schema the value must satisfy. */
  jsonSchema?: unknown;
  /**
   * Dimensions declared to vary it (§15.2): each of their values gets a column of its own on
   * every sheet of the type, made when it's declared. `[locale]` makes a string field localized:
   * its cell is the base locale's text, and each other locale's a column (`name@fr`), which the
   * translator files cover. `[platform]` makes `price@ios`, `price@android`. Ordered dimensions
   * (versions) can't be declared: their overrides are ranges, added as columns by hand. Any field
   * may have translation or override columns without declaring anything.
   */
  varies?: string[];
}

export interface TypeDef {
  id: Id;
  name: string;
  description?: string;
  /** Trait names, in order. Their fields come before the type's own (§5.5). */
  traits: string[];
  fields: FieldDef[];
  /** At most one instance per branch, no ID (§5.2). */
  singleton?: boolean;
  /** Singletons only: the pack its entries live in. Default `root`. */
  pack?: string;
  /** What its IDs must match beyond the rule every ID follows (§5.2): a regex or a preset (`identifier`). */
  idPattern?: string;
  /**
   * `auto` (§5.2): its rows have no IDs to type (column B stays blank). Sapwood gives each a
   * hidden one from its sheet and row (`autoId`), nothing can refer to it, and it exports as an
   * array in sheet order (§10.1). For array tables: playlist entries, steps.
   */
  ids?: "auto";
  /**
   * With `ids: auto`, where its rows may be (§5.2). Left out, on one sheet: an array split
   * over sheets is an error. `sheets`: several sheets of one pack. `packs`: any sheets.
   */
  split?: "sheets" | "packs";
  /**
   * Where its IDs must be unique (§5.2): `universal`, among every entity of every type (the
   * default, unless the settings say otherwise), or `type`, among its own entities.
   */
  idScope?: "type" | "universal";
}

export interface TraitDef {
  id: Id;
  name: string;
  description?: string;
  traits: string[];
  fields: FieldDef[];
  /** `trait`: its entities' IDs are unique among all of them, whatever their types (§5.2), so a ref to it needs only the ID. */
  idScope?: "trait";
}

export interface StructDef {
  id: Id;
  name: string;
  description?: string;
  fields: FieldDef[];
}

export interface UnionDef {
  id: Id;
  name: string;
  description?: string;
  /** Exported field that names the variant. Default `kind`. */
  discriminator: string;
  /** Struct names. */
  variants: string[];
}

export interface EnumMember {
  name: string;
  description?: string;
}

export interface EnumDef {
  id: Id;
  name: string;
  description?: string;
  members: EnumMember[];
}

export interface RuleDef {
  id: Id;
  /** Per-entity rule for this type or trait; absent for a global rule (§5.7). */
  type?: string;
  severity: "error" | "warning";
  expr: string;
  message: string;
}

/**
 * A wizard (DESIGN §9.3): a template, written by a Developer, that makes several entities at
 * once from a few parameters, as one change. Everything but its ID and name is kept as written
 * (see wizard.ts for what each part means), so the schema's ops version it like any definition.
 */
export interface WizardDef {
  id: Id;
  name: string;
  title?: string;
  description?: string;
  /** By name: a field type as text (`string`, `list<struct<Reward>>`) or `pack`, and constraints. */
  params: Record<string, WizardParam>;
  /** Where its rows go: a sheet by name (templated), in a pack, made if `create`. */
  sheet: { name: string; pack?: string; create?: boolean };
  position?: "end" | "afterLastGroup" | "cursor";
  /** Blank rows between one run's rows and what's above them. */
  spacing?: number;
  /** Packs and sheets made before the rows. */
  steps?: WizardStep[];
  rows: WizardRow[];
}

export interface WizardParam {
  type: string;
  required?: boolean;
  default?: unknown;
  description?: string;
  /** A regular expression, or a preset's name (PATTERNS: `identifier`). */
  pattern?: string;
  minItems?: number;
  maxItems?: number;
}

export type WizardStep =
  | { createPack: string; parent?: string; when?: string; editors?: boolean }
  | { createSheet: string; pack?: string; when?: string };

export interface WizardRow {
  type: string;
  /** The entity's ID, templated. */
  id: string;
  /** Field values, templated: `"{param}"` alone keeps its value as is (a number, a list). */
  fields?: Record<string, unknown>;
  /** Repeat the row for each item of this list parameter, as `as` (default `item`), with `.index`. */
  forEach?: string;
  as?: string;
  /** Lets other rows name the IDs this row makes: `{name.ids}`. */
  name?: string;
  /** Include the row only when this holds: `param`, `!param`, or `param == value`. */
  when?: string;
  /** The sheet it goes on, by name (templated), if not the wizard's; in the wizard sheet's pack unless `pack` says. */
  sheet?: string;
  pack?: string;
}

/**
 * A dimension the data varies by (§15.1). `locale` is the players' language: its values are
 * the locales the project ships, `base` the one its fields' cells are written in, and
 * `fallback` where a locale without a translation looks next (`pt-BR: pt`), before the base.
 * Any other name is a platform, an audience or, `ordered`, a client version: its values are
 * names, or for an ordered one, versions from oldest to newest.
 */
export interface DimensionDef {
  id: Id;
  name: string;
  description?: string;
  values: string[];
  ordered?: boolean;
  base?: string;
  fallback?: Record<string, string>;
  /**
   * Values still exported, for old clients, but on their way out (§15.8), each with the date
   * after which it may be retired (YYYY-MM-DD), if one's set. Sapwood never retires by itself.
   */
  deprecated?: Record<string, { retireAfter?: string }>;
  /** Values retired (§15.8): gone from the data and the export, and no longer valid in conditions. Oldest first. */
  retired?: string[];
}

/** A dimension's value as it may be written in a column (`displayName@pt-BR`): letters, digits, `-` and `_`. */
export const isDimensionValue = (v: string): boolean => /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v);

/** An ordered dimension's value (`1.4`, `2.0-beta`): letters, digits, `.`, `-` and `_`. */
export const isOrderedValue = (v: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);

export interface Schema {
  dimensions: DimensionDef[];
  enums: EnumDef[];
  traits: TraitDef[];
  structs: StructDef[];
  unions: UnionDef[];
  types: TypeDef[];
  rules: RuleDef[];
  wizards: WizardDef[];
  /** The project's settings: always the one node, `$settings`, so a setting is set like any property. */
  settings: SettingsDef[];
  /** Export plugins (§10.4), run in this order. An older stored schema may have none. */
  export: ExportDef[];
}

/**
 * An export plugin (§10.4): for now a transform, which reshapes each exported file. Its code is
 * a module the CLI finds from the project's folder and the server from its plugins folder.
 */
export interface ExportDef {
  id: Id;
  name: string;
  description?: string;
  /** The transform's module: a package name (`@game/sapwood-arrays`), or a path (`./export/arrays.ts`). */
  transform: string;
  /** Options passed to it as they are: any JSON map. */
  options?: { [key: string]: unknown };
}

/** Settings for the whole project (§5.8). */
export interface SettingsDef {
  id: Id;
  /** What every type's IDs must match, unless the type says otherwise (§5.2). */
  idPattern?: string;
  /** Where every type's IDs must be unique, unless the type says otherwise (§5.2): `universal` (the default) or `type`. */
  idScope?: "type" | "universal";
}

/** The ID of the settings node. */
export const SETTINGS_ID = "$settings";

export const emptySchema = (): Schema => ({ dimensions: [], enums: [], traits: [], structs: [], unions: [], types: [], rules: [], wizards: [], settings: [{ id: SETTINGS_ID }], export: [] });

/** The hidden ID of an `ids: auto` type's entity (§5.2): from its sheet and row, which stay the same as rows come and go. */
export const autoId = (sheet: string, row: string): string => `~${sheet}.${row}`;

/** A schema's export plugins, in order (an older stored schema may have none). */
export const exportsOf = (s: Schema): ExportDef[] => s.export ?? [];

/** A schema's settings (an older stored schema may have none). */
export const settingsOf = (s: Schema): SettingsDef => s.settings?.[0] ?? { id: SETTINGS_ID };

/** The pattern a type's IDs must match beyond the ID rule: its own `idPattern`, else the project's. `any` asks for nothing. */
export function idPatternFor(s: Schema, type: TypeDef): string | undefined {
  if (type.ids === "auto") return undefined;
  const p = type.idPattern ?? settingsOf(s).idPattern;
  return p === undefined || p === "any" ? undefined : p;
}

/** Where a type's IDs must be unique (§5.2): its own `idScope`, else the project's, else among every entity. */
export function idScopeFor(s: Schema, type: TypeDef): "type" | "universal" {
  return type.idScope ?? settingsOf(s).idScope ?? "universal";
}

// ------------------------------------------------------------ patterns

/**
 * Patterns with names, for a string field's or a wizard parameter's `pattern`, so a schema
 * says what it means rather than spelling a regex each time. `identifier` is a C-style name:
 * a letter or _, then letters, digits and _ (camelCase, PascalCase, snake_case, SCREAMING_SNAKE).
 */
export const PATTERNS: Readonly<Record<string, { regex: string; says: string }>> = {
  identifier: { regex: "^[A-Za-z_][A-Za-z0-9_]*$", says: "be an identifier: a letter or _, then letters, digits or _" },
};

/** A `pattern` as a test and what to say when a value fails it; throws if it isn't a valid regex. */
export function readPattern(pattern: string): { re: RegExp; says: string } {
  const preset = PATTERNS[pattern];
  if (preset) return { re: new RegExp(preset.regex, "u"), says: preset.says };
  return { re: new RegExp(pattern, "u"), says: `match ${pattern}` };
}

// ------------------------------------------------------------ type expressions

export class TypeSyntaxError extends Error {}

const SIMPLE = new Set(["string", "int", "float", "bool", "datetime", "duration", "json"]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parse `list<ref<Projectile|Enemy>>` and friends. Names are checked later, by resolve.ts. */
export function parseType(text: string): FieldType {
  let i = 0;
  const s = text.replace(/\s+/g, "");
  const fail = (msg: string): never => {
    throw new TypeSyntaxError(`${msg} in type "${text}"`);
  };
  const word = (): string => {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
    if (!m) fail(`expected a name at position ${i + 1}`);
    i += m![0].length;
    return m![0];
  };
  const eat = (ch: string) => {
    if (s[i] !== ch) fail(`expected "${ch}" at position ${i + 1}`);
    i++;
  };
  const type = (): FieldType => {
    const w = word();
    if (SIMPLE.has(w)) return { kind: w } as FieldType;
    switch (w) {
      case "list": {
        eat("<");
        const of = type();
        eat(">");
        if (of.kind === "list") fail("lists of lists aren't supported");
        return { kind: "list", of };
      }
      case "ref": {
        eat("<");
        const names = [word()];
        while (s[i] === "|") (i++, names.push(word()));
        eat(">");
        if (names.includes("any")) {
          if (names.length > 1) fail('"any" can\'t be combined with other targets');
          return { kind: "ref", targets: "any" };
        }
        return { kind: "ref", targets: names };
      }
      case "enum":
      case "struct":
      case "union": {
        eat("<");
        const name = word();
        eat(">");
        return { kind: w, name };
      }
      default:
        return fail(`unknown type "${w}"`);
    }
  };
  const t = type();
  if (i !== s.length) fail(`unexpected "${s.slice(i)}"`);
  return t;
}

export function formatType(t: FieldType): string {
  switch (t.kind) {
    case "enum":
    case "struct":
    case "union":
      return `${t.kind}<${t.name}>`;
    case "ref":
      return `ref<${t.targets === "any" ? "any" : t.targets.join("|")}>`;
    case "list":
      return `list<${formatType(t.of)}>`;
    default:
      return t.kind;
  }
}

export const isValidName = (name: string): boolean => NAME.test(name);

/**
 * The rule every ID follows (§5.2): no `@`, which starts a condition in column B (§15.3),
 * and no whitespace at either end. A type's `idPattern` can ask for more.
 */
export const isValidId = (id: string): boolean => id !== "" && !id.includes("@") && id.trim() === id;
