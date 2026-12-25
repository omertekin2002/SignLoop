import { expect, type Page } from "@playwright/test";
import { pruneTurnLog, seeEveryReply, signedInOwnerId, useUpTurnTime } from "./database";
import { open, type TaskDevice } from "./tasks";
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

// Replies their owner is not looking at: what another device shows of them, a reply that reached its
// limit and goes on from either device, and the setting for notifications. No push service is involved:
// the page's own subscription and the server's answer to it are stand-ins.

/** The chat's row in the open sidebar. Its title is the question's first line until it is named. */
const row = (page: Page, title: string) =>
  page.getByRole("complementary").getByRole("button", { name: new RegExp(title) }).first();

async function bothThemes(target: TaskDevice, where: string) {
  await expectSound(target, "light", where);
  await retheme(target.page, "dark");
  await expectSound(target, "dark", where);
  await retheme(target.page, "light");
}

test("a second device shows a chat at work, then a new reply until it is opened", async ({ turns }) => {
  await seeEveryReply(await signedInOwnerId());
  const token = `E2E-WATCH-${Date.now()}`;
  await turns.register({ token, script: { kind: "hold", steps: [], at: "answer", answer: "The report is done." } });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(desk.page, `${token} write the report`);
  await waitForHeldTurn(token);
  // Nobody looks at the reply from here on.
  await desk.page.close();

  const phone = await turns.newChat({ width: 320, height: 640, theme: "light", from: desk.context });
  const { page } = phone;
  await button(page, /^Open sidebar/).click();
  await expect(row(page, token)).toContainText("Working");
  await bothThemes(phone, "a chat at work in the list at 320 px");
  await expect(page).toHaveTitle("SignLoop");

  await releaseTurn(token);
  const news = page.getByRole("complementary").getByRole("button", { name: /New reply/ });
  await expect(news).toHaveCount(1, { timeout: 20_000 });
  await expect(page).toHaveTitle("(1) SignLoop");
  await bothThemes(phone, "a new reply in the list at 320 px");
  await news.click();
  await expect(page.getByText("The report is done.")).toBeVisible();
  await expect(page).toHaveTitle("SignLoop");
  // The page tells the server a moment after the end of the reply is in view, so no device shows it any
  // more. The open sidebar would cover the reply here, so it stays closed until then.
  await expect
    .poll(async () => {
      const list = await page.request.get("/api/chat/threads/activity");
      const { data } = (await list.json()) as { data: { threads: { id: string }[] } };
      return data.threads.map(({ id }) => id);
    })
    .not.toContain(threadId);
  await button(page, /^Open sidebar/).click();
  await expect(news).toHaveCount(0);
});

test("a reply at its limit goes on once, from whichever device asks first", async ({ turns }) => {
  const token = `E2E-LIMIT-${Date.now()}`;
  await turns.register({
    token,
    script: { kind: "ask", question: "Monthly or yearly?", options: ["Monthly", "Yearly"], blocking: true, answer: "This is as far as I got." },
  });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { threadId } = await ask(desk.page, `Work out the cost. ${token}`);
  await expect(button(desk.page, "Yearly")).toBeVisible();
  const { runId } = (await readThread(desk.page, threadId)).liveTurn!;
  await useUpTurnTime(runId);
  await button(desk.page, "Yearly").click();
  await expect(desk.page.getByText("This is as far as I got.")).toBeVisible();
  await expect(desk.page.getByText(/Partly done/).first()).toBeVisible();
  await expect(button(desk.page, "Keep working")).toBeVisible();
  const [, limited] = (await readThread(desk.page, threadId)).messages;
  expect(limited!.turn).toMatchObject({ runId, status: "partial", continuation: { expiresAt: expect.any(String) } });

  await pruneTurnLog(runId);
  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(button(phone.page, "Keep working")).toBeVisible();
  await bothThemes(phone, "a partly done reply at 320 px");
  await button(phone.page, "Keep working").click();
  await expect(phone.page.getByText("Keep working", { exact: true })).toBeVisible();
  await expect(button(phone.page, "Send message")).toBeVisible({ timeout: 20_000 });

  // The desk still shows the button until it looks again, and pressing it starts nothing more.
  const late = await desk.page.request.post(`/api/chat/runs/${runId}/commands`, {
    data: { commandId: crypto.randomUUID(), command: { type: "keep_working" } },
  });
  expect(late.status()).toBe(409);
  await open(desk, `/dashboard?thread=${threadId}`);
  await expect(desk.page.getByText("This is as far as I got.")).toBeVisible();
  await expect(button(desk.page, "Keep working")).toHaveCount(0);
  const { messages } = await readThread(desk.page, threadId);
  expect(messages.map(({ role, content }) => (role === "user" ? content : role))).toEqual([
    expect.stringContaining(token), "assistant", "Keep working", "assistant",
  ]);
  expect(messages[1]!.turn).toMatchObject({ runId, status: "partial" });
  expect(messages[3]!.turn!.runId).not.toBe(runId);
});

