import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import type { VercelPoolClient } from "@vercel/postgres";
import { expect, it, vi } from "vitest";
import {
  appendChatMessagesToThread,
  claimChatAdmission,
  claimGenerationOperation,
  deleteAccountForUser,
  deleteChatThreadForUser,
  getInferenceQuota,
} from "../server-db";
import { admissionLimits } from "../inference-policy";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getActiveRunId,
  insertRun,
  loadWorkerRun,
  type Owner,
} from "./store";
import {
  claimOperation,
  commitLeased,
  saveStep,
  type GroupMember,
  type LeasedCommit,
  type Operation,
} from "./operations";
import { getActions } from "./artifacts";
import type { Proposal, RunAction, RunInput } from "./types";

// A short reply's lease (claimGenerationOperation) and a saved task (acceptRun) exclude each
// other in both directions, and deleting a thread frees its task's slot.

const input = {
  text: "Compare these vendors",
  files: [],
  budgetMinutes: 30,
} satisfies RunInput;
// The chat route's lease lifetime.
const SHORT_LEASE_SECONDS = 360;

const shortLease = (owner: Owner, threadId = owner.threadId) =>
  claimGenerationOperation(owner.userId, "chat", threadId, SHORT_LEASE_SECONDS);
const leaseKey = (owner: Owner) =>
  `chat:${owner.userId}:${owner.threadId.toLowerCase()}`;
async function leases(owner: Owner) {
  return (
    await db().query<{ live: boolean }>(
      "SELECT expires_at > clock_timestamp() AS live FROM generation_operations WHERE entity_key = $1",
      [leaseKey(owner)],
    )
  ).rows;
}
async function runCount(owner: Owner) {
  return (
    await db().query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chat_runs WHERE thread_id = $1",
      [owner.threadId],
    )
  ).rows[0]!.n;
}
const charged = async (owner: Owner) =>
  (await getInferenceQuota(owner.userId)).account.used;
async function slotRows(userId: string) {
  return (
    await db().query<{ token: string; kind: string }>(
      `SELECT token, slot_kind AS kind FROM chat_admissions
       WHERE principal = $1 AND expires_at > clock_timestamp() ORDER BY slot_kind, token`,
      [admissionLimits(userId).principal],
    )
  ).rows;
}
async function slotToken(runId: string) {
  return (
    await db().query<{ token: string | null }>(
      "SELECT slot_token AS token FROM chat_runs WHERE id = $1",
      [runId],
    )
  ).rows[0]?.token;
}
/** Wait until a statement matching `pattern` is blocked by the backend `pid`. */
async function blockedBy(pid: number, pattern: string) {
  await vi.waitFor(
    async () => {
      const { rows } = await db().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE $2`,
        [pid, pattern],
      );
      expect(rows[0]!.n).toBeGreaterThan(0);
    },
    { timeout: 5_000 },
  );
}
/** Holds the thread row FOR UPDATE, as acceptRun and every task transition do. */
async function lockThreadElsewhere(owner: Owner) {
  const writer = await db().connect();
  await writer.query("BEGIN");
  await writer.query("SELECT id FROM chat_threads WHERE id = $1 FOR UPDATE", [
    owner.threadId,
  ]);
  const { rows } = await writer.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  return { writer, pid: rows[0]!.pid };
}
async function begin(owner?: Owner) {
  owner ??= await taskOwner();
  const turnId = randomUUID();
  const result = await acceptRun(owner, turnId, input);
  if (!("id" in result)) throw Error("unexpected replay");
  const dispatch = (await claimDispatches(result.id))[0]!;
  const worker = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(worker)).toBe(true);
  const run = await loadWorkerRun(worker);
  if (!run) throw Error("Run not accessible");
  return { ...owner, turnId, worker, id: result.id, run };
}
const read: Operation = { kind: "read", amount: { pageReads: 1 } };

/** Save one decision's proposals as the current batch and return the run that acts on them. */
async function proposed(task: Awaited<ReturnType<typeof begin>>, proposals: Proposal[]) {
  const decision = await claimOperation(task.run, { kind: "decision" });
  await saveStep(decision, {
    message: "Reading",
    work: { ...task.run.work, next: "act", batch: decision.generation },
    proposals,
  });
  const run = await loadWorkerRun(task.worker);
  if (!run) throw Error("Run not accessible");
  return { run, actions: await getActions(run, decision.generation) };
}
async function ledgerRows(runId: string) {
  return (
    await db().query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM chat_runs WHERE id=$1) + (SELECT count(*) FROM chat_run_actions WHERE run_id=$1)
        + (SELECT count(*) FROM chat_run_attempts WHERE run_id=$1)
        + (SELECT count(*) FROM chat_run_sources WHERE run_id=$1))::int AS n`,
      [runId],
    )
  ).rows[0]!.n;
}
const readUrl = (n: number): Proposal => ({
  tool: "read_url",
  input: { url: `https://vendor${n}.example/pricing` },
  callId: `read_${n}`,
  effect: "read",
});
const page = () => ({
  id: randomUUID(),
  url: "https://vendor1.example/pricing",
  title: "Pricing",
  status: 200,
  passage: "Late page",
});
// Both kinds of streamed lease: a read group, and one stage of a research delegation.
const streamed: Record<
  string,
  {
    proposals: Proposal[];
    claim: (actions: RunAction[]) => Operation;
    late: (actions: RunAction[]) => LeasedCommit;
  }
