import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { deleteChatThreadForUser } from "../server-db";
import { admissionLimits } from "../inference-policy";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
  type Owner,
} from "./store";
import {
  claimOperation,
  commitLeased,
  deferCapacity,
  isAttemptCurrent,
  MAX_PARALLEL_READS,
  saveStep,
  surrenderAttempt,
  type GroupMember,
  type LeasedCommit,
  type Operation,
  type StepResult,
} from "./operations";
import { submitCommand } from "./commands";
import { DAILY_OPERATIONS } from "./admission";
import { getActions, readSources, type NewCapture } from "./artifacts";
import type { TaskUsage } from "./budget";
import type { Lease, Proposal, RunAction, RunInput } from "./types";

// Read groups and delegation stages at the operations level: one claim, mid-lease commits
// through commitLeased, and one settling save, with every fence the single worker has.

const input: RunInput = {
  text: "Compare these vendors",
  files: [],
  budgetMinutes: 30,
};
async function begin(owner?: Owner) {
  owner ??= await taskOwner();
  const result = await acceptRun(owner, randomUUID(), input);
  if (!("id" in result)) throw Error("unexpected replay");
  const dispatch = (await claimDispatches(result.id))[0]!;
  const worker = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(worker)).toBe(true);
  const read = async () => {
    const run = await loadWorkerRun(worker);
    if (!run) throw Error("Run not accessible");
    return run;
  };
  return { ...owner, read, worker, id: result.id, run: await read() };
}
type Task = Awaited<ReturnType<typeof begin>>;

const read = (n: number): Proposal => ({
  tool: "read_url",
  input: { url: `https://vendor${n}.example/pricing` },
  callId: `read_${n}`,
  effect: "read",
});
const delegation: Proposal = {
  tool: "delegate_research",
  input: {},
  callId: "delegate",
  effect: "read",
};
/** Save one decision's proposals as the current batch, as a decision lease does. */
async function propose(task: Task, proposals: Proposal[]) {
  const run = await task.read();
  const lease = await claimOperation(run, { kind: "decision" });
  await saveStep(lease, {
    message: "Reading",
    work: { ...run.work, next: "act", batch: lease.generation },
    proposals,
  });
  return getActions(run, lease.generation);
}
const member = ({ id, digest, tool }: RunAction): GroupMember => ({
  id,
  digest,
  tool: tool as GroupMember["tool"],
});
const group = (
  actions: RunAction[],
  amount: Partial<TaskUsage> = { pageReads: actions.length },
): Operation => ({
  kind: "read",
  group: actions.map(member),
  units: actions.length,
  amount,
  streamed: true,
});
const page = (url: string, passage: string, status = 200): NewCapture => ({
  id: randomUUID(),
  url,
  title: "Pricing",
  status,
  passage,
});
const done = (output: unknown = { status: 200 }) => ({
  output,
  state: "succeeded" as const,
});

