# Spike S4: a core in Rust

Throwaway prototype. The write-up and decision are in [docs/spikes/S4-rust-core.md](../../docs/spikes/S4-rust-core.md).

Needs Rust, with the `wasm32-unknown-unknown` target. Run here, with `<dir>` a folder for the generated project (1.4 GB at 2M rows):

```bash
cargo build --release
cp target/release/s4_node.dll s4.node        # Linux: libs4_node.so; macOS: libs4_node.dylib
RUSTFLAGS="-C target-feature=+simd128" cargo build --release -p s4-wasm --target wasm32-unknown-unknown

node --expose-gc --max-old-space-size=24000 base.ts <dir> 2000000      # TypeScript's times and answers: first
target/release/s4 check <dir>/doc-2000000.jsonl <dir>/values-2000000.jsonl   # every formula compared
RAYON_NUM_THREADS=12 node compare.ts <dir> 2000000                     # searches compared; edits beside them
RAYON_NUM_THREADS=12 node compare.ts <dir> 2000000 apart               # … no formula shared
node compare.ts <dir> 20000 wasm                                       # WebAssembly (base.ts with 20000 first)
```
