import { database, db, setupTaskDatabase } from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { TASK_WORKER_CONTRACT } from "../chat-runs/runtime-fence";
import { admissionLimits } from "../inference-policy";
import { createContractForUser, getChatThreadByIdForUser } from "../server-db";
import { acceptTurn } from "./accept";
import { encodeStep, loadSteps } from "./bodies";
import { continueTurn, stopTurn } from "./commands";
import { turnFromCheckpoint } from "./fold";
import {
  appendTurnEvents,
  checkpointTurn,
  isLeaseCurrent,
  parkTurn,
  renewTurn,
  TurnContractError,
} from "./lease";
import { savePlanUnderLease } from "./plan";
import { settleTurn } from "./settle";
import { eventsOf, turnOwner, turnRowOf } from "./test-host";
import {
  newTurnWork,
  TurnError,
  TurnFencedError,
  type TurnCheckpoint,
  type TurnLease,
  type TurnOwner,
  type TurnWork,
} from "./types";

// Who may write to a turn, against real SQL and real races.

const checkpoint = (steps: string[][]): TurnCheckpoint => ({
  step: steps.length,
  steps,
  answerText: "",
  commentary: [],
  toolActivity: [],
  effortTrail: [],
  files: [],
  plan: null,
  state: { webSearch: null, readSources: [], contractEvidence: [], freshResearch: false },
  model: "scripted",
  provider: "test",
  throughSeq: 0,
});
const step = (text: string) =>
  encodeStep({ messages: [{ role: "assistant", content: text }], evidence: [text], shownUrls: [] });
const delta = (text: string) => ({ type: "delta", step: 0, text }) as const;

