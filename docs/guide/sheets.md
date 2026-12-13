# Sheets and formulas

Sapwood's data lives in sheets: real spreadsheets, with formulas, formatting, copy and paste
(to and from Excel and Google Sheets), fill, and inserting, moving and deleting rows and
columns. The sheets are what's stored; entities are read from them. Editing an entity
anywhere else (a form, the command line, an assistant) writes to its cells.

## How rows become entities

Column A says what a row is, and column B holds the ID:

| | A | B | C | D |
|---|---|---|---|---|
| 1 | `# Weapon` | `id` | `projectiles` | `cooldown` |
| 2 | `Weapon` | `Blaster` | `BlasterBolt` | `0.5` |
| 3 | `#Weapon` | `OldBlaster` | `BlasterBolt` | `0.6` |
| 4 | | *a note, or working* | `=D2*3` | |
| 5 | `Projectile` | `BlasterBolt` | `900` | `2` |

| Column A | The row is |
|---|---|
| A type's name (`Weapon`) | An entity of that type. |
| `#` and a type's name, no space (`#Weapon`) | An entity **commented out**: it keeps its data, and formulas still read it, but it isn't exported or checked, and refs to it are errors. |
| `#` and anything else, or `# ` with a space | A comment. Row 1 is a header for people. |
| Empty | Scratch: notes, working, anything. |
| Any other text | An error, so a typo like `Weapn` can't quietly drop a row. |

Rows of different types can sit on one sheet, in any order (row 5). The header above the
grid shows the field names of the type of the row you're on, so a sheet needs no header rows.

Columns C onward hold the fields, in the schema's order unless the sheet's **layout** for the
type says otherwise. Cells past a type's last field are scratch. Scratch is kept and
versioned like everything else, and never exported. A whole sheet can be scratch too
(`sheet create --scratch`, or New scratch sheet in a pack's menu): working space other
formulas can read.

In the web app, a cell or a whole row shows its validation issue: a dashed red outline for an
error, amber for a warning, with the message on hover. The Issues panel lists them all.

## Structs and lists on a sheet

How a struct or a list sits on a sheet is the sheet's choice, not the schema's, and can be
changed per sheet from the right-click menu of the field's column:

- **A list in one cell,** held as JSON: `["BlasterBolt", "PlasmaBolt"]`. In the web app you can
  type `BlasterBolt, PlasmaBolt` and it's written as JSON for you; a project file or a paste
  needs the JSON.
- **A list spread over columns:** `projectiles[0]`, `projectiles[1]`, … one value per column,
  for short lists of plain values. Blanks at the end are dropped; a blank between values is an
  error.
- **A struct, union or `json` field in one cell:** the cell shows a summary
  (`Box size (5, 40); Circle radius 3`) and opens in a form beside the sheet. The formula bar
  shows and takes the JSON.
- **A simple struct split into a column per field** (`price.currency`, `price.amount`):
  ordinary cells, so formulas, fill and paste work on each part.

## Singletons

A singleton's fields go one per row: the field in column A, the value in column B, notes to
the right. Either in a block under a header row:

| | A | B | C |
|---|---|---|---|
| 1 | `GameConfig` | | |
| 2 | `.maxLives` | `3` | *lives at the start of a run* |
| 3 | `.startingWeapon` | `Blaster` | |
| 4 | `.reviveCost.amount` | `=B2*10` | |

or as single rows anywhere in the singleton's pack: `GameConfig.maxLives | 3`. A block runs
until the next entity row or header; blank and comment rows don't end it. Each field may be
given once in the branch. `#.maxLives` comments one field out; `#GameConfig` the whole block.
Struct fields split into dotted rows (`.reviveCost.amount`).

## Packs

Packs group sheets, and each pack exports as its own file. They form a tree under `root`:
an expansion, an event or a level can be a pack below the base game.

- **What a pack can see:** entities and formulas in a pack may refer to its own pack and the
  packs above it, never to a sibling or below (a schema field with `reach: descendants` is the
  one exception). So the base game never depends on an expansion, and two expansions never
  depend on each other.
- **In the web app,** the home page shows the tree, with each sheet's and pack's error and
  warning counts. Each pack and sheet has a menu: a new sheet or pack inside, rename, move,
  reorder, delete; sheets and packs can also be dragged. Making, moving and renaming packs is a
  Developer's; sheets are an Editor's.
- **Moving entities** to another pack (`sapwood move <id>… --to <pack>`, or Move… in the web
  app) first shows what would break: things they refer to that the new pack can't see (offered
  to move along), and things that refer to them that would no longer see them. Formulas follow
  the moved cells.
