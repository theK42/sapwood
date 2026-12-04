// Full validations in the background (DESIGN §12.4 step 4). A full validation reads every row:
// at 2M rows, about 15 s. Everything on the server runs on one thread, so rather than block it,
// each project due one is validated a slice at a time (Sapwood.validateSlice), with requests
// answered in between. Edits between slices are fine: validation reads again what they changed.
// A land, a merge or an export still waits for validation, finishing it there.

import type { Sapwood, ValidationProgress } from "@thek42/sapwood-core";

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
  private readonly running = new Map<Sapwood, { waiters: Waiter[]; told: number }>();
  private scheduled = false;
  private readonly sliceMs: number;
  private readonly progressEvery: number;
  private idleWaiters: (() => void)[] = [];

  constructor(opts: BackgroundOptions = {}) {
    this.sliceMs = opts.sliceMs ?? 50;
    this.progressEvery = opts.progressEvery ?? 1000;
  }

  /** Validate a project in the background, if a full validation is due; `w` hears how it goes (done at once if none is due). */
  want(s: Sapwood, w: Waiter = {}): void {
    if (!s.validationDue()) {
      w.done?.();
      return;
    }
    const r = this.running.get(s);
    if (r) r.waiters.push(w);
    else this.running.set(s, { waiters: [w], told: 0 });
    this.schedule();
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
