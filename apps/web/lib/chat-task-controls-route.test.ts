import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The operator route over the real retirement module, with its SQL and the recovery sweep
// replaced: each statement the route sends is recorded and answered here.
const { query, recoverTasks } = vi.hoisted(() => ({
  query: vi.fn(),
  recoverTasks: vi.fn(),
}));
vi.mock("@vercel/postgres", () => ({ sql: { query } }));
vi.mock("@/lib/server-db", () => ({ ensureSchema: async () => {} }));
vi.mock("@/lib/chat-runs/dispatch", () => ({ recoverTasks }));
// Unified turns have their own sweep (lib/chat-turns/handoff.integration.test.ts).
vi.mock("@/lib/chat-turns/dispatch", () => ({
  recoverTurns: async () => ({ claimed: 0, started: 0, pruned: 0, backlog: 0, failed: false }),
  releaseFencedTurns: async () => {},
}));
// The real comparison, observed: every bearer must reach it as two 32-byte digests.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

import { timingSafeEqual } from "node:crypto";
import { GET, POST } from "@/app/api/internal/chat-task-controls/route";
import { RETIREMENT_SWEEP } from "@/lib/chat-runs/retirement";
import { TASK_WORKER_CONTRACT } from "@/lib/chat-runs/runtime-fence";

const SECRET = "operator-secret-0123456789abcdefghijklmnop";
const SERVING = "dpl_serving123";
const controls = {
  startsOpen: true,
  minWorkerContract: 0,
  drainingDeployments: [],
  fencedDeployments: [],
  note: null,
  updatedAt: "2026-12-16T10:00:00.000Z",
};
const report = {
  controls,
  runs: { active: 0 },
  workers: [],
  outstandingRunIds: [],
};
const swept = { claimed: 2, started: 2, failed: false };

/** Answers for release_chat_task_workers(), in order; the last repeats. */
let releases: (object | Error)[] = [];
const statements = (pattern: RegExp) =>
  query.mock.calls.filter(([text]) => pattern.test(String(text)));

function answer(text: string, values?: unknown[]) {
  if (/set_chat_task_controls/.test(text)) return { rows: [{ "?column?": 1 }] };
  if (/release_chat_task_workers/.test(text)) {
    const next = releases.length > 1 ? releases.shift()! : releases[0]!;
    if (next instanceof Error) throw next;
    return { rows: [next] };
  }
  if (/chat_task_drain_report/.test(text))
    return { rows: [{ report: { ...report, queriedWith: values } }] };
  throw new Error(`Unexpected statement: ${text}`);
}
const deadlock = () =>
  Object.assign(new Error("deadlock detected on chat_runs"), { code: "40P01" });

