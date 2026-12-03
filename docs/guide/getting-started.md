# Getting started

## Install

Sapwood needs [Node.js](https://nodejs.org) 24 or newer.

```bash
npm install -g @thek42/sapwood
```

That gives three commands: `sapwood` (the data, from the command line), `sapwood-server`
(a server for a team, with the web app) and `sapwood-mcp` (for an AI assistant). Check with
`sapwood --version`. On Windows, if PowerShell says running scripts is disabled, type
`sapwood.cmd` in place of `sapwood`.

## A sample to explore

```bash
mkdir krbsg && cd krbsg
sapwood init --sample
sapwood query Weapon
```

That starts a project from the KRBSG sample: the data of a small space shooter (textures,
sprites, enemies, weapons and their projectiles, fonts, starfield layers), with traits, a
union for collision shapes, rules and a wizard. `sapwood schema get` shows its schema. For a
server with the sample, `sapwood-server init --admin <your GitHub login> --sample`.

## A first project

Start with a schema: what kinds of things the game has. Save this as `schema.yaml`:

```yaml
enums:
  Element: { members: [kinetic, fire, ice] }

types:
  Projectile:
    fields:
      speed:  { type: float, min: 0, required: true }
      damage: { type: int, min: 0, default: 1 }
  Weapon:
    fields:
      projectiles: { type: "list<ref<Projectile>>", minItems: 1 }
      cooldown:    { type: float, min: 0 }
      element:     { type: "enum<Element>", default: kinetic }

rules:
  - type: Weapon
    severity: warning
    expr: =cooldown >= 0.05
    message: Cooldown under 50ms is probably a typo
```

Then, in the same folder:

```bash
sapwood init --schema schema.yaml
```

Without a server, the project lives in `sapwood.json` in this folder (commit it to git if
you like). Every `sapwood` command finds the nearest `sapwood.json` at or above the folder
it runs in.

## Adding and changing things

```bash
sapwood create Projectile BlasterBolt speed=900 damage=2
sapwood create Weapon Blaster projectiles=BlasterBolt cooldown=0.5
sapwood create Weapon Shotgun projectiles=BlasterBolt,BlasterBolt cooldown=0.01 element=fire
```

Each entity is a row on a sheet; `create` puts a type's first entity on a new sheet named
after it. Values are read for each field's type: numbers, `true`/`false`, enum members, lists
as `a,b,c` or JSON, and structs as JSON. A value that can't be the field's type is refused:

```
$ sapwood set Blaster element=water
sapwood: element: "water" isn't a Element: use kinetic, fire, ice [bad-value]
```

Other problems, such as a number under its `min`, a missing required field, or a reference to
an entity that doesn't exist, are written and then reported by validation, so you can fix
things in any order:

```
$ sapwood validate
warning Weapon!2 (Shotgun) rule: Cooldown under 50ms is probably a typo
0 errors, 1 warning.
```

Each issue names its sheet and cell (or row), the entity, and what's wrong. Errors stop an
export and a land; warnings don't.

A value starting with `=` is a formula, as in a spreadsheet:

```bash
sapwood set Shotgun 'cooldown==ENTITY("Blaster").cooldown*2'
```

Reading:

```bash
sapwood get Shotgun                              # one entity, as JSON
sapwood query Weapon --where "cooldown<1"        # one JSON object per line
sapwood query Weapon --where element=fire --ids  # just the IDs
```

`get` shows a formula-backed field as `{ "$value": 1, "$formula": "=ENTITY(\"Blaster\").cooldown*2" }`.
`--where` takes `=`, `!=`, `<`, `<=`, `>`, `>=` and `~` (contains, ignoring case); several
must all hold.

More:

| Command | Does |
|---|---|
| `set <id> field=value…` | Changes fields. A blank value clears one; `$id=NewName` renames the entity (and every reference to it); `$active=false` comments it out. |
| `comment-out <id>`, `uncomment <id>` | An entity commented out keeps its row but isn't exported or checked. |
| `delete <id>` | Removes its row. |
| `apply changes.jsonl` | Many changes at once, all or nothing: one JSON object per line, such as `{"op":"set","id":"Blaster","fields":{"cooldown":0.4}}` or `{"op":"create","type":"Weapon","fields":{"$id":"Railgun","cooldown":2,"projectiles":["BlasterBolt"]}}`. |
| `schema get`, `schema apply <file>` | The schema as YAML, and applying an edited copy. Renames are kept as renames: see [The schema](schema.md#changing-the-schema). |
| `sapwood help` | Every command. |

## Export

```bash
sapwood export --out build/data
```

writes `manifest.json` and one file per pack (here just `root.json`):

```json
{
  "pack": "root",
  "parent": null,
  "types": {
    "Projectile": {
      "BlasterBolt": { "speed": 900, "damage": 2 }
    },
    "Weapon": {
      "Blaster": {
        "projectiles": [{ "type": "Projectile", "id": "BlasterBolt" }],
        "cooldown": 0.5,
        "element": "kinetic"
      }
    }
  }
}
```

(The real files are indented one value per line.) Formulas export their results, and a blank
field with a `default` exports the default. Export refuses while there are validation
errors. [Export](export.md) has the details.

## Starting from rows you have

`init` can start from a project file listing sheets and their rows, as they'd be typed in
column A onward:

```yaml
# project.yaml
sheets:
  - name: Weapons
    rows:
      - ["# Weapon", id, projectiles, cooldown]   # a comment row: a header for people
      - [Weapon, Blaster, '["BlasterBolt"]', 0.5]       # a list in a cell is JSON
      - [Weapon, Shotgun, '["BlasterBolt","BlasterBolt"]', =D2*2]
  - name: Projectiles
    rows:
      - [Projectile, BlasterBolt, 900, 2]
```

```bash
sapwood init --schema schema.yaml --from project.yaml
```

Rows can also be pasted into a sheet in the web app, from Excel or Google Sheets.

For a large import (hundreds of thousands of rows), YAML is slow to read and has to be read
whole. `--from` also takes the same thing as one JSON value a line, which is read a line at a
time: a first line saying what it is (with any packs), then a line naming each sheet, then
its rows, each a JSON list.

```jsonl
{"format": "sapwood-rows", "packs": [{"name": "dlc", "parent": "root"}]}
{"sheet": "Weapons"}
["# Weapon", "id", "projectiles", "cooldown"]
["Weapon", "Blaster", "[\"BlasterBolt\"]", 0.5]
["Weapon", "Shotgun", "[\"BlasterBolt\",\"BlasterBolt\"]", "=D2*2"]
{"sheet": "Projectiles", "pack": "dlc"}
["Projectile", "BlasterBolt", 900, 2]
```

A sheet line can also give `kind` (`data` or `scratch`) and `layouts`, as in project.yaml.
Formulas may name sheets that come later in the file.

## With a team: the server and the web app

On a server, people sign in (with GitHub, or with tokens), edit in the browser's
spreadsheet and forms or with `sapwood`, and land their changes for the others:

```bash
sapwood-server init --admin <your GitHub login> --schema schema.yaml
sapwood-server serve
```

The web app is then at http://127.0.0.1:8417. [Hosting](../HOSTING.md) sets up sign-in and
running it on the internet, and [Tasks, branches and history](tasks-and-branches.md) covers
working together. `sapwood login --server <url>` points the command line at a server; from
then on, the same commands work there, in your current task.

## With an AI assistant

`sapwood-mcp` lets an assistant such as Claude read, query, validate and edit the project:

```bash
claude mcp add sapwood -- sapwood-mcp
```

On a server its edits go into your current task, and it can't land them: you check its work
with `sapwood task` and land it yourself. A server also hosts it at `<server url>/mcp`, with
nothing to install: see the [README](../../README.md#with-an-llm).
