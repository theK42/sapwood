// The HTTP API (DESIGN §9.4): the Sapwood API's reads and writes as REST/JSON, plus
// branches, tasks and landing. Every /api request carries a bearer token (§11.3), or the
// session cookie a web sign-in sets; /auth has the GitHub sign-in routes (§11.1).
//
// Reads work at three places: a branch head (/api/branches/:b/…), a task's state
// (/api/tasks/:t/…) and any commit (/api/commits/:c/…). Writes only go into a task: one
// named in the path, or the caller's current task on a branch, made on first edit (§8.3).
// Branch names with a slash are URL-encoded in paths.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { serve, upgradeWebSocket, type ServerType, type WebSocketServerLike } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { WebSocketServer } from "ws";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  ApiError, checkOps, docToJson, ExportNeedsPlugins, ExportPluginError, ExportRefused, issuesQuery, needsDeveloper, OpError, PACK_OP_KINDS, readByName, ROWS_PAGE, Sapwood, type ReadArgs, type ReadName, type SearchLimits,
  type ApiErrorCode, type EntityName, type ExportFile, type JsonValue, type Patch,
  type RuleDef,
  type ExperimentState,
} from "@thek42/sapwood-core";
import { isRefusal, RustSapwood, type SentFile, type Served } from "@thek42/sapwood-core/node";
import { demand, isRole, type Auth, type Principal, type Role, type Scopes } from "./auth.ts";
import { Events } from "./events.ts";
import { oauthRoutes } from "./oauth.ts";
import type { GitHub } from "./github.ts";
import type { Oidc } from "./oidc.ts";
import type { Background } from "./background.ts";
import type { RustFile, RustReads } from "./rustreads.ts";
import { DIFF_LIMIT, RepoError, type Repo, type Resolutions, type TaskInfo, type TaskState } from "./repo.ts";

type Env = { Variables: { me: Principal; token: string; byCookie: boolean; free: () => Promise<void> } };
type C = Context<Env>;

interface Place {
  /** Its project, of either core. At a branch's head, it's got ready as it's asked for: not at all if the Rust core answers. */
  readonly s: Served;
  branch: string;
  /** At a branch's head, which the Rust core may answer for (rustreads.ts). */
  head?: true;
  files(allowInvalid: boolean, skipPlugins: boolean): Promise<SentFile[]>;
  /** At a task: the task, as it is once read (a read can rebase it). */
  task?: TaskInfo;
  /** Each experiment's state as landed on the branch, by name in lower case: at a task, its base's. Absent where all of it is landed. */
  landedExperiments?(): Map<string, ExperimentState>;
  /**
   * Have the event stream say when a long validation here is done: at a task. (Not at a head:
   * a task over the head shares its project, and a head and a task both watched would each
   * undo the other's progress while the task's changes call for reading every row again.)
   */
  watch?(): void;
}

const API_STATUS: Record<ApiErrorCode, number> = {
  "not-found": 404,
  ambiguous: 409,
  exists: 409,
  "unknown-type": 400,
  singleton: 400,
  "unknown-field": 400,
  "no-column": 409,
  formula: 409,
  "bad-value": 400,
  "no-sheet": 409,
  "bad-schema": 400,
  confirm: 409,
  "in-use": 409,
};

const REPO_STATUS = { "not-found": 404, exists: 409, conflict: 409, invalid: 422, state: 409, "bad-request": 400, forbidden: 403, upstream: 502, stale: 409 } as const;

export interface AppOptions {
  /** GitHub sign-in; without it, only tokens made with sapwood-server token work. */
  github?: GitHub;
  /** Sign-in with an OpenID Connect provider (Okta and the like), beside GitHub or instead of it. */
  oidc?: Oidc;
  /** Where browsers reach the server, for GitHub's redirect back (default: as the request came in). */
  publicUrl?: string;
  /** What /api/events sends from (default: made here, over `repo`). */
  events?: Events;
  /** The built web app's folder (packages/web/dist), served at every other path. */
  web?: string;
  /**
   * MCP, hosted at /mcp (the MCP package's serveMcp; injected, as that package depends on
   * this one): one request, as the token's owner, with this server's API in-process.
   */
  mcp?: McpHost;
  /** Reads of branches' heads by the Rust core, or checked with it (docs/rust-core.md). */
  rust?: RustReads;
}

export type McpHost = (req: Request, token: string, ctx: { base: string; api: (url: string, init?: RequestInit) => Promise<Response> }) => Promise<Response>;

const SESSION = "sapwood_session";
const STATE = "sapwood_oauth_state";
/** An OpenID Connect sign-in under way: its state, nonce and PKCE verifier. */
const OIDC_STATE = "sapwood_oidc_state";
const RETURN = "sapwood_return";
const SESSION_DAYS = 30;
/** A write by session cookie must carry this header, which a page on another site can't send. */
const CSRF_HEADER = "x-sapwood-request";

/** Serve the app over HTTP, with its WebSocket. `close` ends open sockets too. */
export function listen(app: Hono<Env>, opts: { port: number; hostname: string }): { server: ServerType; close(): void } {
  const wss = new WebSocketServer({ noServer: true });
  const server = serve({ fetch: app.fetch, port: opts.port, hostname: opts.hostname, websocket: { server: wss as unknown as WebSocketServerLike } }); // ws's types say noServer may be undefined
  return {
    server,
    close() {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.close();
    },
  };
}

