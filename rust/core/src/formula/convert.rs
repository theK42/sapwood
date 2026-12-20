//! CONVERT's units, as Excel's documentation lists them (core's formula/convert.ts).

#![allow(clippy::excessive_precision)] // as the documentation gives them

use super::js;
use std::collections::HashMap;
use std::sync::LazyLock;

const INCH: f64 = 0.0254;
const PICAPT: f64 = INCH / 72.0;
const YEAR: f64 = 31557600.0;
const LY: f64 = 9.46073047258e15; // a light-year: 299,792,458 m/s for a Julian year
const GRAVITY: f64 = 9.80665;
const POUND: f64 = 0.45359237;

/// What each unit measures, its names, and how many of the measure's own unit it is. Names after
/// a "+" take metric prefixes ("km"); after "2+" and "3+", squared and cubed with their unit (a
/// km2 is a million m2); after "b+", binary ones too ("Mibyte").
type Units = &'static [(&'static str, &'static [(&'static str, f64)])];
#[rustfmt::skip]
const UNITS: Units = &[
    ("mass", &[
        ("+g", 1.0),
        ("sg", 14593.902937206363),
        ("lbm", POUND * 1000.0),
        ("+u", 1.660538782e-24),
        ("ozm", (POUND * 1000.0) / 16.0),
        ("grain", 0.06479891),
        ("cwt shweight", POUND * 1e5),
        ("uk_cwt lcwt hweight", POUND * 112e3),
        ("stone", POUND * 14e3),
        ("ton", POUND * 2e6),
        ("uk_ton LTON brton", POUND * 2240e3),
    ]),
    ("length", &[
        ("+m", 1.0),
        ("mi", 1609.344),
        ("Nmi", 1852.0),
        ("in", INCH),
        ("ft", 0.3048),
        ("yd", 0.9144),
        ("+ang", 1e-10),
        ("ell", 1.143),
        ("+ly", LY),
        ("+parsec pc", 3.085677581491367e16),
        ("Picapt Pica", PICAPT),
        ("pica", INCH / 6.0),
        ("survey_mi", 6336000.0 / 3937.0),
    ]),
    ("time", &[
        ("yr", YEAR),
        ("day d", 86400.0),
        ("hr", 3600.0),
        ("mn min", 60.0),
        ("+sec s", 1.0),
    ]),
    ("pressure", &[
        ("+Pa p", 1.0),
        ("+atm at", 101325.0),
        ("+mmHg", 133.322),
        ("psi", 6894.757293168361),
        ("+Torr", 101325.0 / 760.0),
    ]),
    ("force", &[
        ("+N", 1.0),
        ("+dyn dy", 1e-5),
        ("lbf", POUND * GRAVITY),
        ("+pond", GRAVITY / 1000.0),
    ]),
    ("energy", &[
        ("+J", 1.0),
        ("+e", 1e-7),
        ("+c", 4.184),
        ("+cal", 4.1868),
        ("+eV ev", 1.602176487e-19),
        ("HPh hh", POUND * GRAVITY * 0.3048 * 550.0 * 3600.0),
        ("+Wh wh", 3600.0),
        ("flb", POUND * GRAVITY * 0.3048),
        ("BTU btu", 1055.05585262),
    ]),
    ("power", &[
        ("HP h", POUND * GRAVITY * 0.3048 * 550.0),
        ("PS", 735.49875),
        ("+W w", 1.0),
    ]),
    ("magnetism", &[
        ("+T", 1.0),
        ("+ga", 1e-4),
    ]),
    ("temperature", &[
        ("C cel", 1.0),
        ("F fah", 5.0 / 9.0),
        ("+K kel", 1.0),
        ("Rank", 5.0 / 9.0),
        ("Reau", 1.25),
    ]),
    ("volume", &[
        ("tsp", 231.0 * (INCH*INCH*INCH) / 768.0),
        ("tspm", 5e-6),
        ("tbs", 231.0 * (INCH*INCH*INCH) / 256.0),
        ("oz", 231.0 * (INCH*INCH*INCH) / 128.0),
        ("cup", 231.0 * (INCH*INCH*INCH) / 16.0),
        ("pt us_pt", 231.0 * (INCH*INCH*INCH) / 8.0),
        ("uk_pt", 0.00056826125),
        ("qt", 231.0 * (INCH*INCH*INCH) / 4.0),
        ("uk_qt", 0.0011365225),
        ("gal", 231.0 * (INCH*INCH*INCH)),
        ("uk_gal", 0.00454609),
        ("+l L lt", 0.001),
        ("3+ang3 ang^3", 1e-30),
        ("barrel", 42.0 * 231.0 * (INCH*INCH*INCH)),
        ("bushel", 0.03523907016688),
        ("ft3 ft^3", 0.028316846592),
        ("in3 in^3", 0.000016387064),
        ("3+ly3 ly^3", (LY*LY*LY)),
        ("3+m3 m^3", 1.0),
        ("mi3 mi^3", 4168181825.440579584),
        ("yd3 yd^3", 0.764554857984),
        ("Nmi3 Nmi^3", 6352182208.0),
        ("Picapt3 Picapt^3 Pica3 Pica^3", (PICAPT*PICAPT*PICAPT)),
        ("GRT regton", 2.8316846592),
        ("MTON", 1.13267386368),
    ]),
    ("area", &[
        ("uk_acre", 4046.8564224),
        ("us_acre", 4046.872609874252),
        ("2+ang2 ang^2", 1e-20),
        ("+ar", 100.0),
        ("ft2 ft^2", 0.09290304),
        ("ha", 10000.0),
        ("in2 in^2", 0.00064516),
        ("2+ly2 ly^2", (LY*LY)),
        ("2+m2 m^2", 1.0),
        ("Morgen", 2500.0),
        ("mi2 mi^2", 2589988.110336),
        ("Nmi2 Nmi^2", 3429904.0),
        ("Picapt2 Pica2 Pica^2 Picapt^2", (PICAPT*PICAPT)),
        ("yd2 yd^2", 0.83612736),
    ]),
    ("information", &[
        ("b+bit", 1.0),
        ("b+byte", 8.0),
    ]),
    ("speed", &[
        ("admkn", 6080.0 * 0.3048 / 3600.0),
        ("kn", 1852.0 / 3600.0),
        ("+m/h m/hr", 1.0 / 3600.0),
        ("+m/s m/sec", 1.0),
        ("mph", 0.44704),
    ]),
];
#[rustfmt::skip]
const PREFIXES: [(&str, f64); 21] = [
    ("Y", 1e24), ("Z", 1e21), ("E", 1e18), ("P", 1e15), ("T", 1e12), ("G", 1e9), ("M", 1e6), ("k", 1e3), ("h", 100.0), ("da", 10.0), ("e", 10.0),
    ("d", 0.1), ("c", 0.01), ("m", 1e-3), ("u", 1e-6), ("n", 1e-9), ("p", 1e-12), ("f", 1e-15), ("a", 1e-18), ("z", 1e-21), ("y", 1e-24),
];
const BINARY: [&str; 8] = ["ki", "Mi", "Gi", "Ti", "Pi", "Ei", "Zi", "Yi"];
/// Where the temperatures' zeros are, in kelvins.
fn zero(name: &str) -> f64 {
    match name {
        "C" | "cel" | "Reau" => 273.15,
        "F" | "fah" => 459.67 * 5.0 / 9.0,
        _ => 0.0,
    }
}

