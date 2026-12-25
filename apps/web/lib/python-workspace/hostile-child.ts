// Run by hostile.test.ts in a process with a small heap, never imported: opens one small file whose parts
// name each other so often that its text would not fit into memory.
import { strToU8, zipSync } from "fflate";
import { readerFor } from "../turn-files/read-preview";
import { sanitizeFile } from "./sanitize";
import { uploadText } from "./uploads";

const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const SHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const LONG = "x".repeat(900_000);
const zip = (parts: Record<string, string>) =>
  Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries({ "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', ...parts }).map(
          ([name, text]) => [name, strToU8(text)],
        ),
      ),
      { level: 9 },
    ),
  );
const relations = (items: [string, string, string][]) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}"/>`)
    .join("")}</Relationships>`;
const book = (rows: string, { sheets = 1, parts = 1, more = "" } = {}) =>
  zip({
    "xl/workbook.xml": `<workbook xmlns="${SHEET}" xmlns:r="${OFFICE}"><sheets>${Array.from({ length: sheets }, (_, n) => `<sheet name="s${n}" sheetId="${n + 1}" r:id="r${n % parts}"/>`).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relations(Array.from({ length: parts }, (_, n) => [`r${n}`, "worksheet", `worksheets/sheet${n}.xml`])),
    ...Object.fromEntries(
      Array.from({ length: parts }, (_, n) => [`xl/worksheets/sheet${n}.xml`, `<worksheet xmlns="${SHEET}"><sheetData>${rows}</sheetData></worksheet>`]),
    ),
    ...(more ? { "xl/sharedStrings.xml": `<sst xmlns="${SHEET}"><si><t>${more}</t></si></sst>` } : {}),
  });
const row = (cells: string) => `<row>${cells}</row>`;

const FILES: Record<string, () => [name: string, data: Buffer]> = {
  "one long string in 4,000 cells": () => ["a.xlsx", book(row('<c t="s"><v>0</v></c>'.repeat(200)).repeat(20), { more: LONG })],
  "cells far from the first column": () => [
    "a.xlsx",
    book(Array.from({ length: 2_000 }, (_, n) => `<row r="${n + 1}"><c r="IV${n + 1}"><v>1</v></c></row>`).join(""), { sheets: 40, parts: 40 }),
  ],
  "one sheet under many names": () => ["a.xlsx", book(row("<c><v>1</v></c>".repeat(100)).repeat(300), { sheets: 256 })],
  // Not a matter of memory: these kept the function busy for minutes.
  "a deck whose titles have 7,000 paragraphs": () => [
    "a.pptx",
    zip({
      "ppt/presentation.xml": `<p:presentation xmlns:p="p" xmlns:r="${OFFICE}"><p:sldIdLst>${Array.from({ length: 40 }, (_, n) => `<p:sldId id="${n + 256}" r:id="r${n}"/>`).join("")}</p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": relations(Array.from({ length: 40 }, (_, n) => [`r${n}`, "slide", `slides/slide${n + 1}.xml`])),
      ...Object.fromEntries(
        Array.from({ length: 40 }, (_, n) => [
          `ppt/slides/slide${n + 1}.xml`,
          `<p:sld xmlns:p="p" xmlns:a="a"><p:sp><p:ph type="title"/>${Array.from({ length: 7_000 }, (_, m) => `<a:p><a:r><a:t>${(m * 7_919 + n).toString(36)} title of a slide</a:t></a:r></a:p>`).join("")}</p:sp></p:sld>`,
        ]),
      ),
    }),
  ],
  "a page of tags that never close": () => ["a.html", Buffer.from(`<p>${"<meta src=a".repeat(60_000)}`)],
};

const kind = process.argv[2]!;
const [name, data] = FILES[kind]!();
const checked = await sanitizeFile(name, data);
const reader = readerFor(name);
const attempt = (read: () => unknown) => {
  try {
    return JSON.stringify(read()).length;
  } catch (error) {
    return (error as Error).name;
  }
};
console.log(
  JSON.stringify({
    bytes: data.length,
    text: checked.ok ? checked.text.length : checked.reason,
    upload: attempt(() => uploadText(name, data)),
    preview: attempt(() => (reader && typeof reader !== "string" ? reader.read(data, name) : null)),
  }),
);
