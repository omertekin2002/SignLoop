import { database, db, setupTaskDatabase } from "../../lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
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
    const old = await turns.launch("dpl_old");
    const { id } = await turns.ask(old, `Survive a deploy. ${token}`);
    await turns.heldStep(token);
    // Into the background on the old deployment, where a Workflow step now holds it.
    await expireLease(id);
    expect((await old.sweep()).body).toMatchObject({ turns: { started: 1 } });
    await until(async () => {
      const state = await turnState(id);
      return state.host === "background" && state.leaseLive && turns.steps(token).length === 4;
    }, "a background segment on the old deployment");

    const next = await turns.launch("dpl_new");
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
});
