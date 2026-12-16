import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  appendChatMessagesToThread,
  claimGenerationOperation,
  deleteAccountForUser,
  deleteChatThreadForUser,
  getChatFileForUser,
  getChatTurnByTurnId,
  getInferenceQuota,
  type ChatMessageRecord,
} from "../server-db";
import { admissionLimits } from "../inference-policy";
import { generateChatFile } from "../chat-file-generation";
import {
  acceptRun,
  claimDispatches,
  confirmDispatch,
  getActiveRunId,
  getRunEvents,
  getRunSnapshot,
  loadWorkerRun,
  type Owner,
} from "./store";
import {
  claimOperation,
  saveStep,
  isAttemptCurrent,
  surrenderAttempt,
} from "./operations";
import { submitCommand } from "./commands";
import { DAILY_OPERATIONS } from "./admission";
import { compileGoal, instructionsFor } from "./goal";
import {
  allChecked,
  candidateDigest,
  CHECK_VERSION,
  evidenceDigest,
  settleRun,
} from "./settlement";
import { getActions, latestDrafts, openDraft, readSources } from "./artifacts";
import { hostOf } from "./pricing-checks";
import { TASK_POLICY_VERSION } from "./policy-version";
import {
  type FileRef,
  type RunInput,
  type RunWork,
  type RunRow,
} from "./types";

const input: RunInput = {
  text: "Check this question",
  files: [],
  budgetMinutes: 30,
};
async function begin(owner?: Owner) {
  owner ??= await taskOwner();
  const turnId = randomUUID();
  const result = await acceptRun(owner, turnId, input);
  if (!("id" in result)) throw Error("unexpected replay");
  const dispatch = (await claimDispatches(result.id))[0]!;
  const worker = { ...dispatch, workflowId: randomUUID() };
  expect(await confirmDispatch(worker)).toBe(true);
  const read = async () => {
    const run = await loadWorkerRun(worker);
    if (!run) throw Error("Run not accessible");
    return run;
  };
  return { ...owner, turnId, read, worker, id: result.id, run: await read() };
}
function checked(run: RunRow, files: FileRef[] = []): RunWork {
  const work: RunWork = {
    ...run.work,
    next: "publish",
    policy: TASK_POLICY_VERSION,
    coverage: [],
    evidenceDigest: evidenceDigest([], []),
    candidate: { text: "Checked", goalVersion: run.goalVersion, files },
    requirements: compileGoal(instructionsFor(run)),
    checks: [],
  };
  const hash = candidateDigest(work);
  return {
    ...work,
    verifiedDigest: hash,
    reviewedDigest: hash,
    checks: work.requirements.map(({ id }) => ({
      requirementId: id,
      feedback: "ok",
      sourceIds: [],
      goalVersion: run.goalVersion,
      verifier: CHECK_VERSION,
      candidateDigest: hash,
      status: "passed",
    })),
  };
}
async function expire(id: string) {
  await db().query(
    "UPDATE chat_runs SET lease_until=now()-interval '1 second' WHERE id=$1",
    [id],
  );
}
async function slots(owner: Owner) {
  return (
    await db().query(
      "SELECT count(*)::int AS n FROM chat_admissions WHERE principal=$1 AND slot_kind='task'",
      [admissionLimits(owner.userId).principal],
    )
  ).rows[0].n;
}
async function turn(owner: Owner) {
  return (
    await db().query(
      "SELECT role,content FROM chat_messages WHERE thread_id=$1 ORDER BY position",
      [owner.threadId],
    )
  ).rows;
}

