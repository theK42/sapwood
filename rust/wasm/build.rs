// Deep formulas recurse: a larger stack than WebAssembly's 1 MB (the native threads have 64 MB).
fn main() {
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        println!("cargo:rustc-link-arg=-zstack-size=16777216");
    }
}
