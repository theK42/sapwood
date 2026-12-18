// The sapwood-server command: set up a server's database, add users, make tokens, serve.
// These run on the server's machine, with direct access to the database file.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { docFromAnyLines, docsEqual, Sapwood, SAPWOOD_VERSION, type TransformLoader } from "@thek42/sapwood-core";
import { definitionFileDoc, loadRustCore, readLinesSync, rustDefinitionFileDoc, rustProjectDoc, transformLoader } from "@thek42/sapwood-core/node";
import { Auth, isRole, type Role, type Scopes } from "./auth.ts";
import { Db } from "./db.ts";
import { GitHub, type GitHubConfig } from "./github.ts";
import { Oidc, type OidcConfig } from "./oidc.ts";
import { Events } from "./events.ts";
import { createApp, listen, type AppOptions, type McpHost } from "./http.ts";
import { Repo, RepoError } from "./repo.ts";
import { RustReads } from "./rustreads.ts";
import { rustCore, typescriptCore } from "./core.ts";

export interface AdminIo {
  cwd: string;
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
  /** Where the files the server ships with are, when it doesn't run from the monorepo's source (the npm package). */
  files?: AdminFiles;
}

export interface AdminFiles {
  /** The built web app's folder. */
  web?: string;
  /** The KRBSG sample's folder (schema.yaml and project.yaml). */
  sample?: string;
  /** Loads the MCP package's HTTP host. */
  mcp?: () => Promise<{ serveMcp: McpHost }>;
}

const HELP = `Usage: sapwood-server <command> [options]

  init --admin <login> [--schema <file>] [--from <project.yaml or rows file> | --doc <sapwood.json> | --sample]
                         Make the database, its first Admin and the project's first commit;
                         --sample starts it from the KRBSG sample, a small game's data
  user add <login> --role <viewer|editor|developer|admin>
  token <login> --name <name> [--role <r>] [--read-only] [--no-land] [--branch <b>]… [--expires <date>]
                         Make a personal access token; it is shown once
  serve [--port <n>] [--host <h>] [--url <public url>] [--web <dir>] [--plugins <dir>]
        [--rust <off|on|check>] [--rust-core <file>]
                         Serve the HTTP API and the web app (default 127.0.0.1:8417, or
                         $PORT and $SAPWOOD_HOST); the web app is packages/web/dist unless
                         --web says otherwise. Export plugins the schema names are run from
                         --plugins (or $SAPWOOD_PLUGINS): a folder with them installed, as
                         packages in its node_modules or as files in it; nothing outside it.
                         --rust (or $SAPWOOD_RUST_READS) tries the Rust core: on, it holds
                         every project in place of this one, and reads them on other threads;
                         check, it's asked the same reads of branches as this one answers,
                         and differences are logged and listed at /api/rust (taking the
                         memory of a second copy of each branch read).
                         --rust-core (or $SAPWOOD_RUST_CORE) is its file, if not where
                         npm run rust builds it. On a database with no project, and with
                         $SAPWOOD_INIT_ADMIN set (a login), it starts one first:
                         empty, or the KRBSG sample with $SAPWOOD_INIT_PROJECT=krbsg
  backup <file> [--verify]
                         Copy the database to a new file, safely while the server runs;
                         --verify then opens the copy and checks it against the database.
                         To restore: stop the server, delete the database's -wal and -shm
                         files, put the copy in its place, and start it again

Every command takes --db <file> (default: $SAPWOOD_DB, else ./sapwood.sqlite).
sapwood-server --version gives Sapwood's version.

GitHub sign-in needs a GitHub OAuth app, with its device flow enabled. serve reads:
  $SAPWOOD_SIGNUP_ROLE           viewer, editor or developer: anyone signing in with GitHub
                                 becomes a user with that role. Unset, they're refused, and
                                 their request for access waits on the Admin page
  $SAPWOOD_GITHUB_CLIENT_ID      the app's client ID: enough for sapwood login
  $SAPWOOD_GITHUB_CLIENT_SECRET  its secret, for signing in on the web
  $SAPWOOD_PUBLIC_URL (or --url) where browsers reach the server; the app's callback
                                 URL is this plus /auth/github/callback

Single sign-on, with Okta, Microsoft Entra, Google Workspace or another OpenID Connect
provider, beside GitHub or instead of it. Register a web app there whose sign-in redirect
URI is the public URL plus /auth/oidc/callback; for sapwood login, allow it the device
grant. serve reads:
  $SAPWOOD_OIDC_ISSUER           the provider's issuer URL (https://<org>.okta.com, …)
  $SAPWOOD_OIDC_CLIENT_ID        the app's client ID
  $SAPWOOD_OIDC_CLIENT_SECRET    its secret
  $SAPWOOD_OIDC_NAME             what the sign-in button calls it (Okta); default single sign-on
  $SAPWOOD_OIDC_LOGIN_CLAIM      the claim a login is made from, before any @ (default
                                 preferred_username, then email); Admins add users by it

serve also reads $SAPWOOD_BACKUP: set it (to anything; the Docker image sets it to litestream
when it replicates) to say backups are in hand, and serve stops reminding you at start.`;

