# Formula functions

Sapwood's formulas offer 473 of Excel's functions, Google Sheets' `ARRAYFORMULA`, and Sapwood's own (`ENTITY`, `ENTITIES`, `REFS`, `JSONLIST`, and `BLANK()`, a blank on purpose: an override written `=BLANK()` takes a value away). Names are Excel's, including the dotted ones (`STDEV.S`, `T.DIST.2T`) and the older ones they replaced (`STDEV`, `TINV`). Case doesn't matter.

## Arrays spill

A formula whose result is an array, like `=UNIQUE(Weapons!C2:C40)`, `=FILTER(A2:C50, C2:C50 > 30)`, `=SORT(...)`, `=SEQUENCE(10)` or a bare range `=A2:A9`, shows it in the cells below and to its right, as in Excel 365 and Google Sheets. The formula's own cell shows the top-left value.

- **The spilled cells hold nothing:** they show the array and formulas read them, but nothing is stored there, and they change as the array does.
- **`D2#`** is the whole array the formula in D2 spills, however big it is now: `=ROWS(D2#)`, `=SUM(D2#)`.
- **Where it spills:** anywhere on a scratch sheet. On a data sheet, only in rows that hold no data (column A empty, or a `#comment`), and never in columns A and B. A formula in an entity's row shows just the top-left value, since a field holds one value.
- **`#SPILL!`** means something is in the way: a typed cell, another formula's spill, or a row holding data. The formula spills again once it's cleared. The formula bar says which cell is in the way.
- **Not enough rows:** typing a formula whose array needs more rows or columns than the sheet has adds them. An array that grows later shows `#SPILL!` and says how many more it needs.
- **A spill that would land on what its formula reads** is `#CYCLE!`.

## Array mode

A few functions read their arguments in array mode, as do LAMBDA calculations. In array mode, operators work cell by cell: `A2:A9 > 30` is a column of TRUE/FALSE, and `A2:A9 * B2:B9` a column of products.
- **`FILTER`'s conditions:** `=FILTER(A2:A50, B2:B50 = "sword")`.
- **`SUMPRODUCT`:** `=SUMPRODUCT((B2:B50 = "sword") * C2:C50)`.
- **The arrays `MAP`, `REDUCE`, `SCAN`, `BYROW` and `BYCOL` take, and a LAMBDA's calculation:** `=MAP(A2:A9 * 2, LAMBDA(x, x + 1))`.
- **`ARRAYFORMULA(...)`, as in Google Sheets:** `=ARRAYFORMULA(A2:A9 * 2)` spills the products.

In array mode, functions work cell by cell too, as in Excel 365. A function given a range or array where it takes one value runs once for each cell: `=SUMPRODUCT(--ISNUMBER(B2:B9))` counts the numbers, `=SUMPRODUCT(1/COUNTIF(D2:D9, D2:D9))` counts the different values, and `=ARRAYFORMULA(VLOOKUP(D2:D4, Items!A:C, 3, FALSE))` looks up three.
- **Where a function takes a range** (`SUM`, `MAX`, `COUNTIF`'s range, `INDEX`'s array), it reads the range whole, as always.
- **The result's size** is that of the arrays read cell by cell, with a single row or column stretching to fit, as with operators. Past a smaller array's edge, the cells are `#N/A`. `CHOOSE({1,2}, A2:A9, C2:C9)` is 8 by 2: the ranges it gives back count too.

Elsewhere, an operator or function given a range where one value goes reads one cell of it, as below.

## Lists for list fields: JSONLIST

A field typed `list<…>` holds one value, so a formula can't fill it by spilling. Instead, in a list field's JSON cell, a formula returns the list as JSON text, and `JSONLIST` makes that text. Each element is checked as the field's type says, the list recalculates as what it reads changes, and the export has it.

