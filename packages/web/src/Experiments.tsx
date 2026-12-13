// The experiments page (DESIGN §15.6): each experiment, draft or live, its arms besides control
// (the base) and what each changes, adds and removes, with its sheets to open. An Editor makes
// one (no schema edit), makes it live or a draft again, adds and removes arms, and ends it:
// promoting an arm into the base, or discarding it. Each is a patch into your task, as the CLI's
// `experiments` commands are. Archiving is remediation for a live one that can't end: its good
// side into the base, the others kept running for good, listed apart at the bottom.

import { useEffect, useState } from "react";
import type { ArchiveReport, ExperimentsJson, Patch, SheetId } from "@thek42/sapwood-core";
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
          {!data.experiments.some((x) => x.state !== "archived") && <p className="muted">No experiments running.</p>}
          {data.experiments
            .filter((x) => x.state !== "archived")
            .map((x) => (
              <ExperimentCard key={x.name} x={x} canEdit={p.canEdit} send={send} openSheet={p.openSheet} source={p.source} />
            ))}
          {data.experiments.some((x) => x.state === "archived") && (
            <details className="experiments-archived">
              <summary>Archived ({data.experiments.filter((x) => x.state === "archived").length})</summary>
              <p className="muted small">
                Kept running for good after their good side was promoted: each side's players keep what they have. They export and are checked as live ones, and no other experiment can
                change the fields they change. End one by promoting a side or discarding it.
              </p>
              {data.experiments
                .filter((x) => x.state === "archived")
                .map((x) => (
                  <ExperimentCard key={x.name} x={x} canEdit={p.canEdit} send={send} openSheet={p.openSheet} source={p.source} />
                ))}
            </details>
          )}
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

