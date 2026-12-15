// Explicit opt-in only. The same worker as a saved turn, real PostgreSQL and
// Vercel Sandbox, with a scripted model. No user data or hosted model requests.
import {
  database,
  db,
  setupTaskDatabase,
  taskOwner,
} from "@/lib/chat-runs/test-database";
import { randomUUID } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { task } from "@/lib/chat-runs/test-worker";
import { getActions, latestDrafts, openDraft } from "@/lib/chat-runs/artifacts";
import { digest } from "@/lib/chat-runs/store";
import { getChatFileForUser, saveChatFileForUser } from "@/lib/server-db";
import { jobs } from "@/lib/chat-runs/compute/jobs";
import { readTable } from "@/lib/chat-runs/compute/workbook";
import { reconcile } from "@/lib/chat-runs/compute/table";
import { CSV, REPORT } from "@/lib/chat-runs/compute/test-workbook";
import type { RunRow } from "@/lib/chat-runs/types";
import type { executeSandbox } from "@/lib/chat-runs/compute/sandbox";

const trial = vi.hoisted(() => ({
  names: new Set<string>(),
  removals: 0,
  skipped: false,
}));
// Limit the number of live calls even in the event of an accidental worker loop.
// Nothing about the adapter, execution, cleanup or job receipts is simulated.
vi.mock("@/lib/chat-runs/compute/sandbox", async (original) => {
  const sdk =
    await original<typeof import("@/lib/chat-runs/compute/sandbox")>();
  const execute: typeof executeSandbox = async (name, program, signal) => {
    if (
      trial.names.size >= 6 ||
      trial.names.has(name) ||
      trial.removals !== trial.names.size
    ) {
      trial.skipped = true;
      throw Error("Trial refused to allocate another machine");
    }
    trial.names.add(name);
    const result = await sdk.executeSandbox(name, program, signal);
    if (result.removed) trial.removals++;
    return result;
  };
  return { ...sdk, executeSandbox: execute };
});

const call = (name: string, input: unknown) => [{ name, input }];
const script = async (run: RunRow) =>
  (await latestDrafts(run)).find((v) => v.name.startsWith("calculate."))!;
const last = async (run: RunRow) => jobs(await getActions(run)).at(-1)!;
async function checkCleanup(id: string) {
  const intents = await db().query(
    "SELECT count(*)::int AS n FROM chat_sandbox_cleanup WHERE run_id=$1",
    [id],
  );
  expect(intents.rows[0].n).toBe(0);
  expect(trial.removals).toBe(trial.names.size);
  expect(trial.skipped).toBe(false);
}
const python = `import json, csv
with open("inputs.json") as f:
    manifest = json.load(f)
with open(manifest[0]["path"], newline="") as f:
    rows = list(csv.reader(f))
assert rows == manifest[0]["rows"]
rows[0].append("Amount")
for row in rows[1:]:
    row.append(int(row[1]) * int(row[2]))
rows.append(["Total", "", "", sum(row[3] for row in rows[1:])])
print(json.dumps(rows))`;

