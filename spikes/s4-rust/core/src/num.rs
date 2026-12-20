//! Numbers as JavaScript writes and reads them.

pub fn js(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_string()
}

/// `String(Number(n.toPrecision(digits)))`, integers as they are.
pub fn shown(n: f64, digits: usize) -> String {
    if n.fract() == 0.0 || !n.is_finite() {
        return js(n);
    }
    js(format!("{:.*e}", digits - 1, n).parse().unwrap())
}

/// `Number(text)` for text that's been trimmed, None for NaN or an infinity. (Not 0x, 0b, 0o.)
pub fn parse(t: &str) -> Option<f64> {
    let b = t.as_bytes();
    if b.is_empty() || !b.iter().all(|c| matches!(c, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')) {
        return None;
    }
    t.parse().ok().filter(|n: &f64| n.is_finite())
}

pub fn col_name(mut n: usize) -> String {
    let mut s = Vec::new();
    while n > 0 {
        n -= 1;
        s.push(b'A' + (n % 26) as u8);
        n /= 26;
    }
    s.reverse();
    String::from_utf8(s).unwrap()
}
