// A generated large project (DESIGN §12.4, ROADMAP Phase 6), shaped like a live game's data:
// a lookup sheet of strings (40% of the rows), two sheets of about an eighth each (lines of
// dialogue, and events that tie items, characters and lines together), a few small sheets of
// characters, and many sheets of items. Mostly text, about 8 cells a row, so 2M rows is about
// 16M cells. Every reference points at an entity that exists, so it validates clean.
//
// A share of the cells (`formulas`, 0 to 1) are formulas instead of constants: arithmetic on the
// row, text built from the row, and ENTITY() lookups through its references. Which cells are
// formulas is fixed by a hash of where they are, so a project is the same every time it's made.
//
// The document is built directly: a light project gives the sheets' row and column IDs and binds
// the formulas, and the cells go straight into the document, never into a formula engine (which
// is what doesn't fit at this size).

import { Project } from "../project/project.ts";
import { cellKey, cloneDoc, type Doc } from "../ops/doc.ts";
import type { Content } from "../formula/content.ts";
import { resolveSchema } from "../schema/resolve.ts";
import { parseSchema } from "../schema/yaml.ts";

export interface LargeOptions {
  /** Rows in all, across every sheet. */
  rows: number;
  /** About the share of all cells that are formulas, 0 to 1 (types, IDs and references never are, so past about 0.6 it's every field that can be). */
  formulas: number;
  /** Sheets of items. */
  itemSheets?: number;
}

const SCHEMA = `
types:
  Character:
    fields: { name: string, faction: string, hp: int, speed: float, portrait: string }
  Item:
    fields: { name: string, value: int, weight: float, icon: string, owner: "ref<Character>", description: string }
  Line:
    fields: { speaker: "ref<Character>", text: string, audio: string, priority: int, next: "ref<Line>", mood: string, duration: float }
  Event:
    fields:
      trigger: string
      target: "ref<Item>"
      actor: "ref<Character>"
      line: "ref<Line>"
      weight: int
      chance: float
      cooldown: float
      tags: string
      notes: string
      value: int
  Str:
    fields: { en: string, fr: string, de: string, es: string, context: string }
`;

/** A field's kind, for the constant and the formula it gets. */
type Kind = "string" | "int" | "float" | "ref";
interface Field {
  name: string;
  kind: Kind;
}
const FIELDS: Record<string, Field[]> = {};
for (const def of parseSchema(SCHEMA).schema.types) {
  FIELDS[def.name] = def.fields.map((f) => ({ name: f.name, kind: f.type.kind === "ref" || f.type.kind === "int" || f.type.kind === "float" ? f.type.kind : "string" }));
}

/** A number in [0, 1) from a few integers, the same every time. */
function hash(a: number, b: number, c: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be59b, 0xc2b2ae35) ^ Math.imul(c + 0x27d4eb2f, 0x165667b1);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 32;
}

const WORDS = "the a of to and in that it with for as was on be at by this had not are but from or have an they which one you were her all she there would their we him been has when who will more no if out so said what up its about into than them can only other new some could time these two may then do first any my now such like our over man me even most made after also did many before must through back years where much your way well down should because each just those people how too little state good very make world still own see men work long get here between both life being under never day same another know while last might us great old year off come since against go came right used take three".split(" ");
/** Some words of text, `n` of them, picked by the hash of `seed`. */
function words(seed: number, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(WORDS[Math.floor(hash(seed, i, 7) * WORDS.length)]!);
  return out.join(" ");
}

interface SheetPlan {
  name: string;
  type: string;
  rows: number;
}

/** How many rows of each kind, in sheet order. */
function plan(o: LargeOptions): SheetPlan[] {
  const n = o.rows;
  const strs = Math.round(n * 0.4);
  const lines = Math.round(n * 0.125);
  const events = Math.round(n * 0.125);
  const chars = Math.max(4, Math.round(n * 0.01));
  const items = Math.max(1, n - strs - lines - events - chars);
  const itemSheets = Math.max(1, Math.min(o.itemSheets ?? 60, items));
  const out: SheetPlan[] = [];
  const split = (name: string, type: string, total: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const rows = Math.floor(total / count) + (i < total % count ? 1 : 0);
      out.push({ name: count > 1 ? `${name}${i + 1}` : name, type, rows });
    }
  };
  split("Characters", "Character", chars, 4);
  split("Items", "Item", items, itemSheets);
  split("Lines", "Line", lines, 1);
  split("Events", "Event", events, 1);
  split("Strings", "Str", strs, 1);
  return out;
}

/** The schema of a generated large project, as YAML. */
export const LARGE_SCHEMA = SCHEMA;