database("a turn's lease", () => {
  setupTaskDatabase();
  const owners: TurnOwner[] = [];
  async function accepted() {
    const owner = await turnOwner();
    owners.push(owner);
    const turn = await acceptTurn(owner, randomUUID(), { text: "Question", fileIds: [], level: "auto" });
    if (turn.kind !== "accepted") throw new Error(turn.kind);
    return { ...turn, owner };
  }
  type Accepted = Awaited<ReturnType<typeof accepted>>;
  const liveTurn = (turn: Accepted) =>
    turnFromCheckpoint({
      id: turn.lease.id, turnId: turn.lease.turnId, userMessageId: turn.userMessage.id, status: "working",
      level: "instant", segment: 1, startedAt: new Date(), activeMs: 0, leaseLive: true, checkpoint: null,
    });
  const end = (turn: Accepted, text = "Answer") => ({
    status: "completed" as const,
    work: newTurnWork(),
    turn: { ...liveTurn(turn), answerText: text },
  });
  const save = (lease: TurnLease, work: Partial<TurnWork> = {}) => {
    const bodies = step("One");
    return checkpointTurn(lease, {
      work: { ...newTurnWork(), checkpoint: checkpoint([bodies.map((b) => b.digest)]), ...work },
      events: [delta("One")],
      bodies,
      files: [],
      images: [],
    });
  };
  const expire = (id: string) =>
    db().query("UPDATE chat_runs SET lease_until=clock_timestamp() WHERE id=$1", [id]);
  const secondsLeft = async (id: string) =>
    (await db().query("SELECT extract(epoch FROM lease_until-clock_timestamp())::float8 AS left, extract(epoch FROM recover_at-lease_until)::float8 AS grace FROM chat_runs WHERE id=$1", [id])).rows[0];
  const slots = async (o: TurnOwner) =>
    (await db().query("SELECT 1 FROM chat_admissions WHERE principal=$1", [admissionLimits(o.userId).principal])).rowCount;
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const { userId } of owners.splice(0)) {
      await db().query("DELETE FROM chat_threads WHERE user_id=$1", [userId]);
      await db().query("DELETE FROM chat_admissions WHERE principal=$1", [
        admissionLimits(userId).principal,
      ]);
    }
  });

  it("is held by a request host without a Workflow run, and a checkpoint or a renewal extends it", async () => {
    const { lease } = await accepted();
    const row = await turnRowOf(lease.id);
    expect(row).toMatchObject({ workflow_id: null, host: "request", lease_generation: 1, slot_token: lease.slot });
    expect(await isLeaseCurrent(lease)).toBe(true);
    const shorten = () =>
      db().query("UPDATE chat_runs SET lease_until=clock_timestamp()+interval '5 seconds' WHERE id=$1", [lease.id]);
    for (const extend of [() => renewTurn(lease), () => save(lease)]) {
      await shorten();
      await extend();
      const { left, grace } = await secondsLeft(lease.id);
      expect(left).toBeGreaterThan(115);
      expect(grace).toBeCloseTo(15, 0);
    }
    const attempt = await db().query(
      "SELECT worker_contract AS contract, worker_deployment AS deployment, outcome FROM chat_run_attempts WHERE run_id=$1",
      [lease.id],
    );
    expect(attempt.rows).toEqual([{ contract: TASK_WORKER_CONTRACT, deployment: "local", outcome: null }]);
  });

  it("saves a step's events, results and checkpoint together, and stores each result once", async () => {
    const { lease } = await accepted();
    expect(await save(lease)).toEqual({ seq: 2, inbox: 0 });
    await save(lease);
    const row = await turnRowOf(lease.id);
    const { steps, throughSeq } = (row.work_json as unknown as TurnWork).checkpoint!;
    expect(throughSeq).toBe(3);
    expect((await db().query("SELECT 1 FROM chat_turn_bodies WHERE run_id=$1", [lease.id])).rowCount).toBe(1);
    expect(await loadSteps(lease.id, steps)).toEqual({
      messages: [{ role: "assistant", content: "One" }], evidence: ["One"], shownUrls: [],
    });
    // A body the checkpoint cannot save leaves no events either.
    await expect(
      checkpointTurn(lease, {
        work: { ...newTurnWork(), checkpoint: checkpoint([]) },
        events: [delta("Lost")],
        bodies: [{ digest: "0".repeat(64), body: "wrong digest" }],
        files: [],
        images: [],
      }),
    ).rejects.toThrow();
    expect(await eventsOf(lease.id)).toHaveLength(3);
  });

  it("refuses every write once the lease has run out, and never revives it", async () => {
    const turn = await accepted();
    const { lease } = turn;
    await save(lease);
    const before = await eventsOf(lease.id);
    await expire(lease.id);
    expect(await isLeaseCurrent(lease)).toBe(false);
    expect(await renewTurn(lease)).toBeNull();
    for (const write of [
      () => appendTurnEvents(lease, [delta("Late")]),
      () => save(lease),
      () => parkTurn(lease, newTurnWork(), []),
      () => settleTurn(lease, end(turn)),
    ])
      await expect(write()).rejects.toBeInstanceOf(TurnFencedError);
    expect(await savePlanUnderLease(lease, [{ text: "Late", status: "pending" }])).toEqual({ status: "not_found" });
    expect(await eventsOf(lease.id)).toEqual(before);
    expect((await getChatThreadByIdForUser(turn.owner.userId, turn.owner.threadId))?.messages).toHaveLength(1);
  });

  it("fences the old host when another takes over, whose lease goes on unharmed", async () => {
    const turn = await accepted();
    await expire(turn.lease.id);
    const next = await continueTurn(turn.owner.userId, turn.lease.id, randomUUID());
    if (next.kind !== "claimed") throw new Error(next.kind);
    expect(next.lease).toMatchObject({ generation: 2, segment: 2 });
    await expect(appendTurnEvents(turn.lease, [delta("Zombie")])).rejects.toBeInstanceOf(TurnFencedError);
    await expect(settleTurn(turn.lease, end(turn))).rejects.toBeInstanceOf(TurnFencedError);
    expect(await renewTurn(turn.lease)).toBeNull();
    expect(await isLeaseCurrent(next.lease)).toBe(true);
    await appendTurnEvents(next.lease, [delta("Mine")]);
    expect(await slots(turn.owner)).toBe(1);
    const { rows } = await db().query("SELECT generation, outcome FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation", [turn.lease.id]);
    expect(rows).toEqual([{ generation: 1, outcome: "uncertain" }, { generation: 2, outcome: null }]);
  });

  it("refuses a worker of an older contract or a draining deployment", async () => {
    const turn = await accepted();
    await expire(turn.lease.id);
    try {
      await db().query("SELECT set_chat_task_controls(p_drain => 'local')");
      await expect(
        continueTurn(turn.owner.userId, turn.lease.id, randomUUID()),
      ).rejects.toEqual(new TurnError("closed"));
    } finally {
      await db().query("SELECT set_chat_task_controls(p_restore => 'local')");
    }
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('signloop.task_contract','3',true), set_config('signloop.task_deployment','dpl_old',true)");
      await expect(
        client.query("INSERT INTO chat_run_attempts(run_id,generation,operation,reservation) VALUES ($1,9,'segment','{}')", [turn.lease.id]),
      ).rejects.toMatchObject({ constraint: "chat_task_worker_fence" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("gives a turn one end when Stop, a renewal and the answer race", async () => {
    const ends = new Set<string>();
    for (let round = 0; round < 12; round++) {
      const turn = await accepted();
      const stop = () => stopTurn(turn.owner.userId, turn.lease.id, randomUUID());
      const answer = () => settleTurn(turn.lease, end(turn)).catch((error: unknown) => error);
      const [first, second, , third] = await Promise.all(
        round % 2 ? [stop(), answer(), renewTurn(turn.lease), stop()] : [answer(), stop(), renewTurn(turn.lease), stop()],
      );
      const row = await turnRowOf(turn.lease.id);
      const status = String(row.status);
      ends.add(status);
      const settled = round % 2 ? second : first;
      if (status === "completed") expect(settled).toHaveProperty("message");
      else expect(settled).toBeInstanceOf(TurnFencedError);
      expect(third).toMatchObject({ status });
      const messages = (await getChatThreadByIdForUser(turn.owner.userId, turn.owner.threadId))!.messages;
      expect(messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
      expect((await eventsOf(turn.lease.id)).filter(({ kind }) => kind === "done")).toHaveLength(1);
      expect(await slots(turn.owner)).toBe(0);
      expect(row).toMatchObject({ lease_until: null, slot_token: null });
      expect(await renewTurn(turn.lease)).toBeNull();
    }
    expect([...ends].every((status) => ["completed", "cancelled"].includes(status))).toBe(true);
  });

  it("stops a waiting turn from its checkpoint, without a host", async () => {
    const turn = await accepted();
    const work = { ...newTurnWork(), checkpoint: { ...checkpoint([]), commentary: [{ step: 0, text: "Looked it up." }] } };
    await parkTurn(turn.lease, work, []);
    expect(await slots(turn.owner)).toBe(0);
    await stopTurn(turn.owner.userId, turn.lease.id, randomUUID());
    const [, reply] = (await getChatThreadByIdForUser(turn.owner.userId, turn.owner.threadId))!.messages;
    expect(reply).toMatchObject({
      interrupted: "stopped",
      turn: { status: "cancelled", commentary: [{ text: "Looked it up." }] },
    });
    await expect(
      continueTurn(turn.owner.userId, turn.lease.id, randomUUID()),
    ).rejects.toEqual(new TurnError("stale"));
  });

  it("waits for a contract's deletion under way, then refuses to save what quoted it", async () => {
    const turn = await accepted();
    const contract = await createContractForUser({ userId: turn.owner.userId, title: "Lease" });
    await save(turn.lease, { contracts: [contract.id] });
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM application_users WHERE id=$1 FOR UPDATE", [turn.owner.userId]);
      await client.query("DELETE FROM contracts WHERE id=$1", [contract.id]);
      const saving = save(turn.lease, { contracts: [contract.id] }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await client.query("COMMIT");
      expect(await saving).toBeInstanceOf(TurnContractError);
    } finally {
      client.release();
    }
    expect(await eventsOf(turn.lease.id)).toHaveLength(2);
  });

  it("counts the calls of a lost step as spent", async () => {
    const turn = await accepted();
    const tool = (id: string, name: "search_web" | "read_url", status: "running" | "complete") =>
      ({ type: "tool", activity: { id, tool: name, query: "q", status } }) as const;
    await save(turn.lease);
    await appendTurnEvents(turn.lease, [
      tool("a", "search_web", "running"), tool("a", "search_web", "complete"),
      tool("b", "search_web", "running"), tool("c", "read_url", "running"),
    ]);
    await expire(turn.lease.id);
    const next = await continueTurn(turn.owner.userId, turn.lease.id, randomUUID());
    if (next.kind !== "claimed") throw new Error(next.kind);
    expect(next.work).toMatchObject({ faults: 1, usage: { modelCalls: 2, searches: 2, pageReads: 1 } });
    expect((await turnRowOf(turn.lease.id)).work_json).toEqual(next.work);
    // The next host is lost too, before it saved anything. Only its own call is added.
    await appendTurnEvents(next.lease, [tool("d", "search_web", "running")]);
    await expire(turn.lease.id);
    const third = await continueTurn(turn.owner.userId, turn.lease.id, randomUUID());
    if (third.kind !== "claimed") throw new Error(third.kind);
    expect(third.work).toMatchObject({ faults: 2, usage: { modelCalls: 3, searches: 3, pageReads: 1 } });
  });
});
