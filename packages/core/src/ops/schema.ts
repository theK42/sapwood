// Schema ops (DESIGN §5.9, §8.1): plain changes to the schema, against stable IDs.
//
// The schema is a tree of nodes, each with a stable ID: the definitions in each section
// (types, traits, structs, unions, enums, rules), and the fields of types, traits and
// structs. Four plain ops cover every change:
//
//  - addSchema: add a definition to a section, or a field to its owner, after a sibling;
//  - removeSchema: remove one (a definition goes with its fields);
//  - setSchema: set or clear one property of one node (`name`, `type`, `min`, `members`…);
//  - moveSchema: put one after another of its siblings (or first), in the same place.
//
// Schemas are values: an op builds a new schema and never changes the old one, so a
// resolved schema can be cached per schema object.
//
// Schema ops never write cells. They change how cells are read (§5.9): a field whose
// type changes is re-read under the new type, a removed field's cells become scratch.
// The renames that do rewrite cells are the intent ops in rename.ts.

import type { Id, Schema } from "../schema/model.ts";

export const SECTIONS = ["dimensions", "enums", "traits", "structs", "unions", "types", "rules", "wizards", "settings", "export"] as const;
export type Section = (typeof SECTIONS)[number];

/** A definition or a field, as it is in the schema. */
export type SchemaDef = { id: Id; [key: string]: unknown };

/** Where a node lives: a section, or the type, trait or struct whose field it is. */
export type SchemaParent = Section | Id;

export interface SchemaNode {
  id: Id;
  parent: SchemaParent;
  def: SchemaDef;
}

/** Sections whose definitions have fields. */
const WITH_FIELDS: readonly Section[] = ["traits", "structs", "types"];
export const isSection = (p: SchemaParent): p is Section => (SECTIONS as readonly string[]).includes(p);

/** Properties that hold lists of names. Concurrent changes to them merge item by item (see mergeList). */
export const LIST_KEYS: ReadonlySet<string> = new Set(["members", "traits", "variants", "values", "varies"]);

const nodeCache = new WeakMap<Schema, Map<Id, SchemaNode>>();

/** Every node by ID. The first one wins if the schema (as authored) repeats an ID; resolve reports it. */
export function schemaNodes(schema: Schema): Map<Id, SchemaNode> {
  let nodes = nodeCache.get(schema);
  if (nodes) return nodes;
  nodes = new Map();
  for (const section of SECTIONS)
    for (const d of (schema[section] ?? []) as unknown as SchemaDef[]) {
      if (!nodes.has(d.id)) nodes.set(d.id, { id: d.id, parent: section, def: d });
      if (WITH_FIELDS.includes(section))
        for (const f of d.fields as SchemaDef[]) if (!nodes.has(f.id)) nodes.set(f.id, { id: f.id, parent: d.id, def: f });
    }
  nodeCache.set(schema, nodes);
  return nodes;
}

/** A node's own properties: everything but its ID and fields. */
export function propsOf(def: SchemaDef): Record<string, unknown> {
  const { id: _id, fields: _fields, ...rest } = def;
  return rest;
}
