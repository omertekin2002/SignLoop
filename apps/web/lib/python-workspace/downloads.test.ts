import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { BACKGROUND_HOST, MAX_DEFERRED_MS, TURN_LIMITS } from "../chat-turns/limits";
import { DOWNLOADS } from "./download-limits";
import { FILES } from "./limits";
import { encodePng } from "./png";
import { afterComments, judge, sourceName } from "./source-type";

it("matches the table in docs/agent-loop-capacity.md, row by row", () => {
  const doc = readFileSync(new URL("../../../../docs/agent-loop-capacity.md", import.meta.url), "utf8");
  const section = doc.split("## 12. Files fetched into the workspace")[1]!.split(/\n## /)[0]!;
  const rows = [...section.matchAll(/^\| ([\d,.]+) \| `DOWNLOADS\.(\w+)` \|/gm)].map(([, value, name]) => [name!, Number(value!.replaceAll(",", ""))]);
  expect(Object.fromEntries(rows)).toEqual(DOWNLOADS);
});

it("fits a fresh host and the workspace's own limits", () => {
  expect(DOWNLOADS.fetchMs + DOWNLOADS.saveMs).toBeLessThanOrEqual(MAX_DEFERRED_MS);
  expect(DOWNLOADS.fetchMs + DOWNLOADS.saveMs).toBeLessThan(BACKGROUND_HOST.functionMs - BACKGROUND_HOST.softReserveMs);
  expect(DOWNLOADS.fileBytes).toBeLessThanOrEqual(FILES.fileBytes);
  expect(DOWNLOADS.perTurn).toBeLessThan(TURN_LIMITS.pageReads);
});

const said = (path: string, contentType: string | null = null, contentDisposition: string | null = null) => ({ url: `https://data.test${path}`, contentType, contentDisposition });
const kind = (data: Buffer | string, ...from: Parameters<typeof said>) => {
  const { ending, mediaType, note } = judge(Buffer.from(data as string), said(...from), 1_024);
  return [ending, mediaType, Boolean(note)];
};

it("tells a file's type by its bytes, whatever its server says", () => {
  const zip = (part: string) => Buffer.from(zipSync({ [part]: strToU8("<x/>") }));
  const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  expect(kind("a,b\n1,2", "/t.csv")).toEqual([".csv", "text/csv", false]);
  expect(kind("a,b\n1,2", "/export?id=3", "text/csv; charset=utf-8")).toEqual([".csv", "text/csv", false]);
  expect(kind("a,b\n1,2", "/x")).toEqual([".txt", "text/plain", false]);
  expect(kind('{"a":1}', "/api")).toEqual([".json", "application/json", false]);
  expect(kind('{"a":1', "/a.json")).toEqual([".txt", "text/plain", true]);
  expect(kind("<?xml version='1.0'?><a/>", "/a", "text/csv")).toEqual([".xml", "application/xml", true]);
  expect(kind(zip("xl/workbook.xml"), "/a.csv", "text/csv")).toEqual([".xlsx", xlsx, true]);
  expect(kind(zip("a.txt"), "/a.xlsx")).toEqual([".zip", "application/zip", true]);
  expect(kind("%PDF-1.7\n", "/a.png", "image/png")).toEqual([".pdf", "application/pdf", true]);
  expect(kind(encodePng(2, 2, () => [0, 0, 0]), "/a", "image/png")).toEqual([".png", "image/png", false]);
  for (const page of ["<!DOCTYPE html><p>", "\ufeff  <html>", "<!-- x --> <!doctype html>"])
    expect(kind(page, "/a.csv", "text/csv"), page).toEqual([".html", "text/html", true]);
  expect(kind("<svg onload='x'></svg>", "/a.csv")).toEqual([".svg", "image/svg+xml", true]);
  // No known type: nothing is unpacked, and nothing is started.
  for (const data of [gzipSync("a,b"), Buffer.from("MZ\0\0"), Buffer.from("\x7fELF\x02")]) expect(kind(data, "/a.csv", "text/csv")).toEqual([".bin", "application/octet-stream", true]);
});

it("keeps text in another encoding as it came, and says so", () => {
  const data = Buffer.from([0x62, 0xfe, 0x2c, 0x31, 0x0a]);
  const judged = judge(data, said("/a.csv"), 1_024);
  expect(judged).toMatchObject({ ending: ".csv", note: expect.stringContaining("cp1254"), whole: true });
});

it("shows only the first part, and never half a letter", () => {
  const { text, whole } = judge(Buffer.from("ş".repeat(1_000)), said("/a.txt"), 1_023);
  expect(text).toBe("ş".repeat(511));
  expect(whole).toBe(false);
});

it("makes a harmless name of whatever a server calls its file", () => {
  const name = (header: string | null, path = "/data.csv") => sourceName(said(path, null, header));
  expect(name(null)).toBe("data.csv");
  expect(name(null, "/%C5%9Firket.csv")).toBe("şirket.csv");
  expect(name(null, "/")).toBe("data.test");
  expect(name('attachment; filename="../../etc/passwd"')).toBe("passwd");
  expect(name('attachment; filename="C:\\temp\\a.csv"')).toBe("a.csv");
  expect(name("attachment; filename*=UTF-8''%2e%2e%2f%C5%9F.csv; filename=b.csv")).toBe("ş.csv");
  expect(name('attachment; filename="a\u202egnp.csv\u0000\n\u200b"')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  expect(name(`attachment; filename="${"a".repeat(5_000)}.csv"`).length).toBeLessThanOrEqual(180);
  expect(name('attachment; filename=".."')).not.toBe("");
  expect(name("filename=%E0%A4%A; filename*=UTF-8''%E0%A4%A", "/%E0%A4%A")).not.toBe("");
  const slow = Date.now();
  name("filename".repeat(20_000) + " ".repeat(50_000));
  expect(Date.now() - slow).toBeLessThan(1_000);
});

it("skips comments before the first tag, as far as they are closed", () => {
  expect(afterComments(" <!-- a --> \n<!----><p>")).toBe("<p>");
  expect(afterComments("<!-- a <p>")).toBe("<!-- a <p>");
  expect(afterComments("<!-->x-->y")).toBe("y");
  expect(kind("<!-- a -->\n<!-- b --><html>", "/a.csv")[0]).toBe(".html");
  expect(kind("<?xml version='1.0'?> <!-- a --> <!DOCTYPE svg PUBLIC 'x'> <!-- b --> <svg/>", "/a")[0]).toBe(".svg");
  expect(kind("<?xml version='1.0'?><!-- a --><b/>", "/a")[0]).toBe(".xml");
});

// Whatever a server sends is judged without a time limit, so none of it may take long. The first of these
// doubled the time with each comment.
it.each<[string, Buffer | string, string | null, string | null]>([
  ["comments", "<!---->".repeat(290) + "x", null, null],
  ["comments with space between", "<!-- -->\n ".repeat(200) + "x", null, null],
  ["comments never closed", "<!--".repeat(500), null, null],
  ["comments after a declaration", "<?xml?>" + "<!---->".repeat(280) + "x", null, null],
  ["declarations", "<?xml ".repeat(340), null, null],
  ["document types", "<!doctype svg ".repeat(140), null, null],
  ["space", " ".repeat(5_000_000) + "x", null, null],
  ["deep JSON", "[".repeat(7_000_000), "application/json", null],
  ["one line", Buffer.alloc(30_000_000, "a,"), "text/csv", null],
  ["almost text", Buffer.concat([Buffer.alloc(30_000_000, "a"), Buffer.from([0xff])]), "text/csv", null],
  ["archive names", Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.alloc(30_000_000, "xl/workbook.xm")]), null, null],
  ["a type of semicolons", "x", ";".repeat(500_000), null],
  ["a name of spaces", "x", null, "filename" + " ".repeat(500_000)],
  ["names never closed", "x", null, 'filename="'.repeat(50_000)],
  ["names in another form", "x", null, "filename*=utf-8'".repeat(50_000)],
  ["names of quotes", "x", null, "filename*='" + "'".repeat(500_000)],
])("judges hostile input in one pass: %s", (_what, data, contentType, disposition) => {
  const begun = performance.now();
  judge(Buffer.from(data as string), said("/" + "%20".repeat(600) + "a.csv", contentType, disposition), 1_024);
  expect(performance.now() - begun).toBeLessThan(3_000);
}, 10_000);
