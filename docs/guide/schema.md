# The schema

The schema says what kinds of things the game has and what each may hold. It's YAML, with
six sections, all optional: `types`, `traits`, `structs`, `unions`, `enums`, `rules`, plus
`wizards`, `dimensions` and the project's `settings`. Developers change it, in the web app's Schema page (forms, or the YAML itself) or
with `sapwood schema apply`; everyone else reads it.

```yaml
enums:
  DamageType: { members: [kinetic, energy, fire] }

types:
  Texture:
    fields:
      filename:   { type: string, required: true }
      isPixelArt: { type: bool, default: false }
  Weapon:
    description: Anything the player fires
    fields:
      projectiles: { type: "list<ref<Projectile>>", minItems: 1 }
      cooldown:    { type: float, min: 0 }
      damageType:  { type: "enum<DamageType>", default: kinetic }
```

Names are letters, digits and `_`, and can't contain `.`. Anything can have a `description`,
shown in the web app's forms and headers.

## Types and IDs

A **type** is a kind of entity: `Weapon`, `Enemy`, `Level`. Every entity has an **ID**,
unique across the whole project (all types, all packs, regardless of case), and matched exactly,
case and all. A project can let types share IDs instead (see
[Where IDs must be unique](#where-ids-must-be-unique)).
A game reads entities as `id → fields` maps, so there's no rebuilding of lookups at load.

An ID can be any text without `@` (which starts where an entity exists, as in `sword@ios`) and
without spaces at its ends: `glow-2`, `1h_reward` and `token+female` are all fine. A type
that wants tidier IDs says so with `idPattern`, a regular expression or `identifier` (a letter
or `_`, then letters, digits or `_`):

```yaml
types:
  Enemy:
    idPattern: identifier
    fields: { hp: int }
```

To ask it of every type, put it in the project's settings; a type's own `idPattern` replaces
it, and `idPattern: any` lets a type's IDs be anything again:

```yaml
settings:
  idPattern: identifier
types:
  LocalizedText:
    idPattern: any        # keys the game looks up as they are
    fields: { text: string }
```

### Where IDs must be unique

By default, among every entity of every type. Where a game keeps each type's entities in a
map of their own, IDs need only be unique within each type, and an `Item` and a `Spell` can both
be `fire`:

```yaml
settings:
  idScope: type           # IDs unique within each type
types:
  Achievement:
    idScope: universal    # but these are unique among every entity
    fields: { points: int }
traits:
  Named:
    idScope: trait        # no two Named entities share an ID, whatever their types
    fields: { title: string }
```

A type's own `idScope` (`type` or `universal`) replaces the settings', so a single type can opt
into `idScope: type` too. A universal type's IDs can't be shared with any entity at all.

When types share an ID, Sapwood works out which entity is meant where it can, and asks where it
can't:

- A ref finds the entity of a type it may point at: `ref<Item>` to `fire` is the Item. A
  `ref<any>`, or a ref to a trait both types have, is an error (`ref.ambiguous`) until one of
  them is renamed, or the trait says `idScope: trait`.
- In formulas, `ENTITY("fire", "Item")` says which; `ENTITY("fire")` alone is `#REF!` when two
  types have it.
- The API, CLI and MCP take a type where an ID alone is ambiguous: `get fire --type Item`,
  `move fire --to dlc --type Spell`, `"type": "Item"` in a patch, or `{ "id": "fire", "type":
  "Item" }` for an entity in a list or as `after`.

### Array tables: automatic IDs

Some tables are lists, not things with names: the steps of a tutorial, a playlist's entries.
Say `ids: auto`, and their rows need no IDs: leave column B blank, and the grid shows it as
*auto*. Sapwood gives each row a hidden ID that stays with it as rows move, nothing can refer
to one, and the export writes the type as an array in sheet order (see the export guide).

```yaml
types:
  TutorialStep:
    ids: auto
    fields: { text: string, waitFor: string }
```

An array's rows belong together, so **they must all be on one sheet**; rows on a second sheet
are an error. If an array really must be split, say so: `split: sheets` lets it be on several
sheets of one pack, and `split: packs` on any sheets. A split array is read in sheet order,
then row order.

## Fields

Each field has a `type`, and may have constraints:

| Type | Typed as | Exported as | Constraints |
|---|---|---|---|
| `string` | Text | A string | `minLength`, `maxLength`, `pattern`, `nonEmpty` |
| `int` | `12`, `-3` (or a formula giving a whole number) | A number | `min`, `max` |
| `float` | A number | A number | `min`, `max`, `finite` (true unless said otherwise) |
| `bool` | `TRUE`/`FALSE`, `1`/`0`, `yes`/`no` | `true`/`false` | |
| `enum<E>` | A member's name | The name | Must be a member |
| `ref<T>` | An entity's ID | `{ "type": "T", "id": "…" }` | The entity exists, isn't commented out, is of an allowed type, and is within reach (below) |
| `datetime` | `2026-11-14 18:00` (UTC unless an offset is given), or ISO 8601 | `"2026-11-14T18:00:00Z"` | `min`, `max`, written the same way |
| `duration` | `1d 2h 30m`, `90s`, `PT1H30M` | Seconds, as a number | `min`, `max`, written the same way (`min: 1h`) |
| `list<T>` | `a, b, c` or JSON `["a","b"]` in one cell, or spread over columns | An array | `minItems`, `maxItems`, `unique` |
| `struct<S>` | JSON, a form, or a column per field | An object | Each field's own |
| `union<U>` | JSON, or a form: pick the variant, then fill it | An object naming its variant | The variant's fields' |
| `json` | JSON | As typed | `jsonSchema`: a JSON Schema the value must meet |

- **`ref`** can name several types (`ref<Sword|Bow>`), a trait (`ref<Visual>`: any type that
  has it), or `ref<any>`. In cells and on the command line you type just the ID.
- **`pattern`** is a regular expression, or `identifier`: a letter or `_`, then letters,
  digits or `_`.
- **Time is UTC** everywhere: storing, showing and exporting.
- **`jsonSchema`** understands `type`, `enum`, `const`, `properties`, `required`,
  `additionalProperties`, `items`, `minItems`, `maxItems`, `uniqueItems`, `minimum`,
  `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `minLength`, `maxLength`, `pattern` and
  `anyOf`. Other keywords are ignored, so a schema using them checks less than it says.

**Blank fields.** A field is optional unless it says otherwise: a blank one is left out of
the export. `required: true` makes a blank an error; `default: <value>` exports that value
for a blank.

## Enums

```yaml
enums:
  Rarity:
    members: [common, rare, epic]
```

Members export as their names. Renaming a member in the schema rewrites every cell holding
it.

## Traits: fields shared by several types

```yaml
traits:
  Visual:
    fields:
      sprite: { type: "ref<Sprite>", required: true }
      script: { type: string }
  Collidable:
    traits: [Visual]                      # a trait can include traits
    fields:
      collider: { type: "ref<CollisionShape>", required: true }

types:
  Enemy:      { traits: [Collidable], fields: { health: { type: int } } }
  PlayerShip: { traits: [Visual],     fields: { speed:  { type: float } } }
```

A trait's fields are the type's own: on sheets, in forms and in the export, with no nesting.
They come before the type's fields. `ref<Visual>` accepts an `Enemy` or a `PlayerShip`, and a
rule written for a trait runs for every type that has it. A field name used twice in a type
(its own and a trait's) is a schema error.

## Structs and unions: values with a shape

A **struct** is a named group of fields with no ID: a cost, a size, a box. It lives inside one
field of one entity.

A **union** is a choice between structs. Its export names the variant in a field called
`kind`, or the name `discriminator` gives.

```yaml
structs:
  Vec2:   { fields: { x: { type: float, default: 0 }, y: { type: float, default: 0 } } }
  Box:    { fields: { size: { type: "struct<Vec2>", required: true }, rotation: { type: float, default: 0 } } }
  Circle: { fields: { radius: { type: float, min: 0 } } }

unions:
  Shape: { variants: [Box, Circle] }

types:
  CollisionShape:
    fields:
      shapes: { type: "list<union<Shape>>", minItems: 1 }
```

exports as `"shapes": [{ "kind": "Box", "size": { "x": 5, "y": 40 }, "rotation": 0 }]`.

Structs can hold structs, unions and lists of them, and a union's variant can hold the union
again, for trees of conditions:

```yaml
unions:
  Condition: { variants: [HasItem, LevelAtLeast, AllOf, Not] }
structs:
  AllOf: { fields: { conditions: { type: "list<union<Condition>>" } } }
  Not:   { fields: { condition: { type: "union<Condition>" } } }
```

On a sheet, a struct or union is one cell showing a summary (`Box size (5, 40)`), opened in a
form beside the sheet; a simple struct can instead have a column per field. See
[Sheets](sheets.md#structs-and-lists-on-a-sheet).

## Singletons: one of a kind

```yaml
types:
  GameConfig:
    singleton: true
    pack: root            # where its rows live (the default)
    fields:
      maxLives:       { type: int, min: 1, default: 3 }
      startingWeapon: { type: "ref<Weapon>" }
```

A singleton has no ID and at most one instance: game settings, tuning constants. Its fields
are entered one per row (see [Sheets](sheets.md#singletons)). It exports under `singletons`
in its pack's file, and `ref` can't point at it. On the command line its type name stands in
for an ID: `sapwood get GameConfig`, `sapwood set GameConfig maxLives=5`.

## References across packs

A `ref` may point at entities in its own pack or the packs above it, never in a sibling
pack (an expansion can use the base game's things; the base game can't depend on an
expansion). One exception, for a table of contents kept in a parent pack:

```yaml
EventIndex:
  fields:
    events: { type: "list<ref<EventDef>>", reach: descendants }
```

[Sheets](sheets.md#packs) has more on packs.

## Rules

Constraints check one field. **Rules** check anything else, written as formulas:

```yaml
rules:
  - type: Weapon                       # runs once for each Weapon
    severity: warning                  # error stops export and landing; warning doesn't
    expr: =cooldown >= 0.05            # must come out TRUE
    message: Cooldown under 50ms is probably a typo

  - type: Visual                       # a trait: runs for every type that has it
    severity: warning
    expr: =OR(script = "", RIGHT(script, 4) = ".lua")
    message: Scripts are Lua files

  - type: LootTable
    severity: error
    expr: =ABS(SUM(REFS(entries, "weight")) - 1) < 0.0001
    message: Entry weights must sum to 1

  - severity: error                    # no type: runs once for the whole project
    expr: =COUNTA(ENTITIES("Boss")) <= 10
    message: At most ten bosses
```

A rule's `type` can be a type or a trait. In a rule for one, the entity's fields are names you can use (`cooldown`, not a
cell). `REFS(field, "other")` follows a `ref` or list of refs and gives the `other` field of
each; `ENTITIES("Type")` gives every ID of a type, and `ENTITIES("Type", "field")` that
field's values; `ENTITY(id).field` reads one entity. Rules see every pack. The Schema page
shows, as you type a rule, how many entities it checks and which it flags.

## Wizards

A wizard makes several things at once from a short form: a new expansion pack with its
sheets, an enemy with its sprite and texture, a weapon with its projectile. Developers write
them in the schema; Editors run them (from the Entities tab, a sheet's right-click menu, or
`sapwood wizard run`).

```yaml
wizards:
  NewEnemy:
    title: An enemy with its art
    params:
      enemy: { type: string, required: true, pattern: identifier }
      size:  { type: int, default: 48 }
    sheet: { name: Enemies, create: true }   # create: make the sheets it names if missing
    rows:
      - type: Texture
        id: "tex_{enemy}"
        sheet: Art
        fields: { filename: "{enemy}.png", isPixelArt: true }
      - type: Sprite
        id: "spr_{enemy}"
        sheet: Art
        fields: { texture: "tex_{enemy}", width: "{size}", height: "{size}" }
      - type: Enemy
        id: "{enemy}"
        fields: { sprite: "spr_{enemy}", health: "=10*{size}" }
```

`{param}` puts a parameter in; a value starting with `=` is a formula. Wizards can also make
packs and sheets first (`steps`), repeat a row for each item of a list (`forEach`), skip rows
(`when:`), and place rows at the end of a sheet, after their last run, or at a row picked in
the sheet. Everything a run makes is one change, refused as a whole (saying why) if, say, an
ID it would make exists. `sapwood wizard run <name> … --dry-run` shows what it would make.
The full syntax is the wizard guide the MCP server gives an assistant
([packages/mcp/src/mcp.ts](../../packages/mcp/src/mcp.ts), `WIZARD_GUIDE`), and the KRBSG
sample's `NewDLC` wizard is a worked example
([packages/core/fixtures/krbsg/schema.yaml](../../packages/core/fixtures/krbsg/schema.yaml)).

## Changing the schema

```bash
sapwood schema get > schema.yaml     # edit it, then:
sapwood schema apply schema.yaml
```

The YAML Sapwood gives back has an `id` on every type, field and definition (`id: f9`).
Keep them: they're how Sapwood tells a rename from a removal and an addition. A name changed
under the same `id` is a rename, and the data follows:

| Change | What happens |
|---|---|
| Rename a type, field, enum member, struct or union | Cells, layouts and the schema's own mentions are rewritten. Formulas and rule expressions aren't: Sapwood lists the ones that mention the old name. |
| Add a field | Existing entities are blank there: a `required` field means errors until filled. Other columns don't move. |
| Change a field's type | Cells are read again under the new type; what doesn't fit becomes validation errors to fix. |
| Remove a field | Its cells become scratch, never deleted. Refused without `--force` when they hold data, listing them. |
| Remove a type | Its rows become errors (an unknown type) until deleted or commented out. |
| Reorder | Fields and definitions take the new order; sheets keep each field in its column. |

New items need no `id`: one is given when applied. The Schema page in the web app does the
same with forms, and shows what applying would do before you apply it. A schema change goes
into your task like any other change, and lands with it.
