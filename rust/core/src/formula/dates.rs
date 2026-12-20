//! Excel's date and time functions, on serial numbers in UTC (core's formula/dates.ts).

use super::bind::Bound;
use super::functions::{Args, Cx, Funs, count, given};
use super::js;
use super::parse::Code;
use super::time::{EPOCH_DAYS, civil, date_serial, days};
use super::value::*;
use Scalar::{Bad, Blank, Text};
use std::collections::HashSet;

/// The last day Excel has, 9999-12-31.
const LAST: f64 = 2_958_465.0;
/// A date's serial, or #NUM! for one before 1899-12-30 or after 9999-12-31.
fn in_range(s: f64) -> R<Value> {
    if (0.0..=LAST).contains(&s) { Ok(s.into()) } else { fail(Code::Num) }
}

/// A serial's calendar date (UTC).
#[derive(Clone, Copy, PartialEq)]
pub struct Ymd {
    pub y: i64,
    pub m: i64,
    pub d: i64,
}
pub fn ymd(serial: f64) -> Ymd {
    let (y, m, d) = civil(serial.floor() as i64 + EPOCH_DAYS);
    Ymd { y, m, d }
}
/// The day of the week, 0 Sunday.
fn dow(serial: f64) -> i64 {
    (serial.floor() as i64 + EPOCH_DAYS + 4).rem_euclid(7)
}
/// The serial of a calendar date; months and days past their ends roll over, as in Excel.
pub fn serial_of(y: i64, m: i64, d: i64) -> f64 {
    (days(y, m, d) - EPOCH_DAYS) as f64
}
pub fn days_in(y: i64, m: i64) -> i64 {
    days(y, m + 1, 1) - days(y, m, 1)
}
pub fn is_leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}
/// A date `k` months on: its year and month. None past any date there is.
fn months_on(serial: f64, k: f64) -> Option<(i64, i64, i64)> {
    let Ymd { y, m, d } = ymd(serial);
    let at = m - 1 + Some(k.trunc()).filter(|k| k.abs() < 1e6)? as i64;
    Some((y + at.div_euclid(12), at.rem_euclid(12) + 1, d))
}

/// An argument as a serial: a number, or text that reads as an ISO date (Excel converts date text).
pub fn serial_arg(e: &Bound, cx: &Cx) -> R<f64> {
    let v = cx.scalar(e);
    if let Text(t) = &v
        && let Some(d) = date_serial(t)
    {
        return Ok(d);
    }
    let n = v.to_number()?;
    if n < 0.0 || n >= LAST + 1.0 { fail(Code::Num) } else { Ok(n) }
}

/// `n` numbers, whole ones below them if they aren't.
fn floors<const N: usize>(args: Args, cx: &Cx) -> R<[f64; N]> {
    count(args, N, N)?;
    let mut out = [0.0; N];
    for (x, a) in out.iter_mut().zip(args) {
        *x = cx.number(a)?.floor();
    }
    Ok(out)
}

/// Serial dates (the first `dates` arguments) and numbers (the rest).
fn dated(args: Args, cx: &Cx, (min, max): (usize, usize), dates: usize) -> R<Vec<f64>> {
    count(args, min, max)?;
    args.iter().enumerate().map(|(i, a)| if i < dates { serial_arg(a, cx) } else { cx.number(a) }).collect()
}
fn part(args: Args, cx: &Cx, f: fn(f64) -> i64) -> R<Value> {
    Ok((f(dated(args, cx, (1, 1), 1)?[0]) as f64).into())
}
/// Two dates, both read before either's error is given.
fn both(args: Args, cx: &Cx) -> R<(f64, f64)> {
    let (a, b) = (serial_arg(args[0], cx), serial_arg(args[1], cx));
    Ok((a?, b?))
}

/// Time of day in whole seconds, from a serial's fraction (rounded as Excel shows it).
fn seconds_of_day(serial: f64) -> i64 {
    js::round((serial - serial.floor()) * 86_400.0) as i64 % 86_400
}

// ---------------------------------------------------------------- weekends and holidays

