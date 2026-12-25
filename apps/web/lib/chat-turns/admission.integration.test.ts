import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { beforeEach, afterEach, expect, it } from "vitest";
import { seedTurn } from "./test-turns";

// admit_chat_turn and claim_chat_turn_slot (migration 044) against real SQL, with the limits the
// unified chat plan sets (section 12.2), including callers that race.

const LIMITS = {
  accountRuns: 3,
  serviceRuns: 32,
  accountSlots: 4,
  serviceSlots: 8,
  backgroundSlots: 2,
};
type Slot = {
  admitted: boolean;
  renewed: boolean;
  active: number;
  own: number;
  own_background: number;
};
const principal = () => randomUUID().replaceAll("-", "").repeat(2);

async function slot(
  who: string,
  background = false,
  token = randomUUID(),
  ttl = 60,
) {
  const { rows } = await db().query<Slot>(
    "SELECT * FROM claim_chat_turn_slot($1,$2,$3,$4,$5,$6,$7)",
    [
      who,
      token,
      ttl,
      background,
      LIMITS.accountSlots,
      LIMITS.serviceSlots,
      LIMITS.backgroundSlots,
    ],
  );
  return { ...rows[0]!, token };
}
const legacyTask = async (who: string) =>
  (
    await db().query<{ admitted: boolean }>(
      "SELECT admitted FROM claim_chat_slot($1,$2,60,4,8,2,4)",
      [who, randomUUID()],
    )
  ).rows[0]!.admitted;
const interactive = async (who: string) =>
  (
    await db().query<{ admitted: boolean }>(
      "SELECT admitted FROM claim_chat_admission($1,$2,1000,4,100000,8)",
      [who, randomUUID()],
    )
  ).rows[0]!.admitted;
const admittedCount = (results: { admitted: boolean }[]) =>
  results.filter((result) => result.admitted).length;

