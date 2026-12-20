// Events for the WebSocket (DESIGN §9.4): what changed, pushed as it's committed, to the
// clients allowed to read the branch it's on. Validation counts follow a head that moved
// or a task that changed, worked out once per burst of changes, and only while someone
// is listening. A long validation runs in the background (background.ts): its progress is
// sent now and then, and the counts once it's done.

import type { ValidationProgress } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";
import { allowed, type Auth, type Principal } from "./auth.ts";
import { NotSaved } from "./db.ts";
import type { Repo, RepoEvent } from "./repo.ts";

/** What a client gets: a repo event, a validation count, or the hello it starts with. */
export type EventMessage =
  | (RepoEvent & { at: string })
  | { type: "validation"; branch: string; commit: string; task?: number; errors: number; warnings: number; at: string }
  | { type: "validation"; branch: string; commit: string; task?: number; validating: ValidationProgress; at: string }
  | { type: "hello"; login: string; role: string; branches: string[]; at: string };

export interface Listener {
  /** The token it signed in with, checked again now and then. */
  token: string;
  principal: Principal;
  /** Only these branches, or all it may read. */
  branches: Set<string> | null;
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface EventsOptions {
  /** How long a burst of changes is waited out before validating (default 50 ms). */
  validateAfter?: number;
  /** How often tokens are checked again (default 30 s): a revoked or expired one is closed. */
  recheckEvery?: number;
}

/** Closed: the token no longer works (signed out, revoked, expired). */
export const CLOSE_SIGNED_OUT = 4401;

export class Events {
  private readonly repo: Repo;
  private readonly auth: Auth;
  private readonly listeners = new Set<Listener>();
  /** Validation to work out: a branch head, or a task. */
  private readonly due = new Map<string, { branch: string } | { task: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly recheck: ReturnType<typeof setInterval>;
  private readonly validateAfter: number;
  /** Validations waited on in the background, by the key of what's due. */
  private readonly waiting = new Set<string>();
  private stopped = false;

  constructor(repo: Repo, auth: Auth, opts: EventsOptions = {}) {
    this.repo = repo;
    this.auth = auth;
    this.validateAfter = opts.validateAfter ?? 50;
    repo.on((e) => this.heard(e));
    this.recheck = setInterval(() => this.recheckTokens(), opts.recheckEvery ?? 30_000);
    this.recheck.unref();
  }

  get size(): number {
    return this.listeners.size;
  }

  /** Start sending to a client: hello first. Returns a function that stops it. */
  add(l: Listener): () => void {
    this.listeners.add(l);
    const branches = this.repo.branches().map((b) => b.name).filter((b) => this.reaches(l, b));
    l.send(JSON.stringify({ type: "hello", login: l.principal.login, role: l.principal.role, branches, at: new Date().toISOString() } satisfies EventMessage));
    return () => this.listeners.delete(l);
  }

  /** Stop: no more validation, no more checks. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.recheck);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.due.clear();
  }

  private reaches(l: Listener, branch: string): boolean {
    return (!l.branches || l.branches.has(branch)) && allowed(l.principal, "viewer", "read", branch) === null;
  }

  private send(branch: string, m: EventMessage): void {
    const text = JSON.stringify(m);
    const tell = () => {
      for (const l of this.listeners) if (this.reaches(l, branch)) l.send(text);
    };
    // What isn't sure to last yet (Repo.durable) is said once it is, and what comes after it waits its turn.
    if (!this.unsaved && !this.repo.durable()) return tell();
    const turn: Promise<void> = (this.unsaved ?? Promise.resolve()).then(() => this.saved()).then((ok) => {
      if (ok) tell();
      if (this.unsaved === turn) this.unsaved = null;
    });
    this.unsaved = turn;
  }

  /** The last message waiting until what it says is saved. */
  private unsaved: Promise<void> | null = null;

  /** Once every change made is saved, however long that takes; false if it never will be. */
  private async saved(): Promise<boolean> {
    for (;;)
      try {
        await this.repo.durable();
        return true;
      } catch (e) {
        if (!(e instanceof NotSaved) || e.final) return false;
      }
  }

  private heard(e: RepoEvent): void {
    if (!this.listeners.size) return;
    const branch = e.type === "head" ? e.branch : e.type === "branch" ? e.branch.name : e.task.branch;
    this.send(branch, { ...e, at: new Date().toISOString() });
    if (e.type === "head") this.validateLater(`b:${e.branch}`, { branch: e.branch });
    else if (e.type === "task" && e.task.state === "open" && ["created", "changed", "rebased", "reopened"].includes(e.change)) this.validateLater(`t:${e.task.id}`, { task: e.task.id });
  }

  /**
   * Say when the long validation a read found due at a task is done (with its counts), as
   * after a change: a client shown "Validating…" waits for that.
   */
  watchValidation(task: number): void {
    const key = `t:${task}`;
    if (!this.waiting.has(key) && !this.due.has(key)) this.validateLater(key, { task });
  }

  private validateLater(key: string, what: { branch: string } | { task: number }): void {
    if (this.stopped) return;
    this.due.set(key, what);
    this.timer ??= setTimeout(() => this.validateDue(), this.validateAfter);
  }

  private validateDue(): void {
    // Not while exclusive work holds the projects (Background.exclusive): once it's done.
    if (this.repo.background.held) {
      this.timer = setTimeout(() => this.validateDue(), this.validateAfter);
      return;
    }
    this.timer = null;
    const due = [...this.due];
    this.due.clear();
    if (!this.listeners.size) return;
    const at = () => new Date().toISOString();
    for (const [key, d] of due) {
      try {
        let s: Served;
        let where: { branch: string; commit: string; task?: number };
        if ("branch" in d) {
          const b = this.repo.branch(d.branch);
          if (b.archived) continue;
          s = this.repo.head(b.name);
          where = { branch: b.name, commit: b.head };
        } else {
          const t = this.repo.task(d.task);
          if (t.state !== "open") continue;
          s = this.repo.view(t.id); // may rebase it first, which says so
          const now = this.repo.task(t.id);
          where = { branch: now.branch, commit: now.base, task: now.id };
        }
        const v = s.tryValidate({ limit: 0 });
        if (!("validating" in v)) {
          this.send(where.branch, { type: "validation", ...where, errors: v.errors, warnings: v.warnings, at: at() });
          continue;
        }
        this.send(where.branch, { type: "validation", ...where, validating: v.validating, at: at() });
        if (this.waiting.has(key)) continue;
        this.waiting.add(key);
        this.repo.background.want(s, {
          progress: (p) => this.send(where.branch, { type: "validation", ...where, validating: p, at: at() }),
          done: () => {
            this.waiting.delete(key);
            this.validateLater(key, d); // the counts, as they are by then
          },
        });
      } catch (err) {
        console.error(err); // one that can't be worked out doesn't stop the rest
      }
    }
  }

  private recheckTokens(): void {
    for (const l of this.listeners) {
      const p = this.auth.authenticate(l.token);
      if (!p) {
        this.listeners.delete(l);
        l.close(CLOSE_SIGNED_OUT, "Signed out: the token no longer works");
      } else l.principal = p; // a role changed takes effect
    }
  }

  /** Check tokens now, as the timer would (for tests). */
  recheckNow(): void {
    this.recheckTokens();
  }
}
