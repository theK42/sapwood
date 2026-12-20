//! Numbers as JavaScript writes, reads and rounds them.

use crate::text::js_trim;

/// `String(n)`
pub fn show(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_string()
}

/// A number's first `p` significant digits, rounded half away from zero as `toPrecision` and
/// `toExponential` do, and the power of ten of the first. `n` is above 0 and finite.
pub fn digits(n: f64, p: usize) -> (Vec<u8>, i32) {
    // Twenty more than are wanted, exactly rounded, say whether what's left is half or more.
    let s = format!("{:.*e}", p + 19, n);
    let (m, e) = s.split_once('e').unwrap();
    let mut d: Vec<u8> = m.bytes().filter(u8::is_ascii_digit).map(|c| c - b'0').collect();
    let mut e: i32 = e.parse().unwrap();
    let up = d[p] >= 5;
    d.truncate(p);
    if up {
        let mut i = p;
        loop {
            if i == 0 {
                d.insert(0, 1);
                d.pop();
                e += 1;
                break;
            }
            i -= 1;
            if d[i] < 9 {
                d[i] += 1;
                break;
            }
            d[i] = 0;
        }
    }
    (d, e)
}

/// `Number(n.toPrecision(p))`
pub fn precise(n: f64, p: usize) -> f64 {
    if n == 0.0 || !n.is_finite() {
        return n;
    }
    let (d, e) = digits(n.abs(), p);
    let mut s = String::with_capacity(p + 8);
    s.extend(d.iter().map(|d| (d + b'0') as char));
    s.push('e');
    s.push_str(&(e - p as i32 + 1).to_string());
    s.parse::<f64>().unwrap().copysign(n)
}

/// `n.toFixed(d)`, for `n` below 1e21.
pub fn fixed(n: f64, d: usize) -> String {
    let a = n.abs();
    if a >= 1e21 || n.is_nan() {
        return show(n);
    }
    let neg = n < 0.0;
    // Exact: a double has at most 1074 digits after the point, and what's past `d` decides the rounding.
    let s = format!("{:.*}", d + 25, a);
    let cut = s.len() - 25;
    let up = s.as_bytes()[cut] >= b'5';
    let mut b: Vec<u8> = s.as_bytes()[..cut].to_vec();
    if d == 0 {
        b.pop(); // the point
    }
    if up {
        let mut i = b.len();
        loop {
            if i == 0 {
                b.insert(0, b'1');
                break;
            }
            i -= 1;
            match b[i] {
                b'.' => {}
                b'9' => b[i] = b'0',
                _ => {
                    b[i] += 1;
                    break;
                }
            }
        }
    }
    let s = String::from_utf8(b).unwrap();
    if neg { format!("-{s}") } else { s }
}

/// `n.toExponential(d)`
pub fn exponential(n: f64, d: usize) -> String {
    let (ds, e) = if n == 0.0 { (vec![0; d + 1], 0) } else { digits(n.abs(), d + 1) };
    let mut s = String::new();
    if n < 0.0 {
        s.push('-');
    }
    s.push((ds[0] + b'0') as char);
    if d > 0 {
        s.push('.');
        s.extend(ds[1..].iter().map(|d| (d + b'0') as char));
    }
    s.push_str(&format!("e{}{}", if e < 0 { '-' } else { '+' }, e.abs()));
    s
}

/// `Math.round`: halves go up.
pub fn round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 { if f == -1.0 { -0.0 } else { f + 1.0 } } else { f }
}

/// `Math.sign`
pub fn sign(x: f64) -> f64 {
    if x > 0.0 { 1.0 } else if x < 0.0 { -1.0 } else { x }
}
/// `Math.min(a, b)`: not a number if either isn't.
pub fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() { f64::NAN } else if a < b || (a == b && a.is_sign_negative()) { a } else { b }
}
pub fn max(a: f64, b: f64) -> f64 {
    -min(-a, -b)
}

/// `a ** b`
pub fn pow(a: f64, b: f64) -> f64 {
    if b.is_nan() || (a.abs() == 1.0 && b.is_infinite()) { f64::NAN } else { super::math::pow(a, b) }
}

/// Whether text is a decimal number as JavaScript writes them (`12`, `.5`, `5.`, `1e3`), with a sign before it or not.
pub fn is_decimal(s: &str) -> bool {
    let b = s.as_bytes();
    let run = |i: usize| b[i.min(b.len())..].iter().take_while(|c| c.is_ascii_digit()).count();
    let mut i = matches!(b.first(), Some(b'+' | b'-')) as usize;
    let whole = run(i);
    i += whole;
    let mut after = 0;
    if b.get(i) == Some(&b'.') {
        after = run(i + 1);
        i += 1 + after;
    }
    if whole + after == 0 {
        return false;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1 + matches!(b.get(i + 1), Some(b'+' | b'-')) as usize;
        let n = run(i);
        if n == 0 {
            return false;
        }
        i += n;
    }
    i == b.len()
}

