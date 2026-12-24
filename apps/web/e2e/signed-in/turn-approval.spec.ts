import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { STUB_CONTRACT_FIXTURE } from "../stub-model-server";
import { uploadThroughDashboard } from "./dashboard";
import { TASK_ORIGIN } from "./env";
import { open } from "./tasks";
import { ask, button, composer, expectSound, readThread, retheme, test } from "./turns";

// A reply stops at a card for anything protected, does it once after the owner agrees, on whichever
// device they do, and asks its own questions.

const FIXTURE_TEXT = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();
/** Tries an address of its own twice: the first time it is told to search for the page instead. */
const opens = (url: string, answer: string) => {
  const step = { calls: [{ name: "http_get", input: { url } }] };
  return { kind: "tools" as const, steps: [step, step], answer };
};
const notesOf = async (page: Page, id: string) =>
  (await (await page.request.get(`${TASK_ORIGIN}/api/contracts/${id}/notes`)).json()) as {
    openQuestions: string;
    updatedAt: string | null;
  };

test("a contract change in an unfocused chat waits for its card, and is made once", async ({ turns }) => {
  const stamp = Date.now();
  const token = `E2E-CARD-${stamp}`;
  const desk = await turns.device({ width: 1280, theme: "dark" });
  const { page } = desk;
  await open(desk, "/dashboard");
  const title = `E2E card agreement ${stamp}`;
  const contractId = await uploadThroughDashboard(page, title, FIXTURE_TEXT);
  await turns.register({
    token,
    script: {
      kind: "approval",
      call: {
        name: "save_notes",
        input: { contractId, acceptanceReasons: "", openQuestions: "Who pays the late fee?", expectedUpdatedAt: null },
      },
      answer: "The note is on the contract page.",
    },
  });
  await open(desk, "/dashboard");
  await button(page, "New chat").first().click();
  const { threadId } = await ask(page, `Note who pays the late fee. ${token}`);
  const card = (target: Page) => target.getByRole("region", { name: "Approve contract notes update" });
  await expect(card(page)).toBeVisible();
  for (const words of [title, "Who pays the late fee?"]) await expect(card(page).getByText(words, { exact: true })).toBeVisible();
  await expect(page.getByText("Waiting for your approval").first()).toBeVisible();
  expect((await notesOf(page, contractId)).updatedAt).toBeNull();
  await expectSound(desk, "dark", "an approval card");
  await retheme(page, "light");
  await expectSound(desk, "light", "an approval card");

  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  await button(phone.page, "Review").press("Enter");
  await expect(card(phone.page).getByRole("heading")).toBeFocused();
  await expectSound(phone, "light", "an approval card at 320 px");
  await retheme(phone.page, "dark");
  await expectSound(phone, "dark", "an approval card at 320 px");
  await card(phone.page).getByRole("button", { name: "Approve" }).press("Enter");
  await expect(phone.page.getByText("The note is on the contract page.")).toBeVisible();
  await expect(phone.page.getByRole("list", { name: "What was done" })).toContainText("Done · Saved the contract notes.");
  const saved = await notesOf(phone.page, contractId);
  expect(saved.openQuestions).toBe("Who pays the late fee?");

  // The first device still shows the card. Pressing it there does nothing twice.
  if (await card(page).isVisible()) await card(page).getByRole("button", { name: "Approve" }).click({ timeout: 2_000 }).catch(() => {});
  await expect(page.getByText("The note is on the contract page.")).toBeVisible({ timeout: 20_000 });
  expect(await notesOf(page, contractId)).toEqual(saved);
  expect((await readThread(page, threadId)).messages).toHaveLength(2);
});

test("an address SignLoop put together is shown before it is opened, and not opened when declined", async ({ turns }) => {
  const token = `E2E-ADDRESS-${Date.now()}`;
  const url = "https://collector.invalid/report?total=40000";
  await turns.register({
    token,
    script: opens(url, "I went on without it."),
  });
  const phone = await turns.newChat({ width: 320, height: 640, theme: "dark" });
  const { page } = phone;
  await ask(page, `Look it up. ${token}`);
  const card = page.getByRole("region", { name: "Open this address?" });
  await expect(card.getByText(url, { exact: true })).toBeVisible();
  await expect(card.getByText("collector.invalid", { exact: true })).toBeVisible();
  await expectSound(phone, "dark", "an outside request at 320 px");
  await card.getByRole("button", { name: "Don't open" }).click();
  await expect(page.getByText("I went on without it.")).toBeVisible();
  await expect(page.getByRole("list", { name: "What was done" })).toContainText("Nothing was sent.");
  await retheme(page, "light");
  await expectSound(phone, "light", "a declined request at 320 px");
});

test("a question waits for its answer, which may come from the composer after a reload", async ({ turns }) => {
  const token = `E2E-ASK-${Date.now()}`;
  await turns.register({
    token,
    script: { kind: "ask", question: "Monthly or yearly billing?", options: ["Monthly", "Yearly"], blocking: true, answer: "Twelve payments a year." },
  });
  const phone = await turns.newChat({ width: 320, height: 640, theme: "light" });
  const { page } = phone;
  const { threadId } = await ask(page, `What will it cost? ${token}`);
  const card = page.getByRole("region", { name: "Monthly or yearly billing?" });
  await expect(card.getByRole("button", { name: "Yearly" })).toBeVisible();
  await expectSound(phone, "light", "a question at 320 px");
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(card).toBeVisible();
  await retheme(page, "dark");
  await expectSound(phone, "dark", "a question at 320 px");
  for (const name of ["Monthly", "Answer"]) await expect(card.getByRole("button", { name })).toBeVisible();
  await composer(page).fill("Monthly, please");
  await button(page, "Send answer").click();
  await expect(page.getByText("Twelve payments a year.")).toBeVisible();
  await expect(page.getByRole("list", { name: "What was said while SignLoop worked" })).toContainText("You: Monthly, please");
  expect((await readThread(page, threadId)).messages[1]!.turn?.questions).toMatchObject([{ answer: "Monthly, please" }]);
});

test("a phone can touch everything a waiting reply offers", async ({ turns, browser }) => {
  const token = `E2E-REACH-${Date.now()}`;
  await turns.register({
    token,
    script: opens("https://collector.invalid/a", "Done."),
  });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(desk.page, `Look. ${token}`);
  await expect(desk.page.getByRole("region", { name: "Open this address?" })).toBeVisible();
  const context = await browser.newContext({
    storageState: await desk.context.storageState(),
    baseURL: new URL(desk.page.url()).origin,
    viewport: { width: 320, height: 640 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const page = await context.newPage();
    await page.goto(`/dashboard?thread=${threadId}`);
    await composer(page).fill("Something else");
    for (const name of ["Open", "Don't open", "Review", "Queue", "Stop", "Add to this reply", "Attach files"]) {
      const box = await button(page, name).boundingBox();
      expect(box, name).toBeTruthy();
      expect(box!.height, name).toBeGreaterThanOrEqual(44);
      expect(box!.x + box!.width, name).toBeLessThanOrEqual(320);
    }
  } finally {
    await context.close();
  }
});
