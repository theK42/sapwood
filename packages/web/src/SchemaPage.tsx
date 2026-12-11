// The schema editor (DESIGN §5.8): the schema as YAML, edited as a working copy. Beside it,
// what applying it would do, worked out as it's typed through the source (here, or on the
// server, as a trial on the project: applied and taken back): problems
// with the text, data cells that would become scratch, formulas and rules a rename leaves
// alone, and issues added or cleared. Applying sends the YAML to the server, as the CLI's
// `schema apply` does, into your task. Editing needs the Developer role (§11.2); anyone can read.

import { useCallback, useEffect, useMemo, useState } from "react";
import { formatSchema, parseSchema, type CellAddress, type RuleDef, type Schema, type SchemaPreview } from "@thek42/sapwood-core";
import type { Source } from "./head.ts";
import { plural, useSource } from "./hooks.ts";
import { SchemaForms, type Selected } from "./SchemaForms.tsx";
import type { Section } from "./schemaEdit.ts";

interface Props {
  source: Source;
  /** A Developer, in a task that can be edited (or one to be made). */
  canEdit: boolean;
  /** Send the YAML; the reason if it's refused. */
  apply(yaml: string, force: boolean): Promise<string | null>;
  back(): void;
  goTo(sheet: string, cell: string): void;
  openEntity(type: string, id: string): void;
}

