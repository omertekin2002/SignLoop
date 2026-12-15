import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { task } from "./test-worker";
import { getActions, latestDrafts, openDraft } from "./artifacts";
import {
  getAccountExportForUser,
  getRecentChatMessagesForThreadForUser,
  getChatFileForUser,
  saveChatFileForUser,
  deleteChatThreadForUser,
  getInferenceQuota,
} from "../server-db";
import { acceptRun, getRunSnapshot, digest } from "./store";
import { submitCommand } from "./commands";
import { taskContext } from "./context";
import { taskMenu } from "./task-tools";
import { CHAT_FILE_TYPES } from "../chat-files-constants";
import { admissionLimits } from "../inference-policy";
import { DAILY_SANDBOXES } from "./admission";
import { jobs } from "./compute/jobs";
import { CSV, REPORT, workbookBytes } from "./compute/test-workbook";
import { readTable } from "./compute/workbook";
import { tableText } from "./compute/table";
import { reclaimSandboxes } from "./compute/cleanup";
import type {
  executeSandbox,
  removeSandbox,
  Execution,
} from "./compute/sandbox";
import type { RunRow } from "./types";

const sdk = vi.hoisted(() => ({
  executeSandbox: vi.fn<typeof executeSandbox>(),
  removeSandbox: vi.fn<typeof removeSandbox>(),
}));
vi.mock("./compute/sandbox", async (original) => ({
  ...(await original<typeof import("./compute/sandbox")>()),
  ...sdk,
}));

const call = (name: string, input: unknown) => [{ name, input }];
const script = (content = "console.log(1+2)", format = "js") =>
  call("create_file", { name: "compute", format, content });
const success = (fields: Partial<Execution> = {}) => ({
  result: {
    stdout: "3\n",
    stderr: "",
    exitCode: 0,
    oversized: false,
    ...fields,
  },
  removed: true,
  seconds: 4,
});
async function current(run: RunRow) {
  const refs = await latestDrafts(run);
  return refs.find((f) => f.name.startsWith("compute."))!;
}
const runCode = async (run: RunRow, extra = {}) =>
  call("run_code", {
    scriptId: (await current(run)).id,
    inputIds: [],
    ...extra,
  });
async function lastId(run: RunRow) {
  return jobs(await getActions(run))
    .filter((j) => j.tool === "run_code")
    .at(-1)!.id;
}
const testJob = async (run: RunRow, assertions?: unknown[]) =>
  call("run_tests", { jobId: await lastId(run), assertions });
const simple = async (i: number, run: RunRow) =>
  i === 0
    ? script()
    : i === 1
      ? runCode(run)
      : i === 2
        ? testJob(run, [{ stdout: "3" }])
        : "The answer is three.";
const base = "Run and test a JavaScript calculation offline.";
const jobCount = async (id: string) =>
  (
    await db().query("SELECT name FROM chat_sandbox_cleanup WHERE run_id=$1", [
      id,
    ])
  ).rowCount;

