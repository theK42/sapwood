// Moving entities to another pack (DESIGN §7.4): which refs a move would put out of reach,
// both ways, and formulas following moved cells. Sapwood.moveEntities and previewMove use
// these; they're apart so they can be tested on their own.

import type { Expr } from "../formula/bind.ts";
import type { ColId, PackId, RowId, SheetId, Workbook } from "../formula/model.ts";
import type { Entity, Project } from "../project/project.ts";
import { refsWithTargets } from "../project/refs.ts";
import { refAccepts } from "../schema/resolve.ts";
import { heldWithId, longValidationDue, idCandidates } from "../project/validate.ts";

/** A ref that a move would put out of reach: `from`'s `field` names `to`. */
export interface ReachBreak {
  from: string;
  fromType: string;
  field: string;
  to: string;
  toType: string;
}

/** Own pack or an ancestor; descendants too when the field allows it (§7.2). */
function reaches(wb: Workbook, from: PackId, to: PackId, reach?: "descendants"): boolean {
  return from === to || wb.canReach(from, to) || (reach === "descendants" && wb.canReach(to, from));
}

/**
 * The entities with exactly this ID, in document order: read from the rows validation holds
 * for it (DESIGN §12.4 step 5), or, while a long validation is due, from every entity.
 */
export function entitiesWithId(project: Project, id: string): Entity[] {
  const defining = heldWithId(project, id);
  if (!defining) return project.project().entities.filter((e) => e.id === id);
  const out: Entity[] = [];
  for (const at of defining) {
    const e = project.rowView(at.sheet, at.row)?.entity;
    if (e && e.id === id) out.push(e);
  }
  return out;
}

/**
 * For entities about to move to `pack`: refs in them to entities the new pack can't reach
 * (`needs`: moving those along would mend them), and refs to them from entities that won't
 * reach them there (`breaks`: moving those along too would mend them). The entities referring
 * to them come from what validation holds when it can, so a large project isn't read through.
 */
export function moveReach(project: Project, moving: readonly Entity[], pack: PackId): { needs: ReachBreak[]; breaks: ReachBreak[] } {
  const wb = project.wb;
  const ids = new Set(moving.map((e) => e.id!));
  const here = new Set(moving.map((e) => `${e.at.sheet}|${e.at.row}`));
  const inMove = (e: Entity) => here.has(`${e.at.sheet}|${e.at.row}`);
  // The entity a ref goes to: the first active one with its ID, of a type the ref may point at
  // (types may share an ID, §5.2); none when that's more than one type.
  const known = new Map<string, Entity | null>();
  const target = (id: string, targets: string[] | "any"): Entity | null => {
    const k = `${typeof targets === "string" ? targets : targets.join(",")}|${id}`;
    let t = known.get(k);
    if (t === undefined) {
      const ok = entitiesWithId(project, id).filter((e) => e.active && refAccepts(project.schema, targets, e.type));
      known.set(k, (t = new Set(ok.map((e) => e.type)).size === 1 ? ok[0]! : null));
    }
    return t;
  };
  // Who may refer to them, in document order: those validation knows refer to their IDs, or everyone.
  const order = new Map([...wb.sheets.keys()].map((s, n) => [s, n]));
  const pos = (e: Entity) => order.get(e.at.sheet)! * 2 ** 32 + (wb.sheet(e.at.sheet).rows.posOf(e.at.row) ?? 0);
  let users: Entity[];
  if (longValidationDue(project)) users = project.project().entities.filter((e) => !inMove(e));
  else {
    const seen = new Set<string>();
    users = [];
    for (const id of ids)
      for (const at of idCandidates(project, id)!.referring) {
        const k = `${at.sheet}|${at.row}`;
        if (seen.has(k) || here.has(k)) continue;
        seen.add(k);
        const e = project.rowView(at.sheet, at.row)?.entity;
        if (e) users.push(e);
      }
    users.sort((a, b) => pos(a) - pos(b));
  }
  const needs: ReachBreak[] = [];
  const breaks: ReachBreak[] = [];
  for (const e of [...moving].sort((a, b) => pos(a) - pos(b)))
    for (const [name, entry] of e.fields)
      for (const { id, targets } of refsWithTargets(project.schema, entry.value, entry.field.type)) {
        const t = target(id, targets);
        if (t && !inMove(t) && !reaches(wb, pack, t.pack, entry.field.reach)) needs.push({ from: e.id ?? "", fromType: e.type, field: name, to: id, toType: t.type });
      }
  for (const e of users) {
    if (!e.active) continue;
    for (const [name, entry] of e.fields)
      for (const { id, targets } of refsWithTargets(project.schema, entry.value, entry.field.type)) {
        if (!ids.has(id)) continue;
        const t = target(id, targets);
        if (t && inMove(t) && reaches(wb, e.pack, t.pack, entry.field.reach) && !reaches(wb, e.pack, pack, entry.field.reach)) breaks.push({ from: e.id ?? "", fromType: e.type, field: name, to: id, toType: t.type });
      }
  }
  return { needs, breaks };
}

