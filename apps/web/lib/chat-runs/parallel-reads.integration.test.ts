import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { tool } from "ai";
import { z } from "zod";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FROZEN_READER_PREFIX,
  frozenReaderResponse,
  loadFrozenSourceSet,
} from "@/evals/agent/sources";
import oracle from "@/evals/agent/oracle/vendor-comparison-04.json";
import { deleteChatThreadForUser } from "../server-db";
import { admissionLimits } from "../inference-policy";
import { DAILY_OPERATIONS } from "./admission";
import { getActions, readSources, type NewCapture } from "./artifacts";
import { taskContext } from "./context";
import {
  claimOperation,
  commitLeased,
  surrenderAttempt,
  type GroupMember,
} from "./operations";
import { RETRY_WAIT } from "./read-groups";
import { getRunEvents, RunError } from "./store";
import { syntheticCalendar } from "./test-calendar";
import { task, type Output } from "./test-worker";
import {
  taskMenu,
  type Capability,
  type MenuOptions,
  type ToolOutcome,
} from "./task-tools";
import type { TaskContext } from "./context";
import type { TaskServices } from "./worker";
import type { Lease, RunAction, RunRow, WorkerIdentity } from "./types";

// Parallel read groups through the real worker: one claim for a run of reads, commits in
// ordinal order, every fence of the single worker, and the generic streamed-capability path a
// delegation uses. test-worker.ts drives the runs; this file only wraps advanceTask to pass the
// checkpoint seam, or to drop services so the worker resolves the providers itself.

type Compose = (
  run: RunRow,
  ctx: TaskContext,
  signal: AbortSignal,
  capabilities: Map<string, Capability>,
  options: MenuOptions,
) => string;
const hooks = vi.hoisted(() => ({
  checkpoint: undefined as TaskServices["checkpoint"],
  /** Call the worker with no services, as dispatch does in production. */
  bare: false,
  providers: undefined as unknown,
  resolved: 0,
  compose: undefined as Compose | undefined,
  /** Answers http_get by address and send count. Unset, or with no answer, a request fails. */
  http: undefined as
    ((url: string, send: number) => Response | undefined) | undefined,
  fetched: [] as string[],
}));
vi.mock("@repo/chat-engine/public-http-request", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@repo/chat-engine/public-http-request")
  >()),
  requestPublicHttp: async (address: URL) => {
    hooks.fetched.push(address.href);
    const answer = hooks.http?.(
      address.href,
      hooks.fetched.filter((u) => u === address.href).length,
    );
    if (!answer) throw Error("Unexpected network request");
    return answer;
  },
}));
vi.mock("./worker", async (importOriginal) => {
  const worker = await importOriginal<typeof import("./worker")>();
  return {
    ...worker,
    advanceTask: (identity: WorkerIdentity, services: TaskServices = {}) => {
      if (services.providers) hooks.providers = services.providers;
      return worker.advanceTask(identity, {
        ...(hooks.bare ? {} : services),
        ...(hooks.checkpoint ? { checkpoint: hooks.checkpoint } : {}),
      });
    },
  };
});
vi.mock("@/lib/chat-engine-config", async (importOriginal) => {
  const config =
    await importOriginal<typeof import("@/lib/chat-engine-config")>();
  return {
    ...config,
    chatProviderCandidates: (
      ...args: Parameters<typeof config.chatProviderCandidates>
    ) => {
      hooks.resolved++;
      return (
        (hooks.providers as ReturnType<typeof config.chatProviderCandidates>) ??
        config.chatProviderCandidates(...args)
      );
    },
  };
});
vi.mock("./specialists/delegate", () => ({
  composeSpecialists: (...args: Parameters<Compose>) =>
    hooks.compose?.(...args) ?? "",
}));

const frozen = loadFrozenSourceSet("scheduling-vendors");
const vendors = oracle.steps[0]!.tool_calls!;
const REQUEST = "Find the monthly price per user for each of these vendors.";
const url = (n: number) => `https://vendor${n}.example.com/pricing`;
const reads = (...ns: number[]) =>
  ns.map((n) => ({ name: "read_url", input: { url: url(n) } }));
const answer = "Vendor 1 charges $1 per user per month [1].";
const throttled = () =>
  new Response(null, { status: 429, headers: { "retry-after": "11" } });

type Held = { url: string; release(): void };
/** The hosted reader, answering from the frozen pages or a page per vendor. With `hold` on, each
 * request waits until the test releases it, and fails when its signal aborts. */
function stubReader() {
  const sent: string[] = [];
  const held: Held[] = [];
  const state = {
    hold: false,
    answer: undefined as
      ((url: string, send: number) => Response | undefined) | undefined,
  };
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const requested = input instanceof Request ? input.url : String(input);
      if (!requested.startsWith(FROZEN_READER_PREFIX))
        throw Error("Unexpected network request");
      const target = requested.slice(FROZEN_READER_PREFIX.length);
      sent.push(target);
      if (state.hold)
        await new Promise<void>((resolve, reject) => {
          const entry = { url: target, release: resolve };
          held.push(entry);
          init?.signal?.addEventListener(
            "abort",
            () => {
              const i = held.indexOf(entry);
              if (i >= 0) held.splice(i, 1);
              reject(init.signal!.reason);
            },
            { once: true },
          );
        });
      const answer = state.answer?.(
        target,
        sent.filter((u) => u === target).length,
      );
      if (answer) return answer;
      // The frozen set answers 404 for any page it does not hold.
      if (!/^https:\/\/vendor\d+\.example\.com\//.test(target))
        return frozenReaderResponse(frozen, requested)!.response;
      return Response.json({
        code: 200,
        data: {
          title: "Pricing",
          content: `${new URL(target).hostname} costs $9 per user per month.`,
        },
      });
    },
  );
  return {
    sent,
    held,
    state,
    release(target: string) {
      const i = held.findIndex((h) => h.url === target);
      if (i < 0) throw Error("Not held: " + target);
      held.splice(i, 1)[0]!.release();
    },
    releaseAll() {
      for (const h of held.splice(0)) h.release();
    },
  };
}
let reader: ReturnType<typeof stubReader>;

const until = (check: () => unknown) =>
  vi.waitFor(check, { timeout: 15_000, interval: 25 });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function attemptRows(id: string) {
  return (
    await db().query<{
      generation: number;
      actionId: string | null;
      operation: string;
      reservation: Record<string, number>;
      charged: Record<string, number> | null;
      outcome: string | null;
    }>(
      `SELECT generation, action_id AS "actionId", operation, reservation, charged, outcome
       FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`,
      [id],
    )
  ).rows;
}
const DAY = "date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
async function operationsOf(userId: string) {
  return (
    await db().query<{ owner: number; service: number }>(
      `SELECT coalesce((SELECT requests FROM chat_request_budgets WHERE bucket='tasks:'||$1 AND window_start=${DAY}),0) AS owner,
        coalesce((SELECT requests FROM chat_request_budgets WHERE bucket='tasks' AND window_start=${DAY}),0) AS service`,
      [admissionLimits(userId).principal],
    )
  ).rows[0]!;
}
async function taskSlots(userId: string) {
  return (
    await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chat_admissions WHERE principal=$1 AND slot_kind='task'",
      [admissionLimits(userId).principal],
    )
  ).rows[0]!.n;
}
type Task = Awaited<ReturnType<typeof task>>;
const states = async (t: Task) => (await getActions(t)).map((a) => a.state);
const urls = async (t: Task) => (await readSources(t)).map((s) => s.url);
/** Make every retry and the run's next wake due now, as time passing would. */
async function due(t: Task) {
  await db().query(
    `UPDATE chat_run_actions SET result_json=jsonb_set(result_json,'{retryAt}',to_jsonb(clock_timestamp()-interval '1 second'))
     WHERE run_id=$1 AND result_json ? 'retryAt'`,
    [t.id],
  );
  await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
    t.id,
  ]);
}
/** Make one action's retry due now, and wake the run, leaving every other retry's time alone. */
async function dueOne(t: Task, id: string) {
  await db().query(
    `UPDATE chat_run_actions SET result_json=jsonb_set(result_json,'{retryAt}',to_jsonb(clock_timestamp()-interval '1 second'))
     WHERE run_id=$1 AND id=$2 AND result_json ? 'retryAt'`,
    [t.id, id],
  );
  await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
    t.id,
  ]);
}
/** Run the current batch to its fold, waking every wait at once as time passing would. */
async function settleBatch(t: Task) {
  for (let wakes = 0; (await t.load()).work.next === "act"; wakes++) {
    if (wakes === 30) throw Error("The batch did not settle.");
    const step = await t.advance();
    if (step.state === "sleep") await due(t);
    else expect(step).toEqual({ state: "advance" });
  }
}
/** The run's row, read directly, so a run that has ended can be read too. */
async function runRow(t: Task) {
  return (
    await db().query<{
      status: string;
      work: { next?: string };
      usage: Record<string, number>;
    }>(
      "SELECT status, work_json AS work, usage_json AS usage FROM chat_runs WHERE id=$1",
      [t.id],
    )
  ).rows[0]!;
}
/** Run the current batch until it folds or the run ends, waking every wait at once. */
async function endBatch(t: Task) {
  for (let wakes = 0; (await runRow(t)).work.next === "act"; wakes++) {
    if (wakes === 40) throw Error("The batch did not settle.");
    const step = await t.advance();
    if (step.state === "sleep") await due(t);
    else if (step.state === "done") return;
    else expect(step).toEqual({ state: "advance" });
  }
}
/** What a batch left behind, without the source IDs and due times that differ per run. With
 * `ended`, the run is read from its row, with its status, since a run that has ended is not live. */