database("persistent task transactions", () => {
  setupTaskDatabase();
  it("rolls back a refused daily operation without leaking a slot or stranding Stop", async () => {
    const a = await begin();
    const key = "tasks:" + admissionLimits(a.userId).principal;
    await db().query(
      "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',$2)",
      [key, DAILY_OPERATIONS.owner],
    );
    // When midnight UTC falls inside the task's budget, a retry can still fit.
    await expect(
      claimOperation(a.run, { kind: "decision", amount: { modelCalls: 1 } }),
    ).rejects.toMatchObject({
      code: expect.stringMatching(/^(budget|capacity)$/),
    });
    expect(await slots(a)).toBe(0);
    expect((await a.read()).usage.modelCalls).toBe(0);
    await submitCommand(a.userId, a.id, {
      commandId: randomUUID(),
      expectedVersion: 1,
      action: { type: "stop" },
    });
    const finish = await claimOperation(await a.read(), { kind: "finish" });
    await settleRun(finish, {
      status: "cancelled",
      reason: "You stopped this task.",
    });
    await deleteAccountForUser(a.userId);
    expect(
      (
        await db().query("SELECT 1 FROM chat_request_budgets WHERE bucket=$1", [
          key,
        ])
      ).rowCount,
    ).toBe(0);
  });
  it("cannot freeze an expired task when a delayed question reaches the database", async () => {
    const a = await begin();
    const lease = await claimOperation(a.run, { kind: "read" });
    await db().query(
      "UPDATE chat_runs SET deadline_at=now()-interval '1 second' WHERE id=$1",
      [a.id],
    );
    try {
      await expect(
        saveStep(lease, {
          work: { ...a.run.work, question: "Where should I look?" },
          status: "needs_input",
          message: "Where should I look?",
        }),
      ).rejects.toMatchObject({ code: "stale" });
      expect((await a.read()).expiresAt).toBeNull();
    } finally {
      await surrenderAttempt(lease);
    }
    expect(await slots(a)).toBe(0);
  });
  it("admits one of eight duplicate requests, fences competing turns and claims the outbox once", async () => {
    const owner = await taskOwner(),
      turnId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        acceptRun(owner, turnId.toUpperCase(), input),
      ),
    );
    const first = results[0]!;
    if (!("id" in first)) throw Error("unexpected replay");
    expect(
      results.filter((r) => "duplicate" in r && !r.duplicate),
    ).toHaveLength(1);
    expect(new Set(results.map((r) => "id" in r && r.id)).size).toBe(1);
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(1);
    expect(await slots(owner)).toBe(0);
    expect(await turn(owner)).toEqual([]);
    expect(await getActiveRunId(owner)).toEqual({ id: first.id, turnId });
    expect(await deleteChatThreadForUser({ ...owner, onlyIfEmpty: true })).toBe(
      false,
    );
    expect(
      await claimGenerationOperation(owner.userId, "chat", owner.threadId, 30),
    ).toBeNull();
    await expect(
      appendChatMessagesToThread({
        ...owner,
        messages: [{ role: "user", content: "compete" }],
      }),
    ).rejects.toThrow("task");
    await expect(
      acceptRun(owner, turnId, { ...input, budgetMinutes: 60 }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(acceptRun(owner, randomUUID(), input)).rejects.toMatchObject({
      code: "conflict",
    });
    const claims = (
      await Promise.all([claimDispatches(first.id), claimDispatches(first.id)])
    ).flat();
    expect(claims).toHaveLength(1);
    await db().query(
      "UPDATE chat_runs SET recover_at=now(),delivery_until=NULL WHERE id=$1",
      [first.id],
    );
    expect(await claimDispatches(first.id)).toEqual(claims);
    const worker = { ...claims[0]!, workflowId: "first" };
    expect(await confirmDispatch(worker)).toBe(true);
    expect(await confirmDispatch({ ...worker, workflowId: "racing" })).toBe(
      false,
    );
    await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
      first.id,
    ]);
    const [restarted] = await claimDispatches(first.id);
    expect(restarted!.dispatchKey).not.toBe(worker.dispatchKey);
    expect(await confirmDispatch(worker)).toBe(false);
    expect(await loadWorkerRun(worker)).toBeNull();
  });
  it("leaves no run or dispatch after rejected quota or aborted acceptance", async () => {
    const owner = await taskOwner();
    await db().query(
      `INSERT INTO chat_request_budgets(bucket,window_start,requests)
      VALUES($1,date_trunc('hour',now()),30)`,
      [admissionLimits(owner.userId).principal],
    );
    await expect(acceptRun(owner, randomUUID(), input)).rejects.toMatchObject({
      code: "quota",
      rejection: { reason: "hourly" },
    });
    await expect(
      acceptRun(owner, randomUUID(), input, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await getActiveRunId(owner)).toBeNull();
    expect(await slots(owner)).toBe(0);
  });
  it("reuses the recorded pair and never charges a legacy retry", async () => {
    const owner = await taskOwner(),
      turnId = randomUUID();
    const messages = await appendChatMessagesToThread({
      ...owner,
      turnId,
      messages: [
        { role: "user", content: input.text },
        { role: "assistant", content: "Ready" },
      ],
    });
    expect(await acceptRun(owner, turnId, input)).toEqual({ replay: messages });
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(0);
  });
  it("retains the uncertain reservation, blocks stale writers, and releases the replacement slot", async () => {
    const a = await begin();
    const op = {
      kind: "decision",
      amount: { modelCalls: 1, inputTokens: 4000 },
    } as const;
    const leases = await Promise.allSettled([
      claimOperation(a.run, op),
      claimOperation(a.run, op),
    ]);
    expect(leases.filter((l) => l.status === "fulfilled")).toHaveLength(1);
    const one = leases.find((l) => l.status === "fulfilled")!.value;
    expect(await isAttemptCurrent(one)).toBe(true);
    expect(await slots(a)).toBe(1);
    await expire(a.id);
    expect(await isAttemptCurrent(one)).toBe(false);
    const two = await claimOperation(await a.read(), op);
    await expect(
      saveStep(one, { work: checked(a.run), message: "stale" }),
    ).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(one);
    expect(await slots(a)).toBe(1);
    await saveStep(two, {
      work: checked(a.run),
      usage: { inputTokens: 30 },
      message: "Reviewed",
    });
    expect((await a.read()).usage).toMatchObject({
      attempts: 2,
      modelCalls: 2,
      inputTokens: 4030,
    });
    expect(await slots(a)).toBe(0);
    const attempts = await db().query(
      "SELECT outcome FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation",
      [a.id],
    );
    expect(attempts.rows).toEqual([
      { outcome: "uncertain" },
      { outcome: "saved" },
    ]);
    expect((await getInferenceQuota(a.userId)).account.used).toBe(1);
  });
  it("saves a read proposal, recovers it once after loss, and keeps evidence separate from public progress", async () => {
    const a = await begin(),
      other = await taskOwner();
    const call = await claimOperation(a.run, { kind: "decision" });
    await saveStep(call, {
      message: "Reading",
      work: { ...a.run.work, next: "act", batch: call.generation },
      proposals: [
        {
          tool: "read_url",
          input: { url: "https://example.org" },
          callId: "call_1",
          effect: "read",
        },
      ],
    });
    const action = (await getActions(a.run))[0]!;
    expect(action.state).toBe("pending");
    const op = {
      kind: "read",
      amount: { pageReads: 1, storedBytes: 500 },
      actionId: action.id,
    } as const;
    await claimOperation(await a.read(), op);
    await expire(a.id);
    const lease = await claimOperation(await a.read(), op);
    const captured = {
      id: randomUUID(),
      status: 200,
      url: "https://example.org",
      title: "Example",
      passage: "Private excerpt.",
    };
    await saveStep(lease, {
      work: { ...a.run.work, next: "decide" },
      message: "One source read",
      action: { result: "private result", sources: [captured] },
    });
    expect((await getActions(a.run))[0]).toMatchObject({
      state: "succeeded",
      result: "private result",
    });
    expect(await readSources(a.run)).toMatchObject([captured]);
    expect((await a.read()).usage.pageReads).toBe(2);
    expect(JSON.stringify(await getRunSnapshot(a.userId, a.id))).not.toMatch(
      /excerpt|private result|workflowId|dispatchKey/i,
    );
    expect(await getRunEvents(other.userId, a.id, 0)).toBeNull();
    expect(await getRunSnapshot(other.userId, a.id)).toBeNull();
    expect(await readSources({ ...a.run, userId: other.userId })).toEqual([]);
    expect(await getActions({ ...a.run, userId: other.userId })).toEqual([]);
    await expect(claimOperation(await a.read(), op)).rejects.toMatchObject({
      code: "stale",
    });
    const events = await getRunEvents(a.userId, a.id, 1);
    expect(events?.events.map((e) => e.seq)).toEqual([2, 3]);
    await db().query("DELETE FROM chat_run_events WHERE run_id=$1 AND seq=1", [
      a.id,
    ]);
    await expect(getRunEvents(a.userId, a.id, 0)).rejects.toMatchObject({
      code: "stale",
    });
    await expect(getRunEvents(a.userId, a.id, 8)).rejects.toMatchObject({
      code: "stale",
    });
  });
  it("shows researchers only as labels, counts and listed hosts, with a status that follows the delegation", async () => {
    const a = await begin();
    const decision = await claimOperation(a.run, { kind: "decision" });
    await saveStep(decision, {
      message: "Delegating",
      work: { ...a.run.work, next: "act", batch: decision.generation },
      proposals: [
        { tool: "delegate_research", input: {}, callId: "delegate", effect: "read" },
      ],
    });
    const [delegation] = await getActions(a.run);
    expect(await getRunSnapshot(a.userId, a.id)).not.toHaveProperty("researchers");
    const childId = randomUUID();
    const listed = { products: 4, unreadable: [] as string[] };
    const owner = [
      { ...listed, label: "Researcher 1", status: "working", pagesRead: 3, unreadable: ["cadencehub.example.net"] },
      // Malformed or repeated entries are dropped, never shown.
      { ...listed, label: "Researcher 2", products: -1, pagesRead: 1 },
      { ...listed, label: "Researcher 2", pagesRead: 1.5 },
      { ...listed, label: "Researcher 2", pagesRead: 1, unreadable: ["-secret-", "b", "c", "d", "e", "f"] },
      { ...listed, label: "Researcher 2", pagesRead: 1, unreadable: "-secret-" },
      { ...listed, label: "Researcher 3 -secret-", pagesRead: 1 },
      { ...listed, label: "Researcher 1", pagesRead: 9 },
      "-secret-",
      null,
      // Unknown fields never reach the owner either, and a value that is not a bare host is
      // left out without hiding its researcher.
      {
        ...listed,
        label: "Researcher 2",
        status: "reported",
        pagesRead: 4,
        extra: "-secret- note",
        unreadable: ["slotwise.example/plans-private-path", "x".repeat(81), 42, "", "-secret- host"],
      },
    ];
    const receipt = {
      kind: "research-v1",
      goalVersion: 1,
      children: [
        {
          id: childId,
          ordinal: 1,
          sites: ["slotwise.example"],
          items: [{ name: "Slotwise -secret-", url: "https://slotwise.example/plans-private-path" }],
          rounds: 1,
          pending: ["https://slotwise.example/trial-private-path"],
        },
      ],
      retryAt: { "https://slotwise.example/plans-private-path": "2026-12-15T10:00:00Z" },
      inflight: { generation: 3, stage: "decide", child: 1, reservations: {} },
      owner,
    };
    const set = (values: string) =>
      db().query(`UPDATE chat_run_actions SET ${values} WHERE run_id=$1 AND id=$2`, [
        a.id,
        delegation!.id,
      ]);
    // Only a delegation's research record is projected.
    await db().query("UPDATE chat_run_actions SET receipt_json=$3 WHERE run_id=$1 AND id=$2", [
      a.id,
      delegation!.id,
      JSON.stringify({ ...receipt, kind: "other" }),
    ]);
    expect(await getRunSnapshot(a.userId, a.id)).not.toHaveProperty("researchers");
    await db().query("UPDATE chat_run_actions SET receipt_json=$3 WHERE run_id=$1 AND id=$2", [
      a.id,
      delegation!.id,
      JSON.stringify(receipt),
    ]);
    const researchers = async () => {
      const snapshot = await getRunSnapshot(a.userId, a.id);
      const text = JSON.stringify(snapshot);
      expect(text).not.toMatch(/-secret-|private-path|inflight|retryAt|savedGeneration/);
      expect(text).not.toContain(childId);
      return snapshot?.researchers;
    };
    expect(await researchers()).toEqual([
      { label: "Researcher 1", status: "working", products: 4, pagesRead: 3, unreadable: ["cadencehub.example.net"] },
      { label: "Researcher 2", status: "working", products: 4, pagesRead: 4, unreadable: [] },
    ]);
    // Every host the projection can take from a listed address is shown as it was parsed.
    const hosts = [
      "https://my_store.example.com/pricing",
      "https://[2001:db8::1]/pricing",
      "https://bücher.example/preise",
      "https://a~b.example.com/plans",
      "https://203.0.113.7/pricing",
    ].map((url) => hostOf(url));
    expect(hosts).toEqual([
      "my_store.example.com",
      "[2001:db8::1]",
      "xn--bcher-kva.example",
      "a~b.example.com",
      "203.0.113.7",
    ]);
    const projected = [
      { ...listed, label: "Researcher 1", pagesRead: 2, unreadable: hosts },
      {
        ...listed,
        label: "Researcher 2",
        pagesRead: 1,
        unreadable: [
          "-secret-@my_store.example.com",
          "my_store.example.com:8443",
          "https://my_store.example.com",
          "[2001:db8::1]/plans-private-path",
          "slotwise.example?plan=-secret-",
        ],
      },
    ];
    // Each researcher's entry as the delegation wrote it: "working" while it runs, "reported"
    // once its report was built, or (before any stage) no status at all.
    const entries = (...statuses: (string | undefined)[]) =>
      db().query(
        "UPDATE chat_run_actions SET receipt_json=jsonb_set(receipt_json,'{owner}',$3::jsonb) WHERE run_id=$1 AND id=$2",
        [
          a.id,
          delegation!.id,
          JSON.stringify(
            projected.map((entry, i) =>
              statuses[i] === undefined
                ? entry
                : { ...entry, status: statuses[i] },
            ),
          ),
        ],
      );
    await entries();
    expect(await researchers()).toEqual([
      { label: "Researcher 1", status: "working", products: 4, pagesRead: 2, unreadable: hosts },
      { label: "Researcher 2", status: "working", products: 4, pagesRead: 1, unreadable: [] },
    ]);
    const shown = async () => (await researchers())?.map((r) => r.status);
    for (const [state, written, status] of [
      ["executing", ["working", "working"], ["working", "working"]],
      // A delegation still running reads working whatever its entries say.
      ["pending", ["reported", "reported"], ["working", "working"]],
      ["succeeded", ["reported", "reported"], ["reported", "reported"]],
      // failure() builds a report too.
      ["failed", ["reported", "reported"], ["reported", "reported"]],
      // Each researcher reads reported only where its own entry says its report was built.
      ["succeeded", ["reported", "working"], ["reported", "stopped"]],
      // Denied at dispatch after a stage (A34), or ended with no report saved: the receipt it kept
      // says working, or nothing, so no report is claimed.
      ["failed", ["working", "working"], ["stopped", "stopped"]],
      ["failed", [undefined, undefined], ["stopped", "stopped"]],
      ["denied", ["working", "working"], ["stopped", "stopped"]],
      // Stopped at the current goal.
      ["obsolete", ["working", "working"], ["stopped", "stopped"]],
    ] as const) {
      await set(`state='${state}'`);
      await entries(...written);
      expect(await shown(), `${state} ${written.join()}`).toEqual(status);
    }
    // A new direction supersedes the delegation it made obsolete.
    await set("state='pending'");
    await entries("working", "working");
    await submitCommand(a.userId, a.id, {
      commandId: randomUUID(),
      expectedVersion: (await a.read()).version,
      action: { type: "steer", text: "Only products with a confirmed free trial" },
    });
    expect((await getActions(a.run))[0]?.state).toBe("obsolete");
    expect((await getRunSnapshot(a.userId, a.id))?.goalVersion).toBe(2);
    expect(await shown()).toEqual(["superseded", "superseded"]);
    // So is any delegation from before the update, one that reported included: its researchers
    // read "before your update", as an earlier job does.
    for (const [state, written] of [
      ["succeeded", ["reported", "reported"]],
      ["failed", ["reported", "reported"]],
      ["failed", ["working", "working"]],
      ["denied", [undefined, undefined]],
      ["pending", ["working", "working"]],
    ] as const) {
      await set(`state='${state}'`);
      await entries(...written);
      expect(await shown(), `${state} ${written.join()}`).toEqual([
        "superseded",
        "superseded",
      ]);
    }
    // A record with no well-formed researcher shows none.
    await set(`receipt_json=jsonb_set(receipt_json,'{owner}','[{"label":"Researcher 1"}]')`);
    expect(await getRunSnapshot(a.userId, a.id)).not.toHaveProperty("researchers");
  });
  it("publishes only the exact checked bytes once, including after a lost final response", async () => {
    const a = await begin(),
      other = await taskOwner();
    const file = await generateChatFile({
      format: "txt",
      name: "comparison",
      content: "Checked text.",
    });
    const decision = await claimOperation(a.run, { kind: "decision" });
    await saveStep(decision, {
      message: "Drafting",
      work: { ...a.run.work, batch: decision.generation, next: "act" },
      proposals: [
        {
          tool: "create_file",
          input: { name: "comparison" },
          callId: "file",
          effect: "draft",
        },
      ],
    });
    const [action] = await getActions(a.run);
    const drafting = await claimOperation(await a.read(), {
      kind: "draft",
      amount: { draftRevisions: 1, storedBytes: 1000 },
      actionId: action!.id,
    });
    await saveStep(drafting, {
      message: "Draft saved",
      work: { ...a.run.work, next: "verify" },
      action: { result: "saved", drafts: [{ file }] },
    });
    const [ref] = await latestDrafts(a.run);
    expect((await openDraft(a.run, file.id))?.data.toString()).toBe(
      "Checked text.",
    );
    expect(
      await openDraft({ ...a.run, userId: other.userId }, file.id),
    ).toBeNull();
    expect(await getChatFileForUser(a.userId, a.threadId, file.id)).toBeNull();
    const review = await claimOperation(await a.read(), { kind: "review" });
    const work = checked(a.run, [ref!]);
    await saveStep(review, { work, message: "Checked" });
    const finish = await claimOperation(await a.read(), { kind: "finish" });
    const pair = await settleRun(finish, { status: "completed" });
    expect((await settleRun(finish, { status: "completed" })).stored).toEqual(
      pair.stored,
    );
    expect(pair.stored.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(pair.stored[1]!.files?.[0]?.id).toBe(file.id);
    expect(
      (
        await getChatFileForUser(a.userId, a.threadId, file.id)
      )?.data.toString(),
    ).toBe(file.text);
    expect(
      await getChatFileForUser(other.userId, a.threadId, file.id),
    ).toBeNull();
    expect(
      (await getChatTurnByTurnId(a.userId, a.threadId, a.turnId))?.map(
        (m: ChatMessageRecord) => m.id,
      ),
    ).toEqual(pair.stored.map((m) => m.id));
    expect((await getRunSnapshot(a.userId, a.id))?.status).toBe("completed");
    expect(await turn(a)).toHaveLength(2);
    expect(await getActiveRunId(a)).toBeNull();
    expect(await acceptRun(a, a.turnId, input)).toMatchObject({
      id: a.id,
      duplicate: true,
    });
    await expect(
      acceptRun(a, a.turnId, { ...input, text: "Different question" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("rejects incomplete, falsified, version-stale and missing files even after review", async () => {
    const a = await begin();
    const w = checked(a.run);
    expect(allChecked(w, 1)).toBe(true);
    expect(allChecked({ ...w, checks: [] }, 1)).toBe(false);
    expect(allChecked({ ...w, requirements: [] }, 1)).toBe(false);
    expect(allChecked({ ...w, reviewedDigest: "old" }, 1)).toBe(false);
    expect(
      allChecked({ ...w, candidate: { ...w.candidate!, text: "Changed" } }, 1),
    ).toBe(false);
    expect(allChecked(w, 2)).toBe(false);
    const fake = {
      id: randomUUID(),
      fileId: randomUUID(),
      revision: 1,
      name: "absent",
      mediaType: "text/plain",
      digest: "a".repeat(64),
      size: 2,
    };
    await saveStep(await claimOperation(a.run, { kind: "verify" }), {
      message: "Check",
      work: checked(a.run, [fake]),
    });
    const lease = await claimOperation(await a.read(), { kind: "finish" });
    await expect(
      settleRun(lease, { status: "completed" }),
    ).rejects.toMatchObject({ code: "unverified" });
    expect(await turn(a)).toHaveLength(0);
    await settleRun(lease, {
      status: "blocked",
      reason: "The download is missing.",
    });
    expect((await turn(a))[1].content).not.toContain("Checked");
  });
  it("records a steering change once and lets a stale Stop win over checked work", async () => {
    const a = await begin();
    const verifying = await claimOperation(a.run, { kind: "review" });
    const steer = {
      commandId: randomUUID(),
      expectedVersion: 1,
      action: { type: "steer", text: "Only a confirmed trial" } as const,
    };
    const ack = await submitCommand(a.userId, a.id, steer);
    expect(ack).toMatchObject({ seq: 1, appliedVersion: 2 });
    expect(await submitCommand(a.userId, a.id, steer)).toEqual({
      ...ack,
      duplicate: true,
    });
    await expect(
      submitCommand(a.userId, a.id, { ...steer, action: { type: "stop" } }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(submitCommand("foreign", a.id, steer)).rejects.toMatchObject({
      code: "gone",
    });
    await expect(
      saveStep(verifying, { work: checked(a.run), message: "Obsolete" }),
    ).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(verifying);
    const update = await a.read();
    expect(update.goalVersion).toBe(2);
    expect(update.work.amendments).toEqual([steer.action.text]);
    expect(update.work.checks).toEqual([]);
    await saveStep(await claimOperation(update, { kind: "review" }), {
      work: checked(update),
      message: "Ready",
    });
    const lease = await claimOperation(await a.read(), { kind: "finish" });
    await submitCommand(a.userId, a.id, {
      commandId: randomUUID(),
      expectedVersion: 1,
      action: { type: "stop" },
    });
    await expect(
      settleRun(lease, { status: "completed" }),
    ).rejects.toMatchObject({ code: "stale" });
    await surrenderAttempt(lease);
    const ending = await claimOperation(await a.read(), { kind: "finish" });
    await settleRun(ending, {
      status: "cancelled",
      reason: "You stopped this task.",
    });
    const pair = await turn(a);
    expect(pair).toHaveLength(2);
    expect(pair[0].content).toContain(steer.action.text);
    expect(pair[1].content).toContain("Cancelled");
    expect(await slots(a)).toBe(0);
  });
  it("freezes time only for the owner and promotes one queued question under the final lock", async () => {
    const a = await begin();
    const issue = (type: "pause" | "resume", expectedVersion: number) =>
      submitCommand(a.userId, a.id, {
        commandId: randomUUID(),
        expectedVersion,
        action: { type },
      });
    await issue("pause", 1);
    const paused = await a.read();
    await expect(
      claimOperation(paused, { kind: "decision" }),
    ).rejects.toMatchObject({ code: "stale" });
    await db().query(
      "UPDATE chat_runs SET frozen_at=frozen_at-interval '1 hour',deadline_at=deadline_at-interval '1 hour' WHERE id=$1",
      [a.id],
    );
    expect((await a.read()).remainingMs).toBe(paused.remainingMs);
    await issue("resume", 2);
    const running = await a.read();
    expect(Math.abs(running.remainingMs - paused.remainingMs)).toBeLessThan(
      3000,
    );
    const lease = await claimOperation(running, { kind: "finish" });
    const queue = {
      commandId: randomUUID(),
      expectedVersion: 3,
      action: { type: "queue_next", text: "Separate question" } as const,
    };
    await submitCommand(a.userId, a.id, queue);
    await submitCommand(a.userId, a.id, queue);
    expect((await getRunSnapshot(a.userId, a.id))?.queued).toBe(
      queue.action.text,
    );
    const { nextId } = await settleRun(lease, {
      status: "blocked",
      reason: "Needs more evidence.",
    });
    expect((await getActiveRunId(a))?.id).toBe(nextId);
    expect((await getRunSnapshot(a.userId, nextId!))?.input.text).toBe(
      queue.action.text,
    );
    expect((await getInferenceQuota(a.userId)).account.used).toBe(2);
    expect(await claimDispatches(nextId!)).toHaveLength(1);
  });
  it.each(["thread", "account"])(
    "prevents recreation after deleting the %s during a read",
    async (kind) => {
      const a = await begin();
      const lease = await claimOperation(a.run, {
        kind: "read",
        amount: { pageReads: 1 },
      });
      if (kind === "thread")
        expect(await deleteChatThreadForUser(a)).toBe(true);
      else await deleteAccountForUser(a.userId);
      expect(await loadWorkerRun(a.worker)).toBeNull();
      await expect(
        saveStep(lease, { message: "late", work: a.run.work }),
      ).rejects.toMatchObject({ code: "gone" });
      await expect(acceptRun(a, a.turnId, input)).rejects.toMatchObject({
        code: "gone",
      });
      expect(await getRunSnapshot(a.userId, a.id)).toBeNull();
      expect(await isAttemptCurrent(lease)).toBe(false);
    },
  );
});
