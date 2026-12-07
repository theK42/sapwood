// Signing in with an OpenID Connect provider (DESIGN §11.1): Okta, Microsoft Entra, Google
// Workspace, Auth0, Keycloak or any other, found from its issuer's discovery document. The web
// signs in by the authorization code flow with PKCE; the CLI by the device flow, where the
// provider offers it. As with GitHub, the provider only says who someone is: the server reads
// the ID token it's given straight from the provider's token endpoint (so, as OIDC Core 3.1.3.7
// allows, over TLS rather than by its signature), checks it's for this server and this sign-in,
// and drops the provider's tokens.

import { RepoError } from "./repo.ts";
import type { DeviceStart } from "./github.ts";

export interface OidcConfig {
  /** The issuer's URL, as its discovery document gives it (https://<org>.okta.com, …). */
  issuer: string;
  clientId: string;
  /** For a confidential client (the web flow, usually). Read from the environment, never the command line. */
  clientSecret?: string;
  /** What the sign-in button calls the provider ("Okta"); "single sign-on" if not given. */
  name?: string;
  /** The claim a user's login comes from (default preferred_username, then email); the part before an @. */
  loginClaim?: string;
  fetch?: typeof fetch;
}

/** Who the provider says someone is: its own lasting ID for them, and the login they have here. */
export interface OidcUser {
  subject: string;
  login: string;
}

export type OidcPoll = { user: OidcUser } | { pending: true; interval?: number };

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  device_authorization_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** How far apart the provider's clock and ours may be, in seconds. */
const SKEW = 120;

/**
 * A login from what the provider calls someone: the part before any @, lower-cased, with
 * anything but letters, digits, dots, hyphens and underscores made a hyphen.
 */
export function oidcLogin(value: string): string {
  const local = value.split("@")[0]!.toLowerCase();
  const login = local.replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
  if (!login) throw new RepoError("forbidden", `Can't make a login from ${JSON.stringify(value)}`);
  return login;
}

export class Oidc {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string | undefined;
  readonly name: string;
  readonly loginClaim: string | undefined;
  private readonly http: typeof fetch;
  private found: Promise<Discovery> | undefined;

  constructor(config: OidcConfig) {
    this.issuer = config.issuer.replace(/\/+$/, "");
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.name = config.name?.trim() || "single sign-on";
    this.loginClaim = config.loginClaim?.trim() || undefined;
    this.http = config.fetch ?? fetch;
  }

  /** The provider's endpoints, read once (again after a failure). */
  discovery(): Promise<Discovery> {
    this.found ??= (async () => {
      const res = await this.http(`${this.issuer}/.well-known/openid-configuration`, { headers: { accept: "application/json" } });
      const d = (await res.json().catch(() => ({}))) as Partial<Discovery>;
      if (!res.ok || typeof d.authorization_endpoint !== "string" || typeof d.token_endpoint !== "string")
        throw new RepoError("upstream", `${this.name} sign-in failed: no discovery document at ${this.issuer}/.well-known/openid-configuration`);
      if (typeof d.issuer !== "string" || d.issuer.replace(/\/+$/, "") !== this.issuer)
        throw new RepoError("upstream", `${this.name} sign-in failed: the discovery document is for issuer ${String(d.issuer)}, not ${this.issuer}`);
      return d as Discovery;
    })();
    this.found.catch(() => (this.found = undefined));
    return this.found;
  }

  /** Whether `sapwood login` can sign in here, by a code to enter at the provider. */
  async hasDevice(): Promise<boolean> {
    return typeof (await this.discovery()).device_authorization_endpoint === "string";
  }