> = {
  "a read group": {
    proposals: [readUrl(1), readUrl(2), readUrl(3)],
    claim: (actions) => ({
      kind: "read",
      group: actions.map(({ id, digest, tool }) => ({
        id,
        digest,
        tool: tool as GroupMember["tool"],
      })),
      units: actions.length,
      amount: { pageReads: actions.length },
      streamed: true,
    }),
    late: (actions) => ({
      actionId: actions[0]!.id,
      sources: [page()],
      settle: { output: { status: 200 }, state: "succeeded" },
    }),
  },
  "a delegation stage": {
    proposals: [
      { tool: "delegate_research", input: {}, callId: "delegate", effect: "read" },
    ],
    claim: (actions) => ({
      kind: "read",
      actionId: actions[0]!.id,
      amount: { pageReads: 2 },
      units: 2,
      streamed: true,
    }),
    late: (actions) => ({
      actionId: actions[0]!.id,
      sources: [page()],
      receipt: { kind: "research-v1", retryAt: {} },
    }),
  },
};

database("short reply leases and saved tasks", () => {
  setupTaskDatabase();

  it("refuses a task while a short reply holds the chat, without a charge, then accepts it once released", async () => {
    const owner = await taskOwner();
    const release = await shortLease(owner, owner.threadId.toUpperCase());
    expect(release).toBeTypeOf("function");
    const turnId = randomUUID();
    await expect(acceptRun(owner, turnId, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await runCount(owner)).toBe(0);
    expect(await charged(owner)).toBe(0);
    await release!();
    const accepted = await acceptRun(owner, turnId, input);
    expect(accepted).toMatchObject({ duplicate: false });
    expect(await charged(owner)).toBe(1);
    expect(await shortLease(owner)).toBeNull();
    expect(await leases(owner)).toEqual([]);
  });

  it("gives the lease back when a task acceptance commits while the claim waits for the thread", async () => {
    const owner = await taskOwner();
    const turnId = randomUUID();
    const { writer, pid } = await lockThreadElsewhere(owner);
    let claim: ReturnType<typeof shortLease> | undefined;
    try {
      // An acceptance that found no lease and recorded its run, not yet committed.
      const id = await insertRun(
        writer as unknown as VercelPoolClient,
        owner.threadId,
        turnId,
        input,
      );
      claim = shortLease(owner);
      // The claim's insert cannot see the uncommitted run, so its lease commits first...
      await vi.waitFor(async () => expect(await leases(owner)).toHaveLength(1));
      // ...and it then waits for the thread lock before looking again.
      await blockedBy(pid, "%FROM chat_threads%FOR KEY SHARE%");
      await writer.query("COMMIT");
      expect(await claim).toBeNull();
      expect(await leases(owner)).toEqual([]);
      expect(await getActiveRunId(owner)).toEqual({ id, turnId });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await claim?.catch(() => null);
    }
    expect(await shortLease(owner)).toBeNull();
  });

  it("refuses a task that was waiting for the thread when a short reply's lease committed", async () => {
    const owner = await taskOwner();
    const { writer, pid } = await lockThreadElsewhere(owner);
    let task: Promise<unknown> | undefined;
    let claim: ReturnType<typeof shortLease> | undefined;
    try {
      task = acceptRun(owner, randomUUID(), input).catch((error) => error);
      await blockedBy(pid, "%focus_contract_id AS focus%");
      claim = shortLease(owner);
      await vi.waitFor(async () => expect(await leases(owner)).toHaveLength(1));
      await writer.query("ROLLBACK");
      expect(await task).toMatchObject({ code: "conflict" });
      const release = await claim;
      expect(release).toBeTypeOf("function");
      await release!();
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await task;
      await claim?.catch(() => null);
    }
    expect(await runCount(owner)).toBe(0);
    expect(await charged(owner)).toBe(0);
  });

  it("admits exactly one of racing short replies and task submissions", async () => {
    for (let round = 0; round < 12; round++) {
      const owner = await taskOwner();
      const turnId = randomUUID();
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          (round + index) % 2
            ? acceptRun(owner, turnId, input).then(
                (task) => ({ task }),
                (error: unknown) => ({ error }),
              )
            : shortLease(owner).then(
                (release) => ({ release }),
                (error: unknown) => ({ error }),
              ),
        ),
      );
      for (const result of results)
        if ("error" in result)
          expect(result.error).toMatchObject({ code: "conflict" });
      const releases = results.flatMap((result) =>
        "release" in result && result.release ? [result.release] : [],
      );
      const accepted = results.filter(
        (result) =>
          "task" in result && "id" in result.task && !result.task.duplicate,
      );
      expect(releases.length + accepted.length).toBe(1);
      expect(await runCount(owner)).toBe(accepted.length);
      expect(await charged(owner)).toBe(accepted.length);
      expect(await leases(owner)).toHaveLength(releases.length);
      await Promise.all(releases.map((release) => release()));
    }
  });

  it("lets a task past an expired lease, whose late release then frees nothing", async () => {
    const owner = await taskOwner();
    const stale = await shortLease(owner);
    expect(stale).toBeTypeOf("function");
    await db().query(
      "UPDATE generation_operations SET expires_at = now() - interval '1 second' WHERE entity_key = $1",
      [leaseKey(owner)],
    );
    expect(await leases(owner)).toEqual([{ live: false }]);
    const turnId = randomUUID();
    const accepted = await acceptRun(owner, turnId, input);
    if (!("id" in accepted)) throw Error("unexpected replay");
    expect(accepted.duplicate).toBe(false);
    // The expired row cannot be taken over while the task is active.
    expect(await shortLease(owner, owner.threadId.toUpperCase())).toBeNull();
    expect(await leases(owner)).toEqual([{ live: false }]);
    await stale!();
    expect(await leases(owner)).toEqual([]);
    expect(await getActiveRunId(owner)).toEqual({ id: accepted.id, turnId });
    expect(await charged(owner)).toBe(1);
  });

  it("still answers a duplicate or a saved replay while a lease is live", async () => {
    const owner = await taskOwner();
    const turnId = randomUUID();
    const accepted = await acceptRun(owner, turnId, input);
    if (!("id" in accepted)) throw Error("unexpected replay");
    // A task replay may hold the lease beside its own task.
    const replayLease = await claimGenerationOperation(
      owner.userId,
      "chat",
      owner.threadId,
      SHORT_LEASE_SECONDS,
      true,
    );
    expect(replayLease).toBeTypeOf("function");
    expect(await acceptRun(owner, turnId.toUpperCase(), input)).toEqual({
      id: accepted.id,
      duplicate: true,
    });
    await expect(
      acceptRun(owner, turnId, { ...input, budgetMinutes: 60 }),
    ).rejects.toMatchObject({ code: "conflict" });
    await replayLease!();

    const legacy = await taskOwner();
    const legacyTurn = randomUUID();
    const messages = await appendChatMessagesToThread({
      ...legacy,
      turnId: legacyTurn,
      messages: [
        { role: "user", content: input.text },
        { role: "assistant", content: "Ready" },
      ],
    });
    const release = await shortLease(legacy);
    expect(release).toBeTypeOf("function");
    expect(await acceptRun(legacy, legacyTurn, input)).toEqual({
      replay: messages,
    });
    await expect(acceptRun(legacy, randomUUID(), input)).rejects.toMatchObject({
      code: "conflict",
    });
    await release!();
    expect(await runCount(legacy)).toBe(0);
    expect(await charged(legacy)).toBe(0);
  });

  it("frees only the deleted thread's task slot, in the deleting transaction", async () => {
    const a = await begin();
    const other = await begin();
    const [lease] = await Promise.all([
      claimOperation(a.run, read),
      claimOperation(other.run, read),
    ]);
    const token = await slotToken(a.id);
    expect(token).toBeTruthy();
    const interactive = await claimChatAdmission(admissionLimits(a.userId));
    if (!("release" in interactive)) throw Error("interactive slot refused");
    // A slot of the same owner that no run of this thread names, as another thread's attempt
    // holds. Inserted directly, past the account's slot limits.
    const unrelated = randomUUID();
    await db().query(
      `INSERT INTO chat_admissions(token, principal, expires_at, slot_kind)
       VALUES ($1, $2, clock_timestamp() + interval '2 minutes', 'task')`,
      [unrelated, admissionLimits(a.userId).principal],
    );
    const before = await slotRows(a.userId);
    expect(before.map((slot) => slot.kind).sort()).toEqual([
      "interactive",
      "task",
      "task",
    ]);
    const othersBefore = await slotRows(other.userId);
    expect(othersBefore).toHaveLength(1);

    // A foreign owner and empty-thread cleanup delete nothing and keep the slot.
    expect(
      await deleteChatThreadForUser({
        userId: other.userId,
        threadId: a.threadId,
      }),
    ).toBe(false);
    expect(await deleteChatThreadForUser({ ...a, onlyIfEmpty: true })).toBe(
      false,
    );
    expect(await slotRows(a.userId)).toEqual(before);

    expect(
      await deleteChatThreadForUser({
        userId: a.userId,
        threadId: a.threadId.toUpperCase(),
      }),
    ).toBe(true);
    expect(await slotRows(a.userId)).toEqual(
      before.filter((slot) => slot.token !== token),
    );
    expect(await slotRows(other.userId)).toEqual(othersBefore);
    await expect(
      saveStep(lease, { message: "late", work: a.run.work }),
    ).rejects.toMatchObject({ code: "gone" });
    expect(await deleteChatThreadForUser(a)).toBe(false);

    await interactive.release();
    await db().query("DELETE FROM chat_admissions WHERE token = $1", [
      unrelated,
    ]);
    await Promise.all([
      deleteAccountForUser(a.userId),
      deleteAccountForUser(other.userId),
    ]);
  });

  it("leaves no slot behind when a thread deletion races a worker's slot claim", async () => {
    for (let round = 0; round < 6; round++) {
      const a = await begin();
      const [claimed, deleted] = await Promise.allSettled([
        claimOperation(a.run, read),
        deleteChatThreadForUser(a),
      ]);
      expect(deleted).toEqual({ status: "fulfilled", value: true });
      if (claimed.status === "rejected")
        expect(claimed.reason).toMatchObject({ code: "gone" });
      expect(await slotRows(a.userId)).toEqual([]);
      expect(await getActiveRunId(a)).toBeNull();
    }
  });

  it.each(Object.keys(streamed))(
    "leaves no slot or rows when a thread deletion races %s's claim, and fences its late commits",
    async (kind) => {
      const { proposals, claim, late } = streamed[kind]!;
      // Claimed first: the deletion frees the lease's one slot, and a later commit finds no thread.
      const first = await begin();
      const seeded = await proposed(first, proposals);
      const lease = await claimOperation(seeded.run, claim(seeded.actions));
      expect(await slotRows(first.userId)).toHaveLength(1);
      expect(await deleteChatThreadForUser(first)).toBe(true);
      await expect(
        commitLeased(lease, late(seeded.actions)),
      ).rejects.toMatchObject({ code: "gone" });
      expect(await slotRows(first.userId)).toEqual([]);
      expect(await ledgerRows(first.id)).toBe(0);
      for (let round = 0; round < 4; round++) {
        const a = await begin();
        const { run, actions } = await proposed(a, proposals);
        const [claimed, deleted] = await Promise.allSettled([
          claimOperation(run, claim(actions)),
          deleteChatThreadForUser(a),
        ]);
        expect(deleted).toEqual({ status: "fulfilled", value: true });
        if (claimed.status === "rejected")
          expect(claimed.reason).toMatchObject({ code: "gone" });
        else
          await expect(
            commitLeased(claimed.value, late(actions)),
          ).rejects.toMatchObject({ code: "gone" });
        expect(await slotRows(a.userId)).toEqual([]);
        expect(await ledgerRows(a.id)).toBe(0);
        expect(await getActiveRunId(a)).toBeNull();
      }
    },
  );
});
