import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DAILY_WORKFLOW_UNITS as DRIVER_DAILY_UNITS,
  previewWorkflowUnits,
  START_RESERVE_UNITS as DRIVER_START_RESERVE,
} from "@/evals/hosted/guards";
import { WORKFLOW_UNITS_USED } from "@/evals/hosted/sql";
import { INLINE_CHAT_BYTES } from "../chat-file-storage";
import { INFERENCE_POLICY } from "../inference-policy";
import { TASK_MAX_HANDOFFS, TASK_MAX_ITERATIONS } from "@/workflows/chat-task";
import { DAILY_OPERATIONS, DAILY_SANDBOXES } from "./admission";
import { TASK_LIMITS } from "./budget";
import { SANDBOX_SECONDS } from "./compute/sandbox";
import { OPERATION_MS } from "./operations";
import { STEP_FAILURE_DELAYS_MS, TASK_SLEEP_CAP_MS } from "./schedule-policy";
import {
  ALLOWANCE_JITTER_MS,
  allowanceResumeAt,
  DAILY_WORKFLOW_UNITS,
  dailyWorkflowUnits,
  EVENTS_PER_UNIT,
  MAX_PREVIEW_WORKFLOW_UNITS,
  nextUtcMidnight,
  reserveWorkflowUnit,
  START_RESERVE_UNITS,
  workflowAllowanceApplies,
  workflowStartsAllowed,
  workflowUnitsLeft,
} from "./workflow-allowance";

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@vercel/postgres", () => ({ sql: db }));
vi.mock("@/lib/server-db", () => ({ ensureSchema: vi.fn() }));

const HOBBY_WORKFLOW_EVENTS = 50_000;
const DAY_MS = 86_400_000;