#[derive(Clone, Copy)]
struct Unit {
    of: &'static str,
    size: f64,
    zero: f64,
}
/// Every unit by name, those with prefixes too; a unit's own name goes before another's with a prefix ("ft" isn't a femto-t).
static BY_NAME: LazyLock<HashMap<String, Unit>> = LazyLock::new(|| {
    let (mut plain, mut prefixed) = (HashMap::new(), HashMap::new());
    for (of, units) in UNITS {
        for (names, size) in *units {
            let (how, list) = names.split_once('+').map_or((None, *names), |(how, list)| (Some(how), list));
            for name in list.split(' ') {
                plain.insert(name.to_string(), Unit { of, size: *size, zero: zero(name) });
                let Some(how) = how else { continue };
                let power = if how == "2" { 2.0 } else if how == "3" { 3.0 } else { 1.0 };
                for (p, x) in PREFIXES {
                    prefixed.insert(format!("{p}{name}"), Unit { of, size: size * js::pow(x, power), zero: 0.0 });
                }
                if how == "b" {
                    for (i, p) in BINARY.iter().enumerate() {
                        prefixed.insert(format!("{p}{name}"), Unit { of, size: size * js::pow(1024.0, i as f64 + 1.0), zero: 0.0 });
                    }
                }
            }
        }
    }
    prefixed.extend(plain);
    prefixed
});

/// A number of one unit in another; None if either isn't a unit, or they measure different things.
pub fn convert(x: f64, from: &str, to: &str) -> Option<f64> {
    let (a, b) = (BY_NAME.get(from)?, BY_NAME.get(to)?);
    if a.of != b.of {
        return None;
    }
    if from == to {
        return Some(x);
    }
    let r = if a.of == "temperature" { (x * a.size + a.zero - b.zero) / b.size } else { x * a.size / b.size };
    Some(js::precise(r, 15))
}