export function createApp(repo: Repo, auth: Auth, opts: AppOptions = {}): Hono<Env> {
  const app = new Hono<Env>();

  app.onError((e, c) => {
    if (e instanceof ApiError) return c.json({ error: { code: e.code, message: e.message } }, API_STATUS[e.code] as 400);
    if (e instanceof RepoError) return c.json({ error: { code: e.code, message: e.message, ...(e.detail as object | undefined) } }, REPO_STATUS[e.code] as 400);
    if (e instanceof OpError) return c.json({ error: { code: "bad-op", message: e.message } }, 422);
    if (e instanceof ExportRefused) return c.json({ error: { code: "invalid", message: e.message, errors: e.validation.errors, warnings: e.validation.warnings } }, 422);
    if (e instanceof ExportNeedsPlugins) return c.json({ error: { code: "plugins", message: e.message, plugins: e.plugins } }, 422);
    if (e instanceof ExportPluginError) return c.json({ error: { code: "plugin", message: e.message, plugin: e.plugin } }, 422);
    console.error(e);
    return c.json({ error: { code: "internal", message: "Something went wrong on the server" } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: "not-found", message: `No route ${c.req.method} ${c.req.path}` } }, 404));

  app.get("/healthz", (c) => c.json({ ok: true, initialized: repo.initialized, github: !!opts.github, oidc: opts.oidc?.name ?? null }));

  // ------------------------------------------------------------ signing in

  const github = (): GitHub => {
    if (!opts.github) throw new RepoError("state", "This server has no GitHub sign-in set up: ask its admin for a token instead");
    return opts.github;
  };
  const base = (c: C) => (opts.publicUrl ?? new URL(c.req.url).origin).replace(/\/+$/, "");
  const callback = (c: C) => `${base(c)}/auth/github/callback`;
  const secure = (c: C) => base(c).startsWith("https:");

  const same = (want: string, got: string) => want.length > 0 && want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got));
  /** Where to come back to after signing in (a page here only), such as a connector's sign-in. */
  const keepReturn = (c: C) => {
    const back = c.req.query("return");
    if (back && /^\/(?!\/)/.test(back)) setCookie(c, RETURN, back, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/auth", maxAge: 600 });
  };
  /** Signed in on the web: a session cookie, and back where they came from. */
  const signedIn = (c: C, u: { login: string }) => {
    const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
    const { token } = auth.createToken(u.login, { name: "Web sign-in", expires }, u.login);
    setCookie(c, SESSION, token, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/", maxAge: SESSION_DAYS * 86_400 });
    const back = getCookie(c, RETURN);
    deleteCookie(c, RETURN, { path: "/auth" });
    return c.redirect(back && /^\/(?!\/)/.test(back) ? back : "/");
  };
  /** Back to the sign-in page, which says why (not a user yet: their request has gone in). */
  const refused = (c: C, e: unknown) => {
    if (e instanceof RepoError && e.code === "forbidden") return c.redirect(`/?signin=${encodeURIComponent(e.message)}`);
    throw e;
  };

  /**
   * The device flow, for the CLI: a code to enter at the provider, then poll for a token. By
   * the OpenID Connect provider where it offers the flow, else GitHub. The device code given
   * out says which.
   */
  const deviceBy = async (): Promise<"oidc" | "github"> => {
    if (opts.oidc && (!opts.github || (await opts.oidc.hasDevice()))) return "oidc";
    github();
    return "github";
  };
  app.post("/auth/device", async (c) => {
    const by = await deviceBy();
    const d = by === "oidc" ? await opts.oidc!.startDevice() : await github().startDevice();
    return c.json({ ...d, device: `${by}:${d.device}`, provider: by === "oidc" ? opts.oidc!.name : "GitHub" });
  });
  app.post("/auth/device/token", async (c) => {
    const b = await body(c);
    const given = str(b.device, "device");
    const name = b.name === undefined ? "sapwood login" : str(b.name, "name");
    // Device codes from before they said whose they were are GitHub's.
    const [by, device] = /^(oidc|github):/.test(given) ? [given.slice(0, given.indexOf(":")), given.slice(given.indexOf(":") + 1)] : ["github", given];
    let u: ReturnType<typeof auth.signIn>;
    if (by === "oidc") {
      if (!opts.oidc) throw new RepoError("state", "This server has no single sign-on set up: ask its admin for a token instead");
      const r = await opts.oidc.pollDevice(device);
      if ("pending" in r) return c.json({ pending: true, interval: r.interval ?? null }, 202);
      u = auth.signInOidc({ issuer: opts.oidc.issuer, ...r.user }, "device");
    } else {
      const r = await github().pollDevice(device);
      if ("pending" in r) return c.json({ pending: true, interval: r.interval ?? null }, 202);
      u = auth.signIn(await github().user(r.token), "device");
    }
    const { token, info } = auth.createToken(u.login, { name }, u.login);
    return c.json({ token, id: info.id, login: u.login, role: u.role }, 201);
  });
  /** The web flow: off to GitHub, and back to a session cookie. */
  app.get("/auth/github", (c) => {
    const gh = github();
    const state = randomBytes(18).toString("base64url");
    setCookie(c, STATE, state, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/auth", maxAge: 600 });
    keepReturn(c);
    return c.redirect(gh.authorizeUrl(state, callback(c)));
  });
  app.get("/auth/github/callback", async (c) => {
    const gh = github();
    const want = getCookie(c, STATE) ?? "";
    const got = c.req.query("state") ?? "";
    deleteCookie(c, STATE, { path: "/auth" });
    if (!same(want, got)) throw new RepoError("forbidden", "This sign-in didn't start here, or took too long: try again");
    const code = c.req.query("code");
    if (!code) throw new RepoError("forbidden", "GitHub didn't sign you in");
    try {
      return signedIn(c, auth.signIn(await gh.user(await gh.exchangeCode(code, callback(c))), "web"));
    } catch (e) {
      return refused(c, e);
    }
  });

  /** The web flow by OpenID Connect: off to the provider (code flow, PKCE), and back to a session cookie. */
  const oidc = (): Oidc => {
    if (!opts.oidc) throw new RepoError("state", "This server has no single sign-on set up: ask its admin for a token instead");
    return opts.oidc;
  };
  const oidcCallback = (c: C) => `${base(c)}/auth/oidc/callback`;
  app.get("/auth/oidc", async (c) => {
    const o = oidc();
    const r = () => randomBytes(24).toString("base64url");
    const flow = { state: r(), nonce: r(), verifier: r() + r() };
    const challenge = createHash("sha256").update(flow.verifier).digest("base64url");
    const to = await o.authorizeUrl({ state: flow.state, nonce: flow.nonce, challenge, redirectUri: oidcCallback(c) });
    setCookie(c, OIDC_STATE, `${flow.state}.${flow.nonce}.${flow.verifier}`, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/auth", maxAge: 600 });
    keepReturn(c);
    return c.redirect(to);
  });
  app.get("/auth/oidc/callback", async (c) => {
    const o = oidc();
    const [state = "", nonce = "", verifier = ""] = (getCookie(c, OIDC_STATE) ?? "").split(".");
    deleteCookie(c, OIDC_STATE, { path: "/auth" });
    if (!same(state, c.req.query("state") ?? "")) throw new RepoError("forbidden", "This sign-in didn't start here, or took too long: try again");
    const code = c.req.query("code");
    try {
      if (!code) {
        const why = c.req.query("error_description") ?? c.req.query("error");
        throw new RepoError("forbidden", `${o.name} didn't sign you in${why ? `: ${why}` : ""}`);
      }
      const who = await o.signInByCode({ code, redirectUri: oidcCallback(c), verifier, nonce });
      return signedIn(c, auth.signInOidc({ issuer: o.issuer, ...who }, "web"));
    } catch (e) {
      return refused(c, e);
    }
  });
  /**
   * Sign the browser in with a Sapwood token, for servers without GitHub sign-in: the session
   * is a new token, able to do no more than the one given, for 30 days at most. Needs the
   * write header, so a page on another site can't sign you in as someone else.
   */
  app.post("/auth/token", async (c) => {
    if (c.req.header(CSRF_HEADER) !== "1") throw new RepoError("forbidden", `Signing in needs the header ${CSRF_HEADER}: 1`);
    const b = await body(c);
    const p = typeof b.token === "string" ? auth.authenticate(b.token.trim()) : null;
    if (!p) return c.json({ error: { code: "unauthenticated", message: "That token doesn't work here: it may be mistyped, revoked or expired" } }, 401);
    const given = auth.token(p.token).expires;
    const most = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
    const expires = given !== null && given < most ? given : most;
    const { token } = auth.createToken(p.login, { name: "Web sign-in", scopes: p.scopes, expires }, p.login);
    setCookie(c, SESSION, token, { httpOnly: true, secure: secure(c), sameSite: "Lax", path: "/", maxAge: Math.floor((Date.parse(expires) - Date.now()) / 1000) });
    return c.json({ login: p.login, role: p.role });
  });
  app.post("/auth/logout", (c) => {
    const session = getCookie(c, SESSION);
    const p = session ? auth.authenticate(session) : null;
    if (p) auth.revokeToken(p.token, p.login);
    deleteCookie(c, SESSION, { path: "/" });
    return c.json({ signedOut: !!p });
  });

  /**
   * MCP, hosted (DESIGN §9.4), for Claude's custom connectors and other remote MCP clients.
   * By bearer token only, never the session cookie; without one, the answer says where to
   * find how to get one (OAuth, for connectors).
   */
  oauthRoutes(app, { db: auth.db, auth, base, session: SESSION, github: !!opts.github, oidc: opts.oidc?.name ?? null });

  app.all("/mcp", async (c) => {
    if (!opts.mcp) return c.json({ error: { code: "not-found", message: "This server doesn't host MCP" } }, 404);
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    const p = m ? auth.authenticate(m[1]!) : null;
    if (!m || !p) {
      c.header("WWW-Authenticate", `Bearer realm="sapwood", resource_metadata="${base(c)}/.well-known/oauth-protected-resource/mcp"`);
      return c.json({ error: { code: "unauthenticated", message: "Connect with a Sapwood token (Authorization: Bearer swd_…), or sign in through the connector" } }, 401);
    }
    return opts.mcp(c.req.raw, m[1]!, { base: base(c), api: (url, init) => Promise.resolve(app.fetch(new Request(url, init))) });
  });

  app.use("/api/*", async (c, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    let me = m ? auth.authenticate(m[1]!) : null;
    let token = m?.[1] ?? "";
    if (!m) {
      const session = getCookie(c, SESSION);
      me = session ? auth.authenticate(session) : null;
      token = session ?? "";
      if (me && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && c.req.header(CSRF_HEADER) !== "1")
        return c.json({ error: { code: "forbidden", message: `A write with a session cookie needs the header ${CSRF_HEADER}: 1` } }, 403);
    }
    if (!me) {
      c.header("WWW-Authenticate", 'Bearer realm="sapwood"');
      return c.json({ error: { code: "unauthenticated", message: "Pass a Sapwood token: Authorization: Bearer swd_…" } }, 401);
    }
    c.set("me", me);
    c.set("token", token);
    c.set("byCookie", !m);
    // What reads or changes a project (a branch's, a task's, a commit's) waits while exclusive
    // work holds them (Background.exclusive): here, and again after reading a body, which yields.
    const free = /^\/api\/(branches|tasks|commits)(\/|$)/.test(c.req.path) ? () => repo.background.free() : () => Promise.resolve();
    c.set("free", free);
    await free();
    await next();
  });

  const me = (c: C) => c.get("me");
  const may = (c: C, need: Role, action: "read" | "write" | "land", branch: string) => demand(me(c), need, action, branch);

  // ------------------------------------------------------------ events

  const events = opts.events ?? new Events(repo, auth);

  /**
   * The WebSocket: what changes on the branches you may read (or those in ?branch=, which
   * repeats), as JSON messages. A browser signs in with its session cookie, which only a
   * page from this server may use here (a page on another site would send its own origin).
   */
  app.get("/api/events", async (c, next) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
      return c.json({ error: { code: "bad-request", message: "This is a WebSocket: connect with one" } }, 426);
    if (c.get("byCookie") && c.req.header("origin") !== new URL(base(c)).origin)
      return c.json({ error: { code: "forbidden", message: "Events by session cookie only for pages from this server" } }, 403);
    const asked = c.req.queries("branch");
    for (const b of asked ?? []) may(c, "viewer", "read", repo.branch(b).name);
    let stop = () => {};
    return upgradeWebSocket(c, {
      onOpen: (_e, ws) => {
        stop = events.add({
          token: c.get("token"),
          principal: me(c),
          branches: asked ? new Set(asked) : null,
          send: (text) => ws.send(text),
          close: (code, reason) => ws.close(code, reason),
        });
      },
      onClose: () => stop(),
    });
  });

  // ------------------------------------------------------------ who, users, tokens

  app.get("/api/me", (c) => c.json({ login: me(c).login, role: me(c).role, scopes: me(c).scopes, token: me(c).token }));

  app.get("/api/users", (c) => {
    demand(me(c), "admin");
    return c.json(auth.users());
  });
  app.post("/api/users", async (c) => {
    demand(me(c), "admin", "write");
    const b = await body(c);
    return c.json(auth.addUser(str(b.login, "login"), role(b.role), me(c).login), 201);
  });
  app.patch("/api/users/:login", async (c) => {
    demand(me(c), "admin", "write");
    const b = await body(c);
    return c.json(auth.setRole(c.req.param("login"), role(b.role), me(c).login));
  });
  app.delete("/api/users/:login", (c) => {
    demand(me(c), "admin", "write");
    return c.json(auth.removeUser(c.req.param("login"), me(c).login));
  });
  /** Who signed in with GitHub but isn't a user: asking for access (an Admin's). */
  app.get("/api/access-requests", (c) => {
    demand(me(c), "admin");
    return c.json(auth.accessRequests());
  });
  app.delete("/api/access-requests/:login", (c) => {
    demand(me(c), "admin", "write");
    auth.dismissRequest(c.req.param("login"), me(c).login);
    return c.json({ dismissed: true });
  });
  /** The audit log, newest first (an Admin's): `?limit=` (at most 500) and `?before=` an entry's id. */
  app.get("/api/audit", (c) => {
    demand(me(c), "admin");
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
    const before = c.req.query("before");
    return c.json(auth.auditLog(limit, before === undefined ? undefined : Number(before)));
  });

  /** Your tokens; everyone's with `?all=1`, for an Admin. */
  app.get("/api/tokens", (c) => {
    if (c.req.query("all") === "1") {
      demand(me(c), "admin");
      return c.json(auth.allTokens());
    }
    return c.json(auth.tokens(me(c).login));
  });
  /** A new token for yourself, at most as able as the token asking for it. */
  app.post("/api/tokens", async (c) => {
    const p = me(c);
    demand(p, "viewer", "write");
    const b = await body(c);
    const asked = (b.scopes ?? {}) as Scopes;
    const scopes: Scopes = { ...p.scopes, ...asked };
    if (p.scopes.readOnly) scopes.readOnly = true;
    if (p.scopes.noLand) scopes.noLand = true;
    if (p.scopes.branches) scopes.branches = (asked.branches ?? p.scopes.branches).filter((x) => p.scopes.branches!.includes(x));
    if (p.scopes.role && (!asked.role || roleRank(asked.role) > roleRank(p.scopes.role))) scopes.role = p.scopes.role;
    const made = auth.createToken(p.login, { name: str(b.name, "name"), scopes, expires: (b.expires as string | undefined) ?? null }, p.login);
    return c.json(made, 201);
  });
  app.delete("/api/tokens/:id", (c) => {
    const p = me(c);
    const t = auth.token(Number(c.req.param("id")));
    if (t.user !== p.login) demand(p, "admin", "write");
    return c.json(auth.revokeToken(t.id, p.login));
  });

  // ------------------------------------------------------------ branches and commits

  app.get("/api/branches", (c) => {
    const p = me(c);
    return c.json(repo.branches(c.req.query("archived") === "1").filter((b) => !p.scopes.branches || p.scopes.branches.includes(b.name)));
  });
  app.post("/api/branches", async (c) => {
    const b = await body(c);
    const name = str(b.name, "name");
    const from = b.from === undefined ? "main" : str(b.from, "from");
    may(c, "editor", "write", name);
    may(c, "viewer", "read", from);
    return c.json(repo.createBranch(name, from, me(c).login), 201);
  });
  app.get("/api/branches/:b", (c) => {
    const b = c.req.param("b");
    may(c, "viewer", "read", b);
    return c.json(repo.branch(b));
  });
  /** Bring a discarded branch back. */
  app.post("/api/branches/:b/undiscard", (c) => {
    const b = c.req.param("b");
    may(c, "editor", "write", b);
    return c.json(repo.restoreBranch(b, me(c).login));
  });
  app.delete("/api/branches/:b", (c) => {
    const b = c.req.param("b");
    may(c, "editor", "write", b);
    return c.json(repo.discardBranch(b, me(c).login));
  });
  /** How the branch stands against its parent: behind, ahead, and what a sync would conflict on. */
  app.get("/api/branches/:b/compare", (c) => {
    const b = c.req.param("b");
    may(c, "viewer", "read", b);
    return c.json(repo.compare(b));
  });
  /** Bring the parent's changes into the branch. Like a land, on the branch. */
  app.post("/api/branches/:b/sync", async (c) => {
    const b = c.req.param("b");
    may(c, "editor", "land", b);
    const parent = repo.branch(b).parent;
    if (parent !== null) may(c, "viewer", "read", parent);
    const body_ = await body(c, true);
    return c.json(repo.sync(b, me(c).login, { resolutions: resolutions(body_.resolutions) }));
  });
  /** Merge the branch into its parent (syncing it first if the parent moved on). Like a land, on the parent. */
  app.post("/api/branches/:b/merge", async (c) => {
    const b = c.req.param("b");
    const parent = repo.branch(b).parent;
    may(c, "editor", "land", b);
    if (parent !== null) may(c, "editor", "land", parent);
    const body_ = await body(c, true);
    const opts: Parameters<Repo["merge"]>[2] = { resolutions: resolutions(body_.resolutions) };
    if (body_.message !== undefined) opts.message = str(body_.message, "message");
    return c.json(repo.merge(b, me(c).login, opts), 201);
  });
  app.get("/api/branches/:b/commits", (c) => {
    const b = c.req.param("b");
    may(c, "viewer", "read", b);
    return c.json(repo.log(b, Math.min(Number(c.req.query("limit") ?? 50) || 50, 1000)));
  });
  /**
   * An entity's history on the branch (DESIGN §8.7), newest first: each commit that changed it,
   * before and after; `older` commits further back weren't read, quick to read as they aren't:
   * `?from=` the answer's `next` reads them (slowly: a project built).
   */
  app.get("/api/branches/:b/history/entities/:id", (c) => {
    const b = c.req.param("b");
    may(c, "viewer", "read", b);
    return c.json(repo.entityHistory(b, c.req.param("id")!, Math.min(Number(c.req.query("limit") ?? 50) || 50, 500), c.req.query("from") || undefined));
  });
  /** A cell's history on the branch, by stable IDs: `?sheet=&row=&col=`, and `from` as an entity's. */
  app.get("/api/branches/:b/history/cell", (c) => {
    const b = c.req.param("b");
    may(c, "viewer", "read", b);
    const q = (k: string) => {
      const v = c.req.query(k);
      if (!v) throw new RepoError("bad-request", `Say which cell: ${k} is missing`);
      return v;
    };
    return c.json(repo.cellHistory(b, q("sheet"), q("row"), q("col"), Math.min(Number(c.req.query("limit") ?? 50) || 50, 500), c.req.query("from") || undefined));
  });
  /** What a commit changed against its first parent: `?limit=` entities and cells per sheet at most. */
  app.get("/api/commits/:c/diff", (c) => {
    const info = repo.commit(c.req.param("c"));
    may(c, "viewer", "read", info.branch);
    return c.json(repo.commitDiff(info.id, diffLimit(c.req.query("limit"))));
  });
  app.get("/api/commits/:c", (c) => {
    const info = repo.commit(c.req.param("c"));
    may(c, "viewer", "read", info.branch);
    return c.json({ ...info, ops: repo.commitOps(info.id) });
  });
  /** Revert a commit: a new task, your current one, with the commit's inverse. On the commit's branch unless `branch` says. */
  app.post("/api/commits/:c/revert", async (c) => {
    const info = repo.commit(c.req.param("c"));
    may(c, "viewer", "read", info.branch);
    const b = await body(c, true);
    const branch = b.branch === undefined ? info.branch : str(b.branch, "branch");
    may(c, "editor", "write", branch);
    return c.json(repo.revert(info.id, me(c).login, { branch }), 201);
  });
  /** Restore the branch to an earlier commit on it: a new task, your current one, taking it back to that state. */
  app.post("/api/branches/:b/restore", async (c) => {
    const branch = c.req.param("b");
    may(c, "editor", "write", branch);
    const b = await body(c);
    return c.json(repo.restore(branch, str(b.commit, "commit"), me(c).login), 201);
  });

  // ------------------------------------------------------------ tasks

  app.get("/api/branches/:b/tasks", (c) => {
    const branch = c.req.param("b");
    may(c, "viewer", "read", branch);
    const state = c.req.query("state") as TaskState | undefined;
    const owner = c.req.query("owner");
    const filter: Parameters<Repo["tasks"]>[0] = { branch };
    if (state !== undefined) filter.state = state;
    if (owner !== undefined) filter.owner = owner.toLowerCase();
    return c.json(repo.tasks(filter));
  });
  app.post("/api/branches/:b/tasks", async (c) => {
    const branch = c.req.param("b");
    may(c, "editor", "write", branch);
    const b = await body(c);
    return c.json(repo.createTask(branch, me(c).login, b.name === undefined ? null : str(b.name, "name")), 201);
  });
  app.get("/api/branches/:b/tasks/current", (c) => {
    const branch = c.req.param("b");
    may(c, "viewer", "read", branch);
    repo.branch(branch);
    return c.json(repo.currentTask(branch, me(c).login, false));
  });

  const task = (c: C) => {
    const id = Number(c.req.param("t"));
    if (!Number.isInteger(id)) throw new RepoError("not-found", `No task ${c.req.param("t")}`);
    return repo.task(id);
  };

  app.get("/api/tasks/:t", (c) => {
    const t = task(c);
    may(c, "viewer", "read", t.branch);
    return c.json(repo.status(t.id));
  });
  /** What a task changes against the commit it's based on: `?limit=` entities and cells per sheet at most. */
  app.get("/api/tasks/:t/diff", (c) => {
    const t = task(c);
    may(c, "viewer", "read", t.branch);
    return c.json(repo.taskDiff(t.id, diffLimit(c.req.query("limit"))));
  });
  app.get("/api/tasks/:t/ops", (c) => {
    const t = task(c);
    may(c, "viewer", "read", t.branch);
    return c.json(repo.taskOps(t.id));
  });
  app.patch("/api/tasks/:t", async (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    const b = await body(c);
    return c.json(repo.renameTask(t.id, me(c).login, b.name === null ? null : str(b.name, "name")));
  });
  /** `{ rev }` (optional) refuses it if the task changed since; the answer has the ops it applied. */
  for (const verb of ["undo", "redo"] as const)
    app.post(`/api/tasks/:t/${verb}`, async (c) => {
      const t = task(c);
      may(c, "editor", "write", t.branch);
      const b = await body(c, true);
      const ops = repo[verb === "undo" ? "undoChange" : "redoChange"](t.id, me(c).login, revOf(b));
      return c.json({ done: ops !== null, ops: ops ?? [], task: repo.task(t.id) });
    });
  app.post("/api/tasks/:t/switch", (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    return c.json(repo.switchTask(t.id, me(c).login));
  });
  app.post("/api/tasks/:t/abandon", (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    return c.json(repo.abandon(t.id, me(c).login));
  });
  app.post("/api/tasks/:t/reopen", (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    return c.json(repo.reopen(t.id, me(c).login));
  });
  app.post("/api/tasks/:t/rebase", async (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    const b = await body(c, true);
    return c.json(repo.rebaseTask(t.id, me(c).login, resolutions(b.resolutions)));
  });
  /** Any Editor may land a task (§11.2: permissions were checked as its ops were written). */
  app.post("/api/tasks/:t/land", async (c) => {
    const t = task(c);
    may(c, "editor", "land", t.branch);
    const b = await body(c, true);
    const opts: Parameters<Repo["land"]>[2] = { resolutions: resolutions(b.resolutions) };
    if (b.message !== undefined) opts.message = str(b.message, "message");
    return c.json(repo.land(t.id, me(c).login, opts), 201);
  });

  // ------------------------------------------------------------ writes

  /**
   * Patches (the patch-file lines of §9.4), all or nothing, as one change in the task: a list,
   * or `{ patches, rev }`. With `rev`, refused (409 stale) if the task changed since, as the
   * grid's edits by position are (`sheet` patches, DESIGN §12.4 step 5).
   */
  const patches = async (c: C, id: number) => {
    const b = await body(c);
    const list = Array.isArray(b) ? b : b.patches;
    if (!Array.isArray(list)) throw new RepoError("bad-request", "Send a list of patches, or { patches: [...] }");
    // Making, renaming, moving, ordering and deleting packs is a Developer's (DESIGN §11.2); sheets are an Editor's.
    if (list.some((x) => ["createPack", "renamePack", "movePack", "orderPack", "deletePack"].includes(String((x as { op?: unknown } | null)?.op)))) may(c, "developer", "write", repo.task(id).branch);
    // A wizard that makes packs is a Developer's to run, unless its step allows Editors (DESIGN §9.3).
    const wizards = repo.view(id).resolved.schema.wizards;
    for (const x of list as { op?: unknown; wizard?: unknown }[])
      if (x?.op === "runWizard") {
        const w = wizards.find((y) => y.name === x.wizard);
        if (w && needsDeveloper(w)) may(c, "developer", "write", repo.task(id).branch);
      }
    const change = repo.write(id, me(c).login, (s) => s.apply(list as Patch[]), Array.isArray(b) ? undefined : revOf(b));
    return c.json({ task: repo.task(id), ops: change.ops.length, formulas: change.formulas });
  };
  const schema = async (c: C, id: number) => {
    const b = await body(c);
    const change = repo.write(id, me(c).login, (s) => s.applySchema(str(b.yaml, "yaml"), { force: b.force === true }));
    return c.json({ task: repo.task(id), ops: change.ops.length, formulas: change.formulas, rules: change.rules, scratch: change.scratch, notes: change.notes });
  };

  /**
   * Ops straight into a task (DESIGN §8.1), as one change: what the web app sends, having
   * applied them to its own copy. `{ ops, rev }`: with `rev`, refused (409 stale) if the task
   * changed since, so the client reloads rather than diverging. Schema ops aren't taken here.
   */
  app.post("/api/tasks/:t/ops", async (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    const b = await body(c);
    const ops = checkOps(b.ops);
    if (ops.some((o) => PACK_OP_KINDS.has(o.kind))) may(c, "developer", "write", t.branch);
    const change = repo.write(t.id, me(c).login, (s) => s.applyOps(ops), revOf(b));
    return c.json({ task: repo.task(t.id), ops: change.ops.length });
  });
  app.post("/api/tasks/:t/patches", (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    return patches(c, t.id);
  });
  app.post("/api/tasks/:t/schema", (c) => {
    const t = task(c);
    may(c, "developer", "write", t.branch);
    return schema(c, t.id);
  });
  app.post("/api/branches/:b/patches", (c) => {
    const b = c.req.param("b");
    may(c, "editor", "write", b);
    return patches(c, repo.currentTask(b, me(c).login)!.id);
  });
  /** A translator's file back in (DESIGN §15.5): `{ text, format? }` (csv or xliff), as one change; what it did is `report`. */
  const translations = async (c: C, id: number) => {
    const b = await body(c);
    const format = b.format === undefined ? undefined : str(b.format, "format");
    if (format !== undefined && format !== "csv" && format !== "xliff") throw new ApiError("bad-value", 'format is "csv" or "xliff"');
    let report: unknown;
    const change = repo.write(id, me(c).login, (s) => {
      const r = s.importTranslations(c.req.param("locale")!, str(b.text, "text"), format === undefined ? {} : { format });
      report = r.report;
      return r;
    });
    return c.json({ task: repo.task(id), ops: change.ops.length, report });
  };
  app.post("/api/tasks/:t/translations/:locale", (c) => {
    const t = task(c);
    may(c, "editor", "write", t.branch);
    return translations(c, t.id);
  });
  app.post("/api/branches/:b/translations/:locale", (c) => {
    const b = c.req.param("b");
    may(c, "editor", "write", b);
    return translations(c, repo.currentTask(b, me(c).login)!.id);
  });
  app.post("/api/branches/:b/schema", (c) => {
    const b = c.req.param("b");
    may(c, "developer", "write", b);
    return schema(c, repo.currentTask(b, me(c).login)!.id);
  });

  // ------------------------------------------------------------ reads, at a head, a task or a commit

  if (opts.web) serveWeb(app, opts.web);

  /** What the Rust core is doing here, for those running the server (docs/rust-core.md): `{mode: "off"}`, or RustStatus. */
  app.get("/api/rust", (c) => {
    demand(c.get("me"), "admin");
    return c.json(opts.rust ? opts.rust.status() : { mode: "off" });
  });

  reads(app, "/api/branches/:b", repo.background, (c) => {
    const branch = c.req.param("b")!;
    may(c, "viewer", "read", branch);
    return {
      get s() {
        return repo.head(branch);
      },
      branch,
      head: true,
      files: (any, plain) => repo.headExport(branch, any, plain),
    };
  }, opts.rust);
  reads(app, "/api/tasks/:t", repo.background, (c) => {
    const t = task(c);
    may(c, "viewer", "read", t.branch);
    const s = repo.view(t.id);
    return {
      s,
      branch: t.branch,
      task: repo.task(t.id),
      files: (any, plain) => repo.exportOf(s, { branch: t.branch, allowInvalid: any, skipPlugins: plain }),
      watch: () => events.watchValidation(t.id),
      landedExperiments: () => repo.state(repo.task(t.id).base).experiments() as Map<string, ExperimentState>,
    };
  });
  reads(app, "/api/commits/:c", repo.background, (c) => {
    const info = repo.commit(c.req.param("c")!);
    may(c, "viewer", "read", info.branch);
    const s = repo.at(info.id);
    return { s, branch: info.branch, files: (any, plain) => repo.exportOf(s, { branch: info.branch, commit: info.id, allowInvalid: any, skipPlugins: plain }) };
  });

  return app;
}

/** How long a cell search runs before letting other requests in. */
const SEARCH_SLICE_MS = 20;

function reads(app: Hono<Env>, prefix: string, background: Background, place: (c: C) => Place, rust?: RustReads): void {
  /** Run a long validation that's due in the background; the event stream says when it's done. */
  const want = (p: Place) => (background.want(p.s), p.watch?.());
  const due = (r: unknown): boolean => (Array.isArray(r) ? r.some(due) : typeof r === "object" && r !== null && "validating" in r && !!r.validating);
  /**
   * A read that either core answers: Rust's copy of a branch's head if it's to and can, else
   * this one (`here`: readByName unless it says otherwise), which Rust may be asked the same as
   * to check. One that needs a long validation says how far it has got, and has it run.
   */
  const answer = async (c: C, name: ReadName, args: ReadArgs, here: (p: Place) => unknown = (p) => (p.s instanceof RustSapwood ? p.s.read(name, args as Record<string, unknown>) : readByName(p.s as Sapwood, name, args))): Promise<Response> => {
    const r = await byRust(c, name, args);
    if (r) return c.body(r as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "application/json" });
    const p = place(c);
    const v = checked(p, name, args, () => here(p));
    if (due(v)) want(p);
    return c.json(v as JsonValue, name === "validate" && due(v) ? 202 : 200);
  };
  /** Rust's answer, as JSON, if it's the one to give it: a refusal is thrown as here. */
  const byRust = async (c: C, name: ReadName, args: ReadArgs): Promise<Uint8Array | null> => {
    const p = place(c);
    if (p.s instanceof RustSapwood) {
      // The Rust core's project: read off Node's thread.
      const r = await p.s.ask(name, args as Record<string, unknown>);
      if (isRefusal(r)) throw new ApiError(r.code as ApiErrorCode, r.message);
      return r;
    }
    if (rust?.mode !== "on" || !p.head) return null;
    const r = await rust.ask(p.branch, name, args);
    if (r && isRefusal(r)) throw new ApiError(r.code as ApiErrorCode, r.message);
    if (!r) await background.free(); // what's read here waits its turn again
    return r;
  };
  /** An answer given here, which Rust is asked too if it's to be checked. */
  const checked = <T>(p: Place, name: ReadName, args: ReadArgs, read: () => T): T => {
    const check = rust?.mode === "check" && p.head ? rust : undefined;
    try {
      const v = read();
      if (check && !due(v)) check.check(p.branch, name, args, JSON.stringify(v));
      return v;
    } catch (e) {
      if (check && e instanceof ApiError) check.check(p.branch, name, args, { code: e.code, message: e.message });
      throw e;
    }
  };
  /** The whole document (DocJson), for a client that keeps its own copy; at a task, with the task. */
  app.get(`${prefix}/doc`, (c) => {
    const p = place(c);
    return c.json({ doc: (p.s instanceof RustSapwood ? JSON.parse(p.s.state.json()) : docToJson(p.s.doc)) as JsonValue, ...(p.task ? { task: p.task } : {}) });
  });
  /**
   * What the web app reads of a large project, rather than the whole document (DESIGN §12.4
   * step 5): the project without its rows (its shape, named by a hash, `shape`, and left out
   * when `?shape=` says the client has it), with counts; and a sheet's rows a window at a time,
   * `?from=&count=` (0-based, at most ROWS_PAGE), as the grid shows them. While a full
   * validation is due, both say how far it has got rather than give issues, and it's run in
   * the background.
   */
  app.get(`${prefix}/outline`, async (c) => {
    const r = await byRust(c, "outline", { shape: c.req.query("shape") ?? "" });
    const p = place(c);
    // At a task, with the task (as below).
    if (r && p.task) return c.json({ ...(JSON.parse(Buffer.from(r).toString()) as Record<string, JsonValue>), task: p.task as unknown as JsonValue });
    if (r) return c.body(r as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "application/json" });
    const o = p.s.outline();
    if (!("validating" in o.validation)) checked(p, "outline", {}, () => o);
    if ("validating" in o.validation) want(p);
    // Its shape named by a hash; left out if the client has it (`?shape=`): a head and its tasks, and most edits, share one.
    const { doc, ...counts } = o;
    const shape = createHash("sha256").update(JSON.stringify(doc)).digest("base64url").slice(0, 22);
    const sent = c.req.query("shape") === shape ? { ...counts, shape } : { ...counts, doc, shape };
    // At a task, the task: its revision is what the client's edits by position were made on.
    return c.json({ ...sent, ...(p.task ? { task: p.task } : {}) });
  });
  app.get(`${prefix}/sheets/:sheet/rows`, (c) =>
    answer(c, "rows", { sheet: c.req.param("sheet")!, from: Number(c.req.query("from") ?? 0), count: Number(c.req.query("count") ?? ROWS_PAGE) }),
  );
  /** The issues as the web app's panel lists them: `?offset=&limit=&level=&sheet=<id>`. */
  app.get(`${prefix}/issue-rows`, (c) => answer(c, "issueRows", { ...issuesQuery(c.req.query()) }));
  /** The variants page (§15.8): dimensions, their values' states, and what depends on each. */
  // Both need the validation: while a full one is due, how far it has got (`wait=1`: wait for it).
  app.get(`${prefix}/variants`, (c) => {
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.variants());
  });
  /** The experiments (§15.6): each one's state, its arms and what they change, and their issues. */
  app.get(`${prefix}/experiments`, (c) => {
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    const x = p.s.experiments();
    const landed = p.landedExperiments?.();
    for (const e of x.experiments) e.landed = landed ? (landed.get(e.name.toLowerCase()) ?? null) : e.state;
    return c.json(x);
  });
  /** What archiving an experiment would do (§15.6): `?experiment=&winner=`. */
  app.get(`${prefix}/experiments/archive-preview`, (c) => {
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.previewArchive(c.req.query("experiment") ?? "", c.req.query("winner") ?? ""));
  });
  /** What retiring a value would do: `?dimension=&value=`. */
  app.get(`${prefix}/variants/retire-preview`, (c) => {
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.previewRetire(c.req.query("dimension") ?? "", c.req.query("value") ?? ""));
  });
  /** Where an ID is defined and used, for the references panel. */
  app.get(`${prefix}/refs/:id`, (c) => answer(c, "refs", { id: c.req.param("id")!, type: c.req.query("type") || undefined, wait: c.req.query("wait") === "1" }));
  /** What experiment arms change on a sheet (§15.6): the grid outlines it. */
  app.get(`${prefix}/sheets/:sheet/arm-marks`, (c) => c.json(place(c).s.armMarks(c.req.param("sheet")!)));
  /** What a cell defines and names: `?row=&col=`, 0-based. */
  app.get(`${prefix}/sheets/:sheet/ids-at`, (c) => {
    const row = Number(c.req.query("row")), col = Number(c.req.query("col"));
    if (!Number.isInteger(row) || !Number.isInteger(col)) throw new ApiError("bad-value", "row and col must be whole numbers");
    return answer(c, "idsAt", { sheet: c.req.param("sheet")!, row, col });
  });
  /** Types, sheets and entities by name, as the top bar's search lists them: `?q=&types=&sheets=&entities=` (how many of each). */
  app.get(`${prefix}/search`, (c) => {
    const limits: Partial<SearchLimits> = {};
    for (const k of ["types", "sheets", "entities"] as const) {
      const v = c.req.query(k);
      if (v === undefined) continue;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new ApiError("bad-value", `${k} must be a whole number`);
      limits[k] = n;
    }
    return answer(c, "search", { query: c.req.query("q") ?? "", ...limits });
  });
  /**
   * The cells whose text or formula holds what's typed: `?q=&limit=`. Every cell is read, which
   * takes seconds on the largest projects: a slice at a time, other requests answered between
   * (a task's place entered again for each), given up if the client goes.
   */
  app.get(`${prefix}/search-cells`, async (c) => {
    const limit = c.req.query("limit");
    const n = limit === undefined ? undefined : Number(limit);
    if (n !== undefined && (!Number.isInteger(n) || n < 0)) throw new ApiError("bad-value", "limit must be a whole number");
    const args = { query: c.req.query("q") ?? "", limit: n };
    const found = await byRust(c, "searchCells", args);
    if (found) return c.body(found as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "application/json" });
    const scan = place(c).s.cellSearch(args.query, n);
    let from = performance.now();
    for (;;) {
      const r = scan.next();
      if (r.done) return c.json(checked(place(c), "searchCells", args, () => r.value));
      if (performance.now() - from < SEARCH_SLICE_MS) continue;
      await new Promise((go) => setImmediate(go));
      await background.free();
      if (c.req.raw.signal.aborted) return c.body(null, 204);
      place(c);
      from = performance.now();
    }
  });
  /** The form of the entity on a row, by the row's ID: null when the row isn't an entity's. */
  app.get(`${prefix}/sheets/:sheet/rows/:row/form`, (c) => answer(c, "formAt", { sheet: c.req.param("sheet")!, row: c.req.param("row")! }));
  /** The form of the entity with an ID. */
  app.get(`${prefix}/forms/:id`, (c) => answer(c, "form", { id: c.req.param("id")!, type: c.req.query("type") || undefined }));
  /**
   * The IDs a ref may be, for pickers: `?targets=Weapon,Item` (or `any`), `&from=<pack ID>`,
   * `&reach=descendants`, `&q=` (what's typed), `&limit=`.
   */
  app.get(`${prefix}/id-suggestions`, (c) => {
    const targets = c.req.query("targets") ?? "any";
    const from = c.req.query("from");
    const reach = c.req.query("reach");
    if (reach !== undefined && reach !== "descendants") throw new ApiError("bad-value", "reach must be descendants");
    const limit = c.req.query("limit");
    const n = limit === undefined ? undefined : Number(limit);
    if (n !== undefined && (!Number.isInteger(n) || n < 0)) throw new ApiError("bad-value", "limit must be a whole number");
    return answer(c, "idSuggestions", { targets: targets === "any" ? undefined : targets.split(",").filter(Boolean), from, reach, prefix: c.req.query("q") ?? "", limit: n });
  });
  /** Several rows' forms: a body of `{ rows: [{ sheet, row }] }`, by IDs. */
  app.post(`${prefix}/forms`, async (c) => {
    const body = await jsonBody<{ rows?: unknown }>(c);
    const rows = body?.rows;
    if (!Array.isArray(rows) || !rows.every((r) => r && typeof r === "object" && typeof (r as { sheet?: unknown }).sheet === "string" && typeof (r as { row?: unknown }).row === "string"))
      throw new ApiError("bad-value", "rows must be a list of { sheet, row }");
    return answer(c, "formsAt", { rows: (rows as { sheet: string; row: string }[]).map(({ sheet, row }) => ({ sheet, row })) });
  });
  /** A page of a type's entities, for the entity page: `?search=&offset=&limit=`. */
  app.get(`${prefix}/types/:type/entities`, (c) => {
    const offset = Number(c.req.query("offset") ?? 0), limit = c.req.query("limit");
    if (!Number.isInteger(offset) || offset < 0 || (limit !== undefined && !/^\d+$/.test(limit))) throw new ApiError("bad-value", "offset and limit must be whole numbers");
    return answer(c, "entityList", { type: c.req.param("type")!, search: c.req.query("search") ?? "", offset, limit: limit === undefined ? undefined : Number(limit) });
  });
  /** A type view's columns and sheets; and its rows, `?from=&count=` (0-based). */
  app.get(`${prefix}/types/:type/view`, (c) => answer(c, "typeView", { type: c.req.param("type")! }));
  app.get(`${prefix}/types/:type/rows`, (c) => {
    const from = Number(c.req.query("from") ?? 0), count = Number(c.req.query("count") ?? ROWS_PAGE);
    if (!Number.isInteger(from) || !Number.isInteger(count) || from < 0 || count < 0) throw new ApiError("bad-value", "from and count must be whole numbers");
    return answer(c, "typeRows", { type: c.req.param("type")!, from, count });
  });
  /** Where a new entity of a type goes: `?pack=<pack ID>` (the root by default). */
  app.get(`${prefix}/types/:type/placing`, (c) => answer(c, "placing", { type: c.req.param("type")!, pack: c.req.query("pack") }));
  /**
   * An entity; `?locale=fr` as that locale sees it (DESIGN §15.5); `?variant=ios,1.4` as that
   * variant does (§15.7); `?type=Item` when types share its ID (§5.2); `?arm=priceTest/cheap`
   * as that experiment arm has it (§15.6).
   */
  app.get(`${prefix}/entities/:id`, async (c) => {
    const locale = c.req.query("locale");
    const variant = c.req.query("variant");
    const type = c.req.query("type");
    const arm = c.req.query("arm");
    if (arm !== undefined) return c.json(place(c).s.getInArm(arm, c.req.param("id")!, type ? { type } : {}));
    return answer(c, "get", { id: c.req.param("id")!, locale, variant, type: type || undefined });
  });
  /** A locale's text for translators (DESIGN §15.5): `?format=csv|xliff` (CSV by default), `&todo=1` for only what needs translating. */
  app.get(`${prefix}/translations/:locale`, (c) => {
    const format = c.req.query("format") ?? "csv";
    if (format !== "csv" && format !== "xliff") throw new ApiError("bad-value", 'format is "csv" or "xliff"');
    const text = place(c).s.translations(c.req.param("locale")!, { format, todo: c.req.query("todo") === "1" });
    return c.body(text, 200, { "Content-Type": format === "xliff" ? "application/xliff+xml; charset=utf-8" : "text/csv; charset=utf-8" });
  });
  /** What importing a translator's file would do, changing nothing: body `{text, format?}`. */
  app.post(`${prefix}/translations-preview/:locale`, async (c) => {
    const b = (await c.req.json().catch(() => null)) as { text?: unknown; format?: unknown } | null;
    if (typeof b?.text !== "string") throw new ApiError("bad-value", "text is the file's text");
    if (b.format !== undefined && b.format !== "csv" && b.format !== "xliff") throw new ApiError("bad-value", 'format is "csv" or "xliff"');
    return c.json(place(c).s.previewTranslations(c.req.param("locale")!, b.text, b.format === undefined ? {} : { format: b.format }));
  });
  app.get(`${prefix}/singletons/:type`, (c) => answer(c, "singleton", { type: c.req.param("type")! }));
  /** `?where=damage>10&where=element=fire` (the CLI's --where syntax), `&pack=`, `&inactive=1`, `&locale=`, `&variant=`. */
  app.get(`${prefix}/query/:type`, (c) => {
    const q = (k: string) => c.req.query(k);
    return answer(c, "query", { type: c.req.param("type")!, where: c.req.queries("where") ?? [], pack: q("pack"), inactive: q("inactive") === "1", locale: q("locale"), variant: q("variant") });
  });
  app.get(`${prefix}/schema`, (c) => c.body(place(c).s.schemaYaml(), 200, { "Content-Type": "application/yaml; charset=utf-8" }));
  /**
   * Validation's counts and a page of its issues: `?offset=&limit=&level=error|warning&sheet=`
   * (DESIGN §12.4 step 4). While a long validation runs in the background, 202 with how far it
   * has got (`{validating: {done, total}}`), unless `wait=1` waits for it.
   */
  app.get(`${prefix}/validate`, (c) => {
    const q = issuesQuery(c.req.query());
    return answer(c, "validate", { ...q }, (p) => (c.req.query("wait") === "1" ? p.s.validate(q) : p.s.tryValidate(q)));
  });
  /** What running a wizard would make (DESIGN §9.3), changing nothing: `?wizard=&params=<JSON>&sheet=&pack=&row=` (the last three for a cursor). While a long validation is due, how far it has got, unless `&wait=1` (then it waits for it); so too the move routes below. */
  app.get(`${prefix}/wizard-preview`, (c) => {
    let params: unknown;
    try {
      params = JSON.parse(c.req.query("params") ?? "{}");
    } catch {
      throw new RepoError("bad-request", "params is a JSON object");
    }
    const sheet = c.req.query("sheet");
    const pack = c.req.query("pack");
    const cursor = sheet ? { sheet, row: Number(c.req.query("row") ?? 1), ...(pack ? { pack } : {}) } : undefined;
    const p = place(c);
    // Its issues need the validation: while a full one is due, how far it has got.
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.previewWizard(c.req.query("wizard") ?? "", (params ?? {}) as Record<string, unknown>, cursor ? { cursor } : {}));
  });
  /** Entities that could move down the pack tree (DESIGN §7.4): `?pack=` for one pack and below. */
  app.get(`${prefix}/move-suggestions`, (c) => {
    const pack = c.req.query("pack");
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.suggestMoves(pack ? { pack } : {}));
  });
  /**
   * A move reviewed, as the move panel shows it (DESIGN §7.4): a body of `{ ids, pack?,
   * sheet?, choices? }` (no pack: the first the entities aren't all in; choices tick or
   * untick offers by ID). Changes nothing.
   */
  app.post(`${prefix}/move-review`, async (c) => {
    const b = (await c.req.json().catch(() => null)) as { ids?: unknown; pack?: unknown; sheet?: unknown; choices?: unknown } | null;
    const named = (x: unknown) => typeof x === "string" || (typeof x === "object" && x !== null && typeof (x as { id?: unknown }).id === "string" && typeof (x as { type?: unknown }).type === "string");
    if (!b || !Array.isArray(b.ids) || !b.ids.every(named)) throw new ApiError("bad-value", 'ids must be a list of entity IDs, or of { "id", "type" }');
    if (b.pack !== undefined && b.pack !== null && typeof b.pack !== "string") throw new ApiError("bad-value", "pack is a pack's name");
    if (b.sheet !== undefined && typeof b.sheet !== "string") throw new ApiError("bad-value", "sheet is a sheet's name");
    const choices = b.choices ?? {};
    if (typeof choices !== "object" || choices === null || Array.isArray(choices) || !Object.values(choices).every((x) => typeof x === "boolean")) throw new ApiError("bad-value", "choices maps IDs to true or false");
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    return c.json(p.s.reviewMove(b.ids as EntityName[], (b.pack as string | undefined) ?? null, { ...(b.sheet ? { sheet: b.sheet } : {}), choices: choices as Record<string, boolean> }));
  });
  /**
   * What moving entities would do (DESIGN §7.4), changing nothing: `?ids=a&ids=b&pack=dlc&sheet=`.
   * With `typed=1`, each is `Type:id` (that type's: types may share an ID, §5.2) or `:id`.
   */
  app.get(`${prefix}/move-preview`, (c) => {
    const sheet = c.req.query("sheet");
    const p = place(c);
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    const typed = c.req.query("typed") === "1";
    const ids = (c.req.queries("ids") ?? []).map((x): EntityName => {
      const at = x.indexOf(":");
      if (!typed) return x;
      return at > 0 ? { type: x.slice(0, at), id: x.slice(at + 1) } : x.slice(1); // `:id`: by ID alone
    });
    return c.json(p.s.previewMove(ids, c.req.query("pack") ?? "", sheet ? { sheet } : {}));
  });
  /**
   * What applying an edited schema would do (DESIGN §5.8), as the schema page shows it: a body
   * of `{ yaml, issues? }`; `issues: false` for the plan alone, without the issues it adds or
   * clears (which apply it as a trial: seconds on a large project). Changes nothing.
   */
  app.post(`${prefix}/schema-preview`, async (c) => {
    const b = (await c.req.json().catch(() => null)) as { yaml?: unknown; issues?: unknown } | null;
    if (typeof b?.yaml !== "string") throw new ApiError("bad-value", "yaml is the schema's text");
    if (b.issues !== undefined && typeof b.issues !== "boolean") throw new ApiError("bad-value", "issues is true or false");
    const p = place(c);
    if (b.issues === false) return c.json(p.s.previewSchema(b.yaml, { issues: false }));
    const wait = c.req.query("wait") === "1" ? null : p.s.waitingOnValidation();
    if (wait) return (want(p), c.json(wait));
    // Seconds on a large project: a step at a time, the project to itself (Background.exclusive).
    const yaml = b.yaml;
    const r = await background.exclusive(() => place(c).s.previewSchemaSteps(yaml), c.req.raw.signal);
    return r === undefined ? c.body(null, 204) : c.json(r);
  });
  /**
   * A rule checked (DESIGN §5.7), as the rule form shows it: a body of `{ rule, yaml? }`, on the
   * project as the edited schema `yaml` would leave it. Changes nothing.
   */
  app.post(`${prefix}/rule-check`, async (c) => {
    const b = (await c.req.json().catch(() => null)) as { rule?: Record<string, unknown>; yaml?: unknown } | null;
    const r = b?.rule;
    if (!r || typeof r !== "object" || typeof r.expr !== "string" || typeof r.message !== "string" || (r.severity !== "error" && r.severity !== "warning") || (r.type !== undefined && typeof r.type !== "string"))
      throw new ApiError("bad-value", "rule is a rule: { type?, severity, expr, message }");
    if (b.yaml !== undefined && typeof b.yaml !== "string") throw new ApiError("bad-value", "yaml is the schema's text");
    const rule = { id: typeof r.id === "string" ? r.id : "r", severity: r.severity, expr: r.expr, message: r.message, ...(r.type !== undefined ? { type: r.type as string } : {}) } as RuleDef;
    const yaml = b.yaml as string | undefined;
    const out = await background.exclusive(() => place(c).s.checkRuleSteps(rule, yaml), c.req.raw.signal);
    return out === undefined ? c.body(null, 204) : c.json(out);
  });
  /** Where a row is now, 0-based, by its ID: `{ row }`, null once it's gone. */
  app.get(`${prefix}/sheets/:sheet/rows/:row/pos`, async (c) => {
    const args = { sheet: c.req.param("sheet")!, row: c.req.param("row")! };
    const r = await byRust(c, "rowPos", args);
    const p = place(c);
    return c.json({ row: r ? (JSON.parse(Buffer.from(r).toString()) as number | null) : checked(p, "rowPos", args, () => p.s.rowPos(args.sheet, args.row)) });
  });
  /** The export's files (§10), each with the ETag its download will carry. */
  const exported = async (c: C): Promise<Sent[]> => {
    const opts = { allowInvalid: c.req.query("allowInvalid") === "1", skipPlugins: c.req.query("skipPlugins") === "1" };
    const p = place(c);
    const byIt = rust?.mode === "on" && p.head ? await rust.export(p.branch, opts) : null;
    if (byIt) return byIt;
    if (rust?.mode === "on" && p.head) await background.free();
    const files = await p.files(opts.allowInvalid, opts.skipPlugins);
    if (rust?.mode === "check" && p.head) rust.checkExport(p.branch, opts, files);
    return files;
  };
  app.get(`${prefix}/export`, async (c) => {
    const files = await exported(c);
    return c.json({ files: files.map((f) => ({ path: f.path, etag: etag(f), bytes: f.bytes })) });
  });
  app.get(`${prefix}/export/:path{.+}`, async (c) => {
    const path = c.req.param("path");
    const f = (await exported(c)).find((x) => x.path === path);
    if (!f) throw new RepoError("not-found", `No exported file ${path}`);
    const tag = etag(f);
    const headers = { ETag: tag, "Cache-Control": "no-cache" };
    if (matches(c.req.header("if-none-match"), tag)) return c.body(null, 304, headers);
    // Sent a part at a time: a large pack's file can be past the size one string can be.
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (i < f.parts) ctl.enqueue(f.part(i++));
        else ctl.close();
      },
    });
    return c.body(stream, 200, { ...headers, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(f.bytes) });
  });
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  // The core, as WebAssembly: compiled as it streams in only when served as this.
  ".wasm": "application/wasm",
};
/**
 * The page may only load from here, and only connect back here (its WebSocket too). Glide sets
 * inline styles. Its scripts may compile WebAssembly (the core), and nothing else from text.
 */
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/**
 * The web app: its files, and index.html for any other path outside /api and /auth, so the
 * app's own routes load it. Vite names files under assets/ by their contents, so they keep.
 */
