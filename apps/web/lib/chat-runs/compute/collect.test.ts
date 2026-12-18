import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Long jobs (WP3 §2.3) with the Sandbox SDK, the database client and storage replaced. No VM,
// database or network is reached.
const service = vi.hoisted(() => ({
  Sandbox: { create: vi.fn(), get: vi.fn() },
  APIError: class extends Error {
    constructor(readonly response: { status: number }) {
      super("provider information");
    }
  },
}));
vi.mock("@vercel/sandbox", () => service);
const db = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }));
vi.mock("@vercel/postgres", () => ({ sql: db }));
vi.mock("@/lib/server-db", () => ({ ensureSchema: vi.fn() }));
const mocks = vi.hoisted(() => ({
  lockedAttempt: vi.fn(),
  milestone: vi.fn(),
  materialize: vi.fn(),
  stageChatObject: vi.fn(),
}));
vi.mock("../operations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../operations")>()),
  lockedAttempt: mocks.lockedAttempt,
}));
vi.mock("../store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store")>()),
  milestone: mocks.milestone,
}));
vi.mock("./tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools")>()),
  materialize: mocks.materialize,
}));
vi.mock("@/lib/chat-file-storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-file-storage")>()),
  stageChatObject: mocks.stageChatObject,
}));

import {
  CHAT_FILE_TYPES,
  MAX_CHAT_GENERATED_FILE_BYTES,
} from "@/lib/chat-files-constants";
import { DAILY_SANDBOXES } from "../admission";
import { LONG_JOB_CONTRACT, TASK_WORKER_CONTRACT } from "../runtime-fence";
import { canonicalDigest, digest, RunError } from "../store";
import type { TaskContext } from "../context";
import type { Lease, RunAction, RunRow } from "../types";
import {
  COLLECT_WINDOW_MS,
  commitJobHandle,
  jobUnits,
  LONG_JOB_MAX_SECONDS,
  MAX_IDLE_EXTENSION_MS,
  planCollect,
  PROBE_DELAYS_MS,
  probeDelay,
  probeJob,
  PROBE_TIMEOUT_MS,
  startDetachedJob,
  STILL_RUNNING,
  submitOutcome,
  type CollectPlan,
  type ProbeResult,
} from "./collect";
import {
  isJobSubmissionReceipt,
  isSubmittedJob,
  jobHandle,
  runningHandle,
  type JobHandle,
} from "./handle";
import {
  jobs,
  runCode,
  runCodeSchema,
  runLongCode,
  type JobReceipt,
} from "./jobs";
import { LAUNCH, SUPERVISE } from "./runtime";
import { RUNTIME_IMAGE, type Program } from "./sandbox";
import { CSV, REPORT, workbookBytes } from "./test-workbook";
import { readTable } from "./workbook";

const T0 = Date.UTC(2026, 11, 16, 9);
const WALL = 200;
const RUN = randomUUID();
const JOB = randomUUID();
const BUILD = randomUUID();
const name = "sl-c-" + randomUUID();
const program: Program = {
  language: "py",
  script: Buffer.from("print('synthetic')"),
  inputs: [],
};
const version = {
  id: randomUUID(),
  fileId: randomUUID(),
  name: "compute.py",
  digest: digest("print('synthetic')"),
  revision: 1,
};
const handle: JobHandle = jobHandle.parse({
  name,
  command: "cmd-1",
  startedAt: new Date(T0).toISOString(),
  deadlineAt: new Date(T0 + WALL * 1000).toISOString(),
  wallSeconds: WALL,
  lifetimeSeconds: WALL + 30,
  submitGeneration: 3,
});
const plan = (fields: Partial<JobReceipt> = {}): JobReceipt => ({
  kind: "compute-v1",
  image: RUNTIME_IMAGE,
  status: "running",
  summary:
    "Running the saved program without network access, for up to 4 minutes",
  script: version,
  inputs: [],
  checks: [],
  exitCode: null,
  stdout: "",
  stderr: "",
  wallSeconds: WALL,
  ...fields,
});
function action(fields: Partial<RunAction> = {}): RunAction {
  return {
    id: JOB,
    callId: "call-job",
    tool: "run_code",
    effect: "draft",
    input: { scriptId: version.id, inputIds: [], timeLimitSeconds: WALL },
    batch: 4,
    ordinal: 0,
    goalVersion: 1,
    state: "pending",
    result: null,
    receipt: { ...plan(), handle },
    digest: "action-digest",
    ...fields,
  };
}
const run = {
  id: RUN,
  userId: "owner-1",
  threadId: randomUUID(),
  goalVersion: 1,
  status: "working",
  leaseLive: false,
} as unknown as RunRow;
const context = (actions: RunAction[] = []) =>
  ({ actions, files: [] }) as unknown as TaskContext;
const lease: Lease = {
  id: RUN,
  userId: "owner-1",
  threadId: run.threadId,
  version: 7,
  goalVersion: 1,
  generation: 5,
  workflowId: "wf",
  dispatchKey: "key",
  operation: "draft",
  actionId: JOB,
  identity: { contract: TASK_WORKER_CONTRACT, deployment: "local" },
};
const stream = (value: unknown) =>
  Readable.from([
    Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)),
  ]);
const receipt = (fields: Record<string, unknown> = {}) => ({
  exitCode: 0,
  stdout: "3\n",
  stderr: "",
  oversized: false,
  ...fields,
});

