// The experiments page (DESIGN §15.6): each experiment, draft or live, its arms besides control
// (the base) and what each changes, adds and removes, with its sheets to open. An Editor makes
// one (no schema edit), makes it live or a draft again, adds and removes arms, and ends it:
// promoting an arm into the base, or discarding it. Each is a patch into your task, as the CLI's
// `experiments` commands are.

import { useEffect, useState } from "react";
import type { ExperimentsJson, Patch, SheetId } from "@thek42/sapwood-core";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";

type Experiment = ExperimentsJson["experiments"][number];
type Arm = Experiment["arms"][number];

interface Props {
  source: Source;
  /** An Editor, in a task that can be edited (or one to be made). */
  canEdit: boolean;
  /** Send patches into the task; the reason if they're refused. */
  apply(patches: Patch[]): Promise<string | null>;
  back(): void;
  openSheet(id: SheetId): void;
}

export function ExperimentsPage(p: Props) {
  const tick = useSource(p.source);
  const [data, setData] = useState<ExperimentsJson | string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [arms, setArms] = useState("");
  useEffect(() => {
    let gone = false;
    p.source.reads.experiments().then(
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
  const armList = (text: string) => text.split(/[\s,]+/).filter(Boolean);

  return (
    <main className="body variants-page experiments-page">
      <div className="page-head">
        <button className="button quiet" onClick={p.back} title="Back to the packs">
          ←
        </button>
        <h1>Experiments</h1>
        <span className="spacer" />
        <span className="muted small">{p.canEdit ? "Changes go into your task, to be reviewed and landed." : "Read only."}</span>
      </div>
      <p className="muted small">
        An experiment's arms change fields, add entities and remove them for some players, over the base (control). Live experiments export each arm as a delta, outside the packs. Two live
        experiments may not change the same field of the same entity.
      </p>
      {said !== null && (
        <p className="small" role="status">
          {said}
        </p>
      )}
      {data === null ? (
        <p className="muted">Loading…</p>
      ) : typeof data === "string" ? (
        <p className="muted">{data}</p>
      ) : (
        <>
          {!data.experiments.length && <p className="muted">No experiments yet.</p>}
          {data.experiments.map((x) => (
            <ExperimentCard key={x.name} x={x} canEdit={p.canEdit} send={send} openSheet={p.openSheet} />
          ))}
        </>
      )}
      {p.canEdit && (
        <form
          className="card experiments-new"
          onSubmit={async (e) => {
            e.preventDefault();
            const n = name.trim(), a = armList(arms);
            if (n && a.length && (await send([{ op: "createExperiment", name: n, arms: a }], `Made ${n}, a draft, with ${plural(a.length, "arm")} besides control.`))) {
              setName("");
              setArms("");
            }
          }}
        >
          <h2>New experiment</h2>
          <label>
            Name <input value={name} onChange={(e) => setName(e.target.value)} placeholder="priceTest" aria-label="The experiment's name" spellCheck={false} />
          </label>
          <label>
            Arms besides control <input value={arms} onChange={(e) => setArms(e.target.value)} placeholder="cheap, pricey" aria-label="Its arms besides control" spellCheck={false} />
          </label>
          <button className="button small" disabled={!name.trim() || !armList(arms).length}>
            Make it
          </button>
        </form>
      )}
    </main>
  );
}

function ExperimentCard(p: { x: Experiment; canEdit: boolean; send(patches: Patch[], done: string): Promise<boolean>; openSheet(id: SheetId): void }) {
  const { x } = p;
  const [adding, setAdding] = useState("");
  const live = x.state === "live";
  const setArms = (arms: string[], done: string) => p.send([{ op: "setExperiment", experiment: x.name, arms }], done);
  return (
    <section className="card variants-dim experiment">
      <h2>
        {x.name} <span className={`badge ${live ? "ok" : ""}`}>{x.state}</span>
        {x.errors > 0 && <span className="badge error"> {plural(x.errors, "error")}</span>}
        {x.warnings > 0 && <span className="badge warn"> {plural(x.warnings, "warning")}</span>}
      </h2>
      <table className="variants-values">
        <thead>
          <tr>
            <th>Arm</th>
            <th>Changes</th>
            <th>Sheets</th>
            {p.canEdit && <th />}
          </tr>
        </thead>
        <tbody>
          <tr className="deprecated">
            <td>
              <strong>control</strong>
            </td>
            <td>the base</td>
            <td />
            {p.canEdit && <td />}
          </tr>
          {x.arms.map((a) => (
            <ArmRow key={a.name} x={x} a={a} canEdit={p.canEdit} send={p.send} openSheet={p.openSheet} remove={() => setArms(x.arms.filter((b) => b !== a).map((b) => b.name), `Removed ${x.name}'s arm ${a.name}.`)} />
          ))}
        </tbody>
      </table>
      {p.canEdit && (
        <div className="experiment-actions">
          <form
            className="variants-add"
            onSubmit={async (e) => {
              e.preventDefault();
              const n = adding.trim();
              if (n && (await setArms([...x.arms.map((b) => b.name), n], `Added the arm ${n} to ${x.name}.`))) setAdding("");
            }}
          >
            <input value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="Another arm" aria-label={`Another arm of ${x.name}`} spellCheck={false} />
            <button className="button small" disabled={!adding.trim()}>
              Add
            </button>
          </form>
          <span className="spacer" />
          <button className="button small" onClick={() => p.send([{ op: "setExperiment", experiment: x.name, state: live ? "draft" : "live" }], live ? `${x.name} is a draft again: not exported.` : `${x.name} is live: its arms are exported.`)}>
            {live ? "Back to draft" : "Make live"}
          </button>
          <button
            className="button small danger"
            onClick={() => confirm(`Discard ${x.name}? Its arms and what they change go; the base is untouched.`) && p.send([{ op: "discardExperiment", experiment: x.name }], `Discarded ${x.name}.`)}
          >
            Discard
          </button>
        </div>
      )}
    </section>
  );
}

function ArmRow(p: { x: Experiment; a: Arm; canEdit: boolean; send(patches: Patch[], done: string): Promise<boolean>; openSheet(id: SheetId): void; remove(): void }) {
  const { x, a } = p;
  const what = [a.changed ? `${a.changed} changed` : "", a.added ? `${a.added} added` : "", a.removed ? `${a.removed} removed` : ""].filter(Boolean).join(", ");
  return (
    <tr>
      <td>
        <strong>{a.name}</strong>
      </td>
      <td>{what || <span className="muted">no changes yet</span>}</td>
      <td>
        {a.sheets.map((s, i) => (
          <span key={s.id}>
            {i > 0 && ", "}
            <button className="link" onClick={() => p.openSheet(s.id)}>
              {s.name}
            </button>
          </span>
        ))}
      </td>
      {p.canEdit && (
        <td className="experiment-arm-actions">
          <button
            className="button small"
            disabled={x.errors > 0}
            title={x.errors > 0 ? "Fix the experiment's errors first" : "Make this arm's changes the base; the experiment is gone after"}
            onClick={() => confirm(`Promote ${x.name} / ${a.name}? Its changes become the base, and the experiment goes.`) && p.send([{ op: "promoteArm", experiment: x.name, arm: a.name }], `Promoted ${x.name} / ${a.name} into the base.`)}
          >
            Promote
          </button>
          <button
            className="button small quiet"
            disabled={x.arms.length < 2}
            title={x.arms.length < 2 ? "An experiment keeps one arm besides control" : `Remove ${a.name} with what it changes`}
            onClick={() => (!what || confirm(`Remove the arm ${a.name} with what it changes?`)) && p.remove()}
          >
            Remove
          </button>
        </td>
      )}
    </tr>
  );
}
