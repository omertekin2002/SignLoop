import {
  MAX_CHAT_FILE_TEXT,
  MAX_CHAT_GENERATED_FILE_BYTES,
} from "@/lib/chat-files-constants";

// One visible table, columns A–Z. All the bounds also apply after decoding and
// expanding shared strings. Values remain strings so IDs such as 0007 survive.
export const MAX_ROWS = 1_000;
export const MAX_COLUMNS = 26;
export const MAX_CELLS = 10_000;
export const MAX_CELL = 4096;
export type Table = {
  format: "csv" | "xlsx";
  rows: string[][];
  formulas: Map<string, string>;
  numericCells: Set<string>;
};
export type Report = {
  name: string;
  calculation?: {
    heading: string;
    left: number;
    operator: "+" | "-" | "*" | "/";
    right: number;
  };
  totalColumn?: number;
};

/** Derive the types and formulas for original cells exclusively from the
 * validated input. The script can supply values but no new expressions. */
export function renderSpec(report: Report, source: Table) {
  return {
    ...report,
    numericCells: [...source.numericCells],
    sourceFormulas: Object.fromEntries(source.formulas),
  };
}

export class TableError extends Error {}
export function requireTable(
  ok: unknown,
  reason = "Invalid or unsupported spreadsheet.",
): asserts ok {
  if (!ok) throw new TableError(reason);
}
export const utf8 = (data: Buffer) =>
  new TextDecoder("utf-8", { fatal: true }).decode(data);
export function checkSize(data: Buffer) {
  requireTable(
    data.length > 0 && data.length <= MAX_CHAT_GENERATED_FILE_BYTES,
    "Use a non-empty file of at most 1 MB.",
  );
}
export function column(index: number) {
  requireTable(Number.isInteger(index) && index >= 0 && index < MAX_COLUMNS);
  return String.fromCharCode(65 + index);
}
const numberPattern =
  /^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,17})?(?:[Ee][+-]?\d{1,2})?$/;
// Compare decimal identity across spellings (1.50, 15e-1). An amount whose
// significant digits would silently disappear in a JS number is unsupported.
function decimalIdentity(value: string) {
  const [mantissa, exponent] = value.toLowerCase().split("e");
  const [whole, fraction = ""] = mantissa!.replace(/^-/, "").split(".");
  const raw = (whole + fraction).replace(/^0+/, "");
  if (!raw) return "0";
  const digits = raw.replace(/0+$/, "");
  return (
    (value.startsWith("-") ? "-" : "") +
    digits +
    "e" +
    (Number(exponent ?? 0) - fraction.length + raw.length - digits.length)
  );
}
export function numeric(text: string) {
  requireTable(
    numberPattern.test(text),
    "Expected a numeric spreadsheet value.",
  );
  const n = Number(text);
  requireTable(
    Number.isFinite(n) &&
      Math.abs(n) <= 1e15 &&
      decimalIdentity(n.toString()) === decimalIdentity(text),
    "A number is outside the supported range.",
  );
  return n;
}
export function safeCell(value: string) {
  requireTable(
    value.length <= MAX_CELL &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/\r\n?|\n/g, "")),
    "A cell contains unsupported characters or is too long.",
  );
  // Never allow a cell to become an expression on opening or exporting to CSV.
  // Conservatively reject lookalike prefixes, invisible leaders and OOXML escapes.
  const normal = value
    .normalize("NFKC")
    .replace(/^[\s\p{Default_Ignorable_Code_Point}]+/u, "");
  requireTable(
    !/^[=+@-]/.test(normal) || (normal === value && numberPattern.test(value)),
    "Remove formula-like text from the spreadsheet.",
  );
  requireTable(
    !/_x[0-9a-f]{4}_/i.test(value),
    "Encoded spreadsheet characters are unsupported.",
  );
}

