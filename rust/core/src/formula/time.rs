//! Dates and durations (DESIGN §5.3; core's formula/time.ts). Formulas see a date as a spreadsheet
//! serial number (days since 1899-12-30, UTC) and a duration as days, as Excel does.

use super::js;
use crate::project::values::iso_text;
use crate::text::{js_space, js_trim};

const DAY: f64 = 86_400.0;
const DAY_MS: f64 = DAY * 1000.0;
/// Serial day 0, 1899-12-30, in days from 1970. Serials match Excel's from 1900-03-01.
pub const EPOCH_DAYS: i64 = -25_569;
const EPOCH: f64 = EPOCH_DAYS as f64;

/// Days from 1970-01-01 to a date of the Gregorian calendar.
pub fn days(y: i64, m: i64, d: i64) -> i64 {
    let (y, m) = (y + (m - 1).div_euclid(12), (m - 1).rem_euclid(12) + 1);
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}
/// The date a number of days from 1970-01-01.
pub fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let (era, doe) = (z.div_euclid(146_097), z.rem_euclid(146_097));
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + (m <= 2) as i64, m, doy - (153 * mp + 2) / 5 + 1)
}

/// `n` digits at the start, and what's after them.
fn take(b: &[u8], n: usize) -> Option<(i64, &[u8])> {
    let d = b.get(..n)?;
    d.iter().all(u8::is_ascii_digit).then(|| (d.iter().fold(0, |x, c| x * 10 + (c - b'0') as i64), &b[n..]))
}
fn eat(b: &[u8], c: u8) -> Option<&[u8]> {
    (b.first() == Some(&c)).then(|| &b[1..])
}

/// An ISO 8601 date or date-time as UTC milliseconds; no offset means UTC. None if it isn't one.
pub fn iso_ms(text: &str) -> Option<f64> {
    let text = js_trim(text);
    let b = text.as_bytes();
    let (y, b) = take(b, 4)?;
    let (mo, b) = take(eat(b, b'-')?, 2)?;
    let (d, b) = take(eat(b, b'-')?, 2)?;
    let mut rest = b;
    let (mut h, mut mi, mut s, mut ms) = (0, 0, 0, 0.0);
    let clock = || {
        let (h, b) = take(b.get(1..).filter(|_| matches!(b[0], b' ' | b'T' | b't'))?, 2)?;
        let (mi, b) = take(eat(b, b':')?, 2)?;
        Some((h, mi, b))
    };
    if let Some((a, c, b)) = clock() {
        (h, mi, rest) = (a, c, b);
        if let Some((a, b)) = eat(b, b':').and_then(|b| take(b, 2)) {
            (s, rest) = (a, b);
            let n = eat(b, b'.').map_or(0, |b| b.iter().take_while(|c| c.is_ascii_digit()).count());
            if n > 0 {
                let frac: f64 = format!("0{}", std::str::from_utf8(&b[..n + 1]).unwrap()).parse().unwrap();
                (ms, rest) = (js::round(frac * 1000.0), &b[n + 1..]);
            }
        }
    }
    let off = text[text.len() - rest.len()..].trim_start_matches(js_space).as_bytes();
    let off = match off {
        [] | [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), o @ ..] => {
            let (oh, o) = take(o, 2)?;
            let (om, o) = take(eat(o, b':').unwrap_or(o), 2)?;
            if !o.is_empty() {
                return None;
            }
            (oh * 60 + om) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => return None,
    };
    if y < 100 || h > 23 || mi > 59 || s > 59 || !(1..=12).contains(&mo) {
        return None; // (JavaScript reads the years 0 to 99 as 1900 to 1999)
    }
    let at = days(y, mo, d) as f64 * DAY_MS + ((h * 60 + mi) * 60 + s) as f64 * 1000.0 + ms;
    if civil((at / DAY_MS).floor() as i64) != (y, mo, d) {
        return None;
    }
    Some(at - off as f64 * 60_000.0)
}

/// An ISO date's serial number, or None if the text isn't a date.
pub fn date_serial(text: &str) -> Option<f64> {
    // Most text isn't: a date starts with a digit.
    let first = text.bytes().next()?;
    if first.is_ascii_alphabetic() {
        return None;
    }
    iso_ms(text).map(|ms| (ms - EPOCH * DAY_MS) / DAY_MS)
}

/// A serial number as UTC milliseconds, to the millisecond.
pub fn serial_ms(serial: f64) -> f64 {
    EPOCH * DAY_MS + js::round(serial * DAY * 1000.0)
}

/// `\d+(\.\d+)?` at the start: the number, and what's after it.
fn decimal(s: &str) -> Option<(f64, &str)> {
    let run = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let mut n = run(s);
    if n == 0 {
        return None;
    }
    let after = s[n..].strip_prefix('.').map_or(0, run);
    if after > 0 {
        n += 1 + after;
    }
    Some((s[..n].parse().unwrap(), &s[n..]))
}

/// ISO 8601's `P1W2DT3H4M5.5S`, in seconds.
fn iso_duration(t: &str) -> Option<f64> {
    let up = t.to_ascii_uppercase();
    let mut rest = up.strip_prefix('P')?;
    let mut total = 0.0;
    let mut part = |rest: &mut &str, unit: char, size: f64| {
        if let Some((n, after)) = decimal(rest)
            && let Some(after) = after.strip_prefix(unit)
        {
            total += n * size;
            *rest = after;
        }
    };
    part(&mut rest, 'W', 604_800.0);
    part(&mut rest, 'D', DAY);
    if let Some(r) = rest.strip_prefix('T') {
        rest = r;
        part(&mut rest, 'H', 3600.0);
        part(&mut rest, 'M', 60.0);
        part(&mut rest, 'S', 1.0);
    }
    (rest.is_empty() && t.len() > 1 && !up.ends_with('T')).then_some(total)
}

