// The form view (DESIGN §9.3): every field of one entity in one form, beside the sheet or
// type view, built from the schema as the value panel's forms are. A field a formula
// computes is shown but not edited, with "Show in the sheet" and "Replace the formula with
// its value". Each change is one change of the task, written as a patch (`set`), so a split
// struct or a list spread over columns is written to its columns, and a new ID renames the
// entity and the refs to it. The form is read through the source (DESIGN §12.4 step 5): core
// works it out (api/form.ts), here or on the server.
//
// NewEntityPanel makes a new entity from a form: its type, pack and ID, and any fields,
// placed by the rules of §9.3 (the only sheet with the type, the user's pick of several, or
// the sheet named after the type, made if it isn't there).

import { useEffect, useMemo, useState } from "react";
import { formatType, type FieldDef, type FieldType, type FormArmJson, type FormFieldJson, type FormJson, type FormOverrideJson, type FormTranslationJson, type JsonValue, type PackId, type Patch, type PlacingJson, type ResolvedSchema, type RowId, type SheetId } from "@thek42/sapwood-core";
import { aOrAn, refusal } from "./form.ts";
import type { Source } from "./head.ts";
import { useSource } from "./hooks.ts";
import { issuesByPath, summary } from "./panel.ts";
import { Fields, Issues, nameColumn, RefScope, Value } from "./ValuePanel.tsx";

/** The row of the entity the form shows, by stable IDs, so it stays on it as rows move. */
export interface FormRow {
  sheet: SheetId;
  row: RowId;
}

interface Props {
  source: Source;
  at: FormRow;
  canEdit: boolean;
  /** Make a change, as patches: the reason, if it's refused. */
  apply(patches: Patch[]): Promise<string | null>;
  /** Show a cell on its sheet (0-based; col null: the row). */
  goTo(sheet: SheetId, row: number, col: number | null): void;
  /** A new entity of this type, from a form. */
  newEntity(type: string, pack: PackId): void;
  /** Absent on the entity page, where the form isn't closed. */
  close?: () => void;
  embedded?: boolean;
  /** Move this entity to another pack. */
  move?: (id: string, type: string) => void;
  /** This entity's history. */
  history?: (id: string) => void;
}

const nested = (k: string) => k === "struct" || k === "union" || k === "list" || k === "json";

function Head(p: { title: string; close?: (() => void) | undefined }) {
  return (
    <div className="issues-head">
      <h2>{p.title}</h2>
      <span className="spacer" />
      {p.close && (
        <button className="button quiet" onClick={p.close} title="Close" aria-label="Close the form">
          ×
        </button>
      )}
    </div>
  );
}

/** Beside a sheet, a panel; on the entity page, the page's right-hand part. */
const frame = (embedded: boolean | undefined) => (embedded ? "entity-form" : "issues value-panel form-panel");