export class TableBuilder {
  private rows: string[][] = [];
  private size = 0;
  private cells = 0;
  readonly formulas = new Map<string, string>();
  add(row: string[]) {
    const width = this.rows[0]?.length ?? row.length;
    requireTable(
      row.length > 0 && row.length === width,
      "Use the same number of columns in each row.",
    );
    this.cells += row.length;
    this.size += row.reduce((n, v) => n + v.length + 1, 0);
    requireTable(
      this.rows.length < MAX_ROWS &&
        width <= MAX_COLUMNS &&
        this.cells <= MAX_CELLS &&
        this.size <= MAX_CHAT_FILE_TEXT,
      "Use at most 1,000 rows, 26 columns, 10,000 cells and 200,000 characters.",
    );
    for (const value of row) safeCell(value);
    this.rows.push(row);
  }
  finish(format: Table["format"]): Table {
    requireTable(
      this.rows.length > 0 && this.rows[0]!.some((v) => v.trim()),
      "Add a header row to the spreadsheet.",
    );
    return {
      format,
      rows: this.rows,
      formulas: this.formulas,
      numericCells: new Set(),
    };
  }
}

/** Strict comma-separated records. Reject malformed quotes instead of guessing
 * the delimiter or silently shifting the cells used by a calculation. */
export function readCsv(data: Buffer): Table {
  checkSize(data);
  const text = utf8(data);
  requireTable(text.length <= MAX_CHAT_FILE_TEXT);
  // Some readers honor an initial delimiter directive or use the local
  // list separator. Do not let a different delimiter reinterpret a cell.
  requireTable(
    !/^\s*sep\s*=/i.test(text),
    "Use comma-separated rows without a separator directive.",
  );
  const table = new TableBuilder();
  let row: string[] = [];
  let value = "";
  let quoted = false;
  let closed = false;
  function endCell() {
    requireTable(row.length < MAX_COLUMNS);
    requireTable(
      !/;[\s\p{Default_Ignorable_Code_Point}]*[=+@-]/u.test(
        value.normalize("NFKC"),
      ),
      "Remove formula-like text after a separator.",
    );
    row.push(value);
    value = "";
    closed = false;
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') value += ch;
      else if (text[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === ",") endCell();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endCell();
      table.add(row);
      row = [];
    } else {
      requireTable(!closed);
      if (ch === '"') {
        requireTable(!value.length);
        quoted = true;
      } else value += ch;
    }
    requireTable(value.length <= MAX_CELL);
  }
  requireTable(!quoted, "Close the quoted CSV value.");
  if (row.length || value || closed) {
    endCell();
    table.add(row);
  }
  const parsed = table.finish("csv");
  // CSV has no cell types. Infer only unambiguous plain decimals that fit
  // the spreadsheet's 15 significant digits. Preserve IDs such as 1E5 and
  // high-precision text verbatim, even if the language can parse them.
  for (let r = 1; r < parsed.rows.length; r++) {
    for (const [c, value] of parsed.rows[r]!.entries()) {
      if (
        numberPattern.test(value) &&
        !/[eE]/.test(value) &&
        value.replace(/[-.]/g, "").replace(/^0+|0+$/g, "").length <= 15 &&
        decimalIdentity(Number(value).toString()) === decimalIdentity(value)
      )
        parsed.numericCells.add(column(c) + (r + 1));
    }
  }
  return parsed;
}

