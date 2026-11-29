// Pointing at cells while a formula is typed (pointing.ts), the grid side. A text box that a
// formula is typed in (the formula bar, the cell editor) attaches itself while it has focus.
// While its caret is where a reference can go, a press on a cell is the sheet's, not Glide's:
// it puts the cell's address in, a drag makes it a range, and the box keeps focus. The
// references in the text are outlined on the grid, each in its own color, and drawn in that
// color in the text (FormulaMirror).

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { DataEditorRef, Highlight } from "@glideapps/glide-data-grid";
import { address, between, canPoint, colorRefs, point, refsIn, type Span } from "./pointing.ts";

type Box = HTMLInputElement | HTMLTextAreaElement;

/** A text box a formula can be typed in. */
export interface PointTarget {
  el: Box;
  /** Its text now. */
  text(): string;
  /** Put this text in it, with the caret here. */
  set(text: string, caret: number): void;
}

export interface Pointing {
  /** While this box is being typed in; the call returned lets it go. */
  attach(t: PointTarget): () => void;
  /** Its text changed by typing: the reference put in last is plain text now. */
  typed(text: string): void;
}

export const PointingContext = createContext<Pointing | null>(null);

export function usePointing(o: { grid: RefObject<DataEditorRef | null>; box: HTMLElement | null }): {
  pointing: Pointing;
  /** For Glide's isOutsideClick: a press that points doesn't close the cell editor. */
  isOutsideClick(e: MouseEvent | TouchEvent): boolean;
  /** The formula's references, outlined. */
  regions: Highlight[];
} {
  const target = useRef<PointTarget | null>(null);
  const pointed = useRef<Span | null>(null);
  const [shown, setShown] = useState<{ text: string; pointed: Span | null } | null>(null);
  const box = useRef(o.box);
  box.current = o.box;

  const pointing = useMemo<Pointing>(
    () => ({
      attach(t) {
        target.current = t;
        pointed.current = null;
        setShown({ text: t.text(), pointed: null });
        return () => {
          if (target.current !== t) return;
          target.current = null;
          pointed.current = null;
          setShown(null);
        };
      },
      typed(text) {
        if (!target.current) return;
        pointed.current = null;
        setShown({ text, pointed: null });
      },
    }),
    [],
  );

  /** The cell a press would point at, as [col, row]; null when it's Glide's to handle. */
  const at = (e: MouseEvent | TouchEvent): readonly [number, number] | null => {
    const t = target.current;
    const b = box.current;
    // Attached is enough: the cell editor can take focus a frame after it opens.
    if (!t || !b || !t.el.isConnected) return null;
    if (!(e instanceof MouseEvent) || e.button !== 0 || !(e.target instanceof Node) || !b.contains(e.target)) return null;
    const text = t.text();
    if (!canPoint(text, t.el.selectionStart ?? text.length, pointed.current)) return null;
    const args = o.grid.current?.getMouseArgsForPosition(e.clientX, e.clientY, e);
    if (!args || args.kind !== "cell" || args.location[0] < 0 || args.location[1] < 0) return null;
    return args.location;
  };

  useEffect(() => {
    const b = o.box;
    if (!b) return;
    let swallow = false;
    const down = (e: PointerEvent) => {
      const loc = at(e);
      if (!loc) return;
      const t = target.current!;
      e.preventDefault();
      e.stopPropagation();
      swallow = true;
      const anchor = loc;
      // Read once: the box's own text and caret catch up a render later.
      let text = t.text();
      let caret = t.el.selectionStart ?? text.length;
      let last = "";
      const put = (corner: readonly [number, number]) => {
        const ref = address(between(anchor, corner));
        if (ref === last) return;
        last = ref;
        const r = point(text, caret, pointed.current, ref);
        ({ text, caret } = r);
        pointed.current = r.pointed;
        t.set(r.text, r.caret);
        setShown({ text: r.text, pointed: r.pointed });
      };
      put(anchor);
      const move = (ev: PointerEvent) => {
        ev.stopPropagation();
        const a = o.grid.current?.getMouseArgsForPosition(ev.clientX, ev.clientY, ev);
        if (a?.kind === "cell" && a.location[1] >= 0) put([Math.max(0, a.location[0]), a.location[1]]);
      };
      const up = (ev: PointerEvent) => {
        ev.stopPropagation();
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        setTimeout(() => (swallow = false), 0); // the click that follows is ours too
        t.el.focus();
      };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
    };
    // The mouse events that follow a press that pointed: the box keeps focus, Glide sees nothing.
    const eat = (e: Event) => {
      if (swallow) (e.preventDefault(), e.stopPropagation());
    };
    b.addEventListener("pointerdown", down, true);
    for (const k of ["mousedown", "mouseup", "click", "dblclick"]) b.addEventListener(k, eat, true);
    return () => {
      b.removeEventListener("pointerdown", down, true);
      for (const k of ["mousedown", "mouseup", "click", "dblclick"]) b.removeEventListener(k, eat, true);
    };
  }, [o.box]);

  const regions = useMemo<Highlight[]>(() => {
    if (!shown) return [];
    return colorRefs(refsIn(shown.text)).map(({ ref, color }) => ({
      color: `${color}24`, // the fill; the outline is drawn opaque
      range: { x: ref.rect.col, y: ref.rect.row, width: ref.rect.cols, height: ref.rect.rows },
      style: shown.pointed && ref.start === shown.pointed.start ? "dashed" : "solid",
    }));
  }, [shown]);

  return { pointing, isOutsideClick: (e) => at(e) === null, regions };
}