  /** Where to send a browser to sign in. */
  async authorizeUrl(p: { state: string; nonce: string; challenge: string; redirectUri: string }): Promise<string> {
    const d = await this.discovery();
    const u = new URL(d.authorization_endpoint);
    const q = { response_type: "code", client_id: this.clientId, redirect_uri: p.redirectUri, scope: "openid profile email", state: p.state, nonce: p.nonce, code_challenge: p.challenge, code_challenge_method: "S256" };
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** The code the provider sent the browser back with, for who signed in. */
  async signInByCode(p: { code: string; redirectUri: string; verifier: string; nonce: string }): Promise<OidcUser> {
    const r = await this.token({ grant_type: "authorization_code", code: p.code, redirect_uri: p.redirectUri, code_verifier: p.verifier });
    if (typeof r.id_token !== "string") throw failed(this.name, r.error === "invalid_grant" ? { error_description: "it didn't accept the sign-in: try again" } : r);
    return this.user(r, p.nonce);
  }

  async startDevice(): Promise<DeviceStart> {
    const d = await this.discovery();
    if (!d.device_authorization_endpoint) throw new RepoError("state", `${this.name} here doesn't offer signing in by a code: ask the server's admin for a token, or to turn on the device grant`);
    const r = await this.post(d.device_authorization_endpoint, { scope: "openid profile email" });
    if (typeof r.device_code !== "string" || typeof r.user_code !== "string" || typeof r.verification_uri !== "string") throw failed(this.name, r);
    return {
      device: r.device_code,
      userCode: r.user_code,
      verificationUri: r.verification_uri,
      interval: typeof r.interval === "number" ? r.interval : 5,
      expiresIn: typeof r.expires_in === "number" ? r.expires_in : 600,
    };
  }

  async pollDevice(device: string): Promise<OidcPoll> {
    const r = await this.token({ grant_type: DEVICE_GRANT, device_code: device });
    if (typeof r.id_token === "string") return { user: await this.user(r) };
    switch (r.error) {
      case "authorization_pending":
        return { pending: true };
      case "slow_down":
        return typeof r.interval === "number" ? { pending: true, interval: r.interval } : { pending: true, interval: 10 };
      case "expired_token":
        throw new RepoError("state", "The code expired before it was entered: run sapwood login again");
      case "access_denied":
        throw new RepoError("forbidden", `Sign-in was cancelled at ${this.name}`);
      default:
        throw failed(this.name, r);
    }
  }

  /** Who the ID token says signed in, once it's checked to be for this server (and this sign-in). */
  private async user(r: Record<string, unknown>, nonce?: string): Promise<OidcUser> {
    const claims = payload(r.id_token as string);
    const bad = (why: string) => new RepoError("forbidden", `${this.name} sign-in failed: ${why}`);
    if (typeof claims.iss !== "string" || claims.iss.replace(/\/+$/, "") !== this.issuer) throw bad("the ID token is from another issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.clientId)) throw bad("the ID token is for another app");
    const at = Date.now() / 1000;
    if (typeof claims.exp !== "number" || claims.exp + SKEW < at) throw bad("the ID token has expired");
    if (nonce !== undefined && claims.nonce !== nonce) throw bad("the ID token is for another sign-in");
    if (typeof claims.sub !== "string" || !claims.sub) throw bad("the ID token says no subject");
    let name = this.loginOf(claims);
    if (name === undefined && typeof r.access_token === "string") {
      // Some providers keep profile claims out of the ID token: ask for them.
      const d = await this.discovery();
      if (d.userinfo_endpoint) {
        const res = await this.http(d.userinfo_endpoint, { headers: { authorization: `Bearer ${r.access_token}`, accept: "application/json" } });
        const info = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.ok && info.sub === claims.sub) name = this.loginOf(info);
      }
    }
    if (name === undefined) throw bad(`it gave no ${this.loginClaim ?? "preferred_username or email"} to make a login from`);
    return { subject: claims.sub, login: oidcLogin(name) };
  }

  private loginOf(claims: Record<string, unknown>): string | undefined {
    for (const k of this.loginClaim ? [this.loginClaim] : ["preferred_username", "email"]) if (typeof claims[k] === "string" && claims[k]) return claims[k] as string;
    return undefined;
  }

  private async token(body: Record<string, string>): Promise<Record<string, unknown>> {
    return this.post((await this.discovery()).token_endpoint, body);
  }

  /** A form post to the provider, as this client: by HTTP Basic with a secret, where the provider takes it, else in the form. */
  private async post(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const d = await this.discovery();
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
    const form = new URLSearchParams(body);
    const methods = d.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    if (this.clientSecret && methods.includes("client_secret_basic")) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.clientId)}:${encodeURIComponent(this.clientSecret)}`).toString("base64")}`;
    } else {
      form.set("client_id", this.clientId);
      if (this.clientSecret) form.set("client_secret", this.clientSecret);
    }
    const res = await this.http(url, { method: "POST", headers, body: form.toString() });
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  }
}

/** A JWT's claims, unchecked (the caller checks them). */
function payload(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1];
  try {
    const v = JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // below
  }
  throw new RepoError("upstream", "Sign-in failed: the ID token is unreadable");
}

function failed(name: string, r: Record<string, unknown>): RepoError {
  const why = typeof r.error_description === "string" ? r.error_description : typeof r.error === "string" ? r.error : "no answer";
  return new RepoError("upstream", `${name} sign-in failed: ${why}`);
}