export function tableText(table: Table) {
  const text = table.rows
    .map((row) =>
      row
        .map((value) =>
          /[",\n\r]/.test(value)
            ? '"' + value.replaceAll('"', '""') + '"'
            : value,
        )
        .join(","),
    )
    .join("\n");
  requireTable(text.length <= MAX_CHAT_FILE_TEXT);
  return text;
}

export function arithmetic(a: number, op: string, b: number) {
  const value =
    op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
  requireTable(
    Number.isFinite(value) && Math.abs(value) <= 1e15,
    "Invalid or out-of-range calculation.",
  );
  return value;
}
export function matchesNumber(value: string, expected: number) {
  // A sequential sum can differ from a compensated sum by one or two
  // representable values, even when those steps exceed 1e-9. Keep the
  // tolerance below a cent and scale down for small rates and zero.
  const magnitude = Math.abs(expected);
  const step = 2 ** (Math.floor(Math.log2(magnitude)) - 52);
  return (
    Number.isFinite(expected) &&
    Math.abs(numeric(value) - expected) <=
      Math.min(0.001, Math.max(1e-9, 2 * step), Number.EPSILON * 8 * magnitude)
  );
}

/** Preserve low-order amounts when a SUM contains very different magnitudes. */
export function sumValues(values: readonly number[]) {
  let sum = 0,
    correction = 0;
  for (const n of values) {
    const next = sum + n;
    correction +=
      Math.abs(sum) >= Math.abs(n) ? sum - next + n : n - next + sum;
    sum = next;
  }
  return sum + correction;
}

/** Reconstruct every output cell from the original table. No script-provided
 * checksum, cached formula result, or count is accepted as evidence. */
export function reconcile(input: Table, report: Report, output: Table) {
  const { calculation, totalColumn } = report;
  const { rows, formulas } = output;
  const width = input.rows[0]!.length;
  const end = input.rows.length;
  const xlsx = report.name.endsWith(".xlsx");
  requireTable(
    output.format === (xlsx ? "xlsx" : "csv"),
    "The report has the wrong file format.",
  );
  requireTable(
    end >= 2 && rows.length === end + (totalColumn ? 1 : 0),
    "The source and report row counts differ.",
  );
  requireTable(
    rows[0]!.length === width + (calculation ? 1 : 0),
    "The report has unexpected columns.",
  );
  const expectedFormulas = new Map(xlsx ? input.formulas : undefined);
  for (const [r, original] of input.rows.entries()) {
    const values = rows[r]!;
    requireTable(
      original.every((v, c) => {
        const address = column(c) + (r + 1);
        return (
          v === values[c] &&
          (!xlsx ||
            input.numericCells.has(address) ===
              output.numericCells.has(address))
        );
      }),
      `Source row ${r + 1} changed or is out of order.`,
    );
    if (!calculation) continue;
    const { left, right, operator, heading } = calculation;
    requireTable(left >= 1 && left <= width && right >= 1 && right <= width);
    if (!r) {
      requireTable(
        values[width] === heading,
        "The calculated column has the wrong heading.",
      );
      continue;
    }
    const expected = arithmetic(
      numeric(original[left - 1]!),
      operator,
      numeric(original[right - 1]!),
    );
    requireTable(
      matchesNumber(values[width]!, expected),
      `Check the calculation in row ${r + 1}.`,
    );
    if (xlsx)
      expectedFormulas.set(
        column(width) + (r + 1),
        column(left - 1) + (r + 1) + operator + column(right - 1) + (r + 1),
      );
  }
  if (totalColumn) {
    const col = totalColumn - 1;
    const total = rows[end]!;
    requireTable(
      col > 0 &&
        col < total.length &&
        total[0] === "Total" &&
        total.every((v, c) => !c || c === col || !v),
      "Use a final Total row and only the requested total.",
    );
    const expected = sumValues(
      rows.slice(1, end).map((row) => numeric(row[col]!)),
    );
    requireTable(
      matchesNumber(total[col]!, expected),
      "The grand total does not match the rows.",
    );
    const letter = column(col);
    if (xlsx)
      expectedFormulas.set(
        letter + (end + 1),
        "SUM(" + letter + "2:" + letter + end + ")",
      );
  }
  requireTable(
    formulas.size === expectedFormulas.size &&
      [...expectedFormulas].every(([k, v]) => formulas.get(k) === v),
    "The workbook formulas do not match the requested cells.",
  );
  return {
    rows: end - 1,
    formulas: formulas.size,
    total: totalColumn ? rows[end]![totalColumn - 1]! : null,
  };
}
