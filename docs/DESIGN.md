# Sapwood — Design Document

> **Status:** Draft 8, 2026-11-20 (formula engine decided by spike S1, grid component by spike S2, op rebase by spike S3). Decisions marked **Decided** came out of design discussion; items marked **Open** are listed again in [§14](#14-open-questions).

---

## 1. Summary

Sapwood is a version-controlled, validated game-data authoring system that looks and feels like a spreadsheet.

Designers work in a real spreadsheet: formulas, cross-sheet references, scratch space, copy/paste. Product managers work in generated forms and wizards. Engineers and LLMs work in JSON through a CLI, HTTP API and MCP server. Every view reads and writes the same versioned store. Every change is part of a **task** (a set of edits) that can only **land** once the merged result passes validation. Output is one JSON file per **content pack**, consumed by the game client.

## 2. Goals and non-goals

### Goals

1. A familiar interface for large-scale designer work: a real spreadsheet, not a fake one.
2. Automated validation with immediate, in-place feedback.
3. Full history, with per-cell and per-entity history and revertible changes.
4. Many users editing at the same time, through parallel tasks and branches.
5. Non-spreadsheet editing (forms, wizards) for less technical team members.
6. Text/JSON/CLI editing for scripts and LLM connections.
7. Security: authenticated users, role-based permissions, scoped tokens, an audit trail.

### Non-goals (for now)

- Live co-editing of the *same* task (Google Docs-style). Concurrency comes from parallel tasks.
- Review and approval workflows, and protected branches. These come later and are always optional.
- Asset validation as a built-in feature. Asset paths are plain `string` fields, and game-specific checks are custom rules (§5.7).
- Catching content bugs that are valid data (an off-by-one texture, an unused entity). That is QA's job.
- Hot reload into a running client. There is no client yet.
- Codegen and binary formats as built-in features. A plugin hook is a stretch goal (§10.4).
- Localization, platform and version variants, and experiments are proposed in §15, not built.

### Target scale

| Scenario | Entities | Notes |
|---|---|---|
| Realistic dev/test | 50–500 | Day-to-day for the first months |
| Comfortable target | 10k | "Thrilled" scenario |
| Design ceiling | 100k | Must not need a redesign; may need tuning |
| Large projects (2026-12-02) | 2M rows | About 17M cells, up to 20% of them formulas. A redesign of what's held in memory and how it's stored and sent (§12.4) |

**The large-project ceiling** (2026-12-02). Importing a nine-year-old live game's data (a JSON export: about 1.5M rows and 12.7M cells, no formulas) went well past the 100k ceiling, and failed: the document is about 910 MB as JSON, over V8's string limit; 280k of its rows took 4 GB of server memory; and the web app loads the whole project. A live game took nine years to reach 1.5M rows, so the new ceiling is 2M rows, about 17M cells. Its own data uses few formulas (under 2% of cells, estimated) but a fifth of its cells could use them, so the design allows up to 20%. §12.4 says what changes. The 10k and 100k targets of §12.3 still hold.

## 3. Glossary

| Term | Meaning |
|---|---|
| **Schema** | The set of types, fields, enums and validation rules. Versioned like data. |
| **Type** | An entity type such as `Weapon`. Every entity of every type has a string ID. |
| **Trait** | A reusable, named group of fields that types can include. `ref<Trait>` accepts any type that has it. |
| **Struct / union** | A named value shape with no ID of its own, used as a field type. A union is a tagged choice between structs. |
| **Entity** | One instance of a type. Derived from a *bound row* on a sheet. |
| **Singleton** | A type with at most one instance per branch and no ID, such as `GameConfig`. Entered one field per row (§6.8). |
| **ID** | A string that identifies a keyed entity. **Globally unique** across all types and packs by default; a project or type can make it unique only within its type (§5.2). |
| **Sheet** | A grid of cells. Belongs to exactly one pack. May be a *data sheet* or a *scratch sheet*. |
| **Bound row** | A row whose column A names a type (or `#Type`). Its mapped cells are the entity's fields. |
| **Scratch** | Any cell that is not a bound field: unbound rows, unmapped columns, and whole scratch sheets. Versioned, never exported. |
| **Layout** | For one sheet and one type, the mapping from columns to fields. |
| **Content pack** ("pack") | A node in the pack tree. Exported as one file. Called "pack" for short in prose, CLI flags (`--pack`), schema properties and export fields. |
| **Op** | One atomic edit, such as `setCell` or `insertRows`. |
| **Task** | An ordered list of ops on top of a base commit on one branch. Lands atomically. |
| **Commit** | The result of landing a task or merging a branch. Immutable. |
| **Branch** | A line of commits forked from a parent branch. `main` is the root. |
| **Head** | The latest commit on a branch. |

## 4. Architecture

### 4.1 The key decision: sheets are the source of truth; entities are derived

**Decided.** The authored truth is **schema + sheet documents** (cells, row order, layouts, formats, formulas). Entities are a **derived projection**: the system classifies rows, parses cells, evaluates formulas and builds an indexed entity store from the result.

Why: formulas live in cells. If entities were primary and sheets were a "view", every formula-backed field would have two competing truths (the formula and the value), and every non-sheet edit would have to decide which one wins. With sheets primary, the rules are simple:

- The JSON view, form view and CLI **read** from the derived entity store.
- They **write** by emitting ordinary sheet ops against the entity's home row. Creating an entity inserts a row; editing a field sets a cell.
- Writing a field whose cell holds a formula is rejected unless the caller explicitly asks to replace the formula with a literal (§9.3).

"Core is a relational database" still holds logically. Types are relations, IDs are keys and references are foreign keys, all enforced by validation. Physically, the store is an **op log plus snapshots** (§12). The relational entity model is rebuilt from it and indexed in memory.

### 4.2 Layers

```
 ┌───────────── Clients ──────────────────────────────────────────────┐
 │ Web app: Home (pack tree) · Spreadsheet · Forms · History          │
 │ CLI · MCP server · HTTP consumers (game builds, CI)                │
 └──────────────┬─────────────────────────────────────────────────────┘
                │ HTTP + WebSocket (ops in; state, validation, events out)
 ┌──────────────┴───────────── Server ────────────────────────────────┐
 │ Auth & permissions · Task/branch service · Land queue · Export     │
 │ In-memory materialized state per active branch head (+ overlays)   │
 └──────────────┬─────────────────────────────────────────────────────┘
                │
 ┌──────────────┴────────────── @thek42/sapwood-core (shared, no I/O) ┐
 │ Schema model · Sheet model · Ops (apply/invert/rebase)             │
 │ Row classification · Cell parsing · Formula engine · Validation    │
 │ Entity projection · Export (JSON)                                  │
 └──────────────┬─────────────────────────────────────────────────────┘
                │
 ┌──────────────┴───────────── Storage (SQLite) ──────────────────────┐
 │ Commits · Op log · Tasks · Branches · Snapshots · Users · Audit    │
 └────────────────────────────────────────────────────────────────────┘
```

`@thek42/sapwood-core` is pure and deterministic, and runs both **in the browser and on the server**. The browser uses it for instant formula results and validation while typing. The server uses it as the authority when landing and exporting. Same code means identical results.

## 5. Schema

### 5.1 Scope and permissions

The schema covers types, fields, enums, the pack tree, validation rules, default layouts, wizards and export config. It is **versioned in the same op log as data**, so a task can contain schema and data changes together and land them atomically, including migrations.

**Decided.** Schema and validation editing is separate from data editing, and needs the **Developer** role (§11).

Every type, field and enum has a **stable internal ID**. Names are display and export labels, so renaming a field is a metadata change and layouts never break.

### 5.2 Types

**Decided.** Every entity type is keyed: every entity has a string ID in column B, unique across every type by default (see ID scope below), and exports as part of an `id → fields` map. There are no keyless or array-shaped types. Clients get dictionaries directly, rather than rebuilding them from arrays at load time. Singletons are the one exception.

**Singletons.** **Decided.** A singleton type (`singleton: true`) has exactly zero or one instance per branch, for things like `GameConfig`.

- **No ID.** The type name is its identity. Singletons aren't in the global ID namespace, and `ref` can't point at them (a ref to the only instance carries no information).
- **One pack.** The schema names the singleton's pack (`pack:`, default `root`). Every field entry must be on a sheet in that pack. A singleton can't be split across packs or repeated per pack.
- **Optional.** A missing singleton, or a missing field, is not an error unless the field is `required`. Clients are expected to have good defaults.
- **Entered as rows**, either in a block or as qualified field rows anywhere in its pack (§6.8). Each field may have at most one active entry in the branch.
- **Exported** under a top-level `singletons` key in its pack's file (§10.1).
- Traits, structs and lists work in singletons just as in entity types.

Type, trait and field names are identifiers: a letter or `_`, then letters, digits or `_`. So they can't contain `.`, which separates names in singleton rows, or `@`, which separates a field from its override (§15.2).

**IDs have one rule** (decided 2026-12-09, relaxed 2026-12-11): no `@`, so `@` in column B can only separate an ID from a condition (an override row, §15.3), and no whitespace at either end. Anything else goes: `glow-2`, `1h_reward`, `token+female`, `Table:id`, `fade_0.5s`, since a game often looks IDs up by exact string (asset names, localization keys with variant suffixes) and can't rename them. (IDs were identifiers for two days; a real import had 275k IDs that weren't.) An ID that breaks the rule is a validation error (`id.invalid`), not a reason to refuse a project: an imported project with other IDs loads, and renaming fixes it, refs and all. A number typed as an ID is a number, not text (`id.not-text`): `'1001` keeps it as text.

**A project or a type can ask for more** with `idPattern`: a regular expression or a preset, as a string field's `pattern` (`idPattern: identifier` for C-style IDs). The schema's `settings: { idPattern: … }` applies to every type; a type's own `idPattern` replaces it, and `idPattern: any` asks for nothing more. An ID that doesn't match is `id.invalid` too. So a project can be strict everywhere and leave imported types as they came, or the other way round. The settings are one schema node (ID `$settings`, always there), so they're set, undone, merged and shown in history like any definition's properties.

**ID scope (2026-12-12).** Where an ID must be unique, always regardless of case (Q3). By default, **among every entity** of every type, as before. `idScope: type`, in the settings or on a type, makes a type's IDs unique only **within its type**: an `Item` and a `Spell` may both be `fire`. A type's own `idScope` (`type` or `universal`) replaces the settings'; a universal type's IDs can't be shared with any entity, whatever the other's scope. A trait with `idScope: trait` makes its entities' IDs unique among all of them, whatever their types, so a ref to the trait needs only the ID. Two entities clash (`id.duplicate`, saying which scope) when they're of one type, either type is universal, or a trait of both is `idScope: trait`. A lookup by ID alone looks among the types it can mean, and asks which when that's more than one: a ref finds the entity of a type it may point at, and two of them are `ref.ambiguous` (a `ref<any>`, or a trait without `idScope: trait`); `ENTITY(id, [type])` takes a type or trait, entity values keep their type (so `ENTITY("fire", "Item").cost` reads the Item), and `ENTITY("fire")` with two is `#REF!`; `REFS` looks among the field's targets; rules run for each entity whose ID is unique in its type. The API's `get`, `set`, `delete`, `commentOut`, `uncomment`, `refs` and `form`, and patches naming an entity by ID, take an optional `type` (HTTP `?type=`, CLI `get --type`, MCP `type`); where a patch names entities in a list or as where another goes (`moveEntities`' `ids`, `create`'s `after`), each may be `{ id, type }` (`EntityName`; CLI `move --type`, `create --after-type`). Move reviews resolve every entity to its type: reports and offers carry types, and `choices` ticks offers by their `key`, `Type:id`. Without a type, an ID of several types is `ambiguous`. A new or renamed ID is taken only by an entity it can't share it with, and a rename (`renameId` carries the type) rewrites only the refs that may point at that type. Export gives each ref the type it points at.

**Array tables: `ids: auto` (2026-12-11).** A type whose rows are entries of a list (playlist entries, steps) needn't be named row by row. With `ids: auto`, column B stays blank (a value typed there is `id.auto`), and each row's entity has a hidden ID from its sheet and row (`~<sheet>.<row>`), which stays the same as rows are inserted and moved; the API reads and sets it by that ID, creates it without `$id`, and refuses to rename it or give it a `$where`. Nothing may refer to it: a schema `ref<T>` naming it is a schema error, and a `ref<any>` or trait ref reaching one is `ref.auto`. It exports as an array (§10.1). **An array split up is an error by default** (`array.split`): its active rows must be on one sheet. Splitting is allowed only where the type says so, as a known compromise for imported data: `split: sheets` (several sheets of one pack) or `split: packs` (any sheets).

### 5.3 Field types

| Type | Cell input | Stored/exported | Constraints |
|---|---|---|---|
| `string` | Text | JSON string | `minLength`, `maxLength`, `pattern`, `nonEmpty` |
| `int` | `12`, `-3`, or an integral formula result (`3.0` → `3`) | JSON number | `min`, `max`. Default range is JS safe-integer (±2⁵³). `int64` is out of scope |
| `float` | Number | JSON number (IEEE double) | `min`, `max`, `finite` (default true) |
| `bool` | Checkbox. Accepts `TRUE/FALSE`, `1/0`, `yes/no` (case-insensitive) | JSON boolean | — |
| `enum<E>` | Dropdown of member names | Member name as string | Must be a member |
| `ref<T₁\|T₂\|…>` / `ref<Trait>` / `ref<any>` | ID string, with autocomplete | `{ "type", "id" }` object by default; exporter option (§10.2) | Target exists (exact, case-sensitive match), is active, has an allowed type or trait, and is reachable under pack rules (§7.2) |
| `datetime` | ISO 8601. `2026-11-14 18:00` with no offset is read as UTC; explicit offsets are converted | ISO 8601 UTC string `2026-11-14T18:00:00Z` | `min`, `max` |
| `duration` | `1d 2h 30m`, `90s`, `PT1H30M` | Seconds as a JSON number | `min`, `max` |
| `list<T>` | JSON array in one cell, *or* repeated columns (§6.4) | JSON array | `minItems`, `maxItems`, `unique`. `T` is any scalar, ref, struct or union type |
| `json` | JSON text. Edited in a JSON editor panel (§9.2) | Raw JSON value | Optional JSON Schema |
| `struct<S>` | Panel form editor, or flattened sub-columns (§5.6) | JSON object | Field constraints of `S` |
| `union<U>` | Panel form editor: pick a variant, then fill its fields (§5.6) | JSON object with a discriminator field | Valid variant; that variant's field constraints |

A `pattern` is a regular expression or a preset's name. The one preset, `identifier`, is a C-style name: a letter or `_`, then letters, digits or `_` (so camelCase, PascalCase, snake_case and SCREAMING_SNAKE_CASE all pass). Wizard parameters and a type's `idPattern` (§5.2) take the same `pattern`, and `identifier` is what the MCP server's wizard guide tells an LLM to use for anything that becomes an ID or a pack or sheet name.

Applies to all types:

- **Presence.** Each field is `required` (blank cell is an error), `optional` (blank exports as omitted), or has a `default` (blank exports the default). **Decided default:** `optional`, with blanks omitted from export.
- **JSON Schema** (a `json` field's `jsonSchema`) is checked by validation, and the panel editor builds its form from it. Understood: `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `pattern` and `anyOf`. Other keywords (`$ref`, `if`, formats) are ignored, so such a schema checks less than it says, never more.
- **Time is UTC everywhere.** **Decided.** Storage, display and export are all UTC. Teams across timezones share one human-readable standard. A per-user display timezone may come later as an opt-in.
- **Formulas see datetimes** as spreadsheet serial numbers (days since 1899-12-30, UTC) and durations as days, so date arithmetic and Excel's date functions work as in Excel: `=start + 7`, `=EDATE(start, 1)`, `=end - start`. **Built.**
  - **Reading:** a literal is converted when a formula reads it. Cells store what was typed, and export is unchanged. A `datetime` or `duration` field reads by its type. Text-like fields (string, enum, ref, JSON), column A and the ID column are never converted, so `"2d"` in a string field stays text. Untyped cells (scratch sheets, columns no field uses) recognise an ISO date or a duration. Date text also converts in arithmetic, as in Excel (`="2026-11-14" + 7`).
  - **Duration literals** are Sapwood's addition to Excel's syntax. In a formula, `30s`, `1.5h`, `1h5m` or `1h 5m 30s` is a duration (units `w d h m s ms`; `m` is minutes), so `=cooldown > 30s`. A number followed by a letter is a syntax error in Excel, so no Excel formula changes meaning. There's no quoted form: `"30s"` is text.
  - **Showing:** a formula result that's a date or a duration shows as one (`2026-11-14 18:00`, `1h 5m 30s`), inferred as Excel infers a format. The field's type decides first. Otherwise: date ± number is a date, date − date a duration, duration × number a duration, `DATE` and `EDATE` give dates, and `TIME` a duration. `SUM`, `MAX`, `IF` and the like follow their arguments, and a reference follows the cell it points at.
  - **Equality** of numbers is to 15 significant digits, as in Excel, so `=10s + 20s = 30s`.
  - **Before 1 March 1900**, serials differ from Excel's by one day, because Excel counts a 29 February 1900 that never was.
- **No built-in asset or hash types.** Asset paths are `string`s with game-specific custom rules (e.g. `=ENDSWITH(script, ".lua")`). Hashing IDs for a client is a job for an export plugin (§10.4), not a field type.

### 5.4 Enums

**Decided.** Enums are defined in the schema: an ordered list of member names, optionally with descriptions. Renaming a member is a schema op that rewrites matching cells (§8.2). Exporting enums as integers could be a later per-field option.

### 5.5 Traits

**Decided.** A trait is a named group of fields that any number of types can include. It replaces inheritance.

```yaml
traits:
  Visual:
    id: tr1
    fields:
      sprite:   { id: f20, type: "ref<Sprite>", required: true }
      script:   { id: f21, type: string }

types:
  Enemy:      { id: t5, traits: [Visual], fields: { health: { id: f22, type: int } } }
  PlayerShip: { id: t6, traits: [Visual], fields: { speed:  { id: f23, type: float } } }
```

- Trait fields behave exactly like the type's own fields: they appear in layouts, forms, JSON and export, flattened into the entity. In export there is no nesting.
- `ref<Visual>` accepts any entity whose type includes `Visual`.
- Editing a trait (adding a field, changing a constraint) changes every type that includes it, in one schema op.
- Rules can target a trait (`type: Visual`, as for a type) and then run for every entity that has it.
- Field names must not collide between a type and its traits; that is a schema error.
- **Traits can include other traits.** **Decided.** For example, `Collidable` includes `Visual`, so a type with `Collidable` has both sets of fields, and `ref<Visual>` accepts it.
  - Including the same trait by two paths (diamonds) is fine: its fields appear once.
  - Cycles are a schema error.
  - Field name collisions anywhere in the flattened set are a schema error, as above.

### 5.6 Structs and unions

Rare, but worth doing well, because the alternative today is unvalidated JSON in a cell.

- A **struct** is a named set of fields with no ID. It isn't an entity: it can't be referenced, and it lives inside one field of one entity.
- A **union** is a tagged choice between structs. The export carries a discriminator field (default name `kind`).

```yaml
structs:
  Cost:  { id: s1, fields: { currency: { type: "ref<Currency>" }, amount: { type: int, min: 0 } } }
  Box:   { id: s2, fields: { width: { type: float }, height: { type: float } } }
  Circle:{ id: s3, fields: { radius: { type: float } } }

unions:
  Shape: { id: u1, discriminator: kind, variants: [Box, Circle] }

types:
  ShopItem: { id: t7, fields: { price: { type: "struct<Cost>" } } }
```

How they appear on a sheet is a **layout choice**, like lists (§6.4):

- **Flattened sub-columns** (simple structs): `price.currency` and `price.amount` get their own columns. They're ordinary cells, so formulas, paste and fill all work. Not available for unions or lists of structs.
- **Summary cell + panel editor** (anything): the cell shows a compact read-only summary such as `Box 40×20`. Opening it shows a generated form in a side panel: pick the union variant, then fill its fields, with per-field validation. Lists of structs get a list editor in the same panel.
- **Raw JSON** is always available as a fallback in the panel, and is validated against the struct.

Nesting:

- Structs can contain structs, unions, and lists of either.
- **A union's variants are always structs.** A union directly inside a union adds nothing over flattening its variants into the outer union.
- **Recursion through a struct field** (a union variant containing a list of the same union) is the case that matters for game data: unlock conditions, quest requirements, AND/OR trees. **Decided:** supported. Validation recurses normally. The panel editor shows recursive values as a collapsible tree, with a configurable depth limit (validation error past it). Example:

```yaml
unions:
  Condition: { variants: [HasItem, LevelAtLeast, QuestDone, AllOf, AnyOf, Not] }
structs:
  AllOf: { fields: { conditions: "list<union<Condition>>" } }
  Not:   { fields: { condition: "union<Condition>" } }
```

### 5.7 Validation rules (custom)

Beyond field constraints, Developers write rules as **expressions in the formula language**, so designers can read them and the engine is reused:

```yaml
rules:
  - id: weapon-cooldown-sane
    type: Weapon            # per-entity rule; fields are in scope by name
    severity: warning
    expr: =cooldown >= 0.05
    message: "Cooldown under 50ms is probably a typo"

  - id: loot-table-sums-to-one
    type: LootTable
    severity: error
    expr: =ABS(SUM(REFS(entries, "weight")) - 1) < 0.0001
    message: "Entry weights must sum to 1"
```

- **Per-entity rules** run once per active entity of `type`. Fields are named variables, and `REFS(field, "otherField")` follows references.
- **Global rules** (no `type`) can use aggregate functions such as `ENTITIES("Weapon")`.
- **Severity:** `error` blocks landing; `warning` does not.
- **Rule functions** (from spike S1):
  - Field names are variables in per-entity rules. Rules have no grid, so `hp1` is a field, not a cell.
  - `REFS(field, "other")` follows `ref` and `list<ref>` fields.
  - `ENTITIES(type)` returns IDs; `ENTITIES(type, field)` returns that field's values.
  - `ENTITY(id).field` and `ENTITY(id).id` work as in cells.
  - Rules are not limited by pack reach.

### 5.8 Schema authoring

- **UI.** A schema editor in the web app (the Schema page): the schema as YAML, with what applying it would do shown as it's typed, worked out by core as a trial on the project (changes, problems, data cells turned to scratch, formulas and rules a rename leaves alone, issues added or cleared), applied as YAML like the CLI's. It also has forms for each type, trait, struct, union and enum, with field types picked rather than typed; both edit one working copy, the draft YAML. And a rule editor: what a rule is for, its severity, expression and message, with the expression checked as it's typed against the project as the draft would leave it (whether it reads, how many entities it checks, which it flags).
- **Text.** `sapwood schema get > schema.yaml` and `sapwood schema apply schema.yaml` (inside a task). The text form includes stable IDs, so renames are detected as renames, not as delete + add. `apply` diffs the text against the current schema and emits schema ops. **Decided** (2026-11-21):
  - Items are matched by ID. An item written without one matches the item of the same name in the same place (a rule: the same type and expression), so IDs are needed only to rename; new items get IDs no item has had.
  - A name changed under the same ID is a rename (`renameType`, `renameField`), which rewrites cells (§8.2). Names can be swapped. Enum members have no IDs: with the same number of members, one renamed in place to a name the enum didn't have is a rename (`renameEnumMember`); any other change to the list is a plain change, matched by name.
  - The ops are removals, then renames, then additions and property changes. An item moved to another owner or section is removed and added again.
  - Removing a field whose cells hold data needs `--force`, and the cells that became scratch are listed. Formulas and rules a rename can't rewrite are listed too.
  - Reordering is `moveSchema(id, after)`: a definition or field after one of its siblings (null: first). From the YAML, the fewest moves are made (the longest run already in order stays). Sheets with rows of a type keep each field in its column, as for an added field: their layout is pinned first. In a rebase the last move wins; a move whose sibling is gone on the head goes after the one before it. The Schema page's lists of definitions, rules, wizards and fields are dragged, or Alt+↑↓, into a new order, applied like any change (2026-11-26).
  - Text that doesn't parse or resolve is refused as a whole.

Example, modeled on KRBSG:

```yaml
enums:
  DamageType: { id: e1, members: [kinetic, energy, fire] }

types:
  Texture:
    id: t1
    fields:
      filename:   { id: f1, type: string, required: true }
      isPixelArt: { id: f2, type: bool, default: false }
  Sprite:
    id: t2
    fields:
      shader:  { id: f3, type: "ref<Shader>", required: true }
      texture: { id: f4, type: "ref<Texture>", required: true }
      width:   { id: f5, type: int, min: 1 }
      height:  { id: f6, type: int, min: 1 }
  Weapon:
    id: t3
    fields:
      projectiles: { id: f7, type: "list<ref<Projectile>>", minItems: 1 }
      script:      { id: f8, type: string }
      cooldown:    { id: f9, type: float, min: 0 }
      damage:      { id: f10, type: float }
      damageType:  { id: f15, type: "enum<DamageType>", default: kinetic }
  StarfieldLayer:
    id: t4
    fields:
      density: { id: f11, type: int, min: 0 }
      speed:   { id: f12, type: float }
      alpha:   { id: f13, type: float, min: 0, max: 1 }
      stars:   { id: f14, type: "list<ref<Sprite>>" }
```

### 5.9 Schema migrations

Schema ops in a task change how existing cells are read. That never changes cells directly, except through the explicit rewrite ops in §8.2.

| Change | Effect |
|---|---|
| Rename type/field/enum member | Metadata only (an entity field: layouts hold field IDs), or a cell rewrite (type names in column A, singleton field rows, struct keys and union tags in JSON cells, enum values) |
| Add field | Appended to layouts. Existing rows are blank, so a `required` field causes errors until filled |
| Change field type | Cells are re-parsed under the new type. Failures become validation errors in the same task, to fix before landing |
| Remove field | Requires confirmation if any active cell has data. Cells become scratch rather than being deleted, so no data is lost |
| Remove type | Rows become invalid (unknown type) until deleted or commented out |

**Layouts don't shift.** A default layout follows the schema's field order, so adding a field mid-type (or to a trait, whose fields come first) or removing one would move every later field to a different column. On sheets that already hold rows of the type, the edit first pins the layout as it was: a removed field's column drops out of it and new fields are appended after its last column. Appending a field to the end of a type changes no columns, so nothing is pinned. **Decided.**

**How schema ops are shaped.** The schema is a tree of nodes with stable IDs: the definitions in each section, and the fields of types, traits and structs. Three plain ops cover every change: `addSchema` (a definition or field, after a sibling), `removeSchema` (a definition goes with its fields), and `setSchema` (one property of one node, such as a field's `type` or `min`, or an enum's `members`). Schemas are values: an op makes a new schema and never changes the old one. **Decided.**

## 6. Sheets

### 6.1 Sheet kinds

- **Data sheets** belong to a pack. Their bound rows produce that pack's entities.
- **Scratch sheets** also belong to a pack, for formula reachability (§7.3), but have no bound rows. **Decided:** shared, versioned through tasks like everything else, and referenceable by formulas.

### 6.2 Row classification (column A)

| Column A | Meaning |
|---|---|
| empty | Scratch row |
| `Weapon` (a known entity type) | Active bound row |
| `#Weapon` | **Inactive** bound row: commented out |
| `GameConfig` (a known singleton type) | Singleton block header (§6.8) |
| `#GameConfig` | Inactive block header: the whole block is inactive |
| `.maxLives` | Field row in the current singleton block. Error if no block is open |
| `GameConfig.maxLives` | Qualified singleton field row, valid anywhere in the singleton's pack |
| `#.maxLives`, `#GameConfig.maxLives` | Inactive singleton field row |
| `#` + anything else, including `# Weapon` with a space | Comment/scratch row. A commented-out row has no space after `#` |
| Any other text | **Error**: unknown type or field. Prevents a typo like `Weapn` from silently dropping data |

**Inactive rows** keep their data. Formulas can still read their cells. They are skipped by export, field validation and ID uniqueness. A `ref` that points at an inactive entity is an error ("refers to commented-out entity").

### 6.3 Layouts and the sticky header

**Decided.** Column mapping is a **per-sheet, per-type layout**, defaulting to the schema's field order.

- Column A is always the type and column B is always the ID.
- Columns C onward map to fields according to that sheet's layout for the row's type.
- Cells in a bound row outside the layout's columns are scratch.
- The **sticky header** shows the field names for the type of the row under the cursor. It changes as you move between interleaved types, and can be pinned to a type.
- A thin colored type gutter makes interleaved rows easy to scan.
- Editing a layout (reordering, hiding, adding a field's column) is an op. Layouts reference stable field IDs.

### 6.4 Lists in cells

How a `list<T>` appears is a **layout choice, not a schema choice**. The same field can be a JSON cell on one sheet and repeated columns on another.

- **JSON cell:** `["BlasterBolt", "PlasmaBolt"]`. Each element is parsed and validated, and ref elements get autocomplete.
- **Repeated columns** (often the best choice for short, simple lists): `projectiles[0]`, `projectiles[1]`, `projectiles[2]` over N columns. Trailing blanks are trimmed, and a gap (a blank before a filled column) is an error. `maxItems` defaults to N.
- **Switching** (`setColumns` in the API; the right-click menu of the field's column on a sheet): a struct field is split into a column per sub-field or put back in one cell, and a list of simple values (not structs, unions, lists or JSON) is spread over N columns, given more or fewer, or put back in one cell. It's per sheet and type, and every row of the type on the sheet, commented out or not, keeps its value, moved to the new columns, in one change. New columns go right after the field's last one; a column it no longer uses is deleted when nothing else is in it (another type's layout, a note in another row), and left otherwise. When columns come or go, the other types' layouts on the sheet are pinned first, so none of their fields shift. It's refused, saying which rows, when a value is a formula or doesn't read, or a list is longer than the columns asked for.

Child rows under a parent are explicitly **not** supported.

### 6.5 Formulas

- **Real formula support:** an Excel/Sheets-compatible function library (math, logic, text, lookup including `VLOOKUP`/`XLOOKUP`/`INDEX`/`MATCH`, date/time), cross-sheet references (`'Weapons'!C14`), ranges and named ranges.
- **Stable references.** **Decided.** Formulas are stored internally against stable row and column IDs and rendered as A1 notation. Inserting, deleting or moving rows never rewrites formula text, and concurrent tasks rebase cleanly. A reference to a deleted row becomes `#REF!`.
- **Sheet names are unique per pack**, not per branch. **Decided.** In formulas:
  - `'Weapon'!C4` (unqualified) resolves to the `Weapon` sheet in the formula's own pack. If there isn't one, it resolves to the nearest ancestor pack that has one.
  - `'root/Weapon'!C4` (qualified) always names the pack explicitly.
  - Either way, the reference is **stored against the sheet's stable ID**, not its name. A sheet added or renamed later never silently retargets an existing formula. Once a reference would be ambiguous, it is rendered qualified.
  - The UI shows `pack/sheet` wherever a bare sheet name would be ambiguous.
- **Entity references:** `ENTITY("Blaster").cooldown`. **Decided** (S1). `.field` is postfix access on any expression, so `ENTITY(B2).damage` works too, and `SINGLETON("T").field` uses the same mechanism. These references survive any row or column movement, and they're the natural form for LLM-written formulas. `ENTITY()` and `ENTITIES()` in cells obey pack reach.
- **No volatile functions.** **Decided** (S1). `TODAY`, `NOW`, `RAND` and similar are not provided, because the same commit must always export the same bytes.
- **Column A is always literal; column B may be a formula.** **Decided** (S1). These rules apply on data sheets; scratch sheets have no bound rows.
  - The type drives classification, layout and the sticky header, so it can't come from a formula.
  - A computed ID (`=Tuning!$A$1&K2`, `="sword_"&C2`) is entered in the entity index once it has been calculated.
  - An ID may not depend on `ENTITY()` or `ENTITIES()`, directly or through other cells (`#CYCLE!`). That rules out every cycle through the index, such as an ID that changes which entities exist, which in turn changes the ID.
  - An entity's identity is its **row**. Editing an input renames the entity as a side effect (§8.4).
  - ID formulas that use position (`ROW()`, `COLUMN()`) get a validation warning, because moving rows would rename entities.
- **Pack reachability.** **Decided.** A formula may only read cells on sheets in its own pack or an ancestor pack. This is the same rule as for refs (§7.2), so the UI only has one rule to explain.
- **No external I/O functions.** `IMPORTDATA`, `IMPORTRANGE`, web fetches and similar are not provided (§11.5).
- **Errors:** a formula error in a bound cell is a validation error. In scratch it is only displayed.
- **Arrays and ranges.** **Decided.** A range where one value goes reads the formula's own row of it (implicit intersection, as in Sheets), so `=C2:C50 * 2` works on every row. An array result spills into the cells below and to the right, as in Excel 365 and Sheets, but only in scratch: on a scratch sheet, or in rows of a data sheet that hold no data, outside columns A and B. A bound cell holds one value, so there an array shows its top-left value. Spilled cells hold nothing; a spill blocked by content, or by a row holding data, is `#SPILL!`. `FILTER`'s conditions, `SUMPRODUCT` and `ARRAYFORMULA` evaluate in array mode, where operators work cell by cell. Details in [formula-functions.md](formula-functions.md).
- **Evaluation** is incremental over a dependency graph, in `@thek42/sapwood-core`, and runs on both client and server. `ENTITIES(type, field)` depends on the column as a whole, so a reader of every entity's field costs one dependency, not one per entity.

#### 6.5.1 Computed lists and `JSONLIST` (decided and built 2026-12-12)

The large project (§2) uses per-page plugins for two things that are data, not export:
- **computed back-references**: the entities whose ref points at this one;
- **list-valued formulas over refs**: a list made from other entities, filtered or mapped.

In its use, both collect lists of IDs only, and the game reads them, so they must be in the export. (Nesting children into their parent at export is the third pattern; transforms cover it, §10.4.)

**How.** A `list<T>` field in a JSON cell (§6.4) may hold a formula that returns text. The text is parsed as JSON and checked like a typed value: each element of a `list<ref<…>>` must name an entity that exists and is in reach. The result recalculates as the entities it reads change, and the grid, form, API and export all see a real list. `JSONLIST` makes the text:

```
=JSONLIST(FILTER(ENTITIES("Weapon"), ENTITIES("Weapon","ammo") = B2, ""))
```

- **`JSONLIST(value1, [value2, …])`** is one of Sapwood's own functions, next to `ENTITY` and `ENTITIES`. It returns JSON text of every value given, arrays read row by row, as one flat list.
  - Blanks are skipped, so `FILTER`'s if-empty argument of `""` gives `[]`.
  - Text is quoted and escaped, numbers stay numbers, and TRUE and FALSE are `true` and `false`.
  - An entity value (`ENTITY(...)`) is its ID.
  - The first error given is the result.
- **It's an ordinary function returning text.** No rule of the engine changes: it works in scratch too, and a bound cell still holds one value (§6.5, arrays). Agents reach it through a `$formula` in a patch (MCP, CLI, API). [formula-functions.md](formula-functions.md) documents it.
- **Without it**, the same list can be written with `TEXTJOIN`, but that needs heavy quote escaping and breaks on text holding `"` or `\`. Building it found that `TEXTJOIN` wrote an error into its text, so `IFERROR` never saw it; it now returns the error, as Excel does.
- **Cost, to measure on the large import.** `ENTITIES(type, field)` is one dependency on the column (§6.5, evaluation). But every back-reference cell re-runs its `FILTER` when any entity's ref changes, so N referenced entities each scan M referrers: N×M on a full recalculation. If that's too slow, an indexed `REFERRERS(type, field, id)`, answered from the ref index validation already keeps, would make each cell cost only its own result.

**Considered, not built:**
- **A list cell taking an array directly**, with no text in between. It's cleaner, but it breaks "a bound cell holds one value" and makes the grid show an array in one cell.
- **Spilling across a list's repeated columns:** a row-shaped array in `projectiles[0]` would spill right into the field's own columns, and nowhere else, as the list. A list longer than the columns would be `#SPILL!`. It fits §6.4's "a layout choice", and would be a separate, contained change to spills and the row reader.
- **A declared `backrefs<Type.field>` field type**, filled in by Sapwood and not editable. It's the clearest for designers, but it's a schema feature, and the formula covers the same need without one.

### 6.6 Copy/paste

- **Our own clipboard layer**, not the grid component's. **Decided** (S2). Copy writes TSV of the shown values, plus an HTML table whose formula cells carry relative R1C1 formulas in `data-sheets-formula`. That attribute is Google Sheets' own, and it is also how Sapwood pastes into itself.
- Within Sapwood: cells copy with formulas, adjusted relatively as in Excel, and with formats.
- To and from Excel and Google Sheets: through the clipboard's HTML and TSV formats. Values and formulas where they map, values otherwise.
- Pasting into bound cells parses and validates immediately. A bad paste shows errors and is never silently coerced.

### 6.7 Formatting

Users get familiar formatting: fill and text color, bold/italic, number formats, borders, column widths and row heights. Conditional formatting comes later. Formatting is versioned, never validated, and merges with "last write wins" per cell.

**Validation indicators are a reserved visual channel**, drawn in an overlay layer above user formatting, so user styling can never hide or imitate them:

- An **inset outline** (dashed red for errors, amber for warnings), drawn inside the cell so it doesn't fight user borders.
- A **corner flag**. Hovering shows the message.
- A **row gutter badge** and a count in the sheet tab.
- A **brief pulse** when an edit *introduces* a new error. One time only; persistent animation is distracting.

### 6.8 Singletons on sheets

Singleton fields are entered **one field per row**: the field name in column A and the value in column B. There are two equivalent forms, and they can be mixed.

**Blocks.** A header row naming the singleton type, followed by `.field` rows:

| | A | B | C | D |
|---|---|---|---|---|
| 1 | `GameConfig` | | | |
| 2 | `.maxLives` | `3` | | *lives at start of a run* |
| 3 | | *scratch row inside the block* | | |
| 4 | `.startingWeapon` | `Blaster` | | |
| 5 | `.reviveCost.currency` | `gems` | | |
| 6 | `.reviveCost.amount` | `=BaseCost*2` | | |
| 7 | `.dailyRewards` | `coin_100` | `coin_200` | `gem_5` |
| 8 | `Weapon` | `Blaster` | `["BlasterBolt"]` | … |

**Qualified rows.** `GameConfig.maxLives | 3` works on any sheet in the singleton's pack, with no header needed. For example, `GameConfig.startingWeapon` can sit right beside the weapon rows it relates to.

Rules:

- **A block runs** from its header to the next bound row (an entity row or another singleton header, active or not) or the end of the sheet. **Scratch and comment rows inside a block don't end it.** A `.field` row with no open block is an error.
- Field rows can be in any order and can be left out. Each field can have **at most one active entry across the branch**, whether in a block or qualified. Two active entries for the same field is an error.
- `#GameConfig` on a header disables that block's rows only, not qualified rows elsewhere. `#.maxLives` disables one field, which then falls back to its default or blank.
- **Values:**
  - Column B holds the value, including formulas.
  - Cells to the right of the value are scratch, which leaves room for notes.
  - Lists are either a JSON array in B or repeated cells spreading right from B (row 7), as a per-sheet layout choice like §6.4.
- **Structs flatten into dotted paths** (`.reviveCost.currency`). `json` and union fields use the summary cell and panel editor (§5.6).
- **Sticky header:** on a singleton row, it shows that field's type and constraints (`maxLives: int, min 1`) instead of column names.
- **Formulas elsewhere** read a field with `SINGLETON("GameConfig").maxLives`, or by plain A1 reference.
- **Form and JSON edits** of a field that has no entry yet append a `.field` row to the singleton's block. If there is no block, they create one on the singleton's default sheet, with rows in schema order.
- **Renaming** a singleton type or field rewrites the matching column A cells (§8.2).

## 7. Content packs

### 7.1 Structure

**Decided.**

- Content packs form a **tree** with a single **root**. Every sheet, data or scratch, belongs to exactly one pack.
- **One export file per pack** (§10).
- The pack tree is the **home view** of the web app (§9.1).
- Creating, moving and renaming packs needs the Developer role. Assigning a sheet to an existing pack needs Editor.
- In the web app, each pack and sheet in the tree has a ⋯ menu for this (a new sheet or pack in it, rename, move to another pack); the CLI has `pack create|rename|move` and `sheet create|rename|move`, and the API the matching calls and patches. A pack never moves inside itself or its own sub-packs, and the root stays where it is.

### 7.2 Reference rules

For a `ref` field on an entity in pack **B**, the target must be in:

| Target pack | Allowed? |
|---|---|
| B itself | Yes |
| Any ancestor of B | Yes |
| A sibling, cousin, or any non-ancestor | **Never** |
| A descendant of B | Only if the field explicitly allows it in the schema: `reach: descendants` |

`reach: descendants` is for "table of contents" data. For example, the root's `EventIndex` lists every event pack's `EventDef`. **It is the only relaxable pack rule.**

```yaml
EventIndex:
  fields:
    events: { type: "list<ref<EventDef>>", reach: descendants }
```

### 7.3 Formula reachability

Formulas follow the §7.2 default rule (own pack plus ancestors) for every sheet, including scratch sheets. Scratch sheets that should be readable everywhere go in root. `reach: descendants` does **not** extend to formulas (**Decided**, Q4).

### 7.4 Moving things across packs

Moving a sheet to another pack, or moving rows to a sheet in another pack, is allowed. Validation reports any references or formulas the move breaks, in the task, before landing.

**Moving entities** and **suggested moves** (done; ROADMAP Phase 4 steps 6 and 7):

- **Moving entities** to another pack, one or a group, with a preview first: what they refer to that won't reach from the new pack (offered to move along), and what refers to them that won't reach them any more (a warning, offering to move those too where that mends it).
  - **Formulas follow the move. Decided.** In the same change, a formula that points at a moved entity's field cell is rewritten to that field's new cell, and formulas in the moved rows are rewritten to match: a reference to the same row stays on the row, and one to another cell of the old sheet becomes a cross-sheet reference. What can't follow (a scratch cell, a sheet the new pack can't reach) is listed in the preview and becomes `#REF!` or `#REACH!`. `ENTITY("id")` needs nothing.
- **Suggested moves down the tree:** on request, entities used only from one branch of the tree are suggested to move to the lowest pack all their users reach.
  - **"Don't suggest moving" is a flag on the entity's row. Decided.** Kept by stable row ID (it survives renames, sorting and moves), set from the row's menu or the form, shown on the row and in the form, and changed by an op like any other edit (`setRowFlag`; `$keepHere` in the API).
  - A **user** of an entity is an entity whose ref names it, or a formula that reads its row, names it with `ENTITY("id")`, or reads its type with `ENTITIES("Type")`. Entities nothing uses aren't suggested.

## 8. Change model: ops, tasks, branches, history

### 8.1 Ops

Every change is an op against stable IDs. Every op has an exact inverse.

| Group | Ops |
|---|---|
| Cells | `setCell(sheet, row, col, content)` where content is a literal or formula · `setFormat(range, format)` |
| Structure | `insertRows(sheet, afterRow, rowIds[])` · `deleteRows` · `moveRows` · `insertCols` · `deleteCols` · `moveCols` |
| Sheets | `createSheet` · `deleteSheet` · `renameSheet` · `setSheetPack` · `reorderSheets` · `setLayout(sheet, type, layout)` |
| Packs | `createPack` · `renamePack` · `setPackParent` (move) · `removePack` (must be empty) |

**As built (2026-11-26), deleting and ordering:** `removeSheet` takes a sheet with everything on it; its inverse is a `createSheet` carrying the sheet's contents (rows and columns with their tombstones, cells, formats, layouts, row flags) and the sheet it came after, so an undo brings it all back where it was in one op. `orderSheet(sheet, after)` puts a sheet after another of its pack (null: first); `orderPack(pack, after)` likewise among a parent's packs. The order of sheets and packs is part of the document. Deleting a pack is its sheets' `removeSheet`s, then its packs' `removePack`s, deepest first. The API refuses to delete a sheet that formulas on other sheets read (`in-use`, naming the cells); a formula whose sheet is gone anyway (another task added it) reads `#REF!`. In a rebase, a sheet one side deleted and the other changed is a conflict (`sheetDeleted`): keeping the deletion drops the other side's changes to it, keeping the sheet brings it back as it was in the base, with its changes. Ordering is last write wins. Ordering and deleting packs is a Developer's, sheets an Editor's.
| Schema | `addSchema(parent, def, after)` · `removeSchema(id)` · `setSchema(id, key, value)` · `moveSchema(id, after)`, over definitions and fields by stable ID (§5.9) · wizard and export config ops |

### 8.2 Refactor ops (compound with intent)

Some edits are recorded with their **intent**, so a rebase can re-run them instead of replaying stale cell writes:

- `renameId(old, new)` rewrites column B and every **literal** reference to the ID across all sheets. It reports refs produced by formulas (`="sword_"&B2`) that it cannot rewrite. When column B is itself a formula, there is nothing to rewrite there; a rename happens by changing the formula's inputs (§8.4).
  - References are found through the schema, not by matching text: only cells where the field type puts a ref (`ref<…>`, a list of them, or a ref inside a struct or union) are rewritten, so a description that happens to equal the ID is left alone. Inside JSON cells, only the matching string tokens change; the rest of the text stays as written. Matching is exact (case-sensitive). Commented-out rows are rewritten too. Formulas are never rewritten; the ones mentioning the old ID as a string literal are listed for the user.
- `renameType(id, name)` renames a type, trait, struct, union or enum. It rewrites the schema's references to it (field types, trait lists, union variants, rules), column A for a type (entity rows, singleton headers, qualified field rows), the sheets' layouts for it, and, for a struct that is a union variant, its tag in JSON cells.
- `renameField(id, name)` rewrites singleton field rows in column A (`.lives`, `GameConfig.lives`, `.cost.amount`) and, for a struct's field, its key in JSON cells. Entity rows need nothing: layouts hold field IDs.
- `renameEnumMember(enum, from, to)` rewrites enum cells, including lists and values inside JSON, and fields' defaults.
- Schema renames address definitions and fields by stable ID, so a concurrent rename on the other side doesn't lose them. Like `renameId`, they never rewrite formulas or rule expressions; they list the ones that mention the old name (`ENTITIES("Weapon")`, `ENTITY(x).cooldown`, `="fire"`).

On rebase, the intent is re-applied against the new head, so rows added concurrently by other tasks are rewritten too.

### 8.3 Tasks

- **Low ceremony.** **Decided.** Each user has an implicit working task per branch, created on their first edit. Its validation status is always visible, with one **Land** button. Users can name tasks, start new ones, and switch between them. Undo and redo work within a task.
- A task has a **base commit**. When the branch head moves:
  - If the task's ops rebase onto the new head without conflicts, it is **auto-rebased** in the background.
  - Otherwise the conflicts are flagged and block landing until resolved.
- **States:** `open` → `landing` → `landed`, or `open` → `abandoned`. Abandoned tasks are kept and can be reopened. On the server a land runs start to finish in one call, so `landing` is never seen.
- **In the server** (2026-11-21):
  - A task is its changes since its base commit, one per write, kept so undo and redo survive a restart. A new write drops what was undone.
  - A task behind the head is rebased when it is next read or written, if that has no conflicts and loses nothing still to redo. Otherwise it stays on its old base and its status says how far behind it is; an explicit `rebase` (or a new edit, which drops the redo) moves it on.
  - A rebase keeps the task's undo history: each change stays its own step, its ops rewritten for the head and its inverse worked out again there. A change left with nothing (the head's side won all of it) goes. Ops that settle conflicts, such as a cell resolved as mine, make one more step, so a resolution can be undone on its own. Core's `rebase` reports, for each op it writes, which of the task's ops it came from. **Decided** (2026-11-21), replacing a first version that folded the changes into one.
  - **What was undone is carried over** (2026-11-22). The undone changes were made on top of the task's changes in effect, so they're rebased, still undone, over the ops that take the task's own state to the rebased one: what landed since, brought across the task's changes as a sync commit brings the parent's across a branch (§8.6), `reconcile` included. Where an undone change meets the head's changes, the head's stand, and that part of it is dropped and reported; a change the head made too goes, since redone it would change nothing. Each carried change stays its own redo step. With nothing landed in between, they're carried exactly.
    - **On rebase** they stay in the task, so redo goes on. A rebase on read happens only if nothing that would change something is dropped.
    - **On land** they go into a new task on the landed commit, of the same name and owner, which becomes the owner's current task if the landed one was. The land's answer says which task, how many changes there are to redo, and what was dropped. Nothing undone, no new task.
    - **Tests:** a property test runs rounds in which a user changes and undoes, the other user maybe lands meanwhile, then the first lands, rebases or reads. Every carried redo step must work, undoing them all must give back the state before exactly, a land with nothing in between must redo to exactly the task's own redone state, and a restarted server must read every task the same. In 1,000 runs: 396 exact carries, 709 rebased (107 with something dropped), 224 rebases on read.
  - Only the owner writes to a task, and abandons or reopens it. Any Editor may land it (§11.2).
  - Each task's new rows, columns, sheets and schema IDs carry the task's number (`s1r7_1`), so two tasks never make the same ID. Without this, two tasks that each created an entity made the same row, and the rebase saw one insert.
