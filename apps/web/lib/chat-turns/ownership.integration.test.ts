import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { admissionLimits } from "../inference-policy";
import {
  createContractForUser,
  claimStorageDeletions,
  deleteAccountForUser,
  deleteChatThreadForUser,
  deleteContractForUser,
} from "../server-db";
import type { Owner } from "../chat-runs/store";
import { countTurnData, insertRow, seedTurn, seedTurnData } from "./test-turns";

// Deletion of everything migrations 044-047 add for an owner, beside a second owner whose rows stay.

type Seeded = Owner & Awaited<ReturnType<typeof seedTurnData>>;

database("unified turn data ownership", () => {
  setupTaskDatabase();
  const seeded: Seeded[] = [];
  async function seed(owner?: Owner): Promise<Seeded> {
    owner ??= await taskOwner();
    const data = { ...owner, ...(await seedTurnData(db(), owner)) };
    seeded.push(data);
    const { principal } = admissionLimits(owner.userId);
    await db().query(
      "SELECT claim_chat_turn_slot($1,$2,60,false,100,100000,100)",
      [principal, data.run.slot_token],
    );
    return data;
  }
  const counts = (o: Seeded) => countTurnData(db(), o, o.run.id);
  const slots = async (o: Seeded) =>
    (
      await db().query("SELECT 1 FROM chat_admissions WHERE token=$1", [
        o.run.slot_token,
      ])
    ).rowCount;
  const outbox = async (o: Seeded) =>
    (
      await db().query(
        "SELECT storage_key AS key, backend FROM storage_deletions WHERE storage_key=$1",
        [o.objectKey],
      )
    ).rows;
  const machine = async (o: Seeded) =>
    (
      await db().query(
        "SELECT thread_id, due_at<=clock_timestamp() AS due FROM chat_sandbox_cleanup WHERE name=$1",
        [o.machine],
      )
    ).rows;

  afterEach(async () => {
    for (const o of seeded.splice(0)) {
      await db().query("DELETE FROM chat_threads WHERE id=$1", [o.threadId]);
      await db().query("DELETE FROM chat_admissions WHERE token=$1", [
        o.run.slot_token,
      ]);
      await db().query("DELETE FROM chat_sandbox_cleanup WHERE name=$1", [
        o.machine,
      ]);
      await db().query(
        "DELETE FROM storage_deletions WHERE storage_key=ANY($1::text[])",
        [[o.objectKey, o.uploadKey]],
      );
    }
  });

  it("deletes one thread's turn data, frees its slot, and queues its object and machine", async () => {
    const [a, b] = [await seed(), await seed()];
    const before = await counts(b);
    expect(Object.values(before).every((n) => n > 0)).toBe(true);
    expect(
      await deleteChatThreadForUser({ userId: b.userId, threadId: a.threadId }),
    ).toBe(false);
    expect(await counts(a)).toEqual(before);

    expect(await deleteChatThreadForUser(a)).toBe(true);
    const { pushSubscriptions, ...left } = await counts(a);
    // The subscription is the account's, not the thread's.
    expect(pushSubscriptions).toBe(1);
    expect(Object.values(left).every((n) => n === 0)).toBe(true);
    expect(await slots(a)).toBe(0);
    expect(await outbox(a)).toEqual([{ key: a.objectKey, backend: "r2" }]);
    expect(await machine(a)).toEqual([{ thread_id: null, due: true }]);
    // The upload's cleanup intent outlives its binding, so the object is still removed.
    expect(
      (
        await db().query("SELECT 1 FROM storage_deletions WHERE storage_key=$1", [
          a.uploadKey,
        ])
      ).rowCount,
    ).toBe(1);

    expect(await counts(b)).toEqual(before);
    expect(await slots(b)).toBe(1);
    expect(await outbox(b)).toEqual([]);
    expect(await machine(b)).toEqual([{ thread_id: b.threadId, due: false }]);
  });

  it("deletes an account's turn data, subscriptions and daily cell count, and no one else's", async () => {
    const [a, b] = [await seed(), await seed()];
    const bucket = (o: Seeded) =>
      "cells:" + admissionLimits(o.userId).principal;
    for (const o of [a, b])
      await db().query(
        "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES ($1,now(),1)",
        [bucket(o)],
      );
    const before = await counts(b);
    await deleteAccountForUser(a.userId, { keepLogin: true });
    expect(Object.values(await counts(a)).every((n) => n === 0)).toBe(true);
    expect(await slots(a)).toBe(0);
    expect(await outbox(a)).toEqual([{ key: a.objectKey, backend: "r2" }]);
    expect(await machine(a)).toEqual([{ thread_id: null, due: true }]);
    expect(
      (
        await db().query(
          "SELECT bucket FROM chat_request_budgets WHERE bucket=ANY($1::text[])",
          [[bucket(a), bucket(b)]],
        )
      ).rows,
    ).toEqual([{ bucket: bucket(b) }]);
    expect(await counts(b)).toEqual(before);
    await deleteAccountForUser(a.userId);
    // No subscription can be stored for an owner who is gone.
    await expect(
      insertRow(db(), "push_subscriptions", {
        user_id: a.userId,
        endpoint: "https://push.test/late",
        keys: "{}",
      }),
    ).rejects.toMatchObject({ code: "23503" });
    await db().query("DELETE FROM chat_request_budgets WHERE bucket=$1", [
      bucket(b),
    ]);
  });

  it("frees a focused turn's slot when its contract is deleted", async () => {
    const owner = await taskOwner();
    const contract = await createContractForUser({
      userId: owner.userId,
      title: "Services",
    });
    const run = await seedTurn(db(), owner.threadId, "working", {
      input_json: JSON.stringify({ text: "Review", focusContractId: contract.id }),
      focus_json: JSON.stringify({ contractId: contract.id }),
    });
    const { principal } = admissionLimits(owner.userId);
    await db().query(
      "SELECT claim_chat_turn_slot($1,$2,60,true,100,100000,100)",
      [principal, run.slot_token],
    );
    await deleteContractForUser({
      userId: owner.userId,
      contractId: contract.id,
    });
    expect(
      (
        await db().query(
          `SELECT (SELECT count(*) FROM chat_runs WHERE id=$1)::int AS runs,
            (SELECT count(*) FROM chat_admissions WHERE token=$2)::int AS slots`,
          [run.id, run.slot_token],
        )
      ).rows,
    ).toEqual([{ runs: 0, slots: 0 }]);
  });

  it("leaves another store's objects out of the Blob cleanup", async () => {
    const keys = ["blob-" + randomUUID(), "r2-" + randomUUID()] as const;
    await db().query(
      `INSERT INTO storage_deletions(storage_key,backend,available_at) VALUES ($1,'blob',to_timestamp(0)),($2,'r2',to_timestamp(0))`,
      [...keys],
    );
    const claimed = (await claimStorageDeletions(100)).map(
      (row) => row.storageKey,
    );
    expect(claimed).toContain(keys[0]);
    expect(claimed).not.toContain(keys[1]);
    await db().query(
      "DELETE FROM storage_deletions WHERE storage_key=ANY($1::text[])",
      [[...keys]],
    );
    // Other suites' rows were leased here too; give them back.
    await db().query(
      "UPDATE storage_deletions SET lease_token=NULL, lease_until=NULL WHERE storage_key=ANY($1::text[])",
      [claimed],
    );
  });
});
