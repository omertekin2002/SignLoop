import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "../../lib/chat-runs/test-database";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  startNeonLocalProxy,
  type NeonLocalProxy,
} from "../../e2e/neon-local-proxy";
import type { StubTaskScript } from "../../e2e/stub-task-mode";
import { instructionsFor, requestFor } from "../../lib/chat-runs/goal";
import type { TaskDrainReport } from "../../lib/chat-runs/retirement";
import { TASK_WORKER_CONTRACT } from "../../lib/chat-runs/runtime-fence";
import {
  acceptRun,
  getRunEvents,
  getRunSnapshot,
  type RunSubmission,
} from "../../lib/chat-runs/store";
import type { RunRow, RunWork } from "../../lib/chat-runs/types";
import { admissionLimits } from "../../lib/inference-policy";
import { getChatFileForUser, getChatTurnByTurnId } from "../../lib/server-db";
import { resolveTestDatabaseUrl } from "../../lib/test-database-url";
import {
  compiledAppEnv,
  freePort,
  READY_MS,
  readWorldRun,
  startCompiledApp,
  startTaskProvider,
  stopAll,
  trackGroup,
  type CompiledApp,
  type TaskProvider,
} from "./compiled-app";

// The statement recovery-sweep.integration.test.ts uses: files that run in one worker share its
// database, and a sweep claims any due run, so open runs of other suites (and this one's
// leftovers) are made not due for a day. built-task.test.ts's exact sweep counts then hold in any file order.
const PARK_OPEN_RUNS =
  "UPDATE chat_runs SET recover_at=greatest(recover_at, now()+interval '1 day') WHERE completed_at IS NULL";
// test-worker.ts's lease expiry: recovery may claim the run, and the old holder's writes are fenced.
const EXPIRE_LEASE =
  "UPDATE chat_runs SET recover_at=clock_timestamp(),lease_until=CASE WHEN slot_token IS NULL THEN NULL ELSE clock_timestamp()-interval '1 second' END WHERE id=$1";
const GENERATION = `SELECT dispatch_key AS "dispatchKey", workflow_id AS "workflowId",
    lease_until>clock_timestamp() AS "leaseLive", delivery_until IS NULL AS "noDelivery",
    frozen_at IS NULL AS "notFrozen", recover_at<=clock_timestamp() AS due
  FROM chat_runs WHERE id=$1`;
// Everything a late writer could change: the run's versions, sequence and generation, its
// checkpoint and usage, and every draft, action, attempt, event, capture and message it owns.
const FOOTPRINT = `SELECT r.state_version AS version, r.event_seq AS "eventSeq",
    r.lease_generation AS generation, r.status, r.completed_at AS "completedAt",
    r.assistant_message_id AS "assistantMessageId", r.dispatch_key AS "dispatchKey",
    r.workflow_id AS "workflowId", r.work_json AS work, r.usage_json AS usage,
    (SELECT count(*)::integer FROM chat_run_sources s WHERE s.run_id=r.id) AS captures,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(f.id,f.file_id,f.revision,f.digest) ORDER BY f.id),'[]')
       FROM chat_run_files f WHERE f.run_id=r.id) AS drafts,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(a.id,a.state,a.result_json,a.receipt_json) ORDER BY a.id),'[]')
       FROM chat_run_actions a WHERE a.run_id=r.id) AS actions,
    (SELECT coalesce(jsonb_agg(jsonb_build_array(t.generation,t.outcome,t.charged,t.finished_at) ORDER BY t.generation),'[]')
       FROM chat_run_attempts t WHERE t.run_id=r.id) AS attempts,
    (SELECT count(*)::integer FROM chat_run_events e WHERE e.run_id=r.id) AS events,
    (SELECT count(*)::integer FROM chat_messages m WHERE m.thread_id=r.thread_id) AS messages
  FROM chat_runs r WHERE r.id=$1`;
// Requests charged to an account, over every hourly window, so an hour boundary cannot hide one.
const CHARGES =
  "SELECT coalesce(sum(requests),0)::integer AS n FROM chat_request_budgets WHERE bucket=$1";
