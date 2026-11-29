// A report: our formula functions against IronCalc's (oracle.ts), and where they differ.
//
//   node packages/core/bench/library.oracle.ts [calls per function] [function...]
//
// POOL=num for numbers only (the arithmetic); else ranges, text and TRUE/FALSE too (the
// edges). SHOW=n for more examples. A function that's wrong for valid input is one to fix in
// library.ts or stats.ts, or to hold back (library.ts, NOT_YET).

import { createRequire } from "node:module";
import { disputed, KINDS, runOracle, type Kind } from "../src/formula/oracle.ts";

const { Model } = createRequire(import.meta.url)("@ironcalc/nodejs") as typeof import("@ironcalc/nodejs");

const per = Number(process.argv[2] ?? 60);
const only = process.argv.slice(3).map((s) => s.toUpperCase());
const SHOW = Number(process.env.SHOW ?? 2);

const results = runOracle({ per, pool: (["num", "date", "complex", "fin", "omit", "text", "lambda"].includes(process.env.POOL ?? "") ? process.env.POOL : "any") as "any", only, Model });
const verdict = { good: [] as string[], precision: [] as string[], lenient: [] as string[], bad: [] as string[] };
for (const [fn, calls] of [...results].sort()) {
  const by = (k: Kind) => calls.filter((c) => c.kind === k && !(k === "wrong" || k === "strict" ? disputed(c) : false));
  const n = Object.fromEntries(KINDS.map((k) => [k, by(k)])) as Record<Kind, typeof calls>;
  if (n.wrong.length || n.strict.length) verdict.bad.push(fn);
  else if (n.lenient.length) verdict.lenient.push(fn);
  else if (n.precision.length) verdict.precision.push(fn);
  else verdict.good.push(fn);
  const off = KINDS.filter((k) => n[k].length);
  if (off.length === 0) continue;
  console.log(`${fn}: ${calls.length - off.reduce((a, k) => a + n[k].length, 0)}/${calls.length} same; ${off.map((k) => `${k} ${n[k].length}`).join(", ")}`);
  for (const k of KINDS) for (const c of n[k].slice(0, SHOW)) console.log(`    ${k}: ${c.f}  ours ${c.ours}  IronCalc ${c.theirs}`);
}
console.log(`\nGood (${verdict.good.length}): ${verdict.good.join(" ")}`);
console.log(`\nGood but for precision (${verdict.precision.length}): ${verdict.precision.join(" ")}`);
console.log(`\nGood but lenient: a value for some input IronCalc rejects (${verdict.lenient.length}): ${verdict.lenient.join(" ")}`);
console.log(`\nWrong answers or errors on valid input (${verdict.bad.length}): ${verdict.bad.join(" ")}`);