export function FormPanel(p: Props) {
  const tick = useSource(p.source);
  const wb = p.source.outline.project.wb;
  const schema = p.source.outline.project.schema;
  // Read again as the project changes; the last one stays meanwhile, unless the row changed.
  const [read, setRead] = useState<{ at: FormRow; form: FormJson | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    const at = p.at;
    p.source.reads.form(at.sheet, at.row).then(
      (form) => !gone && (setRead({ at, form }), setFailed(null)),
      (e: unknown) => !gone && setFailed((e as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, p.at.sheet, p.at.row, tick]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [p.at.sheet, p.at.row]);
  const form = read && read.at.sheet === p.at.sheet && read.at.row === p.at.row ? read.form : undefined;

  if (!form)
    return (
      <aside className={frame(p.embedded)} aria-label="Form">
        <Head title="Form" close={p.close} />
        <p className="muted small pad">{failed ?? (form === undefined ? "Reading…" : "This row isn't an entity's: put a type in column A and an ID in column B.")}</p>
      </aside>
    );

  const e = form;
  const sheet = wb.sheet(e.sheet);
  const rowPos = e.rowPos;
  const readOnly = !p.canEdit;
  const defs = new Map((schema.types.get(e.type)?.fields ?? []).map((f) => [f.def.name, f.def]));

  const run = (patches: Patch[]) =>
    void p.apply(patches).then((why) => setError(why), (x: unknown) => setError(refusal(x) ?? (x as Error).message));
  /** A write by the entity's ID. */
  const write = (fields: Record<string, JsonValue>, force = false) => {
    if (e.id === null) return setError("This row has no ID yet: give it one first");
    run([{ op: "set", id: e.id, type: e.type, fields, ...(force ? { force } : {}) }]); // its type: types may share an ID
  };
  /** Into an experiment arm (§15.6): `priceTest/cheap`. */
  const writeArm = (arm: string, fields: Record<string, JsonValue>) => {
    if (e.id === null) return;
    run([{ op: "set", id: e.id, type: e.type, arm, fields }]);
  };
  // With no ID there's no entity to write by: the ID goes in its cell, as typed there.
  const setId = (v: unknown) => {
    const id = typeof v === "string" ? v.trim() : "";
    if (id === (e.id ?? "")) return;
    if (e.id !== null && id !== "") return write({ $id: id });
    run([{ op: "sheet", sheet: sheet.name, pack: wb.packName(sheet.pack), edit: { kind: "cells", cells: [{ row: rowPos, col: 1, input: id }] } }]);
  };

  return (
    <aside className={frame(p.embedded)} aria-label={`${e.id ?? "No ID"}, as a form`}>
      <Head title={`${e.id ?? "(no ID)"} · ${e.type}`} close={p.close} />
      <div className="issues-filter small">
        <button className="link" onClick={() => p.goTo(e.sheet, rowPos, null)} title="Show the row">
          {sheet.name} row {rowPos + 1}
        </button>
        {e.pack !== wb.root && <span className="muted"> · {wb.packName(e.pack)}</span>}
        <span className="spacer" />
        {p.history && e.id !== null && (
          <button className="button quiet small" onClick={() => p.history!(e.id!)} title="Each commit that changed it">
            History
          </button>
        )}
        {p.canEdit && p.move && e.id !== null && (
          <button className="button quiet small" onClick={() => p.move!(e.id!, e.type)} title="Move it to another pack">
            Move…
          </button>
        )}
        {p.canEdit && (
          <button className="button quiet small" onClick={() => p.newEntity(e.type, e.pack)} title={`A new ${e.type}, from a form`}>
            + New {e.type}
          </button>
        )}
      </div>
      <RefScope.Provider value={{ reads: p.source.reads, from: e.pack }}>
        <div className="issues-list vf">
          {!e.active && (
            <p className="vf-note small">
              Commented out: it's kept on the sheet, but isn't part of the data.{" "}
              {p.canEdit && (
                <button className="link" onClick={() => write({ $active: true })}>
                  Uncomment it
                </button>
              )}
            </p>
          )}
          {error && <p className="vf-bad small" role="alert">{error}</p>}
          {e.validating && <p className="muted small">Validating: issues show once it's done.</p>}
          <Issues list={e.rowIssues} />
          {e.experiments && (
            <p className="vf-note small vf-experiments">
              In experiments:{" "}
              {e.experiments.map((x, i) => (
                <span key={`${x.experiment}/${x.arm}/${x.condition ?? ""}/${x.removed ? "-" : ""}`}>
                  {i > 0 && ", "}
                  <button className="link" onClick={() => p.goTo(x.sheet, x.rowPos, null)} title="Open the arm's row">
                    {x.experiment} / {x.arm}
                    {x.condition ? ` @${x.condition}` : ""}
                  </button>
                  {x.removed ? " removes it" : ""}
                  {x.state === "draft" ? <span className="muted"> (draft)</span> : x.state === "archived" ? <span className="muted" title="Kept running for good after its good side was promoted: these players don't get the base's changes to what it changes"> (archived)</span> : null}
                </span>
              ))}
            </p>
          )}
          <div className="vf-fields" style={nameColumn(["ID", "Where", ...e.fields.map((f) => f.name), ...e.fields.flatMap((f) => (f.arms ?? []).map((a) => `${a.experiment} / ${a.arm}${a.condition ? ` @${a.condition}` : ""}`))])}>
            <div className="vf-field">
              <label className="vf-row">
                <span className="vf-name">ID</span>
                <IdBox value={e.id ?? ""} readOnly={readOnly} set={setId} />
              </label>
              {e.id !== null && !readOnly && <p className="muted small vf-hint">A new ID renames it, and the refs to it.</p>}
            </div>
            {e.id !== null && schema.dimensions.length > 0 && (
              <div className="vf-field">
                <label className="vf-row">
                  <span className="vf-name">Where</span>
                  <IdBox
                    value={e.where?.join(", ") ?? ""}
                    readOnly={readOnly || (e.where?.length ?? 0) > 1}
                    set={(v) => write({ $where: v.trim() })}
                    placeholder="everywhere"
                    label="Where it exists"
                  />
                </label>
                {!readOnly && (
                  <p className="muted small vf-hint">
                    {(e.where?.length ?? 0) > 1 ? "It exists in several places, a row for each: change them in the sheet." : "Where it exists, such as clientVersion>=1.4 or ios; blank for everywhere."}
                  </p>
                )}
              </div>
            )}
            {e.id !== null && (
              <label className="vf-row vf-keep small">
                <input type="checkbox" checked={e.keepHere} disabled={readOnly} onChange={(x) => write({ $keepHere: x.target.checked })} />
                <span>📌 Don't suggest moving it to another pack</span>
              </label>
            )}
            {e.fields.map((f) => {
              const def = defs.get(f.name);
              return def && <FieldRow key={def.id} schema={schema} def={def} f={f} readOnly={readOnly || e.id === null} write={write} writeArm={writeArm} goTo={p.goTo} show={() => p.goTo(e.sheet, rowPos, f.cell?.colPos ?? null)} />;
            })}
          </div>
        </div>
      </RefScope.Provider>
    </aside>
  );
}

/** The ID, written when it's left, as the form's text boxes are. */
function IdBox(p: { value: string; readOnly: boolean; set(v: string): void; placeholder?: string; spellCheck?: boolean; label?: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null && draft !== p.value) p.set(draft);
    setDraft(null);
  };
  return (
    <input
      className="vf-input"
      value={draft ?? p.value}
      readOnly={p.readOnly}
      spellCheck={p.spellCheck ?? false}
      aria-label={p.label}
      placeholder={p.placeholder ?? "an ID"}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        else if (e.key === "Escape") setDraft(null);
      }}
    />
  );
}

