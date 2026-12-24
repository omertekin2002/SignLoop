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
/** Whose session the requests carry, and whose each address is. */
let session: string | null;
let kept: Map<string, string>;

const pushManager = {
  getSubscription: async () => subscription,
  subscribe: vi.fn(async ({ applicationServerKey }: { applicationServerKey: string }) => {
    // As browsers do: there is one subscription, until it is ended.
    if (subscription) return subscription;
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
  session = "a";
  kept = new Map();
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
    if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { endpoint } = (init.body ? JSON.parse(String(init.body)) : {}) as { endpoint: string };
    if (init.method === "PUT") return Response.json({ own: kept.get(endpoint) === session });
    if (init.method === "POST") kept.set(endpoint, session);
    if (init.method === "DELETE" && kept.get(endpoint) === session) kept.delete(endpoint);
    return Response.json(init.method === "GET" ? { publicKey: KEY } : { ok: true });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("notifications in this browser", () => {
  it("turns on, reads as on for this account only, and turns off everywhere", async () => {
    expect(await pushState()).toBe("off");
    expect(await turnPushOn("a")).toBe("on");
    expect(await pushState()).toBe("on");
    session = "b";
    expect(await pushState()).toBe("off");
    session = "a";
    const { endpoint } = subscription!;
    expect(requests.find(({ method }) => method === "POST")!.body).toMatchObject({ endpoint });
    expect(await turnPushOff()).toBe("off");
    expect(requests.at(-1)).toEqual({ method: "DELETE", body: { endpoint } });
    expect([subscription, registered]).toEqual([null, null]);
  });

  it("keeps a refused permission to itself", async () => {
    permission = "denied";
    expect(await turnPushOn("a")).toBe("denied");
    expect(await pushState()).toBe("denied");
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
    expect(await pushState()).toBe("off");
  });

  it("subscribes again under a new key of SignLoop's", async () => {
    await turnPushOn("a");
    subscription!.options.applicationServerKey = new Uint8Array([4, 1, 2]).buffer;
    const old = subscription;
    expect(await pushState()).toBe("off");
    await turnPushOn("a");
    expect(subscription).not.toBe(old);
    expect(await pushState()).toBe("on");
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

  it("renews its own when the browser dropped it, and costs nothing where it was never on", async () => {
    await tendPush("a");
    expect(requests).toEqual([]);
    await turnPushOn("a");
    await tendPush("a");
    expect(pushManager.subscribe).toHaveBeenCalledOnce();
    expect(await pushState()).toBe("on");
    subscription = null;
    await tendPush("a");
    expect(await pushState()).toBe("on");
  });

  describe("when someone else signs in on this browser", () => {
    const store = window.localStorage;
    const blocked = { getItem: () => null, setItem: () => { throw new DOMException("Full", "QuotaExceededError"); }, removeItem: () => {} };
    const useStorage = (value: object) =>
      Object.defineProperty(window, "localStorage", { configurable: true, value });
    afterEach(() => useStorage(store));

    /** What the browser says about whose the subscription is, which can be anything. */
    it.each([
      ["remembers the first person", () => {}],
      ["remembers nobody, as after storage was cleared or a sign-out was cut short", () => store.clear()],
      ["remembers the second person, from an earlier time", () => store.setItem("signloop:push-owner", "b")],
    ])("ends the first person's notifications when it %s", async (_name, spoil) => {
      await turnPushOn("a");
      spoil();
      // The session of the first person ran out: nothing was ended.
      session = "b";
      expect(await pushState()).toBe("off");
      await tendPush("b");
      expect([subscription, registered]).toEqual([null, null]);
    });

    it("ends them when storage is blocked, and when the server cannot say whose they are", async () => {
      useStorage(blocked);
      await turnPushOn("a");
      session = "b";
      await tendPush("b");
      expect(subscription).toBeNull();

      useStorage(store);
      session = "a";
      await turnPushOn("a");
      session = "b";
      serverDown = true;
      await tendPush("b");
      expect(subscription).toBeNull();
    });

    it("keeps an account's own while the server cannot be reached", async () => {
      await turnPushOn("a");
      serverDown = true;
      await tendPush("a");
      expect(subscription).not.toBeNull();
    });

    it("gives the second person an address of their own", async () => {
      await turnPushOn("a");
      const first = subscription!.endpoint;
      session = "b";
      expect(await turnPushOn("b")).toBe("on");
      expect(subscription!.endpoint).not.toBe(first);
      expect(kept.get(subscription!.endpoint)).toBe("b");
    });
  });

  it("is over after a sign-out or a deletion even if one way of ending it fails", async () => {
    await turnPushOn("a");
    // The account is gone, so the server refuses.
    session = null;
    subscription!.unsubscribe = async () => { throw new Error("push service unreachable"); };
    await forgetPush();
    // Without its worker a subscription receives nothing.
    expect(registered).toBeNull();
  });

  it("is not ended by a tab that opens while another is turning them on", async () => {
    let tail: Promise<unknown> = Promise.resolve();
    Object.assign(navigator, {
      locks: { request: (_name: string, work: () => Promise<unknown>) => (tail = tail.then(work, work)) },
    });
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let save = () => {};
    const saving = new Promise<void>((done) => (save = done));
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init!.method === "POST") await saving;
      return answer(url, init);
    });
    const pressed = turnPushOn("a");
    await vi.waitFor(() => expect(subscription).not.toBeNull());
    const opened = tendPush("a");
    await new Promise((done) => setTimeout(done, 20));
    save();
    expect(await pressed).toBe("on");
    await opened;
    expect(await pushState()).toBe("on");
  });

  it("is over after a sign-out even while another tab holds its turn", async () => {
    await turnPushOn("a");
    Object.assign(navigator, { locks: { request: () => new Promise(() => {}) } });
    await forgetPush();
    expect([subscription, registered]).toEqual([null, null]);
  });

  it("does nothing in a browser without Web Push", async () => {
    vi.stubGlobal("navigator", {});
    expect(await pushState()).toBe("unsupported");
    await forgetPush();
    await tendPush("a");
    expect(requests).toEqual([]);
  });
});
