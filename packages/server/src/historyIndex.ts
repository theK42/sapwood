// The history index (DESIGN §8.7): for each commit, keys for what it touched (core's
// applyIndexed), so an entity's or a cell's history is found by its keys rather than by
// replaying every commit. Each commit's keys are written as it's made (Repo.addCommit); the
// commits from before the index are indexed once, when the database moves to version 5.

import { HISTORY_ALL, type Op } from "@thek42/sapwood-core";
import type { Core, State } from "./core.ts";
import type { Db } from "./db.ts";
import { readState } from "./snapshots.ts";

/** Write a commit's history keys. */
export function writeHistoryKeys(db: Db, commit: string, keys: Iterable<string>): void {
  for (const k of keys) db.run("INSERT OR IGNORE INTO commit_keys (key, commit_id) VALUES (?, ?)", k, commit);
}

/**
 * Index every commit but the first: replayed from the first commit's document, along first
 * parents (a commit's ops are against its first parent), each document kept only while a
 * commit after it is still to come. Writes the inverse of any commit without one (those from
 * before version 4) on the way. A commit whose document can't be had is keyed HISTORY_ALL: it
 * may have changed anything, so every history looks at it.
 */
export function indexAllCommits(db: Db, core: Core): void {
  const rows = db.all<{ id: string; parent: string | null }>("SELECT id, parent FROM commits ORDER BY depth, rowid");
  const pending = new Map<string, number>();
  for (const r of rows) if (r.parent !== null) pending.set(r.parent, (pending.get(r.parent) ?? 0) + 1);
  const inverted = new Set(db.all<{ commit_id: string }>("SELECT commit_id FROM commit_inverses").map((r) => r.commit_id));
  const docs = new Map<string, State>();
  for (const r of rows) {
    if (r.parent === null) {
      const doc = readState(db, r.id, core);
      if (doc && pending.has(r.id)) docs.set(r.id, doc);
      continue;
    }
    const left = pending.get(r.parent)! - 1;
    pending.set(r.parent, left);
    const parent = docs.get(r.parent);
    if (left === 0) docs.delete(r.parent);
    const ops = db.all<{ op: string }>("SELECT op FROM commit_ops WHERE commit_id = ? ORDER BY seq", r.id).map((o) => JSON.parse(o.op) as Op);
    let done: { inverse: Op[]; keys: Set<string> } | null = null;
    let doc: State | undefined;
    if (parent) {
      doc = left === 0 ? parent : parent.fork();
      try {
        done = doc.applyIndexed(ops);
      } catch {
        doc = undefined;
      }
    }
    writeHistoryKeys(db, r.id, done ? done.keys : [HISTORY_ALL]);
    if (done && !inverted.has(r.id)) db.run("INSERT INTO commit_inverses (commit_id, ops) VALUES (?, ?)", r.id, JSON.stringify(done.inverse));
    if (doc && pending.has(r.id)) docs.set(r.id, doc);
  }
}