- **`JSONLIST(value1, [value2, …])`** lists every value given, arrays row by row, as one flat JSON list: `=JSONLIST(A2:A9)`, `=JSONLIST(1, 2, 3)` is `[1,2,3]`.
- **Blanks are skipped**, so `FILTER`'s if-empty argument of `""` makes an empty list `[]`.
- **Text is quoted and escaped**, numbers stay numbers, TRUE and FALSE are `true` and `false`, and an entity (`ENTITY("w1")`) is its ID.
- **An error anywhere is the result**, as in `TEXTJOIN`.

A back-reference, the weapons whose `ammo` is this row's entity (its ID in B2):

```
=JSONLIST(FILTER(ENTITIES("Weapon"), ENTITIES("Weapon", "ammo") = B2, ""))
```

## Array constants and wildcards

- **Array constants** are written as in Excel: `{1, 2; 3, 4}`, with commas between columns and semicolons between rows. As in `=SUM({1,2,3})`, `VLOOKUP(x, {1,"a";2,"b"}, 2)` or `TEXTSPLIT(s, {",","-"})`. They hold numbers, text, TRUE/FALSE and errors, and every row is as long as the first.
- **Wildcards** match text as in Excel:
  - `*` is any run of characters, `?` any one, and `~*` or `~?` a literal one.
  - They work in criteria (`COUNTIF(range, "b*")`, `SUMIFS`, `"<>?x"`) and in exact lookups (`MATCH(x, r, 0)`, `VLOOKUP(x, t, 2, FALSE)`).
  - `XLOOKUP` and `XMATCH` take them only with match_mode 2, as in Excel.

## Formula and sheet info

- **`FORMULATEXT(A2)`** is the cell's formula as text, as the grid shows it there; `#N/A` if it holds none. **`ISFORMULA(A2)`** says whether it holds one. Either can read its own cell, which isn't a cycle.
- **`ISREF(x)`** is TRUE for a reference (`A2`, `B2:C9`, or a LET name for one). **`AREAS`** of a reference is 1: a reference here is always one area.
- **`SHEET()`** is the number of the formula's sheet. `SHEET(Items!A1)` or `SHEET("Items")` (`"DLC/Items"` for another pack's) gives another's. **`SHEETS()`** is how many there are.
  - They count only the sheets the formula's pack can reach: the root's first, in their order, then each pack's on the way down to its own. So a base-game formula's `SHEETS()` doesn't change when a DLC adds sheets.
  - They update as sheets are created, deleted, renamed or reordered.

## LET and LAMBDA

- **`LET(name, value, ..., calculation)`** names values for the calculation: `=LET(total, SUM(B2:B9), share, B2/total, ROUND(share, 2))`. Each value can use the names before it. Names ignore case, and a name hides a field of the same name in a validation rule.
- **`LAMBDA(x, y, calculation)`** is a function of your own, called with values for its parameters: `=LAMBDA(c, c*9/5+32)(A2)`, or named with LET: `=LET(f, LAMBDA(c, c*9/5+32), f(A2) - f(A3))`. It sees the names in scope where it was written.
  - A LAMBDA left uncalled is `#CALC!`: a cell can't hold one.
  - Parameters left out at the end are omitted, and `ISOMITTED(y)` tells: `=LAMBDA(x, y, IF(ISOMITTED(y), x, x + y))(5)` is 5.
  - Its calculation runs in array mode (below), as in Excel 365: `x * 2` of a range is a range.
  - There are no workbook-wide names, so a LAMBDA recurses only by being passed to itself: `=LET(fact, LAMBDA(self, n, IF(n <= 1, 1, n * self(self, n - 1))), fact(fact, 5))`. Calls nest at most 1,000 deep (`#NUM!`).
- **A name given a range stays a reference:** in `LET(r, A2:A9, ROWS(r))`, `r` is the cells, so `ROW`, `COUNTIF` and `SUMIF` take it as they take `A2:A9`.
- **The functions that take a LAMBDA**, as in Excel:
  - `MAP(array, ..., lambda)`: the LAMBDA on each cell, with the cells at the same place in the other arrays.
  - `REDUCE(initial, array, lambda(acc, v))`: one value, through every cell by rows. `SCAN` gives each step, in the array's shape.
  - `BYROW(array, lambda(row))` and `BYCOL(array, lambda(col))`: one value per row or column.
  - `MAKEARRAY(rows, cols, lambda(r, c))`: an array from its positions.
  - A LAMBDA that gives an array where one value goes is `#CALC!`. One that takes the wrong number of parameters is `#VALUE!`.
