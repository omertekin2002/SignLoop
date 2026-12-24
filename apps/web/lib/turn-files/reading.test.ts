import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { clean } from "../python-workspace/receipt";
import { sanitizeFile } from "../python-workspace/sanitize";
import { provides, requestedOutputs } from "./deliverables";
import { figuresInOutput } from "./figures";
import * as limits from "./limits";
import { linkedPaths, rewriteLinks } from "./links";
import { readerFor } from "./read-preview";
import { parseVerdict, reviewMessage } from "./review";
import { docx, pdf, pptx, workbook, zip } from "./test-files";
import { placeVersion, VersionError } from "./versions";

it("matches the table in docs/agent-loop-capacity.md, row by row", () => {
  const doc = readFileSync(new URL("../../../../docs/agent-loop-capacity.md", import.meta.url), "utf8");
  const section = doc.split("## 11. Shared files")[1]!.split(/\n## /)[0]!;
  const rows = [...section.matchAll(/^\| ([\d,.]+) \| `([\w.]+)` \|/gm)].map(([, value, name]) => [name!, Number(value!.replaceAll(",", ""))]);
  const flat = Object.entries(limits).flatMap(([group, values]) => Object.entries(values).map(([key, value]) => [`${group}.${key}`, value]));
  expect(Object.fromEntries(rows)).toEqual(Object.fromEntries(flat));
});

it("reads which files were asked for, and stays silent about files that are only mentioned", () => {
  const asked: [string, string[]][] = [
    ["Compare the pricing. Give me a spreadsheet and a 5-slide deck I can show my partner.", ["spreadsheet", "presentation"]],
    ["Create a one-page PDF summary", ["pdf"]],
    ["Can you make me an Excel file and a chart?", ["spreadsheet", "chart"]],
    ["Turn it into a Word document", ["word"]],
    ["Write a report and export it as PDF", ["pdf"]],
    ["Build me a one-page website for the café", ["page"]],
    ["Extract the clauses. I need an XML file with a custom namespace", ["xml"]],
    ["Bana bir sunum hazırla", ["presentation"]],
    ["Bunu excel dosyası olarak kaydet", ["spreadsheet"]],
    ["Write a presentation for the board", ["presentation"]],
  ];
  for (const [text, kinds] of asked) expect(requestedOutputs([text]), text).toEqual(kinds);
  for (const text of [
    "Give me a summary of this PDF",
    "Write a poem about a spreadsheet",
    "What is in the attached presentation?",
    "How do I make a chart in Excel?",
    "Make the totals row bold",
    "Show me the key points from the slides",
    "Do not make a spreadsheet, just tell me",
    "Bu PDF'ten bir özet çıkar",
    "I need help with my deck",
    "Draft an email to the landlord",
  ])
    expect(requestedOutputs([text]), text).toEqual([]);
  // What was added later can take it back.
  expect(requestedOutputs(["Give me a spreadsheet and a deck", "Skip the slides"])).toEqual(["spreadsheet"]);
  expect(requestedOutputs(["Give me a spreadsheet", "Never mind, just answer here"])).toEqual([]);
  expect(provides("spreadsheet", ["a.CSV"], 0)).toBe(true);
  expect(provides("presentation", ["a.pdf"], 3)).toBe(false);
  expect(provides("chart", [], 1)).toBe(true);
});

it("finds figures that a program printed, however they are written, and calls nothing else so", () => {
  const output = ["Total: 1234.5\n17 rows\n0.125", "88,000"];
  expect(figuresInOutput("**1,234.50** or 1.234,50 of 88 000; 999.10 more in 2026", output)).toEqual(["1,234.50", "1.234,50", "88 000"]);
  expect(figuresInOutput("Rounded to 0.13", output)).toEqual(["0.13"]);
  expect(figuresInOutput("`1234.5` and [link](https://x.test/1234.5)", output)).toEqual([]);
  expect(figuresInOutput("About 1,235", ["none"])).toEqual([]);
});

it("rewrites links to files that were shared, and turns the others into words", () => {
  const file = (name: string, url: string) => ({ id: name, name, mediaType: "x", size: 1, url });
  const id = "11111111-1111-4111-8111-111111111111";
  const own = `/api/chat/threads/${id}/files/${id}`;
  const shared = [
    { file: file("Fiyat listesi.xlsx", "/u/1"), path: "outputs/fiyat.xlsx" },
    { file: file("Fiyat listesi.xlsx", "/u/2"), path: "outputs/v2/fiyat.xlsx" },
  ];
  const cases: [string, string][] = [
    ["[a](sandbox:/mnt/data/fiyat.xlsx)", "[a](/u/2)"],
    ["[a](/work/outputs/fiyat.xlsx)", "[a](/u/1)"],
    ["[a](sandbox:/work/outputs/v2/fiyat.xlsx \"Title\")", "[a](/u/2)"],
    ["[a](sandbox:/mnt/data/Fiyat%20listesi.xlsx)", "[a](/u/2)"],
    ["![Chart](/mnt/data/chart.png)", "Chart (not shared)"],
    ["[](/work/../etc/passwd)", "File (not shared)"],
    [`[x](${own})`, `[x](${own})`],
    [`[x](/api/chat/threads/${id}/files/${"2".repeat(8)}-1111-4111-8111-111111111111)`, "x (not shared)"],
    ["[site](https://x.test/outputs/a.csv)", "[site](https://x.test/outputs/a.csv)"],
    ["```\n[a](sandbox:/mnt/data/fiyat.xlsx)\n```", "```\n[a](sandbox:/mnt/data/fiyat.xlsx)\n```"],
  ];
  for (const [text, result] of cases) expect(rewriteLinks(text, shared, new Set([id])), text).toBe(result);
  expect(linkedPaths("[a](sandbox:/mnt/data/x.csv) [b](outputs/y.csv) `[c](/work/z.csv)`")).toEqual(["x.csv", "outputs/y.csv"]);
});

it("places a version after the newest, from the one that was named", () => {
  const known = (id: string, fileId: string, revision: number, name: string, path: string | null = null, runId: string | null = null) => ({ id, fileId, revision, name, path, runId });
  const a = [known("a2", "a", 2, "Pricing.xlsx", "outputs/p.xlsx"), known("a1", "a", 1, "Pricing.xlsx", "outputs/p.xlsx"), known("d1", "d", 1, "brief.docx")];
  const place = (file: object, named: string[] = [], list = a) => placeVersion(list, { name: "other.xlsx", path: null, ...file }, { runId: "run", named });
  expect(place({})).toBeNull();
  expect(place({ path: "outputs/p.xlsx" })).toEqual({ fileId: "a", base: 2, revision: 3 });
  expect(place({ name: "PRICING.xlsx" }, ["a1"])).toEqual({ fileId: "a", base: 1, revision: 3 });
  expect(place({ basedOn: "a1" }, ["a1"])).toEqual({ fileId: "a", base: 1, revision: 3 });
  expect(() => place({ basedOn: "a1" })).toThrow(VersionError);
  expect(() => place({ basedOn: "gone" })).toThrow(/names no file/);
  // A PDF made from a document is a file of its own.
  expect(place({ name: "brief.pdf", basedOn: "d1" })).toBeNull();
  // Corrected within the same reply, it goes on from there.
  expect(place({ name: "Pricing.xlsx" }, ["a1"], [known("a3", "a", 3, "Pricing.xlsx", null, "run"), ...a])).toEqual({ fileId: "a", base: 3, revision: 4 });
});

it("previews within its limits, and says what it left out", () => {
  const read = (name: string, data: Buffer) => {
    const reader = readerFor(name);
    if (!reader || typeof reader === "string") throw new Error("No reader");
    return reader.read(data, name);
  };
  const wide = workbook([
    { name: "Long", rows: Array.from({ length: limits.PREVIEWS.rows + 5 }, (_, n) => [n, "x".repeat(300)]) },
    { name: "Secret", rows: [["a"]], hidden: true },
  ]);
  const grid = read("a.xlsx", wide);
  if (grid.kind !== "grid") throw new Error("Not a grid");
  expect(grid.sheets[0]).toMatchObject({ truncated: true, columns: 2 });
  expect(grid.sheets[0]!.rows).toHaveLength(limits.PREVIEWS.rows);
  expect(grid.sheets[0]!.rows[0]![1]).toHaveLength(limits.PREVIEWS.cellCharacters);
  expect(grid.sheets[1]).toMatchObject({ name: "Secret", hidden: true });
  expect(read("a.csv", Buffer.from("a;b\n1;2"))).toMatchObject({ sheets: [{ rows: [["a", "b"], ["1", "2"]] }] });
  expect(read("a.csv", Buffer.from("a\n" + "1\n".repeat(600)))).toMatchObject({ sheets: [{ truncated: true }] });
  expect(read("a.txt", Buffer.from("x".repeat(200_001)))).toMatchObject({ truncated: true });
  // Marks that reorder text are shown, not obeyed.
  expect(read("a.txt", Buffer.from("a\u202eb"))).toEqual({ kind: "text", text: "a\ufffdb" });
  for (const name of ["a.html", "a.svg", "a.zip", "a.exe"]) expect(readerFor(name)).toBeNull();
});

it("gives the tests files that pass the real check", async () => {
  for (const [name, data] of [
    ["a.xlsx", workbook([{ name: "S", rows: [["a", 1, { formula: "SUM(B1)" }]] }])],
    ["a.docx", docx(["# T", "text"])],
    ["a.pptx", pptx([{ title: "T", lines: ["x"] }])],
    ["a.pdf", await pdf(["x"])],
    ["a.zip", zip({ "a.csv": "a,b" })],
  ] as const)
    expect(await sanitizeFile(name, data), name).toMatchObject({ ok: true, active: false });
});

it("reads a second reader's verdict strictly and gives it everything as data", () => {
  expect(parseVerdict('Sure: {"problems": []}')).toEqual([]);
  expect(parseVerdict('```json\n{"problems":["One is missing."]}\n```')).toEqual(["One is missing."]);
  for (const text of ["", "All good", '{"problems":"none"}', '{"problems":[1]}', "{"]) expect(parseVerdict(text), text).toBeNull();
  const message = reviewMessage({ requests: ["Do it"], answer: "Done", files: [{ name: "a", text: "x".repeat(30_000) }, { name: "b", text: "short" }] });
  expect(message).toContain('"cutOff":true');
  expect(message.length).toBeLessThan(25_000);
  expect(clean(message)).toBe(message);
});
