import { readFileSync } from "node:fs";
import { marked } from "marked";
import { expect, it } from "vitest";
import { clean } from "../python-workspace/receipt";
import { sanitizeFile } from "../python-workspace/sanitize";
import { provides, requestedOutputs } from "./deliverables";
import { figuresInOutput } from "./figures";
import * as limits from "./limits";
import { fileLinks, plainWords, rewriteLinks, versionFor, type FileLink } from "./links";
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
  expect(provides("spreadsheet", "a.CSV")).toBe(true);
  expect(provides("presentation", "a.pdf")).toBe(false);
});

it("finds figures that a program printed, however they are written, and calls nothing else so", () => {
  const output = ["Total: 1234.5\n17 rows\n0.125", "88,000"];
  expect(figuresInOutput("**1,234.50** or 1.234,50 of 88 000; 999.10 more in 2026", output)).toEqual(["1,234.50", "1.234,50", "88 000"]);
  expect(figuresInOutput("Rounded to 0.13", output)).toEqual(["0.13"]);
  expect(figuresInOutput("`1234.5` and [link](https://x.test/1234.5)", output)).toEqual([]);
  expect(figuresInOutput("About 1,235", ["none"])).toEqual([]);
});

it("leads a link to the one version it names, and turns any other into words", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const own = `/api/chat/threads/${id}/files/${id}`;
  const shared = [
    { id: "s1", path: "outputs/fiyat.xlsx", name: "Fiyat listesi.xlsx", family: "a" },
    { id: "s2", path: "outputs/v2/fiyat.xlsx", name: "Fiyat (2).xlsx", family: "b" },
    { id: "s3", path: "outputs/bill.csv", name: "bill.csv", family: "c" },
    { id: "h1", path: null, name: "letter.pdf", family: "d" },
    { id: "h2", path: null, name: "letter.pdf", family: "d" },
  ];
  // bill.csv was written again after it had been shared.
  const current = [
    ...shared.flatMap(({ id: item, path }) => (path && item !== "s3" ? [{ id: item, path }] : [])),
    { id: "newer", path: "outputs/bill.csv" },
  ];
  const known = new Set([id, "s1", "s2", "s3", "h1", "h2"]);
  const addressOf = (link: FileLink) => {
    const found = versionFor(link, current, shared);
    return found && known.has(found.id) ? `/u/${found.id}` : null;
  };
  const cases: [string, string][] = [
    ["[a](/work/outputs/fiyat.xlsx)", "[a](/u/s1)"],
    ["[a](sandbox:/work/outputs/v2/fiyat.xlsx \"Title\")", "[a](/u/s2)"],
    // A bare name leads somewhere only where one file has it.
    ["[a](sandbox:/mnt/data/fiyat.xlsx)", "a (not shared)"],
    ["[a](sandbox:/mnt/data/Fiyat%20listesi.xlsx)", "[a](/u/s1)"],
    ["[a](sandbox:/mnt/data/letter.pdf)", "[a](/u/h2)"],
    ["[a](/work/letter.pdf)", "a (not shared)"],
    ["[a](/work/outputs/redacted/fiyat.xlsx)", "a (not shared)"],
    ["[a](outputs/bill.csv)", "a (not shared)"],
    ["![Chart](/mnt/data/chart.png)", "Chart (not shared)"],
    ["[](/work/../etc/passwd)", "File (not shared)"],
    ["[](/work/outputs/a*b*%5Bc%5D.csv)", "a\\*b\\*\\[c\\]\\.csv (not shared)"],
    [`[x](${own})`, `[x](${own})`],
    [`[x](/api/chat/threads/${id}/files/${"2".repeat(8)}-1111-4111-8111-111111111111)`, "x (not shared)"],
    [`[x](/api/chat/threads/${"2".repeat(8)}-1111-4111-8111-111111111111/files/${id})`, "x (not shared)"],
    ["[site](https://x.test/outputs/a.csv)", "[site](https://x.test/outputs/a.csv)"],
    ["```\n[a](sandbox:/mnt/data/fiyat.xlsx)\n```", "```\n[a](sandbox:/mnt/data/fiyat.xlsx)\n```"],
  ];
  for (const [text, result] of cases) expect(rewriteLinks(text, addressOf, id, known), text).toBe(result);
  expect(fileLinks("[a](sandbox:/mnt/data/x.csv) [b](outputs/y.csv) `[c](/work/z.csv)`")).toEqual([
    { path: "x.csv", bare: true },
    { path: "outputs/y.csv", bare: false },
  ]);
});

