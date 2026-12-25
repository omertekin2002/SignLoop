import { expect, type Locator, type Page } from "@playwright/test";
import { TASK_ORIGIN } from "./env";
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

// How hard a reply thinks: the control in the composer, a change the model makes, and the offer that
// takes its place when Settings leaves the decision to the owner. The stub answers as the custom
// endpoint, which has no setting above Thinking, so a Deep reply says Thinking there.

// The setting belongs to the account, so a test that failed halfway must not leave it off.
test.afterEach(async ({ turns }) => {
  const { page } = await turns.device({ width: 1280, theme: "dark" });
  const saved = await page.request.put(`${TASK_ORIGIN}/api/settings`, { data: { effortAuto: true } });
  expect(saved.status()).toBe(200);
});

const expectTouchable = async (control: Locator) => {
  await expect(control).toBeVisible();
  expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
};

const level = (page: Page) => page.getByRole("combobox", { name: /^Thinking level/ });

test("the owner picks a level, and on Auto the model raises it with a reason", async ({ turns }) => {
  const stamp = Date.now();
  const raise = { name: "set_effort", input: { level: "thinking", reason: "Comparing three official texts" } };
  await turns.register({ token: `E2E-RAISE-${stamp}`, script: { kind: "hold", steps: [{ calls: [raise] }], at: "answer", answer: "They differ in two points." } });
  await turns.register({ token: `E2E-DEEP-${stamp}`, script: { kind: "answer", text: "A thorough answer." } });
  const desk = await turns.newChat({ width: 1280, theme: "light" });
  const { page } = desk;
  await expect(level(page)).toHaveAccessibleName("Thinking level: Auto · Instant");
  const { threadId, body } = await ask(page, `Compare the three texts. E2E-RAISE-${stamp}`);
  expect(body.level).toBe("auto");
  await waitForHeldTurn(`E2E-RAISE-${stamp}`);
  await expect(page.getByText("Thinking harder · Comparing three official texts")).toBeVisible();
  await expect(page.getByText("e2e-stub · Thinking", { exact: true })).toBeVisible();
  await expectSound(desk, "light", "a reply whose level was raised");
  await retheme(page, "dark");
  await expectSound(desk, "dark", "a reply whose level was raised");
  await releaseTurn(`E2E-RAISE-${stamp}`);
  await expect(page.getByText("They differ in two points.")).toBeVisible();
  await expect(level(page)).toHaveAccessibleName("Thinking level: Auto · Thinking");

  // On a phone, by touch and by keyboard.
  const phone = await turns.device({ width: 320, height: 640, theme: "dark", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  const small = phone.page;
  await expect(small.getByText("Thinking harder · Comparing three official texts")).toBeVisible();
  await expect(level(small)).toHaveAccessibleName("Thinking level: Auto · Thinking");
  await level(small).focus();
  await small.keyboard.press("Enter");
  await expect(small.getByRole("option", { name: /^Deep/ })).toBeVisible();
  await expectSound(phone, "dark", "the open level control at 320 px");
  await retheme(small, "light");
  await expectSound(phone, "light", "the open level control at 320 px");
  await small.getByRole("option", { name: /^Deep/ }).click();
  await expect(level(small)).toBeFocused();
  expect((await ask(small, `Look deeper. E2E-DEEP-${stamp}`)).body.level).toBe("deep");
  await expect(small.getByText("A thorough answer.")).toBeVisible();
  await expect(small.getByText("e2e-stub · Thinking", { exact: true })).toHaveCount(2);
  // The chat remembers it on every device.
  await open(desk, `/dashboard?thread=${threadId}`);
  await expect(level(page)).toHaveAccessibleName("Thinking level: Deep");
});

test("with Think longer automatically off a reply offers to think longer, once", async ({ turns, browser }) => {
  const token = `E2E-OFFER-${Date.now()}`;
  await turns.register({ token, script: { kind: "effort", level: "thinking", reason: "Comparing three official texts", answer: "A short answer." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  await open(desk, "/settings");
  const automatic = page.getByRole("checkbox", { name: /^Think longer automatically/ });
  await expect(automatic).toBeChecked();
  const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/api/settings"));
  await automatic.click();
  expect((await saved).status()).toBe(200);
  await expect(automatic).not.toBeChecked();
  await expectSound(desk, "dark", "the thinking setting");
  await retheme(page, "light");
  await expectSound(desk, "light", "the thinking setting");

  await open(desk, "/dashboard");
  await button(page, "New chat").first().click();
  const { threadId } = await ask(page, `Compare the three texts. ${token}`);
  await expect(page.getByText("A short answer.")).toBeVisible();
  const card = page.getByRole("region", { name: "SignLoop suggests Thinking for this: Comparing three official texts." });
  await expect(card).toBeVisible();
  await expect(page.getByText("e2e-stub · Instant", { exact: true })).toBeVisible();
  await expectSound(desk, "dark", "an offer to think longer");
  await retheme(page, "light");
  await expectSound(desk, "light", "an offer to think longer");
  const phone = await turns.device({ width: 320, height: 640, theme: "dark", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  const press = button(phone.page, "Think longer");
  await expect(press).toBeVisible();
  await expectSound(phone, "dark", "an offer at 320 px");

  const touch = await browser.newContext({
    storageState: await desk.context.storageState(),
    baseURL: TASK_ORIGIN,
    viewport: { width: 320, height: 640 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const hand = await touch.newPage();
    await hand.goto(`/dashboard?thread=${threadId}`);
    for (const name of ["Think longer", "Keep Instant"]) await expectTouchable(button(hand, name));
    await expectTouchable(level(hand));
    await level(hand).tap();
    await expectTouchable(hand.getByRole("option", { name: /^Thinking/ }));
  } finally {
    await touch.close();
  }

  // The desktop takes it up; the phone still shows it and is refused.
  await button(page, "Think longer").click();
  await expect(composer(page)).toBeFocused();
  await expect(card).toHaveCount(0);
  await expect.poll(async () => (await readThread(page, threadId)).messages.length, { timeout: 30_000 }).toBe(4);
  const { messages } = await readThread(page, threadId);
  expect(messages[1]!.content).toBe("A short answer.");
  expect(messages[2]!.content).toBe("Think longer about this and answer again.");
  expect(messages[3]!.turn!.effortTrail.at(-1)).toMatchObject({ level: "thinking", by: "owner" });
  await expect(level(page)).toHaveAccessibleName("Thinking level: Auto · Thinking");
});
