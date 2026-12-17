// Reads by the Rust core (docs/rust-core.md, step 4), off unless asked for (serve --rust). Beside
// the projects the server keeps, a Rust copy of a branch's head follows the branch's commits on
// other threads, and either answers its reads, without holding up this one, or only answers them
// again and says where the two differ (`check`): real use, as a test.
//
// Tasks, past commits and what Rust can't answer yet are read as before, as is a branch while its
// copy is being read from the database, or if Rust fails: nothing depends on it.

import { comparable, type ReadArgs, type ReadName } from "@thek42/sapwood-core";
import { isRefusal, type Refusal, type RustCore, type RustHead, type RustVersion } from "@thek42/sapwood-core/node";
import { keptFor, SWEEP_MS, type Repo } from "./repo.ts";
import { snapshotLines } from "./snapshots.ts";

/** `on`: Rust answers. `check`: TypeScript answers, and Rust is asked the same to compare. */
export type RustMode = "on" | "check";

export interface RustOptions {
  mode: RustMode;
  core: RustCore;
  /**
   * How many branches besides the root may have a copy at once (default 4): each takes a
   * project's memory. One unread for long enough is let go, as the server's own projects are
   * (keptFor); until one is, a branch past these is read here.
   */
  branches?: number;
  /** Have a branch's first reads wait for its copy, rather than be answered here meanwhile (for tests). */
  wait?: boolean;
  /** Where differences and failures are said (default: console.error). */
  log?: (line: string) => void;
}

/** A file exported by Rust: its text in parts, as UTF-8. */
export interface RustFile {
  path: string;
  bytes: number;
  sha256: string;
  parts: number;
  part(i: number): Uint8Array;
}

/** A version of a branch, to read from. */
interface At {
  commit: string;
  v: RustVersion;
  /** Exports made of it, by what was asked. */
  exports: Map<string, Promise<RustFile[] | null>>;
}
/** A branch's copy: `at` once it's been read. */
interface Copy {
  head: RustHead;
  at: At | null;
  /** Its next version, being made. */
  moving: Promise<void> | null;
  read: number;
  /** How long reading it from the database took. */
  cost: number;
  /** How long the last step took, reading it or catching up. */
  ms: number;
}

/** A read whose answers differed. */
export interface Difference {
  branch: string;
  commit: string;
  read: string;
  args: ReadArgs;
  /** Each answer around the first place they differ. */
  typescript: string;
  rust: string;
}
export interface RustStatus {
  mode: RustMode;
  copies: { branch: string; commit: string | null; moving: boolean; ms: number }[];
  /** Reads Rust answered; and in `check`, how many were compared, how many differed, and the last few that did. */
  answered: number;
  checked: number;
  differed: number;
  failed: number;
  differences: Difference[];
}

/** Lines of a document read from the database at a time, so that other requests get their turn: at 2M rows, a few MB. */
const LINES = 8;
const KEPT = 20;

export class RustReads {
  readonly mode: RustMode;
  private readonly repo: Repo;
  private readonly core: RustCore;
  private readonly most: number;
  private readonly wait: boolean;
  private readonly log: (line: string) => void;
  private readonly copies = new Map<string, Copy>();
  private readonly counts = { answered: 0, checked: 0, differed: 0, failed: 0 };
  private readonly differences: Difference[] = [];
  /** Settled once no branch is being read from the database. */
  private opening: Promise<void> = Promise.resolve();
  private sweep: NodeJS.Timeout | null = null;
  private checking = new Set<Promise<void>>();

  constructor(repo: Repo, opts: RustOptions) {
    this.repo = repo;
    this.mode = opts.mode;
    this.core = opts.core;
    this.most = opts.branches ?? 4;
    this.wait = opts.wait ?? false;
    this.log = opts.log ?? ((l) => console.error(l));
    repo.on((e) => {
      if (e.type === "head" && this.copies.has(e.branch)) void this.latest(e.branch); // ready for the next read
      if (e.type === "branch" && e.change === "discarded") this.copies.delete(e.branch.name);
    });
  }

