// How many arguments each library function takes, as IronCalc counts them: it answers
// #ERROR! to a call with the wrong number. Prints the table for library-arity.ts.
//
//   node packages/core/bench/library.arity.ts

import { createRequire } from "node:module";
import { LIBRARY } from "../src/formula/functions.ts";

const require = createRequire(import.meta.url);
const { Model } = require("@ironcalc/nodejs") as typeof import("@ironcalc/nodejs");

const MAX = 9;
const names = Object.keys(LIBRARY).sort();
const m = new Model("arity", "en", "UTC", "en");
names.forEach((fn, i) => {
  for (let n = 0; n <= MAX; n++) m.setUserInput(0, i + 1, n + 1, `=${fn}(${Array(n).fill("1").join(",")})`);
});
m.evaluate();
const out: string[] = [];
const unknown: string[] = [];
names.forEach((fn, i) => {
  const ok: number[] = [];
  let name = false;
  for (let n = 0; n <= MAX; n++) {
    const t = m.getCellType(0, i + 1, n + 1);
    const v = String(m.getCellValue(0, i + 1, n + 1));
    if (t === 16 && v === "#NAME?") name = true;
    if (!(t === 16 && v === "#ERROR!")) ok.push(n);
  }
  if (name) return void unknown.push(fn);
  if (ok.length === 0) return void out.push(`  // ${fn}: no count works in IronCalc`);
  const min = ok[0]!;
  const max = ok.at(-1)! === MAX ? 255 : ok.at(-1)!;
  out.push(`  "${fn}": [${min}, ${max}],`);
});
console.log(out.join("\n"));
console.error(`Not in IronCalc: ${unknown.join(" ")}`);