/// Which days of the week (0 Sunday to 6 Saturday) are weekend, from WORKDAY.INTL's `weekend`.
fn weekend(v: Option<Value>) -> R<[bool; 7]> {
    let off = |a: usize, b: usize| std::array::from_fn(|d| d == a || d == b);
    let s = match v {
        None | Some(Value::One(Blank)) => return Ok(off(0, 6)),
        Some(v) => v.scalar(),
    };
    if let Text(s) = &s {
        let b = s.as_bytes();
        if b.len() != 7 || !b.iter().all(|c| matches!(c, b'0' | b'1')) || &**s == "1111111" {
            return fail(Code::Value);
        }
        return Ok(std::array::from_fn(|d| b[(d + 6) % 7] == b'1')); // Monday first
    }
    let n = s.to_number()?;
    match n as usize {
        k @ 1..=7 if n.fract() == 0.0 => Ok(off((k + 5) % 7, (k + 6) % 7)),
        k @ 11..=17 => {
            let d = n - 11.0; // 11 Sunday only, 12 Monday only, ...
            if n > 17.0 { fail(Code::Num) } else if d.fract() == 0.0 { Ok(off(k - 11, k - 11)) } else { Ok([false; 7]) }
        }
        _ => fail(Code::Num),
    }
}

/// Holiday serials (whole days), from a range or a single value.
fn holidays(e: Option<&Bound>, cx: &Cx) -> R<HashSet<i64>> {
    let mut out = HashSet::new();
    let Some(e) = e else { return Ok(out) };
    for c in &cx.table(e).cells {
        let n = match c {
            Blank => continue,
            Bad(e) => return Err(e.clone()),
            Text(t) => date_serial(t).ok_or(Code::Value)?,
            c => c.to_number()?,
        };
        if n < 0.0 {
            return fail(Code::Num); // not a date
        }
        out.insert(n.floor() as i64);
    }
    Ok(out)
}
type Off = ([bool; 7], HashSet<i64>);
fn days_off(args: Args, cx: &Cx, intl: bool) -> R<Off> {
    let we = weekend(if intl { given(args, 2).map(|a| cx.eval(a)) } else { None })?;
    Ok((we, holidays(args.get(if intl { 3 } else { 2 }).copied(), cx)?))
}
fn works((we, hol): &Off, s: f64) -> bool {
    !we[dow(s) as usize] && !hol.contains(&(s as i64))
}

fn networkdays(args: Args, cx: &Cx, intl: bool) -> R<Value> {
    count(args, 2, if intl { 4 } else { 3 })?;
    let (a, b) = both(args, cx)?;
    let off = days_off(args, cx, intl)?;
    let (from, to, sign) = if a <= b { (a, b, 1.0) } else { (b, a, -1.0) };
    let n = (from.floor() as i64..=to.floor() as i64).filter(|&s| works(&off, s as f64)).count();
    Ok((sign * n as f64).into())
}

fn workday(args: Args, cx: &Cx, intl: bool) -> R<Value> {
    count(args, 2, if intl { 4 } else { 3 })?;
    let (start, days) = (serial_arg(args[0], cx), cx.number(args[1]));
    let (start, days) = (start?, days?);
    let off = days_off(args, cx, intl)?;
    let (mut s, mut left) = (start.floor(), days.trunc());
    let step = if left < 0.0 { -1.0 } else { 1.0 };
    while left != 0.0 {
        s += step;
        if !(0.0..=LAST).contains(&s) {
            return fail(Code::Num);
        }
        if works(&off, s) {
            left -= step;
        }
    }
    in_range(s)
}

// ---------------------------------------------------------------- weeks

fn weeknum(serial: f64, kind: f64) -> R<Value> {
    if kind == 21.0 {
        return Ok((iso_week(serial) as f64).into());
    }
    let first = match kind {
        1.0 | 17.0 => 0,
        2.0 | 11.0 => 1,
        k if (12.0..=16.0).contains(&k) => k as i64 - 10,
        _ => return fail(Code::Num),
    };
    let jan1 = serial_of(ymd(serial).y, 1, 1);
    let offset = (dow(jan1) - first + 7) % 7; // days of week 1 before Jan 1
    Ok((((serial.floor() - jan1 + offset as f64) / 7.0).floor() + 1.0).into())
}

fn iso_week(serial: f64) -> i64 {
    let s = serial.floor();
    let thursday = s - ((dow(s) + 6) % 7) as f64 + 3.0;
    ((thursday - serial_of(ymd(thursday).y, 1, 1)) / 7.0).floor() as i64 + 1
}

// ---------------------------------------------------------------- day counts

fn by_360(a: Ymd, b: Ymd) -> i64 {
    (b.y - a.y) * 360 + (b.m - a.m) * 30 + (b.d - a.d)
}
fn last_of_feb(x: Ymd) -> bool {
    x.m == 2 && x.d == days_in(x.y, 2)
}
pub fn days360(a: f64, b: f64, european: bool) -> f64 {
    let (mut a, mut b) = (ymd(a), ymd(b));
    if european {
        a.d = a.d.min(30);
        b.d = b.d.min(30);
    } else {
        if a.d == 31 || last_of_feb(a) {
            a.d = 30;
        }
        if b.d == 31 {
            if a.d < 30 {
                (b.m, b.d) = (b.m + 1, 1); // (into the next year alike: 12 months are 360 days)
            } else {
                b.d = 30;
            }
        }
    }
    by_360(a, b) as f64
}