/** A created machine (startSandbox) as the SDK returns it. */
function created(fields: Record<string, unknown> = {}) {
  return {
    name,
    architecture: "amd64",
    image: RUNTIME_IMAGE,
    persistent: false,
    networkPolicy: "deny-all",
    networkId: undefined,
    vcpus: 1,
    routes: [],
    timeout: (WALL + 30) * 1000,
    writeFiles: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue({ cmdId: "cmd-1", exitCode: null }),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    ...fields,
  };
}

/** A machine reattached with Sandbox.get: its session answers; the Sandbox-level calls, which
 * resume a stopped session, must never be used. */
function attached(sessionFields: Record<string, unknown> = {}) {
  const session = {
    status: "running",
    timeout: (WALL + 30) * 1000,
    getCommand: vi.fn().mockResolvedValue({ exitCode: null }),
    extendTimeout: vi.fn(),
    readFile: vi.fn(),
    ...sessionFields,
  };
  session.extendTimeout.mockImplementation(async (by: number) => {
    session.timeout += by;
  });
  const machine = {
    name,
    currentSession: vi.fn(() => session),
    stop: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    getCommand: vi.fn(),
    extendTimeout: vi.fn(),
    readFile: vi.fn(),
  };
  return { machine, session };
}

let vm: ReturnType<typeof attached>;
let charged = 0;
const statements = (pattern: RegExp) =>
  db.query.mock.calls.filter(([text]) => pattern.test(String(text)));
const client = { query: vi.fn(), release: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0 + 20_000);
  vm = attached();
  service.Sandbox.get.mockReset().mockImplementation(async () => vm.machine);
  service.Sandbox.create.mockReset();
  charged = 0;
  db.query.mockReset().mockImplementation(async (text: string) => {
    if (/FROM chat_run_attempts/.test(text))
      return { rows: [{ seconds: charged }] };
    return { rows: [], rowCount: 1 };
  });
  client.query.mockReset().mockResolvedValue({ rows: [], rowCount: 1 });
  client.release.mockReset();
  db.connect.mockReset().mockResolvedValue(client);
  mocks.lockedAttempt.mockReset().mockResolvedValue({
    ...run,
    status: "working",
  });
  mocks.milestone.mockReset().mockResolvedValue(undefined);
  mocks.materialize.mockReset();
  mocks.stageChatObject.mockReset().mockResolvedValue({ key: "staged" });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("constants, schemas and the handle", () => {
  it("counts a long job's daily machines by lifetime and keeps the approved limits", () => {
    expect(LONG_JOB_MAX_SECONDS).toBe(240);
    expect(PROBE_DELAYS_MS).toEqual([10_000, 20_000, 30_000]);
    expect(PROBE_TIMEOUT_MS).toBe(5_000);
    expect(COLLECT_WINDOW_MS).toBe(120_000);
    expect(MAX_IDLE_EXTENSION_MS).toBe(300_000);
    expect(jobUnits(240)).toBe(6);
    expect(jobUnits(200)).toBe(6);
    expect(jobUnits(60)).toBe(2);
    expect(jobUnits(13)).toBe(1);
    // The day's twelve service units stay twelve 45-second machines of CPU.
    expect(jobUnits(240) * 2).toBe(DAILY_SANDBOXES.service);
    // Later contracts (escalation is 3) keep the long-job contract: this build still meets it.
    expect(LONG_JOB_CONTRACT).toBe(2);
    expect(TASK_WORKER_CONTRACT).toBeGreaterThanOrEqual(LONG_JOB_CONTRACT);
  });

  it("accepts a wall limit only through the long-mode schema", () => {
    const input = { scriptId: version.id, inputIds: [] };
    expect(runCodeSchema(false)).toBe(runCode);
    expect(runCodeSchema(true)).toBe(runLongCode);
    expect(runCode.safeParse({ ...input, timeLimitSeconds: 60 }).success).toBe(
      false,
    );
    for (const seconds of [13, 60, 240])
      expect(
        runLongCode.parse({ ...input, timeLimitSeconds: seconds })
          .timeLimitSeconds,
      ).toBe(seconds);
    for (const seconds of [12, 241, 60.5, "60"])
      expect(
        runLongCode.safeParse({ ...input, timeLimitSeconds: seconds }).success,
      ).toBe(false);
    expect(runLongCode.safeParse({ ...input, other: true }).success).toBe(
      false,
    );
    expect(runLongCode.parse(input)).toEqual(runCode.parse(input));
  });

  it("recognizes a submission only by a running receipt with a valid handle", () => {
    const submitted = action().receipt;
    expect(isJobSubmissionReceipt(submitted)).toBe(true);
    expect(runningHandle(submitted)).toEqual(handle);
    expect(isJobSubmissionReceipt(plan())).toBe(false);
    expect(
      isJobSubmissionReceipt({ ...plan({ status: "interrupted" }), handle }),
    ).toBe(false);
    expect(
      isJobSubmissionReceipt({ ...plan(), handle: { ...handle, name: "x" } }),
    ).toBe(false);
    // The deadline is exactly the wall limit after the start.
    expect(
      jobHandle.safeParse({
        ...handle,
        deadlineAt: new Date(T0 + WALL * 1000 + 1).toISOString(),
      }).success,
    ).toBe(false);
    expect(
      jobHandle.safeParse({ ...handle, lifetimeSeconds: WALL }).success,
    ).toBe(false);
    // The job list keeps the handle and the wall limit; the decision prompt's projection does not.
    expect(jobs([action()])[0]!.record).toMatchObject({
      handle,
      wallSeconds: WALL,
    });
  });

  it("probes a pending submission, or an executing one only while the run holds no live lease", () => {
    expect(isSubmittedJob(action(), { leaseLive: false })).toBe(true);
    expect(isSubmittedJob(action(), { leaseLive: true })).toBe(true);
    expect(
      isSubmittedJob(action({ state: "executing" }), { leaseLive: false }),
    ).toBe(true);
    expect(
      isSubmittedJob(action({ state: "executing" }), { leaseLive: true }),
    ).toBe(false);
    for (const state of ["succeeded", "failed", "obsolete"] as const)
      expect(isSubmittedJob(action({ state }), { leaseLive: false })).toBe(
        false,
      );
    expect(
      isSubmittedJob(action({ receipt: plan() }), { leaseLive: false }),
    ).toBe(false);
    expect(
      isSubmittedJob(action({ tool: "read_file" }), { leaseLive: false }),
    ).toBe(false);
  });

  it("passes the wall limit to the supervisor as its timeout and CPU limit, and keeps 12 s and 8 s without it", () => {
    expect(SUPERVISE).toContain(
      "timeout = int(sys.argv[3]) if len(sys.argv) > 3 else 12",
    );
    expect(SUPERVISE).toContain("code = child.wait(timeout=timeout)");
    expect(SUPERVISE).toContain(
      "os.replace('receipt.json.tmp','receipt.json')",
    );
    expect(SUPERVISE.indexOf("/vercel/render.py")).toBeLessThan(
      SUPERVISE.indexOf("os.replace('receipt.json.tmp','receipt.json')"),
    );
    expect(LAUNCH).toContain('--cpu="$cpu"');
    expect(spawnSync("sh", ["-n"], { input: LAUNCH }).status).toBe(0);
    const python = spawnSync(
      "python3",
      ["-c", "import ast,sys; ast.parse(sys.stdin.read())"],
      {
        input: SUPERVISE,
      },
    );
    if (!python.error) expect(python.status).toBe(0);
    // The launcher's argument handling alone, up to its first directory change.
    const head = LAUNCH.slice(0, LAUNCH.indexOf("cd /vercel"));
    const cpu = (...args: string[]) =>
      spawnSync("sh", ["-c", head + 'echo "$cpu"', "launch", ...args], {
        encoding: "utf8",
      });
    expect(cpu("py").stdout).toBe("8\n");
    expect(cpu("py", "200").stdout).toBe("200\n");
    expect(cpu("py", "8; rm").status).toBe(125);
    expect(cpu("py", "").status).toBe(125);
  });
});

