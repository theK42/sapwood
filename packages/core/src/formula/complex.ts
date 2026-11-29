// Excel's complex-number functions (IMSUM, IMSIN, COMPLEX, ...). A complex number is text,
// "3-4i" or "2.5j"; a plain number is a real one. Written here because formula.js's write
// "1-1i" for "1-i", keep 16 digits where Excel shows 15, and get some results wrong.

import type { Expr } from "./bind.ts";
import { type FError, type Scalar, type Value, err, isArray, isErr, scalar, toNumber, toText } from "./values.ts";

type Ctx = { eval(e: Expr): Value };
type Fn = (args: Expr[], ctx: Ctx) => Value;

interface C {
  re: number;
  im: number;
  /** "i" or "j", as written; null for a number with no imaginary part written. */
  unit: "i" | "j" | null;
}

const NUM = err("#NUM!");
const VALUE = err("#VALUE!");

const NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const FORMS: [RegExp, (m: RegExpExecArray) => [number, number, string | undefined]][] = [
  // a, a+bi, a-i, bi, -i
  [new RegExp(`^([+-]?${NUMBER})$`), (m) => [Number(m[1]), 0, undefined]],
  [new RegExp(`^([+-]?${NUMBER})([+-])(${NUMBER})?([ij])$`), (m) => [Number(m[1]), (m[2] === "-" ? -1 : 1) * (m[3] === undefined ? 1 : Number(m[3])), m[4]]],
  [new RegExp(`^([+-]?)(${NUMBER})?([ij])$`), (m) => [0, (m[1] === "-" ? -1 : 1) * (m[2] === undefined ? 1 : Number(m[2])), m[3]]],
];

/** A complex number from a value: text as Excel writes them, or a number; null if neither. */
function parse(v: Scalar): C | FError {
  if (isErr(v)) return v;
  if (v === null) return { re: 0, im: 0, unit: null };
  if (typeof v === "number") return { re: v, im: 0, unit: null };
  if (typeof v === "boolean") return VALUE;
  const t = v.trim();
  if (t === "") return { re: 0, im: 0, unit: null };
  for (const [re, f] of FORMS) {
    const m = re.exec(t);
    if (m) {
      const [a, b, u] = f(m);
      return { re: a, im: b, unit: (u as "i" | "j" | undefined) ?? null };
    }
  }
  return NUM;
}

/** Each argument as a complex number; ranges give every non-blank cell. Mixed i and j is #VALUE!. */
function many(args: Expr[], ctx: Ctx, ranges: boolean): C[] | FError {
  const out: C[] = [];
  for (const a of args) {
    const v = ctx.eval(a);
    const cells = isArray(v) ? (ranges ? v.rows.flat().filter((x) => x !== null) : [scalar(v)]) : [scalar(v)];
    for (const x of cells) {
      const c = parse(x);
      if (isErr(c)) return c;
      out.push(c);
    }
  }
  const units = new Set(out.map((c) => c.unit).filter((u) => u !== null));
  return units.size > 1 ? VALUE : out;
}

const unitOf = (cs: C[]): "i" | "j" => cs.find((c) => c.unit !== null)?.unit ?? "i";

/** A number as Excel writes it inside a complex number: 15 significant digits, as it turns numbers into text (1E-44). */
function fmt(x: number): string {
  if (x === 0) return "0";
  return String(Number(x.toPrecision(15))).toUpperCase();
}

/** A complex result as Excel writes it: "3-4i", "i", "-2.5i", "7", "0". */
function text(re: number, im: number, unit: "i" | "j"): Value {
  if (!Number.isFinite(re) || !Number.isFinite(im)) return NUM;
  const r = Number(re.toPrecision(15));
  const i = Number(im.toPrecision(15));
  if (i === 0) return fmt(r);
  const mag = Math.abs(i) === 1 ? "" : fmt(Math.abs(i));
  if (r === 0) return `${i < 0 ? "-" : ""}${mag}${unit}`;
  return `${fmt(r)}${i < 0 ? "-" : "+"}${mag}${unit}`;
}

type Z = [number, number];
const mul = ([a, b]: Z, [c, d]: Z): Z => [a * c - b * d, a * d + b * c];
const div = ([a, b]: Z, [c, d]: Z): Z | null => {
  const den = c * c + d * d;
  return den === 0 ? null : [(a * c + b * d) / den, (b * c - a * d) / den];
};
const sin = ([a, b]: Z): Z => [Math.sin(a) * Math.cosh(b), Math.cos(a) * Math.sinh(b)];
const cos = ([a, b]: Z): Z => [Math.cos(a) * Math.cosh(b), -Math.sin(a) * Math.sinh(b)];
const sinh = ([a, b]: Z): Z => [Math.sinh(a) * Math.cos(b), Math.cosh(a) * Math.sin(b)];
const cosh = ([a, b]: Z): Z => [Math.cosh(a) * Math.cos(b), Math.sinh(a) * Math.sin(b)];
const ln = ([a, b]: Z): Z | null => (a === 0 && b === 0 ? null : [Math.log(Math.hypot(a, b)), Math.atan2(b, a)]);
const pow = ([a, b]: Z, n: number): Z | null => {
  if (a === 0 && b === 0) return n > 0 ? [0, 0] : null;
  const r = Math.hypot(a, b) ** n;
  const t = Math.atan2(b, a) * n;
  return [r * Math.cos(t), r * Math.sin(t)];
};