const TERMINAL = ["blocked", "failed", "partial", "completed", "cancelled"];
// A Workflow run that has ended (world-local's terminal statuses).
const WORLD_ENDED = ["completed", "failed", "cancelled"];
// More than two 2-second revalidation intervals and the 1-second stale wait (lib/chat-runs/worker.ts).
const QUIET_MS = 5_000;
// How long each wait for a condition may take before it fails with its diagnostics.
const UNTIL_MS = 40_000;
// C1 starts two deployments and waits for four conditions. Its own limit is above their sum, so
// a slow run fails inside a wait, with the run, provider and deployment diagnostics, rather than
// at vitest's timeout.
const C1_TIMEOUT_MS = 2 * READY_MS + 4 * UNTIL_MS + 60_000;
// C2 starts two deployments and waits for as many conditions as C1.
const C2_TIMEOUT_MS = 2 * READY_MS + 4 * UNTIL_MS + 60_000;
// The operator's defaults, restored after every test (C2 fences a deployment).
const DEFAULT_CONTROLS = `UPDATE chat_task_controls SET starts_open=true, min_worker_contract=0,
  draining_deployments='{}', fenced_deployments='{}', note=NULL`;
// The worker identity that claimed each attempt (migration 040).
const CLAIMED_BY = `SELECT generation, operation, outcome, worker_contract AS contract,
    worker_deployment AS deployment
  FROM chat_run_attempts WHERE run_id=$1 ORDER BY generation`;

async function generation(id: string) {
  const { rows } = await db().query<{
    dispatchKey: string;
    workflowId: string | null;
    leaseLive: boolean;
    noDelivery: boolean;
    notFrozen: boolean;
    due: boolean;
  }>(GENERATION, [id]);
  return rows[0]!;
}
async function footprint(id: string) {
  return (await db().query(FOOTPRINT, [id])).rows[0] as Record<string, unknown>;
}
async function claimedBy(id: string) {
  return (
    await db().query<{
      generation: number;
      operation: string;
      outcome: string | null;
      contract: number | null;
      deployment: string | null;
    }>(CLAIMED_BY, [id])
  ).rows;
}
/** Polls `check` every 200 ms for up to UNTIL_MS, then fails with what `diagnose` reports. */
async function pollUntil(
  check: () => Promise<boolean>,
  waitingFor: string,
  diagnose: () => Promise<string>,
) {
  const end = Date.now() + UNTIL_MS;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(200);
  }
  throw Error(
    "Timed out waiting for " + waitingFor + ". " + (await diagnose()),
  );
}
/** After every deployment has stopped: neither one's output, nor its world.db or world.db-wal,
 * holds a watched value. */
async function expectNothingLeaked(
  apps: CompiledApp[],
  worldDirs: Record<string, string>,
  watch: Record<string, string>,
) {
  for (const app of apps) await app.stop();
  for (const [index, app] of apps.entries())
    expect(app.leaked(), "ABC"[index] + "'s output").toEqual([]);
  for (const [which, worldDir] of Object.entries(worldDirs))
    for (const name of ["world.db", "world.db-wal"]) {
      const bytes = await readFile(path.join(worldDir, name)).catch(() => null);
      if (name === "world.db")
        expect(bytes?.length, which + "'s " + name).toBeGreaterThan(0);
      if (bytes)
        for (const [label, value] of Object.entries(watch))
          expect(
            bytes.includes(value),
            label + " in " + which + "'s " + name,
          ).toBe(false);
    }
}

