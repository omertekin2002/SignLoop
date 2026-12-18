// Explicit opt-in only (SIGNLOOP_LIVE_SANDBOX_TRIAL=reclaim). One real Vercel
// Sandbox is created by executeSandbox with its exact policy and abandoned as a
// lost worker leaves it. Once its session has ended by itself, as it always has
// by the time a production sweep claims the intent, the real cleanup sweep must
// delete it. Only the worker's loss right after creation is simulated. Real
// PostgreSQL holds the cleanup intents. No model, HTTP fetch or user data is
// involved.
import { database, db, setupTaskDatabase } from "@/lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { APIError, Sandbox } from "@vercel/sandbox";
import { afterAll, expect, it, vi } from "vitest";
import { reclaimSandboxes } from "@/lib/chat-runs/compute/cleanup";
import {
  executeSandbox,
  removeSandbox,
  SANDBOX_SECONDS,
} from "@/lib/chat-runs/compute/sandbox";

// created: creations attempted; seen: the provider confirmed the machine;
// removed: this suite confirmed its deletion.
const trial = {
  name: "",
  created: 0,
  seen: false,
  removed: false,
  lost: [] as string[],
};
const lose = (step: string) => () => {
  trial.lost.push(step);
  return Promise.reject(Error("Simulated worker loss"));
};
const ENDED = /^(?:stopped|failed|aborted|none)$/;

/** One lookup by name without resuming: status 200 with the session's state
 * when found, the provider's HTTP status otherwise, and 0 for a response the
 * SDK could not read. Nothing else of the request or response is reported. */
async function lookup(
  name: string,
): Promise<{ status: number; session?: string }> {
  try {
    const found = await Sandbox.get({
      name,
      resume: false,
      signal: AbortSignal.timeout(10_000),
    });
    if (found.name !== name) return { status: 0 };
    if (name === trial.name) trial.seen = true;
    let session = "none";
    try {
      session = found.status;
    } catch {
      // "No active session": nothing is running.
    }
    return { status: 200, session };
  } catch (error) {
    if (error instanceof APIError)
      return { status: error.response.ok ? 0 : error.response.status };
    throw Error("Sandbox lookup failed");
  }
}

/** The session stops by itself SANDBOX_SECONDS after it started. Polls every
 * 5 seconds for at most a minute more and returns the last lookup. */
async function sessionEnded(name: string) {
  const until = Date.now() + (SANDBOX_SECONDS + 60) * 1000;
  for (;;) {
    const found = await lookup(name);
    if (found.status !== 200 || ENDED.test(found.session!)) return found;
    if (Date.now() > until) return found;
    await sleep(5000);
  }
}

/** A deleted machine may take a moment to disappear: 200 while it is still
 * found after 30 seconds. */
async function settled(name: string) {
  for (let i = 0; i < 15; i++) {
    const { status } = await lookup(name);
    if (status !== 200) return status;
    await sleep(2000);
  }
  return 200;
}

