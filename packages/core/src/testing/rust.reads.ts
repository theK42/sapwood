// What the Rust core's reads (rust/core/src/project/reads.rs) answer, against this core's API:
// the same questions asked of both, and the same JSON, or the same refusal, expected back.

import { comparable, readByName, type ReadArgs, type ReadName } from "../api/reads.ts";
import { ApiError, Sapwood } from "../api/sapwood.ts";
import type { ExportOptions } from "../export/json.ts";
import { ExportNeedsPlugins } from "../export/plugins.ts";
import type { Project } from "../project/project.ts";
import { pick, type Gen } from "./edits.ts";
import { isRefusal, type RustVersion } from "../rust.ts";

export interface Read {
  name: ReadName;
  args: ReadArgs;
}
/** An answer as comparable values. */
const plain = (name: string, text: string): unknown => JSON.parse(comparable(name, text)) as unknown;

/** Both answers to a read, as comparable values: JSON, or `{refused: code, message}`. */
export function bothAnswers(s: Sapwood, v: RustVersion, { name, args }: Read): { here: unknown; there: unknown } {
  let here: unknown;
  try {
    here = plain(name, JSON.stringify(readByName(s, name, args) ?? null));
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    here = { refused: e.code, message: e.message };
  }
  const r = v.read(name, JSON.stringify(args));
  return { here, there: typeof r !== "string" ? { refused: r.code, message: r.message } : plain(name, r) };
}