async function batchOutcome(t: Task, sent: readonly string[], ended = false) {
  const run = ended ? await runRow(t) : await t.load();
  return {
    ...(ended ? { status: run.status } : {}),
    next: run.work.next,
    usage: run.usage,
    actions: (await getActions(t)).map(({ state, result }) => {
      const {
        sourceId: _id,
        retryAt: _due,
        ...rest
      } = (result ?? {}) as Record<string, unknown>;
      return { state, result: rest };
    }),
    pages: (await readSources(t)).map((s) => `${s.status} ${s.url}`).sort(),
    sent: [...sent].sort(),
  };
}
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** A value's JSON with its per-run IDs (call and source IDs) numbered in order of appearance. */
function numbered(value: unknown) {
  const seen = new Map<string, number>();
  return JSON.stringify(value).replace(UUID, (id) => {
    if (!seen.has(id)) seen.set(id, seen.size);
    return `id-${seen.get(id)}`;
  });
}

/** The first group-saved checkpoint loses the worker, as a crash after the last commit would. */
function crashAfterCommits(t: Task) {
  hooks.checkpoint = async (point) => {
    if (point !== "group-saved") return;
    hooks.checkpoint = undefined;
    await t.restart();
  };
}

// The rollback drain (§4, A6 and A24): runs old code cannot fold, and runs with a group in flight.
const DRAINING = `r.completed_at IS NULL AND r.runtime_version = 1 AND (
  (r.work_json->>'next' = 'act'
    AND EXISTS (SELECT 1 FROM chat_run_actions a WHERE a.run_id = r.id
      AND a.batch = (r.work_json->>'batch')::integer AND a.goal_version = r.goal_version
      AND a.effect IN ('read','draft') AND a.state IN ('succeeded','failed'))
    AND NOT EXISTS (SELECT 1 FROM chat_run_actions a WHERE a.run_id = r.id
      AND a.batch = (r.work_json->>'batch')::integer AND a.goal_version = r.goal_version
      AND a.state IN ('pending','executing','proposed','unknown')))
  OR EXISTS (SELECT 1 FROM chat_run_attempts t WHERE t.run_id = r.id
    AND t.action_id IS NULL AND t.operation = 'read' AND t.outcome IS NULL))`;
