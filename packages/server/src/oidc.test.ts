import { describe, expect, it } from "vitest";
import type { Sapwood } from "@thek42/sapwood-core";
import { Auth } from "./auth.ts";
import { Db } from "./db.ts";
import { FakeGitHub } from "./fakegithub.ts";
import { FakeOidc, ISSUER, type OidcPerson } from "./fakeoidc.ts";
import { createApp } from "./http.ts";
import { load, PROJECT, SCHEMA } from "./fixtures.ts";
import { oidcLogin } from "./oidc.ts";
import { Repo } from "./repo.ts";

const ADA: OidcPerson = { sub: "00u-ada", preferred_username: "ada@studio.test", email: "ada@studio.test" };
const BOB: OidcPerson = { sub: "00u-bob", preferred_username: "bob@studio.test" };

function setup(opts: { github?: boolean; signupRole?: "editor"; publicUrl?: string; loginClaim?: string } = {}) {
  const db = new Db(":memory:");
  const repo = new Repo(db);
  const auth = new Auth(db, { signupRole: opts.signupRole ?? null });
  auth.addUser("ada", "admin", "test");
  auth.addUser("bob", "editor", "test");
  repo.init(load(SCHEMA, PROJECT).state, "ada");
  const sso = new FakeOidc(opts.loginClaim ? { loginClaim: opts.loginClaim } : {});
  const gh = new FakeGitHub({ clientSecret: "shh" });
  const app = createApp(repo, auth, { oidc: sso.oidc, ...(opts.github ? { github: gh.github } : {}), ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}) });
  const post = async (path: string, body?: unknown) => {
    const res = await app.request(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: (await res.json()) as any };
  };
  /** Signing in on the web, as `person` at the provider: where the callback sends the browser, and the session cookie. */
  const web = async (person: OidcPerson, tamper: { state?: string; noCookie?: boolean } = {}) => {
    const go = await app.request("/auth/oidc");
    const to = go.headers.get("location")!;
    const flow = cookies(go).sapwood_oidc_state!;
    const code = sso.codeFor(to, person);
    const state = tamper.state ?? new URL(to).searchParams.get("state")!;
    const back = await app.request(`/auth/oidc/callback?code=${code}&state=${state}`, tamper.noCookie ? {} : { headers: { cookie: `sapwood_oidc_state=${value(flow)}` } });
    const session = cookies(back).sapwood_session;
    return { go, to: new URL(to), flow, back, status: back.status, location: back.headers.get("location"), session: session ? value(session) : null };
  };
  const device = async (person: OidcPerson) => {
    const start = await post("/auth/device");
    sso.approve(start.json.userCode, person);
    return post("/auth/device/token", { device: start.json.device, name: "laptop" });
  };
  return { db, auth, sso, gh, app, post, web, device };
}

const cookies = (res: Response): Record<string, string> => Object.fromEntries(res.headers.getSetCookie().map((c) => [c.slice(0, c.indexOf("=")), c]));
const value = (cookie: string) => cookie.slice(cookie.indexOf("=") + 1, cookie.indexOf(";"));