function ExperimentCard(p: { x: Experiment; canEdit: boolean; send(patches: Patch[], done: string): Promise<boolean>; openSheet(id: SheetId): void; source: Source }) {
  const { x } = p;
  const [adding, setAdding] = useState("");
  const [archiving, setArchiving] = useState(false);
  const live = x.state === "live";
  const archived = x.state === "archived";
  // Archived after an arm won, control is an arm of its own: the base is the good side.
  const controlArm = archived && x.arms.some((a) => a.name.toLowerCase() === "control");
  const setArms = (arms: string[], done: string) => p.send([{ op: "setExperiment", experiment: x.name, arms }], done);
  return (
    <section className="card variants-dim experiment">
      <h2>
        {x.name} <span className={`badge ${live ? "ok" : archived ? "warn" : ""}`}>{x.state}</span>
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
              <strong>{controlArm ? "the base" : "control"}</strong>
            </td>
            <td>{controlArm ? "the good side, promoted" : archived ? "the base: the good side" : "the base"}</td>
            <td />
            {p.canEdit && <td />}
          </tr>
          {x.arms.map((a) => (
            <ArmRow key={a.name} x={x} a={a} canEdit={p.canEdit} canRemove={!archived} send={p.send} openSheet={p.openSheet} remove={() => setArms(x.arms.filter((b) => b !== a).map((b) => b.name), `Removed ${x.name}'s arm ${a.name}.`)} />
          ))}
        </tbody>
      </table>
      {p.canEdit && archiving && <ArchivePanel x={x} source={p.source} send={p.send} close={() => setArchiving(false)} />}
      {p.canEdit && archived && (
        <div className="experiment-actions">
          <span className="spacer" />
          <button
            className="button small danger"
            onClick={() => confirm(`Discard ${x.name}? Its sides go, and their players get the base.`) && p.send([{ op: "discardExperiment", experiment: x.name }], `Discarded ${x.name}.`)}
          >
            Discard
          </button>
        </div>
      )}
      {p.canEdit && !archived && (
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
          {live && !archiving && (
            <button className="button small quiet" title="For an experiment that can't end: its good side into the base, the others kept running for good" onClick={() => setArchiving(true)}>
              Can't end it…
            </button>
          )}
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

/**
 * Archiving, as remediation (§15.6): pick the good side, see what's kept and which fields it
 * blocks for good, then confirm. Promote and discard are the usual endings, and it says so.
 */
function ArchivePanel(p: { x: Experiment; source: Source; send(patches: Patch[], done: string): Promise<boolean>; close(): void }) {
  const { x } = p;
  const [winner, setWinner] = useState("");
  const [report, setReport] = useState<ArchiveReport | string | null>(null);
  useEffect(() => {
    if (!winner) return setReport(null);
    let gone = false;
    setReport(null);
    p.source.reads.archivePreview(x.name, winner).then(
      (r) => !gone && setReport("validating" in r ? "Validating the project: try again when it's done." : r),
      (e: unknown) => !gone && setReport((e as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, x.name, winner]);
  return (
    <div className="experiment-archive" role="group" aria-label={`Archive ${x.name}`}>
      <h3>Keep {x.name} running for good</h3>
      <p className="small">
        Only for an experiment that has to keep running after it showed which side is good, because its players can't be moved. Otherwise <strong>promote</strong> the good arm, or{" "}
        <strong>discard</strong> it.
      </p>
      <label className="small">
        The good side{" "}
        <select value={winner} onChange={(e) => setWinner(e.target.value)} aria-label="The good side">
          <option value="">Choose…</option>
          <option value="control">control (the base)</option>
          {x.arms.map((a) => (
            <option key={a.name} value={a.name}>
              {a.name}
            </option>
          ))}
        </select>
      </label>
      {winner && report === null && <p className="muted small">Working out what it does…</p>}
      {typeof report === "string" && <p className="small error">{report}</p>}
      {report && typeof report !== "string" && (
        <div className="small">
          <p>
            {report.winner === "control" ? "The base stays as it is." : `${report.winner}'s changes go into the base.`} Kept running for good, each as its players have it now:{" "}
            {report.sides.map((s) => `${s.name} (${[s.changed ? `${s.changed} changed` : "", s.added ? `${s.added} added` : "", s.removed ? `${s.removed} removed` : ""].filter(Boolean).join(", ") || "as the base"})`).join("; ")}.
          </p>
          {report.moved.length > 0 && <p>Moved to packs: {report.moved.map((m) => `${m.id} to ${m.pack}`).join(", ")}.</p>}
          <p>
            <strong>While it stands, no other experiment can change {plural(report.blocks.length, "field")}</strong>
            {report.blocks.length ? ": " : "."}
            {report.blocks.slice(0, 30).join(", ")}
            {report.blocks.length > 30 ? `, and ${report.blocks.length - 30} more.` : report.blocks.length ? "." : ""}
          </p>
        </div>
      )}
      <div className="experiment-actions">
        <span className="spacer" />
        <button className="button small quiet" onClick={p.close}>
          Cancel
        </button>
        <button
          className="button small danger"
          disabled={!report || typeof report === "string"}
          onClick={async () => {
            if (await p.send([{ op: "archiveExperiment", experiment: x.name, winner }], winner === "control" ? `Archived ${x.name}: the base stays, its arms keep running.` : `Archived ${x.name}: ${winner} is the base now, the other sides keep running.`)) p.close();
          }}
        >
          Archive it
        </button>
      </div>
    </div>
  );
}

function ArmRow(p: { x: Experiment; a: Arm; canEdit: boolean; canRemove: boolean; send(patches: Patch[], done: string): Promise<boolean>; openSheet(id: SheetId): void; remove(): void }) {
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
          {p.canRemove && <button
            className="button small quiet"
            disabled={x.arms.length < 2}
            title={x.arms.length < 2 ? "An experiment keeps one arm besides control" : `Remove ${a.name} with what it changes`}
            onClick={() => (!what || confirm(`Remove the arm ${a.name} with what it changes?`)) && p.remove()}
          >
            Remove
          </button>}
        </td>
      )}
    </tr>
  );
}
