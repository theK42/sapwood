// A stand-in for an OpenID Connect provider (Okta and the like), for tests: discovery, the
// code flow with PKCE, the device flow, userinfo, over a `fetch` that never leaves the process.

import { createHash } from "node:crypto";
import { Oidc, type OidcConfig } from "./oidc.ts";

export const ISSUER = "https://sso.test/oauth2/default";
const CLIENT = "0oa-test";
const SECRET = "shh-oidc";

/** Who signs in at the provider: its subject for them, and their claims. */
export interface OidcPerson {
  sub: string;
  preferred_username?: string;
  email?: string;
}

export class FakeOidc {
  readonly oidc: Oidc;
  private readonly codes = new Map<string, { person: OidcPerson; nonce: string; challenge: string; redirect: string }>();
  private readonly devices = new Map<string, { userCode: string; person: OidcPerson | null; denied: boolean }>();
  private readonly access = new Map<string, OidcPerson>();
  private n = 0;
  /** Whether it offers the device flow. */
  device = true;
  /** Profile claims only from userinfo, not in the ID token (some providers). */
  claimsByUserinfo = false;
  /** Make the next ID token wrong in this way. */
  spoil: "iss" | "aud" | "exp" | null = null;
  /** The token requests' forms and how the client authenticated. */
  readonly requests: { form: Record<string, string>; basic: boolean }[] = [];

  constructor(config: Partial<OidcConfig> = {}) {
    this.oidc = new Oidc({ issuer: ISSUER, clientId: CLIENT, clientSecret: SECRET, name: "Okta", fetch: this.fetch, ...config });
  }

  /** The person signs in at the provider, which sends the browser back with this code. */
  codeFor(authorizeUrl: string, person: OidcPerson): string {
    const q = new URL(authorizeUrl).searchParams;
    const code = `oc${++this.n}`;
    this.codes.set(code, { person, nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")! });
    return code;
  }
  approve(userCode: string, person: OidcPerson): void {
    this.dev(userCode).person = person;
  }
  deny(userCode: string): void {
    this.dev(userCode).denied = true;
  }

  private dev(userCode: string) {
    const d = [...this.devices.values()].find((x) => x.userCode === userCode);
    if (!d) throw new Error(`No device code ${userCode}`);
    return d;
  }

  private tokens(person: OidcPerson, nonce?: string) {
    const now = Math.floor(Date.now() / 1000);
    const { sub, ...profile } = person;
    const claims = {
      iss: this.spoil === "iss" ? "https://evil.test" : ISSUER,
      aud: this.spoil === "aud" ? "someone-else" : CLIENT,
      exp: this.spoil === "exp" ? now - 3600 : now + 3600,
      iat: now,
      sub,
      ...(nonce !== undefined && { nonce }),
      ...(this.claimsByUserinfo ? {} : profile),
    };
    this.spoil = null;
    const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const access = `at${++this.n}`;
    this.access.set(access, person);
    return { access_token: access, token_type: "Bearer", id_token: `${b({ alg: "RS256" })}.${b(claims)}.sig` };
  }

  private readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/v1/authorize`,
        token_endpoint: `${ISSUER}/v1/token`,
        userinfo_endpoint: `${ISSUER}/v1/userinfo`,
        ...(this.device && { device_authorization_endpoint: `${ISSUER}/v1/device/authorize` }),
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      });
    const headers = new Headers(init?.headers);
    if (url === `${ISSUER}/v1/userinfo`) {
      const p = this.access.get((headers.get("authorization") ?? "").replace(/^Bearer /, ""));
      return p ? json(p) : json({ error: "invalid_token" }, 401);
    }
    const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    const auth = headers.get("authorization");
    const basic = auth === `Basic ${Buffer.from(`${CLIENT}:${SECRET}`).toString("base64")}`;
    this.requests.push({ form, basic });
    if (!basic && !(form.client_id === CLIENT && (form.client_secret === SECRET || url.endsWith("/device/authorize") || form.grant_type?.includes("device_code"))))
      return json({ error: "invalid_client" }, 401);
    if (url === `${ISSUER}/v1/device/authorize` && this.device) {
      const device = `dv${++this.n}`;
      const userCode = `ABCD-${String(this.n).padStart(4, "0")}`;
      this.devices.set(device, { userCode, person: null, denied: false });
      return json({ device_code: device, user_code: userCode, verification_uri: "https://sso.test/activate", expires_in: 600, interval: 5 });
    }
    if (url === `${ISSUER}/v1/token`) {
      if (form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        const d = this.devices.get(form.device_code ?? "");
        if (!d) return json({ error: "expired_token" }, 400);
        if (d.denied) return json({ error: "access_denied" }, 400);
        if (!d.person) return json({ error: "authorization_pending" }, 400);
        this.devices.delete(form.device_code!);
        return json(this.tokens(d.person));
      }
      const c = this.codes.get(form.code ?? "");
      this.codes.delete(form.code ?? "");
      if (!c || c.redirect !== form.redirect_uri) return json({ error: "invalid_grant" }, 400);
      if (createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== c.challenge) return json({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
      return json(this.tokens(c.person, c.nonce));
    }
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;
}
