# Sapwood

Version-controlled, validated game data, edited as a spreadsheet, a form, or JSON.

Status: usable, not yet 1.0. The core, the CLI, the server (tasks, branches, history, GitHub sign-in), the MCP server and the web app all work, and a full round trip of a real game's data has been done by hand in both the CLI and the browser. Expect rough edges. Project files and databases carry a version, and a newer Sapwood upgrades them as it opens them (copying a database first); the [roadmap](docs/ROADMAP.md) says what's done and what's next.

- [Guide](docs/guide/README.md): getting started, the schema, sheets and formulas, tasks and branches, and the export
- [Design](docs/DESIGN.md)
- [Roadmap](docs/ROADMAP.md)
- [Hosting](docs/HOSTING.md): a server on Fly.io, or anywhere with Docker

## Installing

Sapwood needs Node.js 24 or newer. One package has all three commands, `sapwood`, `sapwood-server` and `sapwood-mcp`, with the web app built in:

```bash
npm install -g @thek42/sapwood
```

On Windows, if PowerShell says running scripts is disabled, type `sapwood.cmd` (or `sapwood-server.cmd`) instead of `sapwood`: it is the same command, and needs no change to the policy. To run a command without installing, use `npx @thek42/sapwood <command>` for `sapwood`, or `npx -p @thek42/sapwood sapwood-server <command>` for the others.

## The command line

```bash
sapwood init --schema schema.yaml
sapwood create Weapon Blaster cooldown=0.5 projectiles=BlasterBolt
sapwood query Weapon --where "cooldown<1"
sapwood validate
sapwood export --out build/data
```

`sapwood help` lists the commands. Without a server, `sapwood init` keeps the project in a local `sapwood.json`; `sapwood init --sample` starts one from the KRBSG sample, a small game's data, to explore. The [guide](docs/guide/README.md) starts from there.

## The server

```bash
sapwood-server init --admin <your GitHub login> --schema schema.yaml --from project.yaml
sapwood-server user add <a teammate's GitHub login> --role editor
sapwood-server serve
```

People sign in with GitHub. For that, [register a GitHub OAuth app](https://github.com/settings/applications/new) with **Enable Device Flow** ticked and the callback URL `<server url>/auth/github/callback`, then serve with its details in the environment:

```bash
export SAPWOOD_GITHUB_CLIENT_ID=Iv1.…          # enough for sapwood login
export SAPWOOD_GITHUB_CLIENT_SECRET=…          # for signing in on the web
export SAPWOOD_PUBLIC_URL=https://sapwood.example.com
sapwood-server serve
```

Without an OAuth app, `sapwood-server token <login> --name laptop` makes a token instead. Then, from anywhere:

```bash
sapwood login --server 127.0.0.1:8417  # shows a code to enter at github.com
sapwood set Blaster cooldown=0.25      # goes into your current task
sapwood task                           # its changes, conflicts and validation
sapwood task land -m "Faster Blaster"
```

The database is one SQLite file, `sapwood.sqlite` (or `--db`, or `$SAPWOOD_DB`). Edits go into tasks and land onto branches; [DESIGN §9.4](docs/DESIGN.md) lists the HTTP API. `sapwood-server backup <file> --verify` copies it safely while the server runs; [Hosting](docs/HOSTING.md#backups) has restoring, and continuous backups with Litestream in the Docker image.

`serve` also serves the web app, at the server's own address. Sign in there with GitHub, or with a Sapwood token on a server without GitHub sign-in. It has the home page (the packs and sheets with their validation, recent commits, other people's tasks), your task with undo, redo and Land, and the spreadsheet: typing, formulas, validation on the cells, formatting, copy and paste (with Sheets and Excel too), fill, and inserting, deleting and moving rows and columns. Beyond the sheet: forms for entities (one or several at once) with ref pickers, type views, search, wizards, moving entities between packs, the history of a branch, a task, an entity or a cell, a Schema page with a rule editor, and an Admin page for people and tokens.

## With an LLM

`sapwood-mcp` is an MCP server: an AI tool starts it, and it works where `sapwood` would, with your login. For Claude Code:

```bash
claude mcp add sapwood -- sapwood-mcp
```

(On Windows: `claude mcp add sapwood -- cmd /c sapwood-mcp`.) The LLM can read, query, validate and edit. On a server its edits go into your current task, next to yours; it can't land, so check its work with `sapwood task` and land it yourself.

A Sapwood server also hosts the MCP server itself, at `<server url>/mcp`, so people on a server need nothing installed. Each person connects their own Claude, which signs in as them:

- **Claude Desktop or claude.ai:** Settings, Connectors, Add custom connector, with the address `<server url>/mcp`. Connect opens the server: sign in with GitHub, then Allow. Claude reaches the server from Anthropic's side, so the server must be on the internet.
- **Claude Code:** `claude mcp add --transport http sapwood <server url>/mcp`, then connect from `/mcp` in Claude Code, which signs in the same way.
- **Other MCP clients:** send a Sapwood token as `Authorization: Bearer <token>`.

The connection shows under Your tokens (click your name in the top bar) as "Claude (connector)", and revoking it disconnects Claude. That page also shows the address to copy. [Hosting](docs/HOSTING.md#connecting-claude) has more. The local `sapwood-mcp` is still the way to work on a `sapwood.json` project file.

## Development

Requires Node.js 24 or newer.

```bash
npm install
npm run typecheck
npm test
```

In a clone, the commands run from the TypeScript source as it is: `node packages/cli/src/main.ts`, `node packages/server/src/main.ts` and `node packages/mcp/src/main.ts`. The server serves the web app once it's built with `npm run build:web`.

The npm package is `packages/sapwood`: `npm run build --workspace=packages/sapwood` bundles the commands and copies the web app in, writing the package as published into `packages/sapwood/out`, and `node packages/sapwood/check.ts` packs it, installs the tarball into an empty folder and tries each command, as CI does. The Rust core's Node binding isn't in it: it's a package of its own for each platform, which CI builds and tests on each (`packages/sapwood/native.ts`). To publish, push and let CI pass, then `npm run release` from the repository's root: it publishes that commit's six platform packages from CI, then builds and publishes Sapwood; the root itself is private and can't be published.

To work on the web app, run a server, then `npm run dev:web`: Vite serves the app on http://localhost:5173 and passes `/api` and `/auth` on to the server (`$SAPWOOD_SERVER`, default http://127.0.0.1:8417), so changes show at once.

## License

[MIT](LICENSE)
