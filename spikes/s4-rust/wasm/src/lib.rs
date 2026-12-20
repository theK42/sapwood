//! The same core as WebAssembly, with plain exports: no generated glue, to see its bare size.
use s4_core::{Core, load, search};
use std::io::{BufReader, Read};
use std::sync::OnceLock;

#[link(wasm_import_module = "host")]
unsafe extern "C" {
    /// Puts up to `len` more bytes of the document at `to`: how many, 0 at its end.
    fn read(to: *mut u8, len: usize) -> usize;
}
struct Host;
impl Read for Host {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        Ok(unsafe { read(b.as_mut_ptr(), b.len()) })
    }
}
static CORE: OnceLock<Core> = OnceLock::new();

#[unsafe(no_mangle)]
pub extern "C" fn load_doc() -> usize {
    let (mut st, mut w) = load::read(BufReader::with_capacity(1 << 20, Host), true).unwrap();
    let n = load::finish(&mut st, &mut w);
    let _ = CORE.set(Core::new(st, w));
    n
}
#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}
fn text(p: *const u8, len: usize) -> &'static str {
    unsafe { std::str::from_utf8(std::slice::from_raw_parts(p, len)).unwrap() }
}
/// A search's JSON: its address and length, as one number.
#[unsafe(no_mangle)]
pub extern "C" fn search_cells(q: *const u8, len: usize, limit: usize) -> u64 {
    let out = search::search(&CORE.get().unwrap().read(), text(q, len), limit).to_string().into_bytes().leak();
    (out.as_ptr() as u64) << 32 | out.len() as u64
}
#[unsafe(no_mangle)]
pub extern "C" fn set_cell(p: *const u8, len: usize) -> usize {
    let a: Vec<&str> = text(p, len).split('\n').collect();
    CORE.get().unwrap().set(a[0], a[1], a[2]).unwrap()
}