test("notifications are turned on in one browser, whose worker shows them and controls no page", async ({ turns }) => {
  const phone = await turns.device({ width: 320, height: 740, theme: "light" });
  const { page, context } = phone;
  await context.grantPermissions(["notifications"]);
  // A browser under test has no push service, and none may be asked. A headless one also reports the
  // permission as refused, whatever was granted.
  await context.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { get: () => "granted" });
    Notification.requestPermission = async () => "granted";
    let subscription: object | null = null;
    PushManager.prototype.getSubscription = async () => subscription as PushSubscription | null;
    PushManager.prototype.subscribe = async (options) => {
      const text = String(options!.applicationServerKey).replaceAll("-", "+").replaceAll("_", "/");
      const endpoint = "https://fcm.googleapis.com/fcm/send/e2e";
      subscription = {
        endpoint,
        options: { applicationServerKey: Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer },
        toJSON: () => ({ endpoint, keys: {} }),
        unsubscribe: async () => ((subscription = null), true),
      };
      return subscription as PushSubscription;
    };
  });
  const changes: string[] = [];
  await page.route("**/api/chat/push", (route) => {
    const method = route.request().method();
    if (method === "GET") return route.fallback();
    changes.push(method);
    return route.fulfill({ json: { ok: true } });
  });
  await open(phone, "/settings");
  const here = page.getByRole("checkbox", { name: /Notify me in this browser/ });
  await expect(here).toBeEnabled();
  await expect(here).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: /Name the chat in notifications/ })).not.toBeChecked();
  await here.click();
  await expect(here).toBeChecked();
  expect(changes).toEqual(["POST"]);
  await bothThemes(phone, "the notification setting at 320 px");

  const worker = await page.evaluate(async () => {
    const [registration, ...others] = await navigator.serviceWorker.getRegistrations();
    return { scope: new URL(registration!.scope).pathname, others: others.length, controls: Boolean(navigator.serviceWorker.controller) };
  });
  expect(worker).toEqual({ scope: "/push/", others: 0, controls: false });
  // Headless Chromium shows no notification, so the running worker says what it would show.
  const [running] = context.serviceWorkers();
  const shown = await running!.evaluate(
    () =>
      new Promise((resolve) => {
        const scope = globalThis as unknown as {
          registration: { showNotification: (title: string, options: NotificationOptions) => Promise<void> };
          dispatchEvent(event: Event): boolean;
          PushEvent: new (type: string, init: object) => Event;
        };
        Object.defineProperty(scope.registration, "showNotification", {
          value: async (title: string, { body, data }: NotificationOptions) => resolve({ title, body, data }),
        });
        scope.dispatchEvent(
          new scope.PushEvent("push", { data: JSON.stringify({ body: "Your reply is ready", tag: "t", url: "/dashboard?thread=t" }) }),
        );
      }),
  );
  expect(shown).toEqual({ title: "SignLoop", body: "Your reply is ready", data: { url: "/dashboard?thread=t" } });

  await here.click();
  await expect(here).not.toBeChecked();
  expect(changes).toEqual(["POST", "DELETE"]);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  await expect(composer(page)).toHaveCount(0);
});