database("saved tasks using live, disposable Sandbox machines", () => {
  setupTaskDatabase();
  beforeAll(() => {
    vi.stubEnv("CHAT_TASK_FILES", "1");
    vi.stubEnv("CHAT_TASK_COMPUTE", "1");
    for (const name of [
      "PRIMARY_LLM_BASE_URL",
      "OPENROUTER_API_KEY",
      "GEMINI_API_KEY",
      "BRAVE_SEARCH_API_KEY",
      "JINA_API_KEY",
      "FIRECRAWL_API_KEY",
      "LANGFUSE_SECRET_KEY",
      "LANGFUSE_PUBLIC_KEY",
    ])
      vi.stubEnv(name, "");
  });

  it("regenerates byte-identical XLSX after deletion and worker replacement", async () => {
    const owner = await taskOwner();
    const selected = await saveChatFileForUser({
      ...owner,
      file: {
        id: randomUUID(),
        name: "Orders.csv",
        mediaType: "text/csv",
        size: CSV.length,
        text: CSV.toString(),
      },
      data: CSV,
    });
    expect(selected).toBeTruthy();
    const t = await task(
      "From the attached CSV, create an XLSX workbook with a total. Use Python and test the result.",
      async (i, run) => {
        if (i === 0)
          return call("create_file", {
            name: "calculate",
            format: "py",
            content: python,
          });
        if (i === 1)
          return call("run_code", {
            scriptId: (await script(run)).id,
            inputIds: [selected!.id],
            report: REPORT,
          });
        if (i === 2)
          return call("run_tests", {
            jobId: (await last(run)).id,
            assertions: [
              { cell: "D2", equals: 6 },
              { cell: "D3", equals: 20 },
              { cell: "D4", equals: 26 },
            ],
          });
        return "The two line amounts are 6 and 20. The grand total is 26.";
      },
      { owner, files: [selected!], compute: true },
    );
    await t.advanceMany(5);
    const build = jobs(await getActions(t))[0]!;
    expect(build?.record.status, build?.record.summary).toBe("passed");
    expect((await openDraft(t, build.record.script.id))?.data.toString()).toBe(
      python,
    );
    expect(trial.removals).toBe(1);
    await checkCleanup(t.id);
    await t.restart();
    await t.drain();
    const [first, test] = jobs(await getActions(t));
    expect((await t.snapshot())?.status, test?.record.summary).toBe(
      "completed",
    );
    expect(test?.record.resultDigest).toBe(first?.record.resultDigest);
    expect(test?.record.script.digest).toBe(digest(python));
    expect(test?.record.inputs[0]?.digest).toBe(digest(CSV));
    expect(trial.removals).toBe(2);
    await checkCleanup(t.id);
    const files = (await t.turn())![1]!.files!;
    expect(files).toHaveLength(1);
    const saved = await getChatFileForUser(t.userId, t.threadId, files[0]!.id);
    expect(digest(saved!.data)).toBe(test!.record.output!.digest);
    const results = reconcile(
      readTable(CSV, "csv"),
      REPORT,
      readTable(saved!.data, "xlsx"),
    );
    expect(results).toEqual({ rows: 2, formulas: 3, total: "26" });
    console.info("Workbook trial", {
      ...results,
      bytes: saved!.data.length,
      machines: 2,
      removed: 2,
    });
  });
  it("preserves failed checks and tests the exact corrected JS revision after a restart", async () => {
    const before = trial.names.size;
    const t = await task(
      "Run and test a JavaScript calculation offline.",
      async (i, run) => {
        if (i === 0)
          return call("create_file", {
            name: "calculate",
            format: "js",
            content: "console.log(1+1)",
          });
        const version = await script(run);
        if (i === 1 || i === 4)
          return call("run_code", { scriptId: version.id, inputIds: [] });
        if (i === 2)
          return call("run_tests", {
            jobId: (await last(run)).id,
            assertions: [{ stdout: "3" }],
          });
        if (i === 3)
          return call("edit_file", {
            fileId: version.fileId,
            expectedVersion: version.id,
            find: "1+1",
            replace: "1+2",
          });
        if (i === 5) return call("run_tests", { jobId: (await last(run)).id });
        return "The corrected calculation returned 3 and passed the check.";
      },
      { compute: true },
    );
    await t.advanceMany(7);
    const failure = jobs(await getActions(t)).at(-1);
    expect(failure?.record, failure?.record.summary).toMatchObject({
      status: "failed",
      stdout: "2\n",
      exitCode: 0,
      assertionFailed: true,
    });
    await checkCleanup(t.id);
    await t.restart();
    await t.drain();
    const history = jobs(await getActions(t));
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
    expect(history[3]!.record.stdout).toBe("3\n");
    expect((await t.snapshot())?.status).toBe("completed");
    expect(trial.names.size - before).toBe(4);
    await checkCleanup(t.id);
    console.info("Script trial", {
      failedRevision: 1,
      passedRevision: 2,
      machines: 4,
      removed: 4,
    });
  });
});