function FieldRow(p: {
  schema: ResolvedSchema;
  def: FieldDef;
  f: FormFieldJson;
  readOnly: boolean;
  write(fields: Record<string, JsonValue>, force?: boolean): void;
  writeArm(arm: string, fields: Record<string, JsonValue>): void;
  goTo(sheet: SheetId, row: number, col: number | null): void;
  show(): void;
}) {
  const { f, def, schema } = p;
  const computed = f.formula !== null;
  const byPath = issuesByPath(f.issues, def.name);
  const set = (v: unknown) => p.write({ [def.name]: v === undefined ? null : (v as JsonValue) });
  const label = (
    <span className="vf-name" title={[formatType(def.type), def.description].filter(Boolean).join(" · ")}>
      {def.name}
      {def.required && <span className="vf-req" title="Required"> *</span>}
    </span>
  );
  const value = (
    <Value schema={schema} def={def} type={def.type} value={f.value} path="" issues={byPath} readOnly={p.readOnly || computed} set={set} depth={1} />
  );
  const formula = computed && (
    <div className="vf-formula small">
      <code title="Computed by this formula">{f.formula}</code>
      <span className="vf-actions">
        <button className="link" onClick={p.show}>
          Show in the sheet
        </button>
        {!p.readOnly && (
          <button className="link" onClick={() => p.write({ [def.name]: (f.value ?? null) as JsonValue }, true)} title="Write what the formula gives now in its place">
            Replace the formula with its value
          </button>
        )}
      </span>
    </div>
  );
  const invalid = f.invalid !== undefined && <p className="vf-bad small">In the cell: {String(f.invalid)}</p>;
  const translations = f.translations && (
    <Translations name={def.name} base={typeof f.value === "string" ? f.value : null} list={f.translations} readOnly={p.readOnly} write={p.write} />
  );
  const overrides = (
    <>
      {f.overrides && <Overrides schema={schema} def={def} base={f.value} list={f.overrides} readOnly={p.readOnly} write={p.write} />}
      {f.arms && <ArmValues schema={schema} def={def} list={f.arms} readOnly={p.readOnly} writeArm={p.writeArm} goTo={p.goTo} />}
    </>
  );
  if (nested(def.type.kind) && f.value !== undefined)
    return (
      <details className="vf-section" open>
        <summary>
          {label}
          <span className="muted small vf-sum">{summary(schema, def.type, f.value)}</span>
          {!p.readOnly && !computed && !def.required && (
            <button className="button quiet small vf-x" title={`Take out ${def.name}`} onClick={(e) => (e.preventDefault(), set(undefined))}>
              ×
            </button>
          )}
        </summary>
        {formula}
        <Issues list={byPath.get("")} />
        {value}
        {overrides}
      </details>
    );
  return (
    <div className="vf-field">
      <label className="vf-row" onClick={(e) => nested(def.type.kind) && e.preventDefault()}>
        {label}
        {value}
        {def.default !== undefined && f.value === undefined && <span className="muted small"> default {String(def.default)}</span>}
      </label>
      {formula}
      {invalid}
      <Issues list={byPath.get("")} />
      {translations}
      {overrides}
    </div>
  );
}

