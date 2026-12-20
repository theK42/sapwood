// Rust's side, through the Node binding, then as WebAssembly: the same answers, and how fast.
//   node compare.ts <dir> <rows> [apart | wasm]
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { QUERIES } from "./queries.ts";

const [dir, rows, how = ""] = process.argv.slice(2) as [string, string, string?];
const file = `${dir}/doc-${rows}.jsonl`;
const answers = JSON.parse(readFileSync(`${dir}/searches-${rows}.json`, "utf8"));
const rss = () => `${(process.memoryUsage().rss / 2 ** 20).toFixed(0)} MB`;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
interface Core { search(q: string, n: number): Promise<string> | string; set(s: string, a1: string, v: string): number }

async function same(core: Core) {
  let bad = 0;
  for (const q of QUERIES) {
    const ms: number[] = [];
    let r = "";
    for (let i = 0; i < 7; i++) {
      const t = performance.now();
      r = await core.search(q, 50);
      ms.push(performance.now() - t);
    }
    const ok = isDeepStrictEqual(JSON.parse(r), answers[q]);
    if (!ok) bad++, console.log("DIFFERS", r.slice(0, 600), "\n not", JSON.stringify(answers[q]).slice(0, 600));
    console.log(`search ${JSON.stringify(q)}: ${median(ms).toFixed(1)} ms, most ${Math.max(...ms).toFixed(1)}${ok ? "" : "   DIFFERS"}`);
  }
  console.log(`${QUERIES.length - bad} of ${QUERIES.length} searches the same as TypeScript's`);
}

if (how === "wasm") {
  let mem: WebAssembly.Memory;
  const fd = openSync(file, "r");
  const module = await WebAssembly.compile(readFileSync(new URL("target/wasm32-unknown-unknown/release/s4_wasm.wasm", import.meta.url)));
  const x = (await WebAssembly.instantiate(module, { host: { read: (to: number, len: number) => readSync(fd, new Uint8Array(mem.buffer, to >>> 0, len)) } })).exports as any;
  mem = x.memory;
  const give = (s: string): [number, number] => {
    const b = new TextEncoder().encode(s);
    const p = x.alloc(b.length) >>> 0;
    new Uint8Array(mem.buffer, p, b.length).set(b);
    return [p, b.length];
  };
  const t = performance.now();
  const n = x.load_doc();
  console.log(`read, ${n} formulas worked out: ${(performance.now() - t).toFixed(0)} ms; WebAssembly memory ${(mem.buffer.byteLength / 2 ** 20).toFixed(0)} MB`);
  closeSync(fd);
  await same({
    search: (q, n) => {
      const r = BigInt.asUintN(64, x.search_cells(...give(q), n));
      return new TextDecoder().decode(new Uint8Array(mem.buffer, Number(r >> 32n), Number(r & 0xffffffffn)));
    },
    set: (...a) => x.set_cell(...give(a.join("\n"))),
  });
  process.exit(0);
}

const native = createRequire(import.meta.url)("./s4.node");
console.log(`process before: ${rss()}`);
const t = performance.now();
const core = await native.load(file, how !== "apart");
console.log(`read, every formula worked out: ${(performance.now() - t).toFixed(0)} ms; process ${rss()}`);
await same(core);
console.log(`process after searches: ${rss()}`);

// Edits, alone and then while searches run: how long each takes, by what it touches, and how
// long Node's thread is ever held up.
const KINDS = ["an item's value", "a character's hp (about 30 formulas on other sheets)", "a string"];
async function edit(label: string, at: number, searchers: number) {
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const took: number[][] = KINDS.map(() => []);
  let searches = 0, stop = false;
  const searching = Array.from({ length: searchers }, async (_, i) => {
    while (!stop) await core.search(QUERIES[(searches++ + i) % QUERIES.length]!, 50);
  });
  loop.enable();
  const end = performance.now() + at;
  for (let i = 0; performance.now() < end; i++) {
    const [s, a1, v] = [["Items1", `D${(i % 100) + 1}`, String(i)], ["Characters1", `E${(i % 50) + 1}`, String(i)], ["Strings", `C${((i * 7919) % (Number(rows) * 0.4)) + 1}`, `words ${i}`]][i % 3]!;
    const t = performance.now();
    core.set(s, a1, v);
    took[i % 3]!.push(performance.now() - t);
    await new Promise((r) => setTimeout(r, 2));
  }
  stop = true;
  loop.disable();
  await Promise.all(searching);
  console.log(`${label}: ${searches} searches; Node's thread held up p99 ${(loop.percentile(99) / 1e6).toFixed(1)} ms, most ${(loop.max / 1e6).toFixed(1)}`);
  KINDS.forEach((k, i) => {
    const xs = took[i]!.sort((a, b) => a - b);
    const q = (p: number) => xs[Math.floor(xs.length * p)]!.toFixed(2);
    console.log(`  ${xs.length} edits of ${k}: p50 ${q(0.5)} ms, p99 ${q(0.99)}, most ${xs.at(-1)!.toFixed(2)}`);
  });
}
await edit("edits alone", 5000, 0);
await edit("1 search at a time", 5000, 1);
await edit("4 searches at a time", 10_000, 4);
console.log(`process after: ${rss()}`);

// A search reads the project as it was when it started, whatever's typed meanwhile.
let before = 0, early = 0;
for (let i = 0; i < 20; i++) {
  const word = `quokka${i}x`;
  let done = false;
  const s = core.search(word, 50).then((r: string) => ((done = true), JSON.parse(r).hits.length));
  await new Promise((r) => setTimeout(r, 5)); // (well into it, at 2M rows)
  if (done) early++;
  core.set("Strings", "C1", word);
  before += await s;
  if (JSON.parse(await core.search(word, 50)).hits.length !== 1) console.log("an edit wasn't found by the next search");
}
console.log(`20 searches with an edit made during each: ${before} saw it, ${early} had finished already`);