- **Visibility:** everyone with read access can see the list of other users' open tasks and their diffs. **Decided:** there are no per-cell markers for other people's pending edits. Conflicts surface on rebase.

### 8.4 Landing

1. Rebase the task onto the branch head (op transformation against stable IDs).
2. Recompute affected formulas.
3. Run full validation on the **merged result**, so problems that only appear in combination (such as the same ID created in two tasks) are caught.
   - **Computed-ID renames.** Rows whose ID changed are detected per row (the row's ID before and after). Validation reports the references left dangling, and the task offers a one-click **update references** that adds a `renameId`-style rewrite to the task.
4. If there are no errors, commit atomically. Lands are **serialized** per branch through a queue.

### 8.5 Conflicts

| Situation | Result |
|---|---|
| Both sides set the same cell to different contents | Conflict |
| One side edits a row the other deleted (a cell in it, or moves it); the same for columns | Conflict |
| A deletion stands (unconflicted, or settled for the deleting side) | Under it, the row keeps what the deleting side left there, which is what a restore brings back. Deleted by both, the earlier-landed side's. A move of it still moves its tombstone |
| Both sides move the same row to different places | Conflict. Moving it to the same place is not |
| Both sides rename the same ID to different names | Conflict |
| Both sides insert after the same anchor row | No conflict. Deterministic order: the earlier-landed side goes first, including rows it then inserted after those |
| One side inserts after a row the other deleted | No conflict. The tombstone still anchors it |
| One side inserts or moves rows after a row the other moved | No conflict. They stay put: they go after the anchor's old predecessor, so the result doesn't depend on landing order |
| Each change is valid alone but invalid together (duplicate IDs, a broken ref) | Not a conflict. Caught by validation step 3 |
| Formatting on the same cell | Last write wins |
| Sheet, pack and layout changes (rename, move to a pack, set a layout) | Last write wins. One that no longer applies on the head, such as a sheet name the other side took, is dropped and reported |
| Both sides set one schema property (a field's type, a type's name) to different values | Conflict. Different properties of the same field are not |
| One side removes a schema definition or field the other changed or added fields to | Conflict. Keeping the change brings it back as it was in the base, with the keeping side's changes; the removing side's changes to it go with the removal |
| Both sides add enum members, traits or union variants | No conflict. Lists of names merge item by item; the earlier-landed side's additions go first |
| Both sides add fields at the same place | No conflict. The earlier-landed side's go first |
| One side's new schema value names a definition the other side renamed | No conflict. It gets the new name |
| Both sides rename the same enum member differently | Conflict |

Conflicts are decided on each side's **net** effect, a three-way comparison with the base: writing a cell and writing it back is not a change. **Decided by S3.**

To resolve a conflict, the user picks *mine*, *theirs*, or edits the cell, per conflict. Keeping an edit to a row the other side deleted restores the row with all its cells.

### 8.6 Branches

**Decided.**

- A branch forks from a parent branch at a commit. `main` is the root branch. The model allows any depth; the UI shows `main` plus one level at first.
- **Tasks land onto a branch** exactly as above.
- **Merge into parent:** the branch's net change since its fork is rebased onto the parent's head and validated, then committed as one **merge commit** with two parents. The branch's individual commits stay in history.
- **Sync from parent:** the parent's changes are merged into the branch the same way. Needed for long staging branches that receive live hotfixes on `main`.
- **Discard:** the branch is archived, not deleted.
- **Every branch is exportable** over HTTP and CLI, for example for QA on staging.
- All Editors can create, merge, sync and discard branches. Protected branches are later work (§11).
- **How the server does it** (2026-11-21):
  - Each branch keeps its **net change**: ops that take its **base** (a commit on its parent: where it forked, or last synced or merged) to its head. Lands on the branch, and merges into it from its own branches, add to it.
  - **Sync** rebases the net change onto the parent's head; mine is the branch, theirs the parent. The result is validated and committed on the branch, with the parent's head as second parent.
  - **The sync commit** is the parent's changes rebased over the branch's, as if they were a task landing on it, so open tasks on the branch rebase across it like any other commit, and history shows just what came in. That rebase runs with `mineFirst`: the parent counts as landed first though it's rebased second, so ties go as they did the other way round (its rows first at one spot, the branch winning last-write-wins, a row both deleted keeping the parent's contents). Ties then agree exactly. Moves and renames can still come out a little different that way round (a rename re-run meets the other side's writes in one order and not the other); then **reconcile** adds the few ops that say what's left: a row moved, a cell or schema property set. Only if it can't (schema nodes added or removed differently) does the commit undo the branch's net change, apply the parent's, and redo the branch's. In random tests: of syncs over data edits, 1 in about 1,900 needs reconciling and none the long way; of schema-heavy random edits on both sides, about 5% need reconciling, usually by one or two ops, and 0.24% the long way, all with renames or removed fields.
  - **Hidden cell writes.** `setCell` and `setFormat` can carry `hidden: true`, for a cell under a deleted row or column. Only a rebase or reconcile writes them, so that both directions keep the same contents under a deletion; a history view should leave them out.
  - **Merge** syncs first when the parent has moved on, in the same step and with the same resolutions. The merge commit, on the parent with the branch's head as second parent, is then exactly the branch's net change, so afterwards the two are the same and the branch's net change starts again from the merge commit. Merging again brings only what's new.
  - Sync and merge are refused with unsettled conflicts or validation errors, and a merge with no changes. They need the Editor role and a token that may land, on the branch (and, for a merge, the parent).

### 8.7 History and rollback

- History is the immutable commit graph. **History is never rewritten.**
- Views: per-branch commit log, per-task diff, **per-cell history** (blame), and per-entity history (following the entity across row moves).
- **Revert a commit** creates a task containing the inverse ops, rebased onto head and validated like any other task.
- **Restore to a point** reverts every commit after a chosen one, as one task.
- **How the server does it** (2026-11-21):
  - **Revert** makes a new task, the actor's current one on the branch, based on the reverted commit, with one change: the commit's inverse. Rebasing it onto the head is a task rebase like any other, so a later change to the same cells is a conflict, settled on land (mine is the revert). It is named `Revert "<message>"`, and so is the commit it lands as. The commit must be on the branch's line of first parents; by default the branch is the commit's own. Reverting a commit that changed nothing, or the first commit, is refused.
  - **Restore** makes a new task on the head whose one change takes the branch back to the earlier commit's state exactly. The change is the difference said plainly (`reconcile`: rows added since are removed, deleted ones restored, cells set back), not every commit since undone one by one; only when schema nodes or sheets were added or removed since does it fall back to the full inverse. Named `Restore to <id> "<message>"`. Refused when the branch is already as it was then.
  - When two sides both bring back the same row (a revert and a restore, say), the rebase keeps the one already on the head.
  - A commit can be named by a unique start of its ID, 4 characters or more, as `sapwood log` shows it.
  - **Entity and cell history** (2026-12-06) come from an index of what each commit touched (`commit_keys`, database version 5): an entity's ID (before and after), a cell, its row coming or going, its column's; any other op (columns, sheets, packs, the schema, renames) is `*`, which every history looks at. Keys may name more than changed, never less: the history compares before and after. They are worked out as each commit lands (core's `applyIndexed`, alongside its inverse); the commits from before were indexed once, on moving to version 5 (21 s at 2M rows). A history is read on the branch's own project: taken back commit by commit by the inverses, reading before and after each commit under its keys, then brought forward again, so it costs about the ops gone back over (up to 100,000), not a project built. Past that, it gives how many older commits may have changed it (`older`) and where to go on from (`next`); asked again `?from=` that, the older changes are read the old way, a project built at the first commit and walked forward (tens of seconds at 2M rows), which the history panel does only when asked ("Read older changes"). At 2M rows: a cell's history went from 26 s to under 0.1 s, an entity's from 35 s to 0.3 s (22 ms read again).
- **Read any commit:** browse and export the state at any commit.

## 9. Views

### 9.1 Home: the pack tree

The top bar has tabs for the app's parts: **Sheets** (this page, sheets and type grids), **Entities** (the entity page, §9.3), **Schema** (§5.8) and **History** (§8.7). Each takes you back to where you were in it; the tab you're on goes to its first page.

The landing page:

- The pack tree, with sheets under each pack and per-pack and per-sheet validation badges.
- A branch selector and the current task with its status and Land button.
- Recent commits, and other people's open tasks.
- Search across IDs, sheets and types. **As built (2026-11-26):** a box in the top bar (Ctrl+K, ⌘K, or / outside a text field or grid) lists matching types, sheets and entities as you type. Each word must be in the name, ignoring case; the whole name comes first, then names starting with it, then a word in the name starting with it (after `_`, `-`, a case change or a letter/digit change, so `bolt` finds `HeavyBolt`), then anywhere. An entity whose ID is exactly what was typed comes first of all, and commented-out entities after live ones. Enter opens an entity or a type on the entity page and a sheet as itself; Shift+Enter opens an entity's row on its sheet, or a type's grid. **Inside cells:** a checkbox under the box, "Also search inside cells" (remembered per browser), adds the cells whose shown text or formula holds every word typed, so part of a localized line finds the row with its token, and the token then finds every cell using it. Cells that are exactly what was typed come first, then the rest in the pack tree's order, row by row; each is named by the entity and field it holds (or its address), with the text around the match. Enter goes to the cell; Shift+Enter opens its entity's form. The text of every cell is gathered once per version of the project, when the list first needs it (about 0.4 s at 100k rows), and each search filters it (about 70 ms).

### 9.2 Spreadsheet view

The grid described in §6, plus:

- A formula bar, fill handle, keyboard navigation and multi-range selection.
- A validation panel listing every issue in the task, with click-to-jump.
- **Type views:** a virtual sheet showing every entity of a type across all sheets. Edits go back to each entity's home row.
- **Find references** and **go to definition** for IDs.
- **Open row in form**, and **edit complex cell in panel**. `json`, `struct` and `union` cells open a side panel with a generated form (from the struct/union definition, or from the field's JSON Schema if it has one) and a code editor fallback (§5.6).

### 9.3 Form view

- **The entity page**, beside the packs page: the types down the left, the chosen type's entities as a list to search (by ID or sheet, with where each one is, whether it's commented out, and its issue count), and the chosen entity's form on the right. ↑ and ↓ step through the list; the type and the ID are in the address. A new entity is made there too. So entities are read and edited without opening a sheet; a type's grid (its type view) is a link away.
- **Your own order of types** on the entity page: dragged, or Alt+↑↓, kept in the browser by type ID; "Schema order" goes back to the schema's, which everyone shares (reordering it is a schema change, on the Schema page).
- **Several at once** on the entity page: each row's checkbox, Ctrl- or ⌘-click, Shift-click or Shift+↑↓ for a run, and Ctrl+A or "Pick all" for every one listed (so a search narrows it). With two or more picked, the form edits them together. A field they share is edited as one entity's is and written to all of them. A field that differs lists its values, and "Set one value for all…" edits a draft, starting from the first's value, until it's applied; "Clear in all" blanks an optional one. Where a formula computes the field in some of them, those are left alone, and the form says so. Comment out, uncomment, the "don't suggest moving" mark, Move… and Delete… act on the whole selection. Each write is one change of the task (one undo step). Entities of different types can be picked together for those actions, but their fields aren't shown.
- A ref field lists the IDs it may be as soon as it's entered, the current one picked out, narrowed as you type; a ▾ at its end opens the list with the mouse. Enter or a click picks; Tab moves on without changing it.
- Generated per type from the schema:
  - enum → dropdown
  - ref → searchable picker, filtered by allowed types *and* pack reach
  - datetime → UTC picker
  - list → list editor
  - json → editor panel
- Fields backed by formulas are shown read-only, with "open in sheet" and an explicit "replace formula with value" action.
**Placement of new entities.** **Decided.** Applies to forms, JSON, CLI and MCP.

1. **The pack is always required.** A form asks for it (defaulting to the pack you're browsing). The CLI and API take `--pack`.
2. **Choose the sheet.** "Data sheets in the pack that contain the type" means sheets with at least one row of that type, active or commented out. Scratch sheets never count.

   | Data sheets in the pack containing the type | Sheet used |
   |---|---|
   | None | The **type-named sheet** (below) |
   | Exactly one | That sheet |
   | Several | The user picks one. With no choice, the **type-named sheet** |

   The **type-named sheet** is the data sheet in the pack named exactly after the type (`Weapon`). If it doesn't exist, it is created, in the same task.
3. **Choose the row.** Insert directly after the last row of that type on the sheet, active or commented out. If the sheet has none, append at the end.
4. **Several entities in one request** (a JSON batch, for example) are placed one at a time, so new rows of the same type end up in request order.

The CLI and API can't prompt. When several sheets match, they use `--sheet` if given, and otherwise the type-named default. They never guess between existing sheets. Singletons follow their own rule (§6.8).

**Wizards** (later phase) are for creations too complex for those rules: several entities at once, interleaved rows, new sheets or packs. They are declarative templates written by Developers, versioned with the schema, and run as a form.

```yaml
wizards:
  RewardedMail:
    title: "New rewarded mail"
    params:
      key:     { type: string, required: true, pattern: "^[a-z0-9_]+$" }
      subject: { type: string, required: true }
      rewards: { type: "list<struct<RewardSpec>>", minItems: 1 }
      pack:  { type: pack, default: root }

    sheet: { pack: "{pack}", name: RewardedMail, create: true }
    position: afterLastGroup     # or: end, cursor (when launched from a sheet)
    spacing: 1                   # blank rows between groups

    rows:
      - type: MailMessage
        id: "mail_{key}"
        fields: { subject: "{subject}", format: "fmt_{key}", rewards: "{rewardRows.ids}" }
      - type: Format
        id: "fmt_{key}"
        fields: { template: standard }
      - name: rewardRows         # lets other rows refer to the IDs this step creates
        forEach: rewards
        as: r
        type: Reward
        id: "rwd_{key}_{r.index}"
        fields: { item: "{r.item}", amount: "{r.amount}" }
```

Each run produces one **group** of rows, written contiguously in template order. Repeated runs interleave naturally on the sheet:

```
MailMessage  mail_welcome    …
Format       fmt_welcome     …
Reward       rwd_welcome_0   …
(blank)
MailMessage  mail_comeback   …
Format       fmt_comeback    …
Reward       rwd_comeback_0  …
Reward       rwd_comeback_1  …
```

Wizard capabilities:

- **Parameters** are rendered with the same form generator as entities, including ref pickers, structs and lists. A `pack` parameter type lets the user choose where the wizard writes.
- **Templating:**
  - `{param}` interpolation for IDs and field values. Field values can also be formulas (`"=BaseCost*{tier}"`).
  - `forEach` repeats a row per list item.
  - `when:` includes or skips a row, a sheet or a pack based on a parameter.
- **Placement:**
  - The template targets a sheet by name. With `create: true`, the wizard creates it if missing.
  - `position: end` appends.
  - `position: afterLastGroup` goes after the last group this wizard wrote on that sheet. The system records which rows came from which run.
  - `position: cursor` inserts at the selected row, when the wizard is launched from a sheet.
- **Creating structure:** a `createPack` / `createSheet` step (`name: "event_{key}"`, `parent: root`) runs before rows are written, so a wizard can set up a whole event pack.
- **A run is all or nothing:**
  - The wizard shows a **preview** of exactly the rows, sheets and packs it will create.
  - It runs as one undoable op group in the user's current task.
  - The results are validated like any other edit.
  - It is refused if an ID it would create already exists.
- **Permissions:** running a wizard needs Editor. A wizard that creates packs can only be run by someone allowed to create packs, unless the Developer who wrote it marks that step as allowed for Editors (`editors: true`).
- **As built (2026-11-26):** wizards are a `wizards` section of the schema, each with an ID. `when:` is `param`, `!param` or `param == value`. A placeholder alone (`"{rewards}"`) keeps its value as is; text for a field that isn't text is read as it would be typed. Steps are `createPack: name` (`parent`, `editors`) and `createSheet: name` (`pack`), each skipped if it's there. Each run's rows carry a `wizard:<name>` row flag, which is how `afterLastGroup` finds the last group. `cursor` inserts at the row the wizard was launched from. A row may name its own `sheet` (and `pack`), templated; each sheet's rows are written together, in template order. Runs go to the server as a patch (`runWizard`); `wizard-preview` reads what one would make. The MCP server has `wizard_guide` (the YAML, for an LLM writing one), `wizard_preview`, and `runWizard` in `patch`; for moves, likewise, `move_preview` and `moveEntities` in `patch`, with `suggest_moves`; `refs` finds an entity's references (its `wait` runs a long validation through first, as the CLI's previews do); and `patch` takes every pack and sheet op the CLI has (`renamePack`, `movePack`, `renameSheet`, `moveSheet`) (2026-12-12). Raw cell edits (`sheet`) and export stay out: an agent edits entities, and export writes files. In the CLI: `wizard list` and `wizard run <name> param=value… [--dry-run]`. A parameter's `default` fills its field when the form opens, and one left blank (missing, empty or spaces) takes its default, so `required` with a `default` is never missing (2026-11-27).

### 9.4 JSON, CLI, HTTP and MCP

**Entity JSON** (read):

```json
{
  "$type": "Weapon",
  "$id": "Blaster",
  "$pack": "root",
  "$sheet": "Weapons",
  "$active": true,
  "projectiles": ["BlasterBolt"],
  "script": "blaster.lua",
  "cooldown": 0.5,
  "damage": { "$value": 1, "$formula": "=BaseDamage*1" }
}
```

**Writes** are entity-level patches, translated into sheet ops. A `set` on a formula-backed field fails unless `"force": true`.

- A field is written to the cells the sheet's layout gives it: one cell, a struct's sub-columns, or a list's repeated columns. Values are checked as the cells would be read, so a bad value is refused with the same message validation would give. Null clears a field. `{ "$formula": "=…" }` writes a formula, and needs no `force`.
- `$id` in a `set` renames the entity like `renameId` (§8.2), and `$active` comments it out or back in. `$type`, `$pack` and `$sheet` can't be set.
- `create` puts the new row after the last entity of its type (on the given sheet or pack, if any), or after another entity (`after`). A type with no entities yet needs a sheet, unless the pack has only one data sheet. If that sheet is named after another type, it belongs to that type, so a new data sheet named after the new type is created, in the same change. Taken IDs are refused, regardless of case.
- **Singletons** have no ID, so they have their own read and write: `singleton(type)` returns `{ "$type", "$pack", …fields }` from the active field rows, with a struct split into rows (`.cost.amount`) as one object. `setSingleton(type, fields)` writes column B of a field's row, or each sub-field's row for a split struct; formulas need `force` as above. A field with no row gets one, after the last field row of the singleton's first active block in its pack. With no block, a block is added at the end of the pack's only data sheet (unless it's named after another type), or else on the sheet named after the singleton, created if need be (§6.8). Null clears a field's value and keeps its row. Two active rows for a field is refused as `ambiguous` on write; a read shows the first.
- `applySchema(yaml)` is `schema apply` (§5.8): one change, undone in one step.
- A patch file applies all or nothing, as one undo step. Its lines are `set`, `create`, `commentOut`, `uncomment`, `delete` and `setSingleton`, and `createPack` (`name`, `parent`) and `createSheet` (`name`, `pack`, `kind`: `data` or `scratch`) for a new pack or an empty sheet (2026-11-22). Making a pack is a Developer's (§11.2); the server refuses it from anyone else. Later: `renamePack`, `movePack`, `renameSheet`, `moveSheet`, `moveEntities`, `runWizard`, and `deleteSheet` (`name`, `pack`), `deletePack` (`name`), `orderSheet` (`name`, `after`: a sheet or null for first, `pack`) and `orderPack` (`name`, `after`). And `sheet` (`sheet`, `pack`, `edit`): one of the grid's edits by 0-based position, as the web app makes it (§12.4 step 5).
- Errors carry a stable code (`not-found`, `ambiguous`, `exists`, `formula`, `no-column`, `bad-value`, …) for the CLI and LLMs to act on.

In `@thek42/sapwood-core` this is the `Sapwood` class: reads, writes, validation located by sheet name and A1 address, export, and undo, over one in-memory project. The server adds tasks, branches and landing on top. **Decided.**

**CLI** (`sapwood …`):

| Area | Commands |
|---|---|
| Auth | `login` (device flow: GitHub or single sign-on), `logout`, `whoami`, `token create` |
| Branches | `branch list/create/switch/merge/sync/discard` |
| Tasks | `task new/list/switch/status/name/rebase/land/abandon/reopen`, `undo`, `redo` |
| History | `log [<branch>] [-n <count>]`, `revert <commit>`, `restore <commit>` |
| Data | `get <id>`, `query <type> [--where …]`, `set <id> field=value`, `create <type> --pack <b> [--sheet <s>]`, `comment-out <id>`, `apply <patch.jsonl>` |
| Packs and sheets | `pack create <name> [--parent <p>]`, `sheet create <name> [--pack <p>] [--scratch]` |
| Schema | `schema get`, `schema apply <file>` |
| Validation & export | `validate`, `export [--branch] [--commit] --out <dir>` |

The data, schema, validation and export commands work on a server or on a **local project file**. **Decided** (2026-11-21):

- **A local project file**, `sapwood.json`, is the whole document as JSON. `sapwood init [--schema <file>] [--from <project.yaml>]` starts one. Each command loads it, and a command that changes the project saves it again. There are no branches or tasks locally.
- **On a server**, reads show your current task on the branch (your edits so far), or the branch head when you have none; `--head`, `--task <id>` and `--commit <id>` choose otherwise. Export reads the branch head unless told otherwise. Writes go into your current task, made on your first edit, or into `--task <id>`. A write says which task it went into.
- **Which one:** `--project`, else `--server` (or `$SAPWOOD_SERVER`), else a `sapwood.json` in this folder or one above, else the server you last logged in to.
- **Login:** `sapwood login --server <url> --token <token>` checks the token and saves it, with the server, in `~/.sapwood/config.json` (or `$SAPWOOD_CONFIG`), readable by you only. `$SAPWOOD_TOKEN` stands in for the saved token, for CI and LLMs. Without `--token`, `login` signs in with GitHub: it shows a code to enter at github.com, and saves the Sapwood token the server then gives. Servers without GitHub sign-in hand out tokens with `sapwood-server token`; `sapwood token create` makes more from one you have. `branch switch` saves the branch you work on for that server; `--branch` or `$SAPWOOD_BRANCH` overrides it.
- **Branches:** `branch status [<b>]`, `branch sync [<b>]` and `branch merge [<b>] [-m …]` work on the branch you're on unless named, and take `--resolve` like a land, with mine the branch.
- **Conflicts:** `task status` numbers them, with the cell and both sides' values. `task land` and `task rebase` take `--resolve <n>=mine|theirs`, `--resolve all=theirs`, or a conflict's ID in place of its number. A refused land prints the conflicts or the validation errors.

How values are typed on the command line:

- `set <id> field=value…`: a value is read for the field's type. A blank clears the field, `=…` is a formula, numbers and `true`/`false` are read as such, and lists take JSON or a comma-separated list. Structs, unions and `json` take JSON. `field.sub=value` sets one part of a struct and keeps the rest. Quoted JSON text keeps a string as typed: `name='"=not a formula"'`. `$id=…` renames and `$active=false` comments out. A singleton's type name stands in for an ID in `get` and `set`.
- `query --where`: `field<op>value` with `=`, `!=`, `<`, `<=`, `>`, `>=` and `~` (contains, ignoring case). Repeated `--where`s must all hold. A list matches `=` when it has the value, and `field=` matches a blank field. Numbers compare as numbers, everything else as text, so ISO dates compare in time order.
- Output: `get` prints JSON, and `query` prints one JSON object per line (`--ids` for IDs only). Exit status 0 is success, 1 is a refused change, validation errors or a refused export, and 2 is a mistyped command.

**HTTP API:** the same operations as REST/JSON, under `/api`, with a bearer token on every request. **Decided** (2026-11-21):

- **Reads** work at a branch head (`/api/branches/:branch/…`), in a task (`/api/tasks/:task/…`) and at any commit (`/api/commits/:commit/…`): `entities/:id`, `singletons/:type`, `query/:type?where=…&pack=…&inactive=1` (the CLI's `--where` syntax, repeatable), `schema` (YAML), `validate`, `export` (the files with their ETags) and `export/:path` (one file, `304` when `If-None-Match` matches), and `doc`, the whole document as JSON, for a client that keeps its own copy (at a task, with the task). Branch names with a slash are URL-encoded.
- **Writes** go into a task. `POST /api/tasks/:task/patches` takes the patch-file lines as a JSON list, all or nothing, as one change. `POST /api/tasks/:task/schema` takes `{ yaml, force }`. The same two under `/api/branches/:branch/` go into the caller's current task there, made on first edit.
- **Ops,** for the web app (2026-11-22): `POST /api/tasks/:task/ops` takes `{ ops, rev }`, ops as the web app made them on its own copy of the task, as one change. Each op is checked for shape before anything applies it (`checkOps` in core), and refused as `bad-op` (422) with where it went wrong; one that doesn't apply is `bad-op` too. Schema ops aren't taken (the schema comes as YAML), and making, removing or renaming a pack needs a Developer. **Revisions:** a task's `rev` goes up whenever its document or state changes (an edit, undo or redo, a rebase, a land, abandon or reopen). A write, undo or redo sent with `rev` is refused as `stale` (409, with the task's `rev`) if the task moved on since, say because the CLI or an LLM wrote to it or it was rebased, so the client reads the task again instead of diverging. `undo` and `redo` answer with the ops they applied, for the client to apply too.
- **Tasks:** `GET /api/branches/:b/tasks`, `POST` to make one (it becomes current), `GET …/tasks/current`. On a task: `GET` for its status (how far behind, conflicts, validation counts), `GET ops` for its diff, `PATCH` to name it, and `POST` to `undo`, `redo`, `switch`, `rebase`, `land`, `abandon` and `reopen`. `rebase` and `land` take `{ resolutions: { <conflict id>: "mine" | "theirs" } }`, and a conflict comes with its ID and, for a cell, its sheet and A1 address on the head.
- **Branches and history:** `GET`/`POST /api/branches`, `GET`/`DELETE /api/branches/:b` (delete discards), `GET …/compare` (commits to merge, commits to sync, a sync's conflicts), `POST …/sync` and `POST …/merge` (both take `resolutions`; merge takes `message`), `GET …/commits` (newest first), `GET /api/commits/:c` with its ops, `POST /api/commits/:c/revert` (`branch` optional) and `POST …/restore` (`commit`), each making a task.
- **Users and tokens:** `GET /api/me`. An Admin manages `/api/users`. `POST /api/tokens` makes a token for yourself, at most as able as the token asking; `DELETE /api/tokens/:id` revokes one.
- **The Rust core** (2026-12-16): `GET /api/rust`, for an Admin, said what the Rust core was doing beside the TypeScript one while both were there ([rust-core.md](rust-core.md), steps 4 and 5). Gone with the TypeScript core (2026-12-18): the Rust core holds every project.
- **Errors** are `{ error: { code, message, … } }`. The API's codes keep their meaning, with `404` for `not-found`, `409` for `exists`, `ambiguous`, `formula` and the like, and `400` for bad values. The server adds `unauthenticated` (401), `forbidden` (403), `conflict` (409, with the conflicts), `invalid` (422, with the validation), `state` (409, such as a landed task), `stale` (409) and `bad-op` (422).

**Events:** a WebSocket pushes validation results, head movement and task events to the web app. **Decided** (2026-11-22):

- **`GET /api/events`**, upgraded to a WebSocket, sends JSON messages about every branch the caller may read, or only the ones named by `?branch=` (repeatable; one it can't read, or that doesn't exist, is refused before the socket opens). A plain request gets `426`.
- **Signing in:** a bearer token, or the session cookie, since a browser can't set headers on a WebSocket. With the cookie, the request's `Origin` must be the server itself, so a page on another site can't listen as you. Tokens never go in the URL, where logs would keep them. Every 30 s the server checks each socket's token again: one that stopped working (signed out, revoked, expired) is closed with code `4401`, and a changed role takes effect.
- **Messages**, each with `type` and `at`:
  - `hello`, first: your login, role, and the branches you'll hear about.
  - `head`: a branch's head moved (a land, a sync, a merge into it), with the commit and who did it.
  - `branch`: one was `created` or `discarded`.
  - `task`: one was `created`, `changed` (an edit, undo or redo), `named`, `switched` to, `rebased`, `landed`, `abandoned` or `reopened`, with the task and who did it; `by` is null when the server did it on its own, as when a task is rebased as it's read.
  - `validation`: error and warning counts for a branch head that moved, or a task that changed, worked out once a burst of changes is over (50 ms) rather than after each one, and only while someone is listening. The issues themselves come from `GET …/validate`.
- **Only what's committed:** the repo announces a change once its transaction commits, and never one that was rolled back, such as a refused land. Messages come in the order things were committed. There's no replay: a client that reconnects reads what it needs again.

**MCP server:** a thin wrapper over the API. LLM edits always go into a task. **Hosted (2026-11-27):** the server also serves it at `/mcp` (Streamable HTTP, stateless), so a remote client needs nothing installed: each request runs the same tools over the server's own HTTP API, in-process, with the caller's bearer token (never the session cookie). For Claude's custom connectors it's an OAuth 2.1 resource with the server as its authorization server: protected-resource and authorization-server metadata under `/.well-known/`, dynamic client registration (public clients, no secret; https or localhost redirects), `/oauth/authorize` (sign in with GitHub if need be, then a consent page; PKCE S256 required) and `/oauth/token` (a single-use, five-minute code for an ordinary Sapwood token named for the client, revocable under Your tokens; no refresh tokens, as Sapwood tokens don't expire unless dated). Tokens can be issued **without land permission**, so a human reviews and lands LLM work (§11.3). **Decided** (2026-11-22):

- **`sapwood-mcp`** (`packages/mcp`, on the official MCP SDK) runs over stdio, started by the AI tool on the person's machine. It works where the CLI would (`--project`, `--server`, a `sapwood.json` here or above, else the last login) and uses the CLI's saved login, or `$SAPWOOD_TOKEN`. It looks again on each call, so `sapwood branch switch` takes effect at once. No remote MCP endpoint on the server yet: that needs MCP's OAuth.
- **Edits go into your current task** on the branch, the same one the CLI writes to: the LLM's edits and yours are one task, and `undo` takes back the last change of either.
- **Tasks and branches, when asked:** `task_new`, `task_switch`, `task_name`, `task_list`, `branch_create` (optionally switching to it), `branch_switch` and `branch_list`, like the CLI's. The current task is the server's, so a new or switched task is the CLI's too. A branch switch is saved to your login as `sapwood branch switch` does, so the CLI follows; when `--branch` or `$SAPWOOD_BRANCH` fixed the branch, or there's no saved login, the switch lasts for this MCP server only. Switching to a task on another branch switches to that branch. The instructions tell the LLM to stay in the current task and branch unless the user asks.
- **Edit only:** there are no tools to land, merge, sync, revert, restore or discard, whatever the token can do. A person checks the task and lands it.
- **Tools:** `get`, `query` (the CLI's `--where` syntax, at most 100 unless `limit` says otherwise), `schema`, `validate`, `patch` (the patch-file lines, all or nothing; its input schema lists the ops), `apply_schema`, and on a server `task_status`, `undo`, `redo`, `log` and the task and branch tools above. A write says the task it went into and the validation counts after it. A refusal is a tool error with the API's message and `[code]`, plus any conflicts or validation.
- **Instructions** sent at connection say how Sapwood works for an LLM: read the schema first, one `patch` with several lines over many, check `validate`, and that a person lands.

## 10. Export

### 10.1 Files

**Decided.** One JSON file per pack, plus a manifest:

```
export/
  manifest.json
  root.json
  event_halloween.json
  level_07.json
```

Pack file: **Decided** shape `types → id → fields`.

```json
{
  "pack": "event_halloween",
  "parent": "root",
  "commit": "c_8f3a…",
  "types": {
    "Weapon": {
      "PumpkinLauncher": {
        "projectiles": [{ "type": "Projectile", "id": "PumpkinBolt" }],
        "cooldown": 1.5,
        "damage": 4
      }
    },
    "StarfieldLayer": {
      "spooky_far": { "density": 6, "speed": 30, "alpha": 0.3, "stars": ["galaxy", "nebula"] }
    }
  }
}
```

An `ids: auto` type (§5.2) is an array instead of a map: `"Step": [ { … }, { … } ]`, its entities in sheet order then row order, with no IDs. Its locale files hold an array of the same length, `{}` for an element with no text, so they line up. Transforms get each element's sheet and row in `arrays` (§10.4).

Singletons go under their own top-level key in their pack's file (usually `root.json`), so a client can tell the two shapes apart without reading the schema. A singleton with no entries is omitted.

```json
{
  "pack": "root",
  "types":      { "Weapon": { "Blaster": { "cooldown": 0.5, "damage": 1 } } },
  "singletons": { "GameConfig": { "maxLives": 3, "startingWeapon": { "type": "Weapon", "id": "Blaster" } } }
}
```

Manifest:

```json
{
  "branch": "main",
  "commit": "c_8f3a…",
  "exportedAt": "2026-11-14T18:00:00Z",
  "schemaVersion": "c_77e1…",
  "packs": [
    { "name": "root", "parent": null, "file": "root.json", "sha256": "…" },
    { "name": "event_halloween", "parent": "root", "file": "event_halloween.json", "sha256": "…" }
  ]
}
```

### 10.2 Rules

- Only active entities and computed values are exported. Scratch is never exported.
- **References** export as `{ "type": "Weapon", "id": "Blaster" }` by default, so clients can resolve polymorphic refs without a lookup. This is an **exporter option**: `refs: object` (default) or `refs: id` for bare ID strings. A plugin exporter decides for itself. The editing JSON view (§9.4) always shows refs as bare ID strings, since that's what people type.
- **Deterministic:** the same commit produces byte-identical files, with entity keys sorted by ID. That makes content hashes meaningful for CDN and live-ops delivery.
- Exporting a commit with validation errors is refused by default. `--allow-invalid` exists for debugging and stamps the manifest.

### 10.3 Delivery

**Decided for now:** CLI export, and HTTP `GET /api/branches/{branch}/export/{pack}.json` (also `?commit=`), with ETags. Webhooks, git mirroring and hot reload come later.

### 10.4 Export plugins

**Decided (2026-12-09): transforms first, after variants step 2 (§15.11).** The large project needs arrays, and Sapwood keeps every type keyed (§5.2): an array is an export concern, so a plugin makes it.

**Built (2026-12-11): transforms.** The schema's `export` section names each by a module (`transform: ./export/arrays.ts` or a package) with `options`; they run in that order over every file, a pack's own then its locale files. A transform's input (`TransformInput`) is the file; `pack`, `parent` and `locale`; the **ancestor packs'** files as Sapwood wrote them, frozen, so refs into them can be followed; **`rows`**, each entity's `{ sheet, row, order }` across the pack and its ancestors, so arrays can keep sheet and row order; the schema; and the options. It returns a JSON map, checked (no undefined, NaN, class instances or cycles). The manifest lists the plugins that ran. The CLI loads code from the project's folder; a server only from its Admin's `--plugins` folder (paths and packages resolved inside it), and refuses to export a project naming plugins without one. `skipPlugins` exports without them. `ids: auto` and whole exporters are later steps.

- **A transform** reshapes the export, not the data. It gets one pack's resolved file (after variants and locale, §15.7) and returns it reshaped: a type's `id → fields` map as an array sorted by ID or by a field, child entities embedded in their parent, hashed IDs. Sapwood still does everything around it: packs, variant and locale files, content hashes and the manifest.
- **Its code is a package**, TypeScript or JavaScript: a folder in the game's repo or a private npm package, with its own modules, tests and dependencies. Never code in YAML.
- **The schema names it**, with any small options, in an `export` section, so turning one on or off is a reviewed change in history. The plugin may also decide in code which types it touches.
- **Data in, data out:** a plugin sees JSON and the schema, never Sapwood's internals, so it outlives the Rust core and can run in a worker or another process.
- **Sorting is the plugin's choice.** A plain string sort puts `step_10` before `step_2`; an array whose order matters sorts by the number in the ID, or by a field.
- **Run wherever export runs:** the server (installed by an Admin) and the CLI (installed in the project). The same commit and the same plugin version give the same bytes.

**Parked (2026-12-12): whole exporters.** The large project's needs are met by what's built: a file per pack and one per pack per locale, `ids: auto` arrays, and transforms for the rest. A whole exporter waits until a game can't read that layout.

Later, when someone needs a binary format or codegen, a whole **exporter** that writes its own files:

```ts
interface Exporter {
  name: string;
  export(snapshot: ExportSnapshot, options: unknown): Promise<ExportFile[]>;
}
```

Plugins are configured by an Admin and run in-process on the server as **trusted code**. Built-in JSON is just the first exporter.

## 11. Security and permissions

### 11.1 Authentication

**Decided:** GitHub OAuth first.

- **Web:** the user is redirected to GitHub, approves, and is redirected back. The server checks the GitHub identity against its user list and sets a secure, HTTP-only session cookie. Sapwood never sees a GitHub password and only requests the minimal scope (`read:user`).
- **CLI/MCP:** the GitHub device flow (the CLI shows a code; the user enters it at github.com) yields a Sapwood **personal access token**. Tokens are stored hashed on the server.
- **Bootstrap:** the server config lists the initial Admin's GitHub username. Admins add other users by GitHub username. Unknown GitHub users who sign in are refused.
- **Without GitHub:** `sapwood-server token <login> --name <name>` makes a token on the server's machine, for servers with no OAuth app and for CI. Tokens look like `swd_…` and are kept as SHA-256 hashes.
- **How the server does it** (2026-11-21):
  - **Setup:** a GitHub OAuth app with the device flow enabled. `serve` reads its client ID from `$SAPWOOD_GITHUB_CLIENT_ID` (enough for the CLI), its secret from `$SAPWOOD_GITHUB_CLIENT_SECRET` (for the web; from the environment only, never the command line, where other users of the machine can see it), and where browsers reach the server from `$SAPWOOD_PUBLIC_URL` or `--url`. Without the client ID, GitHub sign-in is off and says so.
  - **No scope** is asked for, which is less than `read:user`: the public profile's login and numeric ID are all sign-in needs. GitHub's token is used once, to ask who it belongs to, and dropped.
  - **Device flow:** the CLI talks only to the Sapwood server. `POST /auth/device` asks GitHub for a code; the CLI shows it, then polls `POST /auth/device/token`, which polls GitHub, waiting as GitHub says. Once the person approves, the answer is a new Sapwood token, named for the machine unless `--name` says otherwise.
  - **Web:** `GET /auth/github` sends the browser to GitHub with a random state, kept in an HTTP-only cookie. `GET /auth/github/callback` checks the state, exchanges the code, and sets the session cookie: HTTP-only, `SameSite=Lax`, `Secure` when the server is on HTTPS, for 30 days. A session is a token kept on the server, named "Web sign-in", so it shows in the token list and can be revoked; `POST /auth/logout` revokes it. A write made with the cookie must carry the header `X-Sapwood-Request: 1`, which a page on another site can't send.
  - **Who is who:** a user is bound to the GitHub account's numeric ID at first sign-in, and matched by it after. A renamed GitHub account is still its user; someone who later takes the old login is refused. GitHub accounts that aren't users are refused. Sign-ins and refusals go in the audit log.
- **Single sign-on (OpenID Connect, 2026-12-06):** for studios whose people sign in with Okta, Microsoft Entra, Google Workspace, Auth0, Keycloak or another OpenID Connect provider, beside GitHub or instead of it.
  - **Setup:** a web app at the provider, its sign-in redirect URI the public URL plus `/auth/oidc/callback`. `serve` reads `$SAPWOOD_OIDC_ISSUER`, `$SAPWOOD_OIDC_CLIENT_ID` and `$SAPWOOD_OIDC_CLIENT_SECRET`, with `$SAPWOOD_OIDC_NAME` for the button ("Sign in with Okta") and `$SAPWOOD_OIDC_LOGIN_CLAIM` for the claim a login comes from. The rest is read from the issuer's discovery document (`server/src/oidc.ts`).
  - **Web:** `GET /auth/oidc` sends the browser to the provider by the code flow with PKCE (S256) and a nonce, scopes `openid profile email`; the state, nonce and verifier wait in an HTTP-only cookie. `GET /auth/oidc/callback` checks the state, trades the code (with the secret, by HTTP Basic where the provider takes it), and checks the ID token: its issuer, that it's for this client, not expired, and its nonce. It comes straight from the provider's token endpoint over TLS, so its signature isn't checked (OIDC Core 3.1.3.7). A refusal at the provider ("not assigned to this app") goes back to the sign-in page, saying so.
  - **CLI:** `POST /auth/device` uses the provider's device flow where its discovery document offers one, else GitHub's; the device code it gives out says whose (`oidc:`, `github:`), and its `provider` names it for `sapwood login`.
  - **Logins:** made from `preferred_username`, else `email` (or the claim set): the part before any @, lower-cased, anything but letters, digits, dots, hyphens and underscores made a hyphen (`Ada.Lovelace@studio.com` is `ada.lovelace`). Logins may have dots and underscores now. Admins add users by that login.
  - **Who is who:** as with GitHub, a user is bound at first sign-in to the provider's subject for them (`user_identities`, database version 6), and matched by it after, so a changed address is still them and a new holder of an old address isn't. Removing a user forgets their identities. Unknown people ask for access, or join with open sign-up's role.
  - **Not yet:** groups or roles from the provider (Admins set roles here), SAML, SCIM, and more than one provider at once.

### 11.2 Roles

**Decided.** Each role includes everything in the roles above it.

| Role | Can |
|---|---|
| **Viewer** | Read everything, export |
| **Editor** | Edit data and scratch; create, name and land tasks; create, merge, sync and discard branches; manage sheets and assign them to packs |
| **Developer** | Edit schema, validation rules, default layouts, wizards and export config; create and move packs |
| **Admin** | Manage users and roles; manage export plugins; later, protect branches and override protection |

Permissions are checked **when an op is authored**. A task containing schema ops authored by a Developer can be landed or merged by any Editor.

### 11.3 Tokens

Personal access tokens carry scopes that are at most the user's own role, plus restrictions:

- `read-only`
- `no-land` (for LLMs: edit only, a human lands)
- `branches: [...]`
- an expiry date
- `role`: at most this role, below the user's own. A user's role is read on every request, so lowering it takes effect at once.

### 11.4 Audit

The commit and op log already records who changed what and when. Auth events, role changes and token creation are logged separately.

### 11.5 Hardening

- The formula engine has no I/O functions and no way to evaluate code.
- Evaluation time and memory are bounded, against pathological formulas.
- Cell content is always rendered as text, never as HTML.
- JSON fields are parsed, never evaluated.
- Strict CORS and CSRF protection for cookie sessions. Rate limits on the auth endpoints.
- SQLite file permissions and a documented backup procedure (the database is one file).

## 12. Technology and persistence

### 12.1 Stack

| Piece | Choice | Why |
|---|---|---|
| Language | **TypeScript** everywhere | The browser is non-negotiable. One language lets the formula engine, validation and op logic run identically on client and server. Designed by the creator of C#, so it should feel familiar |
| Runtime | Node.js LTS | Mature; first-class SQLite bindings |
| Server framework | **Hono** (MIT), on `@hono/node-server` | Small, typed, fast. Its handlers take web-standard requests, so tests call the app directly with no network |
| Web | React + Vite | Largest ecosystem for grid components |
| Grid | **Glide Data Grid** (MIT, canvas; decided by spike S2) | Canvas rendering is needed at 100k rows. Glide never owns data: it reads cells through a callback and reports edits, so our ops stay the truth. Univer (Apache-2.0) also scrolled 100k rows, but it has its own model, undo stack, clipboard and formula engine, and each had to be overridden |
| Formula engine | **Our own, in TypeScript** (§12.2, decided by spike S1) | Needs incremental recalc, stable-ID references, entity functions and pack reach, none of which an existing engine offers |
| Database | **SQLite**, through Node's built-in `node:sqlite`, behind a thin storage interface | Single file, no server process, trivial to self-host. Our writes are serialized lands, so we don't need Postgres's concurrent writers. Where no disk lasts, **Postgres** keeps the record and the file is a working copy (§12.5) |
| Repo | Monorepo: `packages/core`, `server`, `web`, `cli`, `mcp` | `core` has no I/O and is shared by all |

### 12.2 WebAssembly

**Decided: WASM is not a goal.** TypeScript compiles to JavaScript, not WebAssembly. The TS-to-WASM options (AssemblyScript and similar) are a different language with TS-like syntax. The preference for WASM was aesthetic, so it doesn't drive the choice. Spike S1 decides the formula engine on merit:

- **(a) Engine in TypeScript.** Simplest integration, one language. **Decided** ([S1 result](spikes/S1-formula-engine.md)). With incremental recalc, a typical edit to a 30k-formula workbook takes 4–26 ms, against IronCalc's 200 ms.
- **(b) IronCalc** (Rust → WASM, MIT/Apache). Fast at raw evaluation, with a large function library. But it recalculates the whole workbook on every edit, has no custom-function hook, and stores formulas by position. It is kept as a **dev-only differential test oracle** for function semantics.

HyperFormula is excluded (GPLv3).

### 12.3 Runtime model

At ≤100k entities, a branch's full state fits comfortably in memory (at 2M rows it doesn't: §12.4). The server keeps the **materialized head state** for each active branch, plus a lightweight overlay per open task. SQLite holds:

| Table | Contents |
|---|---|
| `branches` | name, parent, fork commit, head, archived |
| `commits` | id, branch, parents, task, author, message, timestamp |
| `commit_ops` | commit id, sequence, op (JSON) |
| `commit_inverses` | commit id, the ops that take it back to its first parent (JSON) |
| `commit_keys` | history key, commit id: what each commit touched (§8.7) |
| `tasks` | id, branch, owner, name, base commit, state |
| `task_changes` | task id, sequence, ops and their inverse (JSON), undone. One row per change, for undo and redo |
| `current_tasks` | user, branch → task: each user's current task per branch |
| `snapshot_pieces`, `doc_pieces` | each snapshot (taken every N commits, for fast checkout of history) as the document's lines in order, each line stored once under its hash and shared by every snapshot that has it (§12.4; until 2026-12-02, `snapshots`: the whole document as one JSON value) |
| `users`, `tokens`, `audit` | as named |

Loading a branch means: nearest snapshot, then replay ops. This is closer to a git server than to a CRUD app.

**Versions and migrations** (2026-12-01). Data outlives the Sapwood that wrote it, so both stored forms carry a version, and a newer Sapwood reads an older one while an older Sapwood refuses a newer one:

- **The database** keeps its version in `meta` (`db_version`, and `db_version_by`, the Sapwood that set it). `MIGRATIONS` in `packages/server/src/db.ts` are numbered steps; opening a database runs the ones past its version, in one transaction with setting the new version, so a failed step changes nothing. Before an older database (one that has a version) is moved forward, a copy is made beside it with `VACUUM INTO` (`sapwood.sqlite.v<n>.bak`), and `sapwood-server` says what it did. A database at a newer version than this Sapwood knows is refused, naming both versions. Version 1 is the tables as of 2026-12-01; a database from before versions were kept is brought to it in place, as the server did on every start before.
- **The document form** has `version`, `DOC_VERSION` in `packages/core/src/ops/doc.ts`. `DOC_STEPS[n]` turns version `n` into `n + 1`; `docFromJson` takes an older document through them and refuses a newer one. A project file is written back at the current version when it's next saved. Since version 2 (2026-12-02, §12.4), project files and snapshots are in lines (`packages/core/src/ops/doclines.ts`): a header with the version, schema and packs, then each sheet and its rows in pieces, read and written a line at a time; `DocJson`, the whole document as one JSON value, is what the HTTP `/doc` routes send, and how version 1 files are read.
- **Ops** are stored as JSON in `commit_ops`, `task_changes` and `branches.net`, and replayed whenever history is read, so their form is part of the database's version. A change to an op that old JSON wouldn't still read as meant (a field renamed, a meaning changed) is a database migration that rewrites the stored ops; a new op, or a new optional field that defaults to the old behaviour, needs none. The same holds for other JSON stored in the database (token scopes, OAuth clients).
- **Rules:** a released step is never edited (a fix is a further step); the frozen `SCHEMA_V1` is never edited; each step says, in its `what`, what it changes. Tests open databases at each older version, one at a newer version, and a failing step (`db.test.ts`), and documents at older and newer versions (`docversion.test.ts`).

Performance targets at 10k entities (to be checked as we go):

- Single-cell edit: recompute and validate in under 50 ms. **Met** (2026-11-20): 8–15 ms, including edits that change an ID or move a row.
- Full validation: under 1 s. **Met:** 91 ms from scratch. Validation keeps what it read per row, so a run after an edit takes about 9 ms.
- Land: under 2 s. **Met** (2026-11-22): about 50 ms for a task up to date with its branch, 160 ms for one that rebases first, and 60 ms for the land that also stores a snapshot. A task that's behind is moved onto the new head by applying, to the project it already has, the ops that take it there (what landed since, brought across its changes, as a sync commit is made), which recalculates only what they touch; a land that rebases does the same, and the task's project becomes the head's. Only a project not yet built (a new task's first read, the first read of a head after a start) is built from the document: about 330 ms at 10k rows, 4.2 s at 100k.

`npm run bench` measures these on a generated project (`packages/core/bench/engine.bench.ts`); `npm run bench:server` measures loading and landing (`packages/server/bench/land.bench.ts`).

### 12.4 Large projects (planned, 2026-12-02)

§12.3 begins "at ≤100k entities, a branch's full state fits comfortably in memory", and everything was built on it: one document, held whole, serialized whole (snapshots, project files, the `/doc` routes) and built whole into a formula engine, on the server for each branch head and each open task, and in every browser. At 2M rows (§2) none of that holds. What's planned, in order; [ROADMAP](ROADMAP.md) Phase 6 tracks it.

**Measured, from the import that failed** (280k of its rows, 2.9M cells, no formulas): about 4 GB of heap, so about 1.4 KB a cell, and a full validation of 9 s. With no formulas, all of that memory is the cost of holding constants: each cell is in the document's `cells` map, in the engine's `cells` map as a `Cell` object of about 17 fields, and in the engine's `grid`, each under a key string built from its sheet, row and column. Each open task builds an engine of its own, so memory grows with the number of open tasks too.

**Targets at 2M rows (17M cells, 20% formulas):**

| | Target |
|---|---|
| Server memory, a branch head | under 4 GB |
| Server memory, each open task beyond it | small: what the task changed, not a copy |
| A server's first read of a head (start, or a branch not read since) | under 30 s |
| A task's first read | under 2 s |
| An edit, with validation | under 200 ms |
| Landing a task, with validation | under 5 s |
| A full validation (after a schema change) | in the background, with progress; under 60 s |
| The web app opening a sheet of 800k rows | under 3 s to the first rows |
| Snapshot storage, each snapshot after the first | about the size of what changed |

**1. Measure on a generated project.** A generator makes a project shaped like that import (a few sheets of 250k–800k rows, many small ones, mostly text, a setting for the share of formulas), and the benches run at 0%, 2% and 20% formulas. Real data is needed only at the end.

**2. Stored in pieces, read and written as streams.** No form of a whole project is ever one string.
- **Snapshots:** each sheet's rows in pieces (about 2k rows each), every piece stored once under the hash of its contents (a `snapshot_pieces` table) and a snapshot listing its pieces, so a piece no commit has changed is shared by every snapshot that has it, and a snapshot costs about the size of what changed. A database migration.
- **The project file** (`sapwood.json`): `DOC_VERSION` 2 is one JSON value per line: a header (format, version, schema, packs), then each sheet's header and its cells in pieces. Read and written a line at a time; a `DOC_STEPS` step reads version 1. `init --from` and `--doc` read it the same way.
- **Export:** each file written as it's made, not built as one string.
- **The HTTP routes that send a whole document** (`/doc`) are replaced by the sheet reads of step 5 for large projects.
- An op carrying a whole sheet's contents (undoing a sheet's removal) is stored in pieces too, or refused for sheets past a size, to be decided.

**3. A compact engine.** The formula engine holds what formulas need and no more:
- A constant cell has no `Cell` object: its value is read from the sheet's columns. Only formula cells (and cells formulas read, for their dependents) carry dependency state. (Done: the grid holds a constant as its value.)
- A formula's `Cell` is small: its flags are one number, what most formulas lack (failed text, spills, ranges, entity and type watches) is kept apart and made when needed, and the cells it reads, and the readers of a cell, are the key itself when there's one, a list when a few, and a Set only past 16. (Done: at 200k rows, a formula went from about 1,060 bytes of the project to 680.)
- Validation's rows as read are compact: an entity keeps its field values in one list, and the fields and their columns are shared by every entity of its type on the sheet. (Done.)
- **One store of cells, shared by the document and the engine.** A sheet's cells are a `CellStore` (`packages/core/src/ops/cellstore.ts`): to the rest of the document code it is still a map of `row|col` keys to contents, but it keeps an array per column, in chunks of 4,096 rows, indexed by a number each row gets the first time a cell of it is written (a registry the sheet's copies share and only add to). A constant is kept as its value, a formula as its content; no key string or `{v}` object is kept for any cell. Copies are copy-on-write by chunk, so a write after a copy costs one chunk, and the store keeps the keys written since copies parted, as CowMap did, for rebase's `differingKeys`. The engine reads constants from the document's store and never writes it (a project writes the document before telling the engine of a change); its own `Cell`s, for formulas, failed formula text and spilled values, are kept in maps by ID, which at the formula shares the plan allows is fine. An engine with no document (tests, the oracle) keeps stores of its own. (Done, 2026-12-02: about 110 of the document's 150 bytes a cell were key strings, `{v}` objects and map entries, and the engine held every constant a second time.)
- An open task keeps its changes over the branch head's engine (an overlay) rather than building its own. The server keeps one project per branch, at the head or at one task: reading a task applies its ops to it, keeping their inverses, and leaving the task undoes them; the head moves forward by the commits since (up to 200k ops) rather than being rebuilt. A task of more than 100k ops gets a project of its own. Landing a task whose project is the branch's makes that the new head as it is. (Done: three open tasks at 2M rows cost no memory past the head's.)
- The same goes for what's near a head. A task behind it that can't be brought up to it on its own (a conflict) is shown on the branch's project taken back to the task's base, by the inverses of the commits since, then its ops. A branch with no project of its own is shown on its parent's: taken back to the branch's base (where it forked, or last synced or merged), then forward by its net change; tasks on it go over that. Either, past 100k ops together, gets a project of its own as before. Switching costs about its ops: at 2M rows, 100k edits apply in 0.7 s and validate in 1.2 s; 25,000 new entities (225k ops) apply in about 1 s. For that, an axis keeps its index of rows from the first change on rather than afresh after each insert (`Axis.dirtyFrom`, `AxisDoc.stale`), entities made one after another go after the last without the type's rows read again (`Sapwood.lastMade`), and validation reads again only the rows changed up to 500,000 (`ROW_CHANGE_LIMIT`, `READ_CHANGES_LIMIT`; they were 20,000 and 50,000, past which every row was read again: 18 s at 2M rows). A project shows its head or one such place at a time, in steps (a branch, then a task on it), and a switch leaves only the steps that differ. A project of a branch's or a task's own is let go once unread for a minute for each second it took to build, from 2 minutes to an hour (not the root branch's head, nor one being validated): it's a copy of what's stored, built again when next read, so one quick to build again goes sooner. (Done: before, each engineer's branch built a project of its own on first read, about 30 s with the server held up and 3 GB, and each task in conflict another.)
- Search inside cells keeps each formula's text as searched (lowercase) on its `Cell` once read (`Cell.shown`), good while the formula, the names of sheets and packs (`Workbook.names`) and the order of its sheet's rows and columns (`Axis.shifts`: an insert before the end, a delete, a move) stay as they were; a formula that reads another sheet isn't kept, and is rendered each time. Before, every search rendered all 2.4M formulas again, about half its time. (Done, 2026-12-06: at 2M rows a search alone, 3.6 s to 1.5-2.0 s after the first; under the busy-hour load, 8.2 s to 3.0 s at the median, 22 s to 11 s at p95.)
- What's kept for reads follows edits rather than being made again: validation keeps a log of each sheet's entities as they change, one by one (`Held.logs`, up to 50,000), and the outline's counts per type and search by name's lowered IDs follow it (search passes over the rows changed and reads them apart, until an eighth of the sheet has changed); a copy of a document shares each sheet's index of rows until either side changes it (`AxisDoc.indexShared`), so bringing a task up to the head doesn't index its sheets again; and a query of a type reads that type's rows as validation holds them, not every entity. (Done, 2026-12-06: under the busy-hour load at 2M rows with 3 engineer branches, seconds the server was held up over 1 s, 33 to 2; its busy time, about 360 s of the 10 minutes to 190; search by name p95 2.4 s to 0.2, the outline after a land 9.1 s to 2.0.)
- The document at a commit is read from a snapshot only as a last resort: at 2M rows that takes about 15 s, holding up every request (bringing a task up to the head reads the document at its base). Documents kept by commit (16, the last used first to go) also keep, past that, every open task's base and every branch's; each commit stores its inverse (`commit_inverses`, database version 4), worked out from its parent's document when it lands, so a document at an earlier commit is a later one kept, taken back (up to 200,000 ops); and the head's document is kept from when the head is built, so that holds from a restart on. Commits from before version 4 have no inverse: a task based before them reads a snapshot once. What's kept is capped: past 16, only bases and branch heads stay, and at most 48 in all, the least recently used going even if a base (it is taken back from a later one when next needed, about 0.1 s); at most 2 read from a snapshot, as one shares nothing with the rest. Measured at 2M rows: one taken back from the next kept one costs 15-26 MB (the sheets the commits between changed), one read from a snapshot 1.65 GB and 17 s. A build that takes over a second says so in the server's log, and what it was for. (Done, 2026-12-06: under the busy hour at 2M rows, then again after a restart with the first run's tasks still open, the longest hold went from 26 s to 2.9 s; none over 5 s, no connection reset.)
- A snapshot remembers each sheet's piece hashes, so a sheet no commit has changed isn't written out again (the document is copy-on-write: an unchanged sheet's parts are the same objects). (Done.)
- Snapshots keep computed values and formulas' dependencies, so a first read needn't work out every formula again (formulas' dependencies are found by evaluating them, so values alone aren't enough). The engine gives each sheet's formulas as saved values (`savedValues`: the value, the cells read, the entity IDs, types and fields watched, whether it used the entity index) and takes them back after loading the same document (`restoreValues`); those formulas are then trusted, with the entity index built from the same document, and only the rest are worked out. Left out, and so worked out again: formulas waiting on a cycle, spills, ranges, and formulas that read where they are (ROW()) or the list of sheets, which keep state of their own. Values are stored beside a snapshot, in pieces like it (`snapshot_values`, database version 3), with `VALUES_VERSION`: values of another version are worked out again, so **a change to what a formula gives, or to what it's recorded as reading, bumps `VALUES_VERSION`**. A project is built at the nearest snapshot from its values, then brought forward by the commits since; a snapshot with none gets them the first time a project is built from it, and a land that makes a snapshot saves them from the head's project (a sheet whose values haven't changed since they were last saved isn't written again). (Done: at 2M rows, 20% formulas, a fresh server's first read of a head went from 49 s to 36 s.)

Loading sheets only when they're used was weighed against this and comes later, if at all: `ENTITY()`, `ENTITIES()` and reference checks need every sheet's IDs, so an index of every row would be loaded anyway, and a compact engine keeps behaviour exactly as it is.

**4. Validation by what changed.** Validation after an edit is already incremental; the checks across rows (unique IDs, references) are rebuilt each time, and become indexes kept up to date. (Done: a project logs the rows whose reading may have changed (`takeReadChanges`: rows whose cells changed, or that came, went or moved; whole sheets when their layouts or columns change; everything for schema, sheet and pack changes), and validation keeps, per project, each row's entity, the IDs to their entities (in document order, as a reference to an ID used twice goes to the first active one) and to the entities referring to them, and each entity's issues. A run checks again only the changed rows' entities and those sharing or referring to their IDs; singletons, which are few, and custom rules, which may read anything, are checked in full.) A snapshot keeps its validation results, so landing and opening a branch check only what changed since. (Done: validation keeps a small record per entity rather than the entity: its type, ID, whether it's active, its references and its own values' issues. Each data sheet's records, with the rows' issues found reading them and the singleton rows, are saved beside a snapshot's values (`savedChecks`, in the `snapshot_values` lines, with `CHECKS_VERSION` in the header: **a change to what a record holds, or to how a row is checked, bumps `CHECKS_VERSION`**). A project built at a snapshot takes them back (`restoreChecks`) without reading rows, rebuilds the ID and reference indexes from them, and validation then reads only the rows changed since. Checks of another version are made again; the values are still used.) A full validation (after a schema change) runs in the background with progress. (Done: a full validation (the first, after a schema change, or after a change too large to follow row by row) is a job that reads the rows, then indexes and checks what it read, a slice at a time (`validationSlice`, `validationProgress`, `fullValidationDue`). Edits may come between slices: a row read and then changed is in the project's read changes, read again once the job is done; a schema change, or a change that has everything read again, starts it over. `Sapwood.tryValidate` gives validation as it stands, or, while a full one is due, runs it for up to 50 ms (a small project finishes) and gives its progress. The server runs the rest between requests (`background.ts`, 50 ms slices): `validate` over HTTP answers 202 with `{validating: {done, total}}` (or waits, with `wait=1`); a task's status says so; the event stream sends progress, then the counts; the CLI and MCP wait, the CLI saying how far it has got. A land, merge, sync or export still finishes validation first. A head built from a snapshot with no checks saved is validated in the background, and its checks saved with the snapshot once that's done.) The issues list (the issues panel, `validate` in the CLI, MCP and HTTP) is paged: an import with errors can have hundreds of thousands of them. (Done: `Sapwood.validate({ offset, limit, level, sheet })` gives the whole validation's counts, how many issues the query matches (`total`), and one page of them, `ISSUES_PAGE` (500) unless asked otherwise, with `next` when there are more; only the page is described. HTTP takes them as `?offset=&limit=&level=&sheet=`, a page at most `MAX_ISSUES_PAGE` (5000); the CLI as `--offset`, `--limit`, `--errors`, `--warnings`, `--sheet`, and `--all` to gather every page; MCP's `validate` lists 100 by default. A refused land or merge carries the first page. The web app's panel shows 200 and more on asking. Counting (a task's status, the event stream) asks for no issues.)

**5. The web app reads through one interface, from either source.** Today the browser builds the whole project (`Project.fromDoc` in `session.ts`, `head.ts`, `History.tsx`) and applies edits to it before the server answers; forms, search inside cells, history diffs, the refs panel and wizard previews all read that copy. Instead, the app reads through one interface (a sheet's rows in a window, an entity, a search, a diff, issues), with two sources behind it:
- **Local**, for a project under a size (measured: about 25k rows): the whole project in the browser, as now, so edits show at once.
- **Server**, above it: the server works out values; the browser asks for the rows in view (values and formulas, a window at a time, as the grid scrolls), sends edits, and is told what changed through the event stream. An edit shows when the server answers.

Both sources run the same core, and the features are written once against the interface; the tests run them against both. A project crosses the size in either direction when it's next opened. This keeps small projects as they are at the cost of a second source to test; if keeping both proves costly, the server source alone is the fallback.

In pieces, each usable on its own:
- **The grid and the home page, read only.** (Done, 2026-12-03.) The interface is a source's outline and a sheet's rows. The outline is the project without its rows (schema, packs, sheets with their columns and layouts) with rows per sheet, entities per type and validation's counts (overall, per sheet, on no sheet); a sheet's rows are a window of up to `ROWS_PAGE` (1000), each row its ID, its cells as the grid shows them (as typed, as shown, formula, number, error, format, spill), its issues by column and its flags. Core works both out (`api/view.ts`: `outlineJson`, `sheetRows`; `Sapwood.outline`, `Sapwood.rows`), from a validation kept until the project changes (`Project.changes`); while a full validation is due, both say how far it has got instead. The server sends them (`GET …/outline`, `GET …/sheets/:id/rows?from=&count=`, for a head, a task or a commit), starting a full validation that's due in the background. In the web app a `Source` gives `outline` and `sheetRows(sheet)`: a local source (a task's session, a head) works them out from the whole project it holds, a chunk of 200 rows at a time as asked; a server source (`serverSource.ts`) reads the outline, then the rows a chunk at a time as the grid shows them, showing a row as loading until it comes, and reads them again when the head or task moves on or a full validation finishes, showing what it had meanwhile. `SheetGrid` reads only through the rows; the home page's tree only through the outline. The app reads the head's outline first and takes the server source above `LOCAL_MAX_ROWS` (200k then; 25k since it was measured), or with `?source=server` in the address (kept for the tab). The features not yet through the interface (search, forms, panels, the type view, the entities and schema pages) aren't offered through the server source; they still take a source holding the whole project (`LocalSource`). Tests read every sheet of a project both ways and compare what the grid shows, cell by cell.
- **Edits through the server.** (Done, 2026-12-03, for the grid and the pack tree.) The grid's edits (typing, pasting, clearing, filling, formats, inserting, deleting and moving rows and columns, how a field sits in the columns) moved from the web app into core (`api/sheetedit.ts`, `SheetEditor`) and are a patch, `{ op: "sheet", sheet, pack, edit }`, the edit by 0-based position on the sheet as it is when applied; "don't suggest moving" is a `set` of `$keepHere`, and the pack tree's actions are their patches. The app makes every such change as patches: with a local source, core runs them on the task's project here and the ops are sent, as before; with a server source, they're sent (`POST …/patches`, `{ patches, rev }`) and the server runs the same code. An edit then shows once the server has it: the outline and the rows on show are read again (about 70 ms on the 60k-row project; at 2M rows the outline after an edit on an 800k-row sheet costs about 65 ms, its entities per type now counted from what validation holds, per sheet, rather than from every row). Edits by position are made on what's shown, so each carries the task's revision as read (with our own writes since) and is refused as stale if the task moved on meanwhile (someone else's write, the CLI); the outline at a task carries the task for this. Your first edit at the head starts your task, and goes into it before the task is read. Undo and redo are the server's. The task bar shows, for a task read through the server, its counts from the outline (or how far a full validation has got), edits on their way, undo, redo and Land. Not yet: the answer saying which rows changed (every chunk on show is read again), and how the task stands against the head.
- **The other features through the interface:** the issues panel (already paged on the server), forms (an entity, by ID or by row), search, references, the type view and the entities page, history diffs, and wizard and move previews (the server has routes for these). (Under way: each source has `reads`, the features' queries, answered by core in the browser or by the server. Done: the issues panel (`issueRows`, `GET …/issue-rows`), and find references and go to definition (`refItems`, `idsAt`, `GET …/refs/:id`, `GET …/sheets/:id/ids-at`). `findReferences` reads only the rows validation's index says may hold the ID, and the formulas the engine knows read it, rather than every row and formula: at 300k rows, about 8 ms rather than 400. While a full validation is due, references say how far it has got. The event stream now also says when a full validation that a read at a task found due is done, so a page shown "Validating…" learns of it without an edit. Search, too (`searchNames`, `searchCells`, `GET …/search`, `GET …/search-cells`): entities by ID come from what validation holds, not from reading every row; cells are read afresh for each search, a slice at a time on the server so other requests are answered meanwhile, while a project held in the browser keeps an index of its cells per version, as before. Read through the server, an entity found opens on its row until the entity page works there. Forms, too (`formAt`, `formById`, `GET …/sheets/:id/rows/:row/form`, `GET …/forms/:id`): an entity is read by its row, and found by ID from what validation holds; a form writes patches (`set`, or `sheet` for an ID on a row with none), so either source runs them. The ref pickers (in forms, the value panel and the cell editor) ask for a ranked page of the IDs a ref may be (`idSuggestions`, `GET …/id-suggestions`) rather than listing every entity in the browser. A page is read from what validation holds, sheet by sheet in the order a ref may reach them: a blank text takes the first rows down; otherwise up to 4096 rows, over all the sheets, are read down for IDs the text starts, and only if that leaves the page short are the sheets' IDs looked through whole (each sheet's lower-cased IDs as one text, with where each starts, so a match is found by `indexOf` and placed by a binary search), stopping once earlier sheets have filled it. At 2M rows a picker answers in 0 to 10 ms, or up to about 260 ms for one letter inside many IDs, rather than 140 to 630 ms. Telling a missing ID it may mean another, which differs only in case, reads the held list by lower-cased ID rather than building every entity (7.5 s at 2M rows). Garbage collection: at 2M rows, under twice the load test's pace, the server spent 46 s of 10 minutes collecting, most of it young objects (37 s). Node's young space at 256 MB (`--max-semi-space-size=256`) cut that to 15 s, its seconds held over 1 s from 7 to 4, and search's and edits' slowest requests by up to half; 64 MB, to 26 s. It is a setting for large servers (docs/HOSTING.md), not a default: it costs up to 0.75 GB more. The load test (`--node "<flags>"`) now reports the collector's pauses. The entity page and the type view, too (`api/entities.ts`: `entityList`, `typeView`, `typeRows`, `placing`, `formsAt`; `GET …/types/:type/entities?search=&offset=&limit=`, `…/view`, `…/rows?from=&count=`, `…/placing?pack=`, `POST …/forms`): a type's entities come from what validation holds, each sheet's rows of each type kept in order until the sheet changes (`heldTypeRows`), so neither reads every row. The entity page lists the first 500 that match, with how many match (typing narrows it); several picked are edited together from their forms, read at once; a new entity's sheet comes from `placing`, and it's made with patches. The type view reads its columns and its sheets' counts at once, then its rows a window of 200 at a time as they're shown, each its home row as the sheet shows it, so a cell's text, format and issue are the home sheet's; its edits are `sheet` patches, one per home sheet, as one change. History diffs, too (`GET /api/commits/:c/diff`, `GET /api/tasks/:t/diff`, `?limit=`): the server works out a commit's diff against its first parent, or a task's against its base, rather than the browser fetching two whole documents. Only the sheets the commit's or task's ops name are compared (`sheetsTouched`; a rename of an ID, type, field or enum member may rewrite cells anywhere, so then every sheet is), each state read as its shape without computing it (`Project.shapeOf`: the cells as typed, none in the formula engine), and at most 200 entities and cells are given per sheet, with how many more (`more`). Your own task held in the browser is still diffed there, live. The history panel's restore is a patch: an entity's `set` (or `create`, if it's gone), a cell's `sheet` patch by its row's and column's IDs (`{ kind: "cell", row, col, input }`, wherever the cell is now). Wizard and move previews, too (`wizardPreview`, `moveReview`, `moveSuggestions`; `GET …/wizard-preview`, `POST …/move-review`, `GET …/move-suggestions`): a preview is the change made on the project itself and taken back at once (`trial`: the inverse applied, the undo history left as it was), not on a copy, which a large project would take seconds to build. The move panel's review is one read: the move with the offers to move along (ticked as the panel starts them, or as chosen), followed in turn. A sheet or pack made and taken back has only its own rows read again, so a preview leaves no full validation due, and who refers to the moved entities comes from what validation holds. While a full validation is due, a preview says how far it has got (the CLI asks it to wait, `wait=1`). Running a wizard, moving and "Don't suggest" are patches.)
- **The size measured,** and the tests running each feature against both sources. (Under way, 2026-12-05.) Measured: holding a project in the browser costs about 3.5 KB a row with 20% formulas (2.5 KB without), and its document is sent whole (60 MB at 100k rows). In Node, reading it, building the project and validating take 1.0 s at 50k rows, 2.3 s at 100k and 4.4 s at 200k; in the browser about three times that (the 60k-row test project: 4.3 s and 150 MB to a grid, against 0.4 s and 12 MB through the server). So the local source pays for itself only for small projects, about 25k rows; `LOCAL_MAX_ROWS` stayed at 200k until the schema page and the value panel, the two features still only local, read through the server too; with them through it, it's 25k. The read features' tests (the grid, the home page's tree, the issues panel, references, search, forms, the entity page and type view, wizard and move previews) run against the real server in process (its routes, and what they send as JSON) as well as a stand-in, each compared with the project held here. The outline is no longer sent whole each time: its shape (the document without rows) is named by a hash (`shape`), a client that says it has it (`?shape=`) gets only the counts, and the web app keeps the last few shapes built, so a head and its tasks share one and most edits read only the counts again (the 60k-row test project's task outline: 17.5 KB to 1.1 KB).
- **The schema page and the value panel through the interface,** the last features that needed the whole project. (Done, 2026-12-05.) The schema page's preview is core's (`previewSchema`, `POST …/schema-preview`): the edited schema applied as a trial and taken back, its issues compared with validation's. A schema changed and changed back would have had every row read again, and so a full validation after each preview; instead the trial puts back the schema object and the rows that were to be read again (`Project.trialMark`, `trialTakenBack`) and what validation held (`keepValidation`, `putBackValidation`), as the content is as it was. That trial validated in full under the new schema, and recalculated every formula twice: about 4 s at 200k rows. (Since cut: see "The slow schema work" below.) So the plan alone (`issues: false`: what changes, the cells that become scratch, the formulas and rules a rename leaves, nothing applied; 0.2–0.6 s at 200k rows, 1.7 s for a rename) is what a project read through the server shows as it's typed, and the issues it adds and clears come when asked for. A rule is checked by core too (`checkRule`, `POST …/rule-check`), on the project as the draft would leave it, as a trial only when the draft changes more than rules and wizards; read through the server, it's checked when asked, not as typed (1.3 s at 200k rows). The value panel reads its cell from the source's rows and the row's position by ID (`rowPos`, `GET …/sheets/:id/rows/:row/pos`), and writes as the grid does, a `sheet` patch; a schema applied through the server goes to the task as the CLI's does. With them, `LOCAL_MAX_ROWS` is 25k.
- **The slow schema work, quicker, and a step at a time on the server.** (Done, 2026-12-05.) A schema change recalculated every formula and read every row's entity again; now what reads a type that changed in what formulas see of it (its fields' columns, how its fields' literals read, whether it's an entity type) recalculates, and the entities are read again only if the entity types changed (`Engine.schemaTypesChanged`; a property test checks every formula against a project built afresh, through random schema edits and their undoing). Laying out a type spread over many sheets read every row of the type once per sheet; now each sheet's own rows. A rename's plan read every cell's text for one in column A, and every cell for formulas; now column A alone, each different text classified once, and formula cells alone (`CellStore.forEachFormula`). The cells a removed field leaves are found through the layouts, not by reading every entity. A rule is parsed once (`Engine.ruleEvaluator`), not per entity, and checked on the entities as validation holds them. At 400k rows: a preview with its issues 13.2 s to 3.1 s, a rule's check on a draft 10.9 s to 3.1 s, a rename's plan 4.7 s to 0.3 s, a rule's check 0.9 s to 0.24 s. The preview and the rule check are also steps (`previewSchemaSteps`, `checkRuleSteps`): validation and the rule a slice at a time, applying and taking back the schema a step each; stopped part way (`return()`), the trial is taken back. Between steps the project is mid-trial, so the server runs them with the projects to themselves (`Background.exclusive`): a slice at a time, the event loop free between, and every request that reads or changes a project (under `/api/branches`, `/api/tasks`, `/api/commits`, and after reading its body) waiting at the gate (`Background.free`) until they're done, as do background validation and the event stream's; the rest (sign-in, users, the event stream itself) is answered. A client that goes part way has the trial taken back and a 204. At 400k rows the longest step is about 0.5 s (applying a removal). At 2M rows (20% formulas): a rename's plan 1.5 s (was about 17 s), a rule's check 1.4 s in steps of at most 0.2 s, a rule's check on a draft that adds a field 23 s and a preview with its issues 29 s, each in steps of at most 3 s, a removal's preview 24 s, also in steps of at most 3 s, validation still current after them all. Most of what's left was validating in full under the trial's schema (15 s at 2M rows): see the next.
- **Validation after a schema change reads again only what it touches.** (Done, 2026-12-05.) A schema change had validation read every row again. Now the project works out which sheets its rows would read differently on (`Project.schemaTouched`): those with rows of a type whose reading changed (its definition, its fields as resolved, its traits, and the structs, unions and enums its fields use, descriptions aside), or with column A texts that read differently (another type, or none, or an unknown type's hint, which names the types); only those are read again, and what validation holds of the rest stands. An entity read again as others see it (its ID, type, pack and whether it's active) leaves the checks of the IDs and references to it as they were, so a type that most of the project refers to costs only its own rows. A recalculated formula tells its row's readers only if its value changed (`Engine.noteRow`): a schema change recalculates what reads a type, mostly to the same values, and past 20,000 changed rows everything was read again. Bringing validation up to date past `validationTuning.slicedFrom` rows (20,000) is a long validation, as a full one is (`longValidationDue`, formerly `fullValidationDue`): a slice at a time, by the same jobs (`updateSteps`), with the server answering between. A schema's trial keeps what validation holds frozen (`keepValidation(project, true)`), so validation in the trial works on a copy of it (`copyHeld`) that the trial's end throws away. A property test checks validation after random schema edits, trials and their undoing against a project validated afresh; it fails if the sheets touched, the column A texts or the copy are left out. At 400k rows: validation after adding a required field to a type of 4,000 rows that most rows refer to 27 ms (was a full validation, 2.8 s); to one of 136,000 rows, 1.2 s; to one of 160,000 rows, 1.3 s. At 2M rows (20% formulas; a full validation 16 s): after a required field added to the characters (20,000 rows), 0.13 s; to the items (680,000 rows), 6.5 s; to the strings (800,000), 6.8 s, in slices of at most about 0.1 s (one of 2.1 s once, taking a change back). A preview with its issues: 15.7 s for the items, 14.4 s for the strings (were 29 s), 11.3 s for the characters; a rule's check on a draft 12.9 s (was 23 s). Their longest steps are now applying the schema and taking it back (2.4 s; 5.6 s for the characters, whose readers' formulas recalculate). Tried through the test server on the 60k-row project: a required field added to the characters' 600 rows validated at once (22 ms, 601 errors), and taken back (16 ms, 1); to the items' 20,401 rows, current 0.44 s after, with `/api/me` answered in 14 ms meanwhile, and taken back, 0.26 s.
- **A schema change recalculates only the readers of fields that changed.** (Done, 2026-12-05.) A formula reads an entity's fields by name (`x.field`), so the engine keeps, for each formula, the field names it reads (`fieldsRead`), and a set of every name any formula reads. A schema change works out, per type, which fields read differently (their kind, or their column, from the formula views) and whether time literals do (`FieldsChanged`); only the formulas reading those fields of that type recalculate, and only the columns a field left or took have their time literals read again. If no formula names a changed field, nothing recalculates. Laying out a type and working out what a change touches read each sheet's column A once, kept until the sheet's cells or its entities change (`Project.columnATexts`). An old fault came out of the property test: an ID's entity changing type, where the ID had or has a duplicate, didn't recalculate `ENTITIES(type, field)` of the types involved; it does now.
- **The schema page's preview, in short steps.** (Done, 2026-12-05.) Its longest steps were in four places. Taking a trial back purged the columns it had added, and a purge checked every cell of the sheet for one in them: it asks the cell store by column now (`CellStore.cellOn`). The engine is told every type's layout on every sheet, and a type whose fields shifted had every row of every sheet looked at: now only sheets holding rows of the type (the engine counts them per sheet), and, when no formula names a field that moved, only the moved columns' cells that may read as times. What validation holds is copied for the trial a slice at a time (`copyHeld`, `validationTuning.copySlice`), and the copy alone makes it a long validation on a large project, though few rows are read again. Comparing the issues before and after is a step of its own, and makes a key only for issues whose message is on both sides (`issuesMinus`).

**Not in scope:** sheets past about 1M rows each, many concurrent editors of one large project (a handful is assumed), and storage other than SQLite.

### 12.5 Postgres as the record (decided and built 2026-12-14)

The large project's (§2) hosting gives servers no disk that lasts, so a SQLite file can't be where the data is. Two designs were weighed:

- **A: ask Postgres directly.** Every database call becomes async, and edits and lands, which rely on nothing happening between their steps, could interleave. Each read costs a round trip.
- **B: Postgres is the record, SQLite a working copy.** **Decided.** The server fills a scratch SQLite file from Postgres at start, works on it as always, and sends each change on. The server keeps the project in memory, so there's one server either way, and B changes none of the code the load tests were run on.

SQLite alone stays the default, and the simplest for a small team. `--db` or `$SAPWOOD_DB` set to a `postgres://` URL chooses Postgres ([postgres.ts](../packages/server/src/postgres.ts), [HOSTING](HOSTING.md#postgres)).

- **What's sent.** Temporary triggers on each table note the keys of the rows written, in the transaction that writes them. The rows are then read as they are and put in Postgres in one transaction, so Postgres only ever has whole changes. Changes made while one is being sent go together in the next.
- **Nobody is told of what might be lost.** Every HTTP answer waits until all that was committed before it is in Postgres, as it may have read another's change; so do events. After 30 s without Postgres the answer is a 503, `not-saved`: the change may yet be saved, once Postgres is back.
- **Snapshots follow behind** (and saved values, which databases from before the Rust core have; it no longer writes them), on their own connection, and nothing waits for them: they can be worked out again from the commits. Their pieces are sent before the lists that name them. The exception is the project's first commit, which waits for its snapshot.
- **One writer.** The server holds a Postgres advisory lock. Each taking of it counts up an epoch, which every write checks in its transaction. A server whose connection went takes the lock back if the epoch hasn't moved; if another has taken over, it stops. A new server listens at once, says `starting` at `/healthz`, and waits for the lock, so a deploy that overlaps the two works.
- **When it can't go on** (taken over, or Postgres refuses a change), the working copy may be ahead of the record, so the process ends, and starts again from Postgres.
- **Tables** are SQLite's, with the same names and columns, made from its own description of them, in a schema of their own (`sapwood`). Migrations are written once, for SQLite: a database at an older version is filled at that version, moved, and copied back whole in one transaction.
- **Limits:** the working copy needs temporary disk for the whole database. Text with a NUL character, which Postgres can't hold, is refused. The lock belongs to a connection, so a pooler that shares connections between transactions (PgBouncer's transaction mode) can't be in between.

**Measured** (`packages/server/bench/postgres.bench.ts`, 2M rows, Postgres on the same machine, with the TypeScript core, before the Rust one; not measured again since): the SQLite file is 1.57 GB, and 269 MB in Postgres, which compresses it. Filling the working copy takes 19 s, before a first read of 45 s that a SQLite server has too. A small write waits 0.8 ms. Every formula's value and every row's checks sent at once, with the project in memory (the most there ever is to send behind), takes 8.5 s and holds others up 10 ms at a time, 1.4 s at most. A network adds its round trips (about five to a write), and the time to carry 1.57 GB at start. Killed outright 12 times while being written to, with a new server started each time (4 times before the old one was killed), it lost none of 22,606 acknowledged changes.

## 13. Lessons from KRBSG Data

The KRBSG Data sheet (a small prior project) informed this design:

| KRBSG | Sapwood |
|---|---|
| One type per tab, types in row 1, names in row 2 | Schema lives outside the grid. The sticky header shows names and types. Interleaving is allowed |
| `Ref(Sheet,column)` | `ref<Type>` / `ref<Trait>` with globally unique IDs (or unique within a type where the schema says, §5.2) |
| `Hash` fields that were really refs (`Fonts.texture`, `Starfield.stars`) | Real `ref`s, validated. `Hash` was specific to KRBSG's export format and is not a Sapwood concept |
| Multi-line raw JSON in cells | Panel editors for `json`, `struct` and `union`; raw JSON as a validated fallback |
| Enemies, PlayerShips and Projectiles repeating the same fields | Traits (§5.5) |
| Inconsistent type spelling (`int`/`Int`) | Types chosen in a schema editor, not typed freely |

KRBSG's `CollisionShapes` and `Starfield` designs are explicitly **not** models to follow.

## 14. Open questions

From the variants proposal (§15):


### Resolved

| # | Question | Decision |
|---|---|---|
| Q2 | Project name | Sapwood, published under the author's npm scope as `@thek42/sapwood-*`; CLI command `sapwood`. License: **MIT** |
| Q1 | WASM | Not a goal; the preference was aesthetic. Formula engine chosen on merit in S1 (§12.2) |
| Q3 | ID case | Stored as typed. **Uniqueness** is checked case-insensitively, so `Blaster` and `blaster` can't both exist. **References** must match exactly (case-sensitive); a case-only mismatch is an error with a "did you mean" hint |
| Q4 | `reach: descendants` for formulas | No. Formulas always follow the default rule |
| Q5 | Singletons | Yes. No ID, one per branch, in one schema-declared pack (default root), optional. Entered as row blocks or qualified rows (§5.2, §6.8). Exported under `singletons` |
| Q6 | Duration export | Seconds as a JSON number |
| Q7 | Placement of form/JSON-created entities | Pack required. Sheet: the only sheet containing the type, the user's pick, or the type-named sheet (created if missing). Row: after the last row of that type. Wizards have their own placement rules (§9.3) |
| Q8 | Traits | Yes (§5.5) |
| Q9 | Per-cell markers for others' pending edits | No |
| Q10 | Pack JSON shape | `types → id → fields` |
| Q11 | Type info on exported refs | Yes by default (`{type, id}`); exporter option `refs: id` turns it off (§10.2) |
| Q12 | Restricting types to packs | No general feature; no solid use case. Singletons already declare their pack (§5.2) |
| Q13 | Traits including traits; nested unions | Traits can include traits (§5.5). Union variants are always structs; recursion through struct fields is supported (§5.6) |
| Q14 | Sheet name scope | Unique **per pack**. Formula sheet references resolve as in §6.5 |
| Q15 | Rows that change between client versions | One entity per ID. Its rows are layers, a plain ID or the ID with a condition (`s3@clientVersion>=1.4`), and where it exists is the union of their conditions (§15.3) |
| Q16 | Exporting platform and version variants | Pre-resolved, like locale: one file per pack per unique variant, named by content hash (§15.7) |
| Q17 | Which override wins | The most specific; an overlap neither settles is an error (§15.2) |
| Q18 | May an experiment arm change a value only for some platforms or versions | Yes: an arm's row may carry a condition (§15.6), decided 2026-12-12 |
| — | Keyless types | Dropped. Every entity has an ID (§5.2) |
| — | Blank optional fields | Omitted from export |

## 15. Variants (proposed, 2026-12-07)

**Status: a proposal, partly built.** Locale is built (step 1 of §15.11, as §15.5 says). Of step 2, override columns and rows, where an entity exists, refs by where they hold, export per variant (§15.7), reading as a variant in the CLI and MCP (§15.10), the variants page with deprecating and retiring (§15.8), stale overrides (§15.4), and commenting out an entity with its override rows are built: step 2 is done. Q15, Q17 and Q18 are decided (§15.3, §15.2, §15.6). Experiments (§15.6) are designed, not built.

A game's data often differs by where it's used: by the player's language, platform, or client version, and by the experiment arm the player is in. The large project (§2) does all of this with one mechanism: a page of its config has variant "maps", each a whole-page revision with filters (locale, app, client version range, player state), test groups and a priority. The server picks one revision per page per player. Rows can be limited to some maps, and a column named for a list of maps overrides a field in them. Its live config has about 14,400 page variants across 3,800 pages:
- about 2,900 pages have just the default;
- about 670 have 16, one per locale, which is the bulk;
- about 160 have 2 to 15, mostly experiments and client-version or platform splits.

Its team agrees that the one mechanism suits localization and suits experiments badly. So Sapwood splits them:
- **Dimensions** (§15.1–§15.5) are the lasting ways data varies: locale, platform, client version, and any other audience the project names. A field varies, or an entity exists, depending on the dimension's value.
- **Experiments** (§15.6) are temporary. Each one has arms, which are overlays on the base data. The live-ops platform decides which player gets which arm, and an experiment ends by being promoted into the base or discarded.

What the two share is **overrides that know what they override** (§15.4).

### 15.1 Dimensions

A dimension is declared in the schema: a name and its values, either unordered or ordered.

```yaml
dimensions:
  locale:        { values: [en, fr, de, pt-BR, pt, ja], base: en, fallback: { pt-BR: pt } }
  platform:      { values: [ios, android, switch] }
  clientVersion: { ordered: true, values: ["1.0", "1.4", "2.0"] }
```

- **Unordered** dimensions (`locale`, `platform`) are a set of names. `locale` has a base, which is the source language, and fallbacks, so `pt-BR` falls back to `pt` and then to the base.
- **Ordered** dimensions (`clientVersion`) compare their values. An override on an ordered dimension means "from this value on", not "at exactly this value", so a change that ships in 1.4 is entered once rather than once per later version.
- **Audiences** are other player states the project selects data by, such as whether the player has finished the tutorial. They are unordered dimensions like any other.
- **Adding a value is a schema change.** Removing one first shows the overrides that would go with it.
- **As built** (2026-12-09): any identifier names a dimension. `locale` is the only one with a base and fallbacks. Any number of dimensions may be ordered (since 2026-12-12; at first only one could be, and its bounds went unnamed, `>=1.4`). An ordered dimension's values are quoted in YAML so `1.10` stays `1.10`. A value of an unordered dimension may be in only one dimension, and not be a locale too, since a condition (§15.2) names a value alone. Conditions are read, written, compared for containment and intersected; overrides, override rows and export per variant (§15.7) use them.

### 15.2 Fields that vary

Any field may have overrides: adding a column for one (`damage@ios`, `damage@clientVersion>=1.4`) is all it takes (decided 2026-12-10). A field may also declare dimensions with `varies`, and then gets a column for each of their values on every sheet of its type:

```yaml
Weapon:
  fields:
    displayName: { type: string, varies: [locale] }   # displayName@fr, displayName@de, …
    damage:      { type: int, varies: [platform] }    # damage@ios, damage@android, …
```

Declaring is mostly for locale. Ordered dimensions can't be declared: a version override names a range (`clientVersion>=1.4`), so those columns are added by hand, as needed.

- **Base and overrides.** The cell holds the base value. Overrides are kept beside it, each keyed by a **condition**: `fr`, `ios`, `clientVersion≥1.4`, or `ios clientVersion≥1.4` for two dimensions at once.
- **On a sheet**, an override is shown one of two ways, and each sheet uses whichever reads better. Either way it is the same override, and both read and write the same thing; one field overridden for one condition in both places is an error.
  - **As a column** you choose to show, named `damage@ios`, `damage@clientVersion>=1.4` or `displayName@fr`, blank where there's no override. This suits platform tweaks, a field that changes in one version, and translations.
  - **As an override row** (decided 2026-12-09): a row of the same type whose ID is the entity's ID, `@`, and the condition, such as `s3@clientVersion>=1.4`. It fills in only the fields that change; a blank cell there is no override. This suits a change that comes with new entities, such as a process whose last step points at a step added in 1.4 (§15.3). Override rows may sit anywhere on the sheet: under their entity's row, or gathered in a block of one version's changes.
- **Conditions are written** as dimension values and bounds, separated by spaces: `ios`, `clientVersion>=1.4`, `clientVersion<2.0`, `ios clientVersion>=1.4`, `clientVersion>=1.4 clientVersion<2.0`. `>=` is what's typed; the grid may show `≥`.
  - **A bound always names its dimension** (decided 2026-12-12), with no spaces: `clientVersion>=1.4`, never `>=1.4`, even when it's the schema's only ordered dimension. A schema may have several (a client version and a content version, say), each bounded apart: `clientVersion>=1.4 contentVersion<3`. A value of an unordered dimension is still written alone (`ios`), since it names its dimension by itself. A condition is stored with its values first, then its bounds, both in the schema's order of dimensions.
- **In the form**, a field that varies shows its base value, plus a list of its overrides that can be expanded.
- **Locale, as built** (2026-12-08): `varies: [locale]` is allowed only on `string` fields of types and traits, not on a struct's fields, and not yet on a singleton's. Since 2026-12-10, any `string` field may have translation columns without it.
- **Override columns, as built** (2026-12-09, revised 2026-12-10):
  - Any field of a type or trait (not a struct's, not yet a singleton's) may have override columns, of any of the schema's dimensions, declared or not. An override column covers the whole field, in one cell, as a whole-column field's value is written.
  - `varies` may name locale (on text) and unordered dimensions. When a schema edit declares one, or gives a declared dimension a new value, each sheet with rows of the type gets the new columns just after the field's, blank; the schema preview says so. A column already there stays; one deleted by hand comes back only when declared afresh. Taking a declaration out leaves its columns, which still work. A type's first rows on a sheet, however they come (created, typed or pasted, made by a wizard, moved from another pack), bring its declared columns with them in the same change; a sheet the type already has rows on keeps its columns as they are.
  - Moving an entity to another pack takes its translations and overrides with it, each to the same column on the sheet there, made if need be.
  - A column's condition is stored and shown in one order (`damage@ios clientVersion>=1.4`, however it was typed). `field@x` is a translation when x is a locale, or when x is a bare word, the field is text and the schema has no dimension but locale.
  - Through the API, `field@condition` is read and set like the field. Setting one adds its column just after the field's, as for translations; null takes it out.
  - On a sheet, a field's column menu adds an override (typed condition) or a translation (a locale the sheet has no column for) beside it, and on a translation or override column, removes it with its values.
  - The Schema page's forms edit dimensions: values, ordered or not and the versions' order, and for locale the base and each locale's fallback. A field's Varies is under More.
  - Validation checks each override as its field, reports `=BLANK()` on a required field, and reports each place two overrides overlap unsettled (`override.overlap`) once, marking both cells.
  - The form lists a field's overrides under it, and adds one from the field's value.
  - Override rows are built too (§15.3, as built there).
  - Not yet: the stale note (§15.4), reading in a context (get and query), and export per variant (§15.7).
- **Each override is validated as the field is.** A blank is no override, so an override that removes a value, such as the last step losing its `next` in 2.0, is written `=BLANK()`: visible and deliberate.
- **Which override wins** when a player matches several (decided 2026-12-09, Q17): the most specific wins. `ios clientVersion≥1.4` beats `ios`, and on an ordered dimension `clientVersion≥1.4` beats `clientVersion≥1.0`. Two overrides that both match some context with neither more specific than the other, such as `ios` and `clientVersion≥1.4` on the same field, are a validation error until an override for the overlap (`ios clientVersion≥1.4`) settles it. There are no priorities to remember: a conflict is made visible and resolved once.
- **Formulas** compute in the base context. An override cell may hold a formula, which is also computed there, so `damage@switch` can be `=damage * 0.8`. Evaluating each formula in every context is out of scope.

### 15.3 Entities that exist in some places

An entity can exist only in some places: some values of an unordered dimension (`ios`, `android`), or a range of an ordered one (`clientVersion>=1.4 clientVersion<2.0`).

**Written in the ID** (decided 2026-12-09). There is no column for it. Each row of an entity is a layer: its plain ID (`s3`) for everywhere, or its ID with a condition (`s3@clientVersion>=1.4`, §15.2).

| type | id | text | next |
|---|---|---|---|
| Step | s1 | Open | s2 |
| Step | s2 | Fill | s3 |
| Step | s3 | Done | |
| Step | s3@clientVersion>=1.4 | | s4 |
| Step | s4@clientVersion>=1.4 | Review | |

From 1.4 on, s3 goes on to s4, a step that exists only from 1.4 on. Before 1.4, s3 is the last step and s4 isn't there.

The rules:
- **One ID, one entity** (decided 2026-12-09, Q15). However many rows an ID has, they are one entity, and a ref to it means that entity. Refs and formulas use the plain ID; a ref written `s3@clientVersion>=1.4` is an error.
- **Where it exists** is where any of its rows' conditions holds. A plain row means everywhere, which is the default. `s4@clientVersion>=1.4` with no plain `s4` row exists only from 1.4 on.
- **A field's value** in a context is the most specific matching row's, among the rows that fill it in; a blank falls through to the next. Rows whose conditions overlap with neither inside the other (`s3@ios` and `s3@clientVersion>=1.4`) are an error until a row for the overlap settles them, as for override columns (§15.2).
- **Narrowing** where an entity exists is editing its rows' conditions: s3 gone in 2.0 is its plain row renamed `s3@clientVersion<2.0`. **Adding** an entity for one context is a row with only a conditioned ID.
- **Each place it exists is validated:** a required field must be filled in from some row, wherever the entity exists.
- **The entity's form and its row** are its least specific row: the one whose condition holds everywhere the others' do, else its first in document order. The form lists the other rows as overrides, and can add one.
- **Renaming** an entity renames its conditioned rows too. Two rows with the same ID and the same condition are a duplicate, as two plain rows are.
- **A typo makes an entity, not an override**: `s33@clientVersion>=1.4` is a new entity that exists from 1.4 on. The grid marks such IDs ("new in clientVersion≥1.4") so it shows, and a required field left blank usually catches it.
- **Through the API**, an entity's JSON has `$where`, where it exists, and its overrides as `field@condition` fields, however the sheet shows them. Setting `$where` rewrites its rows' conditions.
- **The importer** folds rows that repeat an ID under different conditions into one entity's rows.
- **Reference validation by containment.** A ref from A to B is valid if B exists everywhere A exists while the ref holds that value. For an overridden ref, "everywhere" is A's existence narrowed by the override's condition. Lists of values and version ranges make this a cheap containment check. Validation never needs to walk the product of every platform with every version.
- **The rules of §7.2 still apply.** Packs and existence are independent: a ref must reach by pack and be contained by where things exist.
- **Override rows, as built** (2026-12-10):
  - Reading a row splits its ID at the first `@`: the part before is the entity's ID, the rest the row's condition. Every row of an ID, of one type, is that one entity.
  - The main row is the plain one; with none, the row whose condition holds wherever the others' do, else the first active one. `get`, `query`, the form, export, search, counts and rules see the entity once, by its main row. A form opened on an override row is its entity's.
  - Through the API, each field an override row fills in is `field@condition`, as an override column is; an override column on the row itself holds where both conditions do. Setting `field@condition` writes into the override row for that condition if the entity has one, else into an override column. An entity with no plain row has `$where`: where it exists, the conditions of its rows that no other row's holds around.
  - Validation checks an override row's filled cells as the field and skips presence (`=BLANK()` on a required field is an error); a wrong condition is `id.condition`; two rows of one ID for the same place, or of different types, are `id.duplicate`; one override set on two rows (or a row and a column) is `override.twice`; overrides on different rows that overlap unsettled are `override.overlap`, on each row. A ref written with `@` is `ref.condition`.
  - Renaming, deleting or moving an entity to another pack takes its override rows with it.
  - Export writes each entity once, from its main row, without overrides, until export per variant (§15.7). Translators' lists leave override rows out.
  - Setting `$where` (2026-12-10) takes one condition, or null or "" for everywhere: the main row's ID gets it, and each other row's condition is narrowed to fit inside it (`s3@clientVersion>=1.4` under `$where: "<2.0"` becomes `s3@clientVersion>=1.4 clientVersion<2.0`). It's refused where a row would then never hold, or hold wherever the entity does (its values belong on the main row), or two rows would hold in the same place. Several places are several rows, written in the sheet; setting back the list a get gave changes nothing. `create` takes `$where` too, and an `$id` has no `@`. The form has a Where box beside the ID, and the entity page lists each entity once, its override rows' issues with it.
  - Refs by where they hold (2026-12-11): each ref keeps where its value holds, its override row's condition or its override column's (on the row's), and its target must exist there, but for where the referrer's own more specific overrides of the field give it another value. Otherwise it's `ref.where`, naming a place where it's missing (`next: "s4" exists only for clientVersion>=1.4, so it's missing for clientVersion<1.4`). Rows that together cover the place count (`@ios`, `@android` and `@switch` are everywhere). A target with a plain row is everywhere, so most refs cost nothing more. Changing either side's rows checks the other again.
  - The grid's mark (2026-12-11): the ID cell of an entity's main row, where it has no plain row, shows "new in clientVersion≥1.4" (where it exists) at its right, and hovering says it's an entity of its own, not an override. From what validation holds, so it shows once validation has run.
  - Commenting out (2026-12-12): commenting out an entity's main row, by `$active: false`, the form, the entity page or `#` in the grid, comments out its override rows too, as one change. Bringing it back brings them back when they were all commented out, and leaves them as they are when some weren't. Commenting out an override row alone comments out only that override. Rows that one edit comments out or in itself (a paste over several) are left as it writes them.

### 15.4 Overrides that know what they override

When an override is set, it records a hash of the base value at that time. If the base later changes, the override is marked **stale**:
- **A translation** made from text that has since changed gets a warning.
- **A platform or version override** whose base has moved gets a note.
- **An experiment arm's override** whose base has moved under a live experiment gets a warning, since the experiment is no longer measuring what it was set up to measure.

Clearing the mark is an op: you confirm that the override still stands, or you edit it.

**As built for platform and version overrides (2026-12-12).** A stale override is a warning, `override.stale`, like a stale translation (the user's choice over a lighter "note" level).
- **What an override replaces** is the value of its field's next wider override, or else the field's own value. So `damage@ios clientVersion>=1.4` goes stale when `damage@ios` changes, not when `damage` does.
- **The record.** Writing an override (a set, a create, a grid edit) records a hash of that value in its cell's format (`$basis`), as a translation does. One with no record, such as data imported before this, is never stale.
- **Copies keep the record.** Moving or retiring copies cells with their records, so a stale override stays stale.
- **Override rows.** For an override row (§15.3), what it replaces comes from the entity's other rows. A change to any of an entity's rows checks them all again.
- **Clearing it.** `$confirmed: ["damage@ios"]` records the value as it is now, as does editing the override. `get` lists stale ones in `$stale`, and the form has "Confirm it still stands".

### 15.5 Localization

Localization is the `locale` dimension, plus the following:
- **What varies.** A localized field is a `string` field with `varies: [locale]`, or with a translation column on some sheet (2026-12-10). A `list<string>` field can be localized too (2026-12-11), such as a word list: each locale's list is translated whole, as JSON in its cell like the field's own (`words@ja` holds `["…"]`), and reads, writes, falls back and goes stale as a whole. Translator files show it as JSON. The base locale's value is the source text. Translator files and the export cover every localized field, on every sheet.
- **Fallback.** A missing translation falls back through the locale's fallback chain to the base. A missing translation in a locale the project ships is a warning, never an error, so new text can land before it is translated.
- **The planned `lockey` field type (§5.3) is dropped.** A project that keeps its text in one table does so with a type that has a localized `text` field, and points at it with `ref<…>`. The ref validation comes free.
- **Export and import for translators.**
  - For each target locale, the export lists entity, field, source text, the current translation, its stale mark, and the field's description for context. It comes as XLIFF 2.0 for translation tools, or as CSV or a spreadsheet.
  - Import matches by entity, field and the hash of the source text. A translation of source text that has changed since the export is listed, not applied silently.
  - Import goes into a task like any other change, so it is reviewed before it lands.
- **Game export: pre-resolved per locale.** The pack file leaves out localized fields. Each locale gets `<pack>.<locale>.json` in the same `types → id → fields` shape, holding only localized fields with fallbacks already applied. A device loads its pack files plus its one locale's files.
- **Scale.**
  - The 2M-row ceiling (§2) was measured on one locale. In the large project, the one text table is about 770k rows, so 16 locales add about 11.5M cells of text.
  - Translations are constants, so they stay out of the formula engine and out of each task's copy (§12.4). They are stored by locale and read by page when shown or exported.
  - The targets of §12.4 must hold with all locales loaded.
- **As built (2026-12-08).**
  - **Storage.** A translation is a column of the sheet, marked in the sheet's layout as `displayName@fr`: an ordinary cell, which can hold a formula and is edited, diffed, merged and undone as any cell is. A layout pins its translation columns, so a schema edit that rewrites the layout keeps them. Writing a translation that has no column yet adds one at the end of the type's columns.
  - **Stale marks** (§15.4) are kept in the translation cell's format, under `$basis`: a 64-bit hash of the base text it was made from, as 16 hex digits. It only detects change, so it's a fast non-cryptographic hash (two multiply-xor lanes over the text's UTF-16 code units, as cyrb53), not SHA-256, which cost 5 µs a text in JS when a check or a query reads every row; its values are pinned by a test. A row's translations share one format object for the mark. A translation with no basis (typed before marks existed, or imported from rows) is never stale. Clearing a cell's formats keeps its basis, and a format edit can't set it. `$confirmed: ["displayName@fr"]` in a `set` records the current text as the basis. A stale translation is a validation warning, `translation.stale`.
  - **Missing translations are not a warning per entity.** On a large project that would be millions of warnings. The form counts them per field, and the translator export with `--todo` lists them.
  - **Reads.** `get` and `query` show translations as `field@locale` and stale ones in `$stale`. Given a locale, they show the text as its players see it instead, fallbacks applied, with `$locale`.
  - **Translator files.** CSV has the columns `type,id,field,source,translation,state,source_hash,note`. XLIFF 2.0 carries the same in notes (`sapwood-id`, `sapwood-field`, `sapwood-type`, `sapwood-source-hash`). On import, a translation is written only if its source hash matches the base text now, with that text as its basis. A stale translation sent back unchanged is confirmed only if marked done: CSV state `done`, or XLIFF segment state `translated`, `reviewed` or `final`. The import is the patch op `importTranslations`, and a preview reports the same without writing.
  - **Scale, measured (2026-12-08), and kept as columns (decided 2026-12-09).** On a generated 2M-row project whose 800k-row string table has 15 translations a row, each with a stale mark:
    - **Edits, a task's validation and landing** stay in milliseconds.
    - **Validation** takes 22 s instead of 12 s.
    - **A fresh server** takes 66 s to read and validate instead of 26 s, and holds 13.3 GB instead of 7.9 GB.
    - **The snapshot** is 1.9 GB instead of 0.5 GB.
    - **Reading the whole table** (a query, a translator file, the export) is the slowest part, at 10–15 s for a query instead of 1 s. That cost comes from building each entity's JSON, not from where the text is stored.

    A store of its own, read by page as planned above, would save mostly memory: the translations held as constant cells in the head's project, about 1–1.5 GB, plus snapshot read time. Columns match what users expect of a spreadsheet, and that is worth more than the memory. Translations stay ordinary cells, so a formula may read or compute one. Few games will want that, but some localize other data the same way (units, regional prices), and those may.

### 15.6 Experiments

**Decided (2026-12-12), replacing the first proposal.** Experiments change data as variants do, but they aren't variants: they're temporary, they're kept apart from the sheets they change, and they export as deltas, not inside the pack files. An experiment is like a special pack whose contents modify the packs, rather than adding to them.

**What an experiment is.** A project object, as a pack is, made and edited by ops. It's versioned with the branch and lands through tasks like everything else. **No schema edit is involved** in making, changing or ending one. It has:
- a name (an identifier, unique among experiments);
- arms: `control` is the base and holds nothing; the others, one or more, each hold changes;
- a state: **draft** or **live**. Ending one (promote or discard) removes it; history keeps what it was.

**An arm's changes are sheets of its own**, edited in the same grid, form, CLI and MCP as any sheet:
- **A row whose ID the base has modifies that entity**: each cell filled in replaces the field's value, and blank cells change nothing. `=BLANK()` takes a value away.
- **A row with an ID the base doesn't have is a new entity**, existing only in that arm. It belongs to the root pack.
- **A row whose column A is `-` and the type** (`-Weapon`) removes the entity in that arm, as `#Weapon` marks a commented-out row (§6.2). Text, so it shows in diffs and review and survives copy, paste and CSV. The grid strikes such a row through; its right-click menu ("Remove in this arm"), the form's button and `delete` with an arm write it. Only an arm's sheets may have one: elsewhere it's an error.
- **A row may carry a condition** (`w1@ios`, `w1@clientVersion>=1.4`), as an override row does (§15.3): its changes hold only there (Q18, decided 2026-12-12: arms may be scoped by platform and version).
- **It never goes outside the schema.** A typo'd ID is a new entity, so the grid marks new entities ("new in priceTest/cheap"), as it marks entities of their own (§15.3).

**Where it shows in the base.** Experiments don't appear in the sheets they modify. A cell that a draft or live arm changes gets an outline, and an item in its right-click menu, "Open in priceTest / cheap", goes to the arm's row. The form lists each arm's value under the field. The entity page shows which experiments touch an entity.

**Rules.**
- **References.** An arm's new entities are in the root pack, so their refs follow the root's reach (§7.2). A modified entity keeps its own pack's reach. An arm's rows may refer to the base and to that arm's new entities; the base and other arms never refer to them.
- **IDs** of new entities are unique across the base and every other experiment's arms, so promoting never collides. Arms of one experiment may add the same ID: no player gets two of them, and promoting one ends the rest (an archived experiment's kept sides each add back what the winner removed).
- **Validation** checks the base with each arm applied, draft or live, at the cost of what the arm touches: its own rows, and whatever refers to an entity it changes or removes.
- **Overlaps are errors.** Two live experiments that change the same field of the same entity where their conditions can both hold are `experiment.overlap`, an error until there's a good reason to relax it. So a task making one live while another touches the same field can't land.
- **Stale changes.** An arm's change remembers the base value it replaced, as an override does (§15.4), and gets a warning once the base moves under it: the experiment no longer measures what it was set up to measure.

**Ending one.**
- **Promote** writes one arm into the base in one change and removes the experiment: modified fields into the entities' cells (or override columns, for a change with a condition), removals as deletions, and new entities onto root sheets. The new entities are then reviewed for moving to a better pack (§7.4), and a move with one clear destination is applied in the same change.
- **Discard** removes the experiment and its arms.

**Archiving: when an experiment can't end (decided and built 2026-12-12).** Sometimes, through poor planning, an experiment has to keep running after it has shown which side is good: the players on the other side can't be moved. That side then stays as a permanent override, while the good side becomes the real data. **This is remediation for a mistake, not a third way to end an experiment**: promote and discard stay the normal endings, and the surfaces say so, offering archiving as the exception it is, with a confirmation that says what it costs (below).
- **Promote and archive** is one change. It names the good side, which may be any arm **or control**:
  - **An arm wins.** Its changes go into the base, as promote writes them. Every other side, control included, is frozen against the base as it was: for each field the promotion changes, the old base value is copied into that side's rows, so its players see exactly what they saw before. Control can't stay "the base" once the base has moved, so it becomes an arm of its own named `control`. An entity the winner removed is added back in full in each kept side; one the winner added is removed there (`-Item`). The winning arm goes.
  - **Control wins.** The base doesn't change, and every arm is kept as it is.
  - Either way the experiment becomes **archived**. Its name and its kept sides' names don't change, so the live-ops platform's assignment of players to arms keeps working.
  - Tests check what players see: every side's export, before and after, is the same.
- **An archived experiment behaves as a live one** for validation and export. Its errors block landing; it exports each kept side's delta as a live one does, and the manifest marks it `archived: true`.
- **Overlaps.** It counts as live for `experiment.overlap`: a field it changes can't be changed by any other live or archived experiment. That's archiving's real cost, a permanent block on those fields. The overlap error names the archived experiment as the cause, and the confirmation before archiving lists the fields it will block.
- **Stale changes** still warn: a base change under an archived side doesn't reach its players, which is worth knowing.
- **Where it shows.** It leaves the main surfaces: the Experiments page lists it in a collapsed Archived section at the bottom, and the cell menu's sub-menu doesn't offer to change fields in it or remove entities there. But it **keeps the outline** on the base cells it changes and **the form's line** ("In experiments: priceTest / control (archived)"): someone editing such a field must see that part of the players won't get the change. The menu can still open its rows.
- **Ending it later** is as for any experiment: promote one of its sides, or discard it.
- **Not a variant.** A `cohort` dimension (`price@legacy`) could hold the same data, but it needs a schema edit, multiplies the variants exported, and loses the link to the live-ops platform's assignment.
- **As built.** `archiveExperiment` (patch, API), with `previewArchive` for the confirmation: the kept sides and what each changes, entities moved to packs, and `blocks`, the fields it blocks. CLI `sapwood experiments archive <name> <good-side>` prints that and needs `--yes`; MCP has the patch and `archive_preview`, and asks the agent to show the preview first. The web offers it as "Archive…" on a live experiment only (a draft reached no players), in a panel that says to end it instead, picks the good side, and shows the preview before "Archive it". An archived experiment can't go back to live or draft, only be promoted or discarded; its arms can't be added or removed from the page. A side's own change keeps over the new base where it has the key's exact condition; a less specific one doesn't cover the key, since the base's override won over it there. Frozen values are what players got, a formula's value rather than the formula. The test exports nothing to compare: it reads every entity as each side's players get it, before and after.
- **A fix found on the way.** An arm row's fields read the base's override rows for the ID as its own, so promoting rewrote the base's overrides with their own values, and archiving would have copied them into every kept side. An arm row's fields are now its own cells only. Promote and archive are stamped as a set is, so overrides written with their field aren't stale.

**Export.** Only live experiments export, each arm as one delta file, `experiments/<experiment>/<arm>.json`, outside the pack layout:
- changed fields and new entities by type and ID, whatever their packs, plus `$removed` IDs;
- **all locales in the one file**: a changed localized field carries each locale's text, fallbacks applied;
- with dimensions other than locale, one delta per arm per variant, named by content hash as pack files are (§15.7); most arms don't vary, so they come to one file;
- the manifest lists live experiments, their arms and their files.

The game applies a delta on top of the packs it loaded. Joining the deltas of every arm a player is in into one file is delivery's job (a server, or a later bundle export), since which arms a player gets is the live-ops platform's choice.

**Who.** Editors may do everything with experiments: make them, edit arms, make them live, promote and discard. Product managers are expected to set them up through MCP, and release managers to review them, make them live and end them.

**Surfaces** (§15.10): an **Experiments page** in the top bar lists each experiment with its state, arms, number of changes and any overlaps or stale changes, and opens an arm's sheets; Make live, Promote and Discard are there. The CLI has `sapwood experiment list|create|arm|live|draft|promote|discard`, and `set`, `create` and `delete` take `--arm priceTest/cheap` to write into an arm. MCP has an `experiments` tool to read them and patch ops for the rest, with `arm` on `set`, `create` and `delete`.

**As built (2026-12-12).**
- **Storage.** The document has `experiments` (DOC_VERSION 3): each with an ID, name, state and arms (ID, name). Ops `createExperiment`, `setExperiment` and `removeExperiment`, refused while an arm being removed still has sheets. An arm's sheets have kind `arm` and the arm's ID as their pack: the workbook mirrors each arm as a hidden pack under root, so an arm's formulas see its own sheets and root's, and nothing else sees an arm's. Arm sheets are left out of the pack tree, `projectPacks()` and the base's validation index; they have layouts as data sheets do. An arm's sheet is named after the base sheet of the entity it first changes (or the type, for a new entity), with that sheet's layout.
- **Reading.** `-Weapon` reads as a removal (`removed` on the entity); outside an arm's sheets it's `row.removed`, an error; a singleton row on one is `arm.singleton`.
- **Validation** checks each arm, draft or live, over the base: a change as its entity's fields in its pack (blank cells change nothing; `=BLANK()` on a required field is an error); a new entity in full, in the root pack; `id.duplicate` for a new ID the base or another arm has; `arm.removed-missing`, `arm.removed-where` (a removal with a condition) and `arm.removed-referred` (the base refers to it); `ref.removed` for a ref to what the arm removes; `experiment.overlap` between live experiments; `arm.stale`, a warning, for a change whose base value has moved. It reads every arm in full rather than only what an arm touches.
- **API and patches.** `experiments()`; `createExperiment`, `setExperiment` (state, name, arms: new names added, missing ones removed with their sheets), `promoteArm` (refused while the arm's sheets have errors), `discardExperiment`; `set`, `create` and `delete` with `arm` (`setInArm`, `createInArm`, `removeInArm`); `getInArm` (`$arm`, `$changed`, or `$new` for an entity the arm adds); `copyToArm`, which starts a change with the base's value; `$confirmed` in a set with `arm` for stale changes; `armMarks(sheet)` for the grid. The HTTP routes are `experiments`, `entities/:id?arm=` and `sheets/:sheet/arm-marks`; patches go through the task's patch route.
- **Export.** `experiments/<experiment>/<arm>.json` holds `experiment`, `arm`, `types` (changed fields; a new entity's fields in full, defaults applied; `null` for one `=BLANK()` takes away), `removed` (IDs by type) and, with locales, `locales` (each locale's text for the localized fields it changes or adds, fallbacks applied). With dimensions, a delta per variant (rows whose condition holds there; narrower ones win), named by hash and listed in each variant's manifest; without, listed in `manifest.json` under `experiments`.
- **CLI:** `sapwood experiments [--json]`, `experiments new <name> <arm>…`, `live`, `draft`, `arms <name> <arm>…`, `promote <experiment/arm>`, `discard`, and `--arm` on `get`, `set`, `create` and `delete`. **MCP:** the `experiments` tool, `arm` on `get`, and the patches above.
- **Web:** the Experiments tab (make one, add and remove arms, make live, end, archive, open an arm's sheets). **End…** is how an experiment ends: a panel asks which side every player gets from now on, an arm (promote) or control (discard), and "End it" does that; there are no Promote or Discard buttons apart from it. **Back to draft** is offered only while going live isn't landed (the server gives each experiment's `landed` state, its state on the branch), and asks first: once players may have the arms, ending is how it stops. The CLI and patches don't check this; in a base sheet a changed cell's solid purple outline (faint while only drafts change it), a removed entity's ID struck through, and a tooltip naming the arms. The cell menu has an **Experiments sub-menu** (the user's choice over items in the menu itself), each experiment's arms under its name: "cheap: open price" (or the entity's row), "cheap: change price" (`copyToArm`, then the arm's row), "cheap: remove "shield"", and for a removal "open it" and "bring "shield" back" (`restoreInArm`). An arm's sheet is tagged with its arm and links to the page; its `-Item` rows are struck through, an ID the base doesn't have is tagged "new in this arm", and a row's menu has "Go to "shield" in the base" and "Remove "shield" in this arm" (or "Bring … back", or "Delete …, new in this arm"); moving to a pack, New, and wizards aren't offered there.
- **The form** (sheet panel and entity page) says which arms have a row for the entity ("In experiments: priceTest / cheap", "… removes it"), each opening the arm's row, and lists each arm's value under the field ("In experiments: 1"), edited into the arm, × taking the change back, with "Confirm it still stands" for a stale one.
- **Promote** moves each new entity used only from below root down to the pack its users share (§7.4's suggestion, one destination each), in the same change; one used by nothing stays in root. The API returns them as `moved`.
- **Cost.** Validation checks every arm each time, reading only arms' rows and looking the base up in its index: with a 2,000-change arm over 50k rows, validating after an edit takes 13–25 ms. Experiment ops don't make the base be read again.
- **New entities** in an arm go on the arm's sheet that already has their type, else one named after it.

### 15.7 Exporting platform and version

**Decided (2026-12-07): pre-resolved, as for locale.** Each pack exports one file per unique variant.

- **A variant** is one value of each dimension other than locale, such as `ios 1.4`. The variants are every combination of the values that are still shipped: active or deprecated, but not retired (§15.8).
- **For each variant**, the pack's file holds what a client of that variant sees:
  - fields with their overrides already applied;
  - only the entities that exist there.
- **Files are named by content hash.** A pack that resolves the same for several variants is one file, and only packs that really differ are stored and sent more than once. The large project's delivery already works this way: each page variant is a file named by its hash.
- **Each variant has a manifest** naming its file for each pack. A deprecated variant is marked as such in its manifest.
- **Locale is not part of a variant.** Translated text goes in locale files of its own (§15.5), next to the variant's data files. A client on `ios 1.4` playing in French loads two files per pack, both named in its manifest:
  - **the pack's file for `ios 1.4`:** every field except translated text, with platform and version overrides applied;
  - **the pack's `fr` file for `ios 1.4`:** only the translated strings, keyed by entity and field, with fallback already applied (`fr-CA` → `fr` → base).

  If locale were a dimension of the variant, every data file would be repeated once per locale, and the copies would differ only in their text. Kept apart, the numbers and refs are stored once per platform × version, only the text is multiplied by locale, and a translation change never changes a data file's hash.
- **Locale files are resolved per variant too,** because a string exists only where its entity does: an entity that exists only on iOS has no strings in the Android locale files. Most variants come out the same, and hashing turns those into one shared file. In practice a pack has about one locale file per language, plus a few where platform or version changes what exists.
- **The number of files** is what the variants page shows (§15.8): for each pack, how many distinct files it resolves to. Experiments are overlays (§15.6), so they don't multiply anything. What's left to multiply is platform × version, which is small, and hashing removes most of the duplicates. The files come to about packs × distinct platform-version files, plus packs × locales, not a product of all three.

**As built (2026-12-12).**

- **Values are exhaustive** (decided 2026-12-12): a player has one listed value of every dimension, so the variants are every combination of them, in the schema's order of dimensions (`ios+1.4`). A yes/no audience lists both sides (`tutorial: [tutorialPending, tutorialDone]`). A dimension of one value, ordered or not, is a schema error: every player would have it, so its overrides would hold everywhere. Retiring values (§15.8) leaves two, or the dimension has to go. Every value still listed ships, deprecated ones too; retired ones are no longer listed.
- **Only with dimensions other than locale.** A project with none exports as before: `<pack>.json`, its locale files, and `manifest.json` listing the packs.
- **Files.** Each pack's file and locale files for a variant are written under `packs/`, named by the first 16 hex digits of their SHA-256 (`packs/root.3fa2c1d09b7e4a55.json`, `packs/root.fr.….json`), so variants that see a pack the same share its file. `variants/<variant>.json` names a variant's files, in the shape the old manifest's `packs` had, with `variant` giving its values. `manifest.json` lists the `dimensions` and the `variants`, each with its manifest's path and hash, and no packs.
- **What's resolved.** An entity exists in a variant where any of its rows' conditions holds. Each field's value is its most specific layer that holds there: a row's cell (holding where the row's condition does) or an override column (where both the row's and the column's do), else the field's default. Where two hold with neither inside the other, which validation reports, the first is used. Localized text comes from the entity's main row and is the same wherever the entity exists, so an override of a localized field's text isn't exported yet. Formulas, refs and singletons are as computed in the base context (§15.2).
- **Cost.** Entities without override rows or override columns are built once and shared; only the others are worked out per variant, and a pack's files are built once for each set of variants whose entities in it agree. Export plugins run on each distinct file once for each set of ancestor files it's seen with, and aren't told the variant: a file's transform depends only on its content and ancestors.

### 15.8 The variants page

Old client versions can be dropped soon after players move off them, if retiring one is easy and safe. A page of its own, **Variants**, next to Schema, manages which values of each dimension are still valid. Everyone can read it. Changing it needs the Developer role, as a schema change does.

**What it shows**, for each dimension and each of its values:
- **its state:** active, deprecated or retired;
- **what depends on it:**
  - the overrides that name it;
  - the entities that exist only there;
  - for `locale`, how complete its translations are;
- **the variants it is part of**, and how many distinct files each pack resolves to.

`clientVersion` is shown as a timeline, with the oldest version still shipped marked.

**Values move through three states:**
- **Active:** exported and edited as normal.
- **Deprecated:** still exported, because old clients still load it. It is shown greyed out. Adding an override that applies only to deprecated values gets a warning. A deprecated value may have a "retire after" date: the page lists the values past their date, as a reminder. Sapwood never retires anything by itself.
- **Retired:** gone from the data and the export. Retiring is one change with a preview first, made in a task and landed like any other, so it is reviewed. History keeps everything it removed, so reverting the commit brings it all back.

**What retiring does:**
- **An unordered value**, such as the platform `switch`:
  - the overrides that name it are removed;
  - the value comes off the lists of where entities exist;
  - entities that existed only there are deleted. Anything that refers to them existed only there too, by containment (§15.3), so it goes with them. The preview lists all of it.
- **Old client versions.** Retiring every version below 1.4 makes 1.4 the oldest. The data gets simpler as it does:
  - a "from 1.4 on" override covers every version still shipped, so it becomes the base value, and the old base value goes;
  - an override from an earlier version on stops being needed;
  - entities that existed only before 1.4 are deleted;
  - ranges that started before 1.4 lose their lower bound.
- **A locale:** its translations are removed.
- **Formulas** that read anything removed show `#REF!`. The preview lists them first, as moving entities does (§7.4).

**Adding a value** happens on the same page. A new client version goes at the end of the timeline. Overrides "from" earlier versions already cover it, so nothing is copied. A new platform or locale starts with no overrides: it sees the base values, or its locale's fallback chain.

**As built (2026-12-12).** States live in the schema, on the dimension: `deprecated: { "1.0": { retireAfter: "2027-03-01" }, android: {} }` and `retired: ["0.9"]`, the retired values taken off `values`. A condition naming a retired value is an error that says so. Overrides and rows that hold only for deprecated values get a `variant.deprecated` warning. Every manifest marks a deprecated value's dimension (`deprecated: [...]`) and the variants that include one (`deprecated: true`).
- **The page** is the Variants tab, shown once the schema has dimensions. Each value shows its overrides, the entities that exist only there, and a locale's translations done, stale and missing. A client version shows on a timeline. Values past their retire-after date are listed at the top.
- **Adding and deprecating** are schema changes. The server makes them, so they need the Developer role on every surface.
- **Retiring** is one change.
  - Override columns that hold only there go, and so do rows. An entity with no rows left is deleted.
  - For the oldest client version, a bound from the next version on is dropped: `ios clientVersion>=1.4` becomes `ios`. An override that then holds everywhere is folded into the base column. Where the rewritten condition matches another column or row, the rewritten one's values win where it has them.
  - Client versions retire oldest first.
  - A dimension other than locale keeps two values: past that, remove it from the schema.
  - The base locale can't be retired. A locale's fallbacks skip a retired one.
  - The preview lists all of this, with the formulas left reading `#REF!` and the other issues it adds.

### 15.9 Importing the large project's variants

How its variant maps map onto this design:

| Its concept | Sapwood |
|---|---|
| A locale map and the per-locale text column | The `locale` dimension and localized fields |
| An app or platform filter | The `platform` dimension, with field overrides or where an entity exists |
| A client version minimum and maximum | The `clientVersion` dimension: version overrides, and ranges for where an entity exists |
| Other player filters | Audience dimensions |
| A row limited to some maps | Where the entity exists |
| A column overriding a field in some maps | A field override with that condition |
| Experiment columns and rows | Experiment arms |
| Map priority | Specificity. Where the priorities settle an overlap that specificity doesn't, the importer adds the override for the overlap and reports it |

### 15.10 Web, CLI and MCP alike

Variants are run from all three, as everything else in Sapwood is. Each action is a patch op or a read in the backend. The web page, the CLI and the MCP tools are three ways of calling the same ops, so they can't drift apart, and a change made from any of them lands in the user's task and is reviewed the same way.

| What | Web | CLI | MCP |
|---|---|---|---|
| See dimensions, values, their states and what depends on each | The variants page | `sapwood variants` (`--json` for scripts) | `variants` tool |
| Add a value, deprecate it, set or clear its "retire after" date | The variants page | `sapwood variants add`, `deprecate`, `undeprecate` | patch ops `addVariantValue`, `setVariantState` |
| Preview retiring a value | The retire dialog | `sapwood variants retire <dim> <value> --preview` | `variants_preview` tool |
| Retire a value | The retire dialog | `sapwood variants retire <dim> <value>` | patch op `retireVariantValue` |
| Set or clear an override | The form's override columns | `sapwood set <type> <id> damage@ios=12` | patch op `set` with the field written `damage@ios` |
| Make an entity exist only in some places | Its ID in the sheet (`s4@clientVersion>=1.4`), or the form | `sapwood set <type> <id> '$where=clientVersion>=1.4'` | patch op `set` on `$where` |
| Read data as one variant sees it | A variant picker in the toolbar (not planned for now, 2026-12-12) | `get` and `query` with `--variant ios,1.4,fr` | `get` and `query` with `variant` |
| List stale overrides and missing translations | Validation, and the page's completeness counts | `sapwood validate` | `validate` |
| Export translations, and import them back | Buttons on the variants page (built so far: on the home page) | `sapwood translations export\|import` | patch op `importTranslations` for a file's text; export, none: these are files for translators |
| Export | The export button | `sapwood export`, now per variant | none, as today |
| Experiments: create, edit arms, make live, promote, discard | The Experiments page | `sapwood experiment …`, `--arm` on `set`, `create`, `delete` | `experiments` tool, patch ops, `arm` on `set`, `create`, `delete` |

Retiring takes a Developer's token on every surface, as on the page. The `--preview` output and the `variants_preview` tool return what the dialog shows: overrides folded into the base, entities deleted, and formulas that would read `#REF!`. An agent can show it to the user before retiring anything.

**Reading as a variant, as built (2026-12-12).** `get` and `query` take a `variant` (API and MCP `variant`, CLI `--variant`, HTTP `?variant=`): a value of every dimension other than locale, separated by commas, spaces or `+` (`ios,1.4`, the export's `ios+1.4`), and optionally a locale (`ios,1.4,fr`, the same as giving `locale`). An ordered dimension's value that another's shares is named, `contentVersion=2`; any value may be. The entity is as that variant's export has it (§15.7): a field the main row's own cell gives stays as stored, its `$formula` too; one an override gives is that value; one nothing gives there is left out. Override keys and `$where` are dropped, `$variant` gives the values, `get` of an entity that doesn't exist there is `not-found` saying where it does, and `query` leaves it out, its `where` filters seeing the variant's values. The web's variant picker isn't planned for now.

### 15.11 Order of work

1. **Dimensions, with locale first:**
   - the schema;
   - storage, sized for every locale at 2M rows;
   - override columns and the form;
   - validation and stale marks;
   - export per locale;
   - translator export and import.
2. **Platform and clientVersion:**
   - breakpoints on ordered dimensions;
   - where an entity exists;
   - containment validation;
   - export per unique variant;
   - the variants page, with deprecation and retiring.
3. **Export plugins** (§10.4), transforms first: the large project needs arrays.
4. **Experiments.**
5. **The large project's importer**, done on the converter's side.

Each step ships its CLI commands and MCP tools with its web UI (§15.10), not after it.

New storage is a database migration: version 7.
