import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPush, pushState, tendPush, turnPushOff, turnPushOn } from "@/lib/push-client";

const KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const bufferOf = (key: string) => Uint8Array.from(atob(key.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)).buffer;

type Sub = { endpoint: string; options: { applicationServerKey: ArrayBuffer }; toJSON: () => object; unsubscribe: () => Promise<boolean> };
let subscription: Sub | null;
let registered: { scope: string } | null;
let permission: string;
let requests: { method: string; body?: unknown }[];
let serverDown: boolean;

const pushManager = {
  getSubscription: async () => subscription,
  subscribe: vi.fn(async ({ applicationServerKey }: { applicationServerKey: string }) => {
    const mine: Sub = {
      endpoint: "https://fcm.googleapis.com/x" + Math.random(),
      options: { applicationServerKey: bufferOf(applicationServerKey) },
      toJSON: () => ({ endpoint: mine.endpoint, keys: {} }),
      unsubscribe: async () => {
        if (subscription === mine) subscription = null;
        return true;
      },
    };
    return (subscription = mine);
  }),
};
const registration = () => ({
  scope: "http://localhost:3000/push/", active: { state: "activated" }, pushManager,
  unregister: async () => { registered = null; return true; },
});

beforeEach(() => {
  subscription = null;
  registered = null;
  permission = "granted";
  requests = [];
  serverDown = false;
  window.localStorage.clear();
  pushManager.subscribe.mockClear();
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { get permission() { return permission; }, requestPermission: async () => permission });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: async () => (registered ? registration() : undefined),
      register: vi.fn(async (url: string, options: { scope: string }) => {
        expect([url, options.scope]).toEqual(["/push/sw.js", "/push/"]);
        registered = { scope: options.scope };
        return registration();
      }),
    },
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("/api/chat/push");
    requests.push({ method: init.method!, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (serverDown) return Response.json({ error: "Down" }, { status: 503 });
    return Response.json(init.method === "GET" ? { publicKey: KEY } : { ok: true });
  }));
});
afterEach(() => vi.unstubAllGlobals());
const methods = () => requests.map(({ method }) => method);

describe("notifications in this browser", () => {
  it("turns on, reads as on for this account only, and turns off everywhere", async () => {
    expect(await pushState("a")).toBe("off");
    expect(await turnPushOn("a")).toBe("on");
    expect(await pushState("a")).toBe("on");
    expect(await pushState("b")).toBe("off");
    const { endpoint } = subscription!;
    expect(requests.find(({ method }) => method === "POST")!.body).toMatchObject({ endpoint });
    expect(await turnPushOff()).toBe("off");
    expect(requests.at(-1)).toEqual({ method: "DELETE", body: { endpoint } });
    expect([subscription, registered]).toEqual([null, null]);
  });

  it("keeps a refused permission to itself", async () => {
    permission = "denied";
    expect(await turnPushOn("a")).toBe("denied");
    expect(await pushState("a")).toBe("denied");
    permission = "default";
    expect(await turnPushOn("a")).toBe("off");
    expect(requests).toEqual([]);
    expect(registered).toBeNull();
  });

  it("leaves no subscription behind that the server does not know", async () => {
    const [answer] = [vi.mocked(fetch)];
    answer.mockImplementation(async (_url, init) =>
      init!.method === "GET" ? Response.json({ publicKey: KEY }) : Response.json({ error: "Down" }, { status: 503 }));
    await expect(turnPushOn("a")).rejects.toThrow("Down");
    expect(subscription).toBeNull();
    expect(await pushState("a")).toBe("off");
  });

  it("subscribes again under a new key of SignLoop's", async () => {
    await turnPushOn("a");
    subscription!.options.applicationServerKey = new Uint8Array([4, 1, 2]).buffer;
    const old = subscription;
    expect(await pushState("a")).toBe("off");
    await turnPushOn("a");
    expect(subscription).not.toBe(old);
    expect(await pushState("a")).toBe("on");
  });

  it("is over once its owner signs out, also when the server cannot be reached", async () => {
    await turnPushOn("a");
    serverDown = true;
    await forgetPush();
    expect(requests.at(-1)!.method).toBe("DELETE");
    expect([subscription, registered]).toEqual([null, null]);
    vi.mocked(fetch).mockClear();
    await forgetPush();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ends for the next account that uses this browser, and renews its own when it was dropped", async () => {
    await tendPush("a");
    expect(requests).toEqual([]);
    await turnPushOn("a");
    requests = [];
    await tendPush("a");
    expect(requests).toEqual([]);
    subscription = null;
    await tendPush("a");
    expect(methods()).toEqual(["GET", "POST"]);
    expect(subscription).not.toBeNull();
    await tendPush("b");
    expect(subscription).toBeNull();
    expect(await pushState("a")).toBe("off");
  });

  it("does nothing in a browser without Web Push", async () => {
    vi.stubGlobal("navigator", {});
    expect(await pushState("a")).toBe("unsupported");
    await forgetPush();
    await tendPush("a");
    expect(requests).toEqual([]);
  });
});