/** Where backups are explained, for people who installed the package and have no docs folder. */
const BACKUPS_DOC = "https://github.com/theK42/sapwood/blob/main/docs/HOSTING.md#backups";

class Usage extends Error {}

/**
 * Check a backup against the database it was copied from: SQLite's integrity check on the copy,
 * then every branch's head in the copy read in full and compared with the same commit read from
 * the database. Commits never change, so this holds while the server goes on landing.
 */
function verifyBackup(live: Db, path: string): string {
  const copy = new Db(path);
  try {
    const check = copy.all<{ integrity_check: string }>("PRAGMA integrity_check").map((r) => r.integrity_check);
    if (check.join() !== "ok") throw new Error(`The copy failed SQLite's integrity check: ${check.slice(0, 5).join("; ")}`);
    const mine = new Repo(copy);
    const theirs = new Repo(live);
    const branches = mine.branches(true);
    for (const b of branches) {
      if (!live.one("SELECT 1 FROM commits WHERE id = ?", b.head)) throw new Error(`The copy's ${b.name} is at commit ${b.head}, which the database doesn't have`);
      if (!docsEqual(mine.stateAt(b.head), theirs.stateAt(b.head))) throw new Error(`The copy's ${b.name} at commit ${b.head} reads differently from the database's`);
    }
    const n = (table: string) => copy.one<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
    return `Checked the copy: it reads, and its ${branches.length === 1 ? "branch matches" : `${branches.length} branches match`} the database (${n("commits")} commits, ${n("tasks")} tasks, ${n("users")} users).`;
  } finally {
    copy.close();
  }
}

/** The KRBSG sample's schema and sheets (packages/core/fixtures/krbsg), for a demo server's first start. */
function sample(files: AdminFiles | undefined): [string, string] {
  const dir = files?.sample ?? fileURLToPath(new URL("../../core/fixtures/krbsg/", import.meta.url));
  return [readFileSync(join(dir, "schema.yaml"), "utf8"), readFileSync(join(dir, "project.yaml"), "utf8")];
}

/** The web app's folder (packages/web/dist, from the source), when it's been built (npm run build:web), else null. */
function builtWeb(files: AdminFiles | undefined): string | null {
  const dir = files?.web ?? fileURLToPath(new URL("../../web/dist", import.meta.url));
  return existsSync(join(dir, "index.html")) ? dir : null;
}

/** Run one command. Returns the exit status (0 done, 1 failed, 2 typed wrong), or the running server for `serve`. */
export function runAdmin(argv: string[], io: AdminIo): number | { close(): void } {
  try {
    return admin(argv, io);
  } catch (e) {
    if (e instanceof Usage) {
      io.err(`sapwood-server: ${e.message}`);
      io.err("Run sapwood-server help for the commands.");
      return 2;
    }
    io.err(`sapwood-server: ${(e as Error).message}`);
    return 1;
  }
}