beforeEach(() => {
  // A clean environment: nothing of the machine's own decides these tests.
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("where the allowance applies", () => {
  it("applies only on Vercel, whose system variable VERCEL is 1", () => {
    expect(workflowAllowanceApplies()).toBe(false);
    for (const value of ["0", "true", "yes", " 1", "1 "]) {
      vi.stubEnv("VERCEL", value);
      expect(workflowAllowanceApplies()).toBe(false);
    }
    vi.stubEnv("VERCEL", "1");
    expect(workflowAllowanceApplies()).toBe(true);
  });

  it("reserves, counts and refuses nothing off Vercel, without touching the database", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "1");
    for (let i = 0; i < 3; i++) expect(await reserveWorkflowUnit()).toBe(true);
    expect(await workflowUnitsLeft()).toBe(Number.POSITIVE_INFINITY);
    expect(await workflowStartsAllowed()).toBe(true);
    const client = { query: vi.fn() };
    expect(await workflowStartsAllowed(client)).toBe(true);
    expect(db.query).not.toHaveBeenCalled();
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe("today's units", () => {
  it("are 250 a day per database, with at most 2,000 on a preview", () => {
    expect(DAILY_WORKFLOW_UNITS).toBe(250);
    expect(MAX_PREVIEW_WORKFLOW_UNITS).toBe(2_000);
    expect(START_RESERVE_UNITS).toBe(20);
    expect(dailyWorkflowUnits()).toBe(250);
  });

  it("honour CHAT_TASK_WORKFLOW_UNITS only on a preview and only from 1 to 2,000", () => {
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "2000");
    for (const environment of ["production", "development", "", "Preview"]) {
      vi.stubEnv("VERCEL_ENV", environment);
      expect(dailyWorkflowUnits()).toBe(250);
    }
    vi.stubEnv("VERCEL_ENV", "preview");
    for (const [raw, units] of [
      ["2000", 2_000],
      ["1", 1],
      ["300", 300],
      [" 12 ", 12],
      ["0", 250],
      ["2001", 250],
      ["-3", 250],
      ["1.5", 250],
      ["1e3", 250],
      ["0x10", 250],
      ["lots", 250],
      ["", 250],
      ["99999999999999999999", 250],
    ] as const) {
      vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", raw);
      expect(dailyWorkflowUnits(), raw).toBe(units);
    }
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", undefined);
    expect(dailyWorkflowUnits()).toBe(250);
  });

  it("are the units the hosted-trial driver budgets for", () => {
    expect(DRIVER_DAILY_UNITS).toBe(DAILY_WORKFLOW_UNITS);
    expect(DRIVER_START_RESERVE).toBe(START_RESERVE_UNITS);
    for (const environment of ["preview", "production", undefined])
      for (const raw of [
        undefined,
        "",
        "0",
        "1",
        " 12 ",
        "250",
        "2000",
        "2001",
        "1.5",
        "lots",
      ]) {
        vi.stubEnv("VERCEL_ENV", environment);
        vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", raw);
        expect(dailyWorkflowUnits(), `${environment} ${raw}`).toBe(
          previewWorkflowUnits(raw, environment),
        );
      }
    // The driver reads the same bucket and day that reservations write.
    expect(WORKFLOW_UNITS_USED).toContain("bucket = 'workflow'");
    expect(WORKFLOW_UNITS_USED).toContain(
      "date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    );
  });
});

describe("on Vercel", () => {
  beforeEach(() => vi.stubEnv("VERCEL", "1"));

  it("reserves one unit of today's workflow bucket with one atomic upsert", async () => {
    db.query
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rowCount: 0 });
    expect(await reserveWorkflowUnit()).toBe(true);
    expect(await reserveWorkflowUnit()).toBe(false);
    expect(db.query).toHaveBeenCalledTimes(2);
    const [query, params] = db.query.mock.calls[0]!;
    expect(query).toContain("INSERT INTO chat_request_budgets");
    expect(query).toContain("'workflow'");
    expect(query).toContain(
      "date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    );
    expect(query).toContain("ON CONFLICT (bucket,window_start) DO UPDATE");
    expect(query).toContain("WHERE b.requests<$1::integer");
    expect(params).toEqual([250]);
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("CHAT_TASK_WORKFLOW_UNITS", "2000");
    db.query.mockResolvedValueOnce({ rowCount: 1 });
    await reserveWorkflowUnit();
    expect(db.query.mock.calls[2]![1]).toEqual([2_000]);
  });

  it("counts the units left and refuses starts below the reserve of 20", async () => {
    const used = (n: number | undefined) =>
      db.query.mockResolvedValueOnce({
        rows: n === undefined ? [] : [{ used: n }],
      });
    used(0);
    expect(await workflowUnitsLeft()).toBe(250);
    used(undefined);
    expect(await workflowUnitsLeft()).toBe(250);
    used(249);
    expect(await workflowUnitsLeft()).toBe(1);
    used(300);
    expect(await workflowUnitsLeft()).toBe(0);
    used(230);
    expect(await workflowStartsAllowed()).toBe(true);
    used(231);
    expect(await workflowStartsAllowed()).toBe(false);
    expect(db.query.mock.calls[0]![0]).toContain("bucket='workflow'");
    // Inside a transaction, the caller's client reads.
    const client = {
      query: vi.fn().mockResolvedValue({ rows: [{ used: 240 }] }),
    };
    expect(await workflowStartsAllowed(client)).toBe(false);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledTimes(6);
  });
});

describe("the reset", () => {
  it("is the next 00:00 UTC, whatever the time of day", () => {
    for (const [now, midnight] of [
      ["2026-12-16T00:00:00.000Z", "2026-12-17T00:00:00.000Z"],
      ["2026-12-16T13:45:10.123Z", "2026-12-17T00:00:00.000Z"],
      ["2026-12-16T23:59:59.999Z", "2026-12-17T00:00:00.000Z"],
      ["2026-12-31T23:30:00.000Z", "2027-01-01T00:00:00.000Z"],
      ["2028-02-28T12:00:00.000Z", "2028-02-29T00:00:00.000Z"],
      ["2026-12-16T01:30:00.000+03:00", "2026-12-16T00:00:00.000Z"],
    ] as const)
      expect(nextUtcMidnight(new Date(now)).toISOString(), now).toBe(midnight);
  });

  it("restarts parked runs within 15 minutes after it", () => {
    const now = new Date("2026-12-16T18:00:00Z");
    const midnight = Date.parse("2026-12-17T00:00:00Z");
    expect(ALLOWANCE_JITTER_MS).toBe(15 * 60_000);
    const draws: number[] = [];
    const draw = (max: number) => {
      draws.push(max);
      return 123_456;
    };
    expect(allowanceResumeAt(now, draw).getTime()).toBe(midnight + 123_456);
    expect(draws).toEqual([ALLOWANCE_JITTER_MS + 1]);
    expect(allowanceResumeAt(now, () => 0).getTime()).toBe(midnight);
    expect(allowanceResumeAt(now, (max) => max - 1).getTime()).toBe(
      midnight + ALLOWANCE_JITTER_MS,
    );
    for (const odd of [-5, Number.NaN, 10 * ALLOWANCE_JITTER_MS, 0.5])
      expect(
        allowanceResumeAt(now, () => odd).getTime(),
      ).toBeGreaterThanOrEqual(midnight);
    expect(
      allowanceResumeAt(now, () => 10 * ALLOWANCE_JITTER_MS).getTime(),
    ).toBe(midnight + ALLOWANCE_JITTER_MS);
    for (let i = 0; i < 200; i++) {
      const at = allowanceResumeAt(now).getTime();
      expect(at).toBeGreaterThanOrEqual(midnight);
      expect(at).toBeLessThanOrEqual(midnight + ALLOWANCE_JITTER_MS);
      expect(Number.isInteger(at)).toBe(true);
    }
  });
});

describe("the bound", () => {
  it("keeps a database inside Hobby's 50,000 Workflow events in any 31 UTC days", () => {
    expect(EVENTS_PER_UNIT).toBe(5);
    expect(DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT).toBe(1_250);
    expect(31 * DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT).toBe(38_750);
    expect(
      HOBBY_WORKFLOW_EVENTS - 31 * DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT,
    ).toBe(11_250);
    // The preview override stays inside the hosted trials' 10,000-event cap for a day.
    expect(MAX_PREVIEW_WORKFLOW_UNITS * EVENTS_PER_UNIT).toBe(10_000);
  });

  it("rechecks an owner wait hourly, so 24 hours cost 24 steps", () => {
    expect(TASK_SLEEP_CAP_MS).toBe(60 * 60_000);
    expect(Math.ceil(DAY_MS / TASK_SLEEP_CAP_MS)).toBe(24);
  });
});

describe("docs/agent-loop-capacity.md", () => {
  const doc = readFileSync(
    fileURLToPath(
      new URL("../../../../docs/agent-loop-capacity.md", import.meta.url),
    ),
    "utf8",
  );
  const value = (v: number | readonly number[]) =>
    typeof v === "number"
      ? v.toLocaleString("en-US")
      : v.map((n) => n.toLocaleString("en-US")).join(" / ");
  const rows: [string, number | readonly number[], string, string][] = [
    [
      "DAILY_WORKFLOW_UNITS",
      DAILY_WORKFLOW_UNITS,
      "workflow-allowance.ts",
      "lib/chat-runs/workflow-allowance.ts",
    ],
    [
      "MAX_PREVIEW_WORKFLOW_UNITS",
      MAX_PREVIEW_WORKFLOW_UNITS,
      "workflow-allowance.ts",
      "lib/chat-runs/workflow-allowance.ts",
    ],
    [
      "START_RESERVE_UNITS",
      START_RESERVE_UNITS,
      "workflow-allowance.ts",
      "lib/chat-runs/workflow-allowance.ts",
    ],
    [
      "EVENTS_PER_UNIT",
      EVENTS_PER_UNIT,
      "workflow-allowance.ts",
      "lib/chat-runs/workflow-allowance.ts",
    ],
    [
      "ALLOWANCE_JITTER_MS",
      ALLOWANCE_JITTER_MS,
      "workflow-allowance.ts",
      "lib/chat-runs/workflow-allowance.ts",
    ],
    [
      "TASK_SLEEP_CAP_MS",
      TASK_SLEEP_CAP_MS,
      "schedule-policy.ts",
      "lib/chat-runs/schedule-policy.ts",
    ],
    [
      "STEP_FAILURE_DELAYS_MS",
      STEP_FAILURE_DELAYS_MS,
      "schedule-policy.ts",
      "lib/chat-runs/schedule-policy.ts",
    ],
    [
      "TASK_MAX_ITERATIONS",
      TASK_MAX_ITERATIONS,
      "chat-task.ts",
      "workflows/chat-task.ts",
    ],
    [
      "TASK_MAX_HANDOFFS",
      TASK_MAX_HANDOFFS,
      "chat-task.ts",
      "workflows/chat-task.ts",
    ],
    [
      "OPERATION_MS",
      OPERATION_MS,
      "operations.ts",
      "lib/chat-runs/operations.ts",
    ],
    [
      "DAILY_OPERATIONS.owner",
      DAILY_OPERATIONS.owner,
      "admission.ts",
      "lib/chat-runs/admission.ts",
    ],
    [
      "DAILY_OPERATIONS.service",
      DAILY_OPERATIONS.service,
      "admission.ts",
      "lib/chat-runs/admission.ts",
    ],
    [
      "DAILY_SANDBOXES.owner",
      DAILY_SANDBOXES.owner,
      "admission.ts",
      "lib/chat-runs/admission.ts",
    ],
    [
      "DAILY_SANDBOXES.service",
      DAILY_SANDBOXES.service,
      "admission.ts",
      "lib/chat-runs/admission.ts",
    ],
    [
      "SANDBOX_SECONDS",
      SANDBOX_SECONDS,
      "sandbox.ts",
      "lib/chat-runs/compute/sandbox.ts",
    ],
    [
      "TASK_LIMITS.sandboxSeconds",
      TASK_LIMITS.sandboxSeconds,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.storedBytes",
      TASK_LIMITS.storedBytes,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.inputTokens",
      TASK_LIMITS.inputTokens,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.outputTokens",
      TASK_LIMITS.outputTokens,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.pageReads",
      TASK_LIMITS.pageReads,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.httpFetches",
      TASK_LIMITS.httpFetches,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "TASK_LIMITS.searches",
      TASK_LIMITS.searches,
      "budget.ts",
      "lib/chat-runs/budget.ts",
    ],
    [
      "INLINE_CHAT_BYTES",
      INLINE_CHAT_BYTES,
      "chat-file-storage.ts",
      "lib/chat-file-storage.ts",
    ],
    [
      "INFERENCE_POLICY.account.limit",
      INFERENCE_POLICY.account.limit,
      "inference-policy.ts",
      "lib/inference-policy.ts",
    ],
    [
      "INFERENCE_POLICY.global.dailyLimit",
      INFERENCE_POLICY.global.dailyLimit,
      "inference-policy.ts",
      "lib/inference-policy.ts",
    ],
  ];

  it.each(rows)(
    "names %s with the code's value and its source file",
    (name, v, label, path) => {
      expect(doc).toContain(
        `| \`${name}\` | ${value(v)} | [${label}](../apps/web/${path}) |`,
      );
    },
  );

  it("lists every constant row it has, and only those", () => {
    const listed = [...doc.matchAll(/^\| `([A-Za-z_.]+)` \| /gm)].map(
      (m) => m[1],
    );
    expect(listed).toEqual(rows.map(([name]) => name));
  });

  it("states the bound and the reserve as the code computes them", () => {
    const n = (v: number) => v.toLocaleString("en-US");
    expect(doc).toContain(
      `${n(DAILY_WORKFLOW_UNITS)} × ${EVENTS_PER_UNIT} = ${n(DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT)} events a day per database`,
    );
    expect(doc).toContain(
      `at most ${n(31 * DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT)} events (77.5 % of 50,000)`,
    );
    expect(doc).toContain(
      `${n(HOBBY_WORKFLOW_EVENTS - 31 * DAILY_WORKFLOW_UNITS * EVENTS_PER_UNIT)} events for the uncharged items`,
    );
    expect(doc).toContain(
      `a 24-hour owner wait costs ${Math.ceil(DAY_MS / TASK_SLEEP_CAP_MS)} units`,
    );
    expect(doc).toContain(
      `fewer than ${START_RESERVE_UNITS} units are left today`,
    );
    expect(doc).toContain(
      `an integer from 1 to ${n(MAX_PREVIEW_WORKFLOW_UNITS)}`,
    );
  });
});
