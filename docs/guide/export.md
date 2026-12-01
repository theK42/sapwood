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

A branch name with a `/` is URL-encoded. Add `?allowInvalid=1` to export despite errors. An
export refused for validation errors answers `422`, with the error and warning counts;
`/api/branches/<branch>/validate` lists the issues.

## Reading it in a game

1. Read `manifest.json`. Load the packs you need, parents first (the manifest's order).
2. For each type, merge each pack's `types.<Type>` into one map by ID.
3. Follow a ref with its `type` and `id`: `data.Weapon[ref.id]`.
4. Compare `sha256` (or the ETag) with what you have, to skip what hasn't changed.
