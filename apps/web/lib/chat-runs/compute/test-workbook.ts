import { zipSync } from "fflate";
import type { Report } from "./table";

// Independent, in-memory fixture. No local Python, Node child or Vercel call.
const base = "http://schemas.openxmlformats.org/";
const main = base + "spreadsheetml/2006/main";
const rel = base + "officeDocument/2006/relationships";
const pkg = base + "package/2006/";
const type = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
export const CSV = Buffer.from("Item,Count,Price\r\nBoard,2,3\r\nLamp,5,4\r\n");
export const REPORT: Report = {
  name: "Orders.xlsx",
  calculation: { heading: "Amount", left: 2, right: 3, operator: "*" },
  totalColumn: 4,
};
const links = (kind: string, target: string) =>
  `<Relationships xmlns="${pkg}relationships"><Relationship Id="r1" Type="${rel}/${kind}" Target="${target}"/></Relationships>`;
const inline = (a: string, t: string) =>
  `<c r="${a}" t="inlineStr"><is><t>${t}</t></is></c>`;
const sheet = `<worksheet xmlns="${main}"><sheetData>
<row r="1">${inline("A1", "Item")}${inline("B1", "Count")}${inline("C1", "Price")}${inline("D1", "Amount")}</row>
<row r="2">${inline("A2", "Board")}<c r="B2"><v>2</v></c><c r="C2"><v>3</v></c><c r="D2"><f>B2*C2</f><v>6</v></c></row>
<row r="3">${inline("A3", "Lamp")}<c r="B3"><v>5</v></c><c r="C3"><v>4</v></c><c r="D3"><f>B3*C3</f><v>20</v></c></row>
<row r="4">${inline("A4", "Total")}<c r="D4"><f>SUM(D2:D3)</f><v>26</v></c></row>
</sheetData></worksheet>`;

export function workbookBytes(
  change?: (files: Record<string, string>) => void,
) {
  const files: Record<string, string> = {
    "[Content_Types].xml": `<Types xmlns="${pkg}content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${type}sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${type}worksheet+xml"/>
    </Types>`,
    "_rels/.rels": links("officeDocument", "xl/workbook.xml"),
    "xl/_rels/workbook.xml.rels": links("worksheet", "worksheets/sheet1.xml"),
    "xl/workbook.xml": `<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Orders" sheetId="1" r:id="r1"/></sheets></workbook>`,
    "xl/worksheets/sheet1.xml": sheet,
  };
  change?.(files);
  return Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([path, xml]) => [
          path,
          new Uint8Array(Buffer.from(xml)),
        ]),
      ),
      { mtime: new Date(2020, 0, 1) },
    ),
  );
}