pub fn yearfrac(a: f64, b: f64, basis: f64) -> R<f64> {
    let (a, b) = if a > b { (b.floor(), a.floor()) } else { (a.floor(), b.floor()) };
    Ok(match basis {
        0.0 => {
            // US 30/360, as Excel does it: both ends on the last of February count as the 30th.
            let (mut x, mut y) = (ymd(a), ymd(b));
            if last_of_feb(x) {
                if last_of_feb(y) {
                    y.d = 30;
                }
                x.d = 30;
            }
            if y.d == 31 && x.d >= 30 {
                y.d = 30;
            }
            x.d = x.d.min(30);
            by_360(x, y) as f64 / 360.0
        }
        1.0 => {
            let (x, y) = (ymd(a), ymd(b));
            let len = |leap: bool| if leap { 366.0 } else { 365.0 };
            if x.y == y.y {
                return Ok((b - a) / len(is_leap(x.y)));
            }
            if y.y == x.y + 1 && (x.m, x.d) >= (y.m, y.d) {
                // A 29 February between them (inclusive) makes it a leap year.
                let leap = [x.y, y.y].iter().any(|&y| is_leap(y) && (a..=b).contains(&serial_of(y, 2, 29)));
                return Ok((b - a) / len(leap));
            }
            let total: f64 = (x.y..=y.y).map(|y| len(is_leap(y))).sum();
            (b - a) / (total / (y.y - x.y + 1) as f64)
        }
        2.0 => (b - a) / 360.0,
        3.0 => (b - a) / 365.0,
        4.0 => days360(a, b, true) / 360.0,
        _ => return fail(Code::Num),
    })
}

fn datedif(a: f64, b: f64, unit: &str) -> R<f64> {
    if a > b {
        return fail(Code::Num);
    }
    let (s, e) = (ymd(a), ymd(b));
    let months = (e.y - s.y) * 12 + (e.m - s.m) - (e.d < s.d) as i64;
    Ok(match &*unit.to_uppercase() {
        "Y" => months.div_euclid(12) as f64,
        "M" => months as f64,
        "D" => b.floor() - a.floor(),
        "MD" => {
            // Days, ignoring months and years.
            let prev = if e.d >= s.d { 0 } else { days_in(e.y, e.m - 1) };
            (if prev - s.d + e.d < 0 { e.d } else { prev - s.d + e.d }) as f64
        }
        "YM" => months.rem_euclid(12) as f64,
        "YD" => {
            // Days, ignoring years: the start moved to the year before the end, if need be.
            let y = e.y - ((e.m, e.d) < (s.m, s.d)) as i64;
            b.floor() - serial_of(y, s.m, s.d.min(days_in(y, s.m)))
        }
        _ => return fail(Code::Num),
    })
}

/// "18:00", "6:30:15", or a date-time: its time of day as a fraction.
fn time_value(text: &str) -> Option<f64> {
    if let Some(t) = clock(crate::text::js_trim(text)) {
        return t;
    }
    date_serial(text).map(|d| d - d.floor())
}
/// `h:mm` or `h:mm:ss.s`; Some(None) if it's written so, but there's no such time.
fn clock(t: &str) -> Option<Option<f64>> {
    let (h, rest) = t.split_once(':')?;
    let (mi, s) = rest.split_once(':').map_or((rest, None), |(m, s)| (m, Some(s)));
    let digits = |s: &str, n: std::ops::RangeInclusive<usize>| (n.contains(&s.len()) && s.bytes().all(|c| c.is_ascii_digit())).then_some(());
    digits(h, 1..=2)?;
    digits(mi, 2..=2)?;
    if let Some(s) = s {
        let (whole, frac) = s.split_once('.').map_or((s, None), |(a, b)| (a, Some(b)));
        digits(whole, 2..=2)?;
        frac.map_or(Some(()), |f| digits(f, 1..=usize::MAX))?;
    }
    let n = |s: &str| s.parse::<f64>().unwrap();
    let (h, mi, s) = (n(h), n(mi), s.map_or(0.0, n));
    Some((h <= 23.0 && mi <= 59.0 && s < 60.0).then(|| (h * 3600.0 + mi * 60.0 + s) / 86_400.0))
}

// ---------------------------------------------------------------- the functions

