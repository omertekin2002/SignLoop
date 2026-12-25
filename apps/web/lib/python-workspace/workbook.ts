import { attribute, must, openZip, readXml, type Archive } from "./archive";

// Reads every sheet of an XLSX workbook as people see it: dates as dates, percentages as percentages.
// The reader of saved tasks (chat-runs/compute/workbook.ts) takes one small sheet and is pinned.

export type Sheet = { name: string; rows: string[][]; hidden: boolean; formulas: number; truncated: boolean };
export const SHEET_LIMITS = { sheets: 256, rows: 1_048_576, columns: 16_384, cells: 3_000_000 } as const;
/** Characters of a workbook that are kept as text, with one for every cell and row, empty ones included. A
 * cell takes a few bytes to name a long text that many share, so a file's size says nothing about this. */
const KEPT_CHARACTERS = 500_000;

/** Functions that reach outside the workbook or run something. */
const FORBIDDEN =
  /\b(?:WEBSERVICE|FILTERXML|CALL|REGISTER(?:\.ID)?|RTD|DDE|DDEAUTO|EXEC|IMPORTDATA|IMPORTXML|IMPORTHTML|IMPORTFEED|IMPORTRANGE|IMAGE|SQL\.REQUEST|HYPERLINK|INDIRECT|EVALUATE|FOPEN|FWRITE|RUN|FORMULA|STOCKHISTORY|COPILOT)\s*\(/i;
const FUNCTIONS = new Set(
  `ABS ACCRINT ADDRESS AND AVERAGE AVERAGEA AVERAGEIF AVERAGEIFS BYCOL BYROW CEILING CEILING.MATH CHAR CHOOSE CHOOSECOLS CHOOSEROWS CLEAN CODE COLUMN COLUMNS CONCAT CONCATENATE CORREL COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS CUMIPMT CUMPRINC DATE DATEDIF DATEVALUE DAY DAYS DAYS360 DB DDB DROP EDATE EOMONTH ERROR.TYPE EVEN EXACT EXP EXPAND FILTER FIND FIXED FLOOR FLOOR.MATH FORECAST FORECAST.LINEAR FREQUENCY FV GEOMEAN GROWTH HLOOKUP HOUR HSTACK IF IFERROR IFNA IFS INDEX INT INTERCEPT IPMT IRR ISBLANK ISERR ISERROR ISEVEN ISLOGICAL ISNA ISNONTEXT ISNUMBER ISODD ISOWEEKNUM ISTEXT LAMBDA LARGE LEFT LEN LET LINEST LN LOG LOG10 LOOKUP LOWER MAKEARRAY MAP MATCH MAX MAXA MAXIFS MEDIAN MID MIN MINA MINIFS MINUTE MIRR MOD MODE MODE.SNGL MONTH MROUND N NA NETWORKDAYS NETWORKDAYS.INTL NOT NOW NPER NPV NUMBERVALUE ODD OFFSET OR PERCENTILE PERCENTILE.EXC PERCENTILE.INC PERCENTRANK PI PMT POWER PPMT PRICE PRODUCT PROPER PV QUARTILE QUARTILE.EXC QUARTILE.INC QUOTIENT RAND RANDARRAY RANDBETWEEN RANK RANK.AVG RANK.EQ RATE REDUCE REPLACE REPT RIGHT ROMAN ROUND ROUNDDOWN ROUNDUP ROW ROWS RSQ SCAN SEARCH SECOND SEQUENCE SIGN SLN SLOPE SMALL SORT SORTBY SQRT STDEV STDEV.P STDEV.S STDEVA STDEVP SUBSTITUTE SUBTOTAL SUM SUMIF SUMIFS SUMPRODUCT SUMSQ SWITCH SYD T TAKE TEXT TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TIME TIMEVALUE TOCOL TODAY TOROW TRANSPOSE TREND TRIM TRIMMEAN TRUE FALSE TRUNC TYPE UNICHAR UNICODE UNIQUE UPPER VALUE VAR VAR.P VAR.S VLOOKUP VSTACK WEEKDAY WEEKNUM WORKDAY WORKDAY.INTL WRAPCOLS WRAPROWS XIRR XLOOKUP XMATCH XNPV XOR YEAR YEARFRAC YIELD AGGREGATE SUMX2MY2 SUMX2PY2 SUMXMY2`.split(" "),
);

/** Refuses a formula that calls out, names another file, or uses a function nobody has looked at. */
export function checkFormula(formula: string) {
  // Text in quotes is data. A quoted sheet name may still name another workbook.
  const code = formula.normalize("NFKC").replace(/"(?:[^"]|"")*"/g, '""');
  must(!FORBIDDEN.test(code), "The workbook has a formula that reaches outside it. Write the value instead.");
  must(!/\[[^\]]*\]\s*[^\],\s]*'?!|\|\s*'?[^!]*!/.test(code), "The workbook has a formula that refers to another file.");
  for (const [, name] of code.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) {
    const known = name!.toUpperCase().replace(/^(?:_XLFN\.|_XLWS\.)+/, "");
    must(FUNCTIONS.has(known), `The workbook uses the function ${known}, which cannot be shared. Write its value instead.`);
  }
}

