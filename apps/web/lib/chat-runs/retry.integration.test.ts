import { database, db, setupTaskDatabase } from "./test-database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APICallError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { ChatProviderCandidate } from "@repo/chat-engine/routing";
import { deferForCapacity } from "./operations";
import { task, type Output } from "./test-worker";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/api-auth", () => ({ requireUserId: async () => auth }));
// While `busy`, every task slot is taken, so a claim finds no capacity.
const slots = vi.hoisted(() => ({ busy: false }));
vi.mock("./admission", async (importOriginal) => {
  const admission = await importOriginal<typeof import("./admission")>();
  return {
    ...admission,
    claimTaskSlot: (...args: Parameters<typeof admission.claimTaskSlot>) =>
      slots.busy ? Promise.resolve(false) : admission.claimTaskSlot(...args),
  };
});

/** A provider's rate limit that asks for a 7-second delay. */
const limited = () =>
  new APICallError({
    message: "Rate limited: PRIVATE-SYNTHETIC-PROVIDER-DETAIL",
    url: "https://models.example.com/v1/responses",
    requestBodyValues: {},
    statusCode: 429,
    responseHeaders: { "retry-after": "7" },
    isRetryable: true,
  });

/** A candidate that always answers with `limited()`. */
const limitedCandidate = (): ChatProviderCandidate => ({
  kind: "language-model",
  provider: "limited",
  model: "stub",
  languageModel: new MockLanguageModelV4({
    doGenerate: async () => {
      throw limited();
    },
  }),
});

/** The parent's first decision fails with `failure`; later ones answer. */
const failFirst =
  (failure: () => Error) =>
  (i: number): Output => {
    if (i === 0) throw failure();
    return "Hello.";
  };

/** Advance until the first model retry is scheduled, returning its sleep and what the run stored. */
async function firstRetry(t: Awaited<ReturnType<typeof task>>) {
  for (let i = 0; i < 6; i++) {
    const step = await t.advance();
    const run = await t.load();
    if (run.message !== "Retrying the model request") continue;
    expect(step.state).toBe("sleep");
    const stored = (
      await db().query<{ ms: number }>(
        `SELECT (extract(epoch FROM next_wake_at-clock_timestamp())*1000)::double precision AS ms
           FROM chat_runs WHERE id=$1`,
        [t.id],
      )
    ).rows[0]!.ms;
    return {
      delayMs: step.state === "sleep" ? step.delayMs : NaN,
      stored,
      run,
    };
  }
  throw Error("No model retry was scheduled");
}

/** The latest wait the run recorded, as stored. */
async function storedWait(id: string) {
  return (
    await db().query<{ ms: number; status: string; message: string }>(
      `SELECT (extract(epoch FROM next_wake_at-clock_timestamp())*1000)::double precision AS ms,
         status, last_message AS message FROM chat_runs WHERE id=$1`,
      [id],
    )
  ).rows[0]!;
}

/** Date the run's latest milestone, the one its current wait for a slot began with, `seconds` ago. */
async function waitBegan(id: string, seconds: number) {
  await db().query(
    `UPDATE chat_run_events SET created_at=clock_timestamp()-$2::integer*interval '1 second'
      WHERE run_id=$1 AND seq=(SELECT max(seq) FROM chat_run_events WHERE run_id=$1)`,
    [id, seconds],
  );
}

/** Date every claim of the run `seconds` ago. */
async function claimedAgo(id: string, seconds: number) {
  await db().query(
    `UPDATE chat_run_attempts SET started_at=clock_timestamp()-$2::integer*interval '1 second'
      WHERE run_id=$1`,
    [id, seconds],
  );
}

/** The step's local clock (performance.now) jumps `ms` while a scripted call runs, as if that
 * call had taken so long. The database clock, and with it the run's deadline, is untouched. */
const clock = { offset: 0 };
const slowCall = (ms: number) => {
  clock.offset += ms;
};

