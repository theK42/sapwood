# The Sapwood guide

Sapwood keeps a game's data: weapons, enemies, levels, loot tables, settings. You describe
the kinds of things in a **schema**, enter them in **sheets** (a real spreadsheet, with
formulas), and Sapwood checks every entry against the schema and exports JSON for the game
to read. Every change is versioned: people work in **tasks**, which land onto **branches**,
and nothing is ever lost from history.

1. [Getting started](getting-started.md): install, a first project, and the everyday commands.
2. [The schema](schema.md): types, fields, references, traits, structs and unions, enums,
   singletons, rules and wizards.
3. [Sheets and formulas](sheets.md): how rows become entities, layouts, lists, packs, and
   formulas, including `ENTITY` and `ENTITIES`.
4. [Tasks, branches and history](tasks-and-branches.md): working with others on a server.
5. [Export](export.md): the JSON files a game reads, and how to fetch them.

Also:

- [Formula functions](../formula-functions.md): the functions formulas offer.
- [Hosting](../HOSTING.md): running a server, sign-in, connecting Claude, and backups.
- [Design](../DESIGN.md) and [Roadmap](../ROADMAP.md): how Sapwood works inside, and what's
  next. Written for people working on Sapwood itself.

## Words used throughout

| Word | Meaning |
|---|---|
| **Entity** | One thing of a type, such as the weapon `Blaster`. It has an **ID**, unique across the whole project. |
| **Type** | A kind of entity, such as `Weapon`, with its fields. |
| **Sheet** | A grid of cells. A row whose column A names a type is an entity of that type. |
| **Pack** | A content pack: a group of sheets, exported as one file. Packs form a tree under `root`. |
| **Task** | Your changes, on top of a branch, until you **land** them. |
| **Branch** | A line of history. `main` is the first; others fork from it and merge back. |
| **Commit** | What a land or a merge makes. Never changed afterwards. |
