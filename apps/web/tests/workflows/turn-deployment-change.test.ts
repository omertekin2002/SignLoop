import { database, db, setupTaskDatabase } from "../../lib/chat-runs/test-database";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { createContractForUser } from "../../lib/server-db";
import {
  charges,
  expireLease,
  savedReply,
  startTurnApps,
  step,
  turnState,
  until,
  type TurnApps,
} from "./turn-app";

// Two `next start` processes are two deployments on one database. The second takes over a turn that
// the first was working on in the background. Needs a build, like turn-handoff.test.ts.

database("a deployment change in the middle of a turn", () => {
  setupTaskDatabase();
  let apps: TurnApps | null = null;
  afterEach(async () => {
    await apps?.close();
    apps = null;
    await db().query(
      `UPDATE chat_task_controls SET min_worker_contract=0, draining_deployments='{}', fenced_deployments='{}', note=NULL`,
    );
  });

  it("finishes once on the new deployment while the old one still tries", async () => {
    const turns = await startTurnApps();
    apps = turns;
    const token = "DEPLOY-" + randomUUID();
    await turns.register({
      token,
      script: {
        kind: "hold",
        at: 2,
        steps: [0, 1, 2, 3].map((n) => ({ say: `Note ${n}.`, ...step(`Item ${n}`) })),
        answer: "One answer.",
      },
    });
    // Both start now, to save time. The new one does nothing until the operator calls it.
    const [old, next] = await Promise.all([turns.launch("dpl_old"), turns.launch("dpl_new")]);
    const { id } = await turns.ask(old, `Survive a deploy. ${token}`);
    await turns.heldStep(token);
    // Into the background on the old deployment, where a Workflow step now holds it.
    await expireLease(id);
    expect((await old.sweep()).body).toMatchObject({ turns: { started: 1 } });
    await until(async () => {
      const state = await turnState(id);
      return state.host === "background" && state.leaseLive && turns.steps(token).length === 4;
    }, "a background segment on the old deployment");

    old.freeze();
    const fenced = await next.controls({ fence: "dpl_old" });
    expect(fenced).toMatchObject({ status: 200, body: { released: { leasesEnded: 1, schedulersReleased: 1 } } });
    await until(async () => turns.steps(token).length === 5, "the new deployment's segment");
    await turns.release(token);
    old.resume();
    await until(async () => (await turnState(id)).ended, "the turn to end");
    const settled = JSON.stringify(await db().query("SELECT to_jsonb(r) FROM chat_runs r WHERE id=$1", [id]).then(({ rows }) => rows));
    // Long enough for the old one to notice (it checks its lease every two seconds) and to do harm.
    await delay(4_000);
    expect(old.running()).toBe(true);
    expect(JSON.stringify((await db().query("SELECT to_jsonb(r) FROM chat_runs r WHERE id=$1", [id])).rows)).toBe(settled);

    const messages = await savedReply(turns.owner.threadId);
    expect(messages.map(({ content }) => content)).toEqual([`Survive a deploy. ${token}`, "One answer."]);
    const { turn } = messages[1]!.metadata as unknown as { turn: { commentary: { text: string }[] } };
    expect(turn.commentary.map(({ text }) => text)).toEqual(["Note 0.", "Note 1.", "Note 2.", "Note 3."]);
    const { rows } = await db().query<{ deployment: string; outcome: string }>(
      "SELECT worker_deployment AS deployment, outcome FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation",
      [id],
    );
    expect(rows).toEqual([
      { deployment: "dpl_old", outcome: "uncertain" },
      { deployment: "dpl_old", outcome: "uncertain" },
      { deployment: "dpl_new", outcome: "saved" },
    ]);
    const { rows: ends } = await db().query("SELECT 1 FROM chat_turn_events WHERE run_id=$1 AND kind='done'", [id]);
    expect(ends).toHaveLength(1);
    expect(await charges(turns.owner.userId)).toBe(1);
    expect([...old.leaked(), ...next.leaked()]).toEqual([]);
  }, 180_000);

  it("does not repeat an approved change when its deployment is replaced right after it", async () => {
    const turns = await startTurnApps();
    apps = turns;
    const { id: contractId } = await createContractForUser({ userId: turns.owner.userId, title: "Lease" });
    await db().query("UPDATE contracts SET text_content='The rent is due monthly.' WHERE id=$1", [contractId]);
    const notes = async () =>
      (await db().query("SELECT open_questions, created_at, updated_at FROM contract_notes WHERE contract_id=$1", [contractId])).rows;
    const token = "APPROVED-" + randomUUID();
    const input = { contractId, acceptanceReasons: "", openQuestions: "Who pays?", expectedUpdatedAt: null };
    await turns.register({
      token,
      script: { kind: "hold", at: "answer", steps: [{ calls: [{ name: "save_notes", input }] }], answer: "The note is there." },
    });
    const env = { CHAT_TOOL_APPROVAL_SECRET: randomBytes(32).toString("hex") };
    const [old, next] = await Promise.all([turns.launch("dpl_old", env), turns.launch("dpl_new", env)]);
    const { id } = await turns.ask(old, `Note who pays. ${token}`);
    await until(async () => (await turnState(id)).status === "needs_input", "the request for approval");
    expect(await notes()).toEqual([]);
    const { rows: [action] } = await db().query<{ id: string }>("SELECT id FROM chat_run_actions WHERE run_id=$1", [id]);
    const answer = { commandId: randomUUID(), command: { type: "approval", operationId: action!.id, approved: true } };
    const resumed = await turns.request(old, `/api/chat/runs/${id}/commands`, answer);
    expect(resumed.status).toBe(200);
    // The change is made, and the old deployment waits for the model's last words.
    await turns.heldStep(token);
    const saved = await notes();
    expect(saved).toHaveLength(1);

    old.freeze();
    // Fencing ends the lease of the request the frozen process was serving, and sweeps.
    expect(await next.controls({ fence: "dpl_old" })).toMatchObject({ status: 200, body: { released: { leasesEnded: 1 } } });
    await until(async () => turns.steps(token).length === 3, "the new deployment's segment");
    // The answer sent again, now to the new deployment.
    expect((await turns.request(next, `/api/chat/runs/${id}/commands`, answer)).status).toBe(200);
    await turns.release(token);
    old.resume();
    await until(async () => (await turnState(id)).ended, "the turn to end");
    await delay(4_000);
    expect(await notes()).toEqual(saved);
    const { rows } = await db().query("SELECT state, approved FROM chat_run_actions WHERE run_id=$1", [id]);
    expect(rows).toEqual([{ state: "succeeded", approved: true }]);
    const messages = await savedReply(turns.owner.threadId);
    expect(messages.map(({ content }) => content)).toEqual([`Note who pays. ${token}`, "The note is there."]);
    expect((messages[1]!.metadata as unknown as { turn: { effects: object[] } }).turn.effects).toMatchObject([{ state: "succeeded" }]);
    expect([...old.leaked(), ...next.leaked()]).toEqual([]);
  }, 180_000);
});