export function SchemaPage(p: Props) {
  const tick = useSource(p.source);
  const project = p.source.outline.project;
  const current = useMemo(() => formatSchema(project.doc.schema), [project, tick]);
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? current;
  // The preview follows the typing, a moment behind.
  const [checked, setChecked] = useState(text);
  useEffect(() => {
    const t = setTimeout(() => setChecked(text), 300);
    return () => clearTimeout(t);
  }, [text]);
  // Asked of the source, again as the project changes; the last stays meanwhile, and counts once it's for the text checked.
  // Held here, the issues it adds are worked out as it's typed; through the server (a large
  // project, where that takes seconds), the plan alone, and the issues when asked for.
  const held = p.source.project !== null;
  const [issuesFor, setIssuesFor] = useState<string | null>(null);
  const withIssues = held || issuesFor === checked;
  const [asked, setAsked] = useState<{ text: string; preview: SchemaPreview | null; waiting: string | null } | null>(null);
  const changed = draft !== null && checked !== current;
  useEffect(() => {
    if (!changed) return setAsked(null);
    let gone = false;
    p.source.reads.schemaPreview(checked, withIssues).then(
      (r) => !gone && setAsked("validating" in r ? { text: checked, preview: null, waiting: `Validating the project (${r.validating.done} of ${r.validating.total} sheets): the preview comes when it's done.` } : { text: checked, preview: r, waiting: null }),
      (e: unknown) => !gone && setAsked({ text: checked, preview: null, waiting: (e as Error).message }),
    );
    return () => void (gone = true);
  }, [p.source, tick, checked, changed, withIssues]);
  const preview = changed && asked?.text === checked ? asked.preview : null;
  const waiting = changed ? (asked?.text === checked ? asked.waiting : "Working it out…") : null;
  // Rules are checked on the project as the text checked would leave it.
  const checkRule = useCallback((rule: RuleDef) => p.source.reads.ruleCheck(rule, draft === null ? undefined : checked), [p.source, tick, checked, draft === null]);
  const [scratchOk, setScratchOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [tab, setTab] = useState<"forms" | "yaml">("forms");
  // The forms read the draft: one working copy for both tabs.
  const parsed = useMemo(() => parseSchema(text, { existing: project.doc.schema }), [text, project, tick]);
  const [selected, setSelected] = useState<Selected | null>(null);
  const [selectName, setSelectName] = useState<{ section: Section | "rules" | "dimensions"; name: string } | null>(null);
  useEffect(() => {
    if (!selectName) return;
    // A rule has no name: the new one is the last.
    const d = selectName.section === "rules" ? parsed.schema.rules.at(-1) : (parsed.schema[selectName.section] as { id: string; name: string }[]).find((x) => x.name === selectName.name);
    if (d) setSelected({ section: selectName.section, id: d.id });
    setSelectName(null);
  }, [parsed, selectName]);
  const change = (next: Schema, select?: { section: Section | "rules" | "dimensions"; name: string }) => {
    const t = formatSchema(next);
    setDraft(t === current ? null : t);
    setResult(null);
    if (select) setSelectName(select);
  };
  useEffect(() => setScratchOk(false), [checked]);

  const apply = async () => {
    setBusy(true);
    const refused = await p.apply(text, scratchOk);
    setBusy(false);
    if (refused) setResult(refused);
    else {
      setResult("Applied to your task.");
      setDraft(null);
    }
  };
  const ready = preview !== null && !preview.same && preview.problems.length === 0 && (preview.scratch.length === 0 || scratchOk) && checked === text;
  const at = (c: CellAddress) => (
    <button key={`${c.sheet}!${c.cell}`} className="link" onClick={() => p.goTo(c.sheet, c.cell)}>
      {c.sheet}!{c.cell}
    </button>
  );

  return (
    <main className="schema-page">
      <div className="sheet-bar">
        <button className="button quiet" onClick={p.back} title="Back to the packs">
          ←
        </button>
        <strong>Schema</strong>
        <span className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === "forms"} className={tab === "forms" ? "on" : ""} onClick={() => setTab("forms")}>
            Forms
          </button>
          <button role="tab" aria-selected={tab === "yaml"} className={tab === "yaml" ? "on" : ""} onClick={() => setTab("yaml")}>
            YAML
          </button>
        </span>
        <span className="muted small">{p.canEdit ? "Edit it here, then apply it to your task." : "Read only: editing the schema needs the Developer role."}</span>
        <span className="spacer" />
        {draft !== null && (
          <button className="button quiet small" onClick={() => (setDraft(null), setResult(null))}>
            Discard changes
          </button>
        )}
      </div>
      <div className="schema-body">
        {tab === "forms" ? (
          parsed.issues.length > 0 ? (
            <div className="pad">
              <p className="vf-bad">The YAML has problems, so the forms can't show it: fix them in the YAML tab, or discard the changes.</p>
            </div>
          ) : (
            <SchemaForms
              schema={parsed.schema}
              applied={project.doc.schema}
              packs={[...project.wb.packs.values()].map((x) => x.name)}
              canEdit={p.canEdit}
              change={change}
              selected={selected}
              select={setSelected}
              checkRule={checkRule}
              checkAsTyped={held}
              openEntity={p.openEntity}
              openYaml={() => setTab("yaml")}
            />
          )
        ) : (
        <textarea
          className="schema-text"
          value={text}
          readOnly={!p.canEdit}
          spellCheck={false}
          aria-label="The schema, as YAML"
          onChange={(e) => (setDraft(e.target.value), setResult(null))}
          onKeyDown={(e) => {
            // Tab indents, as an editor does, rather than leaving the box.
            if (e.key !== "Tab" || e.shiftKey || !p.canEdit) return;
            e.preventDefault();
            const el = e.currentTarget;
            const s = el.selectionStart;
            const next = `${text.slice(0, s)}  ${text.slice(el.selectionEnd)}`;
            setDraft(next);
            requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
          }}
        />
        )}
        <aside className="schema-preview" aria-label="What applying it would do">
          <h2>What applying it would do</h2>
          {result && <p className={result.startsWith("Applied") ? "small" : "vf-bad small"} role="status">{result}</p>}
          {waiting !== null ? (
            <p className="muted small">{waiting}</p>
          ) : preview === null || preview.same ? (
            <p className="muted small">{draft === null ? "Nothing yet: edit the text, and this says what it would change." : "No change from the schema as it is."}</p>
          ) : preview.problems.length > 0 ? (
            <>
              <p className="vf-bad small">The text has {plural(preview.problems.length, "problem")}, so it can't be applied:</p>
              <ul className="vf-issues move-issues">
                {preview.problems.map((x, i) => (
                  <li key={i} className="error">
                    {x}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <>
              <ul className="move-list small schema-changes">
                {preview.changes.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
              {preview.scratch.length > 0 && (
                <div className="schema-warn">
                  <p className="small">
                    A field it removes holds data: {plural(preview.scratch.length, "cell")} would become scratch (kept, but not part of the data): {preview.scratch.slice(0, 8).map(at)}
                    {preview.scratch.length > 8 && ` and ${preview.scratch.length - 8} more`}
                  </p>
                  <label className="small">
                    <input type="checkbox" checked={scratchOk} onChange={(e) => setScratchOk(e.target.checked)} /> That's fine
                  </label>
                </div>
              )}
              {preview.formulas.length > 0 && <p className="small">Formulas that mention a renamed name, left as they are: {preview.formulas.map(at)}</p>}
              {preview.rules.length > 0 && <p className="small">Rules that mention a renamed name, left as they are: {preview.rules.join(", ")}</p>}
              {preview.notes.map((n, i) => (
                <p key={i} className="small muted">
                  {n}
                </p>
              ))}
              {!preview.checked ? (
                withIssues ? (
                  <p className="small muted">Working out the issues it adds and clears: on a project this large, it takes a while…</p>
                ) : (
                  <p className="small">
                    <button className="button quiet small" onClick={() => setIssuesFor(checked)}>
                      Work out the issues it adds
                    </button>{" "}
                    <span className="muted">On a project this large, it takes a while.</span>
                  </p>
                )
              ) : preview.issues.length > 0 ? (
                <>
                  <h3 className="vf-h">{plural(preview.added, "new issue")}</h3>
                  <ul className="vf-issues move-issues">
                    {preview.issues.slice(0, 12).map((i, n) => (
                      <li key={n} className={i.level}>
                        {i.sheet && i.cell ? at({ sheet: i.sheet, cell: i.cell }) : null} {i.message}
                      </li>
                    ))}
                    {preview.added > 12 && <li className="muted">…and {preview.added - 12} more</li>}
                  </ul>
                </>
              ) : (
                <p className="small muted">It adds no issues.</p>
              )}
              {preview.fixed > 0 && <p className="small">It clears {plural(preview.fixed, "issue")}.</p>}
            </>
          )}
          {p.canEdit && (
            <div className="vf-buttons">
              <button className="button" disabled={!ready || busy} onClick={() => void apply()}>
                {busy ? "Applying…" : "Apply to my task"}
              </button>
              {preview && preview.issues.length > 0 && ready && <span className="muted small">The new issues show in your task until they're fixed.</span>}
            </div>
          )}
        </aside>
      </div>
    </main>
  );
}