pub const LIST: Funs = &[
    ("DATE", |args, cx| {
        let [mut y, m, d] = floors(args, cx)?; // as IronCalc: Excel doesn't say
        if (0.0..1900.0).contains(&y) {
            y += 1900.0; // Excel's two-digit years
        }
        if !(0.0..=9999.0).contains(&y) || (m - 1.0).abs() > 1e7 {
            return fail(Code::Num);
        }
        in_range(serial_of(y as i64, m as i64, 1) + d - 1.0)
    }),
    ("DATEVALUE", |args, cx| {
        count(args, 1, 1)?;
        date_serial(&cx.text(args[0])?).map(|d| d.floor().into()).ok_or(Code::Value.into())
    }),
    ("TIME", |args, cx| {
        let [h, m, s] = floors(args, cx)?;
        let total = h * 3600.0 + m * 60.0 + s;
        if total < 0.0 {
            return fail(Code::Num);
        }
        Ok((total % 86_400.0 / 86_400.0).into()) // a time of day, as in Excel: TIME(25, 0, 0) is 1:00
    }),
    ("TIMEVALUE", |args, cx| {
        count(args, 1, 1)?;
        time_value(&cx.text(args[0])?).map(Value::from).ok_or(Code::Value.into())
    }),
    ("YEAR", |a, cx| part(a, cx, |s| ymd(s).y)),
    ("MONTH", |a, cx| part(a, cx, |s| ymd(s).m)),
    ("DAY", |a, cx| part(a, cx, |s| ymd(s).d)),
    ("HOUR", |a, cx| part(a, cx, |s| seconds_of_day(s) / 3600)),
    ("MINUTE", |a, cx| part(a, cx, |s| seconds_of_day(s) % 3600 / 60)),
    ("SECOND", |a, cx| part(a, cx, |s| seconds_of_day(s) % 60)),
    ("WEEKDAY", |args, cx| {
        let xs = dated(args, cx, (1, 2), 1)?;
        let (dow, t) = (dow(xs[0]), xs.get(1).map_or(1.0, |t| t.trunc()));
        Ok((match t {
            1.0 => dow + 1,
            2.0 => (dow + 6) % 7 + 1,
            3.0 => (dow + 6) % 7,
            t if (11.0..=17.0).contains(&t) => (dow - (t as i64 - 10) + 7) % 7 + 1,
            _ => return fail(Code::Num),
        } as f64)
            .into())
    }),
    ("WEEKNUM", |args, cx| {
        let xs = dated(args, cx, (1, 2), 1)?;
        weeknum(xs[0], xs.get(1).map_or(1.0, |t| t.trunc()))
    }),
    ("ISOWEEKNUM", |a, cx| part(a, cx, iso_week)),
    ("EDATE", |args, cx| {
        let xs = dated(args, cx, (2, 2), 1)?;
        let (y, m, d) = months_on(xs[0], xs[1]).ok_or(Code::Num)?;
        in_range(serial_of(y, m, d.min(days_in(y, m))))
    }),
    ("EOMONTH", |args, cx| {
        let xs = dated(args, cx, (2, 2), 1)?;
        let (y, m, _) = months_on(xs[0], xs[1]).ok_or(Code::Num)?;
        in_range(serial_of(y, m, days_in(y, m)))
    }),
    ("DAYS", |args, cx| {
        let xs = dated(args, cx, (2, 2), 2)?;
        Ok((xs[0].floor() - xs[1].floor()).into())
    }),
    ("DAYS360", |args, cx| {
        count(args, 2, 3)?;
        let (a, b) = both(args, cx)?;
        let eu = args.get(2).map_or(Ok(0.0), |a| cx.number(a))?;
        Ok(days360(a, b, eu != 0.0).into())
    }),
    ("DATEDIF", |args, cx| {
        count(args, 3, 3)?;
        let (a, b, unit) = (serial_arg(args[0], cx), serial_arg(args[1], cx), cx.text(args[2]));
        Ok(datedif(a?, b?, &unit?)?.into())
    }),
    ("YEARFRAC", |args, cx| {
        let xs = dated(args, cx, (2, 3), 2)?;
        Ok(yearfrac(xs[0], xs[1], xs.get(2).map_or(0.0, |b| b.trunc()))?.into())
    }),
    ("NETWORKDAYS", |a, cx| networkdays(a, cx, false)),
    ("NETWORKDAYS.INTL", |a, cx| networkdays(a, cx, true)),
    ("WORKDAY", |a, cx| workday(a, cx, false)),
    ("WORKDAY.INTL", |a, cx| workday(a, cx, true)),
];

/// Functions whose result is a date (shown as one), and a time of day or duration.
pub const DATE_RESULTS: &[&str] = &["DATE", "DATEVALUE", "EDATE", "EOMONTH", "WORKDAY", "WORKDAY.INTL"];
pub const DURATION_RESULTS: &[&str] = &["TIME", "TIMEVALUE"];