function serveWeb(app: Hono<Env>, dir: string): void {
  const root = resolve(dir);
  app.get("*", (c, next) => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return next(); // a malformed %-escape
    }
    // Not pages: the API, sign-in, OAuth and its discovery, MCP. (A probe for .well-known/openid-configuration gets a 404, not the app.)
    if (path.startsWith("/api/") || path.startsWith("/auth/") || path.startsWith("/oauth/") || path.startsWith("/.well-known/") || path === "/mcp" || path === "/healthz") return next();
    let file = resolve(join(root, path));
    if (file !== root && !file.startsWith(root + sep)) return next(); // ../ out of the folder
    let isFile = false;
    try {
      isFile = statSync(file).isFile();
    } catch {
      // not there: the app's own route
    }
    if (!isFile) {
      if (extname(path) !== "") return next(); // a missing file, not a page
      file = join(root, "index.html");
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    const headers: Record<string, string> = { "Content-Type": type, "X-Content-Type-Options": "nosniff" };
    if (path.startsWith("/assets/")) headers["Cache-Control"] = "public, max-age=31536000, immutable";
    else headers["Cache-Control"] = "no-cache";
    if (type.startsWith("text/html")) {
      headers["Content-Security-Policy"] = CSP;
      headers["Referrer-Policy"] = "same-origin";
    }
    return c.body(readFileSync(file), 200, headers);
  });
}