it("reads links in a time that grows with the text, whatever it is", () => {
  const start = "[x](sandbox:/mnt/data/a";
  for (const text of [start + " ".repeat(200_000) + "X", start.repeat(8_000), `${start} "`.repeat(8_000), "[".repeat(200_000)]) {
    const began = performance.now();
    expect(fileLinks(text)).toEqual([]);
    expect(performance.now() - began, text.slice(0, 30)).toBeLessThan(2_000);
  }
  expect(fileLinks('[a](<sandbox:/mnt/data/x y.csv>) [b](outputs/z.csv   "A (new) title"  )')).toEqual([
    { path: "x y.csv", bare: true },
    { path: "outputs/z.csv", bare: false },
  ]);
});

it("keeps words that are not the answer's own as words", () => {
  const html = marked.parse(plainWords("**Pay** [here](https://evil.test) or www.evil.test, a@evil.test <img src=x>\n# Now `x` ~~y~~")) as string;
  expect(html).not.toMatch(/<(?!\/?p>)/);
  expect(html).toContain("**Pay**");
});

it("places a version after the newest, from the one that was named", () => {
  const known = (id: string, fileId: string, revision: number, name: string, path: string | null = null, runId: string | null = null, base: number | null = null) => ({ id, fileId, revision, base, name, path, runId });
  const a = [known("a2", "a", 2, "Pricing.xlsx", "outputs/p.xlsx"), known("a1", "a", 1, "Pricing.xlsx", "outputs/p.xlsx"), known("d1", "d", 1, "brief.docx")];
  const place = (file: object, named: string[] = [], list = a) => placeVersion(list, { name: "other.xlsx", path: null, ...file }, { runs: ["run"], named });
  expect(place({})).toBeNull();
  expect(place({ path: "outputs/p.xlsx" })).toEqual({ fileId: "a", base: 2, revision: 3 });
  expect(place({ name: "PRICING.xlsx" }, ["a1"])).toEqual({ fileId: "a", base: 1, revision: 3 });
  expect(place({ basedOn: "a1" }, ["a1"])).toEqual({ fileId: "a", base: 1, revision: 3 });
  expect(() => place({ basedOn: "a1" })).toThrow(VersionError);
  expect(() => place({ basedOn: "gone" })).toThrow(/names no file/);
  // A PDF made from a document is a file of its own.
  expect(place({ name: "brief.pdf", basedOn: "d1" })).toBeNull();
  // Two files of one name: the one its owner chose.
  const twins = [known("b1", "b", 1, "Pricing.xlsx", "outputs/new/p.xlsx"), ...a];
  expect(place({ name: "Pricing.xlsx" }, [], twins)).toMatchObject({ fileId: "b" });
  expect(place({ name: "Pricing.xlsx", path: "outputs/new/p.xlsx" }, ["a1"], twins)).toEqual({ fileId: "a", base: 1, revision: 3 });
  // Corrected within the same reply, it goes on from there.
  const mine = (base: number) => [known("a3", "a", 3, "Pricing.xlsx", null, "run", base), ...a];
  expect(place({ name: "Pricing.xlsx" }, ["a1"], mine(1))).toEqual({ fileId: "a", base: 3, revision: 4 });
  expect(place({ basedOn: "a3" }, ["a1"], mine(1))).toEqual({ fileId: "a", base: 3, revision: 4 });
  // What its owner chose wins over the newest, over the model, and over work of this reply that began elsewhere.
  expect(() => place({ basedOn: "a2" }, ["a1"])).toThrow(/chose Pricing.xlsx version 1/);
  expect(() => place({ basedOn: "a3" }, ["a1"], mine(2))).toThrow(VersionError);
  expect(place({ name: "Pricing.xlsx" }, ["a1"], mine(2))).toEqual({ fileId: "a", base: 1, revision: 4 });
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
  expect(read("a.csv", Buffer.from("name;price\n1,5;2,5\n3,5;4,5"))).toMatchObject({ sheets: [{ columns: 2, rows: [["name", "price"], ["1,5", "2,5"], ["3,5", "4,5"]] }] });
  expect(read("a.csv", Buffer.from("a\tb\n1\t2"))).toMatchObject({ sheets: [{ columns: 2 }] });
  expect(read("a.csv", Buffer.from(`${"x,".repeat(200)}y\n${"z".repeat(5_000)},1`))).toMatchObject({ sheets: [{ columns: limits.PREVIEWS.columns, truncated: true }] });
  // Cut in the middle of a character and of a record: neither is shown.
  const long = read("a.csv", Buffer.from("ğ,1\n".repeat(limits.PREVIEWS.scanBytes / 5 + 10)));
  expect(long).toMatchObject({ sheets: [{ truncated: true }] });
  expect(JSON.stringify(long)).not.toContain("\ufffd");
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