  /**
   * The branch's head, or later if it has moved since; null if it has no copy yet (one is
   * started) or the copy failed (one is started the next time).
   */
  async latest(branch: string): Promise<At | null> {
    const want = this.repo.branch(branch).head;
    const c = this.copies.get(branch) ?? this.start(branch);
    if (!c) return null;
    c.read = Date.now();
    if (!c.at && this.wait) await c.moving;
    if (!c.at) return null;
    // One step may have begun before the commit wanted; the next is sure to reach it.
    for (let i = 0; i < 2 && c.at.commit !== want; i++) {
      await (c.moving ??= this.run(branch, c, () => this.catchUp(branch, c)));
      if (this.copies.get(branch) !== c) return null;
    }
    return c.at;
  }

  /** A read's answer as JSON, or why not; null if it's to be answered here. */
  async ask(branch: string, name: ReadName, args: ReadArgs): Promise<Uint8Array | Refusal | null> {
    const at = await this.latest(branch);
    if (!at) return null;
    try {
      const r = await at.v.ask(name, JSON.stringify(args));
      this.counts.answered++;
      return r;
    } catch (e) {
      this.failed(`${name} ${JSON.stringify(args)} on ${branch}`, e);
      return null;
    }
  }

  /** An export's files; null if it's to be made here: by plugins, or refused. */
  async export(branch: string, opts: { allowInvalid: boolean; skipPlugins: boolean }): Promise<RustFile[] | null> {
    const at = await this.latest(branch);
    if (!at) return null;
    const key = JSON.stringify(opts);
    let files = at.exports.get(key);
    if (!files) at.exports.set(key, (files = this.filesOf(branch, at, opts)));
    return files;
  }
  private async filesOf(branch: string, at: At, opts: { allowInvalid: boolean; skipPlugins: boolean }): Promise<RustFile[] | null> {
    try {
      const r = await at.v.export(JSON.stringify({ ...opts, branch, commit: at.commit }));
      if (isRefusal(r)) return null;
      this.counts.answered++;
      const parts = r.parts();
      return (JSON.parse(r.files()) as { path: string; bytes: number; sha256: string }[]).map((f, i) => ({ ...f, parts: parts[i]!, part: (k) => r.part(i, k)! }));
    } catch (e) {
      this.failed(`the export of ${branch}`, e);
      return null;
    }
  }

  /**
   * In `check`: ask Rust for what was just answered at the branch's head, and say if it differs.
   * `answer` is the JSON answered, or an ApiError's code and message. Nothing waits for it.
   */
  check(branch: string, name: ReadName, args: ReadArgs, answer: string | Refusal): void {
    const commit = this.repo.branch(branch).head;
    const asked = (async () => {
      const at = await this.latest(branch);
      if (at?.commit !== commit) return; // it has no copy, or the branch has moved on
      const r = await at.v.ask(name, JSON.stringify(args));
      const said = (x: string | Uint8Array | Refusal) => (typeof x === "string" ? comparable(name, x) : x instanceof Uint8Array ? comparable(name, Buffer.from(x.buffer, x.byteOffset, x.byteLength).toString()) : `${x.code}: ${x.message}`);
      this.compare(branch, commit, name, args, said(answer), said(r));
    })();
    this.hold(asked.catch((e: unknown) => this.failed(`${name} ${JSON.stringify(args)} on ${branch}`, e)));
  }
  /** The same of an export: its files' names and hashes, or that it was refused. */
  checkExport(branch: string, opts: { allowInvalid: boolean; skipPlugins: boolean }, files: readonly { path: string; sha256: string }[]): void {
    const commit = this.repo.branch(branch).head;
    const list = (l: readonly { path: string; sha256: string }[]) => l.map((f) => `${f.path} ${f.sha256}`).join("\n");
    const asked = (async () => {
      const at = await this.latest(branch);
      if (at?.commit !== commit) return;
      const r = await this.export(branch, opts);
      if (r) this.compare(branch, commit, "export", opts, list(files), list(r));
    })();
    this.hold(asked);
  }
  /** Resolves once nothing is being read, caught up or compared (for tests and shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      const all = [...this.checking, ...[...this.copies.values()].flatMap((c) => c.moving ?? [])];
      if (!all.length) return;
      await Promise.all(all);
    }
  }

  status(): RustStatus {
    const copies = [...this.copies].map(([branch, c]) => ({ branch, commit: c.at?.commit ?? null, moving: c.moving !== null, ms: Math.round(c.ms) }));
    return { mode: this.mode, copies, ...this.counts, differences: this.differences };
  }

  private hold(p: Promise<void>): void {
    this.checking.add(p);
    void p.finally(() => this.checking.delete(p));
  }
  private compare(branch: string, commit: string, read: string, args: ReadArgs, typescript: string, rust: string): void {
    this.counts.checked++;
    if (typescript === rust) return;
    this.counts.differed++;
    let i = 0;
    while (typescript[i] === rust[i]) i++;
    const near = (s: string) => s.slice(Math.max(0, i - 80), i + 160);
    const d: Difference = { branch, commit, read, args, typescript: near(typescript), rust: near(rust) };
    this.differences.push(d);
    if (this.differences.length > KEPT) this.differences.shift();
    this.log(`The Rust core's answer differs: ${JSON.stringify(d)}`);
  }
  private failed(what: string, e: unknown): void {
    this.counts.failed++;
    this.log(`The Rust core failed at ${what}: ${(e as Error)?.message ?? String(e)}`);
  }

  /** Let go of copies of branches (not the root's) unread for long enough. How many were. */
  evictIdle(at = Date.now()): number {
    let n = 0;
    for (const [branch, c] of this.copies) {
      if (c.moving || at - c.read < keptFor(c.cost) || this.repo.branch(branch).parent === null) continue;
      this.copies.delete(branch);
      n++;
    }
    return n;
  }
  private armSweep(): void {
    this.sweep ??= setTimeout(() => {
      this.sweep = null;
      if (!this.repo.db.open) return;
      this.evictIdle();
      if (this.copies.size > 1) this.armSweep();
    }, SWEEP_MS);
    this.sweep.unref();
  }