function revOf(b: Record<string, unknown>): { rev?: number } {
  if (b.rev === undefined) return {};
  if (!Number.isInteger(b.rev)) throw new RepoError("bad-request", "rev: expected a whole number");
  return { rev: b.rev as number };
}

/** An exported file to send: its text in parts, as UTF-8, whichever core made it. */
type Sent = RustFile;
const etag = (f: Sent): string => `"${f.sha256}"`;
const matches = (header: string | undefined, tag: string): boolean => header !== undefined && (header.trim() === "*" || header.split(",").some((t) => t.trim().replace(/^W\//, "") === tag));

const roleRank = (r: Role): number => ["viewer", "editor", "developer", "admin"].indexOf(r);

/** A JSON body, null if it isn't one; once projects are free (reading it yields: see the /api middleware). */
async function jsonBody<T>(c: C): Promise<T | null> {
  const b = (await c.req.json().catch(() => null)) as T | null;
  await c.get("free")?.();
  return b;
}

async function body(c: C, optional = false): Promise<Record<string, JsonValue> & { patches?: JsonValue }> {
  const text = await c.req.text();
  await c.get("free")?.();
  if (text.trim() === "") {
    if (optional) return {};
    throw new RepoError("bad-request", "Expected a JSON body");
  }
  try {
    return JSON.parse(text) as Record<string, JsonValue>;
  } catch {
    throw new RepoError("bad-request", "The body isn't JSON");
  }
}

/** A diff's `?limit=`: entities and cells per sheet, DIFF_LIMIT by default. */
function diffLimit(q: string | undefined): number {
  if (q === undefined) return DIFF_LIMIT;
  if (!/^\d+$/.test(q)) throw new RepoError("bad-request", "limit must be a whole number");
  return Math.min(Number(q), 100_000);
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || v === "") throw new RepoError("bad-request", `Expected ${name}, as text`);
  return v;
}

function role(v: unknown): Role {
  if (!isRole(v)) throw new RepoError("bad-request", "Expected role: viewer, editor, developer or admin");
  return v;
}

function resolutions(v: unknown): Resolutions {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.values(v).every((s) => s === "mine" || s === "theirs"))
    throw new RepoError("bad-request", 'Expected resolutions: { "<conflict id>": "mine" | "theirs" }');
  return v as Resolutions;
}
