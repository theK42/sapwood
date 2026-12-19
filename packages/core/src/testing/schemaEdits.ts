// Random schema edits through the project API, some cell edits among them, for property tests:
// schema.props.test.ts, and comparing the Rust core with this one (rust.test.ts).

import { ApiError } from "../api/sapwood.ts";
import { OpError, type Doc } from "../ops/doc.ts";
import type { Op } from "../ops/ops.ts";
import { int, pick, type Gen } from "./edits.ts";
import { Project, type Edit } from "./project.ts";

export const SCHEMA = `
enums:
  Element: { members: [kinetic, fire, ice] }
structs:
  Cost: { fields: { currency: string, amount: int } }
  Box: { fields: { w: float } }
  Circle: { fields: { r: float } }
unions:
  Shape: { variants: [Box, Circle] }
traits:
  Visual: { fields: { sprite: string } }
types:
  Weapon:
    traits: [Visual]
    fields:
      damage: float
      element: { type: "enum<Element>", default: fire }
      main: "ref<Projectile>"
      cost: "struct<Cost>"
      shape: "union<Shape>"
  Projectile: { fields: { speed: float } }
  GameConfig: { singleton: true, fields: { lives: int, revive: "struct<Cost>" } }
`;

export const ROWS = [
  ["Weapon", "blaster", "b.png", "3", "fire", "bolt", '{"currency": "gold", "amount": 5}', '{"kind": "Box", "w": 2}'],
  ["#Weapon", "old", "", "1", "ice"],
  ["Projectile", "bolt", "5"],
  ["GameConfig"],
  [".revive.amount", "4"],
  ["Projectile", "dart", "=C3*2"],
];

export const schemaStart = (() => {
  const p = Project.load(SCHEMA, { sheets: [{ name: "S", rows: ROWS }, { name: "N", kind: "scratch", rows: [['=ENTITY("bolt").speed']] }] });
  return p.doc;
})();

const NAMES = ["x", "y", "speed", "w"];
const TYPENAMES = ["Alpha", "Beta", "Projectile"];
// Members are matched by name when lists merge, so a task that removes `fire` and then
// renames `ice` to `fire` can't be told apart from one that kept `fire`. New names here
// never reuse the base's.
const MEMBERS = ["acid", "void"];
const RENAMED = ["blaze", "frost"];
export const TYPES = ["float", "int", "string", "enum<Element>", "ref<Projectile>", "list<ref<Projectile>>"];

/** One random edit through the project API, or null when it doesn't apply here. */
export function genEdit(g: Gen, p: Project, types: readonly string[] = TYPES): Edit | null {
  const s = p.doc.schema;
  const owners = [...s.types, ...s.traits, ...s.structs];
  // Half the time, Projectile: so both sides often touch the same fields and conflict.
  const owner = (int(g, 1) && owners.find((o) => o.id === "t2")) || pick(g, owners);
  const field = owner.fields.length ? pick(g, owner.fields) : null;
  const named = [...s.types, ...s.structs, ...s.enums, ...s.traits, ...s.unions];
  const sheet = p.sheetId("S");
  try {
    switch (pick(g, ["addField", "removeField", "setField", "setField", "renameField", "renameType", "members", "renameMember", "removeDef", "addDef", "cell", "cell"] as const)) {
      case "addField":
        return p.addField(owner.name, { name: pick(g, NAMES), type: pick(g, types) }, field && int(g, 1) ? field.name : undefined);
      case "removeField":
        return field && p.removeField(owner.name, field.name);
      case "setField":
        return field && p.setField(owner.name, field.name, pick(g, [{ min: int(g, 3) }, { min: null }, { type: pick(g, types) }, { description: pick(g, ["a", "b"]) }]));
      case "renameField":
        return field && p.renameField(owner.name, field.name, pick(g, NAMES));
      case "renameType":
        return p.renameType(pick(g, named).name, pick(g, TYPENAMES));
      case "members": {
        const e = s.enums[0];
        if (!e) return null;
        // Lists merge by name, so a member listed twice (a schema error anyway) isn't generated.
        const fresh = MEMBERS.filter((x) => !e.members.some((m) => m.name === x));
        const add = int(g, 1) === 1 && fresh.length > 0;
        const members = add ? [...e.members, { name: pick(g, fresh) }] : e.members.filter((_, i) => i !== int(g, e.members.length));
        return p.setDef(e.name, { members });
      }
      case "renameMember": {
        const e = s.enums[0];
        return e && e.members.length ? p.renameEnumMember(e.name, pick(g, e.members).name, pick(g, RENAMED)) : null;
      }
      case "removeDef":
        return p.removeDef(pick(g, named).name);
      case "addDef":
        return p.addDef("types", { name: pick(g, TYPENAMES), traits: [], fields: [{ name: "hp", type: "int" }] });
      case "cell":
        return p.set(sheet, `${pick(g, ["A", "B", "C", "D", "E"])}${1 + int(g, 7)}`, pick(g, ["", "Weapon", "Projectile", "fire", "ice", "acid", "bolt", "7"]));
    }
  } catch (e) {
    // Edits refused as they stand: an op that doesn't apply, a schema with problems, or a name the API can't find.
    if (e instanceof OpError || e instanceof ApiError || /^(Can't|.* already used|.* valid name)/.test((e as Error).message) || /^(No |.* has no field|.* already has a field|.* can't have fields|Use rename)/.test((e as Error).message)) return null;
    throw e;
  }
}

export function task(doc: Doc, salt: string): Project {
  const p = Project.fromDoc(doc);
  p.wb.idSalt = salt;
  return p;
}

export function genSchemaOps(g: Gen, doc: Doc, salt: string, max = 5): { p: Project; edits: Edit[]; ops: Op[] } {
  const p = task(doc, salt);
  const edits: Edit[] = [];
  for (let i = int(g, max); i > 0; i--) {
    const e = genEdit(g, p);
    if (e) edits.push(e);
    if (int(g, 2) === 0) p.s.validate(); // what validation keeps must survive schema edits
  }
  return { p, edits, ops: edits.flatMap((e) => e.ops) };
}