async function leaseState(id: string) {
  return (
    await db().query<{
      version: number;
      generation: number;
      until: Date | null;
      slot: string | null;
      seq: number;
      status: string;
      message: string;
    }>(
      `SELECT state_version AS version, lease_generation AS generation, lease_until AS until,
        slot_token AS slot, event_seq AS seq, status, last_message AS message FROM chat_runs WHERE id=$1`,
      [id],
    )
  ).rows[0]!;
}
async function attemptRows(id: string) {
  return (
    await db().query(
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
async function slots(userId: string) {
  return (
    await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chat_admissions WHERE principal=$1 AND slot_kind='task'",
      [admissionLimits(userId).principal],
    )
  ).rows[0]!.n;
}
async function expire(id: string) {
  await db().query(
    "UPDATE chat_runs SET lease_until=now()-interval '1 second' WHERE id=$1",
    [id],
  );
}

database("read groups and streamed leases", () => {
  setupTaskDatabase();

  it("claims a group with one generation, slot and attempt row, charging an attempt and a daily operation per read", async () => {
    const a = await begin();
    const actions = await propose(a, [read(1), read(2), read(3), read(4)]);
    const run = await a.read();
    const before = await operationsOf(a.userId);
    const lease = await claimOperation(
      run,
      group(actions, { pageReads: 4, storedBytes: 4 * 36_000 }),
    );
    try {
      expect(lease).toMatchObject({
        operation: "read",
        generation: run.generation + 1,
        actionIds: actions.map((action) => action.id),
        streamed: true,
      });
      expect(lease.actionId).toBeUndefined();
      expect((await getActions(run)).map((action) => action.state)).toEqual(
        Array(4).fill("executing"),
      );
      expect(await attemptRows(a.id)).toEqual([
        expect.objectContaining({ operation: "decision", outcome: "saved" }),
        {
          generation: lease.generation,
          actionId: null,
          operation: "read",
          reservation: { pageReads: 4, storedBytes: 144_000, attempts: 4 },
          charged: null,
          outcome: null,
        },
      ]);
      expect((await a.read()).usage).toMatchObject({
        attempts: run.usage.attempts + 4,
        pageReads: 4,
        storedBytes: 144_000,
      });
      expect(await operationsOf(a.userId)).toEqual({
        owner: before.owner + 4,
        service: before.service + 4,
      });
      expect(await slots(a.userId)).toBe(1);
      expect(await isAttemptCurrent(lease)).toBe(true);
    } finally {
      await surrenderAttempt(lease);
    }
    expect(await slots(a.userId)).toBe(0);
  });

  it("refuses malformed units, groups and streamed claims before it claims anything", async () => {
    const a = await begin();
    const [r1, r2, d] = await propose(a, [read(1), read(2), delegation]);
    const run = await a.read();
    const [m1, m2] = [member(r1!), member(r2!)];
    const malformed: Operation[] = [
      // More than one unit needs a streamed lease.
      { kind: "read", actionId: r1!.id, units: 2 },
      { kind: "read", actionId: r1!.id, units: 0, streamed: true },
      { kind: "read", actionId: r1!.id, units: 1.5, streamed: true },
      {
        kind: "read",
        actionId: r1!.id,
        units: MAX_PARALLEL_READS + 1,
        streamed: true,
      },
      // Only reads stream, and a stream names its action or its group.
      { kind: "draft", actionId: r1!.id, streamed: true },
      { kind: "read", streamed: true },
      // A group streams, never names one action, and lists each member once.
      { kind: "read", group: [m1, m2], units: 2 },
      { kind: "read", group: [m1, m2], units: 2, streamed: true, actionId: r1!.id },
      { kind: "read", group: [m1, m2], units: 1, streamed: true },
      { kind: "read", group: [m1, m1], units: 2, streamed: true },
      { kind: "read", group: [{ ...m1, id: "not-a-uuid" }], units: 1, streamed: true },
      // Only parallel-safe reads may share a lease.
      { kind: "read", group: [{ ...m1, tool: "ask_owner" as never }], units: 1, streamed: true },
      {
        kind: "read",
        group: [{ ...member(d!), tool: "delegate_research" as never }],
        units: 1,
        streamed: true,
      },
    ];
    for (const op of malformed)
      await expect(
        claimOperation(run, op),
        JSON.stringify(op),
      ).rejects.toMatchObject({ code: "invalid" });
    expect(await attemptRows(a.id)).toHaveLength(1);
    expect((await a.read()).generation).toBe(run.generation);
    expect((await getActions(run)).map((action) => action.state)).toEqual(
      Array(3).fill("pending"),
    );
    expect(await slots(a.userId)).toBe(0);

    // A delegation stage streams under a single-action lease and may charge several units.
    const before = await operationsOf(a.userId);
    const stage = await claimOperation(run, {
      kind: "read",
      actionId: d!.id,
      amount: { pageReads: 2 },
      units: 2,
      streamed: true,
    });
    try {
      expect(stage).toMatchObject({ actionId: d!.id, streamed: true });
      expect(stage.actionIds).toBeUndefined();
      expect((await attemptRows(a.id)).at(-1)).toMatchObject({
        actionId: d!.id,
        operation: "read",
        reservation: { pageReads: 2, attempts: 2 },
      });
      expect(await operationsOf(a.userId)).toEqual({
        owner: before.owner + 2,
        service: before.service + 2,
      });
    } finally {
      await surrenderAttempt(stage);
    }
  });

  it("flips only the exact pending parallel reads of the current batch, or nothing", async () => {
    const a = await begin();
    const [earlier] = await propose(a, [read(9)]);
    const [r1, r2, draft, search] = await propose(a, [
      read(1),
      read(2),
      { ...read(3), effect: "draft" },
      { ...read(4), tool: "search_web" },
    ]);
    const run = await a.read();
    const before = await operationsOf(a.userId);
    const refused: GroupMember[][] = [
      // A pending read of an earlier batch.
      [member(r1!), member(earlier!)],
      // A member whose input changed since the group was built.
      [member(r1!), { ...member(r2!), digest: "0".repeat(64) }],
      // A member named with another tool than its own.
      [member(r1!), { ...member(r2!), tool: "http_get" }],
      [member(r1!), { ...member(search!), tool: "read_url" }],
      // A parallel tool proposed as a draft is not a read.
      [member(draft!)],
    ];
    for (const members of refused)
      await expect(
        claimOperation(run, {
          kind: "read",
          group: members,
          units: members.length,
          streamed: true,
        }),
      ).rejects.toMatchObject({ code: "stale" });
    expect((await getActions(run)).map((action) => action.state)).toEqual(
      Array(5).fill("pending"),
    );
    expect(await attemptRows(a.id)).toHaveLength(2);
    expect(await operationsOf(a.userId)).toEqual(before);
    expect(await slots(a.userId)).toBe(0);

    // Parallel reads of different tools group together; a read settled earlier is not claimed again.
    const lease = await claimOperation(run, group([r1!, search!]));
    await commitLeased(lease, { actionId: r1!.id, settle: done() });
    await surrenderAttempt(lease);
    expect((await getActions(run, run.work.batch)).map((action) => action.state)).toEqual([
      "succeeded",
      "pending",
      "pending",
      "pending",
    ]);
    await expect(
      claimOperation(await a.read(), group([r1!, r2!])),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await slots(a.userId)).toBe(0);
  });

  it("narrows a refused group claim, rolling back both day buckets, the slot and the flips", async () => {
    const a = await begin();
    const actions = await propose(a, [read(1), read(2), read(3)]);
    const run = await a.read();
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,${DAY},$2)
       ON CONFLICT (bucket,window_start) DO UPDATE SET requests=excluded.requests`,
      ["tasks:" + admissionLimits(a.userId).principal, DAILY_OPERATIONS.owner - 2],
    );
    const before = await operationsOf(a.userId);
    await expect(claimOperation(run, group(actions))).rejects.toMatchObject({
      code: "narrow",
    });
    expect(await operationsOf(a.userId)).toEqual(before);
    expect(await slots(a.userId)).toBe(0);
    expect(await attemptRows(a.id)).toHaveLength(1);
    expect(await a.read()).toMatchObject({
      generation: run.generation,
      usage: run.usage,
      leaseLive: false,
    });
    expect((await getActions(run)).map((action) => action.state)).toEqual(
      Array(3).fill("pending"),
    );
    // Two still fit, exactly to the owner's cap.
    const two = await claimOperation(run, group(actions.slice(0, 2)));
    expect(await operationsOf(a.userId)).toEqual({
      owner: DAILY_OPERATIONS.owner,
      service: before.service + 2,
    });
    await surrenderAttempt(two);
    // At the cap one read gets today's capacity or budget answer, never a narrower retry.
    await expect(
      claimOperation(await a.read(), group(actions.slice(2))),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(budget|capacity)$/) });
    expect(await slots(a.userId)).toBe(0);
    expect((await operationsOf(a.userId)).owner).toBe(DAILY_OPERATIONS.owner);
  });

  it("clears the serial retry counter with a group's claim, in the claim's transaction, and keeps it for a single read", async () => {
    const a = await begin();
    const actions = await propose(a, [read(1), read(2)]);
    // A serial episode left its counter: the batch head was retried twice.
    await db().query(
      "UPDATE chat_runs SET work_json=jsonb_set(work_json,'{readRetries}','2') WHERE id=$1",
      [a.id],
    );
    const { readRetries, ...rest } = (await a.read()).work;
    expect(readRetries).toBe(2);
    // One read at a time counts its retries with it, so a single read's claim keeps it.
    const single = await claimOperation(await a.read(), {
      kind: "read",
      actionId: actions[0]!.id,
      amount: { pageReads: 1 },
    });
    expect((await a.read()).work.readRetries).toBe(2);
    await surrenderAttempt(single);
    // A refused group claim rolls it back with everything else.
    const bucket = "tasks:" + admissionLimits(a.userId).principal;
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,${DAY},$2)
       ON CONFLICT (bucket,window_start) DO UPDATE SET requests=excluded.requests`,
      [bucket, DAILY_OPERATIONS.owner - 1],
    );
    await expect(
      claimOperation(await a.read(), group(actions)),
    ).rejects.toMatchObject({ code: "narrow" });
    expect((await a.read()).work.readRetries).toBe(2);
    await db().query(
      `UPDATE chat_request_budgets SET requests=0 WHERE bucket=$1 AND window_start=${DAY}`,
      [bucket],
    );
    // A group's claim removes only the counter, before any member commits, and a lost lease
    // does not bring it back.
    const lease = await claimOperation(await a.read(), group(actions));
    expect((await a.read()).work).toEqual(rest);
    await surrenderAttempt(lease);
    expect((await a.read()).work).toEqual(rest);
    expect(await slots(a.userId)).toBe(0);
  });

  it("commits each read mid-lease without moving the version, generation or lease, then settles stored bytes from the ledger", async () => {
    const a = await begin();
    const [r1, r2] = await propose(a, [read(1), read(2)]);
    const run = await a.read();
    const lease = await claimOperation(
      run,
      group([r1!, r2!], { pageReads: 2, storedBytes: 72_000 }),
    );
    const before = await leaseState(a.id);
    const first = page("https://vendor1.example/pricing", "Tarif : 9 € par mois — 料金");
    expect(Buffer.byteLength(first.passage)).toBeGreaterThan(first.passage.length);
    expect(
      await commitLeased(lease, {
        actionId: r1!.id,
        sources: [first],
        settle: done(),
        message: "Read 1 of 2 sources in this step",
      }),
    ).toEqual({ bytes: Buffer.byteLength(first.passage) });
    expect(await leaseState(a.id)).toEqual({
      ...before,
      seq: before.seq + 1,
      message: "Read 1 of 2 sources in this step",
    });
    expect(await isAttemptCurrent(lease)).toBe(true);
    expect((await getRunEvents(a.userId, a.id, before.seq))?.events).toEqual([
      expect.objectContaining({
        version: before.version,
        message: "Read 1 of 2 sources in this step",
      }),
    ]);
    // The owner sees the source while the lease is live.
    expect(
      (await getRunSnapshot(a.userId, a.id))?.sources.map((source) => source.id),
    ).toEqual([first.id]);
    expect(
      (await getActions(run)).map(({ state, result }) => ({ state, result })),
    ).toEqual([
      { state: "succeeded", result: { status: 200 } },
      { state: "executing", result: null },
    ]);

    // A member is still in flight, so the group cannot be saved yet.
    const save: StepResult = {
      work: run.work,
      group: { ids: [r2!.id, r1!.id] },
      usage: { pageReads: 2 },
      message: "Read 2 sources",
    };
    await expect(saveStep(lease, save)).rejects.toMatchObject({ code: "stale" });
    const second = page("https://vendor2.example/pricing", "Not found", 404);
    await commitLeased(lease, {
      actionId: r2!.id,
      sources: [second],
      settle: { output: { error: "Not found" }, state: "failed" },
    });
    // A commit without a message keeps the last one.
    expect((await leaseState(a.id)).message).toBe("Read 1 of 2 sources in this step");
    // The group save carries the members' usage only, never their captures or results.
    for (const wrong of [
      { ...save, group: { ids: [r1!.id] } },
      { ...save, group: undefined },
      { ...save, action: { result: "late" } },
      { ...save, proposals: [read(5)] },
    ] as StepResult[])
      await expect(saveStep(lease, wrong)).rejects.toMatchObject({ code: "invalid" });
    await saveStep(lease, save);
    const bytes =
      Buffer.byteLength(first.passage) + Buffer.byteLength(second.passage);
    const settled = await a.read();
    expect(settled.usage).toMatchObject({
      pageReads: 2,
      storedBytes: bytes,
      attempts: run.usage.attempts + 2,
    });
    expect(settled.leaseLive).toBe(false);
    expect(await slots(a.userId)).toBe(0);
    expect((await attemptRows(a.id)).at(-1)).toMatchObject({
      outcome: "saved",
      charged: { pageReads: 2, storedBytes: bytes, attempts: 2 },
    });
    expect((await getActions(run)).map((action) => action.state)).toEqual([
      "succeeded",
      "failed",
    ]);
  });

  it("ends a wait with the first commit of a streamed lease, keeping the version and the lease", async () => {
    const a = await begin();
    const [r1, r2] = await propose(a, [read(1), read(2)]);
    // A capacity refusal, or a retry wait an earlier lease saved, leaves the run waiting.
    const wait = async (message?: string) => {
      await deferCapacity(await a.read(), 500, message);
      await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [a.id]);
      return a.read();
    };
    const run = await wait();
    const lease = await claimOperation(run, group([r1!]));
    const before = await leaseState(a.id);
    expect(before).toMatchObject({
      status: "waiting",
      message: "Waiting for a background slot",
    });
    await commitLeased(lease, {
      actionId: r1!.id,
      settle: done(),
      message: "Read 1 of 1 source in this step",
    });
    const reading = {
      ...before,
      seq: before.seq + 1,
      status: "working",
      message: "Read 1 of 1 source in this step",
    };
    expect(await leaseState(a.id)).toEqual(reading);
    expect((await getRunEvents(a.userId, a.id, before.seq))?.events).toEqual([
      expect.objectContaining({
        version: before.version,
        status: "working",
        message: reading.message,
      }),
    ]);
    expect(await getRunSnapshot(a.userId, a.id)).toMatchObject({
      version: before.version,
      status: "working",
      message: reading.message,
    });
    expect(await isAttemptCurrent(lease)).toBe(true);
    await saveStep(lease, {
      work: run.work,
      group: { ids: [r1!.id] },
      usage: { pageReads: 1 },
      message: "Read 1 source",
    });

    // A commit with no message of its own replaces the wait's message too.
    const later = await claimOperation(
      await wait("A page is temporarily unavailable. Waiting before another read."),
      group([r2!]),
    );
    const waited = await leaseState(a.id);
    expect(waited.status).toBe("waiting");
    await commitLeased(later, { actionId: r2!.id, settle: done() });
    expect(await leaseState(a.id)).toEqual({
      ...waited,
      seq: waited.seq + 1,
      status: "working",
      message: "Working on your task",
    });
    await surrenderAttempt(later);
    expect(await slots(a.userId)).toBe(0);
  });

  it("refuses commits outside the lease's members, shapes and limits", async () => {
    const a = await begin();
    const [r1, r2, r3] = await propose(a, [read(1), read(2), read(3)]);
    const run = await a.read();
    const lease = await claimOperation(run, group([r1!, r2!]));
    const url = "https://vendor1.example/pricing";
    const busy = { error: "Too many requests" };
    const before = await leaseState(a.id);
    const refused: LeasedCommit[] = [
      // Not a member of this group.
      { actionId: r3!.id, settle: done() },
      // A member commit settles the member, with at most one capture.
      { actionId: r1!.id },
      {
        actionId: r1!.id,
        sources: [page(url, "One"), page(url, "Two")],
        settle: done(),
      },
      // Receipts and their due times are a delegation's.
      { actionId: r1!.id, settle: done(), receipt: {} },
      { actionId: r1!.id, settle: done(), retry: { url, delayMs: 1000 } },
      // A retry needs a bounded delay and an object result; a final state needs neither.
      { actionId: r1!.id, settle: { output: busy, state: "pending" } },
      { actionId: r1!.id, settle: { output: "busy", state: "pending", retryMs: 1000 } },
      { actionId: r1!.id, settle: { output: busy, state: "pending", retryMs: 90_001 } },
      { actionId: r1!.id, settle: { output: busy, state: "pending", retryMs: 0 } },
      { actionId: r1!.id, settle: { output: busy, state: "pending", retryMs: 1.5 } },
      { actionId: r1!.id, settle: { output: {}, state: "succeeded", retryMs: 1000 } },
    ];
    for (const commit of refused)
      await expect(
        commitLeased(lease, commit),
        JSON.stringify(commit),
      ).rejects.toMatchObject({ code: "invalid" });
    expect(await leaseState(a.id)).toEqual(before);
    expect(await readSources(run)).toEqual([]);
    await surrenderAttempt(lease);

    // A lease that does not stream commits only through saveStep.
    const plain = await claimOperation(await a.read(), {
      kind: "read",
      actionId: r3!.id,
      amount: { pageReads: 1 },
    });
    await expect(
      commitLeased(plain, { actionId: r3!.id }),
    ).rejects.toMatchObject({ code: "invalid" });
    await surrenderAttempt(plain);
    // Only a delegation streams under one action's identity, so no other read is claimed that way.
    await expect(
      claimOperation(await a.read(), {
        kind: "read",
        actionId: r3!.id,
        streamed: true,
      }),
    ).rejects.toMatchObject({ code: "stale" });
    expect((await getActions(run))[2]!.state).toBe("pending");
    // Even a lease that claimed to stream one read commits nothing for it.
    const single = await claimOperation(await a.read(), {
      kind: "read",
      actionId: r3!.id,
    });
    const forged: Lease = { ...single, streamed: true };
    await expect(
      commitLeased(forged, { actionId: r3!.id, sources: [page(url, "Three")] }),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      commitLeased(forged, { actionId: r3!.id, settle: done() }),
    ).rejects.toMatchObject({ code: "invalid" });
    await surrenderAttempt(single);
    expect(await readSources(run)).toEqual([]);
    expect((await leaseState(a.id)).seq).toBe(before.seq);
    expect(await slots(a.userId)).toBe(0);
  });

  it("fences a late commit after a takeover, a Stop or a thread deletion", async () => {
    // Takeover: the replacement's claim retires the first lease and its members.
    const a = await begin();
    const actions = await propose(a, [read(1), read(2)]);
    const first = await claimOperation(await a.read(), group(actions));
    await expire(a.id);
    const second = await claimOperation(await a.read(), group(actions));
    const late = page("https://vendor1.example/pricing", "Late");
    await expect(
      commitLeased(first, { actionId: actions[0]!.id, sources: [late], settle: done() }),
    ).rejects.toMatchObject({ code: "stale" });
    await commitLeased(second, {
      actionId: actions[0]!.id,
      sources: [{ ...late, id: randomUUID() }],
      settle: done(),
    });
    expect((await attemptRows(a.id)).map((row) => row.outcome)).toEqual([
      "saved",
      "uncertain",
      null,
    ]);
    expect(await readSources(a.run)).toHaveLength(1);
    await surrenderAttempt(second);

    // Stop: unsaved members become obsolete and nothing more is captured.
    const b = await begin();
    const reads = await propose(b, [read(1), read(2)]);
    const stopped = await claimOperation(await b.read(), group(reads));
    await commitLeased(stopped, { actionId: reads[0]!.id, settle: done() });
    const reserved = (await b.read()).usage;
    await submitCommand(b.userId, b.id, {
      commandId: randomUUID(),
      expectedVersion: 1,
      action: { type: "stop" },
    });
    await expect(
      commitLeased(stopped, {
        actionId: reads[1]!.id,
        sources: [page("https://vendor2.example/pricing", "After Stop")],
        settle: done(),
      }),
    ).rejects.toMatchObject({ code: "stale" });
    expect((await getActions(b.run)).map((action) => action.state)).toEqual([
      "succeeded",
      "obsolete",
    ]);
    expect(await readSources(b.run)).toEqual([]);
    await surrenderAttempt(stopped);
    // The surrender keeps the whole reservation.
    expect((await b.read()).usage).toEqual(reserved);
    expect(await slots(b.userId)).toBe(0);

    // Deletion: the cascade removes the run, and a late commit finds no thread.
    const c = await begin();
    const gone = await propose(c, [read(1)]);
    const lease = await claimOperation(await c.read(), group(gone));
    expect(await deleteChatThreadForUser(c)).toBe(true);
    await expect(
      commitLeased(lease, {
        actionId: gone[0]!.id,
        sources: [page("https://vendor1.example/pricing", "Deleted")],
        settle: done(),
      }),
    ).rejects.toMatchObject({ code: "gone" });
    expect(await slots(c.userId)).toBe(0);
    expect(
      (await db().query("SELECT 1 FROM chat_runs WHERE id=$1", [c.id])).rowCount,
    ).toBe(0);
  });

  it("schedules at most three sends of a member, and charges each lease only its own captures", async () => {
    const a = await begin();
    const [r] = await propose(a, [read(1)]);
    const url = "https://vendor1.example/pricing";
    const busy = {
      output: { error: "Too many requests" },
      state: "pending" as const,
      retryMs: 1000,
    };
    const send = async (settle: LeasedCommit["settle"]) => {
      const lease = await claimOperation(await a.read(), group([r!]));
      try {
        await commitLeased(lease, {
          actionId: r!.id,
          sources: [page(url, "Too many requests", 429)],
          settle,
        });
        await saveStep(lease, {
          work: (await a.read()).work,
          group: { ids: [r!.id] },
          usage: { pageReads: 1 },
          message: "Waiting before another read",
        });
      } finally {
        await surrenderAttempt(lease);
      }
    };
    const before = (await a.read()).usage.storedBytes;
    await send(busy);
    const [waiting] = await getActions(a.run);
    expect(waiting).toMatchObject({
      state: "pending",
      result: { error: "Too many requests", retryAt: expect.any(String) },
    });
    // The due time is the database's clock plus the delay.
    const { rows } = await db().query<{ ms: number }>(
      `SELECT extract(epoch FROM (result_json->>'retryAt')::timestamptz - updated_at)*1000 AS ms
       FROM chat_run_actions WHERE run_id=$1 AND id=$2`,
      [a.id, r!.id],
    );
    expect(Number(rows[0]!.ms)).toBeGreaterThan(990);
    expect(Number(rows[0]!.ms)).toBeLessThan(1100);
    await send(busy);
    // A third send may fail but never schedule a fourth, and its capture rolls back with it.
    await expect(send(busy)).rejects.toMatchObject({ code: "invalid" });
    expect(await readSources(a.run)).toHaveLength(2);
    await send({ output: { error: "Too many requests" }, state: "failed" });
    expect(await readSources(a.run)).toHaveLength(3);
    expect((await getActions(a.run))[0]!.state).toBe("failed");
    expect((await a.read()).usage.storedBytes).toBe(
      before + 3 * Buffer.byteLength("Too many requests"),
    );
    expect(await slots(a.userId)).toBe(0);
  });

  it("records a delegation's child due time in its receipt and returns the stored value", async () => {
    const a = await begin();
    const [d] = await propose(a, [delegation]);
    const run = await a.read();
    const stage = await claimOperation(run, {
      kind: "read",
      actionId: d!.id,
      amount: { pageReads: 2, storedBytes: 72_000 },
      units: 2,
      streamed: true,
    });
    const receipt = { kind: "research-v1", retryAt: {}, owner: [] };
    await commitLeased(stage, {
      actionId: d!.id,
      receipt,
      message: "Two researchers are checking 2 products",
    });
    const url = "https://vendor2.example/pricing";
    const throttled = page(url, "Too many requests", 429);
    const { bytes, retryAt } = await commitLeased(stage, {
      actionId: d!.id,
      sources: [throttled],
      retry: { url, delayMs: 3000 },
      message: "Researchers have read 1 of 2 pages",
    });
    expect(bytes).toBe(Buffer.byteLength(throttled.passage));
    expect(retryAt).toEqual(expect.any(String));
    expect((await getActions(run))[0]!.receipt).toEqual({
      ...receipt,
      retryAt: { [url]: retryAt },
    });
    const { rows } = await db().query<{ ms: number }>(
      `SELECT extract(epoch FROM $2::timestamptz - max(captured_at))*1000 AS ms
       FROM chat_run_sources WHERE run_id=$1`,
      [a.id, retryAt],
    );
    expect(Number(rows[0]!.ms)).toBeGreaterThanOrEqual(3000);
    expect(Number(rows[0]!.ms)).toBeLessThan(4000);

    // Without the stage start's retryAt object a due time would be lost, so it is refused.
    await commitLeased(stage, { actionId: d!.id, receipt: { kind: "research-v1" } });
    await expect(
      commitLeased(stage, { actionId: d!.id, retry: { url, delayMs: 3000 } }),
    ).rejects.toMatchObject({ code: "invalid" });
    // A delegation commits at most eight pages at once and never settles itself.
    await expect(
      commitLeased(stage, {
        actionId: d!.id,
        sources: Array.from({ length: MAX_PARALLEL_READS + 1 }, (_, n) =>
          page(`https://vendor${n}.example/`, "Page"),
        ),
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      commitLeased(stage, { actionId: d!.id, settle: done() }),
    ).rejects.toMatchObject({ code: "invalid" });
    // The stage's save settles the stored bytes from the ledger, not from its own result.
    const stored = { ...receipt, retryAt: { [url]: retryAt }, savedGeneration: stage.generation };
    await saveStep(stage, {
      work: run.work,
      message: "Researchers reported on 2 products",
      usage: { pageReads: 1 },
      action: { result: { researchers: [] }, receipt: stored },
    });
    expect((await getActions(run))[0]).toMatchObject({
      state: "succeeded",
      receipt: stored,
    });
    expect((await a.read()).usage).toMatchObject({
      pageReads: 1,
      storedBytes: bytes,
      attempts: run.usage.attempts + 2,
    });
  });

  it("lets only a delegation stay pending between stages and keeps its child record through a save without one", async () => {
    const a = await begin();
    const [d, r] = await propose(a, [delegation, read(1)]);
    const record = {
      kind: "research-v1",
      retryAt: {},
      owner: [
        { label: "Researcher 1", status: "working", products: 1, pagesRead: 0, unreadable: [] },
      ],
    };
    const run = await a.read();
    const lease = await claimOperation(run, {
      kind: "read",
      actionId: d!.id,
      amount: { pageReads: 1 },
      streamed: true,
    });
    await commitLeased(lease, { actionId: d!.id, receipt: record });
    const saved = { ...record, savedGeneration: lease.generation };
    const next = {
      work: run.work,
      message: "Researchers have read 1 of 1 page",
      usage: { pageReads: 1 },
      action: { result: null, receipt: saved, resume: true },
    } satisfies StepResult;
    const refused: StepResult[] = [
      { ...next, failure: true },
      { ...next, action: { ...next.action, retry: true } },
      { ...next, action: { ...next.action, uncertain: true } },
      { ...next, work: { ...run.work, next: "decide" } },
      { ...next, work: { ...run.work, batch: run.work.batch! + 1 } },
      // A wait has a delay, and a delay is a wait.
      { ...next, status: "waiting" },
      { ...next, delayMs: 2000 },
      // Its captures were already saved by commitLeased.
      {
        ...next,
        action: { ...next.action, sources: [page("https://vendor1.example/", "Page")] },
      },
    ];
    for (const step of refused)
      await expect(saveStep(lease, step), JSON.stringify(step)).rejects.toMatchObject({
        code: "invalid",
      });
    await saveStep(lease, { ...next, status: "waiting", delayMs: 2000 });
    expect((await getActions(run))[0]).toMatchObject({
      state: "pending",
      receipt: saved,
    });
    const resumed = await a.read();
    expect(resumed).toMatchObject({ status: "waiting", leaseLive: false });
    expect(resumed.wakeInMs).toBeGreaterThan(1000);
    await db().query("UPDATE chat_runs SET next_wake_at=now() WHERE id=$1", [a.id]);

    // Any other read finishes when its lease is saved. It cannot be claimed as a stream, and
    // even a lease that claimed to stream it cannot leave it pending.
    await expect(
      claimOperation(await a.read(), {
        kind: "read",
        actionId: r!.id,
        streamed: true,
      }),
    ).rejects.toMatchObject({ code: "stale" });
    const streamed = await claimOperation(await a.read(), {
      kind: "read",
      actionId: r!.id,
    });
    await expect(
      saveStep(
        { ...streamed, streamed: true },
        { ...next, action: { result: null, resume: true } },
      ),
    ).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(streamed);
    const plain = await claimOperation(await a.read(), {
      kind: "read",
      actionId: r!.id,
    });
    await expect(
      saveStep(plain, { ...next, action: { result: null, resume: true } }),
    ).rejects.toMatchObject({ code: "invalid" });
    await surrenderAttempt(plain);
    expect((await getActions(run)).map((action) => action.state)).toEqual([
      "pending",
      "pending",
    ]);

    // With the switch off the delegation is denied at dispatch, and its record survives.
    const denied = await claimOperation(await a.read(), {
      kind: "read",
      actionId: d!.id,
    });
    await saveStep(denied, {
      work: run.work,
      failure: true,
      message: "This action is unavailable for the current task.",
      action: { result: { error: "This action is unavailable for the current task." } },
    });
    expect((await getActions(run))[0]).toMatchObject({
      state: "failed",
      result: { error: "This action is unavailable for the current task." },
      receipt: saved,
    });
    expect(await slots(a.userId)).toBe(0);
  });

  it("keeps committed members and returns the rest to pending when a group's lease is surrendered or lost", async () => {
    const a = await begin();
    const actions = await propose(a, [read(1), read(2), read(3)]);
    const ids = actions.map((action) => action.id);
    const lease = await claimOperation(
      await a.read(),
      group(actions, { pageReads: 3, storedBytes: 108_000 }),
    );
    const one = page("https://vendor1.example/pricing", "One");
    await commitLeased(lease, { actionId: ids[0]!, sources: [one], settle: done() });
    const reserved = (await a.read()).usage;
    await surrenderAttempt(lease);
    expect((await getActions(a.run)).map((action) => action.state)).toEqual([
      "succeeded",
      "pending",
      "pending",
    ]);
    expect((await readSources(a.run)).map((source) => source.id)).toEqual([one.id]);
    expect((await attemptRows(a.id)).at(-1)).toMatchObject({
      outcome: "uncertain",
      charged: { pageReads: 3, storedBytes: 108_000, attempts: 3 },
    });
    expect((await a.read()).usage).toEqual(reserved);
    expect(await slots(a.userId)).toBe(0);

    // A lost lease is retired the same way by the next claim, which reuses its slot.
    const rest = await claimOperation(await a.read(), group(actions.slice(1)));
    const two = page("https://vendor2.example/pricing", "Two");
    await commitLeased(rest, { actionId: ids[1]!, sources: [two], settle: done() });
    await expire(a.id);
    const last = await claimOperation(await a.read(), group(actions.slice(2)));
    expect((await attemptRows(a.id)).map((row) => row.outcome)).toEqual([
      "saved",
      "uncertain",
      "uncertain",
      null,
    ]);
    expect((await getActions(a.run)).map((action) => action.state)).toEqual([
      "succeeded",
      "succeeded",
      "executing",
    ]);
    expect(await slots(a.userId)).toBe(1);
    const three = page("https://vendor3.example/pricing", "Three");
    await commitLeased(last, { actionId: ids[2]!, sources: [three], settle: done() });
    await saveStep(last, {
      work: (await a.read()).work,
      group: { ids: [ids[2]!] },
      usage: { pageReads: 1 },
      message: "Read 1 source",
    });
    expect((await readSources(a.run)).map((source) => source.id)).toEqual([
      one.id,
      two.id,
      three.id,
    ]);
    expect((await a.read()).usage).toMatchObject({
      attempts: 1 + 3 + 2 + 1,
      pageReads: 3 + 2 + 1,
      storedBytes: 108_000 + Buffer.byteLength(three.passage),
    });
    expect(await slots(a.userId)).toBe(0);
  });

  it("records a wait for a read that is not yet due without a claim or a charge", async () => {
    const a = await begin();
    await propose(a, [read(1)]);
    const run = await a.read();
    const message =
      "A page is temporarily unavailable. Waiting before another read.";
    await deferCapacity(run, 2000, message);
    const waiting = await a.read();
    expect(waiting).toMatchObject({
      status: "waiting",
      message,
      version: run.version + 1,
      generation: run.generation,
      usage: run.usage,
      leaseLive: false,
    });
    expect(waiting.wakeInMs).toBeGreaterThan(1000);
    // The same wait again is not a new state.
    await deferCapacity(waiting, 2000, message);
    expect((await a.read()).version).toBe(waiting.version);
    await deferCapacity(waiting, 500);
    expect((await a.read()).message).toBe("Waiting for a background slot");
    expect(await attemptRows(a.id)).toHaveLength(1);
    expect(await slots(a.userId)).toBe(0);
    // Waits are whole milliseconds from half a second to the longest retry hint.
    for (const delayMs of [499, 90_001, 1500.5, Number.NaN])
      await expect(
        deferCapacity(await a.read(), delayMs, message),
        String(delayMs),
      ).rejects.toMatchObject({ code: "invalid" });
    await deferCapacity(await a.read(), 90_000);
    expect((await a.read()).wakeInMs).toBeGreaterThan(80_000);
  });

  it("streams one action only for the current batch's pending delegation of a plain research run", async () => {
    // A delegation of an earlier batch is not the current batch's.
    const a = await begin();
    const [earlier] = await propose(a, [delegation]);
    await propose(a, [read(1)]);
    await expect(
      claimOperation(await a.read(), {
        kind: "read",
        actionId: earlier!.id,
        streamed: true,
      }),
    ).rejects.toMatchObject({ code: "stale" });
    expect((await getActions(a.run))[0]!.state).toBe("pending");
    expect(await attemptRows(a.id)).toHaveLength(2);

    // Calendar, contract and computation runs never delegate, whatever their batch holds.
    const calendar = JSON.stringify({
      calendar: {
        mode: "availability",
        account: { id: randomUUID() },
        window: {},
        guests: [],
      },
    });
    for (const change of [
      "UPDATE chat_runs SET runtime_version=2 WHERE id=$1",
      `UPDATE chat_runs SET runtime_version=3,input_json=input_json||'${calendar}' WHERE id=$1`,
      `UPDATE chat_runs SET input_json=input_json||'{"compute":true}' WHERE id=$1`,
      `UPDATE chat_runs SET input_json=input_json||'{"focusContractId":"contract"}' WHERE id=$1`,
      `UPDATE chat_runs SET runtime_version=2,input_json=input_json||'{"focusContractId":"contract"}',
        focus_json='{"contractId":"contract"}' WHERE id=$1`,
    ]) {
      const b = await begin();
      const [d] = await propose(b, [delegation]);
      await db().query(change, [b.id]);
      await expect(
        claimOperation(await b.read(), {
          kind: "read",
          actionId: d!.id,
          amount: { pageReads: 1 },
          streamed: true,
        }),
        change,
      ).rejects.toMatchObject({ code: "invalid" });
      expect((await getActions(b.run))[0]!.state).toBe("pending");
      expect(await attemptRows(b.id)).toHaveLength(1);
      expect(await slots(b.userId)).toBe(0);
    }
  });

  it("schedules a member's retry only for a page read or fetch whose send was captured", async () => {
    const a = await begin();
    const [r, search] = await propose(a, [
      read(1),
      { tool: "search_web", input: { query: "vendor prices" }, callId: "search", effect: "read" },
    ]);
    const lease = await claimOperation(await a.read(), group([r!, search!]));
    const url = "https://vendor1.example/pricing";
    const busy = { error: "Too many requests" };
    const before = await leaseState(a.id);
    // Without this send's capture there is nothing to count, so the retry is refused.
    await expect(
      commitLeased(lease, {
        actionId: r!.id,
        settle: { output: busy, state: "pending", retryMs: 1000 },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    // A search is never retried, even with a capture, and the capture rolls back with it.
    await expect(
      commitLeased(lease, {
        actionId: search!.id,
        sources: [page(url, "Busy", 429)],
        settle: { output: busy, state: "pending", retryMs: 1000 },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await readSources(a.run)).toEqual([]);
    expect(await leaseState(a.id)).toEqual(before);
    // The shortest delay is one millisecond.
    await commitLeased(lease, {
      actionId: r!.id,
      sources: [page(url, "Busy", 429)],
      settle: { output: busy, state: "pending", retryMs: 1 },
    });
    expect((await getActions(a.run))[0]).toMatchObject({
      state: "pending",
      result: { ...busy, retryAt: expect.any(String) },
    });
    await surrenderAttempt(lease);
    expect(await slots(a.userId)).toBe(0);

    // Each send carries its own capture: an earlier send's capture never schedules a later retry.
    const again = await claimOperation(await a.read(), group([r!]));
    try {
      const held = await leaseState(a.id);
      await expect(
        commitLeased(again, {
          actionId: r!.id,
          settle: { output: busy, state: "pending", retryMs: 1000 },
        }),
      ).rejects.toMatchObject({ code: "invalid" });
      expect(await leaseState(a.id)).toEqual(held);
      expect((await getActions(a.run))[0]).toMatchObject({
        state: "executing",
        result: { ...busy, retryAt: expect.any(String) },
      });
      expect(await readSources(a.run)).toHaveLength(1);
    } finally {
      await surrenderAttempt(again);
    }
    expect(await slots(a.userId)).toBe(0);
  });

  it("refuses a child due time unless the receipt holds a retryAt object, without a raw database error", async () => {
    const a = await begin();
    const [d] = await propose(a, [delegation]);
    const stage = await claimOperation(await a.read(), {
      kind: "read",
      actionId: d!.id,
      amount: { pageReads: 1 },
      streamed: true,
    });
    const url = "https://vendor2.example/pricing";
    try {
      for (const receipt of [
        { kind: "research-v1", retryAt: 5 },
        { kind: "research-v1", retryAt: [url] },
        { kind: "research-v1", retryAt: null },
        7,
      ]) {
        await commitLeased(stage, { actionId: d!.id, receipt });
        await expect(
          commitLeased(stage, { actionId: d!.id, retry: { url, delayMs: 3000 } }),
          JSON.stringify(receipt),
        ).rejects.toMatchObject({ code: "invalid" });
        expect((await getActions(a.run))[0]!.receipt).toEqual(receipt);
      }
      await commitLeased(stage, {
        actionId: d!.id,
        receipt: { kind: "research-v1", retryAt: {} },
      });
      await expect(
        commitLeased(stage, { actionId: d!.id, retry: { url, delayMs: 0 } }),
      ).rejects.toMatchObject({ code: "invalid" });
      const { retryAt } = await commitLeased(stage, {
        actionId: d!.id,
        retry: { url, delayMs: 1 },
      });
      expect((await getActions(a.run))[0]!.receipt).toEqual({
        kind: "research-v1",
        retryAt: { [url]: retryAt },
      });
    } finally {
      await surrenderAttempt(stage);
    }
  });
});
