// Snapshots in pieces (DESIGN §12.4): a snapshot is the document's lines (core's doclines.ts),
// each stored once under the SHA-256 of its text in `doc_pieces`, and listed in order in
// `snapshot_pieces`. A sheet's rows are cut into pieces at stable row IDs, so a piece no commit
// has changed is the same text, stored once, however many snapshots have it: a snapshot costs
// about the size of what changed since the last, not the whole project.

import { createHash } from "node:crypto";
import { docFromLines, docLines, type Doc } from "@thek42/sapwood-core";
import type { Db } from "./db.ts";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Store a commit's snapshot. Pieces already stored (by another snapshot) aren't stored again. */
export function writeSnapshot(db: Db, commit: string, doc: Doc): void {
  const piece = db.sql.prepare("INSERT INTO doc_pieces (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  const part = db.sql.prepare("INSERT INTO snapshot_pieces (commit_id, seq, hash) VALUES (?, ?, ?)");
  db.tx(() => {
    let seq = 0;
    for (const line of docLines(doc)) {
      const hash = hashOf(line);
      piece.run(hash, line);
      part.run(commit, seq++, hash);
    }
  });
}

/** Whether a commit has a snapshot. */
export function hasSnapshot(db: Db, commit: string): boolean {
  return db.one("SELECT 1 FROM snapshot_pieces WHERE commit_id = ? LIMIT 1", commit) !== undefined;
}

/** A commit's snapshot, read a piece at a time; undefined if it has none. */
export function readSnapshot(db: Db, commit: string): Doc | undefined {
  if (!hasSnapshot(db, commit)) return undefined;
  const rows = db.sql.prepare("SELECT p.data FROM snapshot_pieces s JOIN doc_pieces p ON p.hash = s.hash WHERE s.commit_id = ? ORDER BY s.seq").iterate(commit);
  return docFromLines((function* () {
    for (const r of rows) yield (r as { data: string }).data;
  })());
}

/** How many snapshots there are, and the bytes their pieces take (each piece once). */
export function snapshotStats(db: Db): { snapshots: number; pieces: number; bytes: number } {
  const s = db.one<{ n: number }>("SELECT COUNT(DISTINCT commit_id) AS n FROM snapshot_pieces")!;
  const p = db.one<{ n: number; bytes: number | null }>("SELECT COUNT(*) AS n, SUM(LENGTH(CAST(data AS BLOB))) AS bytes FROM doc_pieces")!;
  return { snapshots: s.n, pieces: p.n, bytes: p.bytes ?? 0 };
}
