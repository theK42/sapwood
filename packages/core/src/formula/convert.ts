// CONVERT's units, as Excel's documentation lists them.

const INCH = 0.0254;
const PICAPT = INCH / 72;
const YEAR = 31_557_600;
const LY = 9.46073047258e15; // a light-year: 299,792,458 m/s for a Julian year
const GRAVITY = 9.80665;
const POUND = 0.45359237;

/**
 * What each unit measures, its names, and how many of the measure's own unit it is. Names after
 * a "+" take metric prefixes ("km"); after "2+" and "3+", squared and cubed with their unit (a km2 is
 * a million m2); after "b+", binary ones too ("Mibyte").
 */
const UNITS: Record<string, [names: string, size: number][]> = {
  mass: [
    ["+g", 1], ["sg", 14593.902937206363], ["lbm", POUND * 1000], ["+u", 1.660538782e-24], ["ozm", (POUND * 1000) / 16], ["grain", 0.06479891], ["cwt shweight", POUND * 1e5],
    ["uk_cwt lcwt hweight", POUND * 112e3], ["stone", POUND * 14e3], ["ton", POUND * 2e6], ["uk_ton LTON brton", POUND * 2240e3],
  ],
  length: [
    ["+m", 1], ["mi", 1609.344], ["Nmi", 1852], ["in", INCH], ["ft", 0.3048], ["yd", 0.9144], ["+ang", 1e-10], ["ell", 1.143], ["+ly", LY], ["+parsec pc", 3.085677581491367e16],
    ["Picapt Pica", PICAPT], ["pica", INCH / 6], ["survey_mi", 6336000 / 3937],
  ],
  time: [["yr", YEAR], ["day d", 86400], ["hr", 3600], ["mn min", 60], ["+sec s", 1]],
  pressure: [["+Pa p", 1], ["+atm at", 101325], ["+mmHg", 133.322], ["psi", 6894.757293168361], ["+Torr", 101325 / 760]],
  force: [["+N", 1], ["+dyn dy", 1e-5], ["lbf", POUND * GRAVITY], ["+pond", GRAVITY / 1000]],
  energy: [
    ["+J", 1], ["+e", 1e-7], ["+c", 4.184], ["+cal", 4.1868], ["+eV ev", 1.602176487e-19], ["HPh hh", POUND * GRAVITY * 0.3048 * 550 * 3600], ["+Wh wh", 3600],
    ["flb", POUND * GRAVITY * 0.3048], ["BTU btu", 1055.05585262],
  ],
  power: [["HP h", POUND * GRAVITY * 0.3048 * 550], ["PS", 735.49875], ["+W w", 1]],
  magnetism: [["+T", 1], ["+ga", 1e-4]],
  temperature: [["C cel", 1], ["F fah", 5 / 9], ["+K kel", 1], ["Rank", 5 / 9], ["Reau", 1.25]],
  volume: [
    ["tsp", 231 * INCH ** 3 / 768], ["tspm", 5e-6], ["tbs", 231 * INCH ** 3 / 256], ["oz", 231 * INCH ** 3 / 128], ["cup", 231 * INCH ** 3 / 16], ["pt us_pt", 231 * INCH ** 3 / 8], ["uk_pt", 0.00056826125],
    ["qt", 231 * INCH ** 3 / 4], ["uk_qt", 0.0011365225], ["gal", 231 * INCH ** 3], ["uk_gal", 0.00454609], ["+l L lt", 0.001], ["3+ang3 ang^3", 1e-30], ["barrel", 42 * 231 * INCH ** 3], ["bushel", 0.03523907016688],
    ["ft3 ft^3", 0.028316846592], ["in3 in^3", 0.000016387064], ["3+ly3 ly^3", LY ** 3], ["3+m3 m^3", 1], ["mi3 mi^3", 4168181825.440579584], ["yd3 yd^3", 0.764554857984], ["Nmi3 Nmi^3", 6352182208],
    ["Picapt3 Picapt^3 Pica3 Pica^3", PICAPT ** 3], ["GRT regton", 2.8316846592], ["MTON", 1.13267386368],
  ],
  area: [
    ["uk_acre", 4046.8564224], ["us_acre", 4046.872609874252], ["2+ang2 ang^2", 1e-20], ["+ar", 100], ["ft2 ft^2", 0.09290304], ["ha", 10000], ["in2 in^2", 0.00064516], ["2+ly2 ly^2", LY ** 2], ["2+m2 m^2", 1],
    ["Morgen", 2500], ["mi2 mi^2", 2589988.110336], ["Nmi2 Nmi^2", 3429904], ["Picapt2 Pica2 Pica^2 Picapt^2", PICAPT ** 2], ["yd2 yd^2", 0.83612736],
  ],
  information: [["b+bit", 1], ["b+byte", 8]],
  speed: [["admkn", 6080 * 0.3048 / 3600], ["kn", 1852 / 3600], ["+m/h m/hr", 1 / 3600], ["+m/s m/sec", 1], ["mph", 0.44704]],
};
const PREFIXES: Record<string, number> = {
  Y: 1e24, Z: 1e21, E: 1e18, P: 1e15, T: 1e12, G: 1e9, M: 1e6, k: 1e3, h: 100, da: 10, e: 10, d: 0.1, c: 0.01, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18, z: 1e-21, y: 1e-24,
};
const BINARY: Record<string, number> = { Yi: 2 ** 80, Zi: 2 ** 70, Ei: 2 ** 60, Pi: 2 ** 50, Ti: 2 ** 40, Gi: 2 ** 30, Mi: 2 ** 20, ki: 2 ** 10 };
/** Where the temperatures' zeros are, in kelvins. */
const ZEROS: Record<string, number> = { C: 273.15, cel: 273.15, F: 459.67 * 5 / 9, fah: 459.67 * 5 / 9, Reau: 273.15 };

interface Unit {
  of: string;
  size: number;
  zero: number;
}
/** Every unit by name, those with prefixes too; a unit's own name goes before another's with a prefix ("ft" isn't a femto-t). */
const BY_NAME = (() => {
  const plain = new Map<string, Unit>();
  const prefixed = new Map<string, Unit>();
  for (const [of, units] of Object.entries(UNITS))
    for (const [names, size] of units) {
      const [, how, list] = /^((?:[23b]?\+)?)(.*)$/.exec(names)!;
      for (const name of list!.split(" ")) {
        plain.set(name, { of, size, zero: ZEROS[name] ?? 0 });
        if (!how) continue;
        const power = how === "2+" ? 2 : how === "3+" ? 3 : 1;
        for (const [p, x] of Object.entries(PREFIXES)) prefixed.set(p + name, { of, size: size * x ** power, zero: 0 });
        if (how === "b+") for (const [p, x] of Object.entries(BINARY)) prefixed.set(p + name, { of, size: size * x, zero: 0 });
      }
    }
  return new Map([...prefixed, ...plain]);
})();

/** A number of one unit in another; null if either isn't a unit, or they measure different things. */
export function convert(x: number, from: string, to: string): number | null {
  const a = BY_NAME.get(from);
  const b = BY_NAME.get(to);
  if (!a || !b || a.of !== b.of) return null;
  if (a === b || from === to) return x;
  const r = a.of === "temperature" ? (x * a.size + a.zero - b.zero) / b.size : (x * a.size) / b.size;
  return Number(r.toPrecision(15));
}
