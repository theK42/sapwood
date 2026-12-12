// The variants page (DESIGN §15.8): each dimension's values, their states (active, deprecated,
// retired), and what depends on each: overrides naming it, entities that exist only there, a
// locale's translations. A client version shows as a timeline, oldest first. A Developer adds
// values, deprecates them (with a date to retire them after), and retires them, after the
// preview says what goes. Each is a patch into your task, as the CLI's `variants` commands are.

import { useEffect, useState } from "react";
import type { DimensionJson, Patch, RetireReport, VariantValueJson, VariantsJson } from "@thek42/sapwood-core";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";

interface Props {
  source: Source;
  /** A Developer, in a task that can be edited (or one to be made). */
  canEdit: boolean;
  /** Send patches into the task; the reason if they're refused. */
  apply(patches: Patch[]): Promise<string | null>;
  back(): void;
  openSchema(): void;
}

export function VariantsPage(p: Props) {
  const tick = useSource(p.source);
  const [data, setData] = useState<VariantsJson | string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [retiring, setRetiring] = useState<{ dimension: string; value: string } | null>(null);
  useEffect(() => {
    let gone = false;
    p.source.reads.variants().then(
      (r) => !gone && setData("validating" in r ? `Validating the project (${r.validating.done} of ${r.validating.total}): the page comes when it's done.` : r),
      (e: unknown) => !gone && setData((e as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, tick]);

  const send = async (patches: Patch[], done: string) => {
    const refused = await p.apply(patches);
    setSaid(refused ?? done);
    return refused === null;
  };

  const due = typeof data === "object" && data !== null ? data.dimensions.flatMap((d) => d.values.filter((v) => v.due).map((v) => ({ d, v }))) : [];
  return (
    <main className="body variants-page">
      <div className="page-head">
        <button className="button quiet" onClick={p.back} title="Back to the packs">
          ←
        </button>
        <h1>Variants</h1>
        <span className="spacer" />
        <span className="muted small">{p.canEdit ? "Changes go into your task, to be reviewed and landed." : "Read only: changing variants needs the Developer role."}</span>
      </div>
      {said !== null && (
        <p className="small" role="status">
          {said}
        </p>
      )}
      {data === null ? (
        <p className="muted">Loading…</p>
      ) : typeof data === "string" ? (
        <p className="muted">{data}</p>
      ) : !data.dimensions.length ? (
        <p className="muted">
          No dimensions yet. Declare them in the schema's <code>dimensions</code> section (locale, platform, clientVersion…).{" "}
          <button className="link" onClick={p.openSchema}>
            Open the schema
          </button>
        </p>
      ) : (
        <>
          <p className="muted small">
            {data.variants ? (
              <>
                The export writes {plural(data.variants, "variant")}, one per combination of the values below (locale aside).
                {data.files.length > 0 && <> Distinct files per pack: {data.files.map((f) => `${f.pack} ${f.files}`).join(", ")}.</>}
              </>
            ) : (
              "Only locales: the export writes each pack's file per locale."
            )}
          </p>
          {due.length > 0 && (
            <p className="badge warn variants-due" role="note">
              Past their retire-after date: {due.map(({ d, v }) => `${d.name} ${v.value} (${v.retireAfter})`).join(", ")}. Sapwood never retires anything by itself.
            </p>
          )}
          {data.dimensions.map((d) => (
            <Dimension key={d.name} d={d} canEdit={p.canEdit} send={send} retire={(value) => setRetiring({ dimension: d.name, value })} />
          ))}
        </>
      )}
      {retiring && (
        <RetireDialog
          source={p.source}
          {...retiring}
          close={() => setRetiring(null)}
          retire={async () => {
            if (await send([{ op: "retireVariantValue", ...retiring }], `Retired ${retiring.dimension} ${retiring.value}.`)) setRetiring(null);
          }}
        />
      )}
    </main>
  );
}

function Dimension(p: { d: DimensionJson; canEdit: boolean; send(patches: Patch[], done: string): Promise<boolean>; retire(value: string): void }) {
  const d = p.d;
  const [adding, setAdding] = useState("");
  const minimum = d.name === "locale" ? 1 : 2; // a dimension other than locale keeps two values
  // A client version can only go oldest first; the base locale can't go.
  const canRetire = (v: VariantValueJson, i: number) => d.values.length > minimum && (!d.ordered || i === 0) && v.value !== d.base;
  return (
    <section className="card variants-dim">
      <h2>
        {d.name}
        {d.ordered && <span className="muted small"> ordered, oldest first</span>}
        {d.base !== undefined && <span className="muted small"> base {d.base}</span>}
      </h2>
      {d.ordered && (
        <ol className="variants-timeline" aria-label={`${d.name}, oldest first`}>
          {d.retired.map((r) => (
            <li key={`r-${r}`} className="retired" title="Retired: no longer shipped">
              {r}
            </li>
          ))}
          {d.values.map((v, i) => (
            <li key={v.value} className={v.state} title={i === 0 ? "The oldest still shipped" : undefined}>
              {v.value}
              {i === 0 && <span className="small"> oldest shipped</span>}
            </li>
          ))}
        </ol>
      )}
      <table className="variants-values">
        <thead>
          <tr>
            <th>Value</th>
            <th>State</th>
            <th>Overrides</th>
            <th>Only here</th>
            {d.name === "locale" && <th>Translations</th>}
            {p.canEdit && <th />}
          </tr>
        </thead>
        <tbody>
          {d.values.map((v, i) => (
            <Value key={v.value} d={d} v={v} canEdit={p.canEdit} canRetire={canRetire(v, i)} send={p.send} retire={() => p.retire(v.value)} />
          ))}
        </tbody>
      </table>
      {d.retired.length > 0 && !d.ordered && <p className="muted small">Retired: {d.retired.join(", ")}</p>}
      {p.canEdit && (
        <form
          className="variants-add"
          onSubmit={async (e) => {
            e.preventDefault();
            const value = adding.trim();
            if (value && (await p.send([{ op: "addVariantValue", dimension: d.name, value }], `Added ${value} to ${d.name}.`))) setAdding("");
          }}
        >
          <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder={d.ordered ? "Next version, as 2.1" : `A new ${d.name}`} aria-label={`A new value of ${d.name}`} />
          <button className="button small" disabled={!adding.trim()}>
            Add{d.ordered ? " at the end" : ""}
          </button>
        </form>
      )}
    </section>
  );
}

function Value(p: { d: DimensionJson; v: VariantValueJson; canEdit: boolean; canRetire: boolean; send(patches: Patch[], done: string): Promise<boolean>; retire(): void }) {
  const { d, v } = p;
  const state = (state: "active" | "deprecated", retireAfter?: string | null): Patch => ({ op: "setVariantState", dimension: d.name, value: v.value, state, ...(retireAfter === undefined ? {} : { retireAfter }) });
  const t = v.translations;
  const total = t ? t.done + t.stale + t.missing : 0;
  return (
    <tr className={v.state}>
      <td>
        <strong>{v.value}</strong>
        {v.value === d.base && <span className="muted small"> base</span>}
      </td>
      <td>
        {v.state === "deprecated" ? (
          <>
            <span className={`badge ${v.due ? "warn" : ""}`}>deprecated</span>
            {p.canEdit ? (
              <label className="small muted">
                {" "}
                retire after{" "}
                <input
                  type="date"
                  value={v.retireAfter ?? ""}
                  onChange={(e) => p.send([state("deprecated", e.target.value || null)], e.target.value ? `${d.name} ${v.value} may be retired after ${e.target.value}.` : `Cleared ${d.name} ${v.value}'s date.`)}
                />
              </label>
            ) : (
              v.retireAfter !== undefined && <span className="small muted"> retire after {v.retireAfter}</span>
            )}
            {v.due && <span className="small"> (due)</span>}
          </>
        ) : (
          <span className="muted">active</span>
        )}
      </td>
      <td>{v.overrides || <span className="muted">0</span>}</td>
      <td>{v.onlyHere ? plural(v.onlyHere, "entity", "entities") : <span className="muted">0</span>}</td>
      {d.name === "locale" && (
        <td>
          {t ? (
            <span title={`${t.done} done, ${t.stale} stale, ${t.missing} missing`}>
              <meter min={0} max={total || 1} value={t.done} /> {total ? Math.floor((t.done / total) * 100) : 100}%
              {t.stale > 0 && <span className="small muted"> · {t.stale} stale</span>}
              {t.missing > 0 && <span className="small muted"> · {t.missing} missing</span>}
            </span>
          ) : (
            <span className="muted small">the source text</span>
          )}
        </td>
      )}
      {p.canEdit && (
        <td className="variants-actions">
          {v.value !== d.base &&
            (v.state === "deprecated" ? (
              <button className="button quiet small" onClick={() => p.send([state("active")], `${d.name} ${v.value} is active again.`)}>
                Make active
              </button>
            ) : (
              <button className="button quiet small" onClick={() => p.send([state("deprecated")], `Deprecated ${d.name} ${v.value}: still exported, shown greyed.`)}>
                Deprecate
              </button>
            ))}
          {p.canRetire && (
            <button className="button quiet small danger" onClick={p.retire}>
              Retire…
            </button>
          )}
        </td>
      )}
    </tr>
  );
}

/** What retiring a value does, from the preview, before it's done. */
function RetireDialog(p: { source: Source; dimension: string; value: string; close(): void; retire(): Promise<void> }) {
  const [r, setR] = useState<RetireReport | string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let gone = false;
    p.source.reads.retirePreview(p.dimension, p.value).then(
      (x) => !gone && setR("validating" in x ? `Validating the project (${x.validating.done} of ${x.validating.total}): the preview comes when it's done.` : x),
      (e: unknown) => !gone && setR((e as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, p.dimension, p.value]);
  const nothing = typeof r === "object" && r !== null && !r.columns.length && !r.rewritten.length && !r.deleted.length && !r.rows.length;
  return (
    <div className="variants-dialog-back" onClick={p.close}>
      <div className="card variants-dialog" role="dialog" aria-modal="true" aria-label={`Retire ${p.dimension} ${p.value}`} onClick={(e) => e.stopPropagation()}>
        <h2>
          Retire {p.dimension} {p.value}
        </h2>
        {r === null ? (
          <p className="muted">Working out what it would do…</p>
        ) : typeof r === "string" ? (
          <p className="vf-bad">{r}</p>
        ) : (
          <>
            <p className="small muted">It's gone from the data and the export, in one change into your task. History keeps everything it removes: reverting the commit brings it back.</p>
            {nothing && <p>Nothing in the data names it: only the schema changes.</p>}
            <List title="Override columns removed" items={r.columns.filter((c) => c.into === undefined).map((c) => `${c.column} on ${c.sheet}`)} />
            <List title="Override columns that now hold for every version still shipped, folded in" items={r.columns.filter((c) => c.into !== undefined).map((c) => `${c.column} into ${c.into} on ${c.sheet}`)} />
            <List title="Conditions rewritten" items={r.rewritten.map((c) => `${c.from} becomes ${c.to} on ${c.sheet}`)} />
            <List title="Entities deleted: they exist only there" items={r.deleted.map((e) => `${e.type} ${e.id}`)} />
            <List title="Rows removed or rewritten" items={r.rows.map((x) => (x.to === undefined ? `${x.from} removed` : `${x.from} becomes ${x.to}`))} />
            <List title="Formulas that would read #REF!" bad items={r.formulas.map((i) => `${i.sheet}!${i.cell}: ${i.message}`)} />
            <List title="Other issues it adds" bad items={r.issues.filter((i) => !i.message.includes("#REF!")).map((i) => i.message)} />
          </>
        )}
        <div className="variants-dialog-buttons">
          <button className="button" onClick={p.close}>
            Cancel
          </button>
          <button
            className="button primary"
            disabled={typeof r !== "object" || r === null || busy}
            onClick={async () => {
              setBusy(true);
              await p.retire();
              setBusy(false);
            }}
          >
            Retire {p.value}
          </button>
        </div>
      </div>
    </div>
  );
}

function List(p: { title: string; items: string[]; bad?: boolean }) {
  if (!p.items.length) return null;
  const shown = p.items.slice(0, 50);
  return (
    <div className="variants-list">
      <h3 className={p.bad ? "vf-bad" : ""}>
        {p.title} ({p.items.length})
      </h3>
      <ul className="small">
        {shown.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
        {p.items.length > shown.length && <li className="muted">… and {p.items.length - shown.length} more</li>}
      </ul>
    </div>
  );
}