/** Each sheet of a generated project, and its rows: each cell a formula's text, a constant, or null for blank. */
function* sheetsOf(o: LargeOptions): Generator<{ name: string; width: number; rows: Generator<(string | number | null)[]> }> {
  const sheets = plan(o);
  const count = (type: string) => sheets.filter((s) => s.type === type).reduce((n, s) => n + s.rows, 0);
  const totals = { Character: count("Character"), Item: count("Item"), Line: count("Line") };
  const idOf = (type: string, i: number) => `${type.toLowerCase()}_${i}`;
  for (const [si, plan] of sheets.entries()) {
    const fields = FIELDS[plan.type]!;
    // The first entity of this type on this sheet, counting across its sheets.
    const first = sheets.slice(0, si).filter((x) => x.type === plan.type).reduce((n, x) => n + x.rows, 0);
    const col = (name: string) => String.fromCharCode(67 + fields.findIndex((f) => f.name === name)); // C, D, …
    // Only fields other than references can be formulas: each of them is one more often, for the share of all cells.
    const chance = (o.formulas * (2 + fields.length)) / fields.filter((f) => f.kind !== "ref").length;
    const rows = function* () {
      for (let r = 0; r < plan.rows; r++) {
        const i = first + r;
        yield [
          plan.type,
          idOf(plan.type, i),
          ...fields.map((f, j) => (o.formulas > 0 && hash(si, r, j) < chance ? formulaFor(plan.type, f, r + 1, col) : null) ?? constant(plan.type, f, i, j, totals, idOf)),
        ];
      }
    };
    yield { name: plan.name, width: 2 + fields.length, rows: rows() };
  }
}

/** A generated large project's document. */
export function largeDoc(o: LargeOptions): Doc {
  const p = new Project(resolveSchema(parseSchema(SCHEMA).schema));
  // Every sheet first, then the cells, written straight into the document (the engine isn't told:
  // the document is what's returned), so no sheet's rows are read while the next is made.
  const made: [string, (string | number | null)[][]][] = [];
  for (const plan of sheetsOf(o)) {
    const sheet = p.addSheet(plan.name);
    const rows = [...plan.rows];
    p.insert(sheet, "row", 1, rows.length);
    p.insert(sheet, "col", 1, plan.width);
    made.push([sheet, rows]);
  }
  for (const [sheet, rows] of made) {
    const s = p.wb.sheet(sheet);
    const rowIds = s.rows.order();
    const colIds = s.cols.order();
    const cells = p.doc.sheets.get(sheet)!.cells;
    rows.forEach((row, r) =>
      row.forEach((v, c) => {
        if (v === null) return;
        const content: Content = typeof v === "string" && v.startsWith("=") ? p.parseInput(sheet, v) : { v };
        cells.set(cellKey(rowIds[r]!, colIds[c]!), content);
      }),
    );
  }
  return cloneDoc(p.doc);
}

/** A generated large project as the rows form of `init --from` (docFromRowLines), a line at a time. */
export function* largeRowLines(o: LargeOptions): Generator<string> {
  yield JSON.stringify({ format: "sapwood-rows" });
  for (const plan of sheetsOf(o)) {
    yield JSON.stringify({ sheet: plan.name });
    for (const row of plan.rows) yield JSON.stringify(row);
  }
}

/** A field's constant value, for entity `i` of its type. */
function constant(type: string, f: Field, i: number, j: number, totals: { Character: number; Item: number; Line: number }, idOf: (type: string, i: number) => string): string | number | null {
  const h = hash(i, j, 1);
  switch (f.kind) {
    case "int":
      return Math.floor(h * 1000);
    case "float":
      return Math.round(h * 1000) / 100;
    case "ref": {
      if (type === "Line" && f.name === "next") return i + 1 < totals.Line && h < 0.8 ? idOf("Line", i + 1) : null;
      const target = f.name === "target" ? "Item" : f.name === "line" ? "Line" : "Character";
      return idOf(target, Math.floor(h * totals[target]));
    }
    case "string":
      if (type === "Str" && f.name !== "context") return words(i * 8 + j, 6 + Math.floor(h * 14));
      if (type === "Line" && f.name === "text") return words(i * 8 + j, 8 + Math.floor(h * 20));
      if (f.name === "description" || f.name === "notes") return h < 0.5 ? words(i * 8 + j, 4 + Math.floor(h * 20)) : null;
      if (f.name === "audio" || f.name === "icon" || f.name === "portrait") return `${type.toLowerCase()}/${i}.${f.name === "audio" ? "ogg" : "png"}`;
      return words(i * 8 + j, 1 + Math.floor(h * 3));
  }
}

/** A formula giving a field of its kind, from its row (`a1`) and the row's references. */
function formulaFor(type: string, f: Field, a1: number, col: (name: string) => string): string | null {
  const fields = FIELDS[type]!;
  const has = (name: string) => fields.some((x) => x.name === name);
  switch (f.kind) {
    case "ref":
      return null; // references stay constants: a formula giving an ID is rare
    case "string":
      return `=B${a1}&"_${f.name}"`;
    case "int":
      // A lookup through a reference where the row has one, or the length of the row's ID.
      if (has("actor")) return `=ENTITY(${col("actor")}${a1}).hp+1`;
      if (has("speaker")) return `=ENTITY(${col("speaker")}${a1}).hp*2`;
      return `=LEN(B${a1})*3`;
    case "float":
      if (has("owner")) return `=ENTITY(${col("owner")}${a1}).speed/2`;
      return `=LEN(B${a1})/4`;
  }
}