// Runs only after a production build (bun run build, then bun run test:workflow), with a
// disposable password-protected localhost database under SIGNLOOP_TEST_DATABASE_URL. Two
// `next start` processes are two deployments, each with its own local Workflow world; they share
// the database through one local Neon stand-in. No WorkOS account, outside provider or browser.
database("deployment change between compiled processes", () => {
  setupTaskDatabase();
  // What a test started, kept here so afterEach ends it even when the test failed or timed out
  // (vitest runs afterEach after a timeout, before it moves on or ends the fork).
  let apps: CompiledApp[] = [];
  let provider: TaskProvider | null = null;
  let proxy: NeonLocalProxy | null = null;
  let worlds: string[] = [];
  const world = async (name: string) => {
    const dir = await mkdtemp(path.join(tmpdir(), "signloop-deploy-" + name));
    worlds.push(dir);
    return dir;
  };
  beforeEach(async () => {
    await db().query(PARK_OPEN_RUNS);
  });
  afterEach(async () => {
    // Every deployment process group, frozen or not, including one whose start failed.
    await stopAll();
    apps = [];
    await provider?.close();
    provider = null;
    await proxy?.close();
    proxy = null;
    await Promise.all(
      worlds.map((dir) => rm(dir, { recursive: true, force: true })),
    );
    worlds = [];
    await db().query(DEFAULT_CONTROLS);
    // Also parks this test's run if a failure left it open.
    await db().query(PARK_OPEN_RUNS);
  });

  it(
    "C1: a frozen old instance resumes after the new deployment finished and writes nothing",
    async () => {
      const databaseUrl = resolveTestDatabaseUrl();
      const target = new URL(databaseUrl);
      if (target.searchParams.has("host") || !target.password)
        throw Error(
          "Use a disposable, password-protected localhost PostgreSQL over TCP.",
        );
      const owner = await taskOwner();
      const { principal } = admissionLimits(owner.userId);
      const charges = async () =>
        (await db().query<{ n: number }>(CHARGES, [principal])).rows[0]!.n;
      const chargedBefore = await charges();
      const turnId = randomUUID();
      const marker = "private-fixture-" + randomUUID();
      const text = "Create a TXT file with the word " + marker + ".";
      const submission: RunSubmission = { text, budgetMinutes: 30, files: [] };
      const accepted = await acceptRun(owner, turnId, submission);
      if (!("id" in accepted)) throw Error("Expected an admission.");
      const { id } = accepted;
      const key = randomBytes(32).toString("hex");
      const watch = {
        fixture: marker,
        owner: owner.userId,
        authorization: key,
      };
      const script: StubTaskScript = {
        kind: "file",
        name: "note",
        content: marker,
        answer: "The requested file is attached.",
      };
      const worldA = await world("a-");
      const worldB = await world("b-");
      const proxyPort = await freePort();
      proxy = await startNeonLocalProxy(proxyPort, databaseUrl);
      const models = await startTaskProvider(["A", "B"], script);
      provider = models;
      const launch = async (via: "A" | "B", worldDir: string) => {
        return startCompiledApp({
          port: await freePort(),
          worldDir,
          watch,
          env: {
            POSTGRES_URL: databaseUrl,
            POSTGRES_LOCAL_PROXY: "127.0.0.1:" + proxyPort,
            PRIMARY_LLM_BASE_URL: models.url(via),
            CHAT_TASK_OWNER_IDS: owner.userId,
            CHAT_TASK_DISPATCH_SECRET: key,
          },
        });
      };
      const launchBoth = async () => {
        const both = await Promise.all([
          launch("A", worldA),
          launch("B", worldB),
        ]);
        apps.push(...both);
        return both;
      };
      async function until(check: () => Promise<boolean>, waitingFor: string) {
        const end = Date.now() + UNTIL_MS;
        while (Date.now() < end) {
          if (await check()) return;
          await delay(200);
        }
        const status = (await getRunSnapshot(owner.userId, id))?.status;
        throw Error(
          "Timed out waiting for " +
            waitingFor +
            ". Run " +
            status +
            ". Provider " +
            JSON.stringify(
              models
                .requests()
                .map((r) => [r.via, r.role, r.answered, r.held, r.aborted]),
            ) +
            ". " +
            apps
              .map(
                (app, index) =>
                  "ABC"[index] +
                  (app.running() ? "" : " (exited)") +
                  ": " +
                  app.diagnostics().slice(-800),
              )
              .join(" | "),
        );
      }
      // Both start now, to save time. B does nothing until its first sweep below.
      // A, the old deployment, claims the run and its first decision is held at A's provider.
      const [a, b] = await launchBoth();
      const heldA = models.holdNextDecision("A");
      const first = await a.sweep();
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ claimed: 1, started: 1 });
      await until(
        async () => models.requests("A").some((request) => request.held),
        "A's first decision to reach its provider",
      );
      const onA = await generation(id);
      expect(onA.leaseLive).toBe(true);
      expect(onA.workflowId).toMatch(/^wrun_/);
      const workflowA = onA.workflowId!;
      expect(["pending", "running"]).toContain(readWorldRun(worldA, workflowA));

      // B, the new deployment, sweeps while A's lease is live: the lease is the only bar.
      await db().query("UPDATE chat_runs SET recover_at=now() WHERE id=$1", [
        id,
      ]);
      const due = await generation(id);
      expect(due).toMatchObject({
        leaseLive: true,
        noDelivery: true,
        notFrozen: true,
        due: true,
      });
      const barred = await b.sweep();
      expect(barred.status).toBe(200);
      expect(barred.body).toMatchObject({ claimed: 0 });
      expect(await generation(id)).toMatchObject({
        dispatchKey: onA.dispatchKey,
        workflowId: workflowA,
      });
      expect(models.requests("A")).toMatchObject([
        { role: "decision", held: true, aborted: false, answered: [] },
      ]);

      // A function instance suspended during the deploy. Its lease runs out; B takes over.
      a.freeze();
      await db().query(EXPIRE_LEASE, [id]);
      const takeover = await b.sweep();
      expect(takeover.status).toBe(200);
      expect(takeover.body).toMatchObject({ claimed: 1, started: 1 });
      const onB = await generation(id);
      expect(onB.dispatchKey).not.toBe(onA.dispatchKey);
      expect(onB.workflowId).toMatch(/^wrun_/);
      const workflowB = onB.workflowId!;
      await until(
        async () =>
          TERMINAL.includes(
            (await getRunSnapshot(owner.userId, id))?.status ?? "",
          ),
        "B to finish the task",
      );
      expect((await getRunSnapshot(owner.userId, id))?.status).toBe(
        "completed",
      );
      // B's scheduler has ended too, so nothing of B's can still write.
      await until(
        async () => WORLD_ENDED.includes(readWorldRun(worldB, workflowB) ?? ""),
        "B's Workflow run to end",
      );
      expect(readWorldRun(worldB, workflowB)).toBe("completed");
      const settled = await footprint(id);
      // A is still frozen inside its step, so whatever ends its Workflow run below ran after SIGCONT.
      expect(["pending", "running"]).toContain(readWorldRun(worldA, workflowA));

      // A wakes up with the answer to its held decision: a create_file call it must not save.
      heldA.release();
      a.resume();
      let quietSince = Date.now();
      let last = JSON.stringify(settled);
      let lastRequests = 1;
      await until(async () => {
        const now = JSON.stringify(await footprint(id));
        const requests = models.requests("A").length;
        if (now !== last || requests !== lastRequests) {
          last = now;
          lastRequests = requests;
          quietSince = Date.now();
        }
        // world-local keeps an ended run's row (retention 0 purges only its data); a row already
        // gone was deleted after the run ended, which counts as finished too.
        const status = readWorldRun(worldA, workflowA);
        const ended = status === null || WORLD_ENDED.includes(status);
        return ended && Date.now() - quietSince >= QUIET_MS;
      }, "A to fall quiet after it resumed");
      expect(readWorldRun(worldA, workflowA) ?? "completed").toBe("completed");
      expect(a.running()).toBe(true);

      // A late result changed nothing: no draft, action, event, attempt or state version.
      expect(await footprint(id)).toEqual(settled);
      expect(models.requests("A")).toEqual([
        expect.objectContaining({
          role: "decision",
          held: true,
          aborted: false,
          answered: ["create_file"],
        }),
      ]);
      expect(models.requests("B").map((r) => [r.role, r.answered])).toEqual([
        ["decision", ["create_file"]],
        ["decision", ["answer"]],
        ["review", ["submit_review"]],
      ]);
      expect(models.refused()).toBe(0);

      // The compiled app's real prompts, read by the stub's parsers: every decision's current
      // request is the run's request, and every review lists the run's requirement ids.
      const { rows } = await db().query<Pick<RunRow, "input" | "work">>(
        "SELECT input_json AS input, work_json AS work FROM chat_runs WHERE id=$1",
        [id],
      );
      const run = rows[0]!;
      const requirementIds = (run.work as RunWork).requirements.map(
        (r) => r.id,
      );
      expect(requirementIds.length).toBeGreaterThan(0);
      for (const request of models.requests())
        if (request.role === "decision")
          expect(request.request).toBe(requestFor(run));
        else {
          expect(request.requirementIds).toEqual(requirementIds);
          expect(request.request).toBe(JSON.stringify(instructionsFor(run)));
        }

      // One logical turn, one charge, one final answer, one file revision holding the marker.
      const turn = await getChatTurnByTurnId(
        owner.userId,
        owner.threadId,
        turnId,
      );
      expect(turn).toHaveLength(2);
      expect(settled.messages).toBe(2);
      expect((await charges()) - chargedBefore).toBe(1);
      expect(await acceptRun(owner, turnId, submission)).toEqual({
        id,
        duplicate: true,
      });
      expect(turn![1]!.files).toHaveLength(1);
      const file = turn![1]!.files![0]!;
      expect(file.name).toBe("note.txt");
      expect(
        (
          await getChatFileForUser(owner.userId, owner.threadId, file.id)
        )?.data.toString(),
      ).toBe(marker);
      expect(settled.drafts).toHaveLength(1);
      const actions = await db().query<{ tool: string; state: string }>(
        "SELECT tool, state FROM chat_run_actions WHERE run_id=$1 AND tool='create_file'",
        [id],
      );
      expect(actions.rows).toEqual([
        { tool: "create_file", state: "succeeded" },
      ]);

      // A new device recovers the latest state: the snapshot first, then the newest events.
      const snapshot = (await getRunSnapshot(owner.userId, id))!;
      expect(snapshot.version).toBe(settled.version);
      expect(snapshot.lastSeq).toBe(settled.eventSeq);
      const after = snapshot.lastSeq - Math.min(snapshot.lastSeq, 16);
      const page = await getRunEvents(owner.userId, id, after);
      expect(page?.events.map((event) => event.seq)).toEqual(
        Array.from(
          { length: snapshot.lastSeq - after },
          (_, index) => after + index + 1,
        ),
      );
      expect(page?.events.at(-1)?.status).toBe(snapshot.status);

      // Another account sees none of it: not the run, its events, the turn or the file, through
      // the owner's thread or its own.
      const other = await taskOwner();
      expect(await getRunSnapshot(other.userId, id)).toBeNull();
      expect(await getRunEvents(other.userId, id, 0)).toBeNull();
      for (const threadId of [owner.threadId, other.threadId]) {
        expect(
          await getChatTurnByTurnId(other.userId, threadId, turnId),
        ).toBeNull();
        expect(
          await getChatFileForUser(other.userId, threadId, file.id),
        ).toBeNull();
      }

      // Neither deployment's scheduler storage or output holds task data or the secret.
      for (const app of apps) await app.stop();
      for (const [index, app] of apps.entries())
        expect(app.leaked(), "ABC"[index] + "'s output").toEqual([]);
      for (const [which, worldDir] of [
        ["A", worldA],
        ["B", worldB],
      ] as const)
        for (const name of ["world.db", "world.db-wal"]) {
          const bytes = await readFile(path.join(worldDir, name)).catch(
            () => null,
          );
          if (name === "world.db")
            expect(bytes?.length, which + "'s " + name).toBeGreaterThan(0);
          if (bytes)
            for (const [label, value] of Object.entries(watch))
              expect(
                bytes.includes(value),
                label + " in " + which + "'s " + name,
              ).toBe(false);
        }
    },
    C1_TIMEOUT_MS,
  );

  it(
    "C2: the operator fences a frozen old deployment through the new one's route; resumed, it stops at its first fence check and writes nothing",
    async () => {
      const databaseUrl = resolveTestDatabaseUrl();
      const target = new URL(databaseUrl);
      if (target.searchParams.has("host") || !target.password)
        throw Error(
          "Use a disposable, password-protected localhost PostgreSQL over TCP.",
        );
      const owner = await taskOwner();
      const { principal } = admissionLimits(owner.userId);
      const charges = async () =>
        (await db().query<{ n: number }>(CHARGES, [principal])).rows[0]!.n;
      const chargedBefore = await charges();
      const turnId = randomUUID();
      const marker = "private-fixture-" + randomUUID();
      const text = "Create a TXT file with the word " + marker + ".";
      const submission: RunSubmission = { text, budgetMinutes: 30, files: [] };
      const accepted = await acceptRun(owner, turnId, submission);
      if (!("id" in accepted)) throw Error("Expected an admission.");
      const { id } = accepted;
      const key = randomBytes(32).toString("hex");
      const operator = randomBytes(32).toString("hex");
      // Each process claims as the worker its own VERCEL_DEPLOYMENT_ID names.
      const deployments = {
        A: "dpl_c2a_" + randomBytes(6).toString("hex"),
        B: "dpl_c2b_" + randomBytes(6).toString("hex"),
      };
      const watch = {
        fixture: marker,
        owner: owner.userId,
        authorization: key,
        operator,
      };
      const script: StubTaskScript = {
        kind: "file",
        name: "note",
        content: marker,
        answer: "The requested file is attached.",
      };
      const worldA = await world("a-");
      const worldB = await world("b-");
      const proxyPort = await freePort();
      proxy = await startNeonLocalProxy(proxyPort, databaseUrl);
      const models = await startTaskProvider(["A", "B"], script);
      provider = models;
      const launch = async (via: "A" | "B", worldDir: string) => {
        return startCompiledApp({
          port: await freePort(),
          worldDir,
          watch,
          env: {
            POSTGRES_URL: databaseUrl,
            POSTGRES_LOCAL_PROXY: "127.0.0.1:" + proxyPort,
            PRIMARY_LLM_BASE_URL: models.url(via),
            CHAT_TASK_OWNER_IDS: owner.userId,
            CHAT_TASK_DISPATCH_SECRET: key,
            CHAT_TASK_OPERATOR_SECRET: operator,
            VERCEL_DEPLOYMENT_ID: deployments[via],
          },
        });
      };
      const launchBoth = async () => {
        const both = await Promise.all([
          launch("A", worldA),
          launch("B", worldB),
        ]);
        apps.push(...both);
        return both;
      };
      const until = (check: () => Promise<boolean>, waitingFor: string) =>
        pollUntil(
          check,
          waitingFor,
          async () =>
            "Run " +
            (await getRunSnapshot(owner.userId, id))?.status +
            ". Provider " +
            JSON.stringify(
              models
                .requests()
                .map((r) => [r.via, r.role, r.answered, r.held, r.aborted]),
            ) +
            ". " +
            apps
              .map(
                (app, index) =>
                  "AB"[index] +
                  (app.running() ? "" : " (exited)") +
                  ": " +
                  app.diagnostics().slice(-800),
              )
              .join(" | "),
        );

      // Both start now, to save time. B does nothing until the operator calls it below.
      // A, the old deployment, claims the run as itself; its first decision is held at A's
      // provider while A's lease is live.
      const [a, b] = await launchBoth();
      const heldA = models.holdNextDecision("A");
      const first = await a.sweep();
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ claimed: 1, started: 1 });
      await until(
        async () => models.requests("A").some((request) => request.held),
        "A's first decision to reach its provider",
      );
      const onA = await generation(id);
      expect(onA.leaseLive).toBe(true);
      expect(onA.workflowId).toMatch(/^wrun_/);
      const workflowA = onA.workflowId!;
      expect(["pending", "running"]).toContain(readWorldRun(worldA, workflowA));
      const claimedByA = await claimedBy(id);
      expect(claimedByA.length).toBeGreaterThan(0);
      for (const claim of claimedByA)
        expect(claim).toMatchObject({
          contract: TASK_WORKER_CONTRACT,
          deployment: deployments.A,
        });
      expect(claimedByA.at(-1)?.outcome).toBeNull();

      // The operator turns to B, the new deployment. A is frozen mid-decision, as a function
      // instance suspended during the deploy, and the operator fences it through B's route: A's
      // lease ends, the run is released, and B's bounded sweep starts it under a rotated key.
      a.freeze();
      const fenced = await b.controls({ fence: deployments.A });
      expect(fenced.status).toBe(200);
      expect(fenced.body).toMatchObject({
        self: { contract: TASK_WORKER_CONTRACT, deployment: deployments.B },
        controls: { fencedDeployments: [deployments.A] },
        released: { leasesEnded: 1, schedulersReleased: 1 },
        swept: { claimed: 1, started: 1 },
      });
      const { report } = fenced.body as { report: TaskDrainReport };
      expect(
        report.workers.find((worker) => worker.deployment === deployments.A),
      ).toMatchObject({
        contract: TASK_WORKER_CONTRACT,
        allowed: false,
        hardFenced: true,
        liveLeases: 0,
      });
      const onB = await generation(id);
      expect(onB.dispatchKey).not.toBe(onA.dispatchKey);
      expect(onB.workflowId).toMatch(/^wrun_/);
      const workflowB = onB.workflowId!;
      await until(
        async () =>
          TERMINAL.includes(
            (await getRunSnapshot(owner.userId, id))?.status ?? "",
          ),
        "B to finish the task",
      );
      expect((await getRunSnapshot(owner.userId, id))?.status).toBe(
        "completed",
      );
      await until(
        async () => WORLD_ENDED.includes(readWorldRun(worldB, workflowB) ?? ""),
        "B's Workflow run to end",
      );
      expect(readWorldRun(worldB, workflowB)).toBe("completed");
      const settled = await footprint(id);
      // A is still frozen inside its step, so whatever ends its Workflow run below ran after SIGCONT.
      expect(["pending", "running"]).toContain(readWorldRun(worldA, workflowA));

      // A resumes with the answer to its held decision. Its lease ended at the fence, so it stops
      // at its first check of that lease, and its Workflow run ends with nothing written.
      heldA.release();
      a.resume();
      let quietSince = Date.now();
      let last = JSON.stringify(settled);
      let lastRequests = 1;
      await until(async () => {
        const now = JSON.stringify(await footprint(id));
        const requests = models.requests("A").length;
        if (now !== last || requests !== lastRequests) {
          last = now;
          lastRequests = requests;
          quietSince = Date.now();
        }
        const status = readWorldRun(worldA, workflowA);
        const ended = status === null || WORLD_ENDED.includes(status);
        return ended && Date.now() - quietSince >= QUIET_MS;
      }, "A to fall quiet after it resumed");
      expect(readWorldRun(worldA, workflowA) ?? "completed").toBe("completed");
      expect(a.running()).toBe(true);
      expect(await footprint(id)).toEqual(settled);
      expect(models.requests("A")).toEqual([
        expect.objectContaining({
          role: "decision",
          held: true,
          aborted: false,
          answered: ["create_file"],
        }),
      ]);
      expect(models.requests("B").map((r) => [r.role, r.answered])).toEqual([
        ["decision", ["create_file"]],
        ["decision", ["answer"]],
        ["review", ["submit_review"]],
      ]);
      expect(models.refused()).toBe(0);

      // A's claims, the last retired as uncertain by B's first claim, then only B's.
      const claims = await claimedBy(id);
      const firstB = claims.findIndex(
        (claim) => claim.deployment === deployments.B,
      );
      expect(firstB).toBe(claimedByA.length);
      for (const [index, claim] of claims.entries())
        expect(claim).toMatchObject({
          contract: TASK_WORKER_CONTRACT,
          deployment: index < firstB ? deployments.A : deployments.B,
        });
      expect(claims[firstB - 1]).toMatchObject({ outcome: "uncertain" });

      // One logical turn, one charge, one file revision holding the marker.
      const turn = await getChatTurnByTurnId(
        owner.userId,
        owner.threadId,
        turnId,
      );
      expect(turn).toHaveLength(2);
      expect(settled.messages).toBe(2);
      expect((await charges()) - chargedBefore).toBe(1);
      expect(turn![1]!.files).toHaveLength(1);
      const file = turn![1]!.files![0]!;
      expect(
        (
          await getChatFileForUser(owner.userId, owner.threadId, file.id)
        )?.data.toString(),
      ).toBe(marker);
      expect(settled.drafts).toHaveLength(1);

      // Neither deployment's output or scheduler storage holds task data or either secret.
      await expectNothingLeaked(apps, { A: worldA, B: worldB }, watch);
    },
    C2_TIMEOUT_MS,
  );
});

