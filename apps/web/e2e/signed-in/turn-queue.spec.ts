import { expect, type Page } from "@playwright/test";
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
} from "./turns";

// Messages lined up behind a reply: they can be changed, survive a reload and are answered in order,
// and Settings decides what Send does while a reply works.

const list = (page: Page) => page.getByRole("region", { name: "Queued messages" });

test("queued messages are edited, survive a reload and are answered in order", async ({ turns }) => {
  const stamp = Date.now();
  const token = (name: string) => `E2E-QUEUE-${name}-${stamp}`;
  await turns.register({ token: token("one"), script: { kind: "hold", at: "midAnswer", answer: "Answer one.\n\nEnd of one." } });
  await turns.register({ token: token("two"), script: { kind: "answer", text: "Answer two." } });
  await turns.register({ token: token("three"), script: { kind: "answer", text: "Answer three." } });
  const desk = await turns.newChat({ width: 1280, theme: "light" });
  const { page } = desk;
  const { threadId } = await ask(page, `Question one. ${token("one")}`);
  await expect(page.getByText("Answer one.")).toBeVisible();
  for (const words of [`Question two. ${token("two")}`, "A mistake", `Question four. ${token("three")}`]) {
    await composer(page).fill(words);
    await button(page, "Queue").click();
    await expect(list(page)).toContainText(words);
  }
  await list(page).getByRole("button", { name: "Remove message 2" }).click();
  await expect(list(page)).toContainText("Queued · 2");
  await list(page).getByRole("button", { name: "Edit message 2" }).click();
  await list(page).getByRole("textbox").fill(`Question three. ${token("three")}`);
  await expectSound(desk, "light", "a queued message being edited");
  await list(page).getByRole("button", { name: "Save" }).click();
  await expect(list(page)).toContainText("Question three.");
  await expect(list(page)).not.toContainText("A mistake");

  await open(desk, `/dashboard?thread=${threadId}`);
  await expect(list(page)).toContainText("Question three.");
  await retheme(page, "dark");
  await expectSound(desk, "dark", "a queue after a reload");
  const phone = await turns.device({ width: 320, height: 640, theme: "dark", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  const summary = button(phone.page, "Queued · 2");
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await expectSound(phone, "dark", "a folded queue at 320 px");
  await summary.click();
  await expect(list(phone.page)).toContainText("Question two.");
  await retheme(phone.page, "light");
  await expectSound(phone, "light", "an open queue at 320 px");
  await phone.page.close();

  await releaseTurn(token("one"));
  await expect(page.getByText("Answer three.")).toBeVisible({ timeout: 45_000 });
  await expect(list(page)).toHaveCount(0);
  const { messages } = await readThread(page, threadId);
  expect(messages.map(({ content }) => content.replace(/ E2E-.*/, ""))).toEqual([
    "Question one.", "Answer one.\n\nEnd of one.", "Question two.", "Answer two.", "Question three.", "Answer three.",
  ]);
});

test("Settings makes a message wait by default, and Stop holds the line", async ({ turns }) => {
  const token = `E2E-DEFAULT-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", at: "midAnswer", answer: "Working on it.\n\nNever this." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  const setting = async (choice: string) => {
    await open(desk, "/settings");
    const saved = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().endsWith("/api/settings"));
    await page.getByRole("combobox", { name: "A message you send meanwhile" }).click();
    await page.getByRole("option", { name: choice }).click();
    expect((await saved).status()).toBe(200);
  };
  await setting("Waits for the next reply");
  await expect(page.getByRole("checkbox", { name: /Starting long work/ })).not.toBeChecked();
  await expectSound(desk, "dark", "the chat settings");
  await retheme(page, "light");
  await expectSound(desk, "light", "the chat settings");

  await open(desk, "/dashboard");
  await button(page, "New chat").first().click();
  await ask(page, `Take your time. ${token}`);
  await expect(page.getByText("Working on it.")).toBeVisible();
  await composer(page).fill("After that, the dates");
  await expect(button(page, "Add now")).toBeVisible();
  await composer(page).press("Enter");
  await expect(list(page)).toContainText("After that, the dates");
  await button(page, "Stop").click();
  await expect(page.getByText("Held back because you stopped the reply.")).toBeVisible();
  await expect(list(page).getByRole("button", { name: "Send now, message 1" })).toBeVisible();
  await list(page).getByRole("button", { name: "Remove message 1" }).click();
  await expect(list(page)).toHaveCount(0);
  await setting("Is added to the reply");
});
