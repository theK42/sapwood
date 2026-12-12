// Moving entities to another pack (DESIGN §7.4): pick the pack (and a sheet there, or let
// the placement rules choose), and see first what the move would do. What the entities refer
// to that the new pack can't reach is offered to move along, ticked; what refers to them and
// would lose them is offered too, not ticked. The preview follows each choice. Then one
// change moves them all, with formulas following their cells.

import { useEffect, useState } from "react";
import type { EntityName, MoveReview, Patch } from "@thek42/sapwood-core";
import { refusal } from "./form.ts";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";

interface Props {
  source: Source;
  /** The entities asked for, by ID. */
  ids: EntityName[];
  /** The pack to start on (from a suggestion), by name. */
  pack?: string | undefined;
  canEdit: boolean;
  /** Make a change, as patches: the reason, if it's refused. */
  apply(patches: Patch[]): Promise<string | null>;
  close(): void;
}

export function MovePanel(p: Props) {
  const tick = useSource(p.source);
  const project = p.source.outline.project;
  const packs = [...project.wb.packs.values()];
  // None picked yet: the review picks the first pack they aren't all in.
  const [picked, setPack] = useState<string | null>(p.pack ?? null);
  const [sheet, setSheet] = useState("");
  // Choices on the offers: ticked or not, by their key (type and ID); one not here is as offered.
  const [choice, setChoice] = useState<Map<string, boolean>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  // The review (core's reviewMove, here or on the server): the offers, and the preview with the ticked ones moving along.
  const [view, setView] = useState<MoveReview | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const choices = Object.fromEntries(choice);
  const key = JSON.stringify([p.ids, picked, sheet, choices]);
  useEffect(() => {
    let gone = false;
    p.source.reads.moveReview(p.ids, picked, { ...(sheet ? { sheet } : {}), choices }).then(
      (r) => {
        if (gone) return;
        if ("validating" in r) return setWaiting(`Validating the project (${r.validating.done} of ${r.validating.total} sheets): the preview comes when it's done.`);
        setWaiting(null);
        setView(r);
      },
      (e: unknown) => !gone && setError((e as Error).message),
    );
    return () => void (gone = true);
  }, [p.source, tick, key]);

  const pack = picked ?? view?.pack ?? packs[0]!.name;
  const sheets = [...project.wb.sheets.values()].filter((s) => s.kind === "data" && project.wb.packName(s.pack) === pack);
  const r = view && view.pack === pack ? view.report : null;
  const at = (c: { sheet: string; cell: string }) => `${c.sheet}!${c.cell}`;
  const move = () => {
    if (!view) return;
    const n = r?.moved.length ?? 0;
    void p.apply([{ op: "moveEntities", ids: view.all, pack, ...(sheet ? { sheet } : {}) }]).then(
      (why) => (why ? setError(why) : (setError(null), setDone(`Moved ${plural(n, "entity", "entities")} to ${pack}.`))),
      (x: unknown) => setError(refusal(x) ?? (x as Error).message),
    );
  };

  return (
    <aside className="issues value-panel move-panel" aria-label="Move to another pack">
      <div className="issues-head">
        <h2>Move to another pack</h2>
        <span className="spacer" />
        <button className="button quiet" onClick={p.close} title="Close" aria-label="Close">
          ×
        </button>
      </div>
      <div className="issues-list vf">
        {done ? (
          <>
            <p>{done}</p>
            <button className="button" onClick={p.close}>
              Close
            </button>
          </>
        ) : (
          <>
            <div className="vf-fields">
              <label className="vf-row">
                <span className="vf-name">Pack</span>
                <select value={pack} onChange={(e) => (setPack(e.target.value), setSheet(""), setChoice(new Map()))}>
                  {packs.map((x) => (
                    <option key={x.id}>{x.name}</option>
                  ))}
                </select>
              </label>
              <label className="vf-row">
                <span className="vf-name">Sheet</span>
                <select value={sheet} onChange={(e) => setSheet(e.target.value)}>
                  <option value="">Where new ones go</option>
                  {sheets.map((s) => (
                    <option key={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            </div>
            {waiting && <p className="muted small">{waiting}</p>}
            {view?.error && <p className="vf-bad small">{view.error}</p>}
            {r && (
              <>
                <h3 className="vf-h">Moving</h3>
                {r.moved.length === 0 && <p className="muted small">Nothing: they're there already.</p>}
                <ul className="move-list">
                  {r.moved.map((m) => (
                    <li key={`${m.type}:${m.id}`}>
                      <code>{m.id}</code> <span className="muted small">to {m.sheet}</span>
                    </li>
                  ))}
                </ul>
                {view!.offers.length > 0 && (
                  <>
                    <h3 className="vf-h">Move these too?</h3>
                    <ul className="move-list">
                      {view!.offers.map((o) => (
                        <li key={o.key}>
                          <label>
                            <input type="checkbox" aria-label={`Move ${o.id} too`} checked={choice.get(o.key) ?? o.start} onChange={(e) => setChoice(new Map(choice).set(o.key, e.target.checked))} /> <code>{o.id}</code>
                          </label>
                          <span className="muted small"> {o.why}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {r.formulas.length > 0 && (
                  <>
                    <h3 className="vf-h">Formulas that can't follow</h3>
                    <ul className="move-list small">
                      {r.formulas.map((f, i) => (
                        <li key={i}>
                          <code>{at(f.cell)}</code> <span className="muted">{f.why}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {r.lost.length > 0 && <p className="small">Left behind with the old rows (not in any field): {r.lost.map(at).join(", ")}</p>}
                {r.issues.length > 0 ? (
                  <>
                    <h3 className="vf-h">{plural(r.issues.length, "new issue")}</h3>
                    <ul className="vf-issues move-issues">
                      {r.issues.slice(0, 8).map((i, n) => (
                        <li key={n} className={i.level}>
                          {i.entity?.id && <code>{i.entity.id}</code>} {i.message}
                        </li>
                      ))}
                      {r.issues.length > 8 && <li className="muted">…and {r.issues.length - 8} more</li>}
                    </ul>
                  </>
                ) : (
                  r.moved.length > 0 && <p className="small muted">It adds no issues. Formulas reading the moved cells follow them.</p>
                )}
              </>
            )}
            {error && <p className="vf-bad small" role="alert">{error}</p>}
            <div className="vf-buttons">
              <button className="button" disabled={!p.canEdit || !r || r.moved.length === 0} onClick={move}>
                Move {r ? plural(r.moved.length, "entity", "entities") : ""}
              </button>
              {r && r.issues.length > 0 && <span className="muted small">You can still move them: the issues show in your task until they're fixed.</span>}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
