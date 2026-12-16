// Formula text -> raw AST. References here are still positional (A1);
// bind.ts turns them into stable row/column IDs.

export type ErrorCode =
  | "#NULL!"
  | "#DIV/0!"
  | "#VALUE!"
  | "#REF!"
  | "#NAME?"
  | "#NUM!"
  | "#N/A"
  | "#CYCLE!"
  | "#REACH!"
  | "#SPILL!"
  | "#CALC!"
  | "#ERROR!";

export const ERROR_CODES: readonly ErrorCode[] = [
  "#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#CYCLE!", "#REACH!", "#SPILL!", "#CALC!", "#ERROR!",
];

/** A sheet as written in the formula: bare `Weapon` or qualified `root/Weapon`. */
export interface SheetText {
  pack: string | null;
  sheet: string;
}

/** One end of a reference. `row`/`col` are 1-based positions; null means "whole column/row". */
export interface A1Point {
  row: number | null;
  col: number | null;
  rowAbs: boolean;
  colAbs: boolean;
}

export type BinOp = "+" | "-" | "*" | "/" | "^" | "&" | "=" | "<>" | "<" | ">" | "<=" | ">=";

export type RawExpr =
  | { k: "num"; v: number }
  /** A duration literal (`30s`, `1h 5m`), as written: Sapwood's own (time.ts). */
  | { k: "dur"; text: string }
  | { k: "str"; v: string }
  | { k: "bool"; v: boolean }
  | { k: "err"; v: ErrorCode }
  /** `spill`: `A1#`, the whole array a formula at A1 spills (engine.ts). */
  | { k: "ref"; sheet: SheetText | null; a: A1Point; spill?: true }
  | { k: "range"; sheet: SheetText | null; a: A1Point; b: A1Point }
  | { k: "name"; name: string }
  /** An array constant, `{1,2;3,4}`: rows of literal values (numbers, text, TRUE/FALSE, errors). */
  | { k: "array"; rows: Literal[][] }
  /** An argument left out between commas, `PV(r, n, p, , 1)`: blank, or the default for some functions. */
  | { k: "omit" }
  /** A function call; with `fn` "", a value called (`LAMBDA(x, x+1)(5)`), the callee first in `args`. */
  | { k: "call"; fn: string; args: RawExpr[] }
  | { k: "bin"; op: BinOp; l: RawExpr; r: RawExpr }
  | { k: "neg"; e: RawExpr }
  | { k: "pct"; e: RawExpr }
  | { k: "field"; e: RawExpr; field: string };

/** A value written in an array constant. */
export type Literal = { k: "num"; v: number } | { k: "str"; v: string } | { k: "bool"; v: boolean } | { k: "err"; v: ErrorCode };

export class FormulaSyntaxError extends Error {
  override name = "FormulaSyntaxError";
  readonly pos: number;
  constructor(message: string, pos: number) {
    super(`${message} (at ${pos})`);
    this.pos = pos;
  }
}

// ---------------------------------------------------------------- lexer

type Tok =
  | { t: "num"; v: number; p: number }
  | { t: "dur"; text: string; p: number }
  | { t: "str"; v: string; p: number }
  | { t: "sheet"; v: string; p: number } // 'quoted name' (only valid before `!`)
  | { t: "ident"; v: string; p: number }
  | { t: "err"; v: ErrorCode; p: number }
  | { t: "op"; v: string; p: number }
  | { t: "eof"; p: number };

/** One piece of a duration literal: a number with its unit attached (`30s`, `1.5h`). */
const DUR_PIECE = /(?:\d+(?:\.\d+)?|\.\d+)(?:ms|w|d|h|m|s)(?![A-Za-z_])/iy;