/// `1h 5m 30s`, `90s`, `1.5h`, `250ms` or ISO 8601 `PT1H30M` in seconds (to the microsecond); None if it isn't one.
pub fn duration_seconds(text: &str) -> Option<f64> {
    let t = js_trim(text);
    if t.is_empty() {
        return None;
    }
    let micro = |x: f64| js::round(x * 1e6) / 1e6;
    if t.is_ascii()
        && let Some(s) = iso_duration(t)
    {
        return Some(micro(s));
    }
    let mut total = 0.0;
    let mut rest = t;
    while !rest.is_empty() {
        let sign = matches!(rest.as_bytes()[0], b'+' | b'-') as usize;
        let body = &rest[sign..];
        let (n, after) = match body.strip_prefix('.') {
            Some(r) => {
                let n = r.bytes().take_while(u8::is_ascii_digit).count();
                if n == 0 {
                    return None;
                }
                (body[..n + 1].parse().unwrap(), &body[n + 1..])
            }
            None => decimal(body)?,
        };
        let after = after.trim_start_matches(js_space);
        let b = after.as_bytes();
        let low = |i: usize| b.get(i).map_or(0, u8::to_ascii_lowercase);
        let (size, len) = match low(0) {
            b'm' if low(1) == b's' => (0.001, 2),
            b'w' => (604_800.0, 1),
            b'd' => (DAY, 1),
            b'h' => (3600.0, 1),
            b'm' => (60.0, 1),
            b's' => (1.0, 1),
            _ => return None,
        };
        if low(len).is_ascii_lowercase() {
            return None;
        }
        total += if rest.starts_with('-') { -n } else { n } * size;
        rest = after[len..].trim_start_matches(' ');
    }
    Some(micro(total))
}

/// A duration's value in formulas: days.
pub fn duration_days(text: &str) -> Option<f64> {
    duration_seconds(text).map(|s| s / DAY)
}

/// Whether text may be a date or a duration (they start with a digit, a sign, a point or P): the rest is skipped quickly.
pub fn may_be_time(s: &str) -> bool {
    let s = if s.as_bytes().first().is_some_and(|c| c.is_ascii_alphanumeric()) { s } else { s.trim_start_matches(js_space) };
    matches!(s.as_bytes().first(), Some(b'0'..=b'9' | b'.' | b'+' | b'-' | b'P' | b'p'))
}

/// A serial number as a date: `2026-11-14`, `2026-11-14 18:00`.
pub fn show_date(serial: f64) -> String {
    if serial.is_nan() || serial.abs() >= 1e8 {
        // past any date JavaScript has
        return js::show(serial);
    }
    let iso = iso_text(serial_ms(serial));
    let (day, rest) = iso[..iso.len() - 1].split_once('T').expect("a date and a time");
    match rest {
        "00:00:00" => day.into(),
        _ if rest.ends_with(":00") => format!("{day} {}", &rest[..5]),
        _ => format!("{day} {rest}"),
    }
}
/// Days as a duration: `1d 2h 30m`, `1h 5m 30s`, `250ms`, `-5m`, `0s`.
pub fn show_duration(days: f64) -> String {
    let ms = js::round(days * 86_400.0 * 1000.0);
    if ms == 0.0 {
        return "0s".into();
    }
    let mut left = ms.abs();
    let mut parts = Vec::new();
    for (unit, size) in [("d", 86_400_000.0), ("h", 3_600_000.0), ("m", 60_000.0), ("s", 1000.0), ("ms", 1.0)] {
        let n = (left / size).floor();
        if n > 0.0 {
            parts.push(format!("{}{unit}", js::show(n)));
        }
        left -= n * size;
    }
    format!("{}{}", if ms < 0.0 { "-" } else { "" }, parts.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dates_and_durations() {
        assert_eq!((civil(days(2024, 2, 29)), civil(days(1899, 12, 30)), days(1970, 1, 1), days(2023, 14, 1)), ((2024, 2, 29), (1899, 12, 30), 0, days(2024, 2, 1)));
        assert_eq!((date_serial("1900-03-01"), date_serial(" 2026-11-14T12:00Z "), date_serial("2026-11-14 12:00:00.500 +02:00")), (Some(61.0), Some(46340.5), Some((46340.0 * DAY_MS + 36_000_500.0) / DAY_MS)));
        assert!(["2026-02-29", "0050-01-01", "2026-13-01", "2026-01-01 24:00", "2026-1-1", "2026-01-01x", "2026-01-01 12"].iter().all(|s| date_serial(s).is_none()));
        assert_eq!((duration_seconds("1h 5m 30s"), duration_seconds("PT1H30M"), duration_seconds("-.5d"), duration_seconds("250ms")), (Some(3930.0), Some(5400.0), Some(-43200.0), Some(0.25)));
        assert!(["", "5", "P", "PT", "1hx", "1h,5m", "h"].iter().all(|s| duration_seconds(s).is_none()));
    }
}
