import { expect, type Page } from "@playwright/test";
import { TASK_ORIGIN } from "./env";
import { open } from "./tasks";
import { ask, button, expectSound, readThread, retheme, test } from "./turns";

// Python in a reply, on the machine that runs none (lib/python-workspace/fake.ts): a cell while it
// runs, here and on a second device, until its owner stops it, then a chart and a table, their data,
// an error, and all of it again after a reload.

const cell = (page: Page, n: number) => page.getByRole("region", { name: new RegExp(`^Python cell ${n}(?::|$)`) });
const python = (code: string, description: string) => ({ calls: [{ name: "python", input: { code, description } }] });
const draw = "plt.bar(data.iloc[:, 0].astype(str), data.iloc[:, 1])";

test("a cell runs in view of two devices, and its chart, table and error stay with the reply", async ({ turns }) => {
  const stamp = Date.now();
  await turns.register({ token: `E2E-FILE-${stamp}`, script: { kind: "answer", text: "I have the invoices." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  const rows = Array.from({ length: 60 }, (_, index) => `Vendor ${index + 1},${(index * 37) % 90}`);
  const picker = page.locator('input[type="file"][accept*=".csv"]');
  // The page learns from the account that this chat has a workspace.
  await expect(picker).toBeAttached();
  await picker.setInputFiles({
    name: "invoices.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(["vendor,total", ...rows].join("\n")),
  });
  await expect(page.getByText("invoices.csv")).toBeVisible();
  const { threadId } = await ask(page, `Here are the invoices. E2E-FILE-${stamp}`);
  await expect(page.getByText("I have the invoices.")).toBeVisible();
  const thread = (await readThread(page, threadId)) as unknown as { messages: { files?: { id: string }[] }[] };
  const path = `uploads/${thread.messages[0]!.files![0]!.id}.csv`;

  await turns.register({
    token: `E2E-CODE-${stamp}`,
    script: {
      kind: "tools",
      steps: [
        // It would run for a minute: it ends when its owner stops it, however slow this computer is.
        { say: "Reading the file first.", ...python('print("Reading 60 rows")\ntime.sleep(59)', "Waiting for more") },
        python(`data = pd.read_csv("${path}")\n${draw}\ndisplay(plt.gcf(), data=data)\ndata`, "Totals by vendor"),
        python(draw, "The same without its values"),
        python('raise ValueError("no such month")', "Looking for March"),
      ],
      answer: "Totals differ widely.\n\n![Totals by vendor](fig:2-1)\n\nMarch is missing.",
    },
  });
  const { body } = await ask(page, `Chart the totals. E2E-CODE-${stamp}`);
  expect(body.threadId).toBe(threadId);
  await expect(cell(page, 1).getByText("Running", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Output of Python cell 1 so far" })).toContainText("Reading 60 rows");

  // A phone that joins in the middle of the cell sees the same one.
  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  const small = phone.page;
  await expect(cell(small, 1).getByText("Running", { exact: true })).toBeVisible();
  await expect(small.getByRole("region", { name: "Output of Python cell 1 so far" })).toContainText("Reading 60 rows");
  await expectSound(phone, "light", "a running cell at 320 px");
  await retheme(small, "dark");
  await expectSound(phone, "dark", "a running cell at 320 px");
  await button(small, "Stop cell 1").click();

  for (const view of [page, small]) {
    await expect(view.getByText("March is missing.")).toBeVisible({ timeout: 40_000 });
    // The first chart is in the answer, the second below the steps. Only the first brought its values.
    await expect(view.getByRole("img", { name: /^Totals by vendor\. .*Its values are attached/ })).toBeVisible();
    await expect(view.getByRole("img", { name: /No table of its values is attached/ })).toBeVisible();
    await expect(button(view, "Show data")).toHaveCount(1);
    await expect(view.getByRole("table", { name: /First 50 rows of 60/ })).toBeVisible();
  }

  // Everything comes back after a reload, by keyboard.
  await small.reload();
  await expect(small.getByRole("img", { name: /^Totals by vendor\./ })).toBeVisible();
  const steps = button(small, /^Worked for/);
  await steps.focus();
  await small.keyboard.press("Enter");
  await expect(cell(small, 1).getByText("Stopped", { exact: true })).toBeVisible();
  await expect(cell(small, 2).getByText(/^Ran in \d/)).toBeVisible();
  await expect(cell(small, 4).getByText("ValueError: no such month")).toBeVisible();
  const show = button(small, "Show code of Python cell 4");
  expect((await show.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  await show.focus();
  await small.keyboard.press("Enter");
  await expect(small.getByRole("region", { name: "Code of Python cell 4" })).toContainText('raise ValueError("no such month")');
  await expect(small.getByRole("region", { name: "Errors of Python cell 4" })).toContainText("Traceback");
  await button(small, "Show data").focus();
  await small.keyboard.press("Enter");
  await expect(small.getByRole("table", { name: /^Values behind the chart of Python cell 2/ }).getByRole("cell", { name: "Vendor 2", exact: true })).toBeVisible();
  await retheme(small, "light");
  await expectSound(phone, "light", "a chart, a table and an error at 320 px");
  await retheme(small, "dark");
  await expectSound(phone, "dark", "a chart, a table and an error at 320 px");
  await expectSound(desk, "dark", "the finished reply");

  // The files behind them are the owner's alone, and only these.
  const src = (await small.getByRole("img", { name: /^Totals by vendor\./ }).getAttribute("src"))!;
  expect((await page.request.get(TASK_ORIGIN + src)).headers()["content-type"]).toBe("image/png");
  const download = small.waitForEvent("download");
  await small.getByRole("link", { name: "Download CSV" }).first().click();
  expect((await download).suggestedFilename()).toBe("table.csv");
});

test("an owner who wants to be asked sees the code first, and one who said no is not asked again", async ({ turns }) => {
  const stamp = Date.now();
  const desk = await turns.newChat({ width: 1280, theme: "light" });
  const { page } = desk;
  const setting = async (codeExecution: string) =>
    expect((await page.request.put(`${TASK_ORIGIN}/api/settings`, { data: { codeExecution } })).status()).toBe(200);
  await setting("ask");
  try {
    await turns.register({
      token: `E2E-ASK-${stamp}`,
      script: { kind: "tools", steps: [python("x = 41\nx", "Counting"), python("x += 1\nx", "Counting on")], answer: "Without code, about forty." },
    });
    await ask(page, `Count it. E2E-ASK-${stamp}`);
    await expect(page.getByRole("heading", { name: "Run Python in this reply?" })).toBeVisible();
    await expect(page.getByRole("region", { name: "The code" })).toContainText("x = 41");
    await expectSound(desk, "light", "a request to run Python");
    await retheme(page, "dark");
    await expectSound(desk, "dark", "a request to run Python");
    await button(page, "Don't run").click();
    await expect(page.getByText("Without code, about forty.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Run Python in this reply?" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: /^Python cell/ })).toHaveCount(0);
  } finally {
    await setting("auto");
  }
});