database("isolated computation and proof of the final version", () => {
  setupTaskDatabase();
  beforeEach(async () => {
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("BRAVE_SEARCH_API_KEY", "synthetic-never-used");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("JINA_API_KEY", "");
    vi.stubEnv("FIRECRAWL_API_KEY", "");
    vi.stubGlobal("fetch", async () => {
      throw Error("No network in the synthetic trial");
    });
    sdk.executeSandbox.mockReset().mockResolvedValue(success());
    sdk.removeSandbox.mockReset().mockResolvedValue(true);
    await db().query("DELETE FROM chat_request_budgets WHERE bucket='sandbox'");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await db().query("DELETE FROM chat_sandbox_cleanup");
  });
  it("requires per-turn permission and rechecks enrollment before acting", async () => {
    const owner = await taskOwner();
    const input = {
      text: base,
      files: [],
      budgetMinutes: 30 as const,
      compute: true as const,
    };
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    await expect(acceptRun(owner, randomUUID(), input)).rejects.toMatchObject({
      code: "gone",
    });
    expect((await getInferenceQuota(owner.userId)).account.used).toBe(0);
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
    const t = await task(base, simple, { owner });
    await t.advance();
    const row = await t.load();
    const menu = taskMenu(
      row,
      await taskContext(row),
      new AbortController().signal,
    );
    expect(menu.tools.run_code).toBeUndefined();
    expect(menu.tools.run_tests).toBeUndefined();
    await expect(acceptRun(owner, t.turnId, input)).rejects.toMatchObject({
      code: "conflict",
    });
    await t.command({ type: "stop" });
    await t.drain();
    const opted = await task(base, simple, { owner, compute: true });
    await opted.advanceMany(4);
    expect(opted.tools.flat()).toContain("run_code");
    expect(opted.tools.flat()).not.toContain("search_web");
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    await opted.drain();
    expect((await opted.snapshot())?.status).toBe("blocked");
    expect(sdk.executeSandbox).not.toHaveBeenCalled();
  });
  it("withholds unsupported claims of execution or a saved workbook on an ordinary task", async () => {
    const t = await task("Explain how to test a calculation.", async (i) =>
      i === 0 ? "I ran the Python script." : "The workbook is ready.",
    );
    await t.drain();
    expect(t.reviews).toHaveLength(0);
    expect(sdk.executeSandbox).not.toHaveBeenCalled();
    expect((await t.snapshot())?.status).toBe("blocked");
  });
  it("keeps a failed assertion across a restart, rejects weakening it, and reruns the corrected script", async () => {
    const seen: string[] = [];
    sdk.executeSandbox.mockImplementation(async (name, p) => {
      expect(seen).not.toContain(name);
      seen.push(name);
      expect(
        (
          await db().query(
            "SELECT name FROM chat_sandbox_cleanup WHERE name=$1",
            [name],
          )
        ).rowCount,
      ).toBe(1);
      return success({
        stdout: p.script.toString().includes("1+1") ? "2\n" : "3\n",
      });
    });
    const t = await task(
      base,
      async (i, run) => {
        if (i === 0) return script("console.log(1+1)");
        if (i === 1 || i === 6) return runCode(run);
        if (i === 2) return testJob(run, [{ stdout: "3" }]);
        if (i === 3) return "Tests passed.";
        if (i === 4)
          return call("job_output", {
            jobId: jobs(await getActions(run)).at(-1)!.id,
          });
        if (i === 5) {
          const v = await current(run);
          return call("edit_file", {
            fileId: v.fileId,
            expectedVersion: v.id,
            find: "1+1",
            replace: "1+2",
          });
        }
        if (i === 7) return testJob(run, [{ stdout: "other" }]);
        if (i === 8) return testJob(run);
        return "I tested the corrected calculation. The result is three.";
      },
      { compute: true },
    );
    await t.advanceMany(7);
    expect((await t.snapshot())?.jobs?.[0]).toMatchObject({
      status: "failed",
      stdout: "2\n",
      exitCode: 0,
    });
    await t.restart();
    await t.drain();
    const actions = await getActions(t);
    const history = jobs(actions);
    expect(actions.find((a) => a.tool === "job_output")?.result).toMatchObject({
      status: "failed",
      logs: expect.stringContaining("stdout"),
    });
    expect(
      actions.find((a) => a.tool === "run_tests" && !a.receipt)?.result,
    ).toMatchObject({ error: expect.stringContaining("previous test") });
    expect(
      history.map((j) => [j.tool, j.record.status, j.record.script.revision]),
    ).toEqual([
      ["run_code", "passed", 1],
      ["run_tests", "failed", 1],
      ["run_code", "passed", 2],
      ["run_tests", "passed", 2],
    ]);
    expect(history[3]!.record.checks).toEqual([{ stdout: "3" }]);
    expect(history[3]!.record.script.digest).toBe(digest("console.log(1+2)"));
    expect(seen.length).toBe(4);
    expect(t.reviews).toHaveLength(1);
    expect(t.reviews[0]).toContain("console.log(1+2)");
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await t.turn())?.[1]?.files ?? []).toHaveLength(0);
    const followUp = await getRecentChatMessagesForThreadForUser(
      t.userId,
      t.threadId,
      2,
    );
    expect(followUp?.[1]?.content).toContain(
      "tested the corrected calculation",
    );
    expect(followUp?.[1]?.agentMessages ?? []).toEqual([]);
    expect(JSON.stringify(followUp)).not.toContain("console.log");
    const exported = await getAccountExportForUser(t.userId);
    expect(exported.chatRunJobs).toHaveLength(4);
    expect(JSON.stringify(exported)).not.toContain("sl-c-");
    expect(exported.chatRunFiles.map((f) => f.published)).toEqual([
      false,
      false,
    ]);
    expect(
      (await db().query("SELECT usage_json FROM chat_runs WHERE id=$1", [t.id]))
        .rows[0].usage_json.sandboxSeconds,
    ).toBe(16);
    expect(await jobCount(t.id)).toBe(0);
  });
  it("reopens an attached script directly and verifies the exact selected bytes without creating a draft", async () => {
    const owner = await taskOwner();
    const data = Buffer.from("console.log(3)\n");
    const selected = (await saveChatFileForUser({
      ...owner,
      file: {
        id: randomUUID(),
        name: "original.js",
        mediaType: CHAT_FILE_TYPES.js,
        size: data.length,
        text: data.toString(),
      },
      data,
    }))!;
    const t = await task(
      "Run and test my attached JavaScript script offline. Tell me the result.",
      async (i, run) => {
        if (i === 0)
          return call("run_code", { scriptId: selected.id, inputIds: [] });
        if (i === 1) return testJob(run, [{ stdout: "3" }]);
        return "The program printed 3.";
      },
      { owner, compute: true, files: [selected] },
    );
    await t.drain();
    expect(sdk.executeSandbox).toHaveBeenCalledTimes(2);
    for (const [, program] of sdk.executeSandbox.mock.calls) {
      expect(program).toMatchObject({
        script: data,
        language: "js",
        inputs: [],
      });
    }
    expect(await latestDrafts(t)).toEqual([]);
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await t.turn())?.[1]?.content).toContain("printed 3");
    expect(t.reviews).toHaveLength(1);
  });
  it("uses only selected original bytes, reopens a verified workbook and publishes just the report after machine loss", async () => {
    const owner = await taskOwner(),
      other = await taskOwner();
    const upload = async (o: typeof owner) =>
      (await saveChatFileForUser({
        ...o,
        file: {
          id: randomUUID(),
          name: "Sales.csv",
          mediaType: "text/csv",
          size: CSV.length,
          text: CSV.toString(),
        },
        data: CSV,
      }))!;
    const selected = await upload(owner),
      unselected = await upload(owner),
      foreign = await upload(other);
    const workbook = workbookBytes();
    sdk.executeSandbox.mockResolvedValue(
      success({ stdout: "", file: workbook }),
    );
    const t = await task(
      "From the attached CSV, create an XLSX workbook with a total. Use Python and test the result.",
      async (i, run) => {
        if (i === 0) return script("print('synthetic')", "py");
        if (i <= 3)
          return runCode(run, {
            inputIds: [[foreign.id, unselected.id, selected.id][i - 1]],
            report: REPORT,
          });
        if (i === 4)
          return testJob(run, [
            { cell: "D2", equals: 6 },
            { cell: "D4", equals: 26 },
          ]);
        if (i === 5) return "3 data rows. The total is 26.";
        if (i === 6) return "2 data rows. The total is 28.";
        return "The workbook contains a total of 2 data rows and 3 formulas. The total is 26.";
      },
      { owner, compute: true, files: [selected] },
    );
    await t.advanceMany(9);
    expect(await jobCount(t.id)).toBe(0);
    expect(sdk.executeSandbox).toHaveBeenCalledTimes(1);
    await t.restart();
    await t.drain();
    expect(sdk.executeSandbox).toHaveBeenCalledTimes(2);
    const [one, two] = sdk.executeSandbox.mock.calls;
    expect(one![0]).not.toBe(two![0]);
    expect(one![1]).toEqual(two![1]);
    expect(one![1]).toMatchObject({
      language: "py",
      report: { ...REPORT, numericCells: ["B2", "C2", "B3", "C3"] },
      inputs: [
        { extension: "csv", data: CSV, rows: readTable(CSV, "csv").rows },
      ],
    });
    const final = await t.snapshot();
    expect(final?.status, JSON.stringify(final?.jobs)).toBe("completed");
    expect(t.reviews).toHaveLength(1);
    expect(t.prompts.at(-1)).toContain("Correct the total in the reply");
    expect(t.reviews[0]).toContain("formulas");
    expect(await getRunSnapshot(other.userId, t.id)).toBeNull();
    const files = (await t.turn())![1]!.files!;
    expect(files).toMatchObject([
      { name: REPORT.name, mediaType: CHAT_FILE_TYPES.xlsx },
    ]);
    expect(
      (await getChatFileForUser(t.userId, t.threadId, files[0]!.id))?.data,
    ).toEqual(workbook);
    expect(
      await getChatFileForUser(other.userId, t.threadId, files[0]!.id),
    ).toBeNull();
    expect(JSON.stringify(t.prompts)).not.toContain(
      workbook.toString("base64"),
    );
    expect((await getInferenceQuota(t.userId)).account.used).toBe(1);
  });
  it("carries verified XLSX formulas into both executions and the reopened copy", async () => {
    const owner = await taskOwner();
    const data = workbookBytes();
    const table = readTable(data, "xlsx");
    const selected = (await saveChatFileForUser({
      ...owner,
      file: {
        id: randomUUID(),
        name: REPORT.name,
        mediaType: CHAT_FILE_TYPES.xlsx,
        size: data.length,
        text: tableText(table),
      },
      data,
    }))!;
    sdk.executeSandbox.mockResolvedValue(success({ stdout: "", file: data }));
    const t = await task(
      "Use the attached workbook. Create an XLSX copy and test it.",
      async (i, run) => {
        if (!i) return script("print('synthetic')", "py");
        if (i === 1)
          return runCode(run, {
            inputIds: [selected.id],
            report: { name: "Copy.xlsx" },
          });
        if (i === 2) return testJob(run, [{ cell: "D4", equals: 26 }]);
        return "The workbook contains 3 formulas.";
      },
      { owner, compute: true, files: [selected] },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("completed");
    expect(sdk.executeSandbox).toHaveBeenCalledTimes(2);
    for (const [, program] of sdk.executeSandbox.mock.calls) {
      expect(program.report?.sourceFormulas).toEqual({
        D2: "B2*C2",
        D3: "B3*C3",
        D4: "SUM(D2:D3)",
      });
      expect(program.inputs).toEqual([
        { data, extension: "xlsx", rows: table.rows },
      ]);
    }
    const [copy] = (await t.turn())![1]!.files!;
    expect(copy?.name).toBe("Copy.xlsx");
    const download = await getChatFileForUser(t.userId, t.threadId, copy!.id);
    expect(readTable(download!.data, "xlsx")).toEqual(table);
  });
  it.each([
    "different result",
    "nonzero exit",
    "oversized",
    "unknown",
    "not removed",
    "missing tests",
    "stale patch",
  ])("withholds a claimed success for %s", async (fault) => {
    if (fault === "different result")
      sdk.executeSandbox
        .mockResolvedValueOnce(success())
        .mockResolvedValueOnce(success({ stdout: "4\n" }));
    if (fault === "nonzero exit")
      sdk.executeSandbox.mockResolvedValue(
        success({ exitCode: 1, stderr: "runtime failed" }),
      );
    if (fault === "oversized")
      sdk.executeSandbox.mockResolvedValue(success({ oversized: true }));
    if (fault === "unknown")
      sdk.executeSandbox.mockResolvedValue({
        result: null,
        seconds: 45,
        removed: false,
      });
    if (fault === "not removed")
      sdk.executeSandbox.mockResolvedValue({
        ...success(),
        removed: false,
        seconds: 45,
      });
    const t = await task(
      base,
      async (i, run) => {
        if (i < 2 || (i === 2 && fault !== "missing tests"))
          return simple(i, run);
        if (i === 3 && fault === "stale patch") {
          const v = await current(run);
          return call("edit_file", {
            fileId: v.fileId,
            expectedVersion: v.id,
            find: "1+2",
            replace: "1+5",
          });
        }
        return "Success. All tests passed.";
      },
      { compute: true },
    );
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect(t.reviews).toHaveLength(0);
    expect((await t.turn())?.[1]?.content).not.toContain("Success.");
    if (fault === "unknown" || fault === "not removed") {
      expect(await jobCount(t.id)).toBe(1);
      expect(
        (
          await db().query("SELECT usage_json FROM chat_runs WHERE id=$1", [
            t.id,
          ])
        ).rows[0].usage_json.sandboxSeconds,
      ).toBe(45);
      await db().query(
        "UPDATE chat_sandbox_cleanup SET due_at=now(),created_at=now()-interval '5 minutes' WHERE run_id=$1",
        [t.id],
      );
      sdk.removeSandbox.mockResolvedValueOnce(false);
      await reclaimSandboxes();
      expect(await jobCount(t.id)).toBe(1);
      await reclaimSandboxes();
      expect(sdk.removeSandbox).toHaveBeenCalledTimes(1);
      await db().query(
        "UPDATE chat_sandbox_cleanup SET due_at=now() WHERE run_id=$1",
        [t.id],
      );
      await Promise.all([reclaimSandboxes(), reclaimSandboxes()]);
      expect(sdk.removeSandbox).toHaveBeenCalledTimes(2);
      expect(await jobCount(t.id)).toBe(0);
    }
  });
  it("fences a previously passed result if the receipt, private script or policy changes before publication", async () => {
    for (const fault of ["receipt", "missing script", "policy"]) {
      const t = await task(base, simple, { compute: true });
      await t.advanceMany(10);
      expect((await t.load()).work.next).toBe("publish");
      if (fault === "receipt")
        await db().query(
          "UPDATE chat_run_actions SET receipt_json=receipt_json || '{\"stdout\":\"new\"}'::jsonb WHERE run_id=$1 AND tool='run_tests'",
          [t.id],
        );
      else if (fault === "missing script")
        await db().query("DELETE FROM chat_run_files WHERE run_id=$1", [t.id]);
      else vi.stubEnv("CHAT_TASK_COMPUTE", "0");
      await t.drain();
      expect((await t.snapshot())?.status).toBe("blocked");
    }
  });
  it("withholds the result when an edited private script loses its stored bytes after review", async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), "signloop-script-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    vi.stubEnv("LOCAL_STORAGE_PATH", dir);
    vi.stubEnv("BLOB_STORE_ID", "");
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_ACCESS", "private");
    const owner = await taskOwner();
    const data = Buffer.from("console.log(1+1)\n//" + "a".repeat(132_000));
    const file = (await saveChatFileForUser({
      ...owner,
      file: {
        id: randomUUID(),
        name: "compute.js",
        mediaType: CHAT_FILE_TYPES.js,
        size: data.length,
        text: data.toString(),
      },
      data,
    }))!;
    const t = await task(
      "Run and test my attached script with 1+2 instead of 1+1. Tell me the result.",
      (i, run) =>
        i === 0
          ? call("edit_file", {
              fileId: file.id,
              expectedVersion: file.id,
              find: "1+1",
              replace: "1+2",
            })
          : simple(i, run),
      { owner, files: [file], compute: true },
    );
    await t.advanceMany(10);
    const run = await t.load();
    const { work } = run;
    expect(work.next).toBe("publish");
    expect(work.candidate?.files).toEqual([]);
    const draft = await current(run);
    expect(draft).toMatchObject({ fileId: file.id, revision: 2 });
    const { rows } = await db().query(
      "SELECT storage_key FROM chat_file_objects WHERE version_id=$1",
      [draft.id],
    );
    await rm(join(dir, rows[0].storage_key));
    await t.drain();
    expect((await t.snapshot())?.status).toBe("blocked");
    expect((await t.turn())?.[1]?.content).not.toContain(
      "The answer is three.",
    );
    expect(sdk.executeSandbox).toHaveBeenCalledTimes(2);
  });
  it.each(["cancel_job", "stop", "steer", "delete", "lost worker"] as const)(
    "aborts and fences an active VM on %s",
    async (mode) => {
      const removed = mode === "cancel_job" || mode === "stop";
      let started!: () => void;
      const waiting = new Promise<void>((resolve) => {
        started = resolve;
      });
      sdk.executeSandbox.mockImplementation(async (_name, _program, signal) => {
        started();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        return {
          ...success({ stdout: "should never reach storage" }),
          removed,
          seconds: 45,
        };
      });
      const t = await task(base, simple, { compute: true });
      await t.advanceMany(4);
      // Simulate the final available launch. Recovery must keep the receipt
      // and use none of the next attempt's budget even when the tools disappear.
      if (mode === "lost worker")
        await db().query(
          "UPDATE chat_runs SET usage_json = usage_json || '{\"sandboxSeconds\":555}'::jsonb WHERE id=$1",
          [t.id],
        );
      const active = t.advance();
      await waiting;
      const running = await t.snapshot();
      const job = running!.jobs![0]!;
      expect(job.status).toBe("running");
      const intruder = await taskOwner();
      await expect(
        submitCommand(intruder.userId, t.id, {
          commandId: randomUUID(),
          expectedVersion: running!.version,
          action: { type: "cancel_job", jobId: job.id },
        }),
      ).rejects.toMatchObject({ code: "gone" });
      if (mode === "delete") await deleteChatThreadForUser(t);
      else if (mode === "lost worker") {
        await t.restart();
        // A reconnect can arrive before the new worker reconciles the old
        // receipt. The old job can no longer be cancelled or commit output.
        const snapshot = await t.snapshot();
        expect(snapshot?.jobs?.[0]).toMatchObject({
          id: job.id,
          status: "interrupted",
          summary: expect.stringContaining("stopped"),
        });
        expect(snapshot?.message).toContain("interrupted");
      } else if (mode === "steer")
        await t.command({
          type: "steer",
          text: "Stop the old work and do a different calculation.",
        });
      else if (mode === "cancel_job") {
        await expect(
          t.command({ type: "cancel_job", jobId: randomUUID() }),
        ).rejects.toMatchObject({ code: "stale" });
        await t.command({ type: "cancel_job", jobId: job.id });
      } else await t.command({ type: "stop" });
      await active;
      if (mode === "delete") expect(await t.snapshot()).toBeNull();
      else {
        if (mode === "cancel_job") {
          expect((await t.snapshot())?.status).toBe("paused");
          await t.command({ type: "resume" });
        }
        if (mode === "cancel_job" || mode === "lost worker") {
          const before = (await t.load()).usage;
          await t.advance();
          expect((await t.snapshot())?.jobs?.[0]?.status).toBe("interrupted");
          const after = (await t.load()).usage;
          expect(after.sandboxSeconds).toBe(mode === "lost worker" ? 600 : 45);
          expect(after.storedBytes).toBe(before.storedBytes);
        }
        if (mode !== "stop") await t.command({ type: "stop" });
        await t.drain();
        expect((await t.snapshot())?.status).toBe("cancelled");
        expect(JSON.stringify(await getActions(t))).not.toContain(
          "should never reach storage",
        );
      }
      expect(sdk.executeSandbox).toHaveBeenCalledTimes(1);
      await db().query("UPDATE chat_sandbox_cleanup SET due_at=now()");
      await reclaimSandboxes();
      expect(sdk.removeSandbox).toHaveBeenCalledTimes(removed ? 0 : 1);
      expect(
        (await db().query("SELECT name FROM chat_sandbox_cleanup")).rowCount,
      ).toBe(0);
    },
    12_000,
  );
  it.each(["owner", "service"] as const)(
    "explains the daily %s limit without charging VM time or leaving a claim",
    async (scope) => {
      const t = await task(base, simple, { compute: true });
      const owner = "sandbox:" + admissionLimits(t.userId).principal;
      const bucket = scope === "owner" ? owner : "sandbox";
      await db().query(
        "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES($1,date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',$2)",
        [bucket, DAILY_SANDBOXES[scope]],
      );
      await t.drain();
      expect(sdk.executeSandbox).not.toHaveBeenCalled();
      expect(await jobCount(t.id)).toBe(0);
      expect((await t.snapshot())?.status).toBe("blocked");
      expect((await t.turn())?.[1]?.content).toContain(
        "daily limit for running code",
      );
      expect(
        (
          await db().query("SELECT usage_json FROM chat_runs WHERE id=$1", [
            t.id,
          ])
        ).rows[0].usage_json.sandboxSeconds,
      ).toBe(0);
      expect(
        (
          await db().query(
            "SELECT bucket, requests FROM chat_request_budgets WHERE bucket IN ('sandbox',$1)",
            [owner],
          )
        ).rows,
      ).toEqual([{ bucket, requests: DAILY_SANDBOXES[scope] }]);
      const [script] = await latestDrafts(t);
      expect((await openDraft(t, script!.id))?.revision).toBe(1);
    },
  );
});