/**
 * A field's values in experiment arms (DESIGN §15.6), under the field: each arm's (and an
 * @condition row's), edited into the arm; × takes the change back.
 */
function ArmValues(p: { schema: ResolvedSchema; def: FieldDef; list: FormArmJson[]; readOnly: boolean; writeArm(arm: string, fields: Record<string, JsonValue>): void; goTo(sheet: SheetId, row: number, col: number | null): void }) {
  const { def } = p;
  return (
    <details className="vf-translations vf-overrides vf-arms small" open>
      <summary className="muted">In experiments: {p.list.length}</summary>
      {p.list.map((a) => {
        const arm = `${a.experiment}/${a.arm}`;
        const key = a.condition === undefined ? def.name : `${def.name}@${a.condition}`;
        return (
          <div key={`${arm}|${a.condition ?? ""}`} className="vf-field">
            <label className="vf-row">
              <span className="vf-name" title={`${def.name} in ${a.experiment} / ${a.arm}${a.condition ? `, where ${a.condition} holds` : ""}${a.state === "draft" ? " (a draft)" : a.state === "archived" ? " (archived: kept running for good)" : ""}`}>
                {a.experiment} / {a.arm}
                {a.condition && <span className="muted"> @{a.condition}</span>}
              </span>
              {a.formula !== null ? (
                <code title="Computed by this formula">{a.formula}</code>
              ) : a.invalid !== undefined ? (
                <span className="vf-bad">{a.invalid}</span>
              ) : (
                <Value schema={p.schema} def={def} type={def.type} value={a.value} path="" issues={new Map()} readOnly={p.readOnly} set={(v) => p.writeArm(arm, { [key]: v === undefined ? null : (v as JsonValue) })} depth={2} />
              )}
              {a.cell && (
                <button className="button quiet small" title="Show it on the arm's sheet" onClick={(e) => (e.preventDefault(), p.goTo(a.cell!.sheet, a.cell!.rowPos, a.cell!.colPos))}>
                  ↗
                </button>
              )}
              {!p.readOnly && (
                <button className="button quiet small vf-x" title={`Take back ${a.arm}'s change`} onClick={(e) => (e.preventDefault(), p.writeArm(arm, { [key]: null }))}>
                  ×
                </button>
              )}
            </label>
            <Issues list={a.issues} />
            {!p.readOnly && a.issues.some((i) => i.code === "arm.stale") && (
              <p className="vf-hint vf-stale">
                <button className="link" onClick={() => p.writeArm(arm, { $confirmed: [key] })} title="Mark it as changed over the base value as it is now">
                  Confirm it still stands
                </button>
              </p>
            )}
          </div>
        );
      })}
    </details>
  );
}