const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
type Format = "plain" | "date" | "percent";
type Style = { format: Format; bold: boolean };

function formats(archive: Archive): Style[] {
  if (!archive.has("xl/styles.xml")) return [];
  const custom = new Map<number, string>();
  const styles: Style[] = [];
  /** Whether each font is bold. */
  const fonts: boolean[] = [];
  readXml(archive.read("xl/styles.xml"), {
    open(tag, parents) {
      if (tag.local === "numFmt") custom.set(Number(attribute(tag, "numFmtId")), (attribute(tag, "formatCode") ?? "").slice(0, 255));
      if (tag.local === "font" && parents.at(-1) === "fonts") fonts.push(false);
      if (tag.local === "b" && parents.at(-1) === "font" && parents.at(-2) === "fonts")
        fonts[fonts.length - 1] = !/^(?:0|false)$/.test(attribute(tag, "val") ?? "");
      if (tag.local !== "xf" || parents.at(-1) !== "cellXfs") return;
      const id = Number(attribute(tag, "numFmtId") ?? 0);
      const code = (custom.get(id) ?? "").replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
      styles.push({
        format: id === 9 || id === 10 || code.includes("%") ? "percent" : DATE_IDS.has(id) || /[dmyhs]/i.test(code) ? "date" : "plain",
        bold: fonts[Number(attribute(tag, "fontId") ?? 0)] === true,
      });
    },
  });
  return styles;
}

function shared(archive: Archive): string[] {
  if (!archive.has("xl/sharedStrings.xml")) return [];
  const values: string[] = [];
  let now = "";
  readXml(archive.read("xl/sharedStrings.xml"), {
    open: ({ local }) => {
      if (local === "si") now = "";
    },
    text: (value, parents) => {
      if (parents.at(-1) === "t" && !parents.includes("rPh")) now += value;
    },
    close: (name) => {
      if (name === "si") values.push(now);
    },
  });
  return values;
}

const tidy = (value: number) => String(Number(value.toPrecision(15)));
function show(value: string, format: Format, from1904: boolean): string {
  const number = Number(value);
  if (!value || !Number.isFinite(number)) return value;
  if (format === "percent") return `${tidy(number * 100)}%`;
  if (format !== "date") return value;
  const days = number + (from1904 ? 1_462 : 0);
  if (days < 0 || days > 2_958_465) return value;
  // The format counts a 29 February 1900 that never was.
  const date = new Date(Date.UTC(1899, 11, days < 60 ? 31 : 30) + Math.round(days * 86_400) * 1000);
  const [day, time] = date.toISOString().split("T") as [string, string];
  return days < 1 ? time.slice(0, 8) : Number.isInteger(days) ? day : `${day} ${time.slice(0, 8)}`;
}

const columnOf = (reference: string) =>
  [...(/^[A-Z]+/.exec(reference)?.[0] ?? "")].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** One cell for a preview, as people see it. */
export type SeenCell = { sheet: number; row: number; column: number; text: string; formula: string; bold: boolean };

/** `rows` of each sheet up to `keep`, within KEPT_CHARACTERS for all of them; every cell and formula is
 * read and checked in any case. */
