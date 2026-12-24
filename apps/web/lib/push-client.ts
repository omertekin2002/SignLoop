import { isRecord } from "@/lib/utils";

// Notifications in this browser: its permission, its service worker (public/push/sw.js) and its
// subscription, which the server keeps for the account (app/api/chat/push). The browser remembers whose
// they are, so that they never go on for the next person who signs in here.

const WORKER = "/push/sw.js";
const SCOPE = "/push/";
const OWNER_KEY = "signloop:push-owner";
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
    // Without storage the setting reads as off after a reload, and can be turned on again.
  }
}

export const canNotify = () =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function ownRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const found = await navigator.serviceWorker.getRegistration(SCOPE);
  return found && new URL(found.scope).pathname === SCOPE ? found : null;
}
const ownSubscription = async () =>
  (await (await ownRegistration())?.pushManager?.getSubscription()) ?? null;

async function request(method: "GET" | "POST" | "DELETE", body?: unknown, signal?: AbortSignal) {
  const response = await fetch("/api/chat/push", {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    signal,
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
  // Made for an earlier key of SignLoop's, so nothing could be sent to it.
  if (old && keyOf(old) !== publicKey) await old.unsubscribe();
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
  await (await registration?.pushManager?.getSubscription())?.unsubscribe();
  await registration?.unregister();
}

export type PushState = "on" | "off" | "denied" | "unsupported";

/** How notifications stand for this account in this browser. */
export async function pushState(owner: string): Promise<PushState> {
  if (!canNotify()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const subscription = await ownSubscription();
  return subscription && readOwner() === owner && keyOf(subscription) === (await serverKey())
    ? "on"
    : "off";
}

/** Called from a press, because browsers ask for the permission only then. A refusal stays here. */
export async function turnPushOn(owner: string): Promise<PushState> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  await subscribe(owner);
  return "on";
}

export async function turnPushOff(): Promise<PushState> {
  const subscription = await ownSubscription();
  if (subscription) await request("DELETE", { endpoint: subscription.endpoint });
  await endHere();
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
 * Once a page load: end notifications that belong to someone else who used this browser, and renew this
 * account's own when the browser has dropped them. Costs nothing where they were never turned on.
 */
export async function tendPush(owner: string): Promise<void> {
  const last = readOwner();
  if (!last || !canNotify()) return;
  try {
    if (last !== owner) await endHere();
    else if (Notification.permission === "granted" && !(await ownSubscription()))
      await subscribe(owner);
  } catch {
    // Settings shows how it stands.
  }
}