database("Phase F • one retry policy", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    vi.stubGlobal("fetch", async () => {
      throw Error("Unexpected network request");
    });
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + clock.offset);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clock.offset = 0;
    slots.busy = false;
  });

  it("waits at least a 7-second hint from the provider the retry calls", async () => {
    // The fresh decision tries both candidates; the retry calls the second, which sent the hint.
    const t = await task("Say hello.", failFirst(limited), { fallback: true });
    expect(t.providers.map((p) => p.provider)).toEqual([
      "failed-primary",
      "scripted",
    ]);
    const retry = await firstRetry(t);
    expect(retry.run.work.retries).toBe(1);
    expect(retry.delayMs).toBeGreaterThanOrEqual(7000);
    expect(retry.delayMs).toBeLessThan(8000);
    expect(retry.stored).toBeGreaterThan(6000);
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(JSON.stringify(await t.snapshot())).not.toContain(
      "PRIVATE-SYNTHETIC",
    );
  });

  it("waits the base delay when the hint came from another provider", async () => {
    const t = await task(
      "Say hello.",
      failFirst(() => Error("Synthetic temporary failure")),
    );
    // The hinting provider comes first; the retry rotates to the scripted one, which sent none.
    t.services.providers = [limitedCandidate(), ...t.providers];
    const retry = await firstRetry(t);
    expect(retry.run.work.retries).toBe(1);
    expect(retry.delayMs).toBeGreaterThanOrEqual(2000);
    expect(retry.delayMs).toBeLessThan(3000);
    expect(retry.stored).toBeLessThan(3000);
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("waits the base delay when the hinted wait would end in the delivery phase", async () => {
    const t = await task("Say hello.", failFirst(limited), { fallback: true });
    // A 30-minute task keeps its last 3 minutes for delivery: 185 s leaves work time for the
    // decision and for a 3-second retry, but not for a 7-second one.
    await db().query(
      `UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '185 seconds' WHERE id=$1`,
      [t.id],
    );
    const retry = await firstRetry(t);
    expect(retry.run.work.retries).toBe(1);
    expect(retry.delayMs).toBeGreaterThanOrEqual(2000);
    expect(retry.delayMs).toBeLessThan(3000);
    expect(retry.stored).toBeLessThan(3000);
  });

  it("checks a decision's hint against the time left after the failed call", async () => {
    // A 30-minute task keeps its last 3 minutes for delivery. With 195 s left a 7-second wait
    // still ends in work time, unless the failed call itself took 10 of those seconds.
    const fast = await task("Say hello.", failFirst(limited), {
      fallback: true,
    });
    await db().query(
      `UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '195 seconds' WHERE id=$1`,
      [fast.id],
    );
    const hinted = await firstRetry(fast);
    expect(hinted.delayMs).toBeGreaterThanOrEqual(7000);
    expect(hinted.delayMs).toBeLessThan(8000);

    const slow = await task(
      "Say hello.",
      (i) => {
        if (i > 0) return "Hello.";
        slowCall(10_000);
        throw limited();
      },
      { fallback: true },
    );
    await db().query(
      `UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '195 seconds' WHERE id=$1`,
      [slow.id],
    );
    const retry = await firstRetry(slow);
    expect(retry.run.work.retries).toBe(1);
    expect(retry.delayMs).toBeGreaterThanOrEqual(2000);
    expect(retry.delayMs).toBeLessThan(3000);
    expect(retry.stored).toBeLessThan(3000);
  });

  it("checks a review's hint against the time left after the failed review", async () => {
    const t = await task("Say hello.", () => "Hello.", {
      fallback: true,
      review: () => {
        slowCall(10_000);
        throw limited();
      },
    });
    for (let i = 0; i < 6 && (await t.load()).work.next !== "review"; i++)
      if ((await t.advance()).state === "sleep") await t.wake();
    expect((await t.load()).work.next).toBe("review");
    // A review may run in the delivery phase, but must start before expiry: 17 s leaves room for
    // a 7-second wait when the review begins, and none after a 10-second review.
    await db().query(
      `UPDATE chat_runs SET deadline_at=clock_timestamp()+interval '17 seconds' WHERE id=$1`,
      [t.id],
    );
    const step = await t.advance();
    const run = await t.load();
    expect(run.message).toBe("Retrying the independent check");
    expect(run.work.retries).toBe(1);
    expect(step.state).toBe("sleep");
    const delayMs = step.state === "sleep" ? step.delayMs : NaN;
    expect(delayMs).toBeGreaterThanOrEqual(2000);
    expect(delayMs).toBeLessThan(3000);
    expect((await storedWait(t.id)).ms).toBeLessThan(3000);
  });

  it("makes the worker wait at least 30 s for a slot after 2 minutes of waiting for one", async () => {
    const t = await task("Say hello.", () => "Hello.");
    slots.busy = true;
    const first = await t.advance();
    expect(first.state).toBe("sleep");
    expect(first.state === "sleep" && first.delayMs).toBeLessThanOrEqual(15_000);
    expect(await storedWait(t.id)).toMatchObject({
      status: "waiting",
      message: "Waiting for a background slot",
    });
    // Two minutes into the same wait for a slot (its milestone), with no claim since.
    await waitBegan(t.id, 120);
    await t.wake();
    const later = await t.advance();
    expect(later.state).toBe("sleep");
    expect(later.state === "sleep" && later.delayMs).toBeGreaterThanOrEqual(
      30_000,
    );
    expect((await storedWait(t.id)).ms).toBeGreaterThanOrEqual(28_000);
    slots.busy = false;
    await t.wake();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("starts a wait for a slot at today's 8-15 s after an owner pause, however old the last claim", async () => {
    const t = await task("Say hello.", () => "Hello.");
    // A claim: the decision. The task is then paused for ten minutes and resumed.
    await t.advance();
    expect(
      (
        await db().query<{ n: number }>(
          "SELECT count(*)::integer AS n FROM chat_run_attempts WHERE run_id=$1",
          [t.id],
        )
      ).rows[0]!.n,
    ).toBeGreaterThan(0);
    await t.command({ type: "pause" });
    await claimedAgo(t.id, 600);
    await t.command({ type: "resume" });
    // Another task holds the owner's slot when the run continues.
    slots.busy = true;
    const step = await t.advance();
    expect(step.state).toBe("sleep");
    const delayMs = step.state === "sleep" ? step.delayMs : NaN;
    expect(delayMs).toBeGreaterThanOrEqual(8000);
    expect(delayMs).toBeLessThanOrEqual(15_000);
    const stored = await storedWait(t.id);
    expect(stored).toMatchObject({
      status: "waiting",
      message: "Waiting for a background slot",
    });
    expect(stored.ms).toBeLessThanOrEqual(15_000);
    slots.busy = false;
    await t.wake();
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
  });

  it("grows a capacity wait with the time the current wait for a slot has lasted", async () => {
    const t = await task("Say hello.", () => "Hello.");
    // Not yet waiting for a slot: today's draw, however long ago the run started.
    await db().query(
      `UPDATE chat_runs SET started_at=started_at-interval '1 hour' WHERE id=$1`,
      [t.id],
    );
    const fresh = await deferForCapacity(await t.load());
    expect(fresh).toBeGreaterThanOrEqual(8000);
    expect(fresh).toBeLessThanOrEqual(15_000);
    let stored = await storedWait(t.id);
    expect(stored).toMatchObject({
      status: "waiting",
      message: "Waiting for a background slot",
    });
    expect(stored.ms).toBeGreaterThan(fresh - 2000);
    expect(stored.ms).toBeLessThanOrEqual(fresh);

    // Two minutes into the same wait: at least 30 s.
    await waitBegan(t.id, 120);
    const waited = await deferForCapacity(await t.load());
    expect(waited).toBeGreaterThanOrEqual(30_000);
    expect(waited).toBeLessThan(32_000);
    stored = await storedWait(t.id);
    expect(stored.ms).toBeGreaterThanOrEqual(28_000);
    expect(stored.ms).toBeLessThanOrEqual(waited);

    // An hour into it: never more than 90 s.
    await waitBegan(t.id, 3600);
    expect(await deferForCapacity(await t.load())).toBe(90_000);
    expect((await storedWait(t.id)).ms).toBeGreaterThan(88_000);

    // A claim ends the wait: the run works, and its next wait for a slot starts over, however
    // long ago that claim began.
    await t.wake();
    await t.advance();
    const { rows } = await db().query<{ n: number }>(
      "SELECT count(*)::integer AS n FROM chat_run_attempts WHERE run_id=$1",
      [t.id],
    );
    expect(rows[0]!.n).toBeGreaterThan(0);
    expect((await t.load()).message).not.toBe("Waiting for a background slot");
    await claimedAgo(t.id, 600);
    const restarted = await deferForCapacity(await t.load());
    expect(restarted).toBeGreaterThanOrEqual(8000);
    expect(restarted).toBeLessThanOrEqual(15_000);

    // A slot obtained during a wait (its operation then lost) restarts the count from that claim:
    // 80 s since the claim, not 2 minutes since the wait began.
    await waitBegan(t.id, 120);
    await claimedAgo(t.id, 80);
    const sinceClaim = await deferForCapacity(await t.load());
    expect(sinceClaim).toBeGreaterThanOrEqual(20_000);
    expect(sinceClaim).toBeLessThan(22_000);
  });
});
