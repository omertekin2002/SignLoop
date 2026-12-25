import { database, db, setupTaskDatabase } from "../../lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import type { CompiledApp } from "./compiled-app";
import {
  callsStarted,
  charges,
  expireLease,
  savedReply,
  startTurnApps,
  step,
  turnState,
  until,
  type TurnApps,
} from "./turn-app";

// A unified turn whose request host is killed, on the production build: the compiled Workflow, its
// local world and real processes. Needs a build and a password-protected disposable database.

const STEPS = 10;
/** SIGNLOOP_REAL_RECOVERY=1 waits for real leases instead of ending them: about five minutes. */
// eslint-disable-next-line turbo/no-undeclared-env-vars -- Set by hand for one run, outside Turbo.
const REAL = process.env.SIGNLOOP_REAL_RECOVERY === "1";

database("a turn whose request is killed", () => {
  setupTaskDatabase();
  let apps: TurnApps | null = null;
  afterEach(async () => {
    await apps?.close();
    apps = null;
  });

  /** Accepts a turn of ten steps, kills its host after the third and starts the app again. */
  async function killedAfterThree(turns: TurnApps) {
    const token = "HANDOFF-" + randomUUID();
    await turns.register({
      token,
      script: {
        kind: "hold",
        at: 3,
        steps: Array.from({ length: STEPS }, (_, n) => ({ say: `Note ${n}.`, ...step(`Item ${n}`) })),
        answer: "The whole answer.",
      },
    });
    const first = await turns.launch("dpl_one");
    const { id } = await turns.ask(first, `Do ten things. ${token}`);
    await turns.heldStep(token);
    await until(async () => (await turnState(id)).step === 3, "three saved steps");
    expect(await turnState(id)).toMatchObject({ host: "request", workflowId: null, leaseLive: true });
    const killedAt = Date.now();
    await first.stop();
    const second = await turns.launch("dpl_one");
    await turns.release(token);
    return { id, token, killedAt, app: second };
  }

  async function expectOneReply(turns: TurnApps, id: string, token: string) {
    const messages = await savedReply(turns.owner.threadId);
    expect(messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(messages[1]!.content).toBe("The whole answer.");
    const { turn } = messages[1]!.metadata as unknown as {
      turn: { status: string; commentary: { text: string }[] };
    };
    expect(turn.status).toBe("completed");
    // Every note once and in order: nothing lost, nothing twice.
    expect(turn.commentary.map(({ text }) => text)).toEqual(
      Array.from({ length: STEPS }, (_, n) => `Note ${n}.`),
    );
    // Steps 0 to 2 were saved. Only the one in progress was asked for again.
    expect(turns.steps(token)).toEqual([0, 1, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10]);
    const calls = await callsStarted(id);
    expect(calls).toHaveLength(STEPS);
    expect(Math.max(...calls)).toBeLessThanOrEqual(2);
    expect(await charges(turns.owner.userId)).toBe(1);
    expect(await turnState(id)).toMatchObject({ host: "background", segment: 2, status: "completed" });
  }
  const sweep = async (app: CompiledApp) => {
    const { status, body } = await app.sweep();
    expect(status).toBe(200);
    return body;
  };

  it.skipIf(REAL)("goes on from the third step in the background, found by the hourly sweep", async () => {
    apps = await startTurnApps();
    const { id, token, app } = await killedAfterThree(apps);
    // Its lease still lives as far as anyone knows, so nobody may take it yet.
    expect(await sweep(app)).not.toHaveProperty("turns");
    await expireLease(id);
    expect(await sweep(app)).toMatchObject({ turns: { claimed: 1, started: 1 } });
    await until(async () => (await turnState(id)).ended, "the turn to end");
    await expectOneReply(apps, id, token);
    expect(app.leaked()).toEqual([]);

    // An hour later the same sweep deletes its log.
    await db().query("UPDATE chat_runs SET completed_at=completed_at-interval '1 hour' WHERE id=$1", [id]);
    expect(await sweep(app)).toMatchObject({ turns: { pruned: 1 } });
  }, 180_000);

  it.runIf(REAL)("is back within three minutes for a reader, and four for the alarm alone", async () => {
    const took: Record<string, number> = {};
    for (const who of ["reader", "alarm"] as const) {
      const turns = await startTurnApps();
      apps = turns;
      const { id, token, killedAt, app } = await killedAfterThree(turns);
      const stop = new AbortController();
      if (who === "reader") {
        const response = await turns.request(app, `/api/chat/runs/${id}/events?after=0`, undefined, stop.signal);
        void response.text().catch(() => {});
      }
      // As the Worker does: call when the last answer said.
      const alarm = async () => {
        while (!stop.signal.aborted) {
          const response = await fetch(app.base + "/api/internal/chat-run-dispatch", {
            method: "POST",
            headers: { Authorization: `Bearer ${turns.secrets.alarm}`, "Content-Type": "application/json" },
            body: JSON.stringify({ run: id }),
          });
          const { next } = (await response.json()) as { next: number | null };
          if (next === null) return;
          await delay(Math.max(5_000, next - Date.now()), undefined, { signal: stop.signal });
        }
      };
      if (who === "alarm") void alarm().catch(() => {});
      await until(
        async () => {
          const state = await turnState(id);
          return state.ended || (state.host === "background" && state.leaseLive);
        },
        "a background host",
        240_000,
      );
      took[who] = Date.now() - killedAt;
      await until(async () => (await turnState(id)).ended, "the turn to end");
      stop.abort();
      await expectOneReply(turns, id, token);
      await turns.close();
      apps = null;
    }
    process.stdout.write(`Recovery after a killed host: reader ${took.reader! / 1000} s, alarm ${took.alarm! / 1000} s\n`);
    expect(took.reader).toBeLessThan(180_000);
    expect(took.alarm).toBeLessThan(240_000);
  }, 600_000);
});