const COMPILED_APP = fileURLToPath(
  new URL("./compiled-app.ts", import.meta.url),
);
// A test process in miniature: it loads compiled-app.ts (Node strips its types; the hook adds the
// extension its relative imports leave out), starts one detached process group through
// trackGroup, freezes it as C1 freezes deployment A, reports its pid and waits to be ended.
const FROZEN_GROUP_RUNNER = `
import { spawn } from "node:child_process";
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".")) return next(specifier + ".ts", context);
      throw error;
    }
  },
});
const { trackGroup } = await import(process.argv[2]);
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
  detached: true,
  stdio: "ignore",
});
trackGroup(child);
process.kill(-child.pid, "SIGSTOP");
process.stdout.write(child.pid + "\\n");
setInterval(() => {}, 60000);
`;

/** A process's state letter (T stopped, Z exited but not yet reaped), or null once it is gone.
 * "?" where /proc cannot be read. */
function processState(pid: number): string | null {
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2);
  } catch {
    return "?";
  }
}
const ended = (pid: number) => ["Z", "X", null].includes(processState(pid));
async function endsWithin(pid: number, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ended(pid)) return true;
    await delay(50);
  }
  return ended(pid);
}
function killGroupNow(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// The harness itself; these need neither a build nor a database.
describe("compiled deployment harness", () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    it(
      "kills a frozen deployment's process group when " +
        signal +
        " ends the test process",
      async () => {
        const dir = await mkdtemp(path.join(tmpdir(), "signloop-harness-"));
        const runnerFile = path.join(dir, "runner.mjs");
        await writeFile(runnerFile, FROZEN_GROUP_RUNNER);
        // Vitest ends each test fork with SIGTERM; Ctrl-C and a closed terminal send the others.
        const runner = spawn(
          process.execPath,
          [runnerFile, pathToFileURL(COMPILED_APP).href],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let output = "";
        let errors = "";
        runner.stdout.setEncoding("utf8");
        runner.stderr.setEncoding("utf8");
        runner.stderr.on("data", (chunk: string) => (errors += chunk));
        const exited = once(runner, "exit");
        let pid = 0;
        try {
          const end = Date.now() + 20_000;
          runner.stdout.on("data", (chunk: string) => (output += chunk));
          while (!output.includes("\n")) {
            if (Date.now() > end || runner.exitCode !== null)
              throw Error("The runner did not start a group. " + errors);
            await delay(50);
          }
          pid = Number(output.trim());
          expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
          expect(["T", "t", "?"]).toContain(processState(pid));

          runner.kill(signal);
          const [code, by] = await exited;
          // The signal still ends the test process as it would have without the hook.
          expect({ code, by }).toEqual({ code: null, by: signal });
          expect(
            await endsWithin(pid, 5_000),
            "the frozen group outlived " + signal,
          ).toBe(true);
        } finally {
          if (pid) killGroupNow(pid);
          runner.kill("SIGKILL");
          await rm(dir, { recursive: true, force: true });
        }
      },
      30_000,
    );

  it("stopAll kills a frozen group and waits for it, as afterEach does after a timeout", async () => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 60000)"],
      { detached: true, stdio: "ignore" },
    );
    const pid = child.pid!;
    try {
      trackGroup(child);
      process.kill(-pid, "SIGSTOP");
      // It resolves once the group has exited.
      await stopAll();
      expect(child.signalCode).toBe("SIGKILL");
      expect(await endsWithin(pid, 2_000)).toBe(true);
      // Nothing is left to stop.
      await stopAll();
    } finally {
      killGroupNow(pid);
    }
  });

  it("gives a deployment no value from apps/web's .env files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "signloop-env-"));
    try {
      // The names a developer's apps/web/.env.local holds, and sentinels in every file Next reads
      // in production.
      await writeFile(
        path.join(dir, ".env.local"),
        "SENTINEL_LOCAL=from-env-local\nBLOB_READ_WRITE_TOKEN=from-env-local\n" +
          "VERCEL_OIDC_TOKEN=from-env-local\nCRON_SECRET=from-env-local\n" +
          "CHAT_DAILY_REQUEST_LIMIT=7\nCHAT_TOOL_APPROVAL_SECRET=from-env-local-approval\n",
      );
      await writeFile(
        path.join(dir, ".env.production.local"),
        "SENTINEL_PRODUCTION_LOCAL=from-env-production-local\n",
      );
      await writeFile(
        path.join(dir, ".env.production"),
        "SENTINEL_PRODUCTION=from-env-production\n",
      );
      await writeFile(path.join(dir, ".env"), "SENTINEL_DOTENV=from-dotenv\n");
      // The loader `next start` runs (next-server.js and config.js require @next/env).
      const loader = createRequire(
        createRequire(import.meta.url).resolve("next/package.json"),
      ).resolve("@next/env");
      const names = [
        "SENTINEL_LOCAL",
        "SENTINEL_PRODUCTION_LOCAL",
        "SENTINEL_PRODUCTION",
        "SENTINEL_DOTENV",
        "BLOB_READ_WRITE_TOKEN",
        "VERCEL_OIDC_TOKEN",
        "CRON_SECRET",
        "CHAT_DAILY_REQUEST_LIMIT",
        "CHAT_TOOL_APPROVAL_SECRET",
      ];
      const probe =
        "const { loadEnvConfig } = require(" +
        JSON.stringify(loader) +
        ");" +
        "loadEnvConfig(process.argv[1], false, { info() {}, warn() {}, error() {} });" +
        "const names = " +
        JSON.stringify(names) +
        ";" +
        "process.stdout.write(JSON.stringify(Object.fromEntries(" +
        "names.filter((name) => name in process.env).map((name) => [name, process.env[name]]))));";
      const loaded = async (env: NodeJS.ProcessEnv) => {
        const child = spawn(process.execPath, ["-e", probe, dir], {
          env,
          stdio: ["ignore", "pipe", "inherit"],
        });
        let text = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => (text += chunk));
        const [code] = await once(child, "exit");
        expect(code).toBe(0);
        return JSON.parse(text) as Record<string, string>;
      };
      const env = compiledAppEnv({
        port: 1,
        worldDir: dir,
        env: { POSTGRES_URL: "postgresql://unused@localhost/signloop_test" },
      });
      // The probe reads the files when nothing marks the environment, so it is not vacuous.
      const unmarked: NodeJS.ProcessEnv = { ...env };
      delete unmarked.__NEXT_PROCESSED_ENV;
      expect(await loaded(unmarked)).toMatchObject({
        SENTINEL_LOCAL: "from-env-local",
        SENTINEL_DOTENV: "from-dotenv",
      });
      // A deployment gets the task defaults only: blank credentials, the pinned limits and no
      // approval secret.
      expect(await loaded(env)).toEqual({
        BLOB_READ_WRITE_TOKEN: "",
        VERCEL_OIDC_TOKEN: "",
        CRON_SECRET: "",
        CHAT_DAILY_REQUEST_LIMIT: "1000",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
