import { expect, type Page } from "@playwright/test";
import { workbook } from "../../lib/turn-files/test-files";
import { TASK_ORIGIN } from "./env";
import { open } from "./tasks";
import { ask, button, composer, expectSound, retheme, test } from "./turns";

// Files a reply makes: shared, checked and shown on the page, previewed beside the chat and on a phone,
// and changed from an older version. The machine runs no Python (lib/python-workspace/fake.ts), but the
// files are real and so are their checks.

const files = (page: Page) => page.getByRole("list", { name: "Files of this reply" }).last().getByRole("listitem");
const put = (path: string, data: Buffer) => `Path(${JSON.stringify(path)}).write_bytes(base64.b64decode("${data.toString("base64")}"))`;
const prices = (total: number, bold: boolean) =>
  workbook([
    { name: "Fiyatlar", rows: [["Tool", "Price"], ["Alpha", 900.25], ["Beta", 334.25], ["Total", { formula: "SUM(B2:B3)", value: total }]], bold: bold ? [0, 3] : [0] },
    { name: "Notes", rows: [["Collected on"], [{ date: 46015 }]] },
  ]);
const cell = (...code: string[]) => ({ name: "python", input: { code: ["import base64", ...code].join("\n"), description: "Writing the files" } });
const share = (...items: object[]) => ({ name: "share_files", input: { files: items } });

test("files are shared, previewed and changed from an older version, here and on a phone", async ({ turns }) => {
  const stamp = Date.now();
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  await turns.register({
    token: `E2E-MAKE-${stamp}`,
    script: {
      kind: "tools",
      steps: [
        { calls: [cell(put("outputs/pricing.xlsx", prices(1234.5, true)), 'Path("outputs/site.html").write_text("<h1>Prices</h1>")', 'print("Total 1234.5")'), share({ path: "outputs/pricing.xlsx" }, { path: "outputs/site.html" })] },
        { calls: [
          { name: "create_file", input: { name: "summary", format: "pdf", content: "# Summary\n\nTwo tools were compared." } },
          { name: "create_file", input: { name: "brief", format: "docx", content: "# Brief\n\nBeta costs less." } },
        ] },
      ],
      answer: "The total is **1,234.50**. See the [price list](sandbox:/mnt/data/pricing.xlsx).",
    },
  });
  const { threadId } = await ask(page, `Give me a spreadsheet of the prices, a PDF summary and a Word brief. E2E-MAKE-${stamp}`);
  await expect(page.getByText("The total is")).toBeVisible();
  await expect(files(page)).toHaveCount(4);
  await expect(files(page).filter({ hasText: "pricing.xlsx" })).toContainText(/Spreadsheet · \d+ (?:KB|B)\s*·\s*Checked/);
  await expect(files(page).filter({ hasText: "site.html" })).toContainText("Untrusted file");
  await expect(page.getByRole("region", { name: "What was checked" })).toContainText("In the output: 1,234.50");
  await expect(page.getByRole("region", { name: "What was checked" })).toContainText("3 files were opened again");
  // The model's own kind of link leads to the file now.
  await expect(page.getByRole("link", { name: "price list" })).toHaveAttribute("href", /^\/api\/chat\/threads\/[\w-]+\/files\/[\w-]+$/);

  // Beside the chat on a wide screen, by keyboard.
  await button(page, "Preview pricing.xlsx").focus();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("complementary", { name: "pricing.xlsx" });
  const table = panel.getByRole("table", { name: "pricing.xlsx, sheet Fiyatlar" });
  await expect(table.getByRole("cell", { name: "Total" })).toHaveCSS("font-weight", "700");
  await expect(table.getByRole("cell", { name: "Alpha" })).toHaveCSS("font-weight", "400");
  await expect(table.getByText("=SUM(B2:B3)")).toBeVisible();
  await expectSound(desk, "dark", "a workbook beside the chat");
  await retheme(page, "light");
  await expectSound(desk, "light", "a workbook beside the chat");
  await button(page, "Notes").click();
  await expect(panel.getByRole("cell", { name: "2025-12-24" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button(page, "Preview pricing.xlsx")).toBeFocused();

  await turns.register({
    token: `E2E-NEXT-${stamp}`,
    script: { kind: "tools", steps: [{ calls: [cell(put("outputs/pricing.xlsx", prices(1300, false))), share({ path: "outputs/pricing.xlsx" })] }], answer: "The new prices are in." },
  });
  await ask(page, `Update the prices. E2E-NEXT-${stamp}`);
  await expect(files(page)).toContainText([/v2 · changed from v1\s*·\s*Checked/]);

  // On a phone: the first version, though a second exists.
  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  const small = phone.page;
  await button(small, "More for pricing.xlsx v2").click();
  await small.getByRole("menuitem", { name: "Version history" }).click();
  const history = small.getByRole("dialog", { name: "Versions of pricing.xlsx" });
  await expect(history.getByText(/^Version \d/)).toHaveCount(2);
  await expectSound(phone, "light", "the version history at 320 px");
  await retheme(small, "dark");
  await expectSound(phone, "dark", "the version history at 320 px");
  await button(small, "Edit in a follow-up: pricing.xlsx v1").click();
  await expect(composer(small)).toBeFocused();
  await expect(button(small, "Remove pricing.xlsx v1")).toBeVisible();
  await turns.register({
    token: `E2E-BOLD-${stamp}`,
    script: { kind: "tools", steps: [{ calls: [cell(put("outputs/pricing.xlsx", prices(1234.51, true))), share({ path: "outputs/pricing.xlsx" })] }], answer: "The totals row is bold." },
  });
  const { body } = await ask(small, `Bold the totals row. E2E-BOLD-${stamp}`);
  expect(body.artifactRefs).toEqual([{ id: expect.any(String), version: 1 }]);
  await expect(files(small)).toContainText([/v3 · changed from v1\s*·\s*Checked/]);
  await expect(small.getByText("About pricing.xlsx v1")).toBeVisible();

  // Everything is there after a reload, which brings back the theme of the device, and opens over the chat.
  await small.reload();
  const dialog = (name: string) => small.getByRole("dialog", { name });
  await button(small, "Preview summary.pdf").click();
  await expect(dialog("summary.pdf").getByText("Page 1 of 1")).toBeVisible({ timeout: 20_000 });
  await expect(dialog("summary.pdf").getByRole("img", { name: /^Page 1 of summary\.pdf/ })).toHaveJSProperty("naturalWidth", 600);
  await expectSound(phone, "light", "a PDF at 320 px");
  await small.keyboard.press("Escape");
  await expect(button(small, "Preview summary.pdf")).toBeFocused();
  await button(small, "Preview brief.docx").click();
  await expect(dialog("brief.docx").getByRole("heading", { name: "Brief" })).toHaveCount(1);
  await expect(dialog("brief.docx").getByText(/This is an outline of the words/)).toBeVisible();
  await retheme(small, "dark");
  await expectSound(phone, "dark", "an outline at 320 px");
  await small.keyboard.press("Escape");
  await expectSound(phone, "dark", "the files of a reply at 320 px");

  const site = small.getByRole("listitem").filter({ hasText: "site.html" });
  const saved = small.waitForEvent("download");
  await site.getByRole("link", { name: "Download site.html" }).click();
  expect((await saved).suggestedFilename()).toBe("site.html");
  const href = (await site.getByRole("link", { name: "Download site.html" }).getAttribute("href"))!;
  expect((await page.request.get(TASK_ORIGIN + href)).headers()["content-type"]).toBe("application/octet-stream");
});
