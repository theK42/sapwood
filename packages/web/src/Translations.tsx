// Translator files on the home page (DESIGN §15.5): a locale's text out, as CSV or XLIFF 2.0,
// everything or only what's missing or stale; and a translator's file back in. What a file
// would write is shown first, with what it leaves and why: a translation made from text that
// has changed since isn't written. Writing it is one change of your task, as the CLI's
// `translations import` and the importTranslations patch are.

import { useState } from "react";
import type { Patch, TranslationImport, TranslatorFormat } from "@thek42/sapwood-core";
import type { Source } from "./head.ts";
import { plural } from "./hooks.ts";

interface Props {
  source: Source;
  canEdit: boolean;
  apply(patches: Patch[]): Promise<string | null>;
}

/** A file read in, and what writing it would do. */
interface Picked {
  locale: string;
  name: string;
  text: string;
  format: TranslatorFormat;
  report: TranslationImport;
}

const formatOf = (name: string): TranslatorFormat => (/\.(xlf|xliff)$/i.test(name) ? "xliff" : "csv");

export function TranslationsPanel({ source, canEdit, apply }: Props) {
  const loc = source.outline.project.schema.locale;
  const [locale, setLocale] = useState<string>(loc?.others[0] ?? "");
  const [format, setFormat] = useState<TranslatorFormat>("csv");
  const [todo, setTodo] = useState(true);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad?: boolean } | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  if (!loc || loc.others.length === 0) return null;
  const at = loc.others.includes(locale) ? locale : loc.others[0]!;

  const failed = (e: unknown) => setSaid({ text: (e as Error).message, bad: true });
  const download = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const text = await source.reads.translations(at, format, todo);
      const url = URL.createObjectURL(new Blob([text], { type: format === "xliff" ? "application/xliff+xml" : "text/csv" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${at}${todo ? "-todo" : ""}.${format === "xliff" ? "xlf" : "csv"}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  };
  const read = async (file: File) => {
    setBusy(true);
    setSaid(null);
    setPicked(null);
    try {
      const text = await file.text();
      const f = formatOf(file.name);
      setPicked({ locale: at, name: file.name, text, format: f, report: await source.reads.translationsPreview(at, text, f) });
    } catch (e) {
      failed(e);
    } finally {
      setBusy(false);
    }
  };
  const write = async (p: Picked) => {
    setBusy(true);
    const why = await apply([{ op: "importTranslations", locale: p.locale, text: p.text, format: p.format }]).catch((e: unknown) => (e as Error).message);
    setBusy(false);
    setPicked(null);
    setSaid(why ? { text: why, bad: true } : { text: `Wrote ${plural(p.report.applied, "translation")} into ${p.locale} in your task.` });
  };

  return (
    <section className="panel translations" aria-label="Translations">
      <h2>
        Translations <span className="muted small">from {loc.base}, for translators</span>
      </h2>
      <div className="tr-row small">
        <label>
          Locale{" "}
          <select value={at} onChange={(e) => (setLocale(e.target.value), setPicked(null))}>
            {loc.others.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <label>
          as{" "}
          <select value={format} onChange={(e) => setFormat(e.target.value as TranslatorFormat)} aria-label="File format">
            <option value="csv">CSV</option>
            <option value="xliff">XLIFF 2.0</option>
          </select>
        </label>
        <label title="Only text with no translation yet, or whose translation is stale">
          <input type="checkbox" checked={todo} onChange={(e) => setTodo(e.target.checked)} /> only what's to do
        </label>
        <button className="button small" disabled={busy} onClick={() => void download()}>
          Download
        </button>
      </div>
      {canEdit && (
        <div className="tr-row small">
          <label className="button quiet small">
            Import a translated file…
            <input
              type="file"
              hidden
              accept=".csv,.xlf,.xliff,text/csv,application/xliff+xml"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void read(f);
              }}
            />
          </label>
          <span className="muted">into {at}</span>
        </div>
      )}
      {picked && <Preview p={picked} busy={busy} write={() => void write(picked)} cancel={() => setPicked(null)} />}
      {said && (
        <p className={`small ${said.bad ? "vf-bad" : "muted"}`} role={said.bad ? "alert" : "status"}>
          {said.text}
        </p>
      )}
    </section>
  );
}

function Preview({ p, busy, write, cancel }: { p: Picked; busy: boolean; write(): void; cancel(): void }) {
  const r = p.report;
  const more = (shown: number, all: number) => all > shown && <li className="muted">and {all - shown} more</li>;
  return (
    <div className="tr-preview small" aria-label="What importing it would do">
      <p>
        <b>{p.name}</b> into {p.locale}: {plural(r.applied, "translation")} to write
        {r.unchanged > 0 && `, ${r.unchanged} as they are`}
        {r.empty > 0 && `, ${r.empty} left blank`}.
      </p>
      {r.sourceChangedCount > 0 && (
        <>
          <p className="vf-stale">{plural(r.sourceChangedCount, "translation")} made from text that has changed since, not written (download again for them):</p>
          <ul>
            {r.sourceChanged.map((l) => (
              <li key={`${l.id}.${l.field}`}>
                {l.id}.{l.field} <span className="muted">({l.where})</span>
              </li>
            ))}
            {more(r.sourceChanged.length, r.sourceChangedCount)}
          </ul>
        </>
      )}
      {r.skippedCount > 0 && (
        <>
          <p className="vf-bad">{plural(r.skippedCount, "line")} not read:</p>
          <ul>
            {r.skipped.map((l, i) => (
              <li key={i}>
                {l.id}.{l.field}: {l.why} <span className="muted">({l.where})</span>
              </li>
            ))}
            {more(r.skipped.length, r.skippedCount)}
          </ul>
        </>
      )}
      <div className="tr-row">
        <button className="button small" disabled={busy || r.applied === 0} onClick={write}>
          Write {plural(r.applied, "translation")}
        </button>
        <button className="button quiet small" onClick={cancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