database("live reclaim of abandoned Sandbox machines", () => {
  setupTaskDatabase();
  afterAll(async () => {
    // Never leave a machine behind when an assertion failed before the sweep.
    if (!trial.created || trial.removed) return;
    // A create that never answered may still be provisioning, and an early 404
    // can race it (cleanup.ts), so absence is trusted only once it was seen.
    const until = Date.now() + 90_000;
    while (!trial.seen && Date.now() < until) {
      await lookup(trial.name).catch(() => undefined);
      if (!trial.seen) await sleep(5000);
    }
    if (!trial.seen || !(await removeSandbox(trial.name, undefined, true)))
      console.warn("Reclaim trial could not confirm removal of " + trial.name);
  }, 150_000);

  it("removes an abandoned machine and its intent, clears an aged intent without a machine and keeps a fresh one", async () => {
    // WP6 F3: no production-style database or storage credentials in the
    // environment, whatever put them there. The run also starts as
    // `bun --no-env-file run test:task-sandbox`, and the config loads no env
    // files (envDir: false).
    for (const name of ["POSTGRES_URL", "BLOB_READ_WRITE_TOKEN"])
      expect(
        process.env[name],
        "no production-style credentials in the environment",
      ).toBeUndefined();
    const empty = await db().query(
      "SELECT count(*)::int AS n FROM chat_sandbox_cleanup",
    );
    expect(empty.rows[0].n, "an empty disposable database").toBe(0);
    const machine = "sl-c-" + randomUUID();
    const absent = "sl-c-" + randomUUID();
    const fresh = "sl-c-" + randomUUID();
    trial.name = machine;

    // As beginJob does, the intent is committed before the machine exists.
    // Created 4 minutes ago and due now, it is the aged intent an hourly sweep
    // meets.
    await db().query(
      `INSERT INTO chat_sandbox_cleanup(name, created_at, due_at)
       VALUES ($1, clock_timestamp()-interval '4 minutes', clock_timestamp())`,
      [machine],
    );
    const create = Sandbox.create.bind(Sandbox);
    vi.spyOn(Sandbox, "create").mockImplementation(async (params) => {
      // Never allocate a second machine, even after an accidental retry.
      if (trial.created || params?.name !== machine)
        throw Error("Reclaim trial refused to allocate another machine");
      trial.created++;
      const started = await create(params);
      trial.seen = true;
      // The worker is lost once the machine starts: it never writes the
      // program, and its own stop and delete never reach the provider.
      return Object.assign(started, {
        writeFiles: lose("writeFiles"),
        stop: lose("stop"),
        delete: lose("delete"),
      });
    });
    const abandoned = await executeSandbox(
      machine,
      { language: "py", script: Buffer.from("print(1)\n"), inputs: [] },
      new AbortController().signal,
    );
    expect(abandoned).toEqual({
      result: null,
      removed: false,
      seconds: SANDBOX_SECONDS,
    });
    expect(trial.created).toBe(1);
    // writeFiles runs only after executeSandbox's policy check passed.
    expect(trial.lost).toEqual(["writeFiles", "stop", "delete"]);
    expect((await lookup(machine)).status, "the abandoned machine exists").toBe(
      200,
    );

    // beginJob's intent is due 90 seconds after it is committed (the column
    // default) and sweeps run hourly, so a production sweep never meets the
    // session still running: wait until it has ended by itself. Lookups never
    // resume it, so it must stay found and ended.
    const waited = Date.now();
    expect(
      await sessionEnded(machine),
      "the session ended by itself and the machine was kept",
    ).toEqual({ status: 200, session: expect.stringMatching(ENDED) });
    const waitSeconds = (Date.now() - waited) / 1000;

    // An aged intent whose machine never started, and a fresh one whose
    // create may still be pending; both are due now and have no machine.
    await db().query(
      `INSERT INTO chat_sandbox_cleanup(name, created_at, due_at) VALUES
       ($1, clock_timestamp()-interval '4 minutes', clock_timestamp()),
       ($2, clock_timestamp(), clock_timestamp())`,
      [absent, fresh],
    );
    const get = vi.spyOn(Sandbox, "get");
    const start = Date.now();
    await reclaimSandboxes();
    const sweepSeconds = (Date.now() - start) / 1000;
    expect(get.mock.calls.map(([params]) => params.name).sort()).toEqual(
      [machine, absent, fresh].sort(),
    );
    expect(get.mock.calls.every(([params]) => params.resume === false)).toBe(
      true,
    );
    get.mockRestore();
    const left = await db().query(
      `SELECT name, attempts, due_at > clock_timestamp() AS deferred
       FROM chat_sandbox_cleanup ORDER BY name`,
    );
    expect(left.rows).toEqual([{ name: fresh, attempts: 1, deferred: true }]);
    expect(await settled(machine), "the machine is deleted").toBe(404);
    trial.removed = true;
    expect(trial.created).toBe(1);
    console.info("Reclaim trial", {
      machines: 1,
      removed: 1,
      clearedAbsent: 1,
      keptFresh: 1,
      waitSeconds,
      sweepSeconds,
    });
  });
});