function admin(argv: string[], io: AdminIo): number | { close(): void } {
  const [cmd, ...rest] = argv;
  const parse = (args: string[], options: NonNullable<Parameters<typeof parseArgs>[0]>["options"] = {}) => {
    try {
      return parseArgs({ args, options: { db: { type: "string" }, ...options }, allowPositionals: true, strict: true }) as {
        values: Record<string, string | boolean | string[] | undefined>;
        positionals: string[];
      };
    } catch (e) {
      throw new Usage((e as Error).message);
    }
  };
  const open = (v: Record<string, unknown>) => {
    const db = new Db(resolve(io.cwd, (v.db as string | undefined) ?? io.env.SAPWOOD_DB ?? "sapwood.sqlite"));
    const m = db.migrated;
    if (m && m.from > 0) {
      io.out(`Moved the database from version ${m.from} to ${m.to}: ${m.steps.join("; ")}.`);
      if (m.backup) io.out(`A copy from before is in ${m.backup}.`);
    }
    return db;
  };
  const read = (f: unknown) => readFileSync(resolve(io.cwd, f as string), "utf8");

  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
      io.out(HELP);
      return 0;

    case "--version":
    case "-v":
      io.out(SAPWOOD_VERSION);
      return 0;

    case "init": {
      const p = parse(rest, { admin: { type: "string" }, schema: { type: "string" }, from: { type: "string" }, doc: { type: "string" }, sample: { type: "boolean" } });
      if (p.values.admin === undefined) throw new Usage("Expected --admin <login>");
      const sources = [p.values.doc !== undefined, p.values.schema !== undefined || p.values.from !== undefined, p.values.sample === true].filter(Boolean).length;
      if (sources > 1) throw new Usage("Pass one of --doc, --sample, or --schema and --from");
      // Only the document is stored: a rows file's project isn't built (at millions of rows it
      // would cost gigabytes for nothing).
      // By the Rust core where it's built.
      const rust = loadRustCore();
      const schemaText = () => (p.values.schema === undefined ? "" : read(p.values.schema));
      const doc = rust
        ? p.values.sample
          ? rustProjectDoc(rust, ...sample(io.files))
          : p.values.doc !== undefined
          ? rust.Doc.readSync(resolve(io.cwd, p.values.doc as string))
          : p.values.from === undefined
          ? rustProjectDoc(rust, schemaText(), { sheets: [] }, { checked: true })
          : rustDefinitionFileDoc(rust, schemaText(), resolve(io.cwd, p.values.from as string))
        : p.values.sample
        ? Sapwood.load(...sample(io.files)).doc
        : p.values.doc !== undefined
        ? Sapwood.fromDoc(docFromAnyLines(readLinesSync(resolve(io.cwd, p.values.doc as string)))).doc
        : p.values.from === undefined
        ? Sapwood.loadChecked(schemaText(), { sheets: [] }).doc
        : definitionFileDoc(schemaText(), resolve(io.cwd, p.values.from as string));
      const db = open(p.values);
      try {
        const repo = new Repo(db);
        if (repo.initialized) throw new RepoError("exists", "This database already has a project");
        const auth = new Auth(db);
        const u = auth.addUser(p.values.admin as string, "admin", "sapwood-server");
        const c = repo.init(doc, u.login);
        io.out(`Started the project on main (commit ${c.id}), with ${u.login} as Admin. Next: sapwood-server token ${u.login} --name <name>`);
      } finally {
        db.close();
      }
      return 0;
    }

    case "backup": {
      const p = parse(rest, { verify: { type: "boolean" } });
      const [file, extra] = p.positionals;
      if (file === undefined || extra !== undefined) throw new Usage("Expected backup <file>");
      const target = resolve(io.cwd, file);
      const db = open(p.values);
      try {
        db.backupTo(target);
        io.out(`Backed up the database to ${target} (${(statSync(target).size / 1e6).toFixed(1)} MB).`);
        if (p.values.verify) io.out(verifyBackup(db, target));
      } finally {
        db.close();
      }
      return 0;
    }

    case "user": {
      const [sub, ...args] = rest;
      if (sub !== "add") throw new Usage("Expected user add <login> --role <role>");
      const p = parse(args, { role: { type: "string" } });
      const [login] = p.positionals;
      if (login === undefined || !isRole(p.values.role)) throw new Usage("Expected user add <login> --role <viewer|editor|developer|admin>");
      const db = open(p.values);
      try {
        const u = new Auth(db).addUser(login, p.values.role, "sapwood-server");
        io.out(`Added ${u.login} as ${u.role}.`);
      } finally {
        db.close();
      }
      return 0;
    }

    case "token": {
      const p = parse(rest, {
        name: { type: "string" },
        role: { type: "string" },
        "read-only": { type: "boolean" },
        "no-land": { type: "boolean" },
        branch: { type: "string", multiple: true },
        expires: { type: "string" },
      });
      const [login] = p.positionals;
      if (login === undefined || p.values.name === undefined) throw new Usage("Expected token <login> --name <name>");
      const scopes: Scopes = {};
      if (p.values.role !== undefined) {
        if (!isRole(p.values.role)) throw new Usage("--role is viewer, editor, developer or admin");
        scopes.role = p.values.role;
      }
      if (p.values["read-only"]) scopes.readOnly = true;
      if (p.values["no-land"]) scopes.noLand = true;
      if (p.values.branch) scopes.branches = p.values.branch as string[];
      const db = open(p.values);
      try {
        const { token } = new Auth(db).createToken(login, { name: p.values.name as string, scopes, expires: (p.values.expires as string | undefined) ?? null }, "sapwood-server");
        io.out(token);
      } finally {
        db.close();
      }
      return 0;
    }

    case "serve": {
      const p = parse(rest, { port: { type: "string" }, host: { type: "string" }, url: { type: "string" }, web: { type: "string" }, plugins: { type: "string" }, rust: { type: "string" }, "rust-core": { type: "string" } });
      const port = Number(p.values.port ?? io.env.PORT ?? 8417);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Usage(`Not a port: ${p.values.port}`);
      const hostname = (p.values.host as string | undefined) ?? io.env.SAPWOOD_HOST ?? "127.0.0.1";
      const options: AppOptions = {};
      const publicUrl = (p.values.url as string | undefined) ?? io.env.SAPWOOD_PUBLIC_URL;
      if (publicUrl !== undefined) {
        if (!/^https?:\/\/[^/]+/.test(publicUrl)) throw new Usage(`Not a URL: ${publicUrl}`);
        options.publicUrl = publicUrl;
      }
      const clientId = io.env.SAPWOOD_GITHUB_CLIENT_ID;
      if (clientId) {
        const config: GitHubConfig = { clientId };
        if (io.env.SAPWOOD_GITHUB_CLIENT_SECRET) config.clientSecret = io.env.SAPWOOD_GITHUB_CLIENT_SECRET;
        options.github = new GitHub(config);
      }
      const issuer = io.env.SAPWOOD_OIDC_ISSUER;
      if (issuer) {
        if (!/^https:\/\/[^/]+/.test(issuer) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(issuer)) throw new Usage(`$SAPWOOD_OIDC_ISSUER is an https URL (got ${issuer})`);
        if (!io.env.SAPWOOD_OIDC_CLIENT_ID) throw new Usage("$SAPWOOD_OIDC_ISSUER needs $SAPWOOD_OIDC_CLIENT_ID too");
        const config: OidcConfig = { issuer, clientId: io.env.SAPWOOD_OIDC_CLIENT_ID };
        if (io.env.SAPWOOD_OIDC_CLIENT_SECRET) config.clientSecret = io.env.SAPWOOD_OIDC_CLIENT_SECRET;
        if (io.env.SAPWOOD_OIDC_NAME) config.name = io.env.SAPWOOD_OIDC_NAME;
        if (io.env.SAPWOOD_OIDC_LOGIN_CLAIM) config.loginClaim = io.env.SAPWOOD_OIDC_LOGIN_CLAIM;
        options.oidc = new Oidc(config);
      }
      const web = p.values.web !== undefined ? resolve(io.cwd, p.values.web as string) : builtWeb(io.files);
      if (web !== null) {
        if (!existsSync(join(web, "index.html"))) throw new Usage(`No web app in ${web} (no index.html)`);
        options.web = web;
      }
      // MCP at /mcp, from the MCP package, loaded on the first request (it depends on this
      // package, so it's found by name at run time rather than imported, unless the caller
      // brings it, as the npm package's bundle does).
      let mcp: { serveMcp: McpHost } | undefined;
      const loadMcp = io.files?.mcp ?? (async () => {
        const name = "@thek42/sapwood-mcp/http";
        return (await import(name)) as { serveMcp: McpHost };
      });
      options.mcp = async (req, token, ctx) => {
        mcp ??= await loadMcp();
        return mcp.serveMcp(req, token, ctx);
      };
      const pluginsDir = (p.values.plugins as string | undefined) ?? io.env.SAPWOOD_PLUGINS;
      let plugins: TransformLoader | undefined;
      if (pluginsDir !== undefined) {
        const dir = resolve(io.cwd, pluginsDir);
        if (!existsSync(dir)) throw new Usage(`No plugins folder ${dir}`);
        plugins = transformLoader(dir, { confined: true });
      }
      const mode = (p.values.rust as string | undefined) ?? io.env.SAPWOOD_RUST_READS ?? "off";
      if (mode !== "off" && mode !== "on" && mode !== "check") throw new Usage(`--rust is off, on or check (got ${mode})`);
      const corePath = (p.values["rust-core"] as string | undefined) ?? io.env.SAPWOOD_RUST_CORE;
      const core = mode === "off" ? null : loadRustCore(corePath === undefined ? undefined : resolve(io.cwd, corePath));
      if (mode !== "off" && !core) throw new Usage(`The Rust core isn't ${corePath === undefined ? "built: npm run rust in the Sapwood folder" : `at ${corePath}`}`);
      const db = open(p.values);
      // On, the Rust core holds every project (core.ts); check, this one does and Rust's reads are compared.
      const repo = new Repo(db, { ...(plugins ? { plugins } : {}), core: mode === "on" ? rustCore(core!) : typescriptCore });
      if (!repo.initialized && io.env.SAPWOOD_INIT_ADMIN) {
        // First start on a host with no shell (a container): set up from the environment.
        const kind = io.env.SAPWOOD_INIT_PROJECT ?? "empty";
        if (kind !== "empty" && kind !== "krbsg") {
          db.close();
          throw new Usage(`$SAPWOOD_INIT_PROJECT is empty or krbsg (got ${kind})`);
        }
        const [schemaYaml, def] = kind === "krbsg" ? sample(io.files) : ["", { sheets: [] }];
        const doc = core ? rustProjectDoc(core, schemaYaml, def) : Sapwood.load(schemaYaml, def).doc;
        const u = new Auth(db).addUser(io.env.SAPWOOD_INIT_ADMIN, "admin", "sapwood-server");
        const c = repo.init(doc, u.login);
        io.out(`Started the project on main (commit ${c.id}, ${kind === "krbsg" ? "the KRBSG sample" : "empty"}), with ${u.login} as Admin.`);
      }
      if (!repo.initialized) {
        db.close();
        throw new RepoError("state", "This database has no project: run sapwood-server init first, or set $SAPWOOD_INIT_ADMIN for the server to start one");
      }
      const signup = io.env.SAPWOOD_SIGNUP_ROLE;
      if (signup !== undefined && signup !== "" && !(isRole(signup) && signup !== "admin")) {
        db.close();
        throw new Usage(`$SAPWOOD_SIGNUP_ROLE is viewer, editor or developer (got ${signup})`);
      }
      const auth = new Auth(db, { signupRole: signup ? (signup as Role) : null });
      const events = new Events(repo, auth);
      const rust = core && mode === "check" ? new RustReads(repo, { mode, core }) : null;
      const server = listen(createApp(repo, auth, { ...options, events, ...(rust ? { rust } : {}) }), { port, hostname });
      io.out(`Serving the Sapwood API on http://${hostname}:${port}/api`);
      io.out(web !== null ? `The web app is on http://${hostname}:${port}/` : "The web app isn't built, so only the API is served: run npm run build:web in the Sapwood folder.");
      if (options.oidc) io.out(`Single sign-on is on, as ${options.oidc.name}, with ${options.oidc.issuer}: the web, and sapwood login if it allows the device grant.`);
      io.out(
        !clientId
          ? `GitHub sign-in is off ($SAPWOOD_GITHUB_CLIENT_ID isn't set)${options.oidc ? "." : ": people need tokens from sapwood-server token."}`
          : `GitHub sign-in is on: sapwood login${options.github!.clientSecret ? ", and the web" : " (the web needs $SAPWOOD_GITHUB_CLIENT_SECRET too)"}.`,
      );
      if ((clientId || options.oidc) && auth.signupRole) io.out(`Sign-up is open: anyone who signs in becomes a ${auth.signupRole}.`);
      if (mode !== "off") io.out(mode === "on" ? "The Rust core holds the projects (--rust on)." : "The Rust core checks reads of branches (--rust check): differences are logged, and listed at /api/rust.");
      if (io.env.SAPWOOD_BACKUP) io.out(`Backups: ${io.env.SAPWOOD_BACKUP}.`);
      else io.out(`No backups are set up: sapwood-server backup makes one, or the Docker image can replicate with Litestream (${BACKUPS_DOC}). Set $SAPWOOD_BACKUP once they're in hand.`);
      return {
        close() {
          events.stop();
          server.close();
          db.close();
        },
      };
    }

    default:
      throw new Usage(`Unknown command ${cmd}`);
  }
}
