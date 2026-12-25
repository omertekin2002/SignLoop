import { randomUUID } from "node:crypto";
import { expect, test as base, type Page } from "@playwright/test";
import type { LiveTurn, SettledTurn } from "../../lib/chat-turn-events";
import { expectNoA11yViolations, THEMES, type Theme } from "../axe";
import { expectNoCspViolations } from "../csp";
import type { StubTurnRegistration } from "../stub-turn-mode";
import { resetWindows, setTurnStartsOpen, signedInOwnerId } from "./database";
import { E2E_MODEL_STUB_URL, TASK_ORIGIN } from "./env";
import { device, expectNoIssues, open, saveSession, type TaskDevice } from "./tasks";

// Helpers for the unified-turn specs (the `turns` project), which run against the 3103 server once
// it was started again with CHAT_TASK_TURNS on (turn-server.setup.ts). The stub model answers each
// turn with the script a spec registers under a token in the message (e2e/stub-turn-mode.ts).

async function stub(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
  return fetch(`${E2E_MODEL_STUB_URL}/__e2e/turns${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
}

/** Lets the stub send what it holds for `token`, and hold nothing more for it. */
export async function releaseTurn(token: string) {
  expect((await stub("POST", "/release", { token })).status).toBe(200);
}

export async function waitForHeldTurn(token: string) {
  await expect
    .poll(
      async () => {
        const response = await stub("GET", `/held?token=${encodeURIComponent(token)}`);
        return ((await response.json()) as { held: number }).held;
      },
      { message: `the stub holds a reply for ${token}`, timeout: 30_000, intervals: [50, 100, 200] },
    )
    .toBeGreaterThanOrEqual(1);
}

export type TurnThread = {
  id: string;
  liveTurn?: LiveTurn;
  messages: { role: string; content: string; turn?: SettledTurn }[];
};
export async function readThread(page: Page, threadId: string): Promise<TurnThread> {
  const response = await page.request.get(`${TASK_ORIGIN}/api/chat/threads/${threadId}`);
  expect(response.status(), "the chat").toBe(200);
  return ((await response.json()) as { data: TurnThread }).data;
}

export const composer = (page: Page) => page.getByRole("textbox", { name: "Chat message" });
export const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

/** Sends `text` and returns the chat it went to, from the request the page made. */
export async function ask(page: Page, text: string): Promise<{ threadId: string; body: Record<string, unknown> }> {
  await composer(page).fill(text);
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/chat",
  );
  await button(page, "Send message").click();
  const body = (await sent).postDataJSON() as Record<string, unknown>;
  return { threadId: String(body.threadId), body };
}

/** One saved-chat page as people see it: nothing overflows, axe and the CSP have nothing to say. */
export async function expectSound(target: TaskDevice, theme: Theme, where: string) {
  const { page, violations } = target;
  await expectNoA11yViolations(page, { theme });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    `${where} fits the screen`,
  ).toBe(true);
  expectNoCspViolations(violations, where);
  expectNoIssues(target, where);
}

/** The same page in the other theme, as the header's toggle leaves it. */
export async function retheme(page: Page, theme: Theme) {
  await page.evaluate(
    ([next, all]) => {
      document.documentElement.classList.remove(...all);
      document.documentElement.classList.add(next);
    },
    [theme, [...THEMES]] as const,
  );
}

type Turns = {
  device: (options: Parameters<typeof device>[1]) => Promise<TaskDevice>;
  /** A device on a new, empty chat. */
  newChat: (options: Parameters<typeof device>[1]) => Promise<TaskDevice>;
  register: (script: StubTurnRegistration) => Promise<void>;
};

/** Ends every turn a test left, frees its scripts and keeps the newest session for the next test. */
export const test = base.extend<{ turns: Turns }>({
  turns: async ({ browser }, runTest) => {
    const ownerId = await signedInOwnerId();
    await resetWindows(ownerId);
    const devices: TaskDevice[] = [];
    const tokens: string[] = [];
    const openDevice: Turns["device"] = async (options) => {
      const target = await device(browser, options);
      devices.push(target);
      return target;
    };
    try {
      await runTest({
        device: openDevice,
        async newChat(options) {
          const target = await openDevice(options);
          await open(target, "/dashboard");
          await expect(composer(target.page)).toBeEnabled();
          // The dashboard opens the latest chat.
          await button(target.page, "New chat").first().click();
          await expect(target.page.getByRole("heading", { name: /What are you/ })).toBeVisible();
          return target;
        },
        async register(registration) {
          expect((await stub("POST", "", registration)).status, "the stub takes the script").toBe(201);
          tokens.push(registration.token);
        },
      });
    } finally {
      await setTurnStartsOpen(true);
      const latest = devices.at(-1);
      try {
        for (const token of tokens) await stub("DELETE", `?token=${encodeURIComponent(token)}`);
        if (latest) {
          await stopEveryTurn(latest);
          await saveSession(latest.context);
        }
      } finally {
        await Promise.all(devices.map(({ context }) => context.close()));
        await resetWindows(ownerId);
      }
    }
  },
});

async function stopEveryTurn({ context }: TaskDevice) {
  const { request } = context;
  const list = await request.get(`${TASK_ORIGIN}/api/chat/threads?limit=50&offset=0`);
  expect(list.status(), "the chat list").toBe(200);
  const { data } = (await list.json()) as { data: { id: string; activity?: string }[] };
  for (const { id } of data.filter(({ activity }) => activity)) {
    const response = await request.get(`${TASK_ORIGIN}/api/chat/threads/${id}`);
    const { liveTurn } = ((await response.json()) as { data: TurnThread }).data;
    if (liveTurn)
      await request.post(`${TASK_ORIGIN}/api/chat/runs/${liveTurn.runId}/commands`, {
        data: { commandId: randomUUID(), command: { type: "stop" } },
      });
  }
}
