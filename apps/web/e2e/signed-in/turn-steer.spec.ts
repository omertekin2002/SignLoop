import { expect } from "@playwright/test";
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

// A message typed while a reply works joins it, without ending what it is doing, on every device.

const planStep = (text: string) => ({
  name: "update_plan",
  input: { items: [{ text, status: "in_progress" }] },
});

test("a message sent meanwhile joins the reply, from a phone, and stays with it", async ({ turns }) => {
  const token = `E2E-STEER-${Date.now()}`;
  await turns.register({
    token,
    script: {
      kind: "steer-wait",
      calls: [planStep("Look at every firm"), planStep("Look closer")],
      answer: "All firms.",
      steered: "Only mid-market firms.",
    },
  });
  const phone = await turns.newChat({ width: 320, height: 640, theme: "light" });
  const { page } = phone;
  const { threadId } = await ask(page, `Compare the firms. ${token}`);
  await waitForHeldTurn(token);
  // Nothing to add yet, so the composer offers only Stop.
  await expect(button(page, "Stop")).toBeVisible();
  await expect(button(page, "Add to this reply")).toHaveCount(0);
  await composer(page).fill("Focus on mid-market firms, skip enterprise.");
  await expect(button(page, "Queue")).toBeVisible();
  await expectSound(phone, "light", "a message about to be added at 320 px");
  await composer(page).press("Enter");
  const said = page.getByRole("list", { name: "What was said while SignLoop worked" });
  await expect(said).toContainText("You: Focus on mid-market firms, skip enterprise.");
  await expect(said).toContainText("Waiting for the next step");
  await expect(composer(page)).toHaveValue("");
  await retheme(page, "dark");
  await expectSound(phone, "dark", "an added message at 320 px");

  // It is on the server: a reload and another device show it too.
  const desk = await turns.device({ width: 1280, theme: "dark", from: phone.context });
  await open(desk, `/dashboard?thread=${threadId}`);
  await expect(desk.page.getByText("Waiting for the next step")).toBeVisible();
  await releaseTurn(token);
  for (const target of [page, desk.page]) {
    await expect(target.getByText("Only mid-market firms.")).toBeVisible();
    await expect(target.getByText("Read by SignLoop")).toBeVisible();
    await expect(button(target, "Send message")).toBeVisible();
  }
  await expectSound(desk, "dark", "a reply that took a message in");
  await retheme(desk.page, "light");
  await expectSound(desk, "light", "a reply that took a message in");
  const { messages } = await readThread(page, threadId);
  expect(messages).toHaveLength(2);
  expect(messages[1]!.turn?.steers).toMatchObject([{ state: "applied" }]);
});

test("a message sent while the answer is being written starts that answer again", async ({ turns }) => {
  const token = `E2E-REWRITE-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", at: "midAnswer", answer: "First line.\n\nLast line." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  const { threadId } = await ask(page, `Write it down. ${token}`);
  await expect(page.getByText("First line.")).toBeVisible();
  await composer(page).fill("Make it shorter");
  await button(page, "Add to this reply").click();
  // The stub writes its first line again and holds again: the first try is a note by now.
  await expect(page.getByText("Read by SignLoop")).toBeVisible({ timeout: 15_000 });
  await releaseTurn(token);
  await expect(page.getByText("Last line.")).toBeVisible();
  await expect(button(page, "Send message")).toBeVisible();
  const { messages } = await readThread(page, threadId);
  expect(messages[1]!.content).toBe("First line.\n\nLast line.");
  expect(messages[1]!.turn?.commentary).toMatchObject([{ text: "First line." }]);
});