const request = (
  method: "GET" | "POST",
  options: { authorization?: string; body?: string; contentType?: string } = {},
) =>
  new Request("https://signloop.example/api/internal/chat-task-controls", {
    method,
    headers: {
      ...(options.authorization === undefined
        ? { authorization: `Bearer ${SECRET}` }
        : options.authorization
          ? { authorization: options.authorization }
          : {}),
      ...(method === "POST"
        ? { "content-type": options.contentType ?? "application/json" }
        : {}),
    },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
const post = (
  change: unknown,
  options: { authorization?: string; contentType?: string } = {},
) =>
  POST(
    request("POST", {
      ...options,
      body: typeof change === "string" ? change : JSON.stringify(change),
    }),
  );

beforeEach(() => {
  vi.stubEnv("CHAT_TASK_OPERATOR_SECRET", SECRET);
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", SERVING);
  vi.stubEnv("VERCEL_ENV", "production");
  releases = [{ leasesEnded: 0, schedulersReleased: 0 }];
  query.mockImplementation(async (text: string, values?: unknown[]) =>
    answer(text, values),
  );
  recoverTasks.mockResolvedValue(swept);
});
afterEach(() => {
  query.mockReset();
  recoverTasks.mockReset();
  vi.mocked(timingSafeEqual).mockClear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("authorization", () => {
  it("answers every unauthorized request as a missing, uncached route and touches nothing", async () => {
    const refused: Response[] = [];
    for (const authorization of [
      "",
      "Bearer wrong-secret-0123456789abcdefghijklmnop",
      `bearer ${SECRET}`,
      SECRET,
      `Bearer ${SECRET} extra`,
      `Bearer ${SECRET.slice(0, -1)}`,
    ]) {
      refused.push(await GET(request("GET", { authorization })));
      refused.push(await post({}, { authorization }));
    }
    vi.stubEnv("CHAT_TASK_OPERATOR_SECRET", "too-short-but-matching");
    refused.push(
      await GET(
        request("GET", { authorization: "Bearer too-short-but-matching" }),
      ),
    );
    refused.push(
      await post(
        { fence: "dpl_bad" },
        { authorization: "Bearer too-short-but-matching" },
      ),
    );
    vi.stubEnv("CHAT_TASK_OPERATOR_SECRET", undefined);
    refused.push(
      await GET(request("GET", { authorization: "Bearer undefined" })),
    );
    for (const response of refused) {
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
    expect(query).not.toHaveBeenCalled();
    expect(recoverTasks).not.toHaveBeenCalled();
    for (const [given, expected] of vi.mocked(timingSafeEqual).mock.calls) {
      expect(given.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
  });

  it("shows the serving worker, the controls and the report", async () => {
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.self).toEqual({
      contract: TASK_WORKER_CONTRACT,
      deployment: SERVING,
    });
    expect(body.controls).toEqual(controls);
    // The report is read for the serving worker's contract.
    expect(body.report.queriedWith).toEqual([TASK_WORKER_CONTRACT]);
    expect(
      statements(/set_chat_task_controls|release_chat_task_workers/),
    ).toEqual([]);
    expect(recoverTasks).not.toHaveBeenCalled();
  });

  it("answers 503 without database details when the report fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    query.mockRejectedValue(
      new Error("relation chat_task_controls private detail"),
    );
    const response = await GET(request("GET"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(
      JSON.stringify([await response.json(), errors.mock.calls]),
    ).not.toMatch(/private|relation/);
  });
});

describe("changes", () => {
  it.each([
    ["an unknown field", { fence: "dpl_bad", force: true }],
    ["a non-boolean switch", { startsOpen: "false" }],
    ["a fractional contract", { minWorkerContract: 1.5 }],
    ["a negative contract", { minWorkerContract: -1 }],
    ["a malformed deployment", { drain: "dpl bad" }],
    ["an empty deployment", { fence: "" }],
    ["a long deployment", { restore: "d".repeat(129) }],
    ["a long note", { note: "n".repeat(501) }],
    ["a note with a NUL", { note: "stop\u0000" }],
    ["an array", []],
    ["null", null],
    ["malformed JSON", "{"],
  ])("refuses %s and changes nothing", async (_, change) => {
    const response = await post(change);
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "Invalid task controls change.",
    });
    expect(query).not.toHaveBeenCalled();
    expect(recoverTasks).not.toHaveBeenCalled();
  });

  it("refuses a body that is not JSON or larger than 2 KiB", async () => {
    expect((await post({}, { contentType: "text/plain" })).status).toBe(415);
    const large = await post({
      note: "n".repeat(500),
      padding: "p".repeat(2048),
    });
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({ error: "The change is too large." });
    expect(query).not.toHaveBeenCalled();
  });

  it("treats {} as release and sweep, changing no control", async () => {
    releases = [{ leasesEnded: 1, schedulersReleased: 0 }];
    const response = await post({});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      self: { contract: TASK_WORKER_CONTRACT, deployment: SERVING },
      controls,
      released: { leasesEnded: 1, schedulersReleased: 0 },
      swept,
      report: { ...report, queriedWith: [TASK_WORKER_CONTRACT] },
    });
    expect(statements(/set_chat_task_controls/)).toEqual([]);
    expect(statements(/release_chat_task_workers/)).toHaveLength(1);
    expect(recoverTasks.mock.calls).toEqual([[RETIREMENT_SWEEP]]);
    expect(RETIREMENT_SWEEP).toEqual({
      maxRuns: 16,
      claimMs: 8_000,
      returnMs: 15_000,
    });
  });

  it("applies the change, then releases in its own statement, then sweeps after a drain, fence or contract change", async () => {
    for (const change of [
      { drain: "dpl_old" },
      { fence: "dpl_bad", note: "Rollback" },
      { minWorkerContract: 1 },
    ]) {
      query.mockClear();
      recoverTasks.mockClear();
      expect((await post(change)).status).toBe(200);
      const order = query.mock.calls.map(([text]) =>
        /set_chat/.test(text)
          ? "set"
          : /release/.test(text)
            ? "release"
            : "report",
      );
      expect(order).toEqual(["set", "release", "report"]);
      expect(recoverTasks).toHaveBeenCalledExactlyOnceWith(RETIREMENT_SWEEP);
    }
    expect(statements(/set_chat_task_controls/)[0]![1]).toEqual([
      null,
      1,
      null,
      null,
      null,
      null,
    ]);
  });

  it("sweeps after a switch or note change only when the release freed a scheduler", async () => {
    expect(
      (await post({ startsOpen: false, note: "Maintenance" })).status,
    ).toBe(200);
    expect(statements(/set_chat_task_controls/)[0]![1]).toEqual([
      false,
      null,
      null,
      null,
      null,
      "Maintenance",
    ]);
    expect(recoverTasks).not.toHaveBeenCalled();
    expect(
      (await (await post({ restore: "dpl_bad" })).json()).swept,
    ).toBeNull();
    releases = [{ leasesEnded: 0, schedulersReleased: 2 }];
    expect((await post({ startsOpen: true })).status).toBe(200);
    expect(recoverTasks).toHaveBeenCalledExactlyOnceWith(RETIREMENT_SWEEP);
  });

  it("never stops the deployment serving the request", async () => {
    for (const change of [
      { drain: SERVING },
      { fence: SERVING },
      { minWorkerContract: TASK_WORKER_CONTRACT + 1 },
      { fence: "dpl_other", drain: SERVING },
    ]) {
      const response = await post(change);
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Refusing to stop the deployment serving this request.",
      });
    }
    // Without its own deployment ID a deployment claims as local, and refuses to fence local.
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", undefined);
    expect((await post({ fence: "local" })).status).toBe(409);
    expect(query).not.toHaveBeenCalled();
    expect(recoverTasks).not.toHaveBeenCalled();
  });

  it("follows the rollback sequence: refused from the bad deployment, then fenced from the promoted one", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_bad");
    expect((await post({ fence: "dpl_bad" })).status).toBe(409);
    expect(query).not.toHaveBeenCalled();

    // Instant rollback: the earlier deployment now serves the production domain.
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_earlier");
    releases = [{ leasesEnded: 2, schedulersReleased: 3 }];
    const fenced = await post({ fence: "dpl_bad" });
    expect(fenced.status).toBe(200);
    expect(await fenced.json()).toMatchObject({
      self: { contract: TASK_WORKER_CONTRACT, deployment: "dpl_earlier" },
      released: { leasesEnded: 2, schedulersReleased: 3 },
      swept,
    });
    expect(statements(/set_chat_task_controls/)[0]![1]).toEqual([
      null,
      null,
      null,
      "dpl_bad",
      null,
      null,
    ]);
    // Repeated until the bad worker is ready to retire; each releases and sweeps again.
    releases = [{ leasesEnded: 0, schedulersReleased: 0 }];
    expect((await post({})).status).toBe(200);
    expect(recoverTasks).toHaveBeenCalledTimes(2);
    // Restored once the bad code is gone.
    expect((await post({ restore: "dpl_bad" })).status).toBe(200);
    expect(statements(/set_chat_task_controls/).at(-1)![1]).toEqual([
      null,
      null,
      null,
      null,
      "dpl_bad",
      null,
    ]);
  });

  it("keeps local workers fenced on production and lets other environments restore them", async () => {
    expect((await post({ fence: "local" })).status).toBe(200);
    const refused = await post({ restore: "local" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: "Local workers stay fenced on production.",
    });
    expect(statements(/set_chat_task_controls/)).toHaveLength(1);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect((await post({ restore: "local" })).status).toBe(200);
    expect(statements(/set_chat_task_controls/)).toHaveLength(2);
  });

  it("retries a deadlocked release up to three times", async () => {
    releases = [
      deadlock(),
      deadlock(),
      deadlock(),
      { leasesEnded: 1, schedulersReleased: 1 },
    ];
    const response = await post({ fence: "dpl_bad" });
    expect(response.status).toBe(200);
    expect((await response.json()).released).toEqual({
      leasesEnded: 1,
      schedulersReleased: 1,
    });
    expect(statements(/set_chat_task_controls/)).toHaveLength(1);
    expect(statements(/release_chat_task_workers/)).toHaveLength(4);
  });

  it("answers 503 once the release keeps failing, without retrying other errors or leaking details", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    releases = [deadlock()];
    const deadlocked = await post({ fence: "dpl_bad" });
    expect(deadlocked.status).toBe(503);
    expect(statements(/release_chat_task_workers/)).toHaveLength(4);
    query.mockClear();
    releases = [
      Object.assign(new Error("canceling statement private detail"), {
        code: "57014",
      }),
    ];
    const cancelled = await post({});
    expect(cancelled.status).toBe(503);
    expect(statements(/release_chat_task_workers/)).toHaveLength(1);
    expect(recoverTasks).not.toHaveBeenCalled();
    expect(
      JSON.stringify([
        await deadlocked.json(),
        await cancelled.json(),
        errors.mock.calls,
      ]),
    ).not.toMatch(/private|deadlock|chat_runs/);
  });
});
