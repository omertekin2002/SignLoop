import { openArchive, parseXml } from "./workbook-archive";
import {
  arithmetic,
  column,
  matchesNumber,
  MAX_CELL,
  MAX_CELLS,
  MAX_COLUMNS,
  MAX_ROWS,
  numeric,
  readCsv,
  requireTable,
  safeCell,
  sumValues,
  TableBuilder,
  TableError,
  type Table,
} from "./table";

function sharedStrings(xml?: string) {
  const values: string[] = [];
  if (!xml) return values;
  let current: string | undefined;
  parseXml(xml, "sst", {
    open({ local }, parent) {
      if (local === "si") {
        requireTable(parent === "sst" && values.length < MAX_CELLS);
        current = "";
      }
      if (local === "t")
        requireTable(
          current !== undefined && (parent === "si" || parent === "r"),
        );
    },
    text(value, parent) {
      if (parent === "t") {
        requireTable(
          current !== undefined && current.length + value.length <= MAX_CELL,
        );
        current += value;
      }
    },
    close(name) {
      if (name === "si") {
        requireTable(current !== undefined);
        safeCell(current);
        values.push(current);
        current = undefined;
      }
    },
  });
  return values;
}

type Cell = {
  index: number;
  kind: string;
  value?: string;
  formula?: string;
  inline?: string;
};

/** We export raw values without a stylesheet. A date serial, percentage or
 * custom display mask must not silently become a different-looking number.
 * Calc may use a custom format ID even for General. */
function numberStyleGuard(xml?: string) {
  const formats = new Map<string, string>();
  const bases: string[] = [];
  const styles: { format: string; base?: string }[] = [];
  if (xml)
    parseXml(xml, "styleSheet", {
      open({ local, attributes: a }, parent) {
        if (local === "numFmt" && parent === "numFmts") {
          const id = a.numFmtId?.value;
          const code = a.formatCode?.value;
          requireTable(id && code && !formats.has(id));
          formats.set(id, code);
        }
        if (local !== "xf") return;
        const format = a.numFmtId?.value ?? "0";
        if (parent === "cellStyleXfs") bases.push(format);
        if (parent === "cellXfs") styles.push({ format, base: a.xfId?.value });
      },
    });
  const plain = (id: string | undefined) =>
    id !== undefined &&
    (formats.has(id)
      ? /^general$/i.test(formats.get(id)!)
      : /^[0-4]$/.test(id));
  return (index: string) => {
    if (!styles.length && index === "0") return;
    const style = styles[Number(index)];
    requireTable(
      /^(0|[1-9]\d{0,4})$/.test(index) &&
        style &&
        plain(style.format) &&
        (style.base === undefined || plain(bases[Number(style.base)])),
      "Use plain numbers in the workbook. Export dates, percentages or formatted values as text before uploading.",
    );
  };
}

/** Only same-row arithmetic to the left and SUM over earlier rows in this
 * column are valid. No evaluator, external references, or circular dependencies. */
function checkFormula(
  table: Table,
  numbers: Map<string, number>,
  r: number,
  cell: Cell,
) {
  const f = cell.formula!;
  const c = cell.index;
  const existing = table.rows[r]!;
  const pair = /^([A-Z])([1-9]\d{0,3})([-+*/])([A-Z])([1-9]\d{0,3})$/.exec(f);
  if (pair) {
    const left = pair[1]!.charCodeAt(0) - 65;
    const right = pair[4]!.charCodeAt(0) - 65;
    requireTable(
      left < c && right < c && +pair[2]! === r + 1 && +pair[5]! === r + 1,
    );
    requireTable(
      numbers.has(pair[1]! + pair[2]!) && numbers.has(pair[4]! + pair[5]!),
    );
    return arithmetic(
      numeric(existing[left]!),
      pair[3]!,
      numeric(existing[right]!),
    );
  }
  const sum = /^SUM\(([A-Z])([1-9]\d{0,3}):\1([1-9]\d{0,3})\)$/.exec(f);
  requireTable(
    sum && column(c) === sum[1] && +sum[2]! <= +sum[3]! && +sum[3]! <= r,
    "Only local arithmetic and SUM over earlier rows are supported.",
  );
  const terms: number[] = [];
  for (let i = +sum[2]! - 1; i < +sum[3]!; i++) {
    const term = numbers.get(column(c) + (i + 1));
    requireTable(term !== undefined, "SUM must reference numeric cells.");
    terms.push(term);
  }
  return sumValues(terms);
}

