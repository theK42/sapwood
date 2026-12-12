# Export

The export is what a game reads: plain JSON, one file per pack, plus a manifest.

```bash
sapwood export --out build/data                 # on a server: the branch as landed
sapwood export --out build/data --commit 3fa2c1 # or any commit, or --task <id>
```

```
build/data/
  manifest.json
  root.json
  halloween.json        # one per pack, named after it
```

Export is refused while there are validation errors. `--allow-invalid` exports anyway, for
debugging, and says so in the manifest.

## A pack's file

```json
{
  "pack": "halloween",
  "parent": "root",
  "commit": "8f3a2c…",
  "types": {
    "Weapon": {
      "PumpkinLauncher": {
        "projectiles": [{ "type": "Projectile", "id": "PumpkinBolt" }],
        "cooldown": 1.5,
        "damage": 4
      }
    }
  },
  "singletons": {
    "EventConfig": { "startsAt": "2026-10-20T00:00:00Z", "length": 1209600 }
  }
}
```

- **`types`** maps each type to its entities, by ID, in this pack only. A game merges the
  packs it loads, parents first: IDs are unique across the whole project, so nothing
  collides.
- **`singletons`** holds the singletons whose rows are in this pack (usually `root`). A
  singleton with nothing entered is left out.
- **`commit`** is there for an export from a server's branch or commit.

What's in an entity:

| Field | Exported as |
|---|---|
| A number, string or bool | As it is |
| A formula | Its result |
| Blank, optional | Left out |
| Blank, with a `default` | The default |
| `ref<T>` | `{ "type": "Weapon", "id": "Blaster" }`, so a ref that may name several types needs no lookup |
| `enum<E>` | The member's name |
| `datetime` | An ISO 8601 string in UTC: `"2026-11-14T18:00:00Z"` |
| `duration` | Seconds, as a number |
| `list<T>` | An array |
| `struct<S>` | An object |
| `union<U>` | An object, with `"kind"` (or the union's `discriminator`) naming the variant |
| `json` | As typed |

A type with automatic IDs (`ids: auto`) is an array instead: `"TutorialStep": [ {…}, {…} ]`,
in sheet order, then row order, with no IDs. Its locale files have an array of the same
length, `{}` where an element has no text, so element `i` of each lines up.

Traits' fields sit beside the type's own, with no nesting. Commented-out entities, scratch
cells and scratch sheets are never exported.

## The manifest

```json
{
  "branch": "main",
  "commit": "8f3a2c…",
  "packs": [
    { "name": "root", "parent": null, "file": "root.json", "sha256": "a9cc9b01…" },
    { "name": "halloween", "parent": "root", "file": "halloween.json", "sha256": "5e1d07c4…" }
  ]
}
```

Packs are listed parents first. `branch` and `commit` are there for an export from a server;
a local project's manifest has just `packs`. An export with `--allow-invalid` and errors
says `"invalid": { "errors": 3 }`.

**The same commit gives the same bytes**, every time: types and IDs are sorted, fields follow
the schema's order, nothing depends on the clock, and formulas have no `NOW` or true
randomness. So `sha256` tells a game, a CDN or a build cache whether a pack changed.

## Variants: platform, version and other dimensions

With dimensions other than locale in the schema (a platform, a client version, an audience),
each pack is written once for each **variant**: one value of each dimension, such as iOS on
1.4. A variant's files have its overrides applied and hold only the entities that exist there.

```
build/data/
  manifest.json                         # the dimensions, and each variant's manifest
  variants/ios+1.4.json                 # ios on 1.4: its files for each pack
  variants/android+1.4.json
  packs/root.3fa2c1d09b7e4a55.json      # named by hash: shared by the variants that see it the same
  packs/root.fr.9c0e17a2b4f86d31.json
```

A dimension's values are exhaustive: every player has one of each, so a yes/no audience lists
both sides (`tutorial: [tutorialPending, tutorialDone]`); a dimension of one value is a schema
error. A game reads its variant's manifest,
`variants/<value>+<value>.json`, which lists its packs as the manifest above does, then loads
those files. Files are named by their content, so a variant whose pack is unchanged downloads
nothing new. Translations stay in their own files (`packs/root.fr.….json`), so they aren't
repeated for each variant.

The **Variants** tab (or `sapwood variants`) lists each dimension's values and what depends on
each. A Developer adds values there and deprecates them. A deprecated value is still exported,
for old clients, and its variants are marked `"deprecated": true` in the manifest. Retiring a
value takes it out of the data and the export, as one change in your task, after a preview of
what goes. Client versions retire oldest first:

```
sapwood variants deprecate clientVersion 1.0 --retire-after 2027-03-01
sapwood variants retire clientVersion 1.0 --preview
```

## Export plugins: reshaping the files

Sapwood keeps every type as a map by ID. When a game wants something else (an array, children
inside their parent, hashed IDs), a **transform** reshapes each file on the way out. Its code
is yours, JavaScript or TypeScript, and the schema names it in its `export` section:

```yaml
export:
  playlists:
    description: Each pack's playlist entries as an array, in sheet order
    transform: ./export/arrays.ts       # a path from the project's folder, or a package
    options: { type: PlaylistEntry, key: playlist }
```

Transforms run in the order listed, over every file: each pack's own file, then its locale
files. Sapwood still does the rest: the files' names, their hashes and the manifest, which
lists the plugins that ran (`"plugins": ["playlists"]`). The same commit and the same plugin
code give the same bytes.

A transform's module exports a function (as its default, or as `transform`) that takes the
file and returns it reshaped:

```ts
import type { TransformInput } from "@thek42/sapwood-core";

export default function arrays(input: TransformInput) {
  const { type, key } = input.options as { type: string; key: string };
  const types = input.file.types as Record<string, Record<string, object>>;
  const byId = types[type];
  if (!byId) return input.file;
  const rows = input.rows[type]!;
  const ids = Object.keys(byId).sort((a, b) => rows[a]!.order - rows[b]!.order); // sheet, then row order
  delete types[type];
  input.file[key] = ids.map((id) => ({ id, ...byId[id] }));
  return input.file;
}
```

What it's given:

| | |
|---|---|
| `file` | The file, as Sapwood wrote it or the transform before left it. Change it freely. |
| `pack`, `parent`, `locale` | Which file: `locale` is null for the pack's own file. |
| `ancestors` | The same file of each ancestor pack, nearest first, as Sapwood wrote it, read-only: to follow refs into them. |
| `rows` | Where each entity of the pack and its ancestors is: `rows[type][id]` is `{ sheet, row, order }`. `order` sorts by sheet, then row. |
| `arrays` | For a type with automatic IDs, where each element of its array is: `arrays[type][i]` is `{ sheet, row, order }`, in the array's order. To regroup an array per sheet, say. |
| `schema` | The schema, read-only. |
| `options` | The options the schema gives it, or `{}`. |

It returns a JSON map (or a promise of one). A transform that throws, or returns something JSON
can't hold, stops the export with a message naming it.

**Where the code comes from.** The CLI finds it from the project's folder (the one with
`sapwood.json`): a path from there, or a package in its `node_modules`. A server finds it in
the plugins folder its Admin gave it (`sapwood-server serve --plugins <dir>`, or
`$SAPWOOD_PLUGINS`), and only there. A server with no plugins folder refuses to export a
project that names plugins. `sapwood export --skip-plugins` (or `?skipPlugins=1`) exports
without them, for debugging. TypeScript runs as Node runs it, by stripping the types, so a
plugin installed as a package is JavaScript.

