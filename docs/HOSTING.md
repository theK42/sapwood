# Hosting Sapwood

The server is one Node process and one SQLite file. It needs a machine (or container) that
keeps running, and a disk that survives restarts. It serves the web app and the API from one
address, and people sign in with GitHub.

This guide sets up a small demo on [Fly.io](https://fly.io), from the Docker image this repo
publishes. The same image runs on any host with Docker and a volume.

## The image

Each push to `main` builds the image and publishes it to GitHub's container registry as
`ghcr.io/thek42/sapwood:latest` (and `:<commit sha>`), with `.github/workflows/ci.yml`, once
the types, tests and npm package check have passed: a push that fails them publishes nothing.
You can also run that workflow by hand on `main` from the repo's Actions tab.

If the repo is private, its image package starts private too, and Fly can't pull it. Once,
after the first build: on GitHub, open your profile's **Packages**, then **sapwood**, then
**Package settings**, and set its visibility to **Public**. That publishes the built image,
not the repo's source.

The image runs `sapwood-server serve` and is configured by environment variables:

| Variable | What it's for |
|---|---|
| `SAPWOOD_DB` | The SQLite file. In the image, `/data/sapwood.sqlite`: put a volume at `/data`. Or a `postgres://` URL, for a host with no lasting disk: see [Postgres](#postgres). |
| `SAPWOOD_DB_SCHEMA` | With Postgres: the schema the tables go in (default `sapwood`). |
| `SAPWOOD_WORK_DIR` | With Postgres: where the working copy goes (default: the temporary folder). |
| `PORT`, `SAPWOOD_HOST` | Where it listens. In the image, `8080` on `0.0.0.0`. |
| `SAPWOOD_PUBLIC_URL` | The address people use, such as `https://sapwood-demo.fly.dev`. |
| `SAPWOOD_GITHUB_CLIENT_ID` | The GitHub OAuth app's client ID: turns GitHub sign-in on. |
| `SAPWOOD_GITHUB_CLIENT_SECRET` | Its secret, for signing in on the web. A secret: don't put it in a file in the repo. |
| `SAPWOOD_SIGNUP_ROLE` | Open sign-up: `viewer`, `editor` or `developer`. Anyone signing in with GitHub becomes a user with that role. Unset, people not yet added are refused, and their request for access waits on the Admin page. |
| `SAPWOOD_INIT_ADMIN` | First start only: the GitHub login of the first Admin. |
| `SAPWOOD_INIT_PROJECT` | First start only: `krbsg` for the sample project, or `empty` (the default). |
| `SAPWOOD_LITESTREAM_URL` | Optional: where Litestream replicates the database, such as `s3://<bucket>/sapwood?endpoint=fly.storage.tigris.dev&region=auto`. Unset, there's no replication. See [Backups](#backups). |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | The storage's credentials, for Litestream. Secrets. |
| `SAPWOOD_BACKUP` | Set to anything to say backups are in hand, and the server stops reminding you at start. The image sets it when Litestream runs. |

On its first start, with no project in the database and `SAPWOOD_INIT_ADMIN` set, the server
starts the project itself. After that the two `INIT` variables do nothing, so they can stay.

## 1. A GitHub OAuth app

On GitHub: **Settings**, **Developer settings**, **OAuth Apps**, **New OAuth App**.

- **Homepage URL:** your server's address, such as `https://sapwood-demo.fly.dev`.
- **Authorization callback URL:** that address plus `/auth/github/callback`.
- After making it, tick **Enable Device Flow** (for `sapwood login` from the command line).
- Note the **Client ID**, and generate a **client secret**.

## 2. Fly.io, once

Install `flyctl` ([fly.io/docs/flyctl/install](https://fly.io/docs/flyctl/install/)), then
`fly auth login`. Fly needs a card on file for the free allowance; a demo this size stays
inside it.

In `fly.toml`, change `app` to a name of your own (it becomes `<name>.fly.dev`), set
`SAPWOOD_PUBLIC_URL` to match, and set `SAPWOOD_INIT_ADMIN` to your GitHub login. Pick
`primary_region` near you (`fly platform regions` lists them). Then, from the repo:

```powershell
fly apps create sapwood-demo
```

```powershell
fly volumes create sapwood_data --size 1 --region iad --app sapwood-demo
```

```powershell
fly secrets set SAPWOOD_GITHUB_CLIENT_ID=<client id> SAPWOOD_GITHUB_CLIENT_SECRET=<client secret> --app sapwood-demo
```

```powershell
fly deploy
```

Open `https://sapwood-demo.fly.dev` and sign in with GitHub as the Admin you named.

## 3. Inviting people

Roles: Viewers read, Editors edit data and land, Developers also change the schema and packs,
Admins also manage people and tokens.

- **Ask for access** (always): send people the address. Signing in with GitHub, someone who
  isn't a user yet is told their request has gone to the Admins. It shows on the **Admin**
  tab (with a count on the tab), under **People**, **Asking for access**: pick a role and
  **Add**, or **Dismiss**. Once added, they sign in again.
- **Add them first:** on the same page, **Add someone** by GitHub login, with a role.
- **Open sign-up:** with `SAPWOOD_SIGNUP_ROLE` set (`fly.toml` sets `editor` for the demo),
  anyone signing in with GitHub gets that role at once. Anyone who has the address can get
  in, so use it for demos. You can change a role, or remove someone, on the Admin tab.

## Connecting Claude

The server hosts the MCP server at `/mcp`: nothing to install. Each person connects their
own Claude, as themselves.

- **Claude Desktop or claude.ai:** **Settings**, **Connectors**, **Add custom connector**,
  with the address `https://sapwood-demo.fly.dev/mcp`. **Connect** opens this server: sign in
  with GitHub, and **Allow**. (Claude reaches the server from Anthropic's side, so it must be
  on the internet, as a Fly server is.)
- **Claude Code:** `claude mcp add --transport http sapwood https://sapwood-demo.fly.dev/mcp`,
  then connect from `/mcp` in Claude Code, which signs in the same way.

Claude then works in the person's current task, with their role; it can't land, so they review
and land what it did. Its token shows under **Your tokens** as "Claude (connector)": revoking it
disconnects Claude. The same page (click your name in the top bar) shows the address to copy.

## Updating

Push to `main`, wait for the **CI** workflow to finish (its **image** job publishes), then:

```powershell
fly deploy
```

A deploy restarts the server: a few seconds where it isn't there. The project, on the
volume, stays.

## Backups

Everything (the project and its history, tasks, users and tokens) is one SQLite file, so a
copy of it is a whole backup. There are two ways to have one, and neither is on by default:
`serve` says so at start until `SAPWOOD_BACKUP` is set.

### A copy, now: `sapwood-server backup`

```powershell
sapwood-server backup backups/sapwood-2026-12-01.sqlite --verify
```

It's safe while the server runs: the copy is the database at one moment, even with lands
going on. `--verify` opens the copy, runs SQLite's integrity check, and reads every
branch's head in it against the database's. Run it from cron (or Task Scheduler) for a
backup every night, then set `SAPWOOD_BACKUP` (to `nightly`, say). In the image:
`docker exec <container> node packages/server/src/main.ts backup /data/<file> --verify`, or
on Fly, `fly ssh console`, then the same command, and `fly ssh sftp get /data/<file>` to bring
it home. A copy on the same volume doesn't survive losing the volume, so take copies off it.

To restore a copy: stop the server, delete `sapwood.sqlite-wal` and `sapwood.sqlite-shm` next
to the database if they're there, put the copy in the database's place, and start the server.

### Continuously, off the machine: Litestream (the Docker image)

The image comes with [Litestream](https://litestream.io), which streams each change of the
database to S3-compatible storage (Tigris, Cloudflare R2, Backblaze B2, Amazon S3), about a
second behind. With `SAPWOOD_LITESTREAM_URL` set, the image runs the server under Litestream,
and when the volume has no database (a new machine, or a lost volume), it restores the latest
from the replica before the server starts. Without it, the server runs on its own, as before.

On Fly, with Tigris (Fly's storage):

```powershell
fly storage create
```

It makes a bucket and sets its credentials as the app's secrets (`AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, and others Litestream doesn't need). Then, in `fly.toml`'s `[env]`,
with the bucket's name:

```toml
SAPWOOD_LITESTREAM_URL = 's3://<bucket>/sapwood?endpoint=fly.storage.tigris.dev&region=auto'
```

and `fly deploy`. The log then says `Backups: replicated by Litestream to …`. Give the
endpoint in the URL, as here: Litestream's guide for Tigris says not to rely on
`AWS_ENDPOINT_URL_S3`, which `fly storage create` sets. Elsewhere, set the same three things
(the URL with your storage's endpoint, and the two credentials) on the container.

To restore the latest, give the server an empty volume: it restores before it starts. To go
back to an earlier moment, restore to a file and put it in place as above:
`litestream restore -timestamp 2026-12-01T09:00:00Z -o /data/earlier.sqlite "$SAPWOOD_LITESTREAM_URL"`
(in `fly ssh console`). Litestream keeps its own notes beside the database
(`.sapwood.sqlite-litestream`): when replacing the database by hand, delete those too. Only
one server may replicate into one place.

### Copies made when Sapwood upgrades the database

When a new Sapwood moves the database to a new version, it first copies it beside itself
(`sapwood.sqlite.v1.bak`, say) and says so. Once the server runs well on the new version,
the copy can be deleted.

## What it costs, and what it does when idle

`fly.toml` asks for a shared CPU with 512 MB and a 1 GB volume. With `auto_stop_machines`,
the server stops when nobody's used it for a while and starts on the next visit, in a few
seconds, so a demo costs little; Fly's free allowance ($5 of usage a month) covers it.

The project lives on one volume. Fly takes daily snapshots of volumes
(`fly volumes snapshots list`), which is enough for a demo; for more, see [Backups](#backups).

### A large project

A project of hundreds of thousands of rows or more needs a bigger machine, and two Node
settings, passed in `NODE_OPTIONS` (`-e NODE_OPTIONS=...` with Docker, `[env]` in
`fly.toml`):

- `--max-old-space-size=<MB>`: how much memory the server may use; Node's own limit is lower
  than a large project needs. At 2 million rows the server holds 6 to 10 GB under a team's
  load, so give it about 16000 on a 24 GB machine.
- `--max-semi-space-size=256`: room for new objects before Node collects them. At 2 million
  rows, under twice a 49-person team's pace, it cut the time spent collecting from 46 s to
  15 s in 10 minutes, and the server's slowest requests by up to half, for about 0.75 GB more
  memory at most. Leave it out on a small machine like the one above.

## Running it elsewhere

Anywhere with Docker:

```powershell
docker run -p 8080:8080 -v sapwood-data:/data -e SAPWOOD_INIT_ADMIN=<your login> -e SAPWOOD_INIT_PROJECT=krbsg ghcr.io/thek42/sapwood:latest
```

Without GitHub sign-in (no `SAPWOOD_GITHUB_CLIENT_ID`), people sign in with tokens made on the
server: `docker exec <container> node packages/server/src/main.ts token <login> --name <name>`.

## Postgres

Where a server's disk doesn't last, keep the database in Postgres instead of a file: set
`SAPWOOD_DB` to its URL (a secret, as it has the password in it).

```
SAPWOOD_DB=postgres://<user>:<password>@<host>:5432/<database>
```

The first start makes a schema, `sapwood`, and its tables, and with `SAPWOOD_INIT_ADMIN` set,
the project. If the user may not make schemas, have one made, owned by that user, and name it in
`SAPWOOD_DB_SCHEMA`.

The server works on a copy of the database, filled from Postgres each time it starts, and says a
change is saved only once Postgres has it. So losing the machine loses nothing. It needs:

- **Temporary disk** with room for the whole database, unpacked: 1.6 GB for 2 million rows, and
  more as history grows. `SAPWOOD_WORK_DIR` says where; some hosts' `/tmp` is memory.
- **One server.** A second waits for the first to stop. On a deploy the new one answers
  `/healthz` at once, with `"starting": true`, and everything else with 503 until the old one has
  stopped and the copy is filled (about 20 s at 2 million rows). So a host should go by
  `/healthz` to decide the new one is well; one that keeps the old server until the new one
  answers more than that would wait for ever.
- **A direct connection,** or a pooler in session mode: not PgBouncer's transaction mode.
- **About 30 s to stop** (SIGTERM), to send what's left.

TLS is set in the URL: `?sslmode=verify-full`, with `&sslrootcert=<file>` for a certificate
authority of your own. (`sslmode=require` checks the certificate too, in this client.)

**Moving a server there:** stop it, then copy its database into a Postgres with no project in it:

```bash
sapwood-server copy postgres://<user>:<password>@<host>/<database> --db sapwood.sqlite
```

**Backups** are Postgres's own (its host's snapshots, `pg_dump`); Litestream isn't used.
`sapwood-server backup <file>` with the same `SAPWOOD_DB` also works, while the server runs, and
makes a SQLite file that a server can serve as it is. `user add` and `token` need the server
stopped: use the Admin page instead.

**If Postgres goes away,** the server waits for it and tries again. After 30 s, requests that
wait on it are answered 503, "may not be saved". If it can't go on, it ends, with the reason in
its log: have the host start it again.

## Single sign-on: Okta and other OpenID Connect providers

People can sign in with your studio's own sign-in (Okta, Microsoft Entra, Google Workspace,
Auth0, Keycloak, or any OpenID Connect provider) beside GitHub or instead of it.

At the provider, make a web app (in Okta: **Applications**, **Create App Integration**,
**OIDC**, **Web Application**):

- **Sign-in redirect URI:** your server's address plus `/auth/oidc/callback`.
- **Grant types:** Authorization Code; add **Device Authorization** for `sapwood login` from
  the command line (without it, people use tokens there).
- Assign the people (or a group) who may use Sapwood.
- Note the **issuer** (in Okta, `https://<your org>.okta.com` or an authorization server's
  URL, such as `https://<your org>.okta.com/oauth2/default`), the **Client ID** and the
  **client secret**.

Then give the server:

| Setting | |
|---|---|
| `SAPWOOD_OIDC_ISSUER` | the issuer |
| `SAPWOOD_OIDC_CLIENT_ID` | the client ID |
| `SAPWOOD_OIDC_CLIENT_SECRET` | the secret (`fly secrets set`, not `fly.toml`) |
| `SAPWOOD_OIDC_NAME` | what the button says: "Sign in with Okta" for `Okta` |
| `SAPWOOD_OIDC_LOGIN_CLAIM` | optional: the claim logins come from (default `preferred_username`, then `email`) |

A login is the part of that claim before any @, lower-cased: `ada.lovelace@studio.com` signs
in as `ada.lovelace`. Add people by that login on the Admin page (or with
`SAPWOOD_INIT_ADMIN` for the first Admin), or let them in with `SAPWOOD_SIGNUP_ROLE`: anyone
the provider lets through then becomes a user with that role. The first sign-in binds the
login to that person at the provider, so someone who later gets the same address isn't them.