/** A function of one complex number, giving one. */
function unary(f: (z: Z) => Z | null): Fn {
  return (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const cs = many(args, ctx, false);
    if (isErr(cs)) return cs;
    const c = cs[0]!;
    const r = f([c.re, c.im]);
    return r ? text(r[0], r[1], unitOf(cs)) : NUM;
  };
}

/** A function of one complex number, giving a real one. */
function real(f: (c: C) => number | FError): Fn {
  return (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const cs = many(args, ctx, false);
    if (isErr(cs)) return cs;
    const r = f(cs[0]!);
    return isErr(r) || Number.isFinite(r) ? r : NUM;
  };
}

const recip = (f: (z: Z) => Z) => (z: Z): Z | null => div([1, 0], f(z));

export const COMPLEX: Record<string, Fn> = {
  COMPLEX: (args, ctx) => {
    if (args.length < 2 || args.length > 3) return VALUE;
    const re = toNumber(ctx.eval(args[0]!));
    const im = toNumber(ctx.eval(args[1]!));
    if (isErr(re)) return re;
    if (isErr(im)) return im;
    let unit: "i" | "j" = "i";
    if (args[2]) {
      const u = toText(ctx.eval(args[2]));
      if (isErr(u)) return u;
      if (u !== "i" && u !== "j" && u !== "") return VALUE;
      if (u === "j") unit = "j";
    }
    return text(re, im, unit);
  },
  IMREAL: real((c) => c.re),
  IMAGINARY: real((c) => c.im),
  IMABS: real((c) => Math.hypot(c.re, c.im)),
  IMARGUMENT: real((c) => (c.re === 0 && c.im === 0 ? err("#DIV/0!") : Math.atan2(c.im, c.re))),
  IMCONJUGATE: unary(([a, b]) => [a, -b]),
  IMEXP: unary(([a, b]) => [Math.exp(a) * Math.cos(b), Math.exp(a) * Math.sin(b)]),
  IMLN: unary(ln),
  // The real part straight from log10 and log2 of the modulus: ln(100) / ln(2) is a unit off in the 15th digit.
  IMLOG10: unary((z) => {
    const l = ln(z);
    return l && [Math.log10(Math.hypot(z[0], z[1])), l[1] / Math.LN10];
  }),
  IMLOG2: unary((z) => {
    const l = ln(z);
    return l && [Math.log2(Math.hypot(z[0], z[1])), l[1] / Math.LN2];
  }),
  IMSQRT: unary((z) => pow(z, 0.5)),
  IMSIN: unary(sin),
  IMCOS: unary(cos),
  IMTAN: unary((z) => div(sin(z), cos(z))),
  IMCOT: unary((z) => div(cos(z), sin(z))),
  IMSEC: unary(recip(cos)),
  IMCSC: unary(recip(sin)),
  IMSINH: unary(sinh),
  IMCOSH: unary(cosh),
  IMSECH: unary(recip(cosh)),
  IMCSCH: unary(recip(sinh)),
  IMPOWER: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const cs = many(args.slice(0, 1), ctx, false);
    const n = toNumber(ctx.eval(args[1]!));
    if (isErr(cs)) return cs;
    if (isErr(n)) return n;
    const r = pow([cs[0]!.re, cs[0]!.im], n);
    return r ? text(r[0], r[1], unitOf(cs)) : NUM;
  },
  IMDIV: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const cs = many(args, ctx, false);
    if (isErr(cs)) return cs;
    const r = div([cs[0]!.re, cs[0]!.im], [cs[1]!.re, cs[1]!.im]);
    return r ? text(r[0], r[1], unitOf(cs)) : NUM;
  },
  IMSUB: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const cs = many(args, ctx, false);
    if (isErr(cs)) return cs;
    return text(cs[0]!.re - cs[1]!.re, cs[0]!.im - cs[1]!.im, unitOf(cs));
  },
  IMSUM: (args, ctx) => {
    if (args.length === 0) return VALUE;
    const cs = many(args, ctx, true);
    if (isErr(cs)) return cs;
    return text(cs.reduce((s, c) => s + c.re, 0), cs.reduce((s, c) => s + c.im, 0), unitOf(cs));
  },
  IMPRODUCT: (args, ctx) => {
    if (args.length === 0) return VALUE;
    const cs = many(args, ctx, true);
    if (isErr(cs)) return cs;
    const p = cs.reduce<Z>((z, c) => mul(z, [c.re, c.im]), [1, 0]);
    return text(p[0], p[1], unitOf(cs));
  },
};
