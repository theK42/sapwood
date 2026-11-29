# Formula functions

Sapwood's formulas offer 348 of Excel's functions, plus its own (`ENTITY`, `ENTITIES`, `REFS`). Names are Excel's, including the dotted ones (`STDEV.S`, `T.DIST.2T`) and the older ones they replaced (`STDEV`, `TINV`). Case doesn't matter.

## Where they come from

- **Our own** ([functions.ts](../packages/core/src/formula/functions.ts)): the aggregates, logic, text, lookups, and anything that needs references or evaluates lazily (`IF`, `CHOOSE`, `SWITCH`, `IFERROR`).
- **Dates and times** ([dates.ts](../packages/core/src/formula/dates.ts)): `DATE`, `DATEVALUE`, `TIME`, `TIMEVALUE`, `YEAR`…`SECOND`, `WEEKDAY`, `WEEKNUM`, `ISOWEEKNUM`, `EDATE`, `EOMONTH`, `DAYS`, `DAYS360`, `DATEDIF`, `YEARFRAC`, `NETWORKDAYS(.INTL)` and `WORKDAY(.INTL)`. They're written on UTC serial numbers, because formula.js's use the machine's time zone. Dates and durations in formulas, including duration literals like `=cooldown > 30s`, are described in DESIGN §5.3.
- **Statistics written on jStat** ([stats.ts](../packages/core/src/formula/stats.ts)): the t, χ², F, Poisson and negative binomial distributions, percentiles and quartiles, `TRIMMEAN`, `MODE.SNGL` and `ERF`. formula.js got these wrong for some valid inputs.
- **The rest, from [formula.js](https://github.com/formulajs/formulajs)** (MIT), through an adapter ([library.ts](../packages/core/src/formula/library.ts)). formula.js is close to Excel but not exact, so the adapter applies Excel's rules on the way in:
  - **Argument counts:** from IronCalc's table, in [library-arity.ts](../packages/core/src/formula/library-arity.ts). formula.js doesn't check them, so `REPT()` would give `""` rather than an error.
  - **Lists of numbers:** from a range, blanks, text and TRUE/FALSE are skipped; typed into the arguments, they're converted. formula.js counted them as 0.
  - **Text arguments:** a number is turned into text (`CODE(5)`).
  - **Array arguments:** a single value is a 1×1 array.
  - **Whole-number arguments:** truncated (`COMBIN(4, 1.5)` is `COMBIN(4, 1)`).
  - **TRUE/FALSE arguments:** any number counts, 0 being FALSE (a distribution's `cumulative`, a payment's `type`).

## Not offered

- **Financial functions that take dates** (`XNPV`, `XIRR`, `ACCRINT`, `COUPDAYS`, `DISC`, `PRICEDISC`, `TBILLEQ`, `TBILLPRICE`, `TBILLYIELD`). formula.js reads dates in the machine's time zone, so these wait until they're checked like the rest.
- **Volatile functions** (`NOW`, `TODAY`, `RAND`, `RANDBETWEEN`). An export must be the same every time.
- **Held back until fixed.** formula.js gives wrong answers for valid input in these (`NOT_YET` in library.ts):
  - **Complex numbers:** `IM*`, `COMPLEX`.
  - **Depreciation and cash flows:** `DB`, `DDB`, `SYD`, `IRR`, `MIRR`, `FVSCHEDULE`.
  - **Number formatting:** `DOLLAR`, `DOLLARDE`, `FIXED`, `NUMBERVALUE`.
  - **Combinatorics and series:** `COMBINA`, `MULTINOMIAL`, `SERIESSUM`, `BINOM.DIST.RANGE`.
  - **Distributions and tests:** `BETADIST`, `HYPGEOM.DIST`, `HYPGEOMDIST`, `BESSELI`, `F.TEST`, `FTEST`, `Z.TEST`, `ZTEST`.
  - **Array results:** `MMULT`, `FREQUENCY`, `LINEST`, `LOGEST`, `CHOOSECOLS`, `CHOOSEROWS`.
- **Wrong in formula.js, not yet rewritten:** `UNIQUE` returns its input unchanged. `ERROR.TYPE` can't tell some of our errors apart.
- **Sheets-only functions** that reach outside the sheet (`QUERY`, `IMPORTXML`, `GOOGLEFINANCE`), and Excel's `INDIRECT` and `OFFSET`.

## Known gaps

- **Array results** show their top-left value: a cell holds one value until spilling is built. They still work inside other functions (`SUM(SORT(...))`, `INDEX(TRANSPOSE(...), 2)`).
- **Omitted arguments** (`PV(r, n, p, , 0)`) don't parse yet.
- **Too lenient:** about 80 functions, mostly distributions, return a number for some inputs that Excel rejects with `#NUM!`.
- **Precision:** the Bessel, gamma, t and F functions agree with Excel to about 8 significant digits, not 15.

## How they're checked

[IronCalc](https://github.com/ironcalc/IronCalc), a Rust spreadsheet engine that follows Excel, serves as the test oracle (a dev dependency).

- **[oracle.ts](../packages/core/src/formula/oracle.ts)** runs the same seeded random calls through both engines, over a sheet that mixes numbers, blanks, text and TRUE/FALSE.
- **[library.oracle.test.ts](../packages/core/src/formula/library.oracle.test.ts)** fails if any function gives a wrong answer for numbers, or an error where IronCalc has a value.
- **IronCalc isn't always right.** Where it departs from Excel's documentation, the case is listed with its reason in `disputed()`. For example, it ignores TRUE and `"10"` typed into `STDEV.S`, which Excel counts.
- **[library.test.ts](../packages/core/src/formula/library.test.ts)** has hand-checked cases, mostly the examples in Excel's documentation.

To see how a function compares:

```
node packages/core/bench/library.oracle.ts 200 NORM.DIST STDEV.S
POOL=num SHOW=5 node packages/core/bench/library.oracle.ts 400
```

To make a held-back function available: fix it in library.ts (or write it in stats.ts), take it off `NOT_YET`, and run the oracle until it's clean. After a formula.js or IronCalc update, regenerate the argument counts with `node packages/core/bench/library.arity.ts`.

## The full list

ABS, ACOS, ACOSH, ACOT, ACOTH, AGGREGATE, AND, ARABIC, ASIN, ASINH, ATAN, ATAN2, ATANH, AVEDEV, AVERAGE, AVERAGEA, AVERAGEIF, AVERAGEIFS, BASE, BESSELJ, BESSELK, BESSELY, BETA.DIST, BETA.INV, BETAINV, BIN2DEC, BIN2HEX, BIN2OCT, BINOM.DIST, BINOM.INV, BINOMDIST, BITAND, BITLSHIFT, BITOR, BITRSHIFT, BITXOR, CEILING, CEILING.MATH, CEILING.PRECISE, CHAR, CHIDIST, CHIINV, CHISQ.DIST, CHISQ.DIST.RT, CHISQ.INV, CHISQ.INV.RT, CHISQ.TEST, CHITEST, CHOOSE, CLEAN, CODE, COLUMN, COLUMNS, COMBIN, CONCAT, CONCATENATE, CONFIDENCE, CONFIDENCE.NORM, CONFIDENCE.T, CONVERT, CORREL, COS, COSH, COT, COTH, COUNT, COUNTA, COUNTBLANK, COUNTIF, COUNTIFS, COVAR, COVARIANCE.P, COVARIANCE.S, CRITBINOM, CSC, CSCH, CUMIPMT, CUMPRINC, DATE, DATEDIF, DATEVALUE, DAVERAGE, DAY, DAYS, DAYS360, DCOUNT, DCOUNTA, DEC2BIN, DEC2HEX, DEC2OCT, DECIMAL, DEGREES, DELTA, DEVSQ, DGET, DMAX, DMIN, DOLLARFR, DPRODUCT, DROP, DSTDEV, DSTDEVP, DSUM, DVAR, DVARP, EDATE, EFFECT, EOMONTH, ERF, ERF.PRECISE, ERFC, EVEN, EXACT, EXP, EXPAND, EXPON.DIST, EXPONDIST, F.DIST, F.DIST.RT, F.INV, F.INV.RT, FACT, FACTDOUBLE, FALSE, FDIST, FIND, FINV, FISHER, FISHERINV, FLOOR, FLOOR.MATH, FLOOR.PRECISE, FORECAST, FV, GAMMA, GAMMA.DIST, GAMMA.INV, GAMMADIST, GAMMAINV, GAMMALN, GAMMALN.PRECISE, GAUSS, GCD, GEOMEAN, GESTEP, GROWTH, HARMEAN, HEX2BIN, HEX2DEC, HEX2OCT, HLOOKUP, HOUR, HSTACK, IF, IFERROR, IFNA, IFS, INDEX, INT, INTERCEPT, IPMT, ISBLANK, ISERR, ISERROR, ISEVEN, ISLOGICAL, ISNA, ISNONTEXT, ISNUMBER, ISO.CEILING, ISODD, ISOWEEKNUM, ISPMT, ISTEXT, KURT, LARGE, LCM, LEFT, LEN, LN, LOG, LOG10, LOGINV, LOGNORM.DIST, LOGNORM.INV, LOGNORMDIST, LOOKUP, LOWER, MATCH, MAX, MAXA, MAXIFS, MEDIAN, MID, MIN, MINA, MINIFS, MINUTE, MOD, MODE, MODE.MULT, MODE.SNGL, MONTH, MROUND, MUNIT, N, NA, NEGBINOM.DIST, NEGBINOMDIST, NETWORKDAYS, NETWORKDAYS.INTL, NOMINAL, NORM.DIST, NORM.INV, NORM.S.DIST, NORM.S.INV, NORMDIST, NORMINV, NORMSDIST, NORMSINV, NOT, NPER, NPV, OCT2BIN, OCT2DEC, OCT2HEX, ODD, OR, PDURATION, PEARSON, PERCENTILE, PERCENTILE.EXC, PERCENTILE.INC, PERCENTRANK.EXC, PERCENTRANK.INC, PERMUT, PERMUTATIONA, PHI, PI, PMT, POISSON, POISSON.DIST, POWER, PPMT, PROB, PRODUCT, PROPER, PV, QUARTILE, QUARTILE.EXC, QUARTILE.INC, QUOTIENT, RADIANS, RANK, RANK.AVG, RANK.EQ, RATE, REPLACE, REPT, RIGHT, ROMAN, ROUND, ROUNDDOWN, ROUNDUP, ROW, ROWS, RRI, RSQ, SEARCH, SEC, SECH, SECOND, SIGN, SIN, SINH, SKEW, SKEW.P, SLN, SLOPE, SMALL, SORT, SQRT, SQRTPI, STANDARDIZE, STDEV, STDEV.P, STDEV.S, STDEVA, STDEVP, STDEVPA, STEYX, SUBSTITUTE, SUBTOTAL, SUM, SUMIF, SUMIFS, SUMPRODUCT, SUMSQ, SUMX2MY2, SUMX2PY2, SUMXMY2, SWITCH, T, T.DIST, T.DIST.2T, T.DIST.RT, T.INV, T.INV.2T, T.TEST, TAKE, TAN, TANH, TDIST, TEXT, TEXTJOIN, TIME, TIMEVALUE, TINV, TRANSPOSE, TREND, TRIM, TRIMMEAN, TRUE, TRUNC, TTEST, TYPE, UNICHAR, UNICODE, UPPER, VALUE, VAR, VAR.P, VAR.S, VARA, VARP, VARPA, VLOOKUP, VSTACK, WEEKDAY, WEEKNUM, WEIBULL, WEIBULL.DIST, WORKDAY, WORKDAY.INTL, XLOOKUP, XOR, YEAR, YEARFRAC