export function readWorkbook(data: Buffer, keep = 2_000, onCell?: (cell: SeenCell) => void): Sheet[] {
  const archive = openZip(data);
  const targets = new Map<string, string>();
  readXml(archive.read("xl/_rels/workbook.xml.rels"), {
    open(tag) {
      const target = attribute(tag, "Target") ?? "";
      if (tag.local === "Relationship")
        targets.set(attribute(tag, "Id") ?? "", target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`);
    },
  });
  const named: { name: string; path: string; hidden: boolean }[] = [];
  let from1904 = false;
  let formula = "";
  readXml(archive.read("xl/workbook.xml"), {
    open(tag) {
      if (tag.local === "workbookPr") from1904 = /^(?:1|true)$/.test(attribute(tag, "date1904") ?? "");
      if (tag.local === "definedName") formula = "";
      if (tag.local !== "sheet") return;
      const relation = Object.values(tag.attributes).find(({ local, prefix }) => local === "id" && prefix)?.value ?? "";
      const path = targets.get(relation);
      must(path && archive.has(path), "The workbook names a sheet it does not have.");
      named.push({ name: attribute(tag, "name") ?? "", path, hidden: (attribute(tag, "state") ?? "visible") !== "visible" });
    },
    text(value, parents) {
      if (parents.at(-1) === "definedName") formula += value;
    },
    close(name) {
      if (name === "definedName") checkFormula(formula);
    },
  });
  must(named.length && named.length <= SHEET_LIMITS.sheets, "The workbook has no sheets, or too many.");
  const styles = formats(archive);
  const strings = shared(archive);
  let cells = 0;
  let left = KEPT_CHARACTERS;
  return named.map(({ name, path, hidden }, sheet) => {
    const rows: string[][] = [];
    let row = -1;
    /** Where a cell without a reference of its own stands: after the one before it, even a blank one. */
    let next = 0;
    let cell: { column: number; type: string; style: number; value: string; formula: string; inline: string } | null = null;
    let formulas = 0;
    let truncated = false;
    let rule = "";
    readXml(archive.read(path), {
      open(tag) {
        if (tag.local === "row") {
          row = Number(attribute(tag, "r") ?? row + 2) - 1;
          next = 0;
        } else if (tag.local === "c") {
          cells += 1;
          must(cells <= SHEET_LIMITS.cells, "The workbook has too many cells.");
          const reference = attribute(tag, "r") ?? "";
          cell = {
            column: reference ? columnOf(reference) : next,
            type: attribute(tag, "t") ?? "n",
            style: Number(attribute(tag, "s") ?? 0),
            value: "", formula: "", inline: "",
          };
          must(row >= 0 && row < SHEET_LIMITS.rows && cell.column >= 0 && cell.column < SHEET_LIMITS.columns, "The workbook has a cell outside its sheet.");
          next = cell.column + 1;
        } else if (/^formula[12]?$/.test(tag.local)) rule = "";
      },
      text(value, parents) {
        const at = parents.at(-1);
        if (/^formula[12]?$/.test(at ?? "")) rule += value;
        else if (cell && at === "v") cell.value += value;
        else if (cell && at === "f") cell.formula += value;
        else if (cell && at === "t" && !parents.includes("rPh")) cell.inline += value;
      },
      close(closed) {
        if (/^formula[12]?$/.test(closed)) checkFormula(rule);
        if (closed !== "c" || !cell) return;
        const { column, type, style, value, inline, formula } = cell;
        if (cell.formula) {
          formulas += 1;
          checkFormula(cell.formula);
        }
        const text =
          type === "s" ? (strings[Number(value)] ?? "")
          : type === "inlineStr" ? inline
          : type === "b" ? (value === "1" ? "TRUE" : "FALSE")
          : type === "n" && value ? show(value, styles[style]?.format ?? "plain", from1904)
          // A formula nobody has calculated is shown as itself. That says nothing about its value.
          : value || (cell.formula ? `=${cell.formula}` : "");
        cell = null;
        if (!text) return;
        onCell?.({ sheet, row, column, text, formula, bold: styles[style]?.bold === true });
        // What this cell adds, the empty rows and cells before it included.
        const gaps = Math.max(0, row + 1 - rows.length) + Math.max(1, column + 1 - (rows[row]?.length ?? 0));
        if (row >= keep || column >= 256 || gaps >= left) {
          truncated = true;
          return;
        }
        left -= gaps;
        while (rows.length <= row) rows.push([]);
        const line = rows[row]!;
        while (line.length < column) line.push("");
        line[column] = text.length > left ? text.slice(0, left) : text;
        if (text.length > left) truncated = true;
        left = Math.max(0, left - text.length);
      },
    });
    return { name, rows, hidden, formulas, truncated };
  });
}
