// Excel's mathematical and engineering functions: trigonometry, rounding to multiples, whole
// numbers, sums of squares, bits, number bases and Roman numerals.

import { type Ctx, type Fn, allNumbers, fn, ofList, optional, result } from "./args.ts";
import { convert } from "./convert.ts";
import { type Expr, given } from "./bind.ts";
import { gammafn } from "./precise.ts";
import { type FError, type Value, err, isErr, scalar, toNumber, toText } from "./values.ts";

const NUM = err("#NUM!");
const VALUE = err("#VALUE!");
const DIV0 = err("#DIV/0!");

const one = (f: (x: number) => number): Fn => fn(1, 1, ([x]) => result(f(x!)));
/** One over a function that is 0 at 0. */
const over = (f: (x: number) => number): Fn => fn(1, 1, ([x]) => (x === 0 ? DIV0 : result(1 / f(x!))));
/** 15 digits, as Excel keeps: 7 * 0.2 is 1.4, not 1.4000000000000001. */
const tidy = (x: number): number => Number(x.toPrecision(15));

/** CEILING.MATH, FLOOR.MATH and the rest(x, [step], [mode]): to a multiple of step, up or down; with a mode, below 0 the other way. */
const toMultiple = (up: boolean, max: number): Fn => (args, ctx) => {
  if (args.length < 1 || args.length > max) return VALUE;
  const x = toNumber(ctx.eval(args[0]!));
  const step = optional(args, ctx, 1, 1);
  const mode = optional(args, ctx, 2, 0);
  if (isErr(x)) return x;
  if (isErr(step)) return step;
  if (isErr(mode)) return mode;
  if (x === 0 || step === 0) return 0;
  const n = x / Math.abs(step);
  return result(tidy((up !== (mode !== 0 && x < 0) ? Math.ceil(n) : Math.floor(n)) * Math.abs(step)));
};

/** Whole numbers from 0 up of a list, or #NUM!. */
const wholes = (f: (ns: number[]) => number): Fn => ofList((xs) => {
  const ns = xs.map(Math.trunc);
  return ns.some((n) => n < 0 || n >= 2 ** 53) ? NUM : result(f(ns));
});
const gcd = (a: number, b: number): number => {
  while (b) [a, b] = [b, a % b];
  return a;
};

/** Two whole numbers below 2^48, as bits. */
const bits = (f: (a: bigint, b: bigint) => bigint): Fn => fn(2, 2, ([a, b]) => (whole48(a!) && whole48(b!) ? Number(f(BigInt(a!), BigInt(b!))) : NUM));
const whole48 = (x: number): boolean => Number.isInteger(x) && x >= 0 && x < 2 ** 48;
/** A number's bits moved left (right, if negative). */
const shift = (way: 1 | -1): Fn => fn(2, 2, ([x, by]) => {
  const n = Math.trunc(by!) * way;
  if (!whole48(x!) || Math.abs(n) > 53) return NUM;
  const r = n < 0 ? Math.floor(x! / 2 ** -n) : x! * 2 ** n;
  return r < 2 ** 48 ? r : NUM;
});

// ---------------------------------------------------------------- number bases

/** A base's digits in text, 10 at most: how many bits a negative number (two's complement) has. */
const BITS = { 2: 10, 8: 30, 16: 40 } as const;
type Base = keyof typeof BITS;

/** The number a text of up to 10 digits in a base is: negative when its first bit is set. */
function fromBase(e: Expr, ctx: Ctx, base: Base): number | FError {
  const v = scalar(ctx.eval(e));
  const t = v === null ? "0" : toText(v);
  if (isErr(t)) return t;
  if (t.length === 0 || t.length > 10) return NUM;
  const n = digits(t, base);
  return n === null ? NUM : n >= 2 ** (BITS[base] - 1) ? n - 2 ** BITS[base] : n;
}
/** A number in a base, with zeros before it to fill `places`; a negative one in all 10 digits. */
function toBase(n: number, base: Base, args: Expr[], ctx: Ctx): Value {
  const places = args[1] ? toNumber(ctx.eval(args[1])) : null;
  if (isErr(places)) return places;
  const half = 2 ** (BITS[base] - 1);
  if (n < -half || n >= half || (places !== null && (places < 1 || places > 10))) return NUM;
  const t = (n < 0 ? n + 2 * half : n).toString(base).toUpperCase();
  if (n < 0 || places === null) return t;
  return t.length > Math.trunc(places) ? NUM : t.padStart(Math.trunc(places), "0");
}
/** The number some text is in a base up to 36; null if it isn't one. */
function digits(t: string, base: number): number | null {
  let n = 0;
  for (const c of t.toUpperCase()) {
    const d = c >= "0" && c <= "9" ? c.charCodeAt(0) - 48 : c >= "A" && c <= "Z" ? c.charCodeAt(0) - 55 : 36;
    if (d >= base) return null;
    n = n * base + d;
  }
  return n;
}
const rebase = (from: Base, to: Base): Fn => (args, ctx) => {
  if (args.length < 1 || args.length > 2) return VALUE;
  const n = fromBase(args[0]!, ctx, from);
  return isErr(n) ? n : toBase(n, to, args, ctx);
};
const toDecimal = (from: Base): Fn => (args, ctx) => (args.length === 1 ? fromBase(args[0]!, ctx, from) : VALUE);
const fromDecimal = (to: Base): Fn => (args, ctx) => {
  if (args.length < 1 || args.length > 2) return VALUE;
  const n = toNumber(ctx.eval(args[0]!));
  return isErr(n) ? n : toBase(Math.trunc(n), to, args, ctx);
};