describe("single sign-on (OpenID Connect), on the web", () => {
  it("goes to the provider with PKCE and a nonce, and back to a session cookie", async () => {
    const { web, app, sso, db } = setup({ publicUrl: "https://sapwood.example" });
    const r = await web(ADA);
    expect(r.to.origin + r.to.pathname).toBe(`${ISSUER}/v1/authorize`);
    const q = r.to.searchParams;
    expect(Object.fromEntries(["response_type", "client_id", "redirect_uri", "scope", "code_challenge_method"].map((k) => [k, q.get(k)]))).toEqual({
      response_type: "code",
      client_id: "0oa-test",
      redirect_uri: "https://sapwood.example/auth/oidc/callback",
      scope: "openid profile email",
      code_challenge_method: "S256",
    });
    expect(q.get("nonce")).toBeTruthy();
    expect(r.flow).toMatch(/HttpOnly/);
    expect(r.flow).toMatch(/Secure/);
    // The flow's cookie holds the verifier; the provider only ever saw its hash.
    expect(r.to.toString()).not.toContain(value(r.flow).split(".")[2]);
    expect([r.status, r.location]).toEqual([302, "/"]);
    const me = await app.request("/api/me", { headers: { cookie: `sapwood_session=${r.session}` } });
    expect(((await me.json()) as { login: string }).login).toBe("ada");
    // The secret went by HTTP Basic, as the provider prefers.
    expect(sso.requests.at(-1)).toMatchObject({ basic: true, form: { grant_type: "authorization_code" } });
    expect(sso.requests.at(-1)!.form.client_secret).toBeUndefined();
    expect(db.all("SELECT issuer, subject, login FROM user_identities")).toEqual([{ issuer: ISSUER, subject: "00u-ada", login: "ada" }]);
  });

  it("binds a user to their subject at the provider: a changed name stays them, a new owner of the old name doesn't", async () => {
    const { web, db } = setup();
    expect((await web(BOB)).session).not.toBeNull();
    // bob's address changes; still him.
    const renamed = await web({ sub: "00u-bob", preferred_username: "robert@studio.test" });
    expect(renamed.session).not.toBeNull();
    // Someone else gets bob@.
    const taken = await web({ sub: "00u-new", preferred_username: "bob@studio.test" });
    expect(taken.session).toBeNull();
    expect(new URL(taken.location!, "http://x").searchParams.get("signin")).toBe("bob here belongs to another account");
    const log = db.all<{ action: string }>("SELECT action FROM audit WHERE action LIKE 'signin%' ORDER BY id").map((r) => r.action);
    expect(log).toEqual(["signin", "signin", "signin.refused"]);
  });

  it("someone not yet a user asks for access; with open sign-up they're in", async () => {
    let s = setup();
    const r = await s.web({ sub: "00u-cy", email: "Cy.Young@studio.test" });
    expect(new URL(r.location!, "http://x").searchParams.get("signin")).toMatch(/^cy\.young isn't a user of this server yet/);
    expect(s.auth.accessRequests().map((a) => a.login)).toEqual(["cy.young"]);
    s.auth.addUser("cy.young", "viewer", "ada");
    expect((await s.web({ sub: "00u-cy", email: "Cy.Young@studio.test" })).session).not.toBeNull();
    s = setup({ signupRole: "editor" });
    expect((await s.web({ sub: "00u-dee", preferred_username: "dee" })).session).not.toBeNull();
    expect(s.auth.user("dee").role).toBe("editor");
  });

  it("refuses ID tokens from elsewhere, for another app, expired, or for another sign-in", async () => {
    const { web, sso, app } = setup();
    for (const spoil of ["iss", "aud", "exp"] as const) {
      sso.spoil = spoil;
      const r = await web(ADA);
      expect(r.session).toBeNull();
      expect(new URL(r.location!, "http://x").searchParams.get("signin")).toMatch(/^Okta sign-in failed: the ID token/);
    }
    // Another sign-in's flow cookie: the nonce and verifier aren't this code's.
    const a = await app.request("/auth/oidc");
    const b = await app.request("/auth/oidc");
    const code = sso.codeFor(a.headers.get("location")!, ADA);
    const flowB = value(cookies(b).sapwood_oidc_state!);
    const stateB = new URL(b.headers.get("location")!).searchParams.get("state");
    const mixed = await app.request(`/auth/oidc/callback?code=${code}&state=${stateB}`, { headers: { cookie: `sapwood_oidc_state=${flowB}` } });
    expect(cookies(mixed).sapwood_session).toBeUndefined();
  });

  it("refuses a callback that didn't start here, and says when the provider turned them away", async () => {
    const { web, app } = setup();
    expect((await web(ADA, { noCookie: true })).status).toBe(403);
    expect((await web(ADA, { state: "nope" })).status).toBe(403);
    const go = await app.request("/auth/oidc");
    const state = new URL(go.headers.get("location")!).searchParams.get("state");
    const denied = await app.request(`/auth/oidc/callback?error=access_denied&error_description=User+is+not+assigned&state=${state}`, {
      headers: { cookie: `sapwood_oidc_state=${value(cookies(go).sapwood_oidc_state!)}` },
    });
    expect(new URL(denied.headers.get("location")!, "http://x").searchParams.get("signin")).toBe("Okta didn't sign you in: User is not assigned");
  });

  it("reads the login from userinfo when the ID token doesn't carry it, or from the claim it's told", async () => {
    let s = setup();
    s.sso.claimsByUserinfo = true;
    expect((await s.web(ADA)).session).not.toBeNull();
    s = setup({ loginClaim: "email" });
    // preferred_username says bob, email says ada: email decides.
    expect((await s.web({ sub: "00u-x", preferred_username: "bob", email: "ada@studio.test" })).session).not.toBeNull();
    expect(s.db.one("SELECT login FROM user_identities")).toEqual({ login: "ada" });
  });
});

describe("single sign-on, by the device flow (sapwood login)", () => {
  it("gives a Sapwood token once the code is entered at the provider", async () => {
    const { post, device, sso, auth } = setup();
    const start = await post("/auth/device");
    expect(start.json).toMatchObject({ userCode: "ABCD-0001", verificationUri: "https://sso.test/activate", provider: "Okta", device: expect.stringMatching(/^oidc:/) });
    expect((await post("/auth/device/token", { device: start.json.device })).status).toBe(202);
    sso.deny(start.json.userCode);
    expect((await post("/auth/device/token", { device: start.json.device })).status).toBe(403);
    const done = await device(BOB);
    expect(done.json).toMatchObject({ login: "bob", role: "editor", token: expect.stringMatching(/^swd_/) });
    expect(auth.tokens("bob").map((t) => t.name)).toEqual(["laptop"]);
  });

  it("is GitHub's when the provider has no device flow and GitHub is on; says so when neither can", async () => {
    let s = setup({ github: true });
    s.sso.device = false;
    const start = await s.post("/auth/device");
    expect(start.json).toMatchObject({ provider: "GitHub", device: expect.stringMatching(/^github:/) });
    s.gh.approve(start.json.userCode, { login: "ada", id: 101 });
    expect((await s.post("/auth/device/token", { device: start.json.device })).json.login).toBe("ada");
    s = setup();
    s.sso.device = false;
    const r = await s.post("/auth/device");
    expect([r.status, r.json.error.message]).toEqual([409, "Okta here doesn't offer signing in by a code: ask the server's admin for a token, or to turn on the device grant"]);
  });
});

describe("single sign-on's other parts", () => {
  it("is named in /healthz, and on a connector's sign-in page", async () => {
    const { app } = setup({ github: true });
    expect(await (await app.request("/healthz")).json()).toMatchObject({ github: true, oidc: "Okta" });
    const reg = await app.request("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://claude.test/cb"] }) });
    const { client_id } = (await reg.json()) as { client_id: string };
    const page = await (await app.request(`/oauth/authorize?client_id=${client_id}&redirect_uri=${encodeURIComponent("https://claude.test/cb")}&response_type=code&code_challenge=x&code_challenge_method=S256`)).text();
    expect(page).toContain(`href="/auth/oidc?return=`);
    expect(page).toContain("Sign in with Okta");
    expect(page).toContain("Sign in with GitHub");
  });

  it("makes logins from what the provider calls someone", () => {
    expect(oidcLogin("Ada.Lovelace@studio.test")).toBe("ada.lovelace");
    expect(oidcLogin("José Núñez")).toBe("jos-n-ez");
    expect(oidcLogin("first_last")).toBe("first_last");
    expect(() => oidcLogin("@studio.test")).toThrow(/Can't make a login/);
  });

  it("forgets a removed user's identity, so the name can be given to someone new", async () => {
    const { web, auth, db } = setup();
    await web(BOB);
    auth.removeUser("bob", "ada");
    expect(db.all("SELECT * FROM user_identities WHERE login = 'bob'")).toEqual([]);
    auth.addUser("bob", "viewer", "ada");
    expect((await web({ sub: "00u-bob2", preferred_username: "bob" })).session).not.toBeNull();
  });
});
