import { strToU8, zipSync, type Zippable } from "fflate";
import { PDFDocument, StandardFonts } from "pdf-lib";

// Small real files for the tests of shared files and their previews. Tests only. The same content
// always gives the same bytes.

export const zip = (files: Record<string, string | Uint8Array>): Buffer =>
  Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([name, data]) => [name, typeof data === "string" ? strToU8(data) : data]),
      ) as Zippable,
      { mtime: "2026-01-01T00:00:00Z" },
    ),
  );

const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const TYPES =
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>';
const relations = (items: { id: string; type: string; target: string; external?: boolean }[]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(({ id, type, target, external }) => `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`)
    .join("")}</Relationships>`;
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type TestCell = string | number | { formula: string; value?: number } | { date: number } | { percent: number };
export type TestSheet = { name: string; rows: TestCell[][]; bold?: number[]; hidden?: boolean };

const SHEET = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${OFFICE}"`;
/** Styles 0 to 2 are plain, date and percentage; 3 to 5 are the same in bold. */
const STYLES = `<styleSheet ${SHEET}><numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><fonts count="2"><font/><font><b/></font></fonts><cellXfs count="6">${[0, 1]
  .flatMap((font) => [0, 164, 10].map((format) => `<xf numFmtId="${format}" fontId="${font}"/>`))
  .join("")}</cellXfs></styleSheet>`;

export function workbook(sheets: readonly TestSheet[]): Buffer {
  const cell = (value: TestCell, at: string, bold: boolean) => {
    const style = (n: number) => ` s="${n + (bold ? 3 : 0)}"`;
    if (typeof value === "string") return `<c r="${at}"${style(0)} t="inlineStr"><is><t>${escape(value)}</t></is></c>`;
    if (typeof value === "number") return `<c r="${at}"${style(0)}><v>${value}</v></c>`;
    if ("date" in value) return `<c r="${at}"${style(1)}><v>${value.date}</v></c>`;
    if ("percent" in value) return `<c r="${at}"${style(2)}><v>${value.percent}</v></c>`;
    return `<c r="${at}"${style(0)}><f>${escape(value.formula)}</f>${value.value === undefined ? "" : `<v>${value.value}</v>`}</c>`;
  };
  return zip({
    "[Content_Types].xml": TYPES,
    "xl/workbook.xml": `<workbook ${SHEET}><sheets>${sheets
      .map(({ name, hidden }, n) => `<sheet name="${escape(name)}" sheetId="${n + 1}" r:id="r${n}"${hidden ? ' state="hidden"' : ""}/>`)
      .join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relations(sheets.map((_, n) => ({ id: `r${n}`, type: "worksheet", target: `worksheets/sheet${n + 1}.xml` }))),
    "xl/styles.xml": STYLES,
    ...Object.fromEntries(
      sheets.map(({ rows, bold = [] }, n) => [
        `xl/worksheets/sheet${n + 1}.xml`,
        `<worksheet ${SHEET}><sheetData>${rows
          .map((row, y) => `<row r="${y + 1}">${row.map((value, x) => cell(value, `${String.fromCharCode(65 + x)}${y + 1}`, bold.includes(y))).join("")}</row>`)
          .join("")}</sheetData></worksheet>`,
      ]),
    ),
  });
}

/** Paragraphs; one that begins with "# " is a heading. */
export function docx(paragraphs: readonly string[], { external }: { external?: string } = {}): Buffer {
  const body = paragraphs
    .map((text) => {
      const heading = text.startsWith("# ");
      return `<w:p>${heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ""}<w:r><w:t>${escape(heading ? text.slice(2) : text)}</w:t></w:r></w:p>`;
    })
    .join("");
  return zip({
    "[Content_Types].xml": TYPES,
    "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${OFFICE}"><w:body>${body}</w:body></w:document>`,
    ...(external
      ? { "word/_rels/document.xml.rels": relations([{ id: "a", type: "image", target: external, external: true }]) }
      : {}),
  });
}

/** One title and some lines a slide, in the order given. */
export const pptx = (slides: readonly { title: string; lines: string[] }[]): Buffer =>
  zip({
    "[Content_Types].xml": TYPES,
    "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${OFFICE}"><p:sldIdLst>${slides
      .map((_, n) => `<p:sldId id="${256 + n}" r:id="s${n}"/>`)
      .join("")}</p:sldIdLst></p:presentation>`,
    // The files are numbered backwards: only the presentation says the order.
    "ppt/_rels/presentation.xml.rels": relations(slides.map((_, n) => ({ id: `s${n}`, type: "slide", target: `slides/slide${slides.length - n}.xml` }))),
    ...Object.fromEntries(
      slides.map(({ title, lines }, n) => [
        `ppt/slides/slide${slides.length - n}.xml`,
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${escape(title)}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody>${lines
          .map((line) => `<a:p><a:r><a:t>${escape(line)}</a:t></a:r></a:p>`)
          .join("")}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
      ]),
    ),
  });

export async function pdf(pages: readonly string[]): Promise<Buffer> {
  const document = await PDFDocument.create({ updateMetadata: false });
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const text of pages) document.addPage([595, 842]).drawText(text, { x: 60, y: 760, size: 18, font });
  return Buffer.from(await document.save());
}