async function draining(id: string) {
  return (
    await db().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat_runs r WHERE r.id=$1 AND ${DRAINING}`,
      [id],
    )
  ).rows[0]!.n;
}

/** A streamed capability standing in for delegate_research: each wake runs its next stage. */
function delegation(
  stages: ((
    lease: Lease,
    action: RunAction,
    options: MenuOptions,
  ) => Promise<ToolOutcome>)[],
  plan = true,
) {
  const seen = {
    providers: [] as unknown[],
    widths: [] as number[],
    points: [] as string[],
  };
  hooks.compose = (_run, _ctx, _signal, capabilities, options) => {
    capabilities.set("delegate_research", {
      effect: "read",
      streamed: true,
      schema: tool({
        description: "Hand the listed products to read-only researchers.",
        inputSchema: z.strictObject({}),
      }),
      amountFor(_action, { width }) {
        seen.widths.push(width);
        // An ineligible delegation is planned as an ordinary action.
        return plan
          ? { amount: { pageReads: 1, storedBytes: 36_000 }, units: 1 }
          : null;
      },
      async run(_input, lease, action) {
        seen.providers.push(options.providers);
        const stage = stages.shift();
        if (!stage || !lease || !action) throw Error("Unexpected stage");
        return stage(lease, action, options);
      },
    });
    return "Researchers can check the listed products.";
  };
  return seen;
}
const receipt = (stage: number) => ({
  kind: "research-v1",
  retryAt: {},
  stage,
});
const capture = (): NewCapture => ({
  id: randomUUID(),
  url: url(9),
  title: "Pricing",
  status: 200,
  passage: "Vendor 9 costs $9 per user per month.",
});

database("parallel read groups and streamed capabilities", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    Object.assign(hooks, {
      checkpoint: undefined,
      bare: false,
      providers: undefined,
      resolved: 0,
      compose: undefined,
      http: undefined,
      fetched: [],
    });
    reader = stubReader();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("claims four reads once: one generation, attempt row, slot and four daily operations, then decides", async () => {
    const t = await task(REQUEST, (i) =>
      i === 0 ? reads(1, 2, 3, 4) : answer,
    );
    await t.advanceMany(2);
    const before = await t.load();
    const operations = await operationsOf(t.userId);
    const attempts = await attemptRows(t.id);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    expect(await taskSlots(t.userId)).toBe(1);
    reader.releaseAll();
    expect(await running).toEqual({ state: "advance" });
    const run = await t.load();
    expect(run.generation).toBe(before.generation + 1);
    const rows = await attemptRows(t.id);
    expect(rows).toHaveLength(attempts.length + 1);
    const bytes = (await readSources(run)).reduce(
      (sum, s) => sum + Buffer.byteLength(s.passage),
      0,
    );
    expect(rows.at(-1)).toEqual({
      generation: before.generation + 1,
      actionId: null,
      operation: "read",
      reservation: { pageReads: 4, storedBytes: 144_000, attempts: 4 },
      charged: { pageReads: 4, storedBytes: bytes, attempts: 4 },
      outcome: "saved",
    });
    expect(await operationsOf(t.userId)).toEqual({
      owner: operations.owner + 4,
      service: operations.service + 4,
    });
    expect(await taskSlots(t.userId)).toBe(0);
    expect(await urls(t)).toEqual([url(1), url(2), url(3), url(4)]);
    expect(await states(t)).toEqual(Array(4).fill("succeeded"));
    expect(run.usage).toMatchObject({
      pageReads: 4,
      storedBytes: bytes,
      attempts: before.usage.attempts + 4,
    });
    expect(run.work.next).toBe("decide");
    expect(run.message).toBe("Read 4 sources");
    await t.advance();
    expect(t.prompts).toHaveLength(2);
    expect(t.prompts[1]).toContain("vendor4.example.com costs $9");
  });

  it("has every read of a group in flight before any is released, for four and for eight", async () => {
    const four = await task(REQUEST, () => reads(1, 2, 3, 4));
    await four.advanceMany(2);
    reader.state.hold = true;
    const running = four.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    reader.releaseAll();
    expect(await running).toEqual({ state: "advance" });

    const eight = await task(REQUEST, () => vendors);
    await eight.advanceMany(2);
    const sent = reader.sent.length;
    const flight = eight.advance();
    await until(() => expect(reader.held).toHaveLength(8));
    expect(reader.sent.slice(sent)).toEqual(
      vendors.map((c) => (c.input as { url: string }).url),
    );
    reader.releaseAll();
    expect(await flight).toEqual({ state: "advance" });
    const statuses = (await readSources(eight)).map((s) => s.status);
    expect(statuses).toEqual([200, 403, 200, 200, 200, 200, 200, 200]);
    expect((await eight.load()).usage.pageReads).toBe(8);
  });

  it("commits in ordinal order whatever order reads finish in, with one event per read", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3, 4));
    await t.advanceMany(2);
    const { lastSeq, version } = await t.load();
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    for (const n of [4, 3, 2]) reader.release(url(n));
    await sleep(300);
    expect(await readSources(t)).toEqual([]);
    expect((await getRunEvents(t.userId, t.id, lastSeq))?.events).toEqual([]);
    reader.release(url(1));
    expect(await running).toEqual({ state: "advance" });
    const { rows } = await db().query<{ url: string }>(
      `SELECT source_url AS url FROM chat_run_sources WHERE run_id=$1 ORDER BY captured_at, id`,
      [t.id],
    );
    expect(rows.map((r) => r.url)).toEqual([url(1), url(2), url(3), url(4)]);
    const events = (await getRunEvents(t.userId, t.id, lastSeq))!.events;
    expect(events.map((e) => [e.version, e.message])).toEqual([
      [version, "Read 1 of 4 sources in this step"],
      [version, "Read 2 of 4 sources in this step"],
      [version, "Read 3 of 4 sources in this step"],
      [version, "Read 4 of 4 sources in this step"],
      [version + 1, "Read 4 sources"],
    ]);

    // Another device sees each committed source while the group's lease is still live.
    const phone = await task(REQUEST, () => reads(5, 6, 7, 8));
    await phone.advanceMany(2);
    const flight = phone.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    for (const n of [5, 6, 7]) reader.release(url(n));
    await until(async () =>
      expect((await phone.snapshot())?.sources).toHaveLength(3),
    );
    expect(await phone.snapshot()).toMatchObject({
      status: "working",
      message: "Read 3 of 4 sources in this step",
    });
    expect((await phone.load()).leaseLive).toBe(true);
    reader.release(url(8));
    expect(await flight).toEqual({ state: "advance" });
  });

  it("re-reads only the uncommitted members after a crash mid-group and refuses the old worker's late commits", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3, 4));
    await t.advanceMany(2);
    reader.state.hold = true;
    const old = t.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    reader.release(url(1));
    reader.release(url(2));
    await until(async () => expect(await readSources(t)).toHaveLength(2));
    const kept = (await readSources(t)).map((s) => s.id);
    await t.restart();
    reader.state.hold = false;
    reader.releaseAll();
    expect((await old).state).not.toBe("done");
    expect((await readSources(t)).map((s) => s.id)).toEqual(kept);
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([url(3), url(4)]);
    const sources = await readSources(t);
    expect(sources.map((s) => s.url)).toEqual([url(1), url(2), url(3), url(4)]);
    expect(sources.slice(0, 2).map((s) => s.id)).toEqual(kept);
    expect(
      (await attemptRows(t.id))
        .slice(-2)
        .map((r) => [r.operation, r.actionId, r.outcome]),
    ).toEqual([
      ["read", null, "uncertain"],
      ["read", null, "saved"],
    ]);
    const run = await t.load();
    expect(run.usage.pageReads).toBe(6);
    expect(run.work.next).toBe("decide");
  });

  const folds: {
    name: string;
    request: string;
    batch: Output;
    serial: number;
  }[] = [
    {
      name: "four reads",
      request: REQUEST,
      batch: reads(1, 2, 3, 4),
      serial: 0,
    },
    {
      name: "a checklist update before two reads",
      request: REQUEST,
      batch: [
        {
          name: "update_plan",
          input: {
            items: [{ text: "Read both pages", status: "in_progress" }],
          },
        },
        ...reads(1, 2),
      ],
      serial: 1,
    },
    {
      name: "a draft before a read",
      request: "Find the price per user and save a TXT report of it.",
      batch: [
        {
          name: "create_file",
          input: { name: "prices", format: "txt", content: "Draft" },
        },
        ...reads(1),
      ],
      serial: 1,
    },
  ];
  it.each(folds)(
    "folds $name whose group committed every read but lost its lease before the save",
    async ({ request, batch, serial }) => {
      const t = await task(request, (i) => (i === 0 ? batch : answer));
      await t.advanceMany(2 + serial);
      crashAfterCommits(t);
      const lost = await t.advance();
      // The old worker's final save failed stale: the lease belongs to no one.
      expect(lost).toEqual({ state: "sleep", delayMs: 1000 });
      const crashed = await t.load();
      expect(crashed.work.next).toBe("act");
      expect(await states(t)).toEqual(Array(batch.length).fill("succeeded"));
      expect(await draining(t.id)).toBe(1);
      const sources = (await readSources(t)).map((s) => s.id);
      const operations = await operationsOf(t.userId);
      const sent = reader.sent.length;
      expect(await t.advance()).toEqual({ state: "advance" });
      const folded = await t.load();
      expect(folded.work.next).toBe("decide");
      expect(folded.message).toBe("Saved the results of the last reads");
      expect(reader.sent).toHaveLength(sent);
      expect((await readSources(t)).map((s) => s.id)).toEqual(sources);
      expect(await operationsOf(t.userId)).toEqual({
        owner: operations.owner + 1,
        service: operations.service + 1,
      });
      expect((await attemptRows(t.id)).slice(-2)).toEqual([
        expect.objectContaining({ operation: "read", outcome: "uncertain" }),
        expect.objectContaining({
          operation: "plan",
          reservation: { attempts: 1 },
          outcome: "saved",
        }),
      ]);
      expect(folded.usage).toEqual({
        ...crashed.usage,
        attempts: crashed.usage.attempts + 1,
      });
      expect(await taskSlots(t.userId)).toBe(0);
      expect(await draining(t.id)).toBe(0);
      const prompts = t.prompts.length;
      await t.advance();
      expect(t.prompts).toHaveLength(prompts + 1);
    },
  );

  it("folds the group after a Pause at its group-saved checkpoint and a Resume", async () => {
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2) : answer));
    await t.advanceMany(2);
    hooks.checkpoint = async (point) => {
      if (point !== "group-saved") return;
      hooks.checkpoint = undefined;
      await t.command({ type: "pause" });
    };
    expect((await t.advance()).state).not.toBe("done");
    expect(await t.snapshot()).toMatchObject({ status: "paused" });
    expect(await states(t)).toEqual(["succeeded", "succeeded"]);
    expect((await t.load()).slot).toBeNull();
    await t.command({ type: "resume" });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await t.load()).work.next).toBe("decide");
    expect(reader.sent).toEqual([url(1), url(2)]);
  });

  it("keeps committed reads, makes unsaved members obsolete and keeps the reservation on Stop", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3, 4));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    reader.release(url(1));
    reader.release(url(2));
    await until(async () => expect(await readSources(t)).toHaveLength(2));
    await t.command({ type: "stop" });
    const reserved = (await t.load()).usage;
    expect(reserved.pageReads).toBe(4);
    // The watcher aborts the reads still in flight; nothing more is captured.
    expect(await running).toEqual({ state: "advance" });
    expect(reader.held).toEqual([]);
    expect(await states(t)).toEqual([
      "succeeded",
      "succeeded",
      "obsolete",
      "obsolete",
    ]);
    expect(await urls(t)).toEqual([url(1), url(2)]);
    expect((await t.load()).usage).toEqual(reserved);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      outcome: "uncertain",
    });
    await t.drain();
    expect(await t.snapshot()).toMatchObject({ status: "cancelled" });
    expect(await urls(t)).toEqual([url(1), url(2)]);
    expect(await taskSlots(t.userId)).toBe(0);
  }, 30_000);

  it("keeps committed reads citable after a steer during a group, and the next decision sees the amendment", async () => {
    const steer = "Only include vendors with a published monthly price.";
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2, 3) : answer));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(3));
    reader.release(url(1));
    await until(async () => expect(await readSources(t)).toHaveLength(1));
    await t.command({ type: "steer", text: steer });
    expect(await running).toEqual({ state: "advance" });
    expect(await states(t)).toEqual(["succeeded", "obsolete", "obsolete"]);
    reader.state.hold = false;
    await t.advanceMany(2);
    expect((await t.load()).goalVersion).toBe(2);
    expect(t.prompts[1]).toContain(steer);
    expect(t.prompts[1]).toContain("vendor1.example.com costs $9");
    expect(await urls(t)).toEqual([url(1)]);
  }, 30_000);

  it("re-runs only the reads in flight after a Pause and Resume during a group", async () => {
    const t = await task(REQUEST, (i) =>
      i === 0 ? reads(1, 2, 3, 4) : answer,
    );
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(4));
    reader.release(url(1));
    reader.release(url(2));
    await until(async () => expect(await readSources(t)).toHaveLength(2));
    await t.command({ type: "pause" });
    expect(await running).toEqual({ state: "advance" });
    expect(await states(t)).toEqual([
      "succeeded",
      "succeeded",
      "pending",
      "pending",
    ]);
    reader.state.hold = false;
    await t.command({ type: "resume" });
    const sent = reader.sent.length;
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(sent)).toEqual([url(3), url(4)]);
    expect(await urls(t)).toEqual([url(1), url(2), url(3), url(4)]);
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("leaves no rows or slot when the thread is deleted during a group", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(3));
    reader.release(url(1));
    await until(async () => expect(await readSources(t)).toHaveLength(1));
    expect(await deleteChatThreadForUser(t)).toBe(true);
    reader.releaseAll();
    expect(await running).toEqual({ state: "done" });
    const { rows } = await db().query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM chat_runs WHERE id=$1) + (SELECT count(*) FROM chat_run_actions WHERE run_id=$1)
        + (SELECT count(*) FROM chat_run_attempts WHERE run_id=$1)
        + (SELECT count(*) FROM chat_run_sources WHERE run_id=$1))::int AS n`,
      [t.id],
    );
    expect(rows[0]!.n).toBe(0);
    expect(await taskSlots(t.userId)).toBe(0);
    expect(await t.advance()).toEqual({ state: "done" });
  }, 30_000);

  it("runs only what fits in the page budget, then handles the rest exactly as one read at a time does", async () => {
    const outcomes = [];
    for (const parallel of ["1", "0"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      const t = await task(REQUEST, (i) =>
        i === 0 ? reads(1, 2, 3, 4) : answer,
      );
      await t.advanceMany(2);
      await db().query(
        "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{pageReads}','22') WHERE id=$1",
        [t.id],
      );
      if (parallel === "1") {
        // Both pages would fit, but a second read would leave no room for the first one's
        // retries, which S would send before it: the group is the first read alone.
        expect(await t.advance()).toEqual({ state: "advance" });
        expect(await states(t)).toEqual([
          "succeeded",
          "pending",
          "pending",
          "pending",
        ]);
        expect((await attemptRows(t.id)).at(-1)).toMatchObject({
          actionId: null,
          reservation: { pageReads: 1, storedBytes: 36_000, attempts: 1 },
        });
      }
      // With the page budget spent, the menu no longer offers read_url: each later read
      // reserves only its attempt and is refused at dispatch, one per wake, in both modes.
      while ((await t.load()).work.next === "act")
        expect(await t.advance()).toEqual({ state: "advance" });
      const run = await t.load();
      outcomes.push({
        next: run.work.next,
        usage: run.usage,
        states: await states(t),
        results: (await getActions(t)).map((a) => a.result).slice(2),
        sources: await urls(t),
        reads: (await attemptRows(t.id)).filter((r) => r.operation === "read")
          .length,
      });
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    expect(outcomes[1]).toMatchObject({
      next: "decide",
      usage: { pageReads: 24, attempts: 6 },
      states: ["succeeded", "succeeded", "failed", "failed"],
      results: Array(2).fill({
        error: "This action is unavailable for the current task.",
      }),
      sources: [url(1), url(2)],
      reads: 4,
    });
    expect(reader.sent).toEqual([url(1), url(2), url(1), url(2)]);
  }, 30_000);

  it("truncates a group near the attempt limit and lets the single path report the limit", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3, 4));
    await t.advanceMany(2);
    await db().query(
      "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{attempts}','177') WHERE id=$1",
      [t.id],
    );
    // Three attempts are left. A second read would leave too few for the first one's two possible
    // retries, so each read takes an attempt alone, as S reads it, and the fourth cannot be claimed.
    for (const read of [1, 2, 3]) {
      expect(await t.advance()).toEqual({ state: "advance" });
      expect(await states(t)).toEqual([
        ...Array(read).fill("succeeded"),
        ...Array(4 - read).fill("pending"),
      ]);
      expect((await attemptRows(t.id)).at(-1)).toMatchObject({
        actionId: null,
        reservation: { attempts: 1, pageReads: 1, storedBytes: 36_000 },
      });
      expect((await t.load()).usage.attempts).toBe(177 + read);
    }
    expect(await t.advance()).toEqual({ state: "done" });
    expect(await t.snapshot()).toMatchObject({ status: "partial" });
    expect((await t.turn())![1]!.content).toContain(
      "This task reached its usage limit.",
    );
    expect(reader.sent).toEqual([url(1), url(2), url(3)]);
  });

  it("keeps a question in order: two reads, the question, the last read, then needs_input and no read after the answer", async () => {
    const question = "Which currency should I use?";
    const t = await task(REQUEST, (i) =>
      i === 0
        ? [
            ...reads(1, 2),
            { name: "ask_owner", input: { question } },
            ...reads(3),
          ]
        : answer,
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await states(t)).toEqual([
      "succeeded",
      "succeeded",
      "pending",
      "pending",
    ]);
    expect(reader.sent).toEqual([url(1), url(2)]);
    expect(await t.advance()).toEqual({ state: "advance" });
    const asked = await t.load();
    expect(asked).toMatchObject({ status: "working" });
    expect(asked.work).toMatchObject({ next: "act", question });
    expect(await states(t)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "pending",
    ]);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      operation: "read",
      actionId: expect.any(String),
    });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      operation: "read",
      actionId: null,
      reservation: { attempts: 1, pageReads: 1, storedBytes: 36_000 },
    });
    expect(await t.snapshot()).toMatchObject({
      status: "needs_input",
      message: question,
    });
    expect(reader.sent).toEqual([url(1), url(2), url(3)]);
    await t.command({ type: "steer", text: "Use US dollars." });
    await t.advanceMany(2);
    expect((await t.load()).work.next).toBe("verify");
    expect(reader.sent).toEqual([url(1), url(2), url(3)]);
  });

  it("retries a throttled member on its own: Retry-After survives Pause and Resume, and the third send is final", async () => {
    reader.state.answer = (target) =>
      target === url(2) ? throttled() : undefined;
    const t = await task(REQUEST, (i) =>
      i === 0 ? reads(1, 2, 3, 4) : answer,
    );
    await t.advanceMany(2);
    const first = await t.advance();
    expect(first).toMatchObject({ state: "sleep" });
    if (first.state === "sleep") {
      expect(first.delayMs).toBeGreaterThanOrEqual(11_000);
      expect(first.delayMs).toBeLessThan(12_000);
    }
    const waiting = await t.load();
    expect(waiting).toMatchObject({ status: "waiting", message: RETRY_WAIT });
    expect(waiting.work.readRetries).toBeUndefined();
    const actions = await getActions(t);
    expect(actions.map((a) => a.state)).toEqual([
      "succeeded",
      "pending",
      "succeeded",
      "succeeded",
    ]);
    expect(actions[1]!.result).toMatchObject({
      status: 429,
      retryAt: expect.any(String),
    });
    expect((await readSources(t)).map((s) => s.status)).toEqual([
      200, 429, 200, 200,
    ]);

    // Pause and Resume wake the run at once, but the read is not due: no claim and no charge.
    await t.command({ type: "pause" });
    await t.command({ type: "resume" });
    const attempts = await attemptRows(t.id);
    const early = await t.advance();
    expect(early).toMatchObject({ state: "sleep" });
    const held = await t.load();
    expect(held).toMatchObject({
      status: "waiting",
      message: RETRY_WAIT,
      generation: waiting.generation,
      usage: waiting.usage,
    });
    expect(await attemptRows(t.id)).toEqual(attempts);
    expect(reader.sent.filter((u) => u === url(2))).toHaveLength(1);

    await due(t);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(reader.sent.slice(4)).toEqual([url(2)]);
    expect((await getActions(t))[1]!.state).toBe("pending");

    // The database refuses to schedule a send beyond the third, whatever a worker asks.
    await due(t);
    const member = (await getActions(t))[1]!;
    const lease = await claimOperation(await t.load(), {
      kind: "read",
      group: [{ id: member.id, digest: member.digest, tool: "read_url" }],
      units: 1,
      amount: { pageReads: 1, storedBytes: 36_000 },
      streamed: true,
    });
    await expect(
      commitLeased(lease, {
        actionId: member.id,
        sources: [
          {
            id: randomUUID(),
            url: url(2),
            title: "x",
            status: 429,
            passage: "Busy",
          },
        ],
        settle: { output: { error: "Busy" }, state: "pending", retryMs: 1000 },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await surrenderAttempt(lease);
    expect((await readSources(t)).filter((s) => s.url === url(2))).toHaveLength(
      2,
    );

    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.filter((u) => u === url(2))).toHaveLength(3);
    expect((await getActions(t))[1]).toMatchObject({ state: "failed" });
    const run = await t.load();
    expect(run.work.next).toBe("decide");
    expect(run.work.readRetries).toBeUndefined();
  }, 30_000);

  it("bounds a group of one at three sends without the run-level retry counter", async () => {
    reader.state.answer = () => throttled();
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1) : answer));
    await t.advanceMany(2);
    for (const pending of [true, true, false]) {
      const step = await t.advance();
      const run = await t.load();
      expect(run.work.readRetries).toBeUndefined();
      expect((await attemptRows(t.id)).at(-1)).toMatchObject({
        actionId: null,
      });
      if (pending) {
        expect(step).toMatchObject({ state: "sleep" });
        expect(await states(t)).toEqual(["pending"]);
        await due(t);
      } else {
        expect(step).toEqual({ state: "advance" });
        expect(await states(t)).toEqual(["failed"]);
        expect(run.work.next).toBe("decide");
      }
    }
    expect(reader.sent).toEqual([url(1), url(1), url(1)]);
    expect((await t.load()).usage.pageReads).toBe(3);
  }, 30_000);

  it("narrows a group the daily cap refuses to one read in the same wake, then applies today's mapping at the cap", async () => {
    const t = await task(REQUEST, () => reads(1, 2, 3, 4));
    await t.advanceMany(2);
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,${DAY},$2)
       ON CONFLICT (bucket,window_start) DO UPDATE SET requests=excluded.requests`,
      [
        "tasks:" + admissionLimits(t.userId).principal,
        DAILY_OPERATIONS.owner - 2,
      ],
    );
    for (const n of [1, 2]) {
      const before = await operationsOf(t.userId);
      expect(await t.advance()).toEqual({ state: "advance" });
      expect(await operationsOf(t.userId)).toEqual({
        owner: before.owner + 1,
        service: before.service + 1,
      });
      expect((await attemptRows(t.id)).at(-1)).toMatchObject({
        operation: "read",
        actionId: null,
        reservation: { attempts: 1, pageReads: 1, storedBytes: 36_000 },
      });
      expect(reader.sent).toHaveLength(n);
    }
    const readAttempts = async () =>
      (await attemptRows(t.id)).filter((r) => r.operation === "read");
    const attempts = await readAttempts();
    const at = await operationsOf(t.userId);
    expect(at.owner).toBe(DAILY_OPERATIONS.owner);
    const step = await t.advance();
    // The refused claim rolled back both buckets, its attempt and its slot.
    expect(await operationsOf(t.userId)).toEqual(at);
    expect(await readAttempts()).toEqual(attempts);
    expect(reader.sent).toHaveLength(2);
    expect(await taskSlots(t.userId)).toBe(0);
    // Midnight before the run's deadline is a capacity wait; otherwise the run ends.
    if (step.state === "sleep")
      expect(await t.load()).toMatchObject({
        status: "waiting",
        message: "Waiting for a background slot",
      });
    else {
      expect(step).toEqual({ state: "done" });
      expect((await t.turn())![1]!.content).toContain(
        "This task reached its usage limit.",
      );
    }
  });

  it("refuses a member that repeats private document text with no request, and reads the others", async () => {
    const text =
      "The blue river delivery schedule is confidential until Friday.";
    const t = await task(
      "Find the monthly price per user for each of these vendors, using my notes.",
      (i) =>
        i === 0
          ? [
              ...reads(1),
              {
                name: "read_url",
                input: {
                  url: "https://example.org/" + encodeURIComponent(text),
                },
              },
              ...reads(2, 3),
            ]
          : answer,
      { document: text },
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([url(1), url(2), url(3)]);
    const actions = await getActions(t);
    expect(actions.map((a) => a.state)).toEqual([
      "succeeded",
      "failed",
      "succeeded",
      "succeeded",
    ]);
    expect(JSON.stringify(actions[1]!.result)).toMatch(/private documents/);
    expect(await urls(t)).toEqual([url(1), url(2), url(3)]);
    expect((await t.load()).usage.pageReads).toBe(3);
  });

  it("refuses a stale worker's late commits after another lease takes the group over", async () => {
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2) : answer));
    await t.advanceMany(2);
    reader.state.hold = true;
    const stale = t.advance();
    await until(() => expect(reader.held).toHaveLength(2));
    const lost = reader.held.splice(0);
    await db().query(
      "UPDATE chat_runs SET lease_until=now()-interval '1 second' WHERE id=$1",
      [t.id],
    );
    const fresh = t.advance();
    await until(() => expect(reader.held).toHaveLength(2));
    for (const h of lost) h.release();
    expect((await stale).state).not.toBe("done");
    expect(await readSources(t)).toEqual([]);
    reader.releaseAll();
    expect(await fresh).toEqual({ state: "advance" });
    expect(await urls(t)).toEqual([url(1), url(2)]);
    expect((await attemptRows(t.id)).slice(-2).map((r) => r.outcome)).toEqual([
      "uncertain",
      "saved",
    ]);
    expect((await t.load()).usage.pageReads).toBe(4);
  }, 30_000);

  it("runs a group's lease only for its own parallel-safe members", async () => {
    const t = await task(REQUEST, () => [
      ...reads(1, 2),
      { name: "ask_owner", input: { question: "Which currency?" } },
    ]);
    await t.advanceMany(2);
    const run = await t.load();
    const [first, second, ask] = await getActions(run);
    const member: GroupMember = {
      id: first!.id,
      digest: first!.digest,
      tool: "read_url",
    };
    const lease = await claimOperation(run, {
      kind: "read",
      group: [member],
      units: 1,
      amount: { pageReads: 1 },
      streamed: true,
    });
    try {
      const menu = taskMenu(
        run,
        await taskContext(run),
        new AbortController().signal,
      );
      expect(menu.lane).toBeDefined();
      expect(menu.parallel(first!)).toBe(true);
      expect(menu.parallel(ask!)).toBe(false);
      const refused = {
        output: { error: "Invalid job identity." },
        failed: true,
        message: "Invalid job identity.",
      };
      expect(await menu.execute(second!, lease)).toEqual(refused);
      expect(
        await menu.execute(ask!, { ...lease, actionIds: [first!.id, ask!.id] }),
      ).toEqual(refused);
      expect(reader.sent).toEqual([]);
      // Without the switch the menu keeps the operation signal alone.
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
      expect(
        taskMenu(run, await taskContext(run), new AbortController().signal)
          .lane,
      ).toBeUndefined();
    } finally {
      await surrenderAttempt(lease);
    }
  });

  it("runs one read per wake with the switch off, and finishes a group in flight when the switch flips", async () => {
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    const serial = await task(REQUEST, () => reads(1, 2));
    await serial.advanceMany(2);
    const generation = (await serial.load()).generation;
    for (const n of [1, 2]) {
      expect(await serial.advance()).toEqual({ state: "advance" });
      expect((await attemptRows(serial.id)).at(-1)).toMatchObject({
        actionId: expect.any(String),
        reservation: { pageReads: 1, storedBytes: 36_000, attempts: 1 },
      });
      expect(reader.sent).toHaveLength(n);
    }
    expect((await serial.load()).generation).toBe(generation + 2);

    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    const t = await task(REQUEST, () => reads(3, 4, 5));
    await t.advanceMany(2);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(3));
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    reader.releaseAll();
    expect(await running).toEqual({ state: "advance" });
    expect(await urls(t)).toEqual([url(3), url(4), url(5)]);
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("waits for a group's stored retry time on the single path after the switch is turned off, and keeps three sends", async () => {
    reader.state.answer = () => throttled();
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1) : answer));
    await t.advanceMany(2);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    // Woken early, the single path does not send before the stored due time.
    await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
      t.id,
    ]);
    const attempts = await attemptRows(t.id);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(await attemptRows(t.id)).toEqual(attempts);
    expect(await t.load()).toMatchObject({
      status: "waiting",
      message: RETRY_WAIT,
    });
    expect(reader.sent).toHaveLength(1);
    await due(t);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect((await t.load()).work.readRetries).toBe(1);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: expect.any(String),
    });
    await due(t);
    // Two captures exist, so the serial counter's second retry is not taken.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toHaveLength(3);
    expect(await states(t)).toEqual(["failed"]);
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it("clears a serial retry counter when a group finishes the batch", async () => {
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    reader.state.answer = (target, send) =>
      target === url(1) && send === 1 ? throttled() : undefined;
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2) : answer));
    await t.advanceMany(2);
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect((await t.load()).work.readRetries).toBe(1);
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    await due(t);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: null,
      reservation: { attempts: 2, pageReads: 2, storedBytes: 72_000 },
    });
    const run = await t.load();
    expect(run.work.readRetries).toBeUndefined();
    expect(run.work.next).toBe("decide");
    expect(await states(t)).toEqual(["succeeded", "succeeded"]);
  }, 30_000);

  it("clears the serial retry counter with a group's claim, so a later serial read keeps its retries when the group's save is lost", async () => {
    // The first read is throttled on every send, the second on its first two: the first of those
    // is lost with the group's worker.
    reader.state.answer = (target, send) =>
      target === url(1) || (target === url(2) && send <= 2)
        ? throttled()
        : undefined;
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2) : answer));
    await t.advanceMany(2);
    // One read at a time, the first read's two retries leave the run's counter at two.
    for (const retries of [1, 2]) {
      expect(await t.advance()).toMatchObject({ state: "sleep" });
      expect((await t.load()).work.readRetries).toBe(retries);
      await due(t);
    }
    // With the switch on, one group claims the first read's last send and the second read. Its
    // worker is lost after the first read's commit, before the group's save.
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "1");
    reader.state.hold = true;
    const lost = t.advance();
    await until(() => expect(reader.held).toHaveLength(2));
    reader.release(url(1));
    await until(async () =>
      expect(await states(t)).toEqual(["failed", "executing"]),
    );
    expect((await t.load()).work.readRetries).toBeUndefined();
    await t.restart();
    reader.state.hold = false;
    reader.releaseAll();
    expect((await lost).state).not.toBe("done");
    expect((await t.load()).work.readRetries).toBeUndefined();
    // With the switch off again, the second read's first saved send is throttled and retried, as
    // one read at a time retries a read's first send, and its second saved send succeeds.
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    expect(await t.advance()).toMatchObject({ state: "sleep" });
    expect(await states(t)).toEqual(["failed", "pending"]);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: expect.any(String),
    });
    expect((await t.load()).work.readRetries).toBe(1);
    await due(t);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(await states(t)).toEqual(["failed", "succeeded"]);
    expect((await t.load()).work).toMatchObject({ next: "decide" });
    expect((await t.load()).work.readRetries).toBeUndefined();
    expect(reader.sent).toEqual([
      url(1),
      url(1),
      url(1),
      url(2),
      url(2),
      url(2),
    ]);
  }, 30_000);

  it.each([14, 15, 16, 17, 18, 19, 20, 21, 22, 23])(
    "ends a batch whose first read is throttled once near the page limit exactly as one read at a time does, from %i pages",
    async (preset) => {
      // Ten reads against the pages left, and the first read's retry, which S sends before any
      // later read: S reads as many later pages as remain after the retry and refuses the rest.
      const outcomes = [];
      for (const parallel of ["0", "1"]) {
        vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
        vi.unstubAllGlobals();
        reader = stubReader();
        reader.state.answer = (target, send) =>
          target === url(1) && send === 1 ? throttled() : undefined;
        const t = await task(REQUEST, (i) =>
          i === 0 ? reads(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) : answer,
        );
        await t.advanceMany(2);
        await db().query(
          "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{pageReads}',$2::jsonb) WHERE id=$1",
          [t.id, String(preset)],
        );
        await settleBatch(t);
        outcomes.push(await batchOutcome(t, reader.sent));
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      // With one page left the retry no longer fits, in either mode.
      const retried = preset < 23;
      const later = retried ? Math.min(9, 22 - preset) : 0;
      const unavailable = {
        state: "failed",
        result: { error: "This action is unavailable for the current task." },
      };
      expect(outcomes[0]).toMatchObject({
        next: "decide",
        usage: { pageReads: 24 },
        actions: [
          { state: retried ? "succeeded" : "failed" },
          ...Array(later).fill(expect.objectContaining({ state: "succeeded" })),
          ...Array(9 - later).fill(unavailable),
        ],
        sent: [
          ...(retried ? [url(1), url(1)] : [url(1)]),
          ...Array.from({ length: later }, (_, n) => url(n + 2)),
        ].sort(),
      });
    },
    60_000,
  );

  it.each([14, 15, 16, 17, 18, 19, 20, 21, 22, 23])(
    "ends a batch whose first read is throttled twice in a row near the page limit exactly as one read at a time does, from %i pages",
    async (preset) => {
      // The first read is throttled on its first two sends. S sends both retries before any later
      // read, so a later read sent beside the first one must leave room for both of them.
      const outcomes = [];
      for (const parallel of ["0", "1"]) {
        vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
        vi.unstubAllGlobals();
        reader = stubReader();
        reader.state.answer = (target, send) =>
          target === url(1) && send <= 2 ? throttled() : undefined;
        const t = await task(REQUEST, (i) =>
          i === 0 ? reads(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) : answer,
        );
        await t.advanceMany(2);
        await db().query(
          "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{pageReads}',$2::jsonb) WHERE id=$1",
          [t.id, String(preset)],
        );
        await settleBatch(t);
        outcomes.push(await batchOutcome(t, reader.sent));
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      // S's outcome: a retry needs a page left after the send it follows, so the first read is
      // sent three times from 21 pages or fewer, twice from 22 and once from 23. The later reads
      // get the pages that remain, and a read whose turn comes with none left is refused.
      const sends = preset <= 21 ? 3 : preset === 22 ? 2 : 1;
      const later = Math.min(9, 24 - preset - sends);
      const unavailable = {
        state: "failed",
        result: { error: "This action is unavailable for the current task." },
      };
      expect(outcomes[0]).toMatchObject({
        next: "decide",
        usage: { pageReads: 24 },
        actions: [
          { state: sends === 3 ? "succeeded" : "failed" },
          ...Array(later).fill(expect.objectContaining({ state: "succeeded" })),
          ...Array(9 - later).fill(unavailable),
        ],
        sent: [
          ...Array(sends).fill(url(1)),
          ...Array.from({ length: later }, (_, n) => url(n + 2)),
        ].sort(),
      });
    },
    60_000,
  );

  it.each([
    // The earlier reads are throttled twice and the last one once, and the budget left is what
    // the reads and both retries of each earlier read take: the last read's retry does not fit.
    ["pageReads", 20, [2, 1]],
    ["pageReads", 17, [2, 2, 2]],
    // A first group of eight from two pages spent: seven reads throttled twice, the eighth once.
    ["pageReads", 2, [2, 2, 2, 2, 2, 2, 2, 1]],
    // At the attempt limit, where the approved retry's claim would end the run.
    ["attempts", 176, [2, 1]],
    // Neighbours where the last read's retry fits, or the earlier reads take every unit left.
    ["pageReads", 19, [2, 1]],
    ["pageReads", 21, [2, 1]],
    ["attempts", 175, [2, 1]],
  ] as const)(
    "keeps room for a later read's own retry: with %s at %i and reads throttled %j times, the batch ends as one read at a time ends it",
    async (dimension, preset, throttles) => {
      // S sends every retry of an earlier read before the next read, so it decides the last
      // throttled read's retry after all of them. A group that sent that read beside the earlier
      // ones decides its retry first, so it must keep room for it or it approves a retry S
      // refuses (F4-R1): an extra attempt refused as unavailable, or a run ended at its claim.
      const outcomes = [];
      for (const parallel of ["0", "1"]) {
        vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
        vi.unstubAllGlobals();
        reader = stubReader();
        reader.state.answer = (target, send) => {
          const n = Number(/^https:\/\/vendor(\d+)\./.exec(target)?.[1]);
          return send <= (throttles[n - 1] ?? 0) ? throttled() : undefined;
        };
        const t = await task(REQUEST, (i) =>
          i === 0 ? reads(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) : answer,
        );
        await t.advanceMany(2);
        await db().query(
          `UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{${dimension}}',$2::jsonb) WHERE id=$1`,
          [t.id, String(preset)],
        );
        await endBatch(t);
        outcomes.push(await batchOutcome(t, reader.sent, true));
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      // S's outcome for the last throttled read: each earlier read takes three sends first, then
      // the last read is read again if its retry fits, keeps its own 429 if only its first send
      // fits, and is refused as unavailable if no page is left for it.
      const last = throttles.length - 1;
      const before = preset + 3 * last;
      const limit = dimension === "pageReads" ? 24 : 180;
      const sends = before + 2 <= limit ? 2 : before + 1 <= limit ? 1 : 0;
      expect(outcomes[0]!.actions[last]).toMatchObject(
        sends === 2
          ? { state: "succeeded" }
          : sends === 1
            ? { state: "failed", result: { status: 429 } }
            : {
                state: "failed",
                result: {
                  error: "This action is unavailable for the current task.",
                },
              },
      );
      expect(outcomes[0]!.sent.filter((u) => u === url(last + 1))).toHaveLength(
        sends,
      );
    },
    60_000,
  );

  it("never sends a later read before a retrying member that is not the head, once the head is read", async () => {
    // The first and fifth reads are throttled once, the fifth for much longer.
    reader.state.answer = (target, send) =>
      send > 1
        ? undefined
        : target === url(1)
          ? throttled()
          : target === url(5)
            ? new Response(null, {
                status: 429,
                headers: { "retry-after": "60" },
              })
            : undefined;
    const t = await task(REQUEST, (i) =>
      i === 0 ? reads(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) : answer,
    );
    await t.advanceMany(2);
    // The head is the only action that can run next, so the group sleeps for its planned delay
    // at once, although the ninth and tenth reads are unsent.
    const first = await t.advance();
    expect(first).toMatchObject({ state: "sleep" });
    if (first.state === "sleep") {
      expect(first.delayMs).toBeGreaterThanOrEqual(11_000);
      expect(first.delayMs).toBeLessThan(12_000);
    }
    const actions = await getActions(t);
    expect(actions.map((a) => a.state)).toEqual([
      "pending",
      "succeeded",
      "succeeded",
      "succeeded",
      "pending",
      "succeeded",
      "succeeded",
      "succeeded",
      "pending",
      "pending",
    ]);
    expect(reader.sent).toHaveLength(8);
    // Once the head is due, it is read alone: the fifth read is not due, so the ninth and tenth
    // wait behind it, as they would behind its retry in serial execution, and the run sleeps
    // until the fifth read's stored due time.
    await dueOne(t, actions[0]!.id);
    const second = await t.advance();
    expect(second).toMatchObject({ state: "sleep" });
    if (second.state === "sleep") {
      expect(second.delayMs).toBeGreaterThan(40_000);
      expect(second.delayMs).toBeLessThanOrEqual(61_000);
    }
    expect(reader.sent.slice(8)).toEqual([url(1)]);
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: null,
      reservation: { attempts: 1, pageReads: 1, storedBytes: 36_000 },
    });
    expect(await t.load()).toMatchObject({
      status: "waiting",
      message: RETRY_WAIT,
    });
    await due(t);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent.slice(8)).toEqual([url(1), url(5), url(9), url(10)]);
    expect(await states(t)).toEqual(Array(10).fill("succeeded"));
    expect((await t.load()).work.next).toBe("decide");
  }, 30_000);

  it.each([
    ...[19, 20, 21, 22, 23].map((preset) => ["first", preset] as const),
    ...[19, 20, 21, 22, 23].map((preset) => ["second", preset] as const),
  ])(
    "approves a throttled read's retry exactly as one read at a time does, with a refused read %s, from %i pages",
    async (refused, preset) => {
      // The refused read repeats private text, so it is refused before it is sent and uses no
      // page. The second vendor's read is throttled once; S retries it before the third vendor's.
      const text =
        "The blue river delivery schedule is confidential until Friday.";
      const secret = {
        name: "read_url",
        input: { url: "https://example.org/" + encodeURIComponent(text) },
      };
      const outcomes = [];
      for (const parallel of ["0", "1"]) {
        vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
        vi.unstubAllGlobals();
        reader = stubReader();
        reader.state.answer = (target, send) =>
          target === url(2) && send === 1 ? throttled() : undefined;
        const t = await task(
          "Find the monthly price per user for each of these vendors, using my notes.",
          (i) =>
            i === 0
              ? refused === "first"
                ? [secret, ...reads(2, 3)]
                : [...reads(2), secret, ...reads(3)]
              : answer,
          { document: text },
        );
        await t.advanceMany(2);
        await db().query(
          "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{pageReads}',$2::jsonb) WHERE id=$1",
          [t.id, String(preset)],
        );
        if (parallel === "1" && refused === "first" && preset <= 21) {
          // Selection cannot know the private read will be refused, so the throttled read joins it
          // only while both reads' pages, both of the private read's possible retries and the
          // throttled read's own retry fit. From 19 pages the group is both reads, and it sleeps
          // for the throttled read's retry, the action that runs next; from 20 the refused read
          // runs alone and the throttled one is read in the next wake.
          const pair = preset === 19;
          expect(await t.advance()).toMatchObject({
            state: pair ? "sleep" : "advance",
          });
          expect(await states(t)).toEqual(["failed", "pending", "pending"]);
          expect((await attemptRows(t.id)).at(-1)).toMatchObject({
            actionId: null,
            reservation: pair
              ? { attempts: 2, pageReads: 2, storedBytes: 72_000 }
              : { attempts: 1, pageReads: 1, storedBytes: 36_000 },
          });
        }
        await settleBatch(t);
        outcomes.push(await batchOutcome(t, reader.sent));
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      // S's outcome: the retry fits while two pages are left, and the third vendor's read while
      // three are. A read whose turn comes with no page left is refused as unavailable.
      const retried = preset < 23;
      const third = preset < 22;
      const unavailable = "This action is unavailable for the current task.";
      const turn = refused === "first" ? preset : preset + (retried ? 2 : 1);
      const actions = [
        {
          state: "failed",
          result: {
            error:
              turn < 24
                ? expect.stringMatching(/private documents/)
                : unavailable,
          },
        },
        { state: retried ? "succeeded" : "failed" },
        third
          ? { state: "succeeded" }
          : { state: "failed", result: { error: unavailable } },
      ];
      expect(outcomes[0]).toMatchObject({
        next: "decide",
        usage: { pageReads: Math.min(24, preset + 3) },
        actions:
          refused === "first" ? actions : [actions[1], actions[0], actions[2]],
        sent: [
          url(2),
          ...(retried ? [url(2)] : []),
          ...(third ? [url(3)] : []),
        ],
      });
    },
    60_000,
  );

  it("approves a throttled read's retry near the storage ceiling on what its failed send stored, as one read at a time does", async () => {
    // A page read reserves 36,000 bytes. With 37,000 left, the read fits once but its reservation
    // does not fit twice: its retry fits only on the short notice its failed send actually
    // stored, which is what S decides on after the send.
    const ceiling = 16 * 1024 * 1024;
    const outcomes = [];
    for (const parallel of ["0", "1"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      vi.unstubAllGlobals();
      reader = stubReader();
      reader.state.answer = (target, send) =>
        target === url(1) && send === 1 ? throttled() : undefined;
      const t = await task(REQUEST, (i) => (i === 0 ? reads(1) : answer));
      await t.advanceMany(2);
      await db().query(
        "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{storedBytes}',$2::jsonb) WHERE id=$1",
        [t.id, String(ceiling - 37_000)],
      );
      const first = await t.advance();
      expect(first).toMatchObject({ state: "sleep" });
      expect(await states(t)).toEqual(["pending"]);
      expect((await attemptRows(t.id)).at(-1)).toMatchObject({
        actionId: parallel === "1" ? null : expect.any(String),
        reservation: { attempts: 1, pageReads: 1, storedBytes: 36_000 },
      });
      await settleBatch(t);
      outcomes.push(await batchOutcome(t, reader.sent));
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toMatchObject({
      next: "decide",
      actions: [{ state: "succeeded" }],
      pages: [`200 ${url(1)}`, `429 ${url(1)}`],
      sent: [url(1), url(1)],
    });
    expect(outcomes[0]!.usage.storedBytes).toBeLessThanOrEqual(ceiling);
  }, 30_000);

  it("approves a fetch's retry near the storage ceiling as one read at a time does when earlier failed fetches stored error bodies", async () => {
    // Two fetches with 110,000 bytes left. The first is throttled twice, its second answer with a
    // 20,001-byte error body, then answers with about 1,000 bytes; the second is throttled once,
    // with the same body. S sends the first fetch three times, then the second, and approves the
    // second's retry on the 77,062 bytes those sends and the retry take. Behind the first fetch on
    // its second send, a pair would count that fetch's third send at its whole 36,000-byte
    // reservation and refuse the second fetch's retry (F4-R2), so no pair forms before the room for
    // both of their retries is there.
    const ceiling = 16 * 1024 * 1024;
    const api = (n: number) => `https://api${n}.example.com/v1/prices`;
    const errorBody = () =>
      new Response("€".repeat(6_667), {
        status: 429,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "retry-after": "11",
        },
      });
    const outcomes = [];
    for (const parallel of ["0", "1"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      hooks.fetched = [];
      hooks.http = (target, send) =>
        target === api(1)
          ? send === 1
            ? new Response(null, {
                status: 429,
                headers: { "retry-after": "11" },
              })
            : send === 2
              ? errorBody()
              : Response.json({ price: 9, notes: "x".repeat(980) })
          : target === api(2)
            ? send === 1
              ? errorBody()
              : Response.json({ price: 9 })
            : undefined;
      const t = await task(REQUEST, (i) =>
        i === 0
          ? [1, 2].map((n) => ({ name: "http_get", input: { url: api(n) } }))
          : answer,
      );
      await t.advanceMany(2);
      await db().query(
        "UPDATE chat_runs SET usage_json=jsonb_set(usage_json,'{storedBytes}',$2::jsonb) WHERE id=$1",
        [t.id, String(ceiling - 110_000)],
      );
      await settleBatch(t);
      outcomes.push(await batchOutcome(t, hooks.fetched));
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toMatchObject({
      next: "decide",
      actions: [{ state: "succeeded" }, { state: "succeeded" }],
      sent: [api(1), api(1), api(1), api(2), api(2)],
    });
    expect(outcomes[0]!.usage.storedBytes).toBeLessThanOrEqual(ceiling);
  }, 30_000);

  it("folds a group's reads into the same replayed history as one read at a time, long pages included", async () => {
    // Each page is long enough for its result to be cut to an excerpt for the next decision.
    const long = (target: string) =>
      `${new URL(target).hostname} costs $9 per user per month. `.repeat(240);
    reader.state.answer = (target) =>
      /^https:\/\/vendor\d+\.example\.com\//.test(target)
        ? Response.json({
            code: 200,
            data: { title: "Pricing", content: long(target) },
          })
        : undefined;
    const histories: string[] = [];
    for (const parallel of ["0", "1"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2, 3) : answer));
      await t.advanceMany(2);
      const sent = reader.sent.length;
      while ((await t.load()).work.next === "act")
        expect(await t.advance()).toEqual({ state: "advance" });
      expect(reader.sent.slice(sent)).toEqual([url(1), url(2), url(3)]);
      expect(
        (await attemptRows(t.id)).filter((r) => r.operation === "read"),
      ).toHaveLength(parallel === "1" ? 1 : 3);
      const run = await t.load();
      expect(run.work.next).toBe("decide");
      histories.push(numbered(run.work.history));
    }
    expect(histories[0]).toContain(" [Excerpt]");
    expect(histories[1]).toBe(histories[0]);
  }, 30_000);

  it("folds a read retried after the batch's last read as stored, as one read at a time does, so only that last read replays differently", async () => {
    // The first page is throttled once, so the group reads the other two before its retry.
    const long = (target: string) =>
      `${new URL(target).hostname} costs $9 per user per month. `.repeat(240);
    const replays = [];
    for (const parallel of ["0", "1"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      vi.unstubAllGlobals();
      reader = stubReader();
      reader.state.answer = (target, send) =>
        target === url(1) && send === 1
          ? throttled()
          : /^https:\/\/vendor\d+\.example\.com\//.test(target)
            ? Response.json({
                code: 200,
                data: { title: "Pricing", content: long(target) },
              })
            : undefined;
      const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2, 3) : answer));
      await t.advanceMany(2);
      await settleBatch(t);
      expect(reader.sent).toEqual(
        parallel === "1"
          ? [url(1), url(2), url(3), url(1)]
          : [url(1), url(1), url(2), url(3)],
      );
      const run = await t.load();
      expect(run.work.next).toBe("decide");
      // Each read's replayed result, and the rest of the history with those results left out.
      const history = JSON.parse(numbered(run.work.history)) as {
        role: string;
        content: { type: string; output?: { value?: string } }[];
      }[];
      const parts = history
        .filter((m) => m.role === "tool")
        .flatMap((m) => m.content)
        .filter((p) => p.type === "tool-result");
      const results = parts.map((p) => p.output!.value!);
      for (const part of parts) part.output!.value = "";
      replays.push({ results, rest: JSON.stringify(history) });
    }
    const [serial, grouped] = replays;
    expect(serial!.results).toHaveLength(3);
    expect(serial!.results[0]).toContain(" [Excerpt]");
    // The retried read and the one after it replay byte for byte as S replays them.
    expect(grouped!.results.slice(0, 2)).toEqual(serial!.results.slice(0, 2));
    expect(grouped!.rest).toBe(serial!.rest);
    // S holds its last read in memory, with the source ID first. The group read it before the
    // retry, in the first wake, so it is folded as stored, with the database's key order.
    expect(serial!.results[2]).toMatch(/^\{"sourceId":"id-\d+","url":/);
    expect(grouped!.results[2]).toMatch(/^\{"url":/);
  }, 30_000);

  it("sleeps for a throttled head's planned delay at once when a later read is still unsent, as one read at a time does", async () => {
    // Three pages on one host: a group takes two of them, and the first is throttled once.
    const pages = ["pricing", "plans", "trial"].map(
      (page) => `https://vendor1.example.com/${page}`,
    );
    const outcomes = [];
    for (const parallel of ["0", "1"]) {
      vi.stubEnv("CHAT_TASK_PARALLEL_READS", parallel);
      vi.unstubAllGlobals();
      reader = stubReader();
      reader.state.answer = (target, send) =>
        target === pages[0] && send === 1 ? throttled() : undefined;
      const t = await task(REQUEST, (i) =>
        i === 0
          ? pages.map((page) => ({ name: "read_url", input: { url: page } }))
          : answer,
      );
      await t.advanceMany(2);
      const before = await attemptRows(t.id);
      const first = await t.advance();
      expect(first).toMatchObject({ state: "sleep" });
      if (first.state === "sleep") {
        expect(first.delayMs).toBeGreaterThanOrEqual(11_000);
        expect(first.delayMs).toBeLessThan(12_000);
      }
      expect(await t.load()).toMatchObject({
        status: "waiting",
        message: RETRY_WAIT,
      });
      expect(await attemptRows(t.id)).toHaveLength(before.length + 1);
      expect(reader.sent).toEqual(
        parallel === "1" ? pages.slice(0, 2) : pages.slice(0, 1),
      );
      if (parallel === "1") {
        // Once the retry is due, one wake reads it and the third page and folds the batch.
        await due(t);
        expect(await t.advance()).toEqual({ state: "advance" });
        expect(reader.sent).toEqual([...pages.slice(0, 2), pages[0], pages[2]]);
        expect(await attemptRows(t.id)).toHaveLength(before.length + 2);
      }
      await settleBatch(t);
      outcomes.push(await batchOutcome(t, reader.sent));
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toMatchObject({
      next: "decide",
      usage: { pageReads: 4 },
      actions: Array(3).fill(expect.objectContaining({ state: "succeeded" })),
    });
  }, 30_000);

  it("counts a read's serial retries from its own sends after the switch is turned off, so its backoff grows", async () => {
    // Every send is throttled with a one-second hint, so the backoff alone sets each wait.
    reader.state.answer = () =>
      new Response(null, { status: 429, headers: { "retry-after": "1" } });
    const t = await task(REQUEST, (i) => (i === 0 ? reads(1) : answer));
    await t.advanceMany(2);
    // A group of one sends it once and waits 2 s plus jitter.
    const first = await t.advance();
    expect(first).toMatchObject({ state: "sleep" });
    if (first.state === "sleep") expect(first.delayMs).toBeLessThan(3000);
    vi.stubEnv("CHAT_TASK_PARALLEL_READS", "0");
    await due(t);
    // The single path sends it again: one send came before, so it waits 2 s × 2¹ plus jitter.
    const second = await t.advance();
    expect(second).toMatchObject({ state: "sleep" });
    if (second.state === "sleep") {
      expect(second.delayMs).toBeGreaterThanOrEqual(4000);
      expect(second.delayMs).toBeLessThan(5000);
    }
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      actionId: expect.any(String),
    });
    // The run-level counter is still written as the single worker writes it.
    expect((await t.load()).work.readRetries).toBe(1);
    await due(t);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([url(1), url(1), url(1)]);
    expect(await states(t)).toEqual(["failed"]);
    expect((await t.load()).work.readRetries).toBeUndefined();
  }, 30_000);

  it("drains for rollback only after in-flight groups and unfolded batches are gone, never for an owner's pending approval", async () => {
    // A needs_input calendar run with a proposed send: the first drain query counted it.
    const owner = await taskOwner();
    const google = await syntheticCalendar(owner.userId);
    const calendar = await task(
      google.request("invite"),
      google.script("invite"),
      {
        owner,
        calendar: google.task("invite"),
      },
    );
    await calendar.advanceMany(6);
    expect(await calendar.snapshot()).toMatchObject({
      status: "needs_input",
      approvals: [{ kind: "calendar" }],
    });
    const { rows } = await db().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM chat_runs r WHERE r.id=$1 AND r.completed_at IS NULL
         AND r.work_json->>'next'='act' AND NOT EXISTS (SELECT 1 FROM chat_run_actions a
           WHERE a.run_id=r.id AND a.batch=(r.work_json->>'batch')::integer
             AND a.goal_version=r.goal_version AND a.state IN ('pending','executing'))`,
      [calendar.id],
    );
    expect(rows[0]!.n).toBe(1);
    expect(await draining(calendar.id)).toBe(0);
    vi.unstubAllGlobals();
    reader = stubReader();

    const t = await task(REQUEST, (i) => (i === 0 ? reads(1, 2) : answer));
    await t.advanceMany(2);
    expect(await draining(t.id)).toBe(0);
    crashAfterCommits(t);
    reader.state.hold = true;
    const running = t.advance();
    await until(() => expect(reader.held).toHaveLength(2));
    // A group in flight: its members are executing, so only the open attempt shows it.
    expect(await draining(t.id)).toBe(1);
    reader.releaseAll();
    expect(await running).toEqual({ state: "sleep", delayMs: 1000 });
    expect(await draining(t.id)).toBe(1);
    // Even once its attempt is retired, the unfolded batch keeps the run in the drain.
    await db().query(
      "UPDATE chat_run_attempts SET outcome='uncertain',charged=reservation,finished_at=now() WHERE run_id=$1 AND outcome IS NULL",
      [t.id],
    );
    expect(await draining(t.id)).toBe(1);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await t.load()).work.next).toBe("decide");
    expect(await draining(t.id)).toBe(0);
    expect(await draining(calendar.id)).toBe(0);
  }, 30_000);

  it("runs one stage per wake under a streamed lease: commits, a delay, then the report folds the batch", async () => {
    const page = capture();
    const seen = delegation([
      async (lease, action, options) => {
        await commitLeased(lease, {
          actionId: action.id,
          receipt: receipt(0),
          message: "Two researchers are checking 1 product",
        });
        await commitLeased(lease, {
          actionId: action.id,
          sources: [page],
          message: "Researchers have read 1 of 1 page",
        });
        await options.checkpoint?.("stage-saved");
        return {
          output: { stage: 0 },
          receipt: receipt(0),
          usage: { pageReads: 1 },
          resume: true,
          committed: [page],
          message: "Researchers have read 1 of 1 page",
        };
      },
      async () => ({
        output: { stage: 1 },
        receipt: receipt(1),
        usage: { pageReads: 0 },
        resume: true,
        delayMs: 2_500,
        message: "Researchers are waiting for a page",
      }),
      async () => ({
        output: { researchers: [] },
        receipt: receipt(2),
        usage: { pageReads: 0 },
        message: "Researchers reported on 1 product",
      }),
    ]);
    hooks.checkpoint = async (point) => {
      seen.points.push(point);
    };
    const t = await task(REQUEST, (i) =>
      i === 0 ? [{ name: "delegate_research", input: {} }] : answer,
    );
    await t.advanceMany(2);
    expect(t.tools[0]).toContain("delegate_research");
    const before = await t.load();
    expect(await t.advance()).toEqual({ state: "advance" });
    const [action] = await getActions(t);
    expect(action).toMatchObject({
      state: "pending",
      receipt: receipt(0),
      result: { stage: 0 },
    });
    expect(await readSources(t)).toEqual([
      expect.objectContaining({ id: page.id, actionId: action!.id }),
    ]);
    expect((await attemptRows(t.id)).at(-1)).toEqual({
      generation: before.generation + 1,
      actionId: action!.id,
      operation: "read",
      reservation: { pageReads: 1, storedBytes: 36_000, attempts: 1 },
      charged: {
        pageReads: 1,
        storedBytes: Buffer.byteLength(page.passage),
        attempts: 1,
        draftRevisions: 0,
      },
      outcome: "saved",
    });
    const staged = await t.load();
    expect(staged).toMatchObject({
      status: "working",
      message: "Researchers have read 1 of 1 page",
      work: { next: "act", batch: before.work.batch },
      usage: { pageReads: 1, storedBytes: Buffer.byteLength(page.passage) },
    });
    expect(seen.points).toEqual(["stage-saved"]);
    expect(seen.widths).toEqual([8]);

    const waited = await t.advance();
    expect(waited).toEqual({ state: "sleep", delayMs: 2_500 });
    expect(await t.load()).toMatchObject({
      status: "waiting",
      message: "Researchers are waiting for a page",
    });
    expect((await getActions(t))[0]).toMatchObject({
      state: "pending",
      receipt: receipt(1),
    });

    await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [
      t.id,
    ]);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await getActions(t))[0]).toMatchObject({
      state: "succeeded",
      result: { researchers: [] },
      receipt: receipt(2),
    });
    const folded = await t.load();
    expect(folded.work.next).toBe("decide");
    expect(folded.usage.pageReads).toBe(1);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(t.prompts[1]).toContain("researchers");
    expect(reader.sent).toEqual([]);
  });

  it("surrenders a stage whose capability throws a RunError instead of finishing it as failed", async () => {
    delegation([
      async () => {
        throw new RunError("stale");
      },
      async () => ({
        output: { researchers: [] },
        receipt: receipt(1),
        usage: { pageReads: 0 },
        message: "Researchers reported on 1 product",
      }),
    ]);
    const t = await task(REQUEST, (i) =>
      i === 0 ? [{ name: "delegate_research", input: {} }] : answer,
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "sleep", delayMs: 1000 });
    expect((await getActions(t))[0]).toMatchObject({
      state: "pending",
      result: null,
    });
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      outcome: "uncertain",
    });
    expect(await t.advance()).toEqual({ state: "advance" });
    expect((await getActions(t))[0]).toMatchObject({ state: "succeeded" });
  });

  it("resolves the owner's providers for a delegation's wake when the worker gets no services, and only then", async () => {
    const seen = delegation([
      async () => ({
        output: { researchers: [] },
        receipt: receipt(0),
        usage: { pageReads: 0 },
        message: "Researchers reported on 1 product",
      }),
    ]);
    const t = await task(REQUEST, (i) =>
      i === 0
        ? [...reads(1), { name: "delegate_research", input: {} }]
        : answer,
    );
    await t.advanceMany(2);
    expect(hooks.providers).toBeDefined();
    hooks.bare = true;
    // The read wake calls no model, so it resolves nothing.
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(reader.sent).toEqual([url(1)]);
    expect(hooks.resolved).toBe(0);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(hooks.resolved).toBe(1);
    expect(seen.providers).toHaveLength(1);
    expect(seen.providers[0]).toBe(hooks.providers);
    expect((await t.load()).work.next).toBe("decide");
  });

  it("runs a capability whose plan declines as an ordinary action: one attempt, no stream, finished at once", async () => {
    const leases: Lease[] = [];
    delegation(
      [
        async (lease) => {
          leases.push(lease);
          return {
            output: { error: "This delegation is not available." },
            failed: true,
            message: "This delegation is not available.",
          };
        },
      ],
      false,
    );
    const t = await task(REQUEST, (i) =>
      i === 0 ? [{ name: "delegate_research", input: {} }] : answer,
    );
    await t.advanceMany(2);
    expect(await t.advance()).toEqual({ state: "advance" });
    expect(leases[0]!.streamed).toBeUndefined();
    expect((await attemptRows(t.id)).at(-1)).toMatchObject({
      operation: "read",
      actionId: leases[0]!.actionId,
      reservation: { attempts: 1 },
      outcome: "failed",
    });
    expect((await getActions(t))[0]).toMatchObject({
      state: "failed",
      result: { error: "This delegation is not available." },
    });
    expect((await t.load()).work.next).toBe("decide");
  });
});