/// `Number(text)`
pub fn number(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    let radix = match t.as_bytes() {
        [b'0', b'x' | b'X', ..] => 16,
        [b'0', b'o' | b'O', ..] => 8,
        [b'0', b'b' | b'B', ..] => 2,
        _ => 0,
    };
    if radix > 0 {
        return parse_int(&t[2..], radix, true);
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ if is_decimal(t) => t.parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

/// Digits in a base as a number; `whole`: not a number if anything else is there, rather than read as far as it goes.
fn parse_int(s: &str, radix: u32, whole: bool) -> f64 {
    let n = s.chars().take_while(|c| c.is_digit(radix)).count();
    if n == 0 || (whole && n < s.len()) {
        return f64::NAN;
    }
    let ds = &s[..n];
    if let Ok(v) = u64::from_str_radix(ds, radix)
        && v < 1 << 53
    {
        return v as f64;
    }
    if radix == 10 {
        return ds.parse().unwrap();
    }
    // Past 53 bits: the first 64 from the top, with whether any bit after them is set, round as the whole would.
    let bits = radix.ilog2();
    if 1 << bits != radix {
        return ds.chars().fold(0.0, |n, c| n * radix as f64 + c.to_digit(radix).unwrap() as f64);
    }
    let (mut top, mut more, mut sticky) = (0u64, 0i32, false);
    for c in ds.chars() {
        let d = c.to_digit(radix).unwrap();
        for k in (0..bits).rev() {
            let b = (d >> k & 1) as u64;
            if top >> 62 == 0 {
                top = top << 1 | b;
            } else {
                more += 1;
                sticky |= b == 1;
            }
        }
    }
    (top << 1 | sticky as u64) as f64 * 2f64.powi(more - 1)
}

/// `parseInt(text, radix)`
pub fn parse_int_prefix(text: &str, radix: u32) -> f64 {
    let t = text.trim_start_matches(crate::text::js_space);
    let neg = t.starts_with('-');
    let t = t.strip_prefix(['-', '+']).unwrap_or(t);
    let t = if radix == 16 { t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")).unwrap_or(t) } else { t };
    let n = parse_int(t, radix, false);
    if neg { -n } else { n }
}

/// `parseFloat(text)`
pub fn parse_float(text: &str) -> f64 {
    let t = text.trim_start_matches(crate::text::js_space);
    for (w, v) in [("Infinity", f64::INFINITY), ("+Infinity", f64::INFINITY), ("-Infinity", f64::NEG_INFINITY)] {
        if t.starts_with(w) {
            return v;
        }
    }
    let n = t.bytes().take_while(|c| c.is_ascii_digit() || matches!(c, b'+' | b'-' | b'.' | b'e' | b'E')).count();
    (1..=n).rev().find(|&i| is_decimal(&t[..i])).map_or(f64::NAN, |i| t[..i].parse().unwrap())
}

/// `n.toString(radix)` for a whole number.
pub fn in_base(n: f64, radix: u32) -> String {
    let neg = n < 0.0;
    let mut n = n.abs();
    if n == 0.0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n >= 1.0 {
        out.push(char::from_digit((n % radix as f64) as u32, radix).unwrap());
        n = (n / radix as f64).floor();
    }
    if neg {
        out.push('-');
    }
    out.iter().rev().collect()
}

/// `ToInt32`, as bit operations see a number.
pub fn int32(n: f64) -> i32 {
    if !n.is_finite() {
        return 0;
    }
    n.trunc().rem_euclid(4294967296.0) as u32 as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn as_javascript() {
        assert_eq!(precise(0.1 + 0.2, 15), 0.3);
        assert_eq!((fixed(2.5, 0), fixed(1.005, 2), fixed(-0.5, 0), fixed(9.995, 2), fixed(99.5, 0)), ("3".into(), "1.00".into(), "-1".into(), "9.99".into(), "100".into()));
        assert_eq!((exponential(12345.0, 2), exponential(0.00016, 0), exponential(99.99, 1)), ("1.23e+4".into(), "2e-4".into(), "1.0e+2".into()));
        assert_eq!((round(-0.5).to_bits(), round(2.5), round(-2.5), round(0.49999999999999994)), ((-0.0f64).to_bits(), 3.0, -2.0, 0.0));
        assert_eq!((number(" 0x1F "), number(""), number("5."), number(".5e1")), (31.0, 0.0, 5.0, 5.0));
        assert!([".", "1_0", "inf", "nan", "0x", "1e", "--1", "+0x1"].iter().all(|s| number(s).is_nan()));
        assert_eq!(number("0x20000000000003"), 9007199254740996.0);
        assert_eq!((parse_float("1.5abc"), parse_int_prefix("-12px", 10), int32(4294967295.0)), (1.5, -12.0, -1));
        assert_eq!((in_base(255.0, 16), min(0.0, -0.0).is_sign_negative()), ("ff".into(), true));
    }
}
