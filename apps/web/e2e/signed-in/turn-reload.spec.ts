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

// One composer, and a reply that is on the server rather than in the page: it survives a reload, a
// closed tab and another chat.

const step = (text: string, status: "in_progress" | "done" = "in_progress") => ({
  name: "update_plan",
  input: { items: [{ text, status }] },
});

test("a quick question needs no choice, and its answer is only text", async ({ turns }) => {
  const token = `E2E-QUICK-${Date.now()}`;
  await turns.register({ token, script: { kind: "answer", text: "Renewals turn like leaves." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  await expect(page.getByRole("combobox", { name: "Reply mode" })).toHaveCount(0);
  // Only the thinking level can be chosen, and it starts chosen.
  await expect(page.getByRole("combobox")).toHaveAccessibleName("Thinking level: Auto · Instant");
  await expectSound(desk, "dark", "a new chat");
  const { body } = await ask(page, `Write a haiku about renewals. ${token}`);
  expect(body).toMatchObject({ protocol: 2, stream: true });
  expect(Object.keys(body).filter((key) => /task/i.test(key))).toEqual([]);
  await expect(page.getByText("Renewals turn like leaves.")).toBeVisible();
  await expect(button(page, "Send message")).toBeVisible();
  await expect(page.getByText("e2e-stub · Instant", { exact: true })).toBeVisible();
  await expect(page.getByText(/Worked for|steps?\b/)).toHaveCount(0);
  await retheme(page, "light");
  await expectSound(desk, "light", "a quick reply");
});

test("a reply half written is there after a reload, and goes on", async ({ turns }) => {
  const token = `E2E-RELOAD-${Date.now()}`;
  await turns.register({
    token,
    script: {
      kind: "hold",
      steps: [
        { say: "Listing the steps.", calls: [step("Read the clause")] },
        { calls: [step("Compare the dates")] },
        { calls: [step("Compare the dates", "done")] },
      ],
      at: "midAnswer",
      answer: "The notice period is 30 days.\n\nIt starts on the renewal date.",
    },
  });
  const phone = await turns.newChat({ width: 320, height: 640, theme: "light" });
  const { page } = phone;
  const { threadId } = await ask(page, `When must I give notice? ${token}`);
  await waitForHeldTurn(token);
  await expect(page.getByText("The notice period is 30 days.")).toBeVisible();
  await expect(page.getByText(/Working · /)).toBeVisible();

  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(page.getByText("The notice period is 30 days.")).toBeVisible();
  await expect(page.getByText(`When must I give notice? ${token}`)).toHaveCount(1);
  await expect(button(page, "3 steps")).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Listing the steps.")).toBeVisible();
  await expect(button(page, "Stop")).toBeEnabled();
  await expect(page.getByText("Parked")).toHaveCount(0);
  await expectSound(phone, "light", "a live reply at 320 px");
  await retheme(page, "dark");
  await expectSound(phone, "dark", "a live reply at 320 px");

  await releaseTurn(token);
  await expect(page.getByText("It starts on the renewal date.")).toBeVisible();
  await expect(button(page, /^Worked for /)).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("The notice period is 30 days.")).toHaveCount(1);
  await expect(button(page, "Send message")).toBeVisible();
  await expectSound(phone, "dark", "a finished reply at 320 px");
  const { messages, liveTurn } = await readThread(page, threadId);
  expect(liveTurn).toBeUndefined();
  expect(messages).toHaveLength(2);
});

test("a reply finishes with every page closed", async ({ turns }) => {
  const token = `E2E-CLOSE-${Date.now()}`;
  await turns.register({
    token,
    script: { kind: "hold", steps: [{ calls: [step("Read")] }], at: "answer", answer: "Finished while you were away." },
  });
  const first = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(first.page, `Keep going. ${token}`);
  await waitForHeldTurn(token);
  await first.page.close();
  await releaseTurn(token);
  const later = await turns.device({ width: 1280, theme: "dark", from: first.context });
  await open(later, `/dashboard?thread=${threadId}`);
  await expect(later.page.getByText("Finished while you were away.")).toBeVisible();
  await expect(button(later.page, "Updated the plan")).toBeVisible();
});

test("another chat can be read and used while a reply is written", async ({ turns }) => {
  const slow = `E2E-SLOW-${Date.now()}`;
  const quick = `E2E-OTHER-${Date.now()}`;
  await turns.register({ token: slow, script: { kind: "hold", at: "midAnswer", answer: "First half.\n\nSecond half." } });
  await turns.register({ token: quick, script: { kind: "answer", text: "A quick answer." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  const { threadId } = await ask(page, `A slow question. ${slow}`);
  await expect(page.getByText("First half.")).toBeVisible();
  await button(page, "New chat").first().click();
  await expect(page.getByText("First half.")).toHaveCount(0);
  await ask(page, `A quick question. ${quick}`);
  await expect(page.getByText("A quick answer.")).toBeVisible();
  // Nothing stopped the first one.
  expect((await readThread(page, threadId)).liveTurn).toMatchObject({ status: "working" });
  await open(desk, `/dashboard?thread=${threadId}`);
  await expect(page.getByText("First half.")).toBeVisible();
  await releaseTurn(slow);
  await expect(page.getByText("Second half.")).toBeVisible();
  await expect(composer(page)).toBeEnabled();
});