/**
 * Make a text box one that can point, while `active` (it has focus, or it's the cell editor).
 * Returns what to call as it's typed in.
 */
export function usePointTarget(o: { input: RefObject<Box | null>; active: boolean; text: string; set(text: string): void; pointing?: Pointing }): (text: string) => void {
  const fromContext = useContext(PointingContext);
  const pointing = o.pointing ?? fromContext; // the view's own box, outside the provider
  const latest = useRef(o);
  latest.current = o;
  useEffect(() => {
    const el = o.input.current;
    if (!pointing || !o.active || !el) return;
    return pointing.attach({
      el,
      text: () => latest.current.text,
      set(text, caret) {
        latest.current.set(text);
        requestAnimationFrame(() => el.setSelectionRange(caret, caret));
      },
    });
  }, [pointing, o.active]);
  return (text) => pointing?.typed(text);
}

/** A formula's text, its references in their outline colors. */
function colorize(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const { ref, color } of colorRefs(refsIn(text))) {
    if (ref.start > at) out.push(text.slice(at, ref.start));
    out.push(<span key={ref.start} style={{ color }}>{text.slice(ref.start, ref.end)}</span>);
    at = ref.end;
  }
  out.push(text.slice(at) + " "); // a last empty line still takes its height
  return out;
}

const COPIED = [
  "font", "letterSpacing", "lineHeight", "textAlign", "boxSizing", "textIndent",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
] as const;

/**
 * Colored text for a formula's box: laid over it, letter for letter, while the box's own text
 * is transparent (the class `formula-colored`), so its caret and selection still show. Put it
 * beside the box, in a parent that is `position: relative`. Draws nothing for other text.
 */
export function FormulaMirror(p: { input: RefObject<Box | null>; text: string }): ReactNode {
  const mirror = useRef<HTMLDivElement>(null);
  const on = p.text.startsWith("=");
  const parts = useMemo(() => (on ? colorize(p.text) : null), [p.text, on]);
  useLayoutEffect(() => {
    const el = p.input.current;
    const m = mirror.current;
    if (!el) return;
    el.classList.toggle("formula-colored", on);
    if (!m) return;
    const cs = getComputedStyle(el);
    for (const k of COPIED) m.style[k] = cs[k];
    m.style.whiteSpace = el instanceof HTMLTextAreaElement ? "pre-wrap" : "pre";
    const sync = () => ((m.scrollLeft = el.scrollLeft), (m.scrollTop = el.scrollTop));
    // The box's size can change after this (the cell editor sizes itself to its text, later).
    const place = () => {
      Object.assign(m.style, { left: `${el.offsetLeft}px`, top: `${el.offsetTop}px`, width: `${el.offsetWidth}px`, height: `${el.offsetHeight}px` });
      sync();
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    el.addEventListener("scroll", sync);
    document.addEventListener("selectionchange", sync); // the caret moving scrolls an input
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", sync);
      document.removeEventListener("selectionchange", sync);
    };
  });
  useEffect(() => () => p.input.current?.classList.remove("formula-colored"), []);
  return on ? (
    <div ref={mirror} className="formula-mirror" aria-hidden>
      {parts}
    </div>
  ) : null;
}

let measure: CanvasRenderingContext2D | null = null;

/** How wide text is drawn in a font, its longest line. */
export function textWidth(text: string, font: string): number {
  const g = (measure ??= document.createElement("canvas").getContext("2d")!);
  g.font = font;
  return Math.max(...text.split("\n").map((l) => g.measureText(l).width));
}