const OPS = ["<=", ">=", "<>", "+", "-", "*", "/", "^", "&", "=", "<", ">", "%", "(", ")", ",", ":", "!", ".", "{", "}", ";"];

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      i++;
      continue;
    }
    const p = i;
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      // A duration: numbers with units right after them, `30s`, `1h5m`, `1h 5m 30s`.
      let j = i;
      DUR_PIECE.lastIndex = j;
      if (DUR_PIECE.test(src)) {
        j = DUR_PIECE.lastIndex;
        for (;;) {
          let k = j;
          while (src[k] === " ") k++;
          DUR_PIECE.lastIndex = k;
          if (!DUR_PIECE.test(src)) break;
          j = DUR_PIECE.lastIndex;
        }
        out.push({ t: "dur", text: src.slice(i, j), p });
        i = j;
        continue;
      }
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!;
      if (!Number.isFinite(Number(m[0]))) throw new FormulaSyntaxError("Number too large", p);
      out.push({ t: "num", v: Number(m[0]), p });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let s = "";
      i++;
      for (;;) {
        if (i >= src.length) throw new FormulaSyntaxError("Unterminated string", p);
        const d = src[i]!;
        if (d === c) {
          if (src[i + 1] === c) {
            s += c;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        s += d;
        i++;
      }
      out.push(c === '"' ? { t: "str", v: s, p } : { t: "sheet", v: s, p });
      continue;
    }
    if (c === "#" && out.at(-1)?.t === "ident" && /[0-9]/.test(src[i - 1] ?? "")) {
      out.push({ t: "op", v: "#", p }); // A1#: a spill
      i++;
      continue;
    }
    if (c === "#") {
      const code = ERROR_CODES.find((e) => src.startsWith(e, i));
      if (!code) throw new FormulaSyntaxError("Unknown error literal", p);
      out.push({ t: "err", v: code, p });
      i += code.length;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      // A function's name may have dots (STDEV.S, NORM.S.DIST): only right before a "(".
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z0-9]+)+(?=\s*\()/.exec(src.slice(i)) ?? /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ t: "ident", v: m[0], p });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new FormulaSyntaxError(`Unexpected character '${String.fromCodePoint(src.codePointAt(i)!)}'`, p);
    out.push({ t: "op", v: op, p });
    i += op.length;
  }
  out.push({ t: "eof", p: src.length });
  return out;
}

// ---------------------------------------------------------------- A1 helpers

