import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { afterwards, resetRoute, signIn, useModel as scriptModel } from "./test-route";
import {
  loseHost,
  resetWorkflow,
  runWorkflow,
  startedFor,
  workflowMocks,
} from "./test-background";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("./limits", async (original) => {
  const limits = await original<typeof import("./limits")>();
  return {
    ...limits,
    EVENT_FLUSH_MS: 20,
    TURN_LEASE: { ...limits.TURN_LEASE, watchMs: 50 },
    TURN_FOLLOW: { ...limits.TURN_FOLLOW, pollMs: 50 },
  };
});
import { z } from "zod";
import { POST } from "@/app/api/chat/route";
import { GET } from "@/app/api/chat/runs/[id]/events/route";
import { POST as command } from "@/app/api/chat/runs/[id]/commands/route";
import type { TurnFollowLine } from "../chat-turn-events";
import { DAILY_WORKFLOW_UNITS } from "../chat-runs/workflow-allowance";
import { admissionLimits } from "../inference-policy";
import { getChatThreadByIdForUser, listChatThreadsByUserId } from "../server-db";
import { DEFERRED_RESULT, TOO_LONG_ERROR, type DeferrableTool } from "./deferred";
import {
  dispatchTurn,
  nextTurnWake,
  recoverTurns,
  releaseFencedTurns,
  turnStartOptions,
} from "./dispatch";
import { advanceTurn, segmentClock } from "./host-background";
import { BACKGROUND_HOST, INLINE_HOST, MAX_DEFERRED_MS, TURN_FOLLOW, TURN_LIMITS } from "./limits";
import { loadLiveTurn } from "./store";
import {
  accountState,
  chatRequest,
  commandRequest,
  eventsOf,
  promptText,
  readLines,
  runOf,
  turnOwner,
  turnRowOf,
  type Reply,
} from "./test-host";
import { seedTurn } from "./test-turns";
import type { TurnOwner } from "./types";

// Turns that go on in the background, on the real hosts, engine and database. Only the model and the
// Workflow service are scripted; tests/workflows/turn-handoff.test.ts runs the compiled ones.

const deferrable = vi.hoisted(() => ({ tools: [] as DeferrableTool[] }));
vi.mock("@/lib/turn-tools/deferrable", () => ({ deferrableTools: () => deferrable.tools }));