// ---------------------------------------------------------------- Roman numerals

const ROMAN = [["M", 1000], ["D", 500], ["C", 100], ["L", 50], ["X", 10], ["V", 5], ["I", 1]] as const;
/** A number from 0 to 3999 in Roman numerals: the classic form 0, to 4, which takes away as much as it can (499 is ID). */
function roman(n: number, form: number): string {
  let out = "";
  for (let at = 0; at < 7; at += 2) {
    const digit = Math.floor(n / ROMAN[at]![1]);
    if (digit % 5 === 4) {
      const from = digit === 4 ? at - 1 : at - 2;
      let less = at;
      for (let k = 0; k < form && less < 6 && ROMAN[from]![1] - ROMAN[less + 1]![1] <= n; k++) less++;
      out += ROMAN[less]![0] + ROMAN[from]![0];
      n -= ROMAN[from]![1] - ROMAN[less]![1];
    } else {
      out += (digit > 4 ? ROMAN[at - 1]![0] : "") + ROMAN[at]![0].repeat(digit % 5);
      n %= ROMAN[at]![1];
    }
  }
  return out;
}

export const MATHS: Record<string, Fn> = {
  PI: fn(0, 0, () => Math.PI),
  SIN: one(Math.sin), COS: one(Math.cos), TAN: one(Math.tan),
  ASIN: one(Math.asin), ACOS: one(Math.acos), ATAN: one(Math.atan),
  SINH: one(Math.sinh), COSH: one(Math.cosh),
  ASINH: one(Math.asinh), ACOSH: one(Math.acosh), ATANH: one(Math.atanh),
  ACOTH: one((x) => Math.atanh(1 / x)),
  FISHER: one(Math.atanh),
  SEC: one((x) => 1 / Math.cos(x)), SECH: one((x) => 1 / Math.cosh(x)),
  CSC: over(Math.sin), CSCH: over(Math.sinh), COT: over(Math.tan),
  DEGREES: one((x) => (x * 180) / Math.PI),
  RADIANS: one((x) => (x * Math.PI) / 180),
  SIGN: one((x) => Math.sign(x)),
  SQRTPI: one((x) => Math.sqrt(x * Math.PI)),
  LOG10: one((x) => (x <= 0 ? NaN : Math.log10(x))),
  /** LOG(x, [base]): exact for powers of 10 and 2, whose logarithms have their own functions. */
  LOG: fn(1, 2, ([x, base = 10]) => {
    if (x! <= 0 || base <= 0) return NUM;
    if (base === 1) return DIV0;
    return result(base === 10 ? Math.log10(x!) : base === 2 ? Math.log2(x!) : Math.log(x!) / Math.log(base));
  }),

  /** EVEN and ODD: away from 0. */
  EVEN: one((x) => Math.sign(x) * Math.ceil(Math.abs(x) / 2) * 2),
  ODD: one((x) => (x < 0 ? -1 : 1) * (Math.max(0, Math.ceil((Math.abs(x) - 1) / 2)) * 2 + 1)),
  MROUND: fn(2, 2, ([x, m]) => (x! * m! === 0 ? 0 : x! * m! < 0 ? NUM : result(tidy(Math.round(x! / m!) * m!)))),
  "CEILING.MATH": toMultiple(true, 3),
  "FLOOR.MATH": toMultiple(false, 3),
  "CEILING.PRECISE": toMultiple(true, 2),
  "ISO.CEILING": toMultiple(true, 2),
  "FLOOR.PRECISE": toMultiple(false, 2),
  QUOTIENT: fn(2, 2, ([a, b]) => (b === 0 ? DIV0 : result(Math.trunc(a! / b!)))),
  DELTA: fn(1, 2, ([a, b = 0]) => Number(a === b)),
  GESTEP: fn(1, 2, ([x, step = 0]) => Number(x! >= step)),

  FACT: one((x) => (Math.trunc(x) < 0 ? NaN : gammafn(Math.trunc(x) + 1))),
  /** FACTDOUBLE(n): n (n - 2) (n - 4) ... */
  FACTDOUBLE: fn(1, 1, ([x]) => {
    const n = Math.trunc(x!);
    if (n < -1 || n > 300) return NUM; // 301!! is past the largest number
    let r = 1;
    for (let i = n % 2 === 0 ? 2 : 1; i <= n; i += 2) r *= i;
    return result(r);
  }),
  PERMUTATIONA: fn(2, 2, ([n, k]) => (Math.trunc(n!) < 0 || Math.trunc(k!) < 0 ? NUM : result(Math.trunc(n!) ** Math.trunc(k!)))),
  GCD: wholes((ns) => ns.reduce(gcd, 0)),
  LCM: wholes((ns) => {
    const r = ns.reduce((a, b) => (a === 0 || b === 0 ? 0 : (a / gcd(a, b)) * b), 1);
    return r < 2 ** 53 ? r : NaN;
  }),
  SUMSQ: (args, ctx) => {
    const xs = allNumbers(args, ctx);
    return isErr(xs) ? xs : result(xs.reduce((s, x) => s + x * x, 0));
  },

  BITAND: bits((a, b) => a & b),
  BITOR: bits((a, b) => a | b),
  BITXOR: bits((a, b) => a ^ b),
  BITLSHIFT: shift(1),
  BITRSHIFT: shift(-1),

  BIN2DEC: toDecimal(2), OCT2DEC: toDecimal(8), HEX2DEC: toDecimal(16),
  DEC2BIN: fromDecimal(2), DEC2OCT: fromDecimal(8), DEC2HEX: fromDecimal(16),
  BIN2OCT: rebase(2, 8), BIN2HEX: rebase(2, 16),
  OCT2BIN: rebase(8, 2), OCT2HEX: rebase(8, 16),
  HEX2BIN: rebase(16, 2), HEX2OCT: rebase(16, 8),
  /** BASE(number, radix, [length]): in a base up to 36, with zeros before it up to a length. */
  BASE: fn(2, 3, (xs) => {
    const [n, radix, length = 0] = xs.map(Math.trunc);
    if (n! < 0 || n! >= 2 ** 53 || radix! < 2 || radix! > 36 || length < 0 || length > 255) return NUM;
    return n!.toString(radix).toUpperCase().padStart(length, "0");
  }),
  /** DECIMAL(text, radix): the number that text is in a base up to 36. */
  DECIMAL: (args, ctx) => {
    if (args.length !== 2) return VALUE;
    const t = toText(ctx.eval(args[0]!));
    const r = toNumber(ctx.eval(args[1]!));
    if (isErr(t)) return t;
    if (isErr(r)) return r;
    const radix = Math.trunc(r);
    if (t.length > 255) return VALUE;
    const n = radix < 2 || radix > 36 ? null : digits(t.trim(), radix);
    return n === null ? NUM : result(n);
  },

  /** ROMAN(number, [form]): form 0 (or TRUE) is the classic one, up to 4 (or FALSE), the shortest. */
  ROMAN: (args, ctx) => {
    if (args.length < 1 || args.length > 2) return VALUE;
    const n = toNumber(ctx.eval(args[0]!));
    const f = given(args[1]) ? scalar(ctx.eval(args[1])) : 0;
    const form = typeof f === "boolean" ? (f ? 0 : 4) : toNumber(f);
    if (isErr(n)) return n;
    if (isErr(form)) return form;
    const [k, how] = [Math.trunc(n), Math.trunc(form)];
    return n < 0 || k > 3999 || how < 0 || how > 4 ? VALUE : roman(k, how);
  },
  /** ARABIC(text): the number some Roman numerals are, each one before a larger taken away. */
  ARABIC: (args, ctx) => {
    if (args.length !== 1) return VALUE;
    const v = toText(ctx.eval(args[0]!));
    if (isErr(v)) return v;
    const t = v.trim().toUpperCase();
    const minus = t.startsWith("-");
    if (t === "-" || t.length > 255) return VALUE;
    let sum = 0;
    let last = 0;
    for (const c of [...t.slice(minus ? 1 : 0)].reverse()) {
      const x = ROMAN.find((r) => r[0] === c)?.[1];
      if (x === undefined) return VALUE;
      sum += x < last ? -x : x;
      last = Math.max(last, x);
    }
    return minus && sum !== 0 ? -sum : sum;
  },
  /** CONVERT(number, from_unit, to_unit). */
  CONVERT: (args, ctx) => {
    if (args.length !== 3) return VALUE;
    const x = toNumber(ctx.eval(args[0]!));
    const from = toText(ctx.eval(args[1]!));
    const to = toText(ctx.eval(args[2]!));
    if (isErr(x)) return x;
    if (isErr(from)) return from;
    if (isErr(to)) return to;
    const r = convert(x, from, to);
    return r === null ? err("#N/A") : result(r);
  },
};