/**
 * A field's overrides (DESIGN §15.2): its value where a condition holds (`ios`, `clientVersion>=1.4`), each
 * written as `name@condition`. One written =BLANK() takes the value away there. Add makes one
 * from the field's value as it is, to change from there.
 */
function Overrides(p: { schema: ResolvedSchema; def: FieldDef; base: unknown; list: FormOverrideJson[]; readOnly: boolean; write(fields: Record<string, JsonValue>, force?: boolean): void }) {
  const { def } = p;
  const [adding, setAdding] = useState("");
  const add = () => {
    const c = adding.trim();
    if (!c) return;
    p.write({ [`${def.name}@${c}`]: p.base === undefined ? { $formula: "=BLANK()" } : (p.base as JsonValue) });
    setAdding("");
  };
  return (
    <details className="vf-translations vf-overrides small" open={p.list.some((o) => o.issues.length > 0)}>
      <summary className="muted">Overrides: {p.list.length}</summary>
      {p.list.map((o) => (
        <div key={`${o.condition}|${o.rowPos ?? ""}`} className="vf-field">
          <label className="vf-row">
            <span className="vf-name" title={`${def.name} where ${o.condition} holds${o.rowPos === undefined ? "" : `, set on its override row, row ${o.rowPos + 1}`}`}>
              {o.condition}
              {o.rowPos !== undefined && <span className="muted"> · row {o.rowPos + 1}</span>}
            </span>
            {o.formula !== null ? (
              <code title={o.formula.replace(/\s/g, "").toUpperCase() === "=BLANK()" ? "Takes the value away here" : "Computed by this formula"}>{o.formula}</code>
            ) : o.invalid !== undefined ? (
              <span className="vf-bad">{o.invalid}</span>
            ) : (
              <Value schema={p.schema} def={def} type={def.type} value={o.value} path="" issues={new Map()} readOnly={p.readOnly} set={(v) => p.write({ [`${def.name}@${o.condition}`]: v === undefined ? null : (v as JsonValue) })} depth={2} />
            )}
            {!p.readOnly && (
              <button className="button quiet small vf-x" title={`Take out the override for ${o.condition}`} onClick={(e) => (e.preventDefault(), p.write({ [`${def.name}@${o.condition}`]: null }))}>
                ×
              </button>
            )}
          </label>
          <Issues list={o.issues} />
          {/* Stale (§15.4): set over another value than the one it replaces now. */}
          {!p.readOnly && o.issues.some((i) => i.code === "override.stale") && (
            <p className="vf-hint vf-stale">
              <button className="link" onClick={() => p.write({ $confirmed: [`${def.name}@${o.condition}`] })} title="Mark it as set over the value it replaces now">
                Confirm it still stands
              </button>
            </p>
          )}
        </div>
      ))}
      {!p.readOnly && (
        <div className="vf-row vf-add-override">
          <input
            className="vf-input"
            value={adding}
            spellCheck={false}
            aria-label={`Add an override of ${def.name}: where it holds`}
            placeholder={`where: ${p.schema.dimensions.map((d) => (d.ordered ? `${d.name}>=${d.values[d.values.length - 1]}` : d.values[0])).join(" or ")}`}
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && add()}
          />
          <button className="button small" disabled={!adding.trim()} onClick={add}>
            Add
          </button>
        </div>
      )}
    </details>
  );
}

/**
 * A localized field's translations (DESIGN §15.5), one per locale other than the base: each
 * written as `name@locale` when it's left, blank showing what the locale falls back to. A
 * stale one (made from text the field no longer has, §15.4) says so, with Confirm to say it
 * still stands.
 */