describe("submit", () => {
  it("starts the supervisor detached with the wall limit on a machine that lives the limit plus the margin", async () => {
    const vm = created();
    service.Sandbox.create.mockResolvedValue(vm);
    const started = await startDetachedJob(
      name,
      program,
      WALL,
      lease.generation,
      new AbortController().signal,
    );
    expect(started).toEqual({
      handle: {
        name,
        command: "cmd-1",
        startedAt: new Date(T0 + 20_000).toISOString(),
        deadlineAt: new Date(T0 + 20_000 + WALL * 1000).toISOString(),
        wallSeconds: WALL,
        lifetimeSeconds: WALL + 30,
        submitGeneration: lease.generation,
      },
    });
    expect(service.Sandbox.create).toHaveBeenCalledExactlyOnceWith({
      name,
      image: RUNTIME_IMAGE,
      architecture: "amd64",
      persistent: false,
      env: {},
      ports: [],
      timeout: (WALL + 30) * 1000,
      resources: { vcpus: 1 },
      networkPolicy: "deny-all",
      signal: expect.any(AbortSignal),
    });
    expect(vm.runCommand).toHaveBeenCalledExactlyOnceWith({
      cmd: "/usr/bin/python3",
      args: ["-I", "-B", "/vercel/supervise.py", "py", "none", "200"],
      sudo: true,
      cwd: "/vercel",
      env: {},
      detached: true,
      timeoutMs: (WALL + 8) * 1000,
      signal: expect.any(AbortSignal),
    });
    expect(
      (vm.writeFiles.mock.calls[0]![0] as { path: string }[]).map(
        (f) => f.path,
      ),
    ).toContain("/vercel/supervise.py");
    // The machine keeps running for the probes.
    expect(vm.stop).not.toHaveBeenCalled();
    expect(vm.delete).not.toHaveBeenCalled();
  });

  it.each([
    { timeout: 45_000 },
    { networkPolicy: "allow-all" },
    { vcpus: 2 },
    { persistent: true },
    { name: "sl-c-other" },
  ])(
    "refuses a changed allocation %j before writing anything and removes the machine",
    async (fields) => {
      const vm = created(fields);
      service.Sandbox.create.mockResolvedValue(vm);
      service.Sandbox.get.mockResolvedValue(vm);
      const started = await startDetachedJob(
        name,
        program,
        WALL,
        lease.generation,
        new AbortController().signal,
      );
      expect(started.handle).toBeNull();
      expect(vm.writeFiles).not.toHaveBeenCalled();
      expect(vm.runCommand).not.toHaveBeenCalled();
      if (fields.name) expect(vm.delete).not.toHaveBeenCalled();
      else {
        expect(started).toEqual({ handle: null, removed: true });
        expect(vm.delete).toHaveBeenCalledOnce();
      }
    },
  );

  it("removes the machine when the command cannot start, and refuses a malformed wall limit before creating one", async () => {
    const vm = created();
    vm.runCommand.mockRejectedValue(Error("synthetic internal error"));
    service.Sandbox.create.mockResolvedValue(vm);
    expect(
      await startDetachedJob(
        name,
        program,
        WALL,
        5,
        new AbortController().signal,
      ),
    ).toEqual({ handle: null, removed: true });
    expect(vm.delete).toHaveBeenCalledOnce();
    service.Sandbox.create.mockClear();
    for (const wall of [12, 241])
      await expect(
        startDetachedJob(name, program, wall, 5, new AbortController().signal),
      ).rejects.toThrow();
    expect(service.Sandbox.create).not.toHaveBeenCalled();
  });

  it("commits the handle under the live lease into the running receipt and moves the cleanup intent past the wall limit", async () => {
    await commitJobHandle(
      { ...lease, generation: 3 },
      handle,
      new AbortController().signal,
    );
    const sent = client.query.mock.calls.map(([text, values]) => [
      String(text).replace(/\s+/g, " ").trim(),
      values,
    ]);
    expect(sent[0]![0]).toBe("BEGIN");
    expect(sent.at(-1)![0]).toBe("COMMIT");
    const update = sent.find(([text]) =>
      /jsonb_set\(receipt_json,'\{handle\}'/.test(text as string),
    )!;
    expect(update[0]).toContain("state='executing' AND effect='draft'");
    expect(update[0]).toContain(
      "receipt_json->>'status'='running' AND NOT (receipt_json ? 'handle')",
    );
    expect(update[1]).toEqual([RUN, JOB, 1, JSON.stringify(handle)]);
    const intent = sent.find(([text]) =>
      /chat_sandbox_cleanup/.test(text as string),
    )!;
    expect(intent[1]).toEqual([name, RUN, handle.deadlineAt]);
    expect(intent[0]).toContain("interval '60 seconds'");
    expect(mocks.milestone).toHaveBeenCalledOnce();
  });

  it("refuses the handle commit for another generation, a non-draft lease, a stopping run or a receipt already holding one", async () => {
    const signal = new AbortController().signal;
    await expect(
      commitJobHandle({ ...lease, generation: 4 }, handle, signal),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      commitJobHandle(
        { ...lease, generation: 3, operation: "read" },
        handle,
        signal,
      ),
    ).rejects.toMatchObject({ code: "stale" });
    mocks.lockedAttempt.mockResolvedValueOnce({ ...run, status: "stopping" });
    await expect(
      commitJobHandle({ ...lease, generation: 3 }, handle, signal),
    ).rejects.toMatchObject({ code: "stale" });
    client.query.mockImplementation(async (text: string) =>
      /jsonb_set/.test(text)
        ? { rows: [], rowCount: 0 }
        : { rows: [], rowCount: 1 },
    );
    await expect(
      commitJobHandle({ ...lease, generation: 3 }, handle, signal),
    ).rejects.toBeInstanceOf(RunError);
    expect(
      client.query.mock.calls.filter(([text]) =>
        /chat_sandbox_cleanup/.test(String(text)),
      ),
    ).toEqual([]);
    expect(mocks.milestone).not.toHaveBeenCalled();
  });

  it("leaves the submitted action pending with its handle, charging nothing", () => {
    const outcome = submitOutcome(JOB, plan(), handle);
    expect(outcome).toEqual({
      output: { jobId: JOB, status: "running", summary: plan().summary },
      receipt: { ...plan(), handle },
      message: plan().summary,
      usage: { sandboxSeconds: 0 },
      resume: true,
      delayMs: 10_000,
    });
    expect(isJobSubmissionReceipt(outcome.receipt)).toBe(true);
  });
});

describe("probe", () => {
  const probe = () => probeJob(handle, new AbortController().signal, run);

  it("reads a running job through its session without resuming, extending or touching the database", async () => {
    expect(await probe()).toEqual({ state: "running" });
    expect(service.Sandbox.get).toHaveBeenCalledExactlyOnceWith({
      name,
      resume: false,
      signal: expect.any(AbortSignal),
    });
    expect(vm.session.getCommand).toHaveBeenCalledExactlyOnceWith("cmd-1", {
      signal: expect.any(AbortSignal),
    });
    expect(vm.session.extendTimeout).not.toHaveBeenCalled();
    expect(vm.machine.getCommand).not.toHaveBeenCalled();
    expect(vm.machine.extendTimeout).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a missing machine",
      () =>
        service.Sandbox.get.mockRejectedValue(
          new service.APIError({ status: 404 }),
        ),
      "gone",
    ],
    ["a stopped session", () => (vm = attached({ status: "stopped" })), "gone"],
    ["a failed session", () => (vm = attached({ status: "failed" })), "gone"],
    [
      "no session",
      () =>
        (vm.machine.currentSession = vi.fn(() => {
          throw Error("No active session");
        })),
      "gone",
    ],
    [
      "a command the session no longer has",
      () =>
        vm.session.getCommand.mockRejectedValue(
          new service.APIError({ status: 404 }),
        ),
      "gone",
    ],
    [
      "a service error",
      () =>
        service.Sandbox.get.mockRejectedValue(
          new service.APIError({ status: 503 }),
        ),
      "unknown",
    ],
    [
      "a session still starting",
      () => (vm = attached({ status: "pending" })),
      "unknown",
    ],
    [
      "a command lookup error",
      () => vm.session.getCommand.mockRejectedValue(Error("timeout")),
      "unknown",
    ],
    [
      "another machine's name",
      () =>
        service.Sandbox.get.mockResolvedValue({
          ...vm.machine,
          name: "sl-c-other",
        }),
      "unknown",
    ],
  ] as const)(
    "reports %s as %s and changes nothing",
    async (_, arrange, state) => {
      arrange();
      expect(await probe()).toEqual({ state });
      expect(vm.session.extendTimeout).not.toHaveBeenCalled();
      expect(vm.machine.stop).not.toHaveBeenCalled();
      expect(vm.machine.delete).not.toHaveBeenCalled();
      expect(db.query).not.toHaveBeenCalled();
    },
  );

  it("extends a finished job's machine by the collect window and moves its cleanup intent past the new expiry", async () => {
    vm.session.getCommand.mockResolvedValue({ exitCode: 0 });
    expect(await probe()).toEqual({ state: "finished", exitCode: 0 });
    expect(vm.session.extendTimeout).toHaveBeenCalledExactlyOnceWith(
      COLLECT_WINDOW_MS,
      { signal: expect.any(AbortSignal) },
    );
    const [moved] = statements(/UPDATE chat_sandbox_cleanup/);
    expect(moved![1]).toEqual([
      name,
      RUN,
      new Date(
        T0 + (WALL + 30) * 1000 + COLLECT_WINDOW_MS + 60_000,
      ).toISOString(),
    ]);
    const text = String(moved![0]).replace(/\s+/g, " ");
    expect(text).toContain("greatest(c.due_at,$3::timestamptz)");
    expect(text).toContain(
      "r.status NOT IN ('stopping','paused','needs_input')",
    );
    expect(text).toContain("r.frozen_at IS NULL");
    expect(text).toContain("a.receipt_json->'handle'->>'name'=$1");
  });

  it("never extends beyond the lifetime plus five idle minutes", async () => {
    const cap = (WALL + 30) * 1000 + MAX_IDLE_EXTENSION_MS;
    vm = attached({ timeout: cap - 30_000 });
    vm.session.getCommand.mockResolvedValue({ exitCode: 0 });
    expect(await probe()).toEqual({ state: "finished", exitCode: 0 });
    expect(vm.session.extendTimeout).toHaveBeenCalledExactlyOnceWith(30_000, {
      signal: expect.any(AbortSignal),
    });
    expect(vm.session.timeout).toBe(cap);
    db.query.mockClear();
    vm.session.extendTimeout.mockClear();
    expect(await probe()).toEqual({ state: "finished", exitCode: 0 });
    expect(vm.session.extendTimeout).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it("still reports a finished job when the extension fails, without moving the intent", async () => {
    vm.session.getCommand.mockResolvedValue({ exitCode: 1 });
    vm.session.extendTimeout.mockRejectedValue(Error("limit"));
    expect(await probe()).toEqual({ state: "finished", exitCode: 1 });
    expect(db.query).not.toHaveBeenCalled();
  });

  it("treats a valid atomic receipt as finished when getCommand leaves exitCode null, and ignores corrupt or partial receipts", async () => {
    // Partial/corrupt receipt stays running (fail closed).
    vm.session.readFile.mockResolvedValueOnce(
      Readable.from([Buffer.from('{"exitCode":0')]),
    );
    expect(await probe()).toEqual({ state: "running" });
    expect(vm.session.extendTimeout).not.toHaveBeenCalled();

    // Valid atomic receipt proves supervisor completion even when exitCode is null.
    vm.session.readFile.mockResolvedValueOnce(stream(receipt()));
    expect(await probe()).toEqual({ state: "finished", exitCode: 0 });
    expect(vm.session.extendTimeout).toHaveBeenCalledExactlyOnceWith(
      COLLECT_WINDOW_MS,
      { signal: expect.any(AbortSignal) },
    );
  });
});

describe("plan from the probe", () => {
  const ctx = context([action()]);
  const plan_ = (probe: ProbeResult, a = action()) =>
    planCollect(run, ctx, a, new AbortController().signal, { id: a.id, probe });

  it("waits 10 s, 20 s, then 30 s apart, and always probes two seconds after the wall limit", () => {
    const at = (seconds: number) => probeDelay(handle, T0 + seconds * 1000);
    expect(at(10.2)).toBe(20_000);
    // A wake a moment early counts as the probe it was scheduled for.
    expect(at(29.8)).toBe(30_000);
    expect(at(30.3)).toBe(30_000);
    expect(at(60.1)).toBe(30_000);
    expect(at(120)).toBe(30_000);
    expect(at(195)).toBe(7_000);
    expect(at(WALL)).toBe(2_000);
    expect(at(WALL + 2)).toBe(3_000);
    expect(at(WALL + 4.9)).toBe(500);
    expect(at(1)).toBe(10_000);
  });

  it("waits visibly for a running or unanswered job before five seconds past the limit", () => {
    for (const state of ["running", "unknown"] as const) {
      vi.setSystemTime(T0 + 30_000);
      expect(plan_({ state })).toEqual({
        waitMs: 30_000,
        message: STILL_RUNNING,
      });
      vi.setSystemTime(T0 + (WALL + 4) * 1000);
      expect(plan_({ state })).toEqual({
        waitMs: 1_000,
        message: STILL_RUNNING,
      });
    }
  });

  it("collects a finished or gone job at once, and a late one whatever the probe said", () => {
    for (const probe of [
      { state: "finished", exitCode: 0 },
      { state: "gone" },
    ] as const)
      expect(plan_(probe)).toMatchObject({
        operation: {
          kind: "draft",
          actionId: JOB,
          amount: { sandboxSeconds: WALL + 30, storedBytes: 160 * 1024 },
        },
      });
    vi.setSystemTime(T0 + (WALL + 5) * 1000);
    for (const state of ["running", "unknown"] as const)
      expect(plan_({ state })).toHaveProperty("operation.kind", "draft");
  });

  it("reserves one draft revision and the report's bytes for a report job", () => {
    const withReport = action({
      input: {
        scriptId: version.id,
        inputIds: [randomUUID()],
        report: REPORT,
        timeLimitSeconds: WALL,
      },
    });
    expect(
      (plan_({ state: "finished", exitCode: 0 }, withReport) as CollectPlan)
        .operation.amount,
    ).toEqual({
      sandboxSeconds: WALL + 30,
      storedBytes: 160 * 1024 + MAX_CHAT_GENERATED_FILE_BYTES,
      draftRevisions: 1,
    });
  });

  it("refuses a probe of another action and a job that is no longer submitted", () => {
    expect(() =>
      planCollect(run, ctx, action(), new AbortController().signal, {
        id: randomUUID(),
        probe: { state: "finished", exitCode: 0 },
      }),
    ).toThrow(RunError);
    expect(() =>
      planCollect(
        run,
        ctx,
        action({ receipt: plan() }),
        new AbortController().signal,
        {
          id: JOB,
          probe: { state: "finished", exitCode: 0 },
        },
      ),
    ).toThrow(RunError);
  });
});

describe("collect", () => {
  async function collect(
    a = action(),
    ctx = context([a]),
    probe: ProbeResult = { state: "finished", exitCode: 0 },
  ) {
    const step = planCollect(run, ctx, a, new AbortController().signal, {
      id: a.id,
      probe,
    }) as CollectPlan;
    return step.collect(lease);
  }
  const finished = (results: unknown[], exitCode = 0) => {
    vm.session.getCommand.mockResolvedValue({ exitCode });
    for (const result of results)
      vm.session.readFile.mockResolvedValueOnce(stream(result));
  };
  const removed = () => {
    expect(vm.machine.stop).toHaveBeenCalledOnce();
    expect(vm.machine.delete).toHaveBeenCalledOnce();
    expect(statements(/DELETE FROM chat_sandbox_cleanup/)[0]![1]).toEqual([
      name,
    ]);
  };

  it("accepts exit 0, removes the machine and charges the seconds from the start, once", async () => {
    vi.setSystemTime(T0 + 61_400);
    finished([receipt()]);
    const outcome = await collect();
    expect(outcome).toMatchObject({
      failed: false,
      message: "The program finished. Its result still needs a test.",
      usage: { sandboxSeconds: 62 },
      output: { jobId: JOB, status: "passed", exitCode: 0 },
    });
    expect(outcome).not.toHaveProperty("resume");
    expect(outcome.receipt).toEqual({
      ...plan(),
      status: "passed",
      summary: "The program finished. Its result still needs a test.",
      exitCode: 0,
      stdout: "3\n",
      stderr: "",
      seconds: 62,
      resultDigest: canonicalDigest({
        exitCode: 0,
        stdout: "3\n",
        stderr: "",
        bytes: null,
      }),
    });
    // The final receipt no longer names the machine.
    expect(JSON.stringify(outcome.receipt)).not.toContain("sl-c-");
    expect(vm.session.readFile).toHaveBeenCalledExactlyOnceWith(
      { path: "/vercel/receipt.json" },
      { signal: expect.any(AbortSignal) },
    );
    expect(vm.machine.readFile).not.toHaveBeenCalled();
    removed();
    expect(statements(/FROM chat_run_attempts/)[0]![1]).toEqual([
      RUN,
      JOB,
      lease.generation,
    ]);
  });

  it("charges only what earlier attempts of the action were not, and never more than the lifetime", async () => {
    vi.setSystemTime(T0 + 500_000);
    finished([receipt()]);
    charged = 40;
    expect((await collect()).usage).toEqual({ sandboxSeconds: WALL + 30 - 40 });
    vm = attached();
    finished([receipt()]);
    charged = WALL + 30;
    const outcome = await collect();
    expect(outcome.usage).toEqual({ sandboxSeconds: 0 });
    expect(outcome.receipt).toMatchObject({ seconds: WALL + 30 });
  });

  it.each([
    [
      { exitCode: 1, stderr: "failed" },
      "The program exited unsuccessfully. Check job_output.",
    ],
    [{ oversized: true, stdout: "" }, "The program exceeded the output limit."],
  ])("refuses %j", async (fields, message) => {
    finished([receipt(fields)]);
    const outcome = await collect();
    expect(outcome).toMatchObject({
      failed: true,
      message,
      usage: { sandboxSeconds: 20 },
    });
    expect(outcome).not.toHaveProperty("resume");
    removed();
  });

  it.each([
    ["a launcher failure", () => finished([], 1)],
    ["a missing receipt", () => finished([])],
    ["a malformed receipt", () => finished([{ ...receipt(), other: true }])],
  ])("accepts no output after %s", async (_, arrange) => {
    vm.session.readFile.mockResolvedValue(null);
    arrange();
    expect(await collect()).toMatchObject({
      failed: true,
      message:
        "The isolated job or its cleanup could not be confirmed. No output was accepted.",
    });
    removed();
  });

  it("accepts no output when the machine's removal is unconfirmed, and keeps its cleanup intent", async () => {
    finished([receipt()]);
    vm.machine.delete.mockRejectedValue(Error("transient"));
    expect(await collect()).toMatchObject({
      failed: true,
      message: expect.stringContaining("could not be confirmed"),
    });
    expect(statements(/DELETE FROM chat_sandbox_cleanup/)).toEqual([]);
  });

  it.each([0, null])(
    "checks and stages the report once with a supervisor exit code of %s",
    async (exitCode) => {
      const input = {
        ...version,
        id: randomUUID(),
        fileId: randomUUID(),
        name: "Sales.csv",
      };
      const source = readTable(CSV, "csv");
      mocks.materialize.mockResolvedValue({ program, source });
      const file = workbookBytes();
      finished([receipt({ stdout: "" }), file]);
      vm.session.getCommand.mockResolvedValue({ exitCode });
      const a = action({
        input: {
          scriptId: version.id,
          inputIds: [input.id],
          report: REPORT,
          timeLimitSeconds: WALL,
        },
        receipt: { ...plan({ inputs: [input], report: REPORT }), handle },
      });
      const outcome = await collect(a);
      expect(outcome).toMatchObject({
        failed: false,
        message: "Checked the provisional report against its original rows",
        output: { output: { name: REPORT.name } },
      });
      expect(mocks.materialize).toHaveBeenCalledOnce();
      expect(mocks.materialize.mock.calls[0]![2]).not.toHaveProperty("handle");
      expect(vm.session.readFile.mock.calls.map(([f]) => f.path)).toEqual([
        "/vercel/receipt.json",
        "/vercel/report",
      ]);
      expect(outcome.drafts).toHaveLength(1);
      expect(outcome.drafts![0]!.object).toEqual({ key: "staged" });
      expect(mocks.stageChatObject).toHaveBeenCalledExactlyOnceWith(
        run.userId,
        CHAT_FILE_TYPES.xlsx,
        file,
        expect.any(AbortSignal),
      );
      expect((outcome.receipt as JobReceipt).sheet).toEqual({
        rows: 2,
        formulas: 3,
        total: "26",
      });
      removed();
    },
  );

  it("refuses a report whose source cannot be reopened, still removing the machine", async () => {
    const { TableError } = await import("./table");
    mocks.materialize.mockRejectedValue(
      new TableError("An original input could not be reopened."),
    );
    finished([receipt({ stdout: "" }), workbookBytes()]);
    const a = action({
      input: {
        scriptId: version.id,
        inputIds: [randomUUID()],
        report: REPORT,
        timeLimitSeconds: WALL,
      },
      receipt: { ...plan({ report: REPORT }), handle },
    });
    expect(await collect(a)).toMatchObject({
      failed: true,
      message: "An original input could not be reopened.",
    });
    removed();
    // A storage outage leaves the machine and its result to the next collect.
    mocks.materialize.mockRejectedValue(Error("storage unavailable"));
    vm = attached();
    await expect(collect(a)).rejects.toThrow("storage unavailable");
    expect(service.Sandbox.get).toHaveBeenCalledTimes(1);
    expect(vm.machine.delete).not.toHaveBeenCalled();
  });

  it("compares a test's reproduction with its build and runs the saved assertions", async () => {
    const build = action({
      id: BUILD,
      state: "succeeded",
      receipt: plan({
        status: "passed",
        exitCode: 0,
        stdout: "3\n",
        resultDigest: canonicalDigest({
          exitCode: 0,
          stdout: "3\n",
          stderr: "",
          bytes: null,
        }),
      }),
    });
    const test = (checks: JobReceipt["checks"]) =>
      action({
        tool: "run_tests",
        batch: 5,
        input: { jobId: BUILD },
        receipt: {
          ...plan({
            buildId: BUILD,
            checks,
            summary:
              "Testing the saved version on a fresh machine, for up to 4 minutes",
          }),
          handle,
        },
      });
    finished([receipt()]);
    const passing = test([{ stdout: "3" }]);
    expect(await collect(passing, context([build, passing]))).toMatchObject({
      failed: false,
      message: "Reproduced the result and passed the saved tests",
    });
    vm = attached();
    finished([receipt({ stdout: "4\n" })]);
    expect(await collect(passing, context([build, passing]))).toMatchObject({
      failed: true,
      message:
        "A fresh run produced different output. Check determinism before testing again.",
    });
    vm = attached();
    finished([receipt()]);
    const failing = test([{ stdout: "other" }]);
    const outcome = await collect(failing, context([build, failing]));
    expect(outcome).toMatchObject({
      failed: true,
      receipt: { assertionFailed: true },
    });
    // A test whose build is missing is never accepted.
    vm = attached();
    finished([receipt()]);
    await expect(collect(passing, context([passing]))).rejects.toMatchObject({
      code: "unverified",
    });
  });

  it("stops a job still running five seconds past its limit and accepts nothing", async () => {
    vi.setSystemTime(T0 + (WALL + 6) * 1000);
    vm.session.readFile.mockResolvedValueOnce(null);
    const outcome = await collect(action(), undefined, { state: "running" });
    expect(outcome).toMatchObject({
      failed: true,
      message:
        "The program ran past its 4-minute limit and was stopped. No output was accepted.",
      usage: { sandboxSeconds: WALL + 6 },
    });
    expect(outcome).not.toHaveProperty("resume");
    expect(vm.session.readFile).toHaveBeenCalledExactlyOnceWith(
      { path: "/vercel/receipt.json" },
      { signal: expect.any(AbortSignal) },
    );
    removed();
  });

  it("collects a finished receipt even when getCommand leaves exitCode null and overdueAt has passed", async () => {
    vi.setSystemTime(T0 + (WALL + 6) * 1000);
    vm.session.getCommand.mockResolvedValue({ exitCode: null });
    vm.session.readFile.mockResolvedValueOnce(stream(receipt()));
    const outcome = await collect(action(), undefined, { state: "running" });
    expect(outcome).toMatchObject({
      failed: false,
      message: "The program finished. Its result still needs a test.",
      output: { jobId: JOB, status: "passed", exitCode: 0 },
      usage: { sandboxSeconds: WALL + 6 },
    });
    // Receipt was read once during commandState and reused without a duplicate read.
    expect(vm.session.readFile).toHaveBeenCalledExactlyOnceWith(
      { path: "/vercel/receipt.json" },
      { signal: expect.any(AbortSignal) },
    );
    removed();
  });

  it("keeps a nonzero program exit in the atomic receipt distinct from a launcher failure", async () => {
    vm.session.readFile.mockResolvedValueOnce(
      stream(receipt({ exitCode: 3, stderr: "failed" })),
    );
    expect(await collect()).toMatchObject({
      failed: true,
      message: "The program exited unsuccessfully. Check job_output.",
      usage: { sandboxSeconds: 20 },
    });
    expect(vm.session.readFile).toHaveBeenCalledOnce();
    removed();
  });

  it("leaves an overdue machine intact when the receipt service is unavailable", async () => {
    vi.setSystemTime(T0 + (WALL + 6) * 1000);
    vm.session.readFile.mockRejectedValue(
      new service.APIError({ status: 503 }),
    );
    await expect(
      collect(action(), undefined, { state: "unknown" }),
    ).rejects.toMatchObject({ code: "stale" });
    expect(vm.machine.stop).not.toHaveBeenCalled();
    expect(vm.machine.delete).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it("retries a receipt transfer after the launcher has already exited without resubmitting", async () => {
    vm.session.getCommand.mockResolvedValue({ exitCode: 0 });
    vm.session.readFile.mockRejectedValueOnce(
      new service.APIError({ status: 503 }),
    );
    await expect(collect()).rejects.toMatchObject({ code: "stale" });
    expect(vm.machine.delete).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    vm.session.readFile.mockResolvedValueOnce(stream(receipt()));
    expect(await collect()).toMatchObject({ failed: false });
    expect(service.Sandbox.create).not.toHaveBeenCalled();
    removed();
  });

  it("retains a rendered report when its transfer fails and stages it once on retry", async () => {
    const job = action({
      input: {
        scriptId: version.id,
        inputIds: [],
        report: REPORT,
        timeLimitSeconds: WALL,
      },
      receipt: { ...plan({ report: REPORT }), handle },
    });
    mocks.materialize.mockResolvedValue({
      program,
      source: readTable(CSV, "csv"),
    });
    vm.session.readFile
      .mockResolvedValueOnce(stream(receipt({ stdout: "" })))
      .mockRejectedValueOnce(new service.APIError({ status: 503 }))
      .mockResolvedValueOnce(stream(receipt({ stdout: "" })))
      .mockResolvedValueOnce(stream(workbookBytes()));
    await expect(collect(job)).rejects.toMatchObject({ code: "stale" });
    expect(vm.machine.delete).not.toHaveBeenCalled();
    expect(mocks.stageChatObject).not.toHaveBeenCalled();
    expect(await collect(job)).toMatchObject({ failed: false });
    expect(mocks.stageChatObject).toHaveBeenCalledOnce();
    removed();
  });

  it("leaves a job still within its limit alone when the probe raced its finish", async () => {
    await expect(collect()).rejects.toMatchObject({ code: "stale" });
    expect(vm.machine.stop).not.toHaveBeenCalled();
    expect(vm.machine.delete).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    service.Sandbox.get.mockRejectedValue(
      new service.APIError({ status: 500 }),
    );
    await expect(collect()).rejects.toMatchObject({ code: "stale" });
  });

  it("reports a machine that stopped before its result was collected", async () => {
    vi.setSystemTime(T0 + 300_000);
    service.Sandbox.get.mockRejectedValue(
      new service.APIError({ status: 404 }),
    );
    const outcome = await collect(action(), undefined, { state: "gone" });
    expect(outcome).toMatchObject({
      failed: true,
      message:
        "The isolated machine stopped before its result was collected. No output was accepted.",
      usage: { sandboxSeconds: WALL + 30 },
    });
    expect(outcome).not.toHaveProperty("resume");
    // Nothing to acknowledge: the sweep removes the intent once the machine is surely gone.
    expect(statements(/DELETE FROM chat_sandbox_cleanup/)).toEqual([]);
    vm = attached({ status: "stopped" });
    service.Sandbox.get.mockImplementation(async () => vm.machine);
    expect(await collect(action(), undefined, { state: "gone" })).toMatchObject(
      {
        failed: true,
        message: expect.stringContaining("stopped before its result"),
      },
    );
    expect(vm.machine.delete).toHaveBeenCalledOnce();
  });

  it("returns nothing from an aborted collect", async () => {
    finished([receipt()]);
    const abort = new AbortController();
    vm.session.readFile.mockReset().mockImplementation(async () => {
      abort.abort();
      return stream(receipt());
    });
    const step = planCollect(run, context([action()]), action(), abort.signal, {
      id: JOB,
      probe: { state: "finished", exitCode: 0 },
    }) as CollectPlan;
    await expect(step.collect(lease)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(vm.machine.delete).toHaveBeenCalledOnce();
  });

  it("refuses a lease for another action or operation", async () => {
    const step = planCollect(
      run,
      context([action()]),
      action(),
      new AbortController().signal,
      {
        id: JOB,
        probe: { state: "finished", exitCode: 0 },
      },
    ) as CollectPlan;
    await expect(
      step.collect({ ...lease, actionId: randomUUID() }),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      step.collect({ ...lease, operation: "read" }),
    ).rejects.toMatchObject({ code: "stale" });
    expect(service.Sandbox.get).not.toHaveBeenCalled();
  });
});
