// Snapshots in pieces (DESIGN §12.4): a snapshot is the document's lines (core's doclines.ts),
// each stored once under the SHA-256 of its text in `doc_pieces`, and listed in order in
// `snapshot_pieces`. A sheet's rows are cut into pieces at stable row IDs, so a piece no commit
// has changed is the same text, stored once, however many snapshots have it: a snapshot costs
// about the size of what changed since the last, not the whole project.

import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import type { Core, State } from "./core.ts";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The last document stored in a database, kept (a fork: nothing writes to it) with each sheet's
 * hashes: a sheet the next one shares with it (State.shares) is the same lines, and its lines
 * needn't be made and hashed again (at 2M rows, most of a snapshot's time).
 */
const last = new WeakMap<Db, { state: State; hashes: Map<string, string[]> }>();

/** Store a commit's snapshot. Pieces already stored (by another snapshot) aren't stored again. */
export function writeSnapshot(db: Db, commit: string, state: State): void {
  const piece = db.sql.prepare("INSERT INTO doc_pieces (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  const part = db.sql.prepare("INSERT INTO snapshot_pieces (commit_id, seq, hash) VALUES (?, ?, ?)");
  const was = last.get(db);
  const hashes = new Map<string, string[]>();
  db.tx(() => {
    let seq = 0;
    const line = (text: string): string => {
      const hash = hashOf(text);
      piece.run(hash, text);
      part.run(commit, seq++, hash);
      return hash;
    };
    line(state.header());
    for (const id of state.sheetIds()) {
      const known = was && state.shares(was.state, id) ? was.hashes.get(id) : undefined;
      if (known) {
        for (const hash of known) part.run(commit, seq++, hash);
        hashes.set(id, known);
        continue;
      }
      hashes.set(id, state.sheetLines(id).map(line));
    }
  });
  const kept = state.fork();
  db.afterCommit(() => last.set(db, { state: kept, hashes }));
}

/** Whether a commit has a snapshot. */
export function hasSnapshot(db: Db, commit: string): boolean {
  return db.one("SELECT 1 FROM snapshot_pieces WHERE commit_id = ? LIMIT 1", commit) !== undefined;
}

/** A commit's snapshot, as a document of a core; undefined if it has none. */
export function readState(db: Db, commit: string, core: Core): State | undefined {
  if (!hasSnapshot(db, commit)) return undefined;
  const rows = db.all<{ data: string }>("SELECT p.data FROM snapshot_pieces s JOIN doc_pieces p ON p.hash = s.hash WHERE s.commit_id = ? ORDER BY s.seq", commit);
  return core.open(rows.map((r) => r.data));
}

/** Some of a snapshot's lines, from its `from`th on: none past its end. */
export function snapshotLines(db: Db, commit: string, from: number, count: number): string[] {
  return db
    .all<{ data: string }>("SELECT p.data FROM snapshot_pieces s JOIN doc_pieces p ON p.hash = s.hash WHERE s.commit_id = ? AND s.seq >= ? AND s.seq < ? ORDER BY s.seq", commit, from, from + count)
    .map((r) => r.data);
}

/** How many snapshots there are, and the bytes their pieces take (each piece once). */
export function snapshotStats(db: Db): { snapshots: number; pieces: number; bytes: number } {
  const s = db.one<{ n: number }>("SELECT COUNT(DISTINCT commit_id) AS n FROM snapshot_pieces")!;
  const p = db.one<{ n: number; bytes: number | null }>("SELECT COUNT(*) AS n, SUM(LENGTH(CAST(data AS BLOB))) AS bytes FROM doc_pieces")!;
  return { snapshots: s.n, pieces: p.n, bytes: p.bytes ?? 0 };
}