database("unified turn admission", () => {
  setupTaskDatabase();
  const threads: string[] = [];
  async function ownThread(userId?: string) {
    const owner = await taskOwner();
    if (userId)
      await db().query("UPDATE chat_threads SET user_id=$2 WHERE id=$1", [
        owner.threadId,
        userId,
      ]);
    threads.push(owner.threadId);
    return { ...owner, ...(userId ? { userId } : {}) };
  }
  /** Acceptance as a transaction: the run first, then its admission, then the commit. */
  async function acceptTurn(threadId: string, limits = LIMITS) {
    const client = await db().connect();
    try {
      await client.query("BEGIN");
      const run = await seedTurn(client, threadId);
      const { rows } = await client.query<{
        admitted: boolean;
        own: number;
        active: number;
      }>("SELECT * FROM admit_chat_turn($1,$2,$3)", [
        run.id,
        limits.accountRuns,
        limits.serviceRuns,
      ]);
      await client.query(rows[0]!.admitted ? "COMMIT" : "ROLLBACK");
      return { ...rows[0]!, id: run.id };
    } finally {
      client.release();
    }
  }
  beforeEach(async () => {
    await db().query("TRUNCATE chat_admissions");
  });
  afterEach(async () => {
    await db().query("DELETE FROM chat_threads WHERE id=ANY($1::uuid[])", [
      threads.splice(0),
    ]);
    await db().query("TRUNCATE chat_admissions");
  });

  it("admits three active turns of an account from five threads accepting at once", async () => {
    const first = await ownThread();
    const others = await Promise.all(
      Array.from({ length: 4 }, () => ownThread(first.userId)),
    );
    const results = await Promise.all(
      [first, ...others].map(({ threadId }) => acceptTurn(threadId)),
    );
    expect(admittedCount(results)).toBe(3);
    const live = await db().query(
      `SELECT r.id FROM chat_runs r JOIN chat_threads t ON t.id=r.thread_id WHERE t.user_id=$1`,
      [first.userId],
    );
    expect(live.rowCount).toBe(3);
    // Another account is unaffected, and an ended or waiting turn counts as its state says.
    expect((await acceptTurn((await ownThread()).threadId)).admitted).toBe(
      true,
    );
    const kept = results.filter((result) => result.admitted);
    await db().query(
      `UPDATE chat_runs SET status='waiting',frozen_at=now(),lease_until=NULL,slot_token=NULL WHERE id=$1`,
      [kept[0]!.id],
    );
    const spare = await ownThread(first.userId);
    expect(await acceptTurn(spare.threadId)).toMatchObject({
      admitted: false,
      own: 4,
    });
    await db().query(
      `UPDATE chat_runs SET status='completed',completed_at=now(),frozen_at=NULL,assistant_message_id=gen_random_uuid() WHERE id=$1`,
      [kept[0]!.id],
    );
    expect(await acceptTurn(spare.threadId)).toMatchObject({
      admitted: true,
      own: 3,
    });
  });

  it("caps active turns service-wide, counts no task, and admits no unknown run or missing limit", async () => {
    const base = (
      await db().query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chat_runs WHERE runtime_version>=4 AND completed_at IS NULL",
      )
    ).rows[0]!.n;
    const limits = { ...LIMITS, serviceRuns: base + 2 };
    const task = await ownThread();
    await seedTurn(db(), task.threadId, "working", {
      runtime_version: 1,
      budget_minutes: 30,
      host: null,
    });
    const owners = [await ownThread(), await ownThread(), await ownThread()];
    const results = await Promise.all(
      owners.map(({ threadId }) => acceptTurn(threadId, limits)),
    );
    expect(admittedCount(results)).toBe(2);
    for (const args of [
      [randomUUID(), 3, 32],
      [results.find((result) => result.admitted)!.id, null, 32],
    ])
      expect(
        (await db().query("SELECT admitted FROM admit_chat_turn($1,$2,$3)", args))
          .rows,
      ).toEqual([{ admitted: false }]);
  });

  it("gives an account four slots and two in the background, however its callers race", async () => {
    const who = principal();
    const background = await Promise.all(
      Array.from({ length: 5 }, () => slot(who, true)),
    );
    expect(admittedCount(background)).toBe(2);
    const inline = await Promise.all(
      Array.from({ length: 5 }, () => slot(who)),
    );
    expect(admittedCount(inline)).toBe(2);
    expect(await slot(who)).toMatchObject({
      admitted: false,
      own: 4,
      own_background: 2,
    });
    // A free account slot is no use to a third background turn, but an inline one takes it.
    await db().query("DELETE FROM chat_admissions WHERE token=$1", [
      inline.find((result) => result.admitted)!.token,
    ]);
    expect((await slot(who, true)).admitted).toBe(false);
    expect((await slot(who)).admitted).toBe(true);
  });

  it("shares the account's and the service's slots with replies and tasks", async () => {
    const who = principal();
    expect(await interactive(who)).toBe(true);
    expect(await legacyTask(who)).toBe(true);
    expect((await slot(who)).admitted).toBe(true);
    expect((await slot(who, true)).admitted).toBe(true);
    expect((await slot(who)).admitted).toBe(false);
    // And the other way round: the older functions count the turn slots.
    expect(await interactive(who)).toBe(false);
    expect(await legacyTask(who)).toBe(false);

    const rest = await Promise.all(
      Array.from({ length: 7 }, () => slot(principal())),
    );
    expect(admittedCount(rest)).toBe(4);
    expect(await interactive(principal())).toBe(false);
  });

  it("renews its own live slot only, as the host that claimed it", async () => {
    const who = principal();
    const held = await slot(who, true);
    await slot(who, true);
    expect(await slot(who, true, held.token, 900)).toMatchObject({
      admitted: true,
      renewed: true,
      own: 2,
    });
    // Another owner, another host kind and the legacy claim cannot take the token over.
    expect((await slot(principal(), true, held.token)).admitted).toBe(false);
    expect((await slot(who, false, held.token)).admitted).toBe(false);
    expect(
      (
        await db().query(
          "SELECT admitted, renewed FROM claim_chat_slot($1,$2,60,4,8,2,4)",
          [who, held.token],
        )
      ).rows,
    ).toEqual([{ admitted: false, renewed: false }]);
    // An expired slot is gone: its token needs room like a new one.
    await db().query(
      "UPDATE chat_admissions SET expires_at=now()-interval '1 second' WHERE token=$1",
      [held.token],
    );
    await slot(who, true);
    expect(await slot(who, true, held.token)).toMatchObject({
      admitted: false,
      renewed: false,
    });
  });

  it("refuses a bad lifetime, a missing host and a stale snapshot", async () => {
    for (const ttl of [0, 901, null])
      await expect(
        slot(principal(), false, randomUUID(), ttl as number),
      ).rejects.toMatchObject({ code: "22023" });
    await expect(
      slot(principal(), null as unknown as boolean),
    ).rejects.toMatchObject({ code: "22023" });
    const client = await db().connect();
    try {
      for (const call of [
        "SELECT * FROM claim_chat_turn_slot('p',gen_random_uuid(),60,false,4,8,2)",
        "SELECT * FROM admit_chat_turn(gen_random_uuid(),3,32)",
      ]) {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await expect(client.query(call)).rejects.toMatchObject({
          code: "25000",
        });
        await client.query("ROLLBACK");
      }
    } finally {
      client.release();
    }
  });
});
