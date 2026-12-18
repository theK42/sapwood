// Snapshots in pieces (DESIGN §12.4): a snapshot is the document's lines (core's doclines.ts),
// each stored once under the SHA-256 of its text in `doc_pieces`, and listed in order in
// `snapshot_pieces`. A sheet's rows are cut into pieces at stable row IDs, so a piece no commit
// has changed is the same text, stored once, however many snapshots have it: a snapshot costs
// about the size of what changed since the last, not the whole project.

import { createHash } from "node:crypto";
import {
  CHECKS_VERSION, checksEpoch, docFromLines, docHeader, savedChecks, sheetLines, VALUES_VERSION,
  type Doc, type Project, type SavedChecks, type SavedValue, type SheetDoc, type SheetId,
} from "@thek42/sapwood-core";
import type { Db } from "./db.ts";
import type { Core, State } from "./core.ts";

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

/**
 * The Rust core's last document stored in a database, kept (a fork: nothing writes to it) with
 * each sheet's hashes: a sheet the next one shares with it (State.shares) is the same lines.
 */
const lastRust = new WeakMap<Db, { state: State; hashes: Map<string, string[]> }>();

/** Store a commit's snapshot. Pieces already stored (by another snapshot) aren't stored again. */
export function writeSnapshot(db: Db, commit: string, state: State): void {
  const doc = state.local();
  if (!doc) return writeRust(db, commit, state);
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
  db.afterCommit(() => {
    for (const [cells, h] of learned) cache.set(cells, h); // once its pieces are surely stored
  });
}

