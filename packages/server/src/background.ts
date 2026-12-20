// Long validations in the background (DESIGN §12.4 step 4). A full validation reads every row:
// at 2M rows, about 15 s; one after a schema change reads every row of the types it touches.
// Everything on the server runs on one thread, so rather than block it,
// each project due one is validated a slice at a time (Sapwood.validateSlice), with requests
// answered in between. Edits between slices are fine: validation reads again what they changed.
// A land, a merge or an export still waits for validation, finishing it there.
//
// Some work holds a project in a state nothing else may see while it runs: a schema preview
// applies the schema, validates, and takes it back (DESIGN §12.4 step 5). That runs as steps too
// (`exclusive`), one such at a time, with everything else that reads or changes a project held
// at the gate (`free`) meanwhile; the server goes on answering what doesn't.

import type { ValidationProgress } from "@thek42/sapwood-core";
import type { Served } from "@thek42/sapwood-core/node";

export interface Waiter {
  /** How far it has got, at most every `progressEvery` ms. */
  progress?(at: ValidationProgress): void;
  /** Validation is up to date (or failed, which is logged). */
  done?(): void;
}

export interface BackgroundOptions {
  /** How long each slice runs before requests get a turn (default 50 ms). */
  sliceMs?: number;
  /** How often waiters hear progress (default 1 s). */
  progressEvery?: number;
}

export class Background {
  private readonly running = new Map<Served, { waiters: Waiter[]; told: number }>();
  private scheduled = false;
  private readonly sliceMs: number;
  private readonly progressEvery: number;
  private idleWaiters: (() => void)[] = [];
  /** While work runs exclusive: settled once it's done. */
  private holding: Promise<void> | null = null;

  constructor(opts: BackgroundOptions = {}) {
    this.sliceMs = opts.sliceMs ?? 50;
    this.progressEvery = opts.progressEvery ?? 1000;
  }

  /** Validate a project in the background, if a long validation is due; `w` hears how it goes (done at once if none is due). */
  want(s: Served, w: Waiter = {}): void {
    if (!s.validationDue()) {
      w.done?.();
      return;
    }
    const r = this.running.get(s);
    if (r) r.waiters.push(w);
    else this.running.set(s, { waiters: [w], told: 0 });
    this.schedule();
  }

  /** Whether exclusive work is running: nothing else may read or change a project until it's done (`free`). */
  get held(): boolean {
    return this.holding !== null;
  }

  /** Resolves once no exclusive work is running: what reads or changes a project waits here first. */
  async free(): Promise<void> {
    while (this.holding) await this.holding;
  }

  /**
   * Run steps with every project to themselves: a slice at a time, other requests answered in
   * between but none that reads or changes a project (they wait at `free`), nor background
   * validation. `start` makes the steps once it's their turn. Undefined if `signal` aborts first
   * (the client went), the steps returned early.
   */
  async exclusive<R>(start: () => Generator<void, R, void>, signal?: AbortSignal): Promise<R | undefined> {
    await this.free();
    let done!: () => void;
    this.holding = new Promise((r) => (done = r));
    try {
      const steps = start();
      let from = performance.now();
      for (;;) {
        const r = steps.next();
        if (r.done) return r.value;
        if (performance.now() - from < this.sliceMs) continue;
        await new Promise((go) => setImmediate(go));
        if (signal?.aborted) {
          steps.return(undefined as never);
          return undefined;
        }
        from = performance.now();
      }
    } finally {
      this.holding = null;
      done();
      this.schedule();
    }
  }

  /** Whether a project is being validated. */
  has(s: Served): boolean {
    return this.running.has(s);
  }

  /** Projects being validated. */
  get size(): number {
    return this.running.size;
  }

  /** Resolves once nothing is being validated (for tests and shutdown). */
  idle(): Promise<void> {
    if (!this.running.size) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private schedule(): void {
    if (this.scheduled || !this.running.size) return;
    this.scheduled = true;
    setImmediate(() => this.tick());
  }

  /** A slice of each project's validation, then a turn for everything else. */
  private tick(): void {
    this.scheduled = false;
    if (this.holding) return; // scheduled again once it's done
    for (const [s, r] of [...this.running]) {
      let at: ValidationProgress | null;
      try {
        at = s.validateSlice(this.sliceMs);
      } catch (e) {
        console.error(e);
        at = null;
      }
      if (at === null) {
        this.running.delete(s);
        for (const w of r.waiters) this.tell(() => w.done?.());
      } else if (performance.now() - r.told >= this.progressEvery) {
        r.told = performance.now();
        for (const w of r.waiters) this.tell(() => w.progress?.(at));
      }
    }
    if (this.running.size) this.schedule();
    else for (const f of this.idleWaiters.splice(0)) f();
  }

  private tell(f: () => void): void {
    try {
      f();
    } catch (e) {
      console.error(e); // one waiter's failure doesn't stop the rest
    }
  }
}