/** Where a moved cell went: its new sheet, row and column. */
export interface Moved {
  sheet: SheetId;
  row: RowId;
  col: ColId;
}

/**
 * Whether followMove could change a formula that stays where it is, or find a problem in it:
 * it reads a cell of a moved row (`rows`, "sheet|row"), or names another sheet without saying
 * so. A walk that makes nothing, so every formula in a large project can be looked over quickly
 * and only these followed.
 */
export function readsMoved(e: Expr, host: SheetId, rows: ReadonlySet<string>): boolean {
  switch (e.k) {
    case "ref":
      return (e.p.row !== null && rows.has(`${e.sheet}|${e.p.row}`)) || (!e.explicit && e.sheet !== host);
    case "range":
      return (e.a.row !== null && rows.has(`${e.sheet}|${e.a.row}`)) || (e.b.row !== null && rows.has(`${e.sheet}|${e.b.row}`)) || (!e.explicit && e.sheet !== host);
    case "call":
      for (const a of e.args) if (readsMoved(a, host, rows)) return true;
      return false;
    case "bin":
      return readsMoved(e.l, host, rows) || readsMoved(e.r, host, rows);
    case "neg":
    case "pct":
    case "field":
      return readsMoved(e.e, host, rows);
    default:
      return false;
  }
}

/**
 * A formula with its references to moved cells pointed at where they went. `rows` are the
 * moved rows (`sheet|row`): a reference into one that has no new place (a cell outside any
 * field) can't follow, nor can a range touching one. `hostPack` is the pack the formula is
 * in after the move, for what it can reach.
 */
export function followMove(
  e: Expr,
  host: SheetId,
  moved: ReadonlyMap<string, Moved>,
  rows: ReadonlySet<string>,
  wb: Workbook,
  hostPack: PackId,
  /** The formula itself moves: everything it reads is checked for reach, not just moved cells. */
  hostMoved: boolean,
): { expr: Expr; changed: boolean; problems: string[] } {
  let changed = false;
  const problems: string[] = [];
  const reach = (sheet: SheetId) => {
    const s = wb.sheets.get(sheet);
    if (s && !wb.canReach(hostPack, s.pack)) problems.push(`#REACH!: it reads ${s.name}, which pack ${wb.packName(hostPack)} can't reach`);
  };
  const go = (x: Expr): Expr => {
    switch (x.k) {
      case "ref": {
        const p = x.p;
        const to = p.row !== null && p.col !== null ? moved.get(`${x.sheet}|${p.row}|${p.col}`) : undefined;
        if (to) {
          changed = true;
          reach(to.sheet);
          return { k: "ref", sheet: to.sheet, explicit: to.sheet !== host, p: { ...p, row: to.row, col: to.col } };
        }
        if (p.row !== null && rows.has(`${x.sheet}|${p.row}`)) problems.push("#REF!: it reads a cell of a moved row that isn't a field's, which stays behind");
        else if (hostMoved) reach(x.sheet);
        if (!x.explicit && x.sheet !== host) {
          changed = true;
          return { ...x, explicit: true };
        }
        return x;
      }
      case "range": {
        if ([x.a.row, x.b.row].some((r) => r !== null && rows.has(`${x.sheet}|${r}`))) problems.push("a range in it starts or ends on a moved row, and stays where it is");
        else if (hostMoved) reach(x.sheet);
        if (!x.explicit && x.sheet !== host) {
          changed = true;
          return { ...x, explicit: true };
        }
        return x;
      }
      case "call":
        return { ...x, args: x.args.map(go) };
      case "bin":
        return { ...x, l: go(x.l), r: go(x.r) };
      case "neg":
      case "pct":
      case "field":
        return { ...x, e: go(x.e) };
      default:
        return x;
    }
  };
  const expr = go(e);
  return { expr, changed, problems };
}
