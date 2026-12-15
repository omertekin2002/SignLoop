import { Zip, ZipDeflate, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { CSV, REPORT, workbookBytes } from "./test-workbook";
import { readTable } from "./workbook";
import {
  matchesNumber,
  numeric,
  reconcile,
  renderSpec,
  sumValues,
  TableError,
  tableText,
} from "./table";

const csv = (s: string) => readTable(Buffer.from(s), "csv");
const input = readTable(CSV, "csv");
const valid = () => readTable(workbookBytes(), "xlsx");
const sheet = "xl/worksheets/sheet1.xml";
const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const types = "[Content_Types].xml";
const rels = "xl/_rels/workbook.xml.rels";

// Streaming writers such as LibreOffice put the CRC and sizes after each
// part, whereas the small in-memory fixture puts them in the local header.
function streamingZip(bytes: Buffer) {
  const chunks: Buffer[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    chunks.push(Buffer.from(data));
  });
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    const file = new ZipDeflate(path);
    zip.add(file);
    file.push(data, true);
  }
  zip.end();
  return Buffer.concat(chunks);
}

function style(files: Record<string, string>, id: string, code?: string) {
  const format = code
    ? `<numFmts count="1"><numFmt numFmtId="${id}" formatCode="${code}"/></numFmts>`
    : "";
  files["xl/styles.xml"] =
    `<styleSheet xmlns="${main}">${format}<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="${id}"/></cellXfs></styleSheet>`;
  files[sheet] = files[sheet]!.replace('r="B2"', 'r="B2" s="1"');
}

function change(from: string, to: string, path = sheet) {
  return readTable(
    workbookBytes((files) => {
      expect(files[path]).toContain(from);
      files[path] = files[path]!.replace(from, to);
    }),
    "xlsx",
  );
}