function writeRust(db: Db, commit: string, state: State): void {
  const piece = db.sql.prepare("INSERT INTO doc_pieces (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  const part = db.sql.prepare("INSERT INTO snapshot_pieces (commit_id, seq, hash) VALUES (?, ?, ?)");
  const was = lastRust.get(db);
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
  db.afterCommit(() => lastRust.set(db, { state: kept, hashes }));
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

// Saved values and checks (DESIGN §12.4 steps 3 and 4): beside a snapshot, its formulas' values
// and what each read, as the engine worked them out (Engine.savedValues), and what validation
// keeps of each row (savedChecks), so a project built from the snapshot needn't work out its
// formulas or read its rows again. Stored like the snapshot, in pieces in `doc_pieces`, listed
// in `snapshot_values`: a header line (`{"version", "checks"}`: VALUES_VERSION, CHECKS_VERSION),
// then each sheet's values and checks in lines of up to SAVED_LINE. Either of another version
// isn't read: it's worked out again.

/** Formulas, or rows, to a line. */
const SAVED_LINE = 2000;

interface Known {
  epoch: number;
  hashes: string[];
}
/**
 * A sheet's lines as last stored from a project, by its epoch for the sheet (Engine.valuesEpoch,
 * checksEpoch): values, then checks.
 */
const knownLines = new WeakMap<Db, WeakMap<Project, Map<SheetId, [Known | undefined, Known | undefined]>>>();

/**
 * Store a commit's formulas' values and validation's checks, from a project at that commit (and
 * in no task): replaces any stored before. Validates the project if it isn't. A sheet whose
 * values or checks haven't changed since they were last stored from the same project isn't
 * written out again.
 */
export function writeValues(db: Db, commit: string, p: Project, opts: { checks?: boolean } = {}): void {
  const checks = opts.checks ?? true;
  const piece = db.sql.prepare("INSERT INTO doc_pieces (hash, data) VALUES (?, ?) ON CONFLICT (hash) DO NOTHING");
  const part = db.sql.prepare("INSERT INTO snapshot_values (commit_id, seq, hash) VALUES (?, ?, ?)");
  let mine = knownLines.get(db);
  if (!mine) knownLines.set(db, (mine = new WeakMap()));
  let cache = mine.get(p);
  if (!cache) mine.set(p, (cache = new Map()));
  const known = cache;
  const learned: [SheetId, 0 | 1, Known][] = [];
  db.tx(() => {
    db.run("DELETE FROM snapshot_values WHERE commit_id = ?", commit);
    let seq = 0;
    const line = (text: string): string => {
      const hash = hashOf(text);
      piece.run(hash, text);
      part.run(commit, seq++, hash);
      return hash;
    };
    const lines = <T>(id: SheetId, k: 0 | 1, epoch: number, items: () => T[], key: string): void => {
      const was = known.get(id)?.[k];
      if (was && was.epoch === epoch) {
        for (const hash of was.hashes) part.run(commit, seq++, hash);
        return;
      }
      const all = items();
      const hashes: string[] = [];
      for (let i = 0; i < all.length; i += SAVED_LINE) hashes.push(line(JSON.stringify({ sheet: id, [key]: all.slice(i, i + SAVED_LINE) })));
      learned.push([id, k, { epoch, hashes }]);
    };
    line(JSON.stringify(checks ? { version: VALUES_VERSION, checks: CHECKS_VERSION } : { version: VALUES_VERSION }));
    for (const id of p.doc.sheets.keys()) {
      lines(id, 0, p.engine.valuesEpoch(id), () => p.engine.savedValues(id), "values");
      if (checks && p.wb.sheets.get(id)?.kind === "data") lines(id, 1, checksEpoch(p, id), () => savedChecks(p, id), "checks");
    }
  });
  db.afterCommit(() => {
    // Once their pieces are surely stored.
    for (const [id, k, h] of learned) {
      let x = known.get(id);
      if (!x) known.set(id, (x = [undefined, undefined]));
      x[k] = h;
    }
  });
}

/** Whether a commit has checks stored, of this CHECKS_VERSION. */
export function hasChecks(db: Db, commit: string): boolean {
  const r = db.one<{ data: string }>("SELECT p.data FROM snapshot_values s JOIN doc_pieces p ON p.hash = s.hash WHERE s.commit_id = ? AND s.seq = 0", commit);
  if (!r) return false;
  const h = JSON.parse(r.data) as { version?: number; checks?: number };
  return h.version === VALUES_VERSION && h.checks === CHECKS_VERSION;
}

/** Whether a commit has values stored. */
export function hasValues(db: Db, commit: string): boolean {
  return db.one("SELECT 1 FROM snapshot_values WHERE commit_id = ? LIMIT 1", commit) !== undefined;
}

/** Each sheet's saved values or checks, given once (and then let go). */
export type SavedBySheet<T> = (sheet: SheetId) => T | undefined;

/**
 * A commit's stored values, for Project.fromDoc, and checks, for restoreChecks; undefined if
 * it has none, or of another VALUES_VERSION. Checks undefined if of another CHECKS_VERSION.
 */
export function readValues(db: Db, commit: string): { values: SavedBySheet<SavedValue[]>; checks?: SavedBySheet<SavedChecks> } | undefined {
  const rows = db.sql.prepare("SELECT p.data FROM snapshot_values s JOIN doc_pieces p ON p.hash = s.hash WHERE s.commit_id = ? ORDER BY s.seq").iterate(commit);
  let header = true;
  let withChecks = false;
  const values = new Map<SheetId, SavedValue[]>();
  const checks = new Map<SheetId, SavedChecks>();
  const add = <T>(m: Map<SheetId, T[]>, sheet: SheetId, items: T[]) => {
    const list = m.get(sheet);
    if (list) for (const v of items) list.push(v);
    else m.set(sheet, items);
  };
  for (const r of rows) {
    const x = JSON.parse((r as { data: string }).data) as { version?: number; checks?: number | SavedChecks; sheet?: SheetId; values?: SavedValue[] };
    if (header) {
      if (x.version !== VALUES_VERSION) return undefined; // (the statement is reset when let go)
      withChecks = x.checks === CHECKS_VERSION;
      header = false;
    } else if (x.values) add(values, x.sheet!, x.values);
    else if (withChecks && Array.isArray(x.checks)) add(checks, x.sheet!, x.checks);
  }
  if (header) return undefined;
  const once =
    <T>(m: Map<SheetId, T>): SavedBySheet<T> =>
    (sheet) => {
      const v = m.get(sheet);
      m.delete(sheet);
      return v;
    };
  return withChecks ? { values: once(values), checks: once(checks) } : { values: once(values) };
}