function Translations(p: { name: string; base: string | null; list: FormTranslationJson[]; readOnly: boolean; write(fields: Record<string, JsonValue>, force?: boolean): void }) {
  const done = p.list.filter((t) => t.text !== null).length;
  const stale = p.list.filter((t) => t.stale).length;
  return (
    <details className="vf-translations small" open={stale > 0}>
      <summary className="muted">
        Translations: {done} of {p.list.length}
        {stale > 0 && <span className="vf-stale"> · {stale} stale</span>}
      </summary>
      {p.list.map((t) => (
        <div key={t.locale} className="vf-field">
          <label className="vf-row">
            <span className="vf-name">{t.locale}</span>
            {t.formula !== null ? (
              <code title="Computed by this formula">{t.formula}</code>
            ) : (
              <IdBox
                value={t.text ?? ""}
                readOnly={p.readOnly}
                spellCheck
                label={`${p.name} in ${t.locale}`}
                placeholder={t.text === null ? (p.base ?? "") : ""}
                set={(v) => p.write({ [`${p.name}@${t.locale}`]: v === "" ? null : v })}
              />
            )}
          </label>
          {/* Validation's warning says it's stale; while validating, this does. */}
          <Issues list={t.issues} />
          {t.stale && (t.issues.length === 0 || !p.readOnly) && (
            <p className="vf-hint vf-stale">
              {t.issues.length === 0 && `Translated from other text than ${p.name} has now. `}
              {!p.readOnly && (
                <button className="link" onClick={() => p.write({ $confirmed: [`${p.name}@${t.locale}`] })} title="Mark it as made from the text as it is">
                  Confirm it still stands
                </button>
              )}
            </p>
          )}
        </div>
      ))}
    </details>
  );
}

// ------------------------------------------------------------ a new entity

interface NewProps {
  source: Source;
  /** What the form starts with: the type and pack it was opened for. */
  type: string | null;
  pack: PackId | null;
  canEdit: boolean;
  /** Make a change, as patches: the reason, if it's refused. */
  apply(patches: Patch[]): Promise<string | null>;
  /** Made: show it in the form, and on its sheet. */
  made(at: FormRow, row: number): void;
  close?: () => void;
  embedded?: boolean;
}