describe("bounded tabular imports", () => {
  it("round trips quoted UTF-8, line breaks, blanks, IDs and negative decimals", () => {
    const table = csv(
      '\ufeffName,ID,Note,Value\r\n"Tea, coffee",001,"one\n""two""",-12.50\r\nÅ,002,,0\r\n',
    );
    expect(table.rows[1]).toEqual([
      "Tea, coffee",
      "001",
      'one\n"two"',
      "-12.50",
    ]);
    expect(csv(tableText(table))).toEqual(table);
  });
  it("keeps number-like identifiers and long decimals as text in reports", () => {
    for (const id of [
      "1E5",
      "5E20",
      "001",
      "41.00823456789012345",
      "41.00823456789012",
    ]) {
      const source = csv(CSV.toString().replace("Board", id));
      expect([...source.numericCells]).toEqual(["B2", "C2", "B3", "C3"]);
      expect(reconcile(source, REPORT, change("Board", id)).total).toBe("26");
    }
    const misread = change(
      '<c r="A2" t="inlineStr"><is><t>Board</t></is></c>',
      '<c r="A2"><v>1E5</v></c>',
    );
    expect(() =>
      reconcile(csv(CSV.toString().replace("Board", "1E5")), REPORT, misread),
    ).toThrow("Source row 2");
    expect(() =>
      reconcile(misread, { name: "copy.xlsx" }, change("Board", "1E5")),
    ).toThrow("Source row 2");
  });
  it.each([
    "=1+1",
    "  +2",
    "@A1",
    "-B1",
    "\t=2",
    "\u200b=3",
    "　＠name",
    "＝3",
    "_x003D_3",
    "\n+3",
    '"=3"',
    '"x"bad',
    '"x',
    'x"',
    "\0",
    "a,b",
    '"a\r\nb",c',
  ])("rejects unsafe or ragged CSV cell %j", (value) => {
    expect(() => csv("Header\n" + value)).toThrow(TableError);
  });
  it("rejects over-limit values, cells, rows, columns, compressed data, or invalid UTF-8", () => {
    for (const s of [
      "a".repeat(4097),
      "a\n".repeat(1001),
      "a,".repeat(26) + "a",
      ("a,".repeat(19) + "a\n").repeat(501),
      "a".repeat(1_048_577),
    ])
      expect(() => csv(s)).toThrow(TableError);
    expect(() => readTable(Buffer.from([0xff, 0x80]), "csv")).toThrow(
      TableError,
    );
    expect(() =>
      readTable(
        workbookBytes((files) => {
          files["xl/styles.xml"] = "a".repeat(2_100_000);
        }),
        "xlsx",
      ),
    ).toThrow(TableError);
    expect(() => readTable(workbookBytes().subarray(1), "xlsx")).toThrow(
      TableError,
    );
    const wrong = workbookBytes();
    wrong[65] = wrong[65]! ^ 15;
    expect(() => readTable(wrong, "xlsx")).toThrow(TableError);
  });
  it("understands explicit coordinates and independently checks cached results including SUM", () => {
    expect(valid().rows.at(-1)).toEqual(["Total", "", "", "26"]);
    expect(reconcile(input, REPORT, valid())).toEqual({
      rows: 2,
      formulas: 3,
      total: "26",
    });
    expect(
      reconcile(
        input,
        { ...REPORT, name: "orders.csv" },
        csv(tableText(valid())),
      ),
    ).toEqual({ rows: 2, formulas: 0, total: "26" });
  });
  it("preserves verified source formulas in an XLSX and exports only values to CSV", () => {
    const source = valid();
    const copy = { name: "copy.xlsx" };
    expect(renderSpec(copy, source).sourceFormulas).toEqual({
      D2: "B2*C2",
      D3: "B3*C3",
      D4: "SUM(D2:D3)",
    });
    expect(reconcile(source, copy, valid())).toEqual({
      rows: 3,
      formulas: 3,
      total: null,
    });
    expect(() => reconcile(source, copy, change("<f>B2*C2</f>", ""))).toThrow(
      "formulas",
    );
    expect(() => reconcile(source, copy, change("B2*C2", "C2*B2"))).toThrow(
      "formulas",
    );
    expect(
      reconcile(source, { name: "copy.csv" }, csv(tableText(source))).formulas,
    ).toBe(0);
  });
  it("rejects delimiter overrides and formula text in alternate CSV columns", () => {
    for (const value of [
      "sep=;\nrow;2",
      "row\nvalue; @name",
      "row\nvalue；＋3",
      "row\nvalue;=1+2",
    ])
      expect(() => csv(value)).toThrow(TableError);
  });
  it("accepts ordinary decimal roundoff without hiding lost digits, large errors or small rates", () => {
    expect(numeric("15.000E-1")).toBe(1.5);
    expect(numeric("-0.00")).toBe(-0);
    expect(matchesNumber("0.30000000000000004", 0.3)).toBe(true);
    const terms = [10_000_000, 1e-9, 1e-9];
    const ordinarySum = terms.reduce((a, b) => a + b);
    expect(ordinarySum).not.toBe(sumValues(terms));
    expect(matchesNumber(String(ordinarySum), sumValues(terms))).toBe(true);
    expect(matchesNumber("0", 1e-20)).toBe(false);
    expect(matchesNumber("999999999999998", 999999999999999)).toBe(false);
    expect(matchesNumber("20000000000000.02", 20000000000000.01)).toBe(false);
    expect(() => numeric("999999999999999.01")).toThrow(TableError);
    expect(sumValues([1e15, 0.01, -1e15])).toBe(0.01);
  });
  it("reopens streamed Calc workbooks and validates their data descriptors", () => {
    const bytes = streamingZip(
      workbookBytes((files) => {
        style(files, "164", "General");
        files[types] = files[types]!.replace(
          "</Types>",
          '<Default Extension="png" ContentType="image/png"/><Default Extension="fntdata" ContentType="application/x-fontdata"/></Types>',
        );
        files[sheet] = files[sheet]!.replaceAll("<f>", '<f aca="false">');
      }),
    );
    expect(readTable(bytes, "xlsx")).toEqual(valid());
    const descriptor = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
    expect(descriptor).toBeGreaterThan(0);
    for (const offset of [0, 4, 8, 12]) {
      const wrong = Buffer.from(bytes);
      wrong[descriptor + offset] = wrong[descriptor + offset]! ^ 1;
      expect(() => readTable(wrong, "xlsx")).toThrow(TableError);
    }
  });
  it("validates an Excel calculation-chain part but still recomputes the sheet", () => {
    const withChain = (fault?: string) =>
      readTable(
        workbookBytes((files) => {
          files["xl/calcChain.xml"] =
            fault === "root"
              ? `<other xmlns="${main}"/>`
              : `<calcChain xmlns="${main}"><c r="D2" i="1"/><c r="D3"/><c r="D4"/></calcChain>`;
          if (fault !== "type")
            files[types] = files[types]!.replace(
              "</Types>",
              '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>',
            );
          if (fault !== "link")
            files[rels] = files[rels]!.replace(
              "</Relationships>",
              '<Relationship Id="calc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>',
            );
          if (fault === "sum")
            files[sheet] = files[sheet]!.replace("<v>26", "<v>27");
        }),
        "xlsx",
      );
    expect(withChain()).toEqual(valid());
    for (const fault of ["root", "type", "link", "sum"])
      expect(() => withChain(fault)).toThrow(TableError);
  });
  it("refuses date serials, percentages and custom display masks instead of exporting their raw numbers", () => {
    const styled = (id: string, code?: string) =>
      readTable(
        workbookBytes((files) => style(files, id, code)),
        "xlsx",
      );
    expect(styled("4")).toEqual(valid());
    expect(() => styled("14")).toThrow("plain numbers");
    expect(() => styled("9")).toThrow("plain numbers");
    expect(() => styled("164", "000000")).toThrow("plain numbers");
    expect(() => styled("164")).toThrow("plain numbers");
  });
  it("supports shared strings without interpreting XML as markup", () => {
    const data = workbookBytes((files) => {
      files[sheet] = files[sheet]!.replace(
        '<c r="A2" t="inlineStr"><is><t>Board</t></is></c>',
        '<c r="A2" t="s"><v>0</v></c>',
      );
      files["xl/sharedStrings.xml"] =
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Board &amp; table</t></si></sst>';
      const rel = "xl/_rels/workbook.xml.rels";
      files[rel] = files[rel]!.replace(
        "</Relationships>",
        '<Relationship Id="s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
      );
    });
    expect(readTable(data, "xlsx").rows[1]![0]).toBe("Board & table");
  });
  it.each([
    ["B2*C2", "A2*C2"],
    ["B2*C2", "B2*C3"],
    ["B2*C2", "D2*C2"],
    ["B2*C2", "SUM(1,2)"],
    ["B2*C2", "Prices!B2*C2"],
    ["SUM(D2:D3)", "SUM(D2:D4)"],
    ["SUM(D2:D3)", "SUM(A2:D3)"],
    ["<v>26", "<v>25"],
    ["<v>6</v>", "<v>6.02</v>"],
    ["<v>6</v>", ""],
    ["<v>6</v>", "<v>6</v><v>6</v>"],
    ["<f>", '<f t="shared">'],
    ["<f>", '<f t="array">'],
    ["<f>", '<f aca="true">'],
    ["<f>", '<f unknown="0">'],
    ["<sheetData>", '<sheetFormatPr zeroHeight="1"/><sheetData>'],
    ["<v>3</v>", "<v>NaN</v>"],
    ['<c r="B2"><v>2</v>', '<c r="B2" t="inlineStr"><is><t>2</t></is>'],
    ['<row r="3">', '<row r="3" hidden="1">'],
    ['r="D2"', 'r="B2"'],
    ["<sheetData>", "<mergeCell/><sheetData>"],
    ["<t>Board", "<t>&#61;3"],
    ["<worksheet ", "<!DOCTYPE worksheet><worksheet "],
    ["<worksheet ", '<?xml-stylesheet type="text/xsl"?><worksheet '],
  ])(
    "rejects unsupported cells and unsafe XML changes %s → %s",
    (before, after) => {
      expect(() => change(before, after)).toThrow(TableError);
    },
  );
  it("refuses hidden, external, ambiguous, executable and unrecognized package parts", () => {
    expect(() =>
      change('sheetId="1"', 'sheetId="1" state="hidden"', "xl/workbook.xml"),
    ).toThrow(TableError);
    expect(() =>
      change("Target=", 'TargetMode="External" Target=', "_rels/.rels"),
    ).toThrow(TableError);
    expect(() =>
      change("sheet.main+xml", "macroEnabled.main+xml", "[Content_Types].xml"),
    ).toThrow(TableError);
    for (const path of [
      "xl/vbaProject.bin",
      "../outside",
      "xl/worksheets/sheet2.xml",
      "xl/externalLinks/externalLink1.xml",
    ])
      expect(() =>
        readTable(
          workbookBytes((files) => {
            files[path] = "unexpected";
          }),
          "xlsx",
        ),
      ).toThrow(TableError);
  });
  it("rejects a plausible result with missing or reordered input, a constant replacing a formula, changed headings, or a subtotal", () => {
    expect(() => reconcile(input, REPORT, change("Board", "Table"))).toThrow(
      /row 2/,
    );
    expect(() => reconcile(input, REPORT, change("Amount", "Cost"))).toThrow(
      /heading/,
    );
    expect(() => reconcile(input, REPORT, change("<f>B2*C2</f>", ""))).toThrow(
      /formulas/,
    );
    expect(() => reconcile(input, REPORT, change("B2*C2", "C2*B2"))).toThrow(
      /formulas/,
    );
    const table = valid();
    [table.rows[1], table.rows[2]] = [table.rows[2]!, table.rows[1]!];
    expect(() => reconcile(input, REPORT, table)).toThrow(/out of order/);
    table.rows.pop();
    expect(() => reconcile(input, REPORT, table)).toThrow(/row counts/);
    const text = tableText(valid());
    expect(() =>
      reconcile(
        input,
        { ...REPORT, name: "report.csv" },
        csv(text.replace("26", "20")),
      ),
    ).toThrow(/grand total/);
    expect(() =>
      reconcile(
        input,
        { ...REPORT, name: "report.csv" },
        csv(text.replace("2,3,6", "2,3,7")),
      ),
    ).toThrow(/row 2/);
  });
});