- **Calls are written in upper case:** `f(A2)` shows as `F(A2)`. Names ignore case, so this doesn't change what it does.

## Arguments left out

An argument can be left out between commas, as in `=PV(0.1, 10, -100, , 1)`. As in Excel, what it means depends on the function:

- **Most functions read it as a blank:** 0, FALSE or "". So `VLOOKUP(x, table, 2,)` matches exactly, `MATCH(x, range,)` is match type 0, and `IF(test, 1,)` is blank when false. In a list it counts: `COUNT(1,,2)` is 3, and `AND(TRUE,)` is FALSE.
- **Excel's newer functions take the default:**
  - `SEQUENCE(5,,10)` counts 10 to 14;
  - `SORT(range,,-1)` sorts descending by the first column;
  - `TAKE(A2:C9,,2)` takes every row of two columns;
  - the same holds for `DROP`, `EXPAND`, `XLOOKUP`, `FILTER`, the `.INTL` weekends and the `.MATH` roundings.
- **A few older functions with an optional flag or guess** take the default too: `LINEST(y, x,, TRUE)` fits with a constant, and `RATE`, `IRR` and `XIRR` start from their usual guess.

## A range where one value goes

A range given where a function or operator takes one value, as in `=ISNUMBER(C2:C50)` or `=C2:C50 * 2`, reads the range's cell in the formula's own row: implicit intersection, as in Google Sheets and Excel before 365. So a column-wide formula like `=C2:C50 * 2` on each row reads that row's C.

- **A row-shaped range** (`A20:H20`) gives the cell in the formula's own column.
- **A block** gives the cell in both the formula's row and its column.
- **No such cell** is `#VALUE!`, like `=A1:A6` written in row 10.
- **Rows and columns are matched by number**, even on another sheet.
- **Arrays a function makes** (`INDEX(A1:B6, 0, 1)`, `UNIQUE(...)`) give their first value where one value goes.

