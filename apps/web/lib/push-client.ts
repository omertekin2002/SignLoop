import { isRecord } from "@/lib/utils";

// Notifications in this browser: its permission, its service worker (public/push/sw.js) and its
// subscription, which the server keeps for the account (app/api/chat/push). Whose they are, only the
// server says, so that they never go on for the next person who signs in here: what the browser
// remembers can be missing (blocked or full storage, a sign-out that was cut short) or left over from
// someone else.

const WORKER = "/push/sw.js";
const SCOPE = "/push/";
/** Who turned them on here last. Only a hint, for renewing what the browser dropped by itself. */
const OWNER_KEY = "signloop:push-owner";
/** No request keeps the other tabs waiting longer than this. */
const REQUEST_MS = 10_000;
/** Signing out does not wait longer than this. */
const FORGET_MS = 2_500;

function readOwner(): string | null {
  try {
    return window.localStorage.getItem(OWNER_KEY);
  } catch {
    return null;
  }
}
function writeOwner(owner: string | null) {
  try {
    if (owner === null) window.localStorage.removeItem(OWNER_KEY);
    else window.localStorage.setItem(OWNER_KEY, owner);
  } catch {
    // Then a dropped subscription is not renewed, and its owner turns them on again.
  }
}

/**
 * One tab at a time. Between the browser's subscribing and the server's knowing, another tab would take
 * the subscription for someone else's and end it. Signing out never waits here.
 */
const inTurn = async (work: () => Promise<void>): Promise<void> => {
  if (navigator.locks) await navigator.locks.request("signloop:push", work);
  else await work();
};

export const canNotify = () =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function ownRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const found = await navigator.serviceWorker.getRegistration(SCOPE);
  return found && new URL(found.scope).pathname === SCOPE ? found : null;
}
const ownSubscription = async () =>
  (await (await ownRegistration())?.pushManager?.getSubscription()) ?? null;

async function request(method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown, signal?: AbortSignal) {
  const response = await fetch("/api/chat/push", {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal: signal ?? AbortSignal.timeout(REQUEST_MS),
  });
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      isRecord(answer) && typeof answer.error === "string"
        ? answer.error
        : "Notifications could not be changed. Please try again.",
    );
  return answer;
}

async function serverKey(): Promise<string> {
  const answer = await request("GET");
  if (!isRecord(answer) || typeof answer.publicKey !== "string")
    throw new Error("Notifications are not available.");
  return answer.publicKey;
}

/** Whether the server keeps this subscription for whoever is signed in. */
async function isOwn({ endpoint }: PushSubscription): Promise<boolean> {
  const answer = await request("PUT", { endpoint });
  return isRecord(answer) && answer.own === true;
}

const keyOf = ({ options }: PushSubscription) =>
  options.applicationServerKey
    ? btoa(String.fromCharCode(...new Uint8Array(options.applicationServerKey)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "")
    : null;

/** A browser subscribes only through a worker that runs. */
async function running(registration: ServiceWorkerRegistration) {
  const worker = registration.active ?? registration.waiting ?? registration.installing;
  if (worker && worker.state !== "activated")
    await new Promise<void>((resolve, reject) => {
      worker.addEventListener("statechange", () => {
        if (worker.state === "activated") resolve();
        if (worker.state === "redundant") reject(new Error("Notifications could not be started."));
      });
    });
  return registration;
}

async function subscribe(owner: string) {
  const publicKey = await serverKey();
  const { pushManager } = await running(
    await navigator.serviceWorker.register(WORKER, { scope: SCOPE, updateViaCache: "none" }),
  );
  const old = await pushManager.getSubscription();
  // One made for an earlier key of SignLoop's takes no message. One that is someone else's may still have
  // theirs under way, so this account gets an address of its own.
  if (old && (keyOf(old) !== publicKey || !(await isOwn(old).catch(() => false))))
    await old.unsubscribe();
  const subscription = await pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });
  try {
    await request("POST", subscription.toJSON());
  } catch (error) {
    await subscription.unsubscribe().catch(() => false);
    throw error;
  }
  writeOwner(owner);
}

/** End it in the browser, whatever the server knows: its push service then refuses every message. */
async function endHere() {
  writeOwner(null);
  const registration = await ownRegistration();
  if (!registration) return;
  // Either is enough, so one that fails does not keep the other from being tried.
  const subscription = await registration.pushManager?.getSubscription().catch(() => null);
  const ended = await Promise.allSettled([subscription?.unsubscribe(), registration.unregister()]);
  if (ended.every(({ status }) => status === "rejected"))
    throw new Error("Notifications could not be turned off in this browser.");
}

export type PushState = "on" | "off" | "denied" | "unsupported";

/** How notifications stand for this account in this browser. */
export async function pushState(): Promise<PushState> {
  if (!canNotify()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const subscription = await ownSubscription();
  if (!subscription) return "off";
  const [own, key] = await Promise.all([isOwn(subscription), serverKey()]);
  return own && keyOf(subscription) === key ? "on" : "off";
}

/** Called from a press, because browsers ask for the permission only then. A refusal stays here. */
export async function turnPushOn(owner: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  await inTurn(() => subscribe(owner));
  return "on";
}

export async function turnPushOff(): Promise<PushState> {
  await inTurn(async () => {
    const subscription = await ownSubscription();
    if (subscription) await request("DELETE", { endpoint: subscription.endpoint });
    await endHere();
  });
  return "off";
}

/** Before signing out, or after the account is gone. Never throws and never takes long. */
export async function forgetPush(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async () => {
    const subscription = await ownSubscription();
    // Both, because either is enough: the other may fail.
    await Promise.allSettled([
      subscription &&
        request("DELETE", { endpoint: subscription.endpoint }, AbortSignal.timeout(FORGET_MS)),
      endHere(),
    ]);
  })().catch(() => {});
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FORGET_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Whenever a page learns who is signed in: end notifications that are not this account's, and renew its
 * own when the browser has dropped them. Costs nothing where they were never turned on.
 */
export async function tendPush(owner: string): Promise<void> {
  try {
    if (!canNotify() || !(await ownRegistration())) return;
    await inTurn(async () => {
      const subscription = await ownSubscription();
      const hinted = readOwner() === owner;
      if (subscription) {
        // Unanswered, they stay only where this very account turned them on. The next page asks again.
        if (!(await isOwn(subscription).catch(() => hinted))) await endHere();
      } else if (hinted && Notification.permission === "granted") await subscribe(owner);
    });
  } catch {
    // Settings shows how it stands.
  }
}
