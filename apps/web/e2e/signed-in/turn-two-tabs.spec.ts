import { expect } from "@playwright/test";
import { setTurnStartsOpen } from "./database";
import { open } from "./tasks";
import {
  ask,
  button,
  composer,
  expectSound,
  readThread,
  releaseTurn,
  retheme,
  test,
  waitForHeldTurn,
} from "./turns";

// The same reply on two pages, Stop from either, and what a page says when a message is refused or
// long work is paused.

const steps = Array.from({ length: 12 }, (_, index) => ({
  calls: [
    {
      name: "update_plan",
      input: { items: [{ text: `Part ${index + 1}`, status: "in_progress" }] },
    },
  ],
}));

test("a second device follows a twelve-step reply, which folds on both when it ends", async ({ turns }) => {
  const token = `E2E-TABS-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", steps, at: "midAnswer", answer: "All twelve parts.\n\nThat is all." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(desk.page, `Work through it. ${token}`);
  await expect(desk.page.getByText("All twelve parts.")).toBeVisible({ timeout: 30_000 });
  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  for (const { page } of [desk, phone]) {
    await expect(page.getByText("All twelve parts.")).toBeVisible();
    await expect(button(page, "12 steps")).toHaveAttribute("aria-expanded", "true");
    await expect(button(page, "Show 7 earlier steps")).toBeVisible();
    await expect(page.getByRole("region", { name: "Plan" })).toContainText("Part 12");
  }
  await expectSound(desk, "dark", "twelve steps");
  await expectSound(phone, "light", "twelve steps at 320 px");
  await releaseTurn(token);
  for (const { page } of [desk, phone]) {
    await expect(page.getByText("That is all.")).toBeVisible();
    await expect(page.getByText("All twelve parts.")).toHaveCount(1);
    await expect(button(page, /^Worked for /)).toHaveAttribute("aria-expanded", "false");
  }
  await retheme(desk.page, "light");
  await expectSound(desk, "light", "a finished reply");
  await retheme(phone.page, "dark");
  await expectSound(phone, "dark", "a finished reply at 320 px");
  await button(phone.page, /^Worked for /).press("Enter");
  await expect(phone.page.getByRole("group", { name: "Steps of this reply" }).getByRole("listitem")).toHaveCount(12);
});

test("Stop on a second device ends the reply on both", async ({ turns }) => {
  const token = `E2E-STOP-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", at: "midAnswer", answer: "Only this much.\n\nNever this." } });
  const desk = await turns.newChat({ width: 1280, theme: "light" });
  const { threadId } = await ask(desk.page, `Go on for long. ${token}`);
  await expect(desk.page.getByText("Only this much.")).toBeVisible();
  const phone = await turns.device({ width: 375, theme: "dark", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(phone.page.getByText("Only this much.")).toBeVisible();

  await button(phone.page, "Stop").focus();
  await phone.page.keyboard.press("Enter");
  for (const { page } of [phone, desk]) {
    await expect(page.getByText(/Stopped after /)).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText("Only this much.")).toHaveCount(1);
    await expect(button(page, "Send message")).toBeVisible();
  }
  await expect(composer(phone.page)).toBeFocused();
  await expectSound(phone, "dark", "a stopped reply");
  await expectSound(desk, "light", "a stopped reply");
  const { messages, liveTurn } = await readThread(phone.page, threadId);
  expect(liveTurn).toBeUndefined();
  expect(messages.at(-1)).toMatchObject({ content: "Only this much.", turn: { status: "cancelled" } });
});

test("a message refused because too much is running stays in the composer", async ({ turns }) => {
  const token = `E2E-MANY-${Date.now()}`;
  await turns.register({ token, script: { kind: "answer", text: "One more answer." }, hold: true });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  for (let chat = 0; chat < 3; chat += 1) {
    await ask(page, `Question ${chat + 1}. ${token}`);
    await expect(button(page, "Stop")).toBeEnabled();
    await expect(page.getByText("Thinking…")).toBeVisible();
    await button(page, "New chat").first().click();
    await expect(button(page, "Send message")).toBeVisible();
  }
  const words = `The fourth question. ${token}`;
  await ask(page, words);
  const alert = page.getByRole("alert").filter({ hasText: "Three of your replies are unfinished" });
  await expect(alert).toBeVisible();
  await expect(composer(page)).toHaveValue(words);
  await expectSound(desk, "dark", "a refused message");
  await retheme(page, "light");
  await expectSound(desk, "light", "a refused message");
  // Once one of them ends, the same words go through.
  await releaseTurn(token);
  await expect(async () => {
    await button(page, "Send message").click();
    await expect(page.getByText("One more answer.")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await expect(alert).toHaveCount(0);
});

test("with turns paused the page says so and still answers", async ({ turns }) => {
  const token = `E2E-PAUSED-${Date.now()}`;
  await turns.register({ token, script: { kind: "answer", text: "Still answering." } });
  await setTurnStartsOpen(false);
  const phone = await turns.newChat({ width: 320, height: 640, theme: "dark" });
  const { page } = phone;
  await expect(page.getByText("Long work is paused today. SignLoop can still answer.")).toBeVisible();
  await expectSound(phone, "dark", "a paused chat at 320 px");
  const { threadId } = await ask(page, `Are you there? ${token}`);
  await expect(page.getByText("Still answering.")).toBeVisible();
  await expect(button(page, "Send message")).toBeVisible();
  await retheme(page, "light");
  await expectSound(phone, "light", "a paused chat at 320 px");
  const { messages } = await readThread(page, threadId);
  expect(messages.at(-1)!.content).toBe("Still answering.");
  expect(messages.at(-1)!.turn).toBeUndefined();
});

test("a phone's controls are large enough to touch", async ({ turns, browser }) => {
  const token = `E2E-TOUCH-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", steps: steps.slice(0, 7), at: "answer", answer: "Done." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(desk.page, `Seven steps. ${token}`);
  await waitForHeldTurn(token);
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
    for (const name of ["Stop", "Attach files", "7 steps", "Show 2 earlier steps"]) {
      const box = await button(page, name).boundingBox();
      expect(box, name).toBeTruthy();
      expect(box!.height, name).toBeGreaterThanOrEqual(44);
      expect(box!.x + box!.width, name).toBeLessThanOrEqual(320);
    }
  } finally {
    await context.close();
  }
});