  /** A copy of a branch, being read; null if there are as many as there may be. */
  private start(branch: string): Copy | null {
    if (this.repo.branch(branch).parent !== null) {
      const full = () => [...this.copies.keys()].filter((b) => this.repo.branch(b).parent !== null).length >= this.most;
      if (full() && (this.evictIdle(), full())) return null;
    }
    const c: Copy = { head: new this.core.Head(), at: null, moving: null, read: Date.now(), cost: 0, ms: 0 };
    this.copies.set(branch, c);
    this.armSweep();
    const from = performance.now();
    c.moving = this.run(branch, c, async () => {
      // One branch at a time: each is work for many threads, and takes one of the few that Node has for such things.
      const before = this.opening;
      let opened!: () => void;
      this.opening = new Promise((go) => (opened = go));
      try {
        await before;
        if (!this.repo.db.open || this.copies.get(branch) !== c) return;
        const commit = this.repo.lastSnapshot(branch);
        for (let n = 0; ; n += LINES) {
          const some = snapshotLines(this.repo.db, commit, n, LINES);
          if (!some.length) break;
          c.head.add(some);
          await new Promise((go) => setImmediate(go));
          if (!this.repo.db.open) return;
        }
        c.at = { commit, v: await c.head.open(), exports: new Map() };
      } finally {
        opened();
      }
      c.cost = performance.now() - from;
      if (this.repo.db.open) await this.catchUp(branch, c);
    });
    return c;
  }

  /** Take a step with a copy; if it fails, the copy is let go. */
  private async run(branch: string, c: Copy, step: () => Promise<void>): Promise<void> {
    await null; // so that it can't be over before `moving` is set to it
    const from = performance.now();
    try {
      await step();
    } catch (e) {
      if (this.repo.db.open) this.failed(`branch ${branch}`, e);
      if (this.copies.get(branch) === c) this.copies.delete(branch);
    } finally {
      c.ms = performance.now() - from;
      c.moving = null;
    }
  }
  private async catchUp(branch: string, c: Copy): Promise<void> {
    const next = this.repo.opsSince(branch, c.at!.commit);
    if (!next) throw new Error(`it isn't at a commit of it any more`);
    if (next.ops.length) c.at = { commit: next.head, v: await c.head.apply(next.ops), exports: new Map() };
  }
}