export function colToNumber(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

export function numberToCol(n: number): string {
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

const CELL_RE = /^(\$?)([A-Za-z]{1,3})(\$?)([0-9]+)$/;
const COL_RE = /^(\$?)([A-Za-z]{1,3})$/;
const MAX_COL = 16384; // XFD, as in Excel
/** Well past any sheet: naming a row past a sheet's end adds the rows up to it. */
const MAX_ROW = 10_000_000;
/** Deeper than anyone writes (Excel stops at 64), and within the call stack. */
const MAX_NEST = 250;

function asCell(id: string): A1Point | null {
  const m = CELL_RE.exec(id);
  if (!m) return null;
  const col = colToNumber(m[2]!);
  const row = Number(m[4]);
  if (col > MAX_COL || row < 1 || row > MAX_ROW) return null;
  return { col, row, colAbs: m[1] === "$", rowAbs: m[3] === "$" };
}

function asCol(id: string): A1Point | null {
  const m = COL_RE.exec(id);
  if (!m) return null;
  const col = colToNumber(m[2]!);
  if (col > MAX_COL) return null;
  return { col, row: null, colAbs: m[1] === "$", rowAbs: false };
}

// ---------------------------------------------------------------- parser

export interface ParseOptions {
  /**
   * "cell": A1 references are recognised (normal sheet formulas).
   * "rule": no grid context, so every identifier is a name (`cooldown`, `hp1`).
   */
  mode?: "cell" | "rule";
}

/** Parse formula text. A leading `=` is optional. */
export function parseFormula(src: string, opts: ParseOptions = {}): RawExpr {
  const text = src.startsWith("=") ? src.slice(1) : src;
  const offset = src.length - text.length;
  const toks = lex(text);
  const rule = opts.mode === "rule";
  let i = 0;

  const peek = (): Tok => toks[i]!;
  const next = (): Tok => toks[i++]!;
  const isOp = (v: string, tok: Tok = peek()): boolean => tok.t === "op" && tok.v === v;
  const fail = (msg: string, tok: Tok = peek()): never => {
    throw new FormulaSyntaxError(msg, tok.p + offset);
  };
  const expectOp = (v: string): void => {
    if (!isOp(v)) fail(`Expected '${v}'`);
    i++;
  };

  // Excel precedence, loosest first. Unary minus binds tighter than ^ (-2^2 = 4).
  const levels: BinOp[][] = [["=", "<>", "<", ">", "<=", ">="], ["&"], ["+", "-"], ["*", "/"], ["^"]];

  let nest = 0;
  const deeper = (): void => {
    if (++nest > MAX_NEST) fail("Nested too deeply");
  };

  function binary(level: number): RawExpr {
    if (level === levels.length) return unary();
    if (level === 0) deeper();
    let l = binary(level + 1);
    for (;;) {
      const tok = peek();
      if (tok.t !== "op" || !(levels[level] as string[]).includes(tok.v)) {
        if (level === 0) nest--;
        return l;
      }
      i++;
      const r = binary(level + 1);
      l = { k: "bin", op: tok.v as BinOp, l, r };
    }
  }

  function unary(): RawExpr {
    const minus = isOp("-");
    if (!minus && !isOp("+")) return postfix();
    i++;
    deeper();
    const e = unary();
    nest--;
    return minus ? { k: "neg", e } : e;
  }

  function postfix(): RawExpr {
    let e = primary();
    for (;;) {
      if (isOp("%")) {
        i++;
        e = { k: "pct", e };
      } else if (isOp(".")) {
        i++;
        const f = next();
        if (f.t !== "ident") fail("Expected field name after '.'", f);
        e = { k: "field", e, field: (f as { v: string }).v };
      } else return e;
    }
  }

  /** Parse what follows an optional `Sheet!` prefix: a cell, a cell range, or a column range. */
  function reference(sheet: SheetText | null): RawExpr {
    const tok = next();
    if (tok.t !== "ident" && tok.t !== "num") fail("Expected a cell reference", tok);
    const text = tok.t === "ident" ? tok.v : String((tok as { v: number }).v);
    const a = asCell(text) ?? asCol(text) ?? asRowOnly(tok, true);
    if (!a) return fail(`'${text}' is not a cell reference`, tok);
    if (isOp(":")) {
      i++;
      const t2 = next();
      const text2 = t2.t === "ident" ? t2.v : t2.t === "num" ? String(t2.v) : "";
      const b = asCell(text2) ?? asCol(text2) ?? asRowOnly(t2, false);
      if (!b) return fail("Expected the end of a range", t2);
      if ((a.row === null) !== (b.row === null) || (a.col === null) !== (b.col === null)) {
        fail("Mismatched range ends", t2);
      }
      return { k: "range", sheet, a, b };
    }
    if (a.row === null || a.col === null) fail("Whole-column and whole-row references need a range (A:A, 3:3)", tok);
    if (isOp("#")) {
      i++;
      return { k: "ref", sheet, a, spill: true };
    }
    return { k: "ref", sheet, a };
  }

  /** `(a, , b)`: a call's arguments, any left out between commas. */
  function callArgs(): RawExpr[] {
    i++; // (
    const args: RawExpr[] = [];
    if (!isOp(")")) {
      for (;;) {
        args.push(isOp(",") || isOp(")") ? { k: "omit" } : binary(0));
        if (isOp(",")) {
          i++;
          continue;
        }
        break;
      }
    }
    expectOp(")");
    return args;
  }

  /** `LAMBDA(x, x+1)(5)`: a value called with arguments, as a call with no name and the callee first. */
  function invoked(e: RawExpr): RawExpr {
    for (let n = 1; isOp("("); n++) {
      if (n > MAX_NEST) fail("Nested too deeply");
      e = { k: "call", fn: "", args: [e, ...callArgs()] };
    }
    return e;
  }

  /** `{1, 2; "a", TRUE}`: commas between columns, semicolons between rows, every row as long. */
  function arrayConstant(): RawExpr {
    i++; // {
    const rows: Literal[][] = [[]];
    for (;;) {
      rows.at(-1)!.push(literal());
      if (isOp(",")) i++;
      else if (isOp(";")) {
        i++;
        rows.push([]);
      } else break;
    }
    expectOp("}");
    if (rows.some((r) => r.length !== rows[0]!.length)) fail("Every row of an array constant needs as many values");
    return { k: "array", rows };
  }

  function literal(): Literal {
    const tok = peek();
    let sign = 1;
    if (tok.t === "op" && (tok.v === "-" || tok.v === "+")) {
      sign = tok.v === "-" ? -1 : 1;
      i++;
      const n = peek();
      if (n.t !== "num") return fail("Expected a number after the sign");
    }
    const t = peek();
    i++;
    if (t.t === "num") return { k: "num", v: sign * t.v };
    if (sign === 1 && t.t === "str") return { k: "str", v: t.v };
    if (sign === 1 && t.t === "err") return { k: "err", v: t.v };
    if (sign === 1 && t.t === "ident" && /^(TRUE|FALSE)$/i.test(t.v)) return { k: "bool", v: t.v.toUpperCase() === "TRUE" };
    i--;
    return fail("An array constant holds numbers, text, TRUE, FALSE and errors");
  }

  function asRowOnly(tok: Tok, start: boolean): A1Point | null {
    // `3:5` whole-row range; the number token has been consumed already.
    if (tok.t !== "num" || !Number.isInteger(tok.v) || tok.v < 1 || tok.v > MAX_ROW || (start && !isOp(":"))) return null;
    return { row: tok.v, col: null, rowAbs: false, colAbs: false };
  }

  function primary(): RawExpr {
    const tok = peek();
    switch (tok.t) {
      case "num":
        if (!rule && isOp(":", toks[i + 1])) return reference(null); // 3:5
        i++;
        return { k: "num", v: tok.v };
      case "dur":
        i++;
        return { k: "dur", text: tok.text };
      case "str":
        i++;
        return { k: "str", v: tok.v };
      case "err":
        i++;
        return { k: "err", v: tok.v };
      case "sheet": {
        i++;
        expectOp("!");
        return reference(splitSheet(tok.v));
      }
      case "ident": {
        const nt = toks[i + 1]!;
        if (isOp("(", nt)) {
          i++;
          return invoked({ k: "call", fn: tok.v.toUpperCase(), args: callArgs() });
        }
        if (!rule && isOp("!", nt)) {
          i += 2;
          return reference({ pack: null, sheet: tok.v });
        }
        const upper = tok.v.toUpperCase();
        if (upper === "TRUE" || upper === "FALSE") {
          i++;
          return { k: "bool", v: upper === "TRUE" };
        }
        if (!rule && (asCell(tok.v) || (asCol(tok.v) && isOp(":", nt)))) return reference(null);
        i++;
        return { k: "name", name: tok.v };
      }
      case "op":
        if (tok.v === "(") {
          i++;
          const e = binary(0);
          expectOp(")");
          return invoked(e);
        }
        if (tok.v === "{") return arrayConstant();
        return fail(`Unexpected '${tok.v}'`);
      case "eof":
        return fail("Unexpected end of formula");
    }
  }

  const e = binary(0);
  if (peek().t !== "eof") fail("Unexpected trailing input");
  return e;
}

function splitSheet(s: string): SheetText {
  const slash = s.lastIndexOf("/");
  return slash < 0 ? { pack: null, sheet: s } : { pack: s.slice(0, slash), sheet: s.slice(slash + 1) };
}