function workbook(data: Buffer): Table {
  const { sheet, shared, styles } = openArchive(data);
  const strings = sharedStrings(shared);
  const checkStyle = numberStyleGuard(styles);
  const builder = new TableBuilder();
  const numbers = new Map<string, number>();
  let cell: Cell | undefined, row: string[] | undefined;
  let rowNumber = 0,
    width = 0,
    sheets = 0;
  const formulas: Array<{ r: number; cell: Cell }> = [];
  parseXml(sheet, "worksheet", {
    open({ local, attributes: a }, parent) {
      // Hidden ranges can change what the owner sees.
      requireTable(!a.hidden || ["false", "0"].includes(a.hidden.value));
      requireTable(
        !a.zeroHeight || ["false", "0"].includes(a.zeroHeight.value),
      );
      if (local === "col" && a.style) checkStyle(a.style.value);
      if (local === "sheetData")
        requireTable(parent === "worksheet" && ++sheets === 1);
      if (local === "row") {
        if (a.s) checkStyle(a.s.value);
        requireTable(
          parent === "sheetData" &&
            !row &&
            ++rowNumber <= MAX_ROWS &&
            a.r?.value === String(rowNumber),
        );
        row = [];
      }
      if (local === "c") {
        const addr = a.r?.value;
        requireTable(
          parent === "row" &&
            row &&
            !cell &&
            addr &&
            /^[A-Z][1-9]\d{0,3}$/.test(addr) &&
            addr.slice(1) === String(rowNumber),
        );
        const index = addr.charCodeAt(0) - 65;
        requireTable(index >= row.length && index < MAX_COLUMNS);
        while (row.length < index) row.push("");
        const kind = a.t?.value ?? "n";
        if (kind === "n") checkStyle(a.s?.value ?? "0");
        requireTable(
          ["inlineStr", "s", "n", "b"].includes(kind),
          "Only numeric, text and boolean cells are supported.",
        );
        cell = { index, kind };
      }
      if (local === "f") {
        requireTable(
          parent === "c" &&
            cell?.kind === "n" &&
            cell.formula === undefined &&
            Object.keys(a).every(
              (key) => key === "aca" && ["false", "0"].includes(a[key]!.value),
            ),
          "Use individual formulas with cached values. Shared and array formulas are unsupported.",
        );
        cell.formula = "";
      }
      if (local === "v") {
        requireTable(
          parent === "c" &&
            cell &&
            cell.kind !== "inlineStr" &&
            cell.value === undefined,
        );
        cell.value = "";
      }
      if (local === "is") {
        requireTable(
          parent === "c" &&
            cell?.kind === "inlineStr" &&
            cell.inline === undefined,
        );
        cell.inline = "";
      }
      if (local === "t")
        requireTable(
          cell?.inline !== undefined && (parent === "is" || parent === "r"),
        );
      requireTable(parent !== "v" && parent !== "f" && parent !== "t");
    },
    text(value, parent) {
      if (!cell) return;
      const key =
        parent === "t"
          ? "inline"
          : parent === "f"
            ? "formula"
            : parent === "v"
              ? "value"
              : undefined;
      if (key) {
        const original = cell[key];
        requireTable(
          original !== undefined && original.length + value.length <= MAX_CELL,
        );
        cell[key] = original + value;
      } else requireTable(!value.trim());
    },
    close(name) {
      if (name === "c") {
        requireTable(cell && row);
        let value = cell.value ?? "";
        if (cell.kind === "s") {
          requireTable(
            /^(0|[1-9]\d{0,4})$/.test(value) && +value < strings.length,
          );
          value = strings[+value]!;
        } else if (cell.kind === "inlineStr") value = cell.inline ?? "";
        else if (cell.kind === "b") {
          requireTable(value === "0" || value === "1");
          value = value === "1" ? "TRUE" : "FALSE";
        } else if (value) {
          numbers.set(column(cell.index) + rowNumber, numeric(value));
        }
        if (cell.formula !== undefined) {
          requireTable(
            value && cell.formula.length <= 64,
            "Formulas require a numeric cached value.",
          );
          formulas.push({ r: rowNumber - 1, cell });
          builder.formulas.set(column(cell.index) + rowNumber, cell.formula);
        }
        row.push(value);
        cell = undefined;
      }
      if (name === "row") {
        requireTable(row && !cell);
        if (!width) width = row.length;
        while (row.length < width) row.push("");
        builder.add(row);
        row = undefined;
      }
    },
  });
  const table = builder.finish("xlsx");
  table.numericCells = new Set(numbers.keys());
  for (const { r, cell } of formulas) {
    const expected = checkFormula(table, numbers, r, cell);
    requireTable(
      matchesNumber(cell.value!, expected),
      "A cached formula result does not match the source cells.",
    );
  }
  return table;
}

export function readTable(data: Buffer, format: "csv" | "xlsx") {
  try {
    return format === "csv" ? readCsv(data) : workbook(data);
  } catch (error) {
    if (error instanceof TableError) throw error;
    throw new TableError(
      "Use a valid UTF-8 CSV or a single-sheet XLSX with simple values and local formulas.",
    );
  }
}
