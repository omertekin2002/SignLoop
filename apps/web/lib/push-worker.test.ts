import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

// The service worker as browsers get it, with a stand-in for the browser around it.
const SOURCE = readFileSync(new URL("../public/push/sw.js", import.meta.url), "utf8");

function worker() {
  const listeners: Record<string, (event: object) => void> = {};
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => {});
  runInNewContext(SOURCE, {
    URL,
    self: {
      addEventListener: (type: string, listener: (event: object) => void) => (listeners[type] = listener),
      registration: { showNotification },
      clients: { openWindow },
      location: { origin: "https://signloop.test" },
    },
  });
  const fire = async (type: string, event: object) => {
    let work: unknown;
    listeners[type]!({ ...event, waitUntil: (promise: unknown) => (work = promise) });
    await work;
  };
  return { listeners, showNotification, openWindow, fire };
}
const push = (text: string) => ({ data: { json: () => JSON.parse(text) } });

it("listens for messages and presses, and for no request", () => {
  expect(Object.keys(worker().listeners).sort()).toEqual(["notificationclick", "push"]);
  expect(SOURCE).not.toMatch(/caches|importScripts/);
});

it("shows what it was sent, one notification a chat", async () => {
  const { fire, showNotification } = worker();
  await fire("push", push('{"body":"Your reply is ready","tag":"t1","url":"/dashboard?thread=t1"}'));
  expect(showNotification).toHaveBeenCalledExactlyOnceWith("SignLoop", {
    body: "Your reply is ready", icon: "/apple-icon.png", tag: "t1", renotify: true, data: { url: "/dashboard?thread=t1" },
  });
});

it("still shows something for a message it cannot read", async () => {
  const { fire, showNotification } = worker();
  await fire("push", push("broken"));
  await fire("push", { data: null });
  expect(showNotification).toHaveBeenCalledTimes(2);
  expect(showNotification).toHaveBeenLastCalledWith("SignLoop", expect.objectContaining({ body: "There is news in one of your chats" }));
});

it.each([
  ["/dashboard?thread=t1&reply=r1", "https://signloop.test/dashboard?thread=t1&reply=r1"],
  ["https://evil.example/dashboard", "https://signloop.test/dashboard"],
  ["//evil.example", "https://signloop.test/dashboard"],
  ["javascript:alert(1)", "https://signloop.test/dashboard"],
  [undefined, "https://signloop.test/dashboard"],
])("opens %s as %s", async (url, opened) => {
  const { fire, openWindow } = worker();
  const close = vi.fn();
  await fire("notificationclick", { notification: { close, data: { url } } });
  expect(close).toHaveBeenCalledOnce();
  expect(openWindow).toHaveBeenCalledExactlyOnceWith(opened);
});