const plan = (text: string) => ({
  name: "update_plan",
  input: { items: [{ text, status: "in_progress" }] },
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (id: string, type: string) => command(commandRequest({ type }), params(id));
const never = new Promise<never>(() => {});
/** Only the application's clock moves; leases and waits are on the database's. */
const skipAhead = (ms: number) =>
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
const messagesOf = async (owner: TurnOwner) =>
  (await getChatThreadByIdForUser(owner.userId, owner.threadId))!.messages;
const account = (owner: TurnOwner) =>
  accountState(admissionLimits(owner.userId).principal);
const day = "date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'";
const useUnits = (n: number) =>
  db().query(
    `INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES ('workflow',${day},$1)
     ON CONFLICT (bucket,window_start) DO UPDATE SET requests=$1`,
    [n],
  );

database("a unified turn in the background", { timeout: 20_000 }, () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  const release: (() => void)[] = [];
  const held = () => new Promise<void>((resolve) => release.push(resolve));
  async function owner() {
    const created = await turnOwner();
    owners.push(created);
    signIn(created.userId);
    return created;
  }
  /** A chat of its own for the same account. */
  async function anotherChat({ userId }: TurnOwner): Promise<TurnOwner> {
    const threadId = randomUUID();
    await db().query("INSERT INTO chat_threads(id,user_id,title) VALUES ($1,$2,'New chat')", [threadId, userId]);
    return { userId, threadId };
  }
  /** Sends a question whose request runs out of time after its first step. */
  async function handedOver(o: TurnOwner, rest: Reply[]) {
    const model = scriptModel((_call, index) => {
      if (index === 0) skipAhead(INLINE_HOST.softMs);
      return index ? rest[index - 1]! : { text: "First note.", calls: [plan("One")] };
    });
    const lines = await readLines(await POST(chatRequest(o, "Long work"))).all();
    vi.useRealTimers();
    return { model, lines, id: runOf(lines).id };
  }
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    resetRoute();
    resetWorkflow();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.useRealTimers();
    release.splice(0).forEach((go) => go());
    const left = owners.splice(0);
    for (const { userId } of left)
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
    await afterwards();
    for (const { userId } of left)
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [admissionLimits(userId).principal]);
    await db().query("DELETE FROM chat_request_budgets WHERE bucket='workflow'");
    deferrable.tools = [];
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("CHAT_TASK_ALARM_URL", "");
    vi.restoreAllMocks();
  });

  it("sets its alarm while the request still works, not once the response has ended", async () => {
    vi.stubEnv("CHAT_TASK_ALARM_URL", "https://alarm.example");
    vi.stubEnv("CHAT_TASK_ALARM_SECRET", "a".repeat(40));
    const real = globalThis.fetch;
    const alarms: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).startsWith("https://alarm.example/")) return real(input, init);
      alarms.push(String(input));
      return new Response(null, { status: 204 });
    });
    const o = await owner();
    scriptModel(() => ({ text: "Still working", hold: held() }));
    const reader = readLines(await POST(chatRequest(o, "Long work")));
    const { id } = runOf([await reader.until((line) => line.type === "turn")]);
    await reader.until((line) => line.type === "delta");
    // What the route handed to after() has not run, as on the server while a response is open.
    expect(alarms).toEqual([`https://alarm.example/runs/${id}`]);
    release.splice(0).forEach((go) => go());
    await reader.all();

    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    const other = await anotherChat(o);
    const { id: parked } = await handedOver(other, [{ text: "Going on", hold: held() }]);
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "1");
    alarms.length = 0;
    const again = readLines(await send(parked, "continue_inline"));
    await again.until((line) => line.type === "delta");
    expect(alarms).toEqual([`https://alarm.example/runs/${parked}`]);
    release.splice(0).forEach((go) => go());
    await again.all();
  });

  it("goes on by itself when its request runs out of time, with one charge and no click", async () => {
    const o = await owner();
    const { model, lines, id } = await handedOver(o, [
      { text: "Second note.", calls: [plan("Two")] },
      { text: "All done." },
    ]);
    expect(lines.at(-1)).toMatchObject({ type: "handoff", status: "working" });
    expect(workflowMocks.start).toHaveBeenCalledTimes(1);
    const [, args, options] = workflowMocks.start.mock.calls[0]!;
    const [worker] = startedFor(id);
    // Nothing but opaque ids reaches the Workflow service, which also deletes them at the end.
    expect(args).toEqual([{ id, dispatchKey: worker!.dispatchKey }]);
    expect(options).toEqual(turnStartOptions(`signloop-chat-turn:v1:${id}:${worker!.dispatchKey}`));
    expect(await turnRowOf(id)).toMatchObject({
      status: "working", host: "background", workflow_id: worker!.workflowId, wait_reason: null,
    });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    // A reader sees it working, and the chat asks nothing of its owner.
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "working", commentary: [{ text: "First note." }] });
    expect((await listChatThreadsByUserId(o.userId)).data[0]).toMatchObject({ activity: "working" });

    expect(await runWorkflow(worker!)).toEqual(["done"]);
    expect((await messagesOf(o))[1]).toMatchObject({
      content: "All done.",
      turn: { status: "completed", commentary: [{ text: "First note." }, { text: "Second note." }] },
    });
    expect(await messagesOf(o)).toHaveLength(2);
    expect(model.doStreamCalls).toHaveLength(3);
    expect(model.doStreamCalls[1]!.prompt[0]).toEqual(model.doStreamCalls[0]!.prompt[0]);
    expect(model.doStreamCalls[1]!.tools).toEqual(model.doStreamCalls[0]!.tools);
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect((await turnRowOf(id)).segment).toBe(2);
    const { rows } = await db().query("SELECT background FROM chat_admissions WHERE token=$1", [randomUUID()]);
    expect(rows).toEqual([]);
  });

  it("runs one segment per step and keeps its slot between them, whoever waits", async () => {
    const o = await owner();
    const { id } = await handedOver(o, []);
    const model = scriptModel((_call, index) => {
      if (index === 0) skipAhead(BACKGROUND_HOST.functionMs - BACKGROUND_HOST.softReserveMs);
      return index ? { text: "Done in two." } : { calls: [plan("Two")] };
    });
    const [worker] = startedFor(id);
    expect(await advanceTurn(worker!, true)).toEqual({ state: "advance" });
    vi.useRealTimers();
    expect(await account(o)).toEqual({ charged: 1, slots: 1 });
    // The next step is this run's: nothing else may start one yet.
    expect(await dispatchTurn(id)).toBe(false);
    expect(await advanceTurn(worker!, false)).toEqual({ state: "done" });
    expect(model.doStreamCalls).toHaveLength(2);
    expect((await turnRowOf(id)).segment).toBe(3);
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect((await eventsOf(id)).filter(({ kind }) => kind === "host").map(({ body }) => body.host)).toEqual([
      "background", "background",
    ]);
  });

  it("does not count the time between two hosts as work", async () => {
    const o = await owner();
    const { id } = await handedOver(o, [{ text: "Done." }]);
    const [worker] = startedFor(id);
    await db().query(
      "UPDATE chat_runs SET lease_until=lease_until-interval '50 minutes', deadline_at=deadline_at-interval '50 minutes' WHERE id=$1",
      [id],
    );
    expect((await loadLiveTurn(o.userId, id))!.activeMs).toBeLessThan(60_000);
    await runWorkflow(worker!);
    expect((await messagesOf(o))[1]!.turn!.workedMs).toBeLessThan(60_000);
  });

  it("hands over at the next step once its reader has gone, not while someone reads", async () => {
    const o = await owner();
    const gate = held();
    const model = scriptModel((_call, index) =>
      index === 0 ? { calls: [plan("One")], hold: gate } : { text: "Finished alone." },
    );
    const reader = readLines(await POST(chatRequest(o, "Leave me")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    await reader.cancel();
    skipAhead(INLINE_HOST.detachedMs);
    release.splice(0).forEach((go) => go());
    await afterwards();
    vi.useRealTimers();
    expect(model.doStreamCalls).toHaveLength(1);
    await runWorkflow(startedFor(id)[0]!);
    expect((await messagesOf(o))[1]).toMatchObject({ content: "Finished alone." });

    const read = await anotherChat(o);
    scriptModel((_call, index) => {
      if (index === 0) skipAhead(INLINE_HOST.detachedMs);
      return index ? { text: "Read to the end." } : { calls: [plan("One")] };
    });
    const lines = await readLines(await POST(chatRequest(read, "I stay"))).all();
    expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
  });

  it("recovers from a lost request: only the lost step runs again, and none of its text stays", async () => {
    const o = await owner();
    const model = scriptModel((_call, index) =>
      index === 0
        ? { text: "First note.", calls: [plan("Kept")] }
        : index === 1
          ? { text: "Doomed words", hold: never }
          : { text: "The real answer." },
    );
    const reader = readLines(await POST(chatRequest(o, "Survive this")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    await vi.waitFor(async () => expect(JSON.stringify(await eventsOf(id))).toContain("Doomed words"));
    expect(await dispatchTurn(id)).toBe(false);
    await loseHost(id);
    // It goes on by itself, so nobody is asked to press Continue, and an old page's changes nothing.
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "working" });
    expect(await (await send(id, "continue_inline")).json()).toMatchObject({ ok: true, status: "working" });
    expect(await dispatchTurn(id)).toBe(true);
    await runWorkflow(startedFor(id)[0]!);
    await reader.all();
    expect((await messagesOf(o)).at(-1)).toMatchObject({
      content: "The real answer.",
      turn: { status: "completed", commentary: [{ text: "First note." }] },
    });
    expect(model.doStreamCalls).toHaveLength(3);
    const { usage } = (await turnRowOf(id)).work_json as unknown as { usage: { modelCalls: number } };
    expect(usage.modelCalls).toBe(3);
    expect((await account(o)).charged).toBe(1);
    expect((await eventsOf(id)).filter(({ kind }) => kind === "rewind")).toHaveLength(1);
  });

  it("starts one host when many find the turn due, and a late duplicate changes nothing", async () => {
    const o = await owner();
    const { id, model } = await handedOver(o, [{ text: "Once." }]);
    const [first] = startedFor(id);
    // That start is lost: its run never takes the turn.
    await loseHost(id);
    const found = await Promise.all([...Array(4)].map(() => dispatchTurn(id)));
    expect(found.filter(Boolean)).toHaveLength(1);
    const [, second] = startedFor(id);
    expect(startedFor(id)).toHaveLength(2);
    expect(second!.dispatchKey).not.toBe(first!.dispatchKey);
    // The first run turns up after all, before and after the second.
    expect(await runWorkflow(first!)).toEqual(["done"]);
    const [one, two] = await Promise.all([advanceTurn(second!, true), advanceTurn(second!, true)]);
    expect([one.state, two.state].sort()).toEqual(expect.arrayContaining(["done"]));
    expect(await runWorkflow(first!)).toEqual(["done"]);
    expect(await runWorkflow(second!)).toEqual(["done"]);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(await messagesOf(o)).toHaveLength(2);
    expect((await eventsOf(id)).filter(({ kind }) => kind === "done")).toHaveLength(1);
  });

  it("finds a run that was admitted although its start seemed to fail", async () => {
    const o = await owner();
    workflowMocks.start.mockRejectedValueOnce(new Error("private start detail"));
    const { id } = await handedOver(o, [{ text: "Found." }]);
    const { dispatch_key: dispatchKey } = await turnRowOf(id);
    // Nothing tries again while the first start may still come through.
    expect(await dispatchTurn(id)).toBe(false);
    await db().query("UPDATE chat_runs SET delivery_until=clock_timestamp(),recover_at=clock_timestamp() WHERE id=$1", [id]);
    expect(await dispatchTurn(id)).toBe(true);
    expect(startedFor(id)).toEqual([expect.objectContaining({ dispatchKey })]);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private");
    await runWorkflow(startedFor(id)[0]!);
    expect((await messagesOf(o))[1]).toMatchObject({ content: "Found." });
  });

  it("is not taken by a draining or fenced deployment, and an allowed one goes on", async () => {
    const o = await owner();
    const { id } = await handedOver(o, [{ text: "Moved." }]);
    const [old] = startedFor(id);
    try {
      await db().query("SELECT set_chat_task_controls(p_drain => 'local')");
      expect(await advanceTurn(old!, false)).toEqual({ state: "done" });
      await loseHost(id);
      expect(await dispatchTurn(id)).toBe(false);
      expect(await turnRowOf(id)).toMatchObject({ status: "working", dispatch_key: old!.dispatchKey });
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_next");
      expect(await dispatchTurn(id)).toBe(true);
      expect(await runWorkflow(startedFor(id)[1]!)).toEqual(["done"]);
    } finally {
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", undefined);
      await db().query("SELECT set_chat_task_controls(p_restore => 'local')");
    }
    expect((await messagesOf(o))[1]).toMatchObject({ content: "Moved." });
  });

  it("makes a fenced request's turn due at once instead of when its lease would have run out", async () => {
    const o = await owner();
    scriptModel(() => ({ text: "Working on it", hold: never }));
    const reader = readLines(await POST(chatRequest(o, "Fence me")));
    const id = runOf([await reader.until((line) => line.type === "turn")]).id;
    const dueIn = async () =>
      (await db().query<{ s: number }>("SELECT extract(epoch FROM recover_at-clock_timestamp())::float8 AS s FROM chat_runs WHERE id=$1", [id])).rows[0]!.s;
    await releaseFencedTurns();
    expect(await dueIn()).toBeGreaterThan(100);
    try {
      await db().query("SELECT set_chat_task_controls(p_fence => 'local')");
      await db().query("SELECT release_chat_task_workers()");
      await releaseFencedTurns();
      expect(await dueIn()).toBeLessThanOrEqual(0);
    } finally {
      await db().query("SELECT set_chat_task_controls(p_restore => 'local')");
    }
    await reader.all();
  });

  it("waits for tomorrow when the daily allowance is 0, then finishes with nobody there and one charge", async () => {
    const o = await owner();
    vi.stubEnv("VERCEL", "1");
    await useUnits(DAILY_WORKFLOW_UNITS);
    const { id, lines } = await handedOver(o, [{ text: "The next day." }]);
    expect(lines.at(-1)).toMatchObject({ type: "handoff" });
    expect(workflowMocks.start).not.toHaveBeenCalled();
    const live = (await loadLiveTurn(o.userId, id))!;
    expect(live).toMatchObject({ status: "waiting", waitReason: "allowance" });
    const midnight = new Date();
    midnight.setUTCHours(24, 0, 0, 0);
    expect(Date.parse(live.resumeAt!) - midnight.getTime()).toBeGreaterThanOrEqual(0);
    expect(Date.parse(live.resumeAt!) - midnight.getTime()).toBeLessThanOrEqual(15 * 60_000);
    expect((await eventsOf(id)).at(-1)!.body).toMatchObject({ reason: "allowance", resumeAt: live.resumeAt });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect((await nextTurnWake(id))!.getTime()).toBe(Date.parse(live.resumeAt!));
    // Neither a reader nor a sweep starts it early, and its owner's Continue is not needed.
    expect(await dispatchTurn(id)).toBe(false);
    await recoverTurns();
    expect(startedFor(id)).toEqual([]);

    // The next day, in the hourly sweep.
    await db().query("DELETE FROM chat_request_budgets WHERE bucket='workflow'");
    await db().query("UPDATE chat_runs SET next_wake_at=clock_timestamp(),recover_at=clock_timestamp() WHERE id=$1", [id]);
    expect((await recoverTurns()).started).toBeGreaterThanOrEqual(1);
    await runWorkflow(startedFor(id)[0]!);
    expect((await messagesOf(o))[1]).toMatchObject({ content: "The next day.", turn: { status: "completed" } });
    expect((await account(o)).charged).toBe(1);
    // One unit for the start and one for the step.
    const { rows } = await db().query("SELECT requests FROM chat_request_budgets WHERE bucket='workflow'");
    expect(rows).toEqual([{ requests: 2 }]);
  });

  it("answers a sweep by its deadline while a start hangs, and the turn still goes on", async () => {
    const o = await owner();
    const { id } = await handedOver(o, [{ text: "Finished later." }]);
    await loseHost(id);
    const start = workflowMocks.start.getMockImplementation()!;
    const stalled = held();
    workflowMocks.start.mockImplementation(async (...args: unknown[]) => {
      await stalled;
      return start(...args);
    });
    const begun = Date.now();
    const counts = await recoverTurns({ maxRuns: 32, claimMs: 20_000, returnMs: 500 });
    expect(Date.now() - begun).toBeLessThan(3_000);
    expect(counts).toMatchObject({ started: 0, failed: true });
    expect(counts.claimed).toBeGreaterThanOrEqual(1);
    const before = startedFor(id).length;
    release.splice(0).forEach((go) => go());
    await vi.waitFor(() => expect(startedFor(id)).toHaveLength(before + 1));
    // What was already answered does not change afterwards.
    expect(counts.started).toBe(0);
    await runWorkflow(startedFor(id).at(-1)!);
    expect((await messagesOf(o)).at(-1)).toMatchObject({ content: "Finished later." });
    expect((await account(o)).charged).toBe(1);
  });

  it("waits between two steps when the allowance ends there, and can still be stopped", async () => {
    const o = await owner();
    vi.stubEnv("VERCEL", "1");
    await useUnits(DAILY_WORKFLOW_UNITS - 1);
    const { id } = await handedOver(o, []);
    expect(await runWorkflow(startedFor(id)[0]!)).toEqual(["done"]);
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "waiting", waitReason: "allowance" });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
    expect(await (await send(id, "stop")).json()).toMatchObject({ status: "cancelled" });
  });

  it("answers a new question while two turns work in the background, then waits for a slot of its own", async () => {
    const first = await owner();
    const second = await anotherChat(first);
    const third = await anotherChat(first);
    const a = await handedOver(first, []);
    const b = await handedOver(second, []);
    const gates = [held(), held()];
    let calls = 0;
    scriptModel(() => ({ text: "Background answer.", hold: gates[calls++] }));
    const working = [a, b].map(({ id }) => runWorkflow(startedFor(id)[0]!));
    await vi.waitFor(async () => expect((await account(first)).slots).toBe(2));
    await vi.waitFor(() => expect(calls).toBe(2));

    const c = await handedOver(third, [{ text: "Third answer." }]);
    // It was answered at once, up to the end of its request.
    expect(c.lines.some((line) => line.type === "delta" && line.text.includes("First"))).toBe(true);
    expect(startedFor(c.id)).toEqual([]);
    expect(await loadLiveTurn(third.userId, c.id)).toMatchObject({ status: "waiting", waitReason: "capacity" });
    expect((await listChatThreadsByUserId(first.userId)).data.map(({ activity }) => activity)).toEqual([
      "working", "working", "working",
    ]);
    // The first to finish makes room, and says so to the one that waits.
    release.shift()!();
    // Either turn may have reached the model first, and so holds the gate just opened.
    await Promise.race(working);
    expect(startedFor(c.id)).toHaveLength(1);
    await runWorkflow(startedFor(c.id)[0]!);
    expect((await messagesOf(third))[1]).toMatchObject({ content: "Third answer." });
    release.splice(0).forEach((go) => go());
    await Promise.all(working);
    expect(await account(first)).toEqual({ charged: 3, slots: 0 });
  });

  it("withdraws a call that was put off when its owner writes before it runs", async () => {
    const o = await owner();
    const run = vi.fn(async () => ({ ok: true }));
    deferrable.tools = [
      { name: "slow_job", description: "Takes long.", inputSchema: z.object({}), needsMs: () => 200_000, run },
    ];
    const model = scriptModel((_call, index) => {
      if (index === 0) skipAhead(100_000);
      return index ? { text: "Stopped that." } : { calls: [{ name: "slow_job", input: {} }] };
    });
    const id = runOf(await readLines(await POST(chatRequest(o, "Slow job"))).all()).id;
    vi.useRealTimers();
    await command(commandRequest({ type: "steer", text: "Never mind the job" }), params(id));
    await runWorkflow(startedFor(id)[0]!);
    expect(run).not.toHaveBeenCalled();
    expect(promptText(model.doStreamCalls[1]!)).toContain("Never mind the job");
    expect(promptText(model.doStreamCalls[1]!)).toContain("the user added a message before it could be");
    expect((await messagesOf(o))[1]).toMatchObject({ content: "Stopped that." });
  });

  it("runs a call that needs longer than the request has left in the background, before the model goes on", async () => {
    const o = await owner();
    const ran: { left: number; calls: number }[] = [];
    let modelCalls = 0;
    deferrable.tools = [
      {
        name: "slow_job",
        description: "Takes long.",
        inputSchema: z.object({ n: z.number() }),
        needsMs: () => 200_000,
        run: async (input, { deadlineAt }) => {
          ran.push({ left: deadlineAt - Date.now(), calls: modelCalls });
          return { doubled: (input as { n: number }).n * 2 };
        },
      },
    ];
    const model = scriptModel((_call, index) => {
      modelCalls += 1;
      if (index === 0) skipAhead(100_000);
      return index ? { text: "It is 42." } : { calls: [{ name: "slow_job", input: { n: 21 } }] };
    });
    const lines = await readLines(await POST(chatRequest(o, "Slow job"))).all();
    vi.useRealTimers();
    const id = runOf(lines).id;
    expect(ran).toEqual([]);
    expect(lines.at(-1)).toMatchObject({ type: "handoff" });
    // It is still running for whoever looks, and what is saved says what to run.
    expect((await loadLiveTurn(o.userId, id))!.toolActivity).toMatchObject([{ tool: "slow_job", status: "running" }]);
    const saved = (await turnRowOf(id)).work_json as unknown as { checkpoint: { deferred: object[] } };
    expect(saved.checkpoint.deferred).toMatchObject([{ tool: "slow_job", input: { n: 21 } }]);

    await runWorkflow(startedFor(id)[0]!);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.calls).toBe(1);
    expect(ran[0]!.left).toBeGreaterThan(200_000);
    expect(model.doStreamCalls).toHaveLength(2);
    const seen = promptText(model.doStreamCalls[1]!);
    expect(seen).toContain('"doubled":42');
    expect(seen).not.toContain(Object.keys(DEFERRED_RESULT)[0]!);
    expect((await messagesOf(o))[1]).toMatchObject({
      content: "It is 42.",
      toolActivity: [{ tool: "slow_job", status: "complete" }],
    });
  });

  it("gives each of two long calls its own host, and refuses one that no host has room for", async () => {
    const o = await owner();
    const ran: number[] = [];
    deferrable.tools = [
      {
        name: "slow_job",
        description: "Takes long.",
        inputSchema: z.object({ ms: z.number() }),
        needsMs: (input) => (input as { ms: number }).ms,
        run: async (input) => {
          ran.push((input as { ms: number }).ms);
          skipAhead(150_000);
          return { ok: true };
        },
      },
    ];
    const model = scriptModel((_call, index) => {
      if (index === 0) skipAhead(100_000);
      return index
        ? { text: "Both ran." }
        : { calls: [200_000, 200_001, MAX_DEFERRED_MS + 1].map((ms) => ({ name: "slow_job", input: { ms } })) };
    });
    const id = runOf(await readLines(await POST(chatRequest(o, "Two jobs"))).all()).id;
    vi.useRealTimers();
    expect(await runWorkflow(startedFor(id)[0]!)).toEqual(["done"]);
    vi.useRealTimers();
    expect(ran).toEqual([200_000]);
    expect(startedFor(id)).toHaveLength(2);
    expect(await runWorkflow(startedFor(id)[1]!)).toEqual(["done"]);
    expect(ran).toEqual([200_000, 200_001]);
    expect(model.doStreamCalls).toHaveLength(2);
    expect(promptText(model.doStreamCalls[1]!)).toContain(TOO_LONG_ERROR);
  });

  it("starts a host for a reader of a lost turn, once per delivery window", async () => {
    const o = await owner();
    const { id } = await handedOver(o, [{ text: "Seen to the end." }]);
    // The handover's own start is lost, and nothing else looks: no alarm, no sweep.
    workflowMocks.start.mockClear();
    await loseHost(id);
    workflowMocks.start.mockRejectedValue(new Error("down"));
    const live = (await loadLiveTurn(o.userId, id))!;
    const follow = async () =>
      readLines(await GET(new Request(`http://localhost/api/chat/runs/${id}/events?after=${live.lastSeq}`), params(id)));
    const readers = [await follow(), await follow()];
    await new Promise((resolve) => setTimeout(resolve, TURN_FOLLOW.pollMs * 4));
    // Two readers, several looks each, one start.
    expect(workflowMocks.start).toHaveBeenCalledTimes(1);
    resetWorkflow();
    await loseHost(id);
    await vi.waitFor(() => expect(startedFor(id)).toHaveLength(1), 5_000);
    await runWorkflow(startedFor(id)[0]!);
    for (const reader of readers) {
      const lines = (await reader.all()) as unknown as TurnFollowLine[];
      expect(lines.at(-1)).toMatchObject({ type: "done", status: "completed" });
      expect(lines.map(({ type }) => type)).not.toContain("interrupted");
    }
  });

  it("ends a turn that loses its host at the same step again and again, with what it has", async () => {
    const o = await owner();
    const { id } = await handedOver(o, []);
    scriptModel(() => ({ text: "Never saved", hold: never }));
    for (let attempt = 0; attempt < TURN_LIMITS.faults; attempt++) {
      const worker = startedFor(id).at(-1)!;
      const step = advanceTurn(worker, true);
      await vi.waitFor(async () => expect((await turnRowOf(id)).segment).toBe(2 + attempt));
      await loseHost(id);
      expect(await step).toEqual({ state: "done" });
      expect(await dispatchTurn(id)).toBe(true);
    }
    expect(await runWorkflow(startedFor(id).at(-1)!)).toEqual(["done"]);
    expect((await messagesOf(o))[1]).toMatchObject({ interrupted: "error", turn: { status: "partial" } });
    expect(await account(o)).toEqual({ charged: 1, slots: 0 });
  });

  it("leaves a turn that waits for its owner to its owner", async () => {
    const o = await owner();
    const until = new Date(Date.now() + 60 * 60_000);
    const { id } = await seedTurn(db(), o.threadId, "needs_input", {
      host: "background", recover_at: new Date(0), next_wake_at: until,
    });
    expect(await dispatchTurn(id)).toBe(false);
    await recoverTurns();
    expect(startedFor(id)).toEqual([]);
    expect(await turnRowOf(id)).toMatchObject({ status: "needs_input" });
    // The alarm comes back when the owner has had long enough.
    expect(await nextTurnWake(id)).toEqual(until);
  });

  it("leaves everything to Continue once background work is turned off", async () => {
    const o = await owner();
    const { id } = await handedOver(o, []);
    vi.stubEnv("CHAT_TASK_TURN_HANDOFF", "0");
    await loseHost(id);
    await recoverTurns();
    expect(startedFor(id)).toHaveLength(1);
    expect(await loadLiveTurn(o.userId, id)).toMatchObject({ status: "waiting", waitReason: "handoff_off" });
    scriptModel(() => ({ text: "Continued." }));
    expect((await readLines(await send(id, "continue_inline")).all()).at(-1)).toMatchObject({ status: "completed" });
    // The old Workflow run, late, finds nothing.
    expect(await runWorkflow(startedFor(id)[0]!)).toEqual(["done"]);
    expect(await messagesOf(o)).toHaveLength(2);
    // A turn that never was in the background is not touched at all.
    const other = await anotherChat(o);
    scriptModel(() => ({ text: "Half", hold: never }));
    const reader = readLines(await POST(chatRequest(other, "Lost")));
    const lost = runOf([await reader.until((line) => line.type === "turn")]).id;
    await loseHost(lost);
    await recoverTurns();
    expect(await loadLiveTurn(o.userId, lost)).toMatchObject({ status: "waiting", waitReason: "interrupted" });
    await reader.all();
  });

  it("keeps a finished turn's log for an hour, then the sweep deletes it", async () => {
    const o = await owner();
    scriptModel(() => ({ text: "Short." }));
    const id = runOf(await readLines(await POST(chatRequest(o, "Quick"))).all()).id;
    await afterwards();
    const { rows } = await db().query<{ at: Date }>("SELECT completed_at AS at FROM chat_runs WHERE id=$1", [id]);
    expect((await nextTurnWake(id))!.getTime() - rows[0]!.at.getTime()).toBe(3_600_000);
    await recoverTurns();
    expect((await eventsOf(id)).length).toBeGreaterThan(0);
    await db().query("UPDATE chat_runs SET completed_at=completed_at-interval '1 hour' WHERE id=$1", [id]);
    expect((await recoverTurns()).pruned).toBeGreaterThanOrEqual(1);
    expect(await eventsOf(id)).toEqual([]);
    expect(await nextTurnWake(id)).toBeNull();
    expect(await messagesOf(o)).toHaveLength(2);
  });

  it("counts a background host's time from the end of its function, which a step may share", () => {
    const now = Date.now();
    expect(segmentClock(now, undefined)).toEqual({ softAt: now + 200_000, hardAt: now + 270_000 });
    expect(segmentClock(now, new Date(now + 180_000))).toEqual({ softAt: now + 80_000, hardAt: now + 150_000 });
  });
});