Excel 365 spills these into one result per cell instead, as Sapwood does only in array mode. Functions that take a range whole (`SUM`, `COUNTIF`'s range, `VLOOKUP`'s table, the D functions' database) are unaffected.

## Where they come from

- **Our own** ([functions.ts](../packages/core/src/formula/functions.ts)): the aggregates, logic (`AND`, `OR`, `XOR`), text, lookups (`COUNTIF`, `SUMIF`, `AVERAGEIF`, `COUNTIFS`, `SUMIFS`, `AVERAGEIFS`, `MAXIFS`, `MINIFS`, `INDEX`, `LOOKUP`, `XLOOKUP`, `XMATCH`, `ADDRESS`, `SUBTOTAL`), and anything that needs references or evaluates lazily (`IF`, `CHOOSE`, `SWITCH`, `IFERROR`), and formula and sheet info (`FORMULATEXT`, `ISFORMULA`, `ISREF`, `AREAS`, `SHEET`, `SHEETS`).
- **Dates and times** ([dates.ts](../packages/core/src/formula/dates.ts)): `DATE`, `DATEVALUE`, `TIME`, `TIMEVALUE`, `YEAR`…`SECOND`, `WEEKDAY`, `WEEKNUM`, `ISOWEEKNUM`, `EDATE`, `EOMONTH`, `DAYS`, `DAYS360`, `DATEDIF`, `YEARFRAC`, `NETWORKDAYS(.INTL)` and `WORKDAY(.INTL)`. They're written on UTC serial numbers, because formula.js's use the machine's time zone. Dates and durations in formulas, including duration literals like `=cooldown > 30s`, are described in DESIGN §5.3.
- **Statistics written on jStat** ([stats.ts](../packages/core/src/formula/stats.ts)): the t, χ², F, Poisson, negative binomial, hypergeometric and beta distributions, percentiles and quartiles, `TRIMMEAN`, `MODE.SNGL`, `ERF`, `CHISQ.TEST`, `F.TEST`, `Z.TEST`, `BESSELI`, `COMBINA`, `MULTINOMIAL`, `SERIESSUM`, `BINOM.DIST.RANGE` and the `BESSEL` functions. formula.js got these wrong for some valid inputs.
- **Complex numbers** ([complex.ts](../packages/core/src/formula/complex.ts)): `COMPLEX` and every `IM*` function, written in Excel's form (`"3-4i"`, `"1-i"`, `"2.5j"`), to 15 digits.
- **Money** ([finance.ts](../packages/core/src/formula/finance.ts)): `RATE`, `IRR`, `MIRR`, `XNPV`, `XIRR`, `FVSCHEDULE`, `DOLLARDE` and `DOLLARFR`; depreciation (`DB`, `DDB`, `SYD`, `VDB`); and securities on dates, on UTC serial numbers: coupon bonds (`PRICE`, `YIELD`, `DURATION`, `MDURATION`, `ACCRINT`, and the coupon dates `COUPPCD`, `COUPNCD`, `COUPNUM`, `COUPDAYBS`, `COUPDAYS`, `COUPDAYSNC`), securities paying at maturity (`PRICEMAT`, `YIELDMAT`, `ACCRINTM`), and discounted ones (`DISC`, `PRICEDISC`, `YIELDDISC`, `INTRATE`, `RECEIVED`, `TBILLEQ`, `TBILLPRICE`, `TBILLYIELD`).
- **Arrays and some text** ([arrays.ts](../packages/core/src/formula/arrays.ts)): `MMULT`, `FREQUENCY`, `LINEST` and `LOGEST` (with their statistics), `CHOOSECOLS`, `CHOOSEROWS`, `UNIQUE`, `SEQUENCE`, `FILTER`, `SORTBY`, `TOCOL`, `TOROW`, `WRAPROWS`, `WRAPCOLS`, `MDETERM`, `MINVERSE`, `PERCENTOF`, `TRIMRANGE`, `DOLLAR`, `FIXED`, `NUMBERVALUE` and `ERROR.TYPE`.
- **The LAMBDA functions** ([lambda.ts](../packages/core/src/formula/lambda.ts)): `MAP`, `REDUCE`, `SCAN`, `BYROW`, `BYCOL` and `MAKEARRAY`. `LET`, `LAMBDA` and `ISOMITTED` need the names in scope, so the engine evaluates them itself.
- **Newer text** ([text.ts](../packages/core/src/formula/text.ts)): `TEXTBEFORE`, `TEXTAFTER`, `TEXTSPLIT`, `REGEXTEST`, `REGEXEXTRACT`, `REGEXREPLACE`, `ARRAYTOTEXT`, `VALUETOTEXT`, `ENCODEURL` and `HYPERLINK` (which shows its name: a cell can't link anywhere). The `REGEX` functions use JavaScript's regular expressions, which are close to Excel's PCRE2 but not the same in every detail.
- **The rest, from [formula.js](https://github.com/formulajs/formulajs)** (MIT), through an adapter ([library.ts](../packages/core/src/formula/library.ts)). formula.js is close to Excel but not exact, so the adapter applies Excel's rules on the way in:
  - **Argument counts:** from IronCalc's table, in [library-arity.ts](../packages/core/src/formula/library-arity.ts). formula.js doesn't check them, so `REPT()` would give `""` rather than an error.
  - **Lists of numbers:** from a range, blanks, text and TRUE/FALSE are skipped; typed into the arguments, they're converted. formula.js counted them as 0.
  - **Text arguments:** a number is turned into text (`CODE(5)`).
  - **Array arguments:** a single value is a 1×1 array.
  - **Whole-number arguments:** truncated (`COMBIN(4, 1.5)` is `COMBIN(4, 1)`).
  - **TRUE/FALSE arguments:** any number counts, 0 being FALSE (a distribution's `cumulative`, a payment's `type`).
  - **Blanks and numeric text:** a blank cell is 0 where a number goes, and `"1.5"` is 1.5.

## Random numbers, fixed by their cell

`RAND()`, `RANDBETWEEN(bottom, top)` and `RANDARRAY([rows], [columns], [min], [max], [whole_number])` give numbers that look random but don't change:
- **Each cell has its own:** they come from the cell's identity, which stays the same as rows and columns are inserted, deleted or moved around it, so every recalculation and every export gives the same numbers. `RAND()-RAND()` isn't 0: each call in a formula has its own.
- **New numbers:** a formula copied or typed into another cell gets new ones. Editing a formula keeps its cell's.
- **The same workbook built twice gives the same numbers:** loot tables, test stats and placeholder data stay put.

## Not offered

A function left out on purpose gives `#NAME?` with the reason, in the formula bar and on hover ("NOW isn't offered: a formula gives the same result every time..."). A name that's no function at all says so ("There's no function SUMM").

- **`NOW` and `TODAY`.** An export must be the same every time. Type the date, or `DATE(year, month, day)`.
- **Odd-period bonds and French depreciation** (`ODDFPRICE`, `ODDFYIELD`, `ODDLPRICE`, `ODDLYIELD`, `AMORDEGRC`, `AMORLINC`): niche, and hard to match Excel's digits on. Ask if you need them.
- **Sheets-only functions** that reach outside the sheet (`QUERY`, `IMPORTXML`, `GOOGLEFINANCE`), and Excel's `INDIRECT` and `OFFSET`.

## Known gaps

- **`ROW` and `COLUMN` of a range** in array mode give its first row or column, where Excel gives one for each.
- **An argument left out in the middle** of the older statistics and ToolPak functions (`GCD(7,)`, `MROUND(2,)`) reads as 0. Excel's documentation doesn't say what it does there.
- **The database functions** (`DSUM`, `DMIN`, ...) don't follow Excel for criteria ranges that aren't laid out as a header row with conditions under it.

## TEXT's formats

`TEXT(value, format)` takes Excel's number formats ([numfmt.ts](../packages/core/src/formula/numfmt.ts)):
- **Numbers:**
  - `0`, `#` and `?` placeholders, and a thousands separator (`#,##0.00`);
  - commas after the digits that divide by 1,000 (`0.0,,` is millions), and `%`;
  - scientific notation (`0.00E+00`, and `##0.0E+0` in steps of three);
  - fractions (`# ?/?` closest with one digit, `?/8` in eighths).

  Rounding is half away from zero, in decimal, as in Excel: `TEXT(2.5, "0")` is 3 and `TEXT(1.005, "0.00")` is 1.01.
- **Dates and times:**
  - `yyyy`, `yy`, `m` to `mmmmm`, `d` to `dddd`;
  - `h`, `m` (minutes, next to `h` or `s`) and `s`, with `.00` for parts of a second;
  - `AM/PM` and `A/P`, and elapsed time (`[h]:mm`).

  The time is rounded to the smallest unit shown. Dates count from 1899-12-30, as everywhere here, and up to 9999-12-31.
- **Sections:**
  - positive; negative; zero; text (`#,##0;(#,##0);"-"`), the negative section without its minus sign;
  - conditions (`[>=1000]0,"k";0`);
  - `General` and `@`.
- **Text:**
  - in quotes or after `\`;
  - `_x` as a space, and `*x` as nothing;
  - `[$€-407]` as its symbol, and colours ignored.

A text value goes into the format's text section (`;;;"Name: "@`), or stays as it is; numeric text is formatted as its number.

## Inputs Excel rejects

Where Excel's documentation gives an error for an input, so do these, even where the library underneath would compute something:
- **Outside a function's domain:** `#NUM!`. For example `NORM.INV` of a probability outside (0, 1), `BETA.DIST` outside [A, B], a negative `GCD`, `BITAND` of a fraction, or `PPMT` for a period past the last.
- **Wrong kinds of value:** `#VALUE!`. For example `CHAR(0)`, `ROMAN(4000)`, `REPT("a", -1)`, text where TRUE/FALSE goes (`NORM.S.DIST(1, "x")`), or `AND("x")`.
- **Too few values:** `#DIV/0!`. `VAR.S(5)` needs two.
- **Ranges where Excel requires them:** `COUNTIF`, `SUMIF`, the `*IFS` and the database functions want a range or an array, not a typed value (`COUNTIF(3, 3)` is `#VALUE!`). `MATCH` looks along one row or column.
- **TRUE and FALSE:** Excel's own functions read a typed TRUE as 1 (`ABS(TRUE)` is 1). The ones that came from its Analysis ToolPak don't: `QUOTIENT`, `MROUND`, `GCD`, `EFFECT`, `ERF`, the `BESSEL`, `IM` and `BIN2`/`HEX2`/`DEC2` families, `ISEVEN`, the T-bill and discount securities, `XNPV`, `WORKDAY`, `YEARFRAC` and the rest give `#VALUE!`, as in Excel.
- **Size:** an array is at most a million cells (`MUNIT`, `EXPAND`, `SEQUENCE`, `MAKEARRAY`), and text at most 32,767 characters (`REPT`), as a cell holds in Excel.

`COUNTIFS`, `SUMIFS`, `AVERAGEIFS`, `MAXIFS` and `MINIFS` are written here, on `COUNTIF`'s criteria: formula.js's counted TRUE and blanks as numbers and missed blank cells.

## Precision

Results agree with Excel to about 15 significant digits. jStat, which the statistics are written on, stops at 7 to 10, so [precise.ts](../packages/core/src/formula/precise.ts) puts full-precision log-gamma, gamma and incomplete beta functions in its place: `GAMMA(1.5)` is √π/2, and the t, F and beta distributions and their inverses are exact to the last digit or two. `BESSELJ` and `BESSELY` are computed to full precision. `BESSELI` and `BESSELK` follow Excel's own approximations, which are good to about 8 digits: Excel's documented `BESSELK(1.5, 1)` is 0.277387804, where the true value is 0.2773878005.

## How they're checked

[IronCalc](https://github.com/ironcalc/IronCalc), a Rust spreadsheet engine that follows Excel, serves as the test oracle (a dev dependency).

- **[oracle.ts](../packages/core/src/formula/oracle.ts)** runs the same seeded random calls through both engines, over a sheet that mixes numbers, blanks, text and TRUE/FALSE.
- **[library.oracle.test.ts](../packages/core/src/formula/library.oracle.test.ts)** fails if any function gives a wrong answer, an error where IronCalc has a value, or a value where IronCalc has an error: for numbers, and for text, TRUE/FALSE and blank cells typed in.
- **Pools:** numbers only; dates; complex numbers; money (rates, prices, cash flows and their dates); LAMBDAs with arrays for them; and anything (ranges with blanks, text and TRUE/FALSE). Functions that make arrays are compared by a fingerprint: three of their cells and their shape.
- **Ranges where one value goes:** IronCalc spills them, as Excel 365 does, and a test cell shows the first value, so the oracle runs Sapwood with the same first-cell reading (`Engine.intersection`). engine.test.ts checks the real intersection.
- **IronCalc isn't always right.** Where it departs from Excel's documentation, the case is listed with its reason in `disputed()`. For example, it ignores TRUE and `"10"` typed into `STDEV.S`, which Excel counts, and its `ACCRINT` on actual/actual divides by the year's days, not each coupon period's.
- **[library.test.ts](../packages/core/src/formula/library.test.ts)** has hand-checked cases, mostly the examples in Excel's documentation.

To see how a function compares:

```
node packages/core/bench/library.oracle.ts 200 NORM.DIST STDEV.S
POOL=num SHOW=5 node packages/core/bench/library.oracle.ts 400
POOL=fin node packages/core/bench/library.oracle.ts 300 XIRR DDB
```

To make a held-back function available: fix it in library.ts (or write it by hand), take it off `NOT_YET`, and run the oracle until it's clean. After a formula.js or IronCalc update, regenerate the argument counts with `node packages/core/bench/library.arity.ts`.

## The full list

ABS, ACCRINT, ACCRINTM, ACOS, ACOSH, ACOT, ACOTH, ADDRESS, AGGREGATE, AND, ARABIC, AREAS, ARRAYTOTEXT, ASIN, ASINH, ATAN, ATAN2, ATANH, AVEDEV, AVERAGE, AVERAGEA, AVERAGEIF, AVERAGEIFS, BASE, BESSELI, BESSELJ, BESSELK, BESSELY, BETA.DIST, BETA.INV, BETADIST, BETAINV, BIN2DEC, BIN2HEX, BIN2OCT, BINOM.DIST, BINOM.DIST.RANGE, BINOM.INV, BINOMDIST, BITAND, BITLSHIFT, BITOR, BITRSHIFT, BITXOR, BYCOL, BYROW, CEILING, CEILING.MATH, CEILING.PRECISE, CHAR, CHIDIST, CHIINV, CHISQ.DIST, CHISQ.DIST.RT, CHISQ.INV, CHISQ.INV.RT, CHISQ.TEST, CHITEST, CHOOSE, CHOOSECOLS, CHOOSEROWS, CLEAN, CODE, COLUMN, COLUMNS, COMBIN, COMBINA, COMPLEX, CONCAT, CONCATENATE, CONFIDENCE, CONFIDENCE.NORM, CONFIDENCE.T, CONVERT, CORREL, COS, COSH, COT, COTH, COUNT, COUNTA, COUNTBLANK, COUNTIF, COUNTIFS, COUPDAYBS, COUPDAYS, COUPDAYSNC, COUPNCD, COUPNUM, COUPPCD, COVAR, COVARIANCE.P, COVARIANCE.S, CRITBINOM, CSC, CSCH, CUMIPMT, CUMPRINC, DATE, DATEDIF, DATEVALUE, DAVERAGE, DAY, DAYS, DAYS360, DB, DCOUNT, DCOUNTA, DDB, DEC2BIN, DEC2HEX, DEC2OCT, DECIMAL, DEGREES, DELTA, DEVSQ, DGET, DISC, DMAX, DMIN, DOLLAR, DOLLARDE, DOLLARFR, DPRODUCT, DROP, DSTDEV, DSTDEVP, DSUM, DURATION, DVAR, DVARP, EDATE, EFFECT, ENCODEURL, EOMONTH, ERF, ERF.PRECISE, ERFC, ERFC.PRECISE, ERROR.TYPE, EVEN, EXACT, EXP, EXPAND, EXPON.DIST, EXPONDIST, F.DIST, F.DIST.RT, F.INV, F.INV.RT, F.TEST, FACT, FACTDOUBLE, FALSE, FDIST, FILTER, FIND, FINV, FISHER, FISHERINV, FIXED, FLOOR, FLOOR.MATH, FLOOR.PRECISE, FORECAST, FORECAST.LINEAR, FORMULATEXT, FREQUENCY, FTEST, FV, FVSCHEDULE, GAMMA, GAMMA.DIST, GAMMA.INV, GAMMADIST, GAMMAINV, GAMMALN, GAMMALN.PRECISE, GAUSS, GCD, GEOMEAN, GESTEP, GROWTH, HARMEAN, HEX2BIN, HEX2DEC, HEX2OCT, HLOOKUP, HOUR, HSTACK, HYPERLINK, HYPGEOM.DIST, HYPGEOMDIST, IF, IFERROR, IFNA, IFS, IMABS, IMAGINARY, IMARGUMENT, IMCONJUGATE, IMCOS, IMCOSH, IMCOT, IMCSC, IMCSCH, IMDIV, IMEXP, IMLN, IMLOG10, IMLOG2, IMPOWER, IMPRODUCT, IMREAL, IMSEC, IMSECH, IMSIN, IMSINH, IMSQRT, IMSUB, IMSUM, IMTAN, INDEX, INT, INTERCEPT, INTRATE, IPMT, IRR, ISBLANK, ISERR, ISERROR, ISEVEN, ISFORMULA, ISLOGICAL, ISNA, ISNONTEXT, ISNUMBER, ISO.CEILING, ISODD, ISOMITTED, ISOWEEKNUM, ISPMT, ISREF, ISTEXT, KURT, LAMBDA, LARGE, LCM, LEFT, LEN, LET, LINEST, LN, LOG, LOG10, LOGEST, LOGINV, LOGNORM.DIST, LOGNORM.INV, LOGNORMDIST, LOOKUP, LOWER, MAKEARRAY, MAP, MATCH, MAX, MAXA, MAXIFS, MDETERM, MDURATION, MEDIAN, MID, MIN, MINA, MINIFS, MINUTE, MINVERSE, MIRR, MMULT, MOD, MODE, MODE.MULT, MODE.SNGL, MONTH, MROUND, MULTINOMIAL, MUNIT, N, NA, NEGBINOM.DIST, NEGBINOMDIST, NETWORKDAYS, NETWORKDAYS.INTL, NOMINAL, NORM.DIST, NORM.INV, NORM.S.DIST, NORM.S.INV, NORMDIST, NORMINV, NORMSDIST, NORMSINV, NOT, NPER, NPV, NUMBERVALUE, OCT2BIN, OCT2DEC, OCT2HEX, ODD, OR, PDURATION, PEARSON, PERCENTILE, PERCENTILE.EXC, PERCENTILE.INC, PERCENTOF, PERCENTRANK, PERCENTRANK.EXC, PERCENTRANK.INC, PERMUT, PERMUTATIONA, PHI, PI, PMT, POISSON, POISSON.DIST, POWER, PPMT, PRICE, PRICEDISC, PRICEMAT, PROB, PRODUCT, PROPER, PV, QUARTILE, QUARTILE.EXC, QUARTILE.INC, QUOTIENT, RADIANS, RAND, RANDARRAY, RANDBETWEEN, RANK, RANK.AVG, RANK.EQ, RATE, RECEIVED, REDUCE, REGEXEXTRACT, REGEXREPLACE, REGEXTEST, REPLACE, REPT, RIGHT, ROMAN, ROUND, ROUNDDOWN, ROUNDUP, ROW, ROWS, RRI, RSQ, SCAN, SEARCH, SEC, SECH, SECOND, SEQUENCE, SERIESSUM, SHEET, SHEETS, SIGN, SIN, SINH, SKEW, SKEW.P, SLN, SLOPE, SMALL, SORT, SORTBY, SQRT, SQRTPI, STANDARDIZE, STDEV, STDEV.P, STDEV.S, STDEVA, STDEVP, STDEVPA, STEYX, SUBSTITUTE, SUBTOTAL, SUM, SUMIF, SUMIFS, SUMPRODUCT, SUMSQ, SUMX2MY2, SUMX2PY2, SUMXMY2, SWITCH, SYD, T, T.DIST, T.DIST.2T, T.DIST.RT, T.INV, T.INV.2T, T.TEST, TAKE, TAN, TANH, TBILLEQ, TBILLPRICE, TBILLYIELD, TDIST, TEXT, TEXTAFTER, TEXTBEFORE, TEXTJOIN, TEXTSPLIT, TIME, TIMEVALUE, TINV, TOCOL, TOROW, TRANSPOSE, TREND, TRIM, TRIMMEAN, TRIMRANGE, TRUE, TRUNC, TTEST, TYPE, UNICHAR, UNICODE, UNIQUE, UPPER, VALUE, VALUETOTEXT, VAR, VAR.P, VAR.S, VARA, VARP, VARPA, VDB, VLOOKUP, VSTACK, WEEKDAY, WEEKNUM, WEIBULL, WEIBULL.DIST, WORKDAY, WORKDAY.INTL, WRAPCOLS, WRAPROWS, XIRR, XLOOKUP, XMATCH, XNPV, XOR, YEAR, YEARFRAC, YIELD, YIELDDISC, YIELDMAT, Z.TEST, ZTEST