/** Reads to compare on a project: of everything in it where `g` is null, else some, picked. */
export function readsOf(p: Project, g: Gen | null): Read[] {
  const out: Read[] = [];
  const add = (name: ReadName, args: ReadArgs = {}) => out.push({ name, args });
  const some = <T,>(xs: readonly T[], n: number): readonly T[] => (g && xs.length > n ? Array.from({ length: n }, () => pick(g, xs)) : xs);
  const sheets = [...p.doc.sheets.values()];
  const types = [...p.schema.types.keys()];
  const named = [...types, ...p.schema.traits.keys(), "Nope"];
  const ids = ["a", "b", "c", "n", "t", "A", "old", "fresh", "zz", "Config", "", "~s1.s1r7"];
  const packs = [...p.wb.packs.keys(), "nope"];
  const locales = ["en", "fr", "ja", "xx"];
  const variants = ["ios,1.4", "web 1.0", "android+2.0", "ios", "ios,1.4,fr", "clientVersion=1.4 platform=web locale=ja", "ios,android,1.0", "nope", "x=1", "locale=zz", "platform=2", "fr,ja", "ios,1.0,1.4"];

  add("outline");
  for (const s of some(sheets, 2)) {
    add("rows", { sheet: s.id, from: 0, count: 50 });
    add("rows", { sheet: s.id, from: 3, count: 2 });
    for (const [row, col] of some([0, 1, 2, 3, 4, 5, 9, 11].flatMap((r) => [0, 1, 4, 5, 7, 8].map((c) => [r, c] as const)), 6)) add("idsAt", { sheet: s.id, row, col });
    for (const row of some([...s.rows.order], 4)) {
      add("formAt", { sheet: s.id, row });
      add("rowPos", { sheet: s.id, row });
      for (const col of some([...s.cols.order], 3)) add("cell", { sheet: s.id, row, col });
    }
    add("issueRows", { sheet: s.id, limit: 5, offset: 1 });
    add("validate", { sheet: s.name });
  }
  add("rows", { sheet: "nope", from: 0, count: 1 });
  add("cell", { sheet: "nope", row: "x", col: "y" });
  add("formsAt", { rows: sheets.slice(0, 3).flatMap((s) => s.rows.order.slice(0, 3).map((row) => ({ sheet: s.id, row }))).concat({ sheet: "nope", row: "x" }) });
  for (const level of ["error", "warning"]) add("issueRows", { level }), add("validate", { level, offset: 2, limit: 3 });
  add("issueRows");
  for (const id of some(ids, 4)) {
    for (const type of some([undefined, "Weapon", "Ammo", "Hit", "Nope"], 2)) {
      const t = type === undefined ? {} : { type };
      add("refs", { id, ...t });
      add("form", { id, ...t });
      add("get", { id, ...t });
      for (const locale of some(locales, 1)) add("get", { id, ...t, locale });
      for (const variant of some(variants, 2)) add("get", { id, ...t, variant });
    }
  }
  add("get", { id: "a", type: "Weapon", locale: "fr", variant: "ios,1.4,ja" });
  for (const query of some(["a", "wea", "b", "s", "t", "dlc", "cheap", "", "A ", "o", "axe top"], 3)) {
    add("search", { query });
    add("search", { query, types: 1, sheets: 2, entities: 2 });
    add("searchCells", { query });
    add("searchCells", { query, limit: 3 });
    // Past 7, which of equally good ones are cut hangs on how this core gathers them.
    for (const from of some(packs.slice(0, -1), 1)) for (const targets of some([null, ["Weapon"], ["Hit"], ["Ammo", "Drop"], ["Nope"]], 2)) add("idSuggestions", { prefix: query, from, ...(targets ? { targets } : {}), ...(query.length % 2 ? { reach: "descendants" } : {}), limit: 7 });
  }
  for (const type of some(named, 2)) {
    for (const search of some(["", "a", "t", "S", "dlc"], 2)) for (const [offset, limit] of some([[0, 100], [1, 2]] as const, 1)) add("entityList", { type, search, offset, limit });
    add("typeView", { type });
    add("typeRows", { type, from: 0, count: 100 });
    add("typeRows", { type, from: 2, count: 2 });
    for (const pack of some(packs, 2)) add("placing", { type, pack });
    add("query", { type });
    add("query", { type, inactive: true });
    for (const pack of some(["root", "dlc", "more", "x1a", "nope"], 1)) add("query", { type, pack });
    for (const locale of some(locales, 1)) add("query", { type, locale });
    for (const variant of some(variants, 2)) add("query", { type, variant });
    for (const where of some(["power>2", "power<=5", "title~o", "title=Axe", "power!=5", "next=a", "also=a", "cost.amount>=2", "cost.currency=gold", "shape.w=1", "title>=B", "$active=true", "power=", "tags~X", "element=fire", "extra={\"n\":2}", "nope=1", "power", " title = Axe ", "=3", "title<c", "n<3", "$id~A", "item=a"], 3)) add("query", { type, where: [where] });
    add("query", { type, where: ["power>0", "$id!=a"], inactive: true });
    add("singleton", { type });
  }
  add("experiments");
  add("variants", { today: "2027-01-15" });
  for (const pack of some([undefined, ...[...p.doc.packs.values()].map((x) => x.name), "nope"], 2)) add("suggestMoves", pack === undefined ? {} : { pack });
  for (const s of some(sheets, 2)) add("armMarks", { sheet: s.id });
  const arms = [...p.doc.experiments.values()].flatMap((x) => x.arms.map((a) => `${x.name}/${a.name}`));
  for (const arm of some([...arms, ...arms, "price/nope", "nope/x", "price", "PRICE/ Cheap ", "price/control"], 2))
    for (const id of some(ids, 3)) for (const type of some([undefined, "Weapon", "Ammo", "Hit"], 1)) add("getInArm", { arm, id, ...(type === undefined ? {} : { type }) });
  for (const locale of some(locales, 2)) add("translationLines", { locale }), add("translationLines", { locale, todo: true });
  return out;
}

/** The export by both cores, as comparable text: each file's path, SHA-256 and text, or why not. */
export async function bothExports(s: Sapwood, v: RustVersion, opts: ReadArgs): Promise<{ here: unknown; there: unknown }> {
  const files = (l: { path: string; sha256: string; bytes: number; text: string }[]) => l.map((f) => `${f.path} ${f.bytes} ${f.sha256}\n${f.text}`);
  let here: unknown;
  try {
    here = files(s.export(opts as ExportOptions).map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes, text: f.parts.join("") })));
  } catch (e) {
    here = e instanceof ExportNeedsPlugins ? "plugins" : (e as Error).message;
  }
  const r = await v.export(JSON.stringify(opts));
  if (isRefusal(r)) return { here, there: r.code === "needs-plugins" ? "plugins" : r.message };
  const list = JSON.parse(r.files()) as { path: string; bytes: number; sha256: string }[];
  const parts = r.parts();
  const text = (i: number) => Buffer.concat(Array.from({ length: parts[i]! }, (_, k) => r.part(i, k)!)).toString();
  return { here, there: files(list.map((f, i) => ({ ...f, text: text(i) }))) };
}