- **Suggested moves** (`sapwood suggest-moves`, or Suggest moves in the web app) lists
  entities that only packs further down use, and where they could go.

## Formulas

Any cell can hold a formula: start it with `=`. Formulas work as in Excel and Google Sheets:
`A1` references and ranges, `$` for fixed references, other sheets as `'Weapons'!C4` (or
`Weapons!C4`), and [473 of Excel's functions](../formula-functions.md), including `XLOOKUP`,
`FILTER`, `LET` and `LAMBDA`. An entity's field gets the formula's result; the export has the
result.

**References don't break.** Formulas are stored against rows and columns, not their letters
and numbers, so inserting, deleting and moving rows and columns never changes what a formula
reads. A reference to a deleted row gives `#REF!`.

**Reading entities by ID**, wherever they are:

```
=ENTITY("Blaster").cooldown          the Blaster's cooldown
=ENTITY(B2).damage                   B2 holds an ID
=ENTITY(C2).speed * D2               follow a ref field to the entity it names
=ENTITY("Blaster").id
=SUM(ENTITIES("Weapon", "damage"))   every weapon's damage
=COUNTA(ENTITIES("Weapon"))          how many weapons there are
```

These survive any moving of rows, and they're the easiest for an assistant to write.

**Other sheets in other packs.** `'Weapons'!C4` means the `Weapons` sheet in the formula's
own pack, or the nearest pack above that has one; `'root/Weapons'!C4` names the pack. A
formula can read only its own pack and the packs above it, as with refs (`#REACH!`
otherwise).

**Computed IDs.** Column A is always typed, but column B may be a formula, such as
`="sword_"&C2`. The entity's identity is its row, so changing the inputs renames it, and
references to the old name become validation errors to fix. (A typed ID changed with
`$id=` or the form renames every reference too.) An ID can't depend on `ENTITY` or
`ENTITIES`, and one that uses `ROW()` or `COLUMN()` gets a warning, since moving the row
would rename it.

**Dates and durations** work as in Excel: `=starts + 7` is a week later, `=ends - starts` a
duration, and `EDATE`, `NETWORKDAYS` and the rest work. Durations can be typed in formulas as
`30s`, `1.5h` or `1h 5m` (units `w d h m s ms`; `m` is minutes): `=cooldown > 30s`.

**A range where one value goes** reads the formula's own row of it, as in Google Sheets, so
`=C2:C50 * 2` on row 7 is `C7 * 2`. A formula giving an array (`=UNIQUE(C2:C40)`,
`=SEQUENCE(5)`) spills it into the cells below and to the right, on scratch sheets and in
scratch rows; in an entity's row it shows its first value.

**Computed lists.** A list field's cell takes a list from a formula through `JSONLIST`,
which turns values and arrays into the JSON list the cell reads. The weapons that use this
row's ammo (its ID in B2):

```
=JSONLIST(FILTER(ENTITIES("Weapon"), ENTITIES("Weapon", "ammo") = B2, ""))
```

Each element is checked like a typed one, and the list updates as weapons change.

**The same every time.** An export of a commit must always be the same, so there's no `NOW`
or `TODAY`, and `RAND()` gives each cell its own fixed number. Nothing reads from outside
the project: no `IMPORTRANGE` or web fetches.

**Errors.** A formula error in an entity's field is a validation error; in scratch it's only
shown. [Formula functions](../formula-functions.md) has every function, arrays and spilling,
and where Sapwood differs from Excel.

Not yet: `SINGLETON("GameConfig").maxLives` for reading a singleton's field. Until then,
refer to its cell (`'Settings'!B2`).

## Editing outside the grid

- **Forms:** Open in the form, on a row's right-click menu, or the Entities tab, shows every
  field of an entity, with pickers for refs, enums, structs and lists. Several entities picked
  together share one form, with differing values listed.
- **IDs as you type:** in a ref cell, the formula bar or a form, the IDs the field accepts are
  offered.
- **History:** the History of a row or a cell (right-click) lists each commit that changed it.
- **Search** (Ctrl+K): types, sheets and entities by name, and inside cells.
