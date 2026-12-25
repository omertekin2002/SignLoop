import { DurableObject } from "cloudflare:workers";
import type { ObjectNamespace } from "./runtime";
import { bounded, CALL_TIMEOUT, MAX_FAILURES, retryDelay } from "./schedule";

// The alarm of SignLoop's background replies. Each run has one Durable Object holding an opaque id and
// a time. When the time comes it calls the app, which says when to call again, or that nothing is left
// to do. It never learns whose run it is or what is in it.

export type Env = {
  RUNS: ObjectNamespace<Pick<RunAlarm, "arm">>;
  /** The app's dispatch route, such as https://example.com/api/internal/chat-run-dispatch. */
  APP_URL: string;
  /** The app's CHAT_TASK_ALARM_SECRET. */
  ALARM_SECRET: string;
};

const RUN = /^\/runs\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const MIN_SECRET_LENGTH = 32;
const digest = async (text: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

async function authorized(request: Request, secret: string | undefined) {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return false;
  const given = await digest(request.headers.get("Authorization") ?? "");
  const expected = await digest(`Bearer ${secret}`);
  // Equal lengths, and every byte is compared, so the time says nothing about the secret.
  return given.reduce((diff, byte, index) => diff | (byte ^ expected[index]!), 0) === 0;
}

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

export class RunAlarm extends DurableObject<Env> {
  async arm(run: string, at: number): Promise<void> {
    await this.ctx.storage.put({ run, failures: 0 });
    await this.ctx.storage.setAlarm(bounded(at, Date.now()));
  }

  /** Never throws, so the runtime's own short retries do not mix with these. */
  async alarm(): Promise<void> {
    const { storage } = this.ctx;
    const run = await storage.get<string>("run");
    if (!run) return this.forget();
    let next: number | null | undefined;
    try {
      next = await this.call(run);
    } catch {
      next = undefined;
    }
    if (next === null) return this.forget();
    if (next !== undefined) {
      await storage.put({ failures: 0 });
      return storage.setAlarm(bounded(next, Date.now()));
    }
    const failures = ((await storage.get<number>("failures")) ?? 0) + 1;
    if (failures > MAX_FAILURES) return this.forget();
    console.error("The app did not answer an alarm", { failures });
    await storage.put({ failures });
    await storage.setAlarm(Date.now() + retryDelay(failures));
  }

  /** When to call again, null for never, undefined when the app gave no usable answer. */
  private async call(run: string): Promise<number | null | undefined> {
    const response = await fetch(this.env.APP_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.ALARM_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ run }),
      // The secret must not follow a redirect to another host.
      redirect: "manual",
      signal: AbortSignal.timeout(CALL_TIMEOUT),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const { next } = (await response.json()) as { next?: unknown };
    return next === null || isTime(next) ? next : undefined;
  }

  private async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}

export default {
  /** PUT /runs/<id> {"at": <milliseconds>}: call the app about this run then. */
  async fetch(request: Request, env: Env): Promise<Response> {
    // Every refusal looks like a missing page.
    if (!(await authorized(request, env.ALARM_SECRET))) return new Response(null, { status: 404 });
    const run = RUN.exec(new URL(request.url).pathname)?.[1];
    if (!run) return new Response(null, { status: 404 });
    if (request.method !== "PUT") return new Response(null, { status: 405 });
    const body = (await request.json().catch(() => null)) as { at?: unknown } | null;
    if (!isTime(body?.at)) return new Response(null, { status: 400 });
    await env.RUNS.getByName(run).arm(run, body.at);
    return new Response(null, { status: 204 });
  },
};
