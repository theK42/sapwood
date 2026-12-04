// ID suggestions under a text box (DESIGN §5.3, §9.3): as an ID is typed where a ref goes,
// the IDs it may point at are listed, best first. ↑ and ↓ move through them, Enter or Tab
// puts one in, Escape closes the list, and ↓ opens it on an empty box. Used by the panel,
// the formula bar, and the cell editor for ref cells (RefCellEditor, through Glide).

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ProvideEditorComponent, TextCell } from "@glideapps/glide-data-grid";
import type { IdSuggestionsJson } from "@thek42/sapwood-core";
import { complete, tokenAt, type RefTarget } from "./suggest.ts";
import type { Reads } from "./view.ts";
import { FormulaMirror, textWidth, usePointTarget } from "./Pointing.tsx";

interface Options {
  /** Where the IDs come from: the source's reads (core, here or on the server). */
  reads: Reads;
  target: RefTarget | null;
  text: string;
  input: RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
  /** Put this text in the box, with the caret here. */
  set(text: string, caret: number): void;
  /** Open from the start, with the caret here: an editor that typing began. */
  openAt?: number | undefined;
}

export interface Suggesting {
  /** Call from the box's keydown first; true when it used the key. */
  onKeyDown(e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): boolean;
  /** Call when the text changes by typing, to look again. */
  typed(): void;
  /** Open on every ID it may be, the current one picked out (on focus, or ▾); typing narrows it. */
  browse(): void;
  close(): void;
  open: boolean;
  /** The list, when open. */
  list: React.ReactNode;
}

export function useSuggest(o: Options): Suggesting {
  const [caret, setCaret] = useState<number | null>(o.openAt ?? null); // null: closed
  const [hi, setHi] = useState(0);
  // Opened to browse: every candidate, until something is typed.
  const [browsing, setBrowsing] = useState(false);
  const tok = o.target && caret !== null ? tokenAt(o.text, caret, o.target.list) : null;
  // What to ask for: every ID it may be, to browse; or those holding what's typed. The last
  // answer stays until the next comes, so the list doesn't flicker as you type.
  const ask = o.target && tok ? { target: o.target, prefix: browsing ? "" : tok.prefix, limit: browsing ? 500 : 8 } : null;
  const askKey = ask ? `${ask.target.from}|${ask.target.reach ?? ""}|${JSON.stringify(ask.target.targets)}|${ask.limit}|${ask.prefix}` : null;
  const [got, setGot] = useState<IdSuggestionsJson | null>(null);
  useEffect(() => {
    if (!ask) return setGot(null);
    let gone = false;
    o.reads.idSuggestions({ targets: ask.target.targets, from: ask.target.from, ...(ask.target.reach ? { reach: ask.target.reach } : {}) }, ask.prefix, ask.limit).then(
      (r) => !gone && setGot("items" in r ? r : null),
      () => !gone && setGot(null),
    );
    return () => void (gone = true);
  }, [o.reads, askKey]);
  // An ID typed in full needs nothing more, so Enter writes it rather than picking another.
  const items = !tok || !got ? [] : browsing ? got.items : got.exact ? [] : got.items;
  const open = items.length > 0;
  // Browsing starts on the current ID, if it's there.
  useEffect(() => setHi(browsing ? Math.max(0, items.findIndex((c) => c.id === tok?.prefix)) : 0), [tok?.prefix, browsing, got]);

  const pick = (i: number) => {
    const c = items[i];
    // Where the caret is now, in case it moved since the list was drawn.
    const at = o.input.current?.selectionStart ?? caret;
    const t = o.target && at !== null ? tokenAt(o.text, at, o.target.list) : tok;
    if (!c || !t) return;
    const r = complete(o.text, t, c.id);
    o.set(r.text, r.caret);
    setCaret(null);
    setBrowsing(false);
    requestAnimationFrame(() => o.input.current?.setSelectionRange(r.caret, r.caret));
  };

  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || !o.input.current) return setPos(null);
    const r = o.input.current.getBoundingClientRect();
    setPos({ left: r.left, top: r.bottom + 2, width: r.width });
  }, [open, o.text]);

  return {
    onKeyDown(e) {
      if (!o.target) return false;
      if (!open) {
        if (e.key === "ArrowDown" && !e.altKey) {
          setCaret(o.input.current?.selectionStart ?? o.text.length);
          e.preventDefault();
          e.stopPropagation();
          return true;
        }
        return false;
      }
      const stop = () => (e.preventDefault(), e.stopPropagation(), true);
      if (e.key === "ArrowDown") return setHi((h) => (h + 1) % items.length), stop();
      if (e.key === "ArrowUp") return setHi((h) => (h - 1 + items.length) % items.length), stop();
      // Browsing, Tab moves on rather than picking: tabbing through a form changes nothing.
      if (e.key === "Tab" && browsing) return setCaret(null), setBrowsing(false), false;
      if (e.key === "Enter" || e.key === "Tab") return pick(hi), stop();
      if (e.key === "Escape") return setCaret(null), setBrowsing(false), stop();
      return false;
    },
    typed() {
      // Read now: by the time of a frame, more keys may have come.
      setCaret(o.input.current?.selectionStart ?? null);
      setBrowsing(false);
    },
    browse() {
      if (!o.target) return;
      setCaret(o.input.current?.selectionStart ?? o.text.length);
      setBrowsing(true);
    },
    close() {
      setCaret(null);
      setBrowsing(false);
    },
    open,
    // On the page itself: inside Glide's cell editor it would be clipped. Glide leaves the
    // editor open for a click on it (click-outside-ignore).
    list:
      open && pos ? createPortal(
        <ul className="suggest click-outside-ignore" role="listbox" style={{ left: pos.left, top: pos.top, minWidth: Math.max(220, pos.width) }}>
          {items.map((c, i) => (
            <li
              key={c.id}
              role="option"
              aria-selected={i === hi}
              className={i === hi ? "on" : ""}
              ref={i === hi ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
              onMouseDown={(e) => (e.preventDefault(), pick(i))}
              onMouseEnter={() => setHi(i)}
            >
              <span className="suggest-id">{c.id}</span>
              <span className="muted small">
                {c.type} · {c.where}
              </span>
            </li>
          ))}
        </ul>,
        document.body,
      ) : null,
  };
}

