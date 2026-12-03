// Snapshots in pieces (DESIGN §12.4): a snapshot is the document's lines (core's doclines.ts),
// each stored once under the SHA-256 of its text in `doc_pieces`, and listed in order in
// `snapshot_pieces`. A sheet's rows are cut into pieces at stable row IDs, so a piece no commit
// has changed is the same text, stored once, however many snapshots have it: a snapshot costs
// about the size of what changed since the last, not the whole project.

import { createHash } from "node:crypto";
import { docFromLines, docHeader, sheetLines, type Doc, type SheetDoc } from "@thek42/sapwood-core";
import type { Db } from "./db.ts";

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A sheet's lines as last stored in a database, by their hashes, with what the sheet was made
 * of then. The document is copy-on-write (core's `own`): once a snapshot marks a sheet shared,
 * any later change to it makes new rows, columns and maps, so a sheet whose parts are all the
 * same objects is unchanged, and its lines needn't be made and hashed again (at 2M rows, most
 * of a snapshot's time). Per database: its hashes are of pieces stored there.
 */
interface SheetHashes {
  parts: unknown[];
  hashes: string[];
}
const known = new WeakMap<Db, WeakMap<SheetDoc["cells"], SheetHashes>>();
const partsOf = (s: SheetDoc): unknown[] => [s.id, s.name, s.pack, s.kind, s.rows, s.cols, s.cells, s.formats, s.layouts, s.rowFlags];
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Store a commit's snapshot. Pieces already stored (by another snapshot) aren't stored again. */
export function writeSnapshot(db: Db, commit: string, doc: Doc): void {
  const piece = db.sql.prepare("INSERT INTO doc_pieces (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  const part = db.sql.prepare("INSERT INTO snapshot_pieces (commit_id, seq, hash) VALUES (?, ?, ?)");
  let mine = known.get(db);
  if (!mine) known.set(db, (mine = new WeakMap()));
  const cache = mine;
  const learned: [SheetDoc["cells"], SheetHashes][] = [];
  db.tx(() => {
    let seq = 0;
    const line = (text: string): string => {
      const hash = hashOf(text);
      piece.run(hash, text);
      part.run(commit, seq++, hash);
      return hash;
    };
    line(JSON.stringify(docHeader(doc)));
    for (const s of doc.sheets.values()) {
      const was = cache.get(s.cells);
      const parts = partsOf(s);
      if (was && same(was.parts, parts)) {
        for (const hash of was.hashes) part.run(commit, seq++, hash);
        continue;
      }
      const hashes: string[] = [];
      for (const text of sheetLines(s)) hashes.push(line(text));
      s.shared = true; // from here, a change to the sheet makes new parts (see SheetHashes)
      learned.push([s.cells, { parts, hashes }]);
    }
  });
  for (const [cells, h] of learned) cache.set(cells, h); // once its pieces are surely stored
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
