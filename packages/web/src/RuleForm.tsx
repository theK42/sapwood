// A validation rule in the schema editor (DESIGN §5.7): what it's for (a type or trait, or
// the whole project), how bad it is, its expression and its message. As the expression is
// typed, it's checked against the project as the schema being edited would leave it: whether
// it reads, how many entities it checks, and which it flags, each a link to its form.

import { useEffect, useRef, useState } from "react";
import type { RuleCheckJson, RuleDef, Schema } from "@thek42/sapwood-core";
import { plural } from "./hooks.ts";
import { removeRule, setRule } from "./schemaEdit.ts";

interface Props {
  schema: Schema;
  rule: RuleDef;
  canEdit: boolean;
  change(next: Schema): void;
  /** The rule checked on the project as applying the draft would leave it (here, or on the server): a new function when that changes. */
  checkRule(rule: RuleDef): Promise<RuleCheckJson>;
  /** Checked as it's typed; else when asked (a large project, read through the server). */
  checkAsTyped: boolean;
  openEntity(type: string, id: string): void;
  close(): void;
}

export function RuleForm(p: Props) {
  const { rule, schema } = p;
  const ro = !p.canEdit;
  const set = (patch: Parameters<typeof setRule>[2]) => p.change(setRule(schema, rule.id, patch));
  const [expr, setExpr] = useState<string | null>(null);
  useEffect(() => setExpr(null), [rule.id, rule.expr]);
  const typed = expr ?? rule.expr;
  // Checked a moment after typing stops.
  const [checked, setChecked] = useState(typed);
  useEffect(() => {
    const t = setTimeout(() => setChecked(typed), 250);
    return () => clearTimeout(t);
  }, [typed]);
  // The last result stays while the next is on its way. Checked as typed, or (asTyped false)
  // when asked: the expression then, against the project and draft then.
  const [result, setResult] = useState<{ expr: string; r: RuleCheckJson } | null>(null);
  const [asked, setAsked] = useState<{ expr: string; n: number } | null>(null);
  const checkRule = useRef(p.checkRule);
  checkRule.current = p.checkRule;
  const want = p.checkAsTyped ? checked : (asked?.expr ?? null);
  useEffect(() => {
    if (want === null) return;
    let gone = false;
    checkRule.current({ ...rule, expr: want }).then(
      (r) => !gone && setResult({ expr: want, r }),
      (e: unknown) => !gone && setResult({ expr: want, r: { invalid: (e as Error).message, checked: 0, flagged: [], failed: 0, unchecked: 0, why: null } }),
    );
    return () => void (gone = true);
  }, [p.checkAsTyped ? p.checkRule : asked?.n, rule.id, rule.type, rule.severity, rule.message, want]);
  useEffect(() => setResult(null), [rule.id]);
  useEffect(() => setAsked(null), [rule.id]);
  const waiting = want !== null && result?.expr !== want;
  const what = rule.type ?? null;
  const commit = () => {
    if (expr !== null && expr.trim() !== rule.expr) set({ expr: expr.trim() });
  };
  const strip = (m: string) => m.replace(/^Rule [^:]*: /, "").replace(/^Rule \S+ couldn't be checked: /, "");

  return (
    <div className="vf schema-def-form">
      <div className="vf-fields">
        <label className="vf-row">
          <span className="vf-name">For</span>
          <select disabled={ro} value={rule.type ?? ""} onChange={(e) => set({ type: e.target.value || undefined })}>
            <option value="">The whole project (runs once)</option>
            <optgroup label="Each entity of a type">
              {schema.types.filter((t) => !t.singleton).map((t) => (
                <option key={t.id}>{t.name}</option>
              ))}
            </optgroup>
            {schema.traits.length > 0 && (
              <optgroup label="Each entity with a trait">
                {schema.traits.map((t) => (
                  <option key={t.id}>{t.name}</option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <label className="vf-row">
          <span className="vf-name">Severity</span>
          <select disabled={ro} value={rule.severity} onChange={(e) => set({ severity: e.target.value })}>
            <option value="warning">warning (doesn't block landing)</option>
            <option value="error">error (blocks landing)</option>
          </select>
        </label>
        <div className="vf-field">
          <label className="vf-row rule-expr">
            <span className="vf-name">Passes when</span>
            <textarea
              value={typed}
              readOnly={ro}
              spellCheck={false}
              rows={Math.min(6, Math.max(2, typed.split("\n").length))}
              aria-label="The rule's expression"
              onChange={(e) => setExpr(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) commit();
                else if (e.key === "Escape") setExpr(null);
              }}
            />
          </label>
          <p className="muted small vf-hint">
            A formula that's TRUE when all is well{what ? `; ${what}'s fields are named variables (=cooldown >= 0.05), and REFS(field, "other") follows refs` : `; ENTITIES("Type") and ENTITIES("Type", "field") list what's there`}.
          </p>
        </div>
        <label className="vf-row">
          <span className="vf-name">Message</span>
          <MessageBox value={rule.message} readOnly={ro} set={(v) => set({ message: v })} />
        </label>
      </div>

      <h3 className="vf-h">Now{(p.checkAsTyped ? checked !== typed : false) || waiting ? "…" : ""}</h3>
      {!p.checkAsTyped && (
        <p className="small">
          <button className="button quiet small" onClick={() => setAsked({ expr: typed, n: (asked?.n ?? 0) + 1 })} disabled={waiting}>
            {waiting ? "Checking…" : result ? "Check it again" : "Check it"}
          </button>{" "}
          <span className="muted">{result && result.expr !== typed ? "The result is for the expression as it was." : "On a project this large, it takes a while."}</span>
        </p>
      )}
      <div className="rule-results" aria-live="polite">
        {result === null ? (
          p.checkAsTyped ? <p className="muted small">Checking…</p> : null
        ) : result.r.invalid !== null ? (
          <p className="vf-bad small">The expression doesn't work: {strip(result.r.invalid)}</p>
        ) : what === null ? (
          result.r.failed ? <p className="small">It fails: “{rule.message}” would show as {rule.severity === "error" ? "an error" : "a warning"}.</p> : result.r.unchecked ? <p className="vf-bad small">It can't be checked: {strip(result.r.why ?? "")}</p> : <p className="small">It passes.</p>
        ) : (
          <>
            <p className="small">
              It checks {plural(result.r.checked, `active ${what}`, `active ${what}s`)}: {result.r.failed === 0 ? "none flagged." : `${plural(result.r.failed, "flagged", "flagged")}, each as ${rule.severity === "error" ? "an error" : "a warning"}.`}
            </p>
            {result.r.failed > 0 && (
              <ul className="move-list small">
                {result.r.flagged.slice(0, 20).map((e, n) => (
                  <li key={n}>
                    {e.id ? (
                      <button className="link" onClick={() => p.openEntity(e.type, e.id!)}>
                        {e.id}
                      </button>
                    ) : (
                      "(no ID)"
                    )}{" "}
                    <span className="muted">{e.type}</span>
                  </li>
                ))}
                {result.r.failed > 20 && <li className="muted">…and {result.r.failed - 20} more</li>}
              </ul>
            )}
            {result.r.unchecked > 0 && (
              <p className="vf-bad small">
                {plural(result.r.unchecked, "entity", "entities")} couldn't be checked: {strip(result.r.why ?? "")}
              </p>
            )}
          </>
        )}
      </div>
      {p.canEdit && (
        <div className="vf-buttons">
          <button className="button quiet small danger" onClick={() => (p.change(removeRule(schema, rule.id)), p.close())}>
            Remove this rule
          </button>
        </div>
      )}
    </div>
  );
}

function MessageBox(p: { value: string; readOnly: boolean; set(v: string): void }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [p.value]);
  const commit = () => {
    if (draft !== null && draft.trim() && draft.trim() !== p.value) p.set(draft.trim());
    setDraft(null);
  };
  return (
    <input
      className="vf-input"
      value={draft ?? p.value}
      readOnly={p.readOnly}
      aria-label="The rule's message"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        else if (e.key === "Escape") setDraft(null);
      }}
    />
  );
}
