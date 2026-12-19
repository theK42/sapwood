// A small project for the server's tests, and helpers for them.

import { docLines, type Doc, type ProjectDef } from "@thek42/sapwood-core";
import { loadRustCore, RustSapwood, rustProjectDoc, type RustCore, type RustDoc, type Served } from "@thek42/sapwood-core/node";
import type { State } from "./core.ts";

export const SCHEMA = `
types:
  Weapon:
    fields:
      damage: float
      shots: "list<ref<Ammo>>"
  Ammo: { fields: { speed: float } }
  Config:
    singleton: true
    fields: { lives: int }
`;
export const PROJECT = `
sheets:
  - name: Weapons
    layouts: { Weapon: [damage, shots] }
    rows:
      - [Weapon, w1, 10, '["a1"]']
      - [Weapon, w2, "=C1*2"]
  - name: Ammo
    rows:
      - [Ammo, a1, 900]
      - [Ammo, a2, 600]
      - [Config]
      - [.lives, 3]
`;

/** Everything a project holds, as the core gives it: each type's entities, inactive ones too, and each singleton. */
export function contents(s: Served): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, t] of s.resolved.types) out[name] = t.def.singleton ? s.singleton(name) : s.query(name, { inactive: true });
  return out;
}

/** The Rust core, as the server's tests run it. */
export function rust(): RustCore {
  const core = loadRustCore();
  if (!core) throw new Error("The Rust core isn't built: npm run rust");
  return core;
}

/** A new project, as `init` makes one: `.state` is its document, for Repo.init. */
export const load = (schemaYaml: string, def: ProjectDef | string, salt = ""): RustSapwood => new RustSapwood(rust(), rustProjectDoc(rust(), schemaYaml, def), salt);

/** A document as the Rust core holds it, from any form a test has one in. */
export function rustDocOf(x: Served | State | Doc | RustDoc): RustDoc {
  if (x instanceof RustSapwood) return x.state;
  if ("lines" in x && typeof x.lines === "function") return x as RustDoc;
  const r = (x as { r?: RustDoc }).r;
  if (r) return r;
  return rust().Doc.fromLines([...docLines(x as Doc)]);
}

/** Whether two documents are the same, whatever forms they're in. */
export const sameDoc = (a: Served | State | Doc | RustDoc, b: Served | State | Doc | RustDoc): boolean => rustDocOf(a).same(rustDocOf(b));
