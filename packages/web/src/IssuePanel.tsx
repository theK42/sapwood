// The validation panel (DESIGN §9.2): every issue in your task (or at the head), beside the
// home page or the sheet, ISSUE_PAGE at a time. Clicking one opens its sheet at its cell.
//
// It reads through the source (DESIGN §12.4 step 5): a page of issues at a time, worked out
// from the project held here, or by the server for a project read through it.

import { useEffect, useState } from "react";
import type { IssueRowsQuery } from "@thek42/sapwood-core";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";
import { ISSUE_PAGE, issueGroups, issueItem, type IssueItem } from "./issues.ts";

interface Props {
  source: Source;
  /** The open sheet, if any: the panel can keep to it. */
  sheet: string | null;
  jump(item: IssueItem): void;
  close(): void;
}

type Show = "all" | "error" | "warning";

/** What the panel has read: the issues shown, how many match, and validation's counts. */
type Read = { items: IssueItem[]; total: number; errors: number; warnings: number } | { validating: { done: number; total: number } };

/** The most asked for at once (the server's MAX_ISSUES_PAGE). */
const MOST = 5000;

export function IssuePanel(p: Props) {
  const tick = useSource(p.source);
  const [show, setShow] = useState<Show>("all");
  const [here, setHere] = useState(false);
  const [shown, setShown] = useState(ISSUE_PAGE);
  const [read, setRead] = useState<Read | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const sheet = here && p.sheet ? p.sheet : undefined;

  // The first `shown` that match, read again as the source changes.
  useEffect(() => {
    let gone = false;
    void (async () => {
      const items: IssueItem[] = [];
      let last: Read | null = null;
      for (let offset = 0; offset < shown; offset += MOST) {
        const q: IssueRowsQuery = { offset, limit: Math.min(MOST, shown - offset) };
        if (show !== "all") q.level = show;
        if (sheet !== undefined) q.sheet = sheet;
        const r = await p.source.reads.issues(q);
        if ("validating" in r) {
          last = r;
          break;
        }
        for (const x of r.items) items.push(issueItem(x, p.source.outline.project));
        last = { items, total: r.total, errors: r.errors, warnings: r.warnings };
        if (offset + r.items.length >= r.total) break;
      }
      if (!gone) (setRead(last), setFailed(null));
    })().catch((e: unknown) => !gone && setFailed((e as Error).message));
    return () => void (gone = true);
  }, [p.source, tick, show, sheet, shown]);

  const head = (
    <div className="issues-head">
      <h2>Issues</h2>
      <span className="spacer" />
      <button className="button quiet" onClick={p.close} title="Close" aria-label="Close the issues">
        ×
      </button>
    </div>
  );
  if (failed || !read || "validating" in read) {
    const v = read && "validating" in read ? read.validating : null;
    return (
      <aside className="issues" aria-label="Validation issues">
        {head}
        <p className="muted issues-none">{failed ?? (v ? `Validating${v.total > 0 ? ` (${Math.floor((100 * v.done) / v.total)}%)` : ""}…` : "Reading…")}</p>
      </aside>
    );
  }

  const all = read.errors + read.warnings;
  const groups = issueGroups(read.items, shown);
  const more = Math.min(ISSUE_PAGE, read.total - shown);
  return (
    <aside className="issues" aria-label="Validation issues">
      {head}
      {all === 0 ? (
        <p className="muted issues-none">No errors or warnings.</p>
      ) : (
        <>
          <div className="issues-filter" role="group" aria-label="Show">
            {(
              [
                ["all", `All ${all}`],
                ["error", plural(read.errors, "error")],
                ["warning", plural(read.warnings, "warning")],
              ] as const
            ).map(([k, label]) => (
              <button key={k} className={show === k ? "chip on" : "chip"} aria-pressed={show === k} onClick={() => (setShow(k), setShown(ISSUE_PAGE))}>
                {label}
              </button>
            ))}
            {p.sheet && (
              <label className="small">
                <input type="checkbox" checked={here} onChange={(e) => (setHere(e.target.checked), setShown(ISSUE_PAGE))} /> This sheet only
              </label>
            )}
          </div>
          <div className="issues-list">
            {groups.length === 0 && <p className="muted">None to show.</p>}
            {groups.map((g) => (
              <section key={g.key}>
                <h3>{g.name}</h3>
                <ul>
                  {g.items.map((x, i) => (
                    <li key={i}>
                      <button className={`issue-item ${x.issue.level}`} disabled={x.sheet === null || x.row === null} onClick={() => p.jump(x)} title={x.sheet ? `Go to ${x.sheet.name}!${x.where}` : undefined}>
                        <span className={`dot ${x.issue.level}`} aria-label={x.issue.level} />
                        <span className="where">{x.where}</span>
                        <span className="msg">
                          {x.issue.message}
                          {x.entity && <span className="muted small"> · {x.entity}</span>}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {more > 0 && (
              <p className="issues-more small">
                <span className="muted">
                  Showing {shown} of {read.total}.
                </span>{" "}
                <button className="button quiet" onClick={() => setShown((n) => n + ISSUE_PAGE)}>
                  Show {more} more
                </button>
              </p>
            )}
          </div>
        </>
      )}
    </aside>
  );
}