/**
 * What the cell being edited accepts (null: any text), set by the view as Glide asks for an
 * editor; and how far right the editor may grow to fit its text (a client x), when it may.
 */
export const RefEditorContext = createContext<{ current: { reads: Reads; target: RefTarget | null; right?: number } | null }>({ current: null });

/**
 * Glide's cell editor: a text box, with ID suggestions in a ref cell. In a formula, a click on
 * the grid can put a reference in (Pointing.tsx), and references show in their outline colors.
 * Text too long for the cell widens the editor as far as there's room, then wraps, as in
 * Sheets. Shift+Enter starts a new line.
 */
export const RefCellEditor: ProvideEditorComponent<TextCell> = (p) => {
  const ctx = useContext(RefEditorContext).current;
  const [text, setText] = useState(p.initialValue ?? p.value.data);
  const input = useRef<HTMLTextAreaElement>(null);
  const write = (t: string) => {
    setText(t);
    p.onChange({ ...p.value, data: t });
  };
  const s = useSuggest({
    reads: ctx!.reads,
    target: ctx?.target ?? null,
    text,
    input,
    set: (t) => write(t),
    openAt: p.initialValue !== undefined ? text.length : undefined,
  });
  const typed = usePointTarget({ input, active: true, text, set: write });
  // Wide enough for the text (within the room there is), and tall enough for its lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const right = ctx?.right;
    if (right !== undefined) {
      const room = right - el.getBoundingClientRect().left;
      const want = Math.ceil(textWidth(text, getComputedStyle(el).font)) + 4;
      el.style.width = `${Math.max(p.target.width - 17, Math.min(want, room))}px`; // 17: Glide's padding
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    // Typing began the edit (the list is open for it already): Glide gets the text too.
    if (p.initialValue !== undefined) p.onChange({ ...p.value, data: p.initialValue });
  }, []);
  return (
    <div className="ref-editor-box">
      <textarea
        ref={input}
        className="ref-editor"
        rows={1}
        value={text}
        spellCheck={false}
        onChange={(e) => (write(e.target.value), s.typed(), typed(e.target.value))}
        onKeyDown={(e) => {
          s.onKeyDown(e);
        }}
        onClick={() => s.typed()}
        onBlur={s.close}
      />
      <FormulaMirror input={input} text={text} />
      {s.list}
    </div>
  );
};