export function NewEntityPanel(p: NewProps) {
  const tick = useSource(p.source);
  const project = p.source.outline.project;
  const schema = project.schema;
  const types = useMemo(() => [...schema.types.entries()].filter(([, x]) => !x.def.singleton).map(([n]) => n).sort((a, b) => a.localeCompare(b)), [schema]);
  const [type, setType] = useState(p.type ?? types[0] ?? "");
  const [pack, setPack] = useState<PackId>(p.pack ?? project.wb.root);
  const [sheet, setSheet] = useState<string | null>(null); // null: the default
  const [id, setId] = useState("");
  const [fields, setFields] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (p.type) setType(p.type);
    if (p.pack) setPack(p.pack);
  }, [p.type, p.pack]);
  useEffect(() => (setSheet(null), setFields({})), [type, pack]);
  // Where it goes, read again as the project changes.
  const [read, setRead] = useState<{ type: string; pack: PackId; where: PlacingJson | null } | null>(null);
  useEffect(() => {
    if (!type) return;
    let gone = false;
    p.source.reads.placing(type, pack).then(
      (w) => !gone && setRead({ type, pack, where: "validating" in w ? null : w }),
      (x: unknown) => !gone && setError((x as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, type, pack, tick]);
  const where = read && read.type === type && read.pack === pack ? read.where : null;
  const t = schema.types.get(type);
  const packs = [...project.wb.packs.entries()];
  const goesOn = sheet ?? where?.default ?? type;
  const isNew = where !== null && goesOn === where.typeNamed.name && !where.typeNamed.exists;

  const create = () => {
    if (!t || !where) return;
    if (id.trim() === "") return setError("Give it an ID");
    const packName = project.wb.packName(pack);
    const body: Record<string, JsonValue> = { $id: id.trim() };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) body[k] = v as JsonValue;
    const patches: Patch[] = [
      ...(isNew ? [{ op: "createSheet" as const, name: goesOn, pack: packName }] : []),
      { op: "create", type, fields: body, sheet: goesOn, pack: packName },
    ];
    void p.apply(patches).then(
      async (why) => {
        setError(why);
        if (why !== null) return;
        // Show what was made: the active one with the ID, in its pack.
        const made = await p.source.reads.formById(String(body.$id));
        if (!("validating" in made) && made.pack === pack) p.made({ sheet: made.sheet, row: made.row }, made.rowPos);
      },
      (x: unknown) => setError(refusal(x) ?? (x as Error).message),
    );
  };

  return (
    <aside className={frame(p.embedded)} aria-label="A new entity">
      <Head title={type ? `New ${type}` : "New entity"} close={p.close} />
      {!p.canEdit ? (
        <p className="muted small pad">You can't edit here, so you can't add one.</p>
      ) : (
        <RefScope.Provider value={{ reads: p.source.reads, from: pack }}>
          <div className="issues-list vf">
            <div className="vf-fields">
              <label className="vf-row">
                <span className="vf-name">Type</span>
                <select value={type} onChange={(e) => setType(e.target.value)}>
                  {types.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              {packs.length > 1 && (
                <label className="vf-row">
                  <span className="vf-name">Pack</span>
                  <select value={pack} onChange={(e) => setPack(e.target.value as PackId)}>
                    {packs.map(([pid, x]) => (
                      <option key={pid} value={pid}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {where && (
                <div className="vf-field">
                  <label className="vf-row">
                    <span className="vf-name">Sheet</span>
                    {where.pick ? (
                      <select value={goesOn} onChange={(e) => setSheet(e.target.value)}>
                        {where.sheets.map((s) => (
                          <option key={s.id}>{s.name}</option>
                        ))}
                        {!where.sheets.some((s) => s.name === where.typeNamed.name) && <option value={where.typeNamed.name}>{where.typeNamed.name}{where.typeNamed.exists ? "" : " (a new sheet)"}</option>}
                      </select>
                    ) : (
                      <span className="small">
                        {goesOn}
                        {isNew && <span className="muted"> (a new sheet)</span>}
                      </span>
                    )}
                  </label>
                  <p className="muted small vf-hint">
                    {where.pick
                      ? `Several sheets have ${aOrAn(type)}: pick one. It goes after the last ${type} there.`
                      : where.sheets.length === 1
                        ? `After the last ${type} there.`
                        : `No sheet in ${project.wb.packName(pack)} has ${aOrAn(type)} yet, so it goes on the sheet named after the type.`}
                  </p>
                </div>
              )}
              <label className="vf-row">
                <span className="vf-name">
                  ID<span className="vf-req" title="Required"> *</span>
                </span>
                <input className="vf-input" value={id} spellCheck={false} placeholder="an ID" onChange={(e) => setId(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
              </label>
            </div>
            {t && t.fields.length > 0 && (
              <>
                <h3 className="vf-h">Fields</h3>
                <Fields
                  schema={schema}
                  def={null}
                  type={{ kind: "struct", name: type } as FieldType}
                  value={fields}
                  path=""
                  issues={new Map()}
                  readOnly={false}
                  set={(v) => setFields((v as Record<string, unknown>) ?? {})}
                  depth={1}
                  fields={t.fields.map((f) => f.def) as FieldDef[]}
                  obj={fields}
                />
              </>
            )}
            {error && <p className="vf-bad small" role="alert">{error}</p>}
            <div className="vf-buttons">
              <button className="button" onClick={create} disabled={!t}>
                Add {type}
              </button>
              <span className="muted small">Blank fields stay blank; you can fill them in later.</span>
            </div>
          </div>
        </RefScope.Provider>
      )}
    </aside>
  );
}