## Fetching over HTTP

A server serves the export with ETags, so a game, a build or a live service can fetch what
changed and nothing else. Every request needs a token (a read-only one will do:
`sapwood token create --name build --read-only`).

```bash
curl -H "Authorization: Bearer $SAPWOOD_TOKEN" https://sapwood.example.com/api/branches/main/export
# {"files":[{"path":"manifest.json","etag":"\"…\"","bytes":312},{"path":"root.json",…}]}

curl -H "Authorization: Bearer $SAPWOOD_TOKEN" https://sapwood.example.com/api/branches/main/export/root.json
curl -H "Authorization: Bearer $SAPWOOD_TOKEN" -H 'If-None-Match: "…"' \
  https://sapwood.example.com/api/branches/main/export/root.json     # 304 if unchanged
```

| Address | Exports |
|---|---|
| `/api/branches/<branch>/export[/<file>]` | A branch as landed |
| `/api/commits/<commit>/export[/<file>]` | Any commit |
| `/api/tasks/<task>/export[/<file>]` | A task, with its changes, before it lands |

A branch name with a `/` is URL-encoded. Add `?allowInvalid=1` to export despite errors, or
`?skipPlugins=1` to skip export plugins. An export refused for validation errors answers `422`,
with the error and warning counts (a plugin that fails or isn't installed answers `422` too);
`/api/branches/<branch>/validate` lists the issues.

## Reading it in a game

1. Read `manifest.json` (with variants, your variant's manifest under `variants/`). Load the
   packs you need, parents first (the manifest's order).
2. For each type, merge each pack's `types.<Type>` into one map by ID.
3. Follow a ref with its `type` and `id`: `data.Weapon[ref.id]`.
4. Compare `sha256` (or the ETag) with what you have, to skip what hasn't changed.
