import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { admissionLimits } from "../inference-policy";
import { readChatApiResponse } from "../chat-api-response";
import {
  getInferenceQuota,
  saveChatFileForUser,
  createContractForUser,
} from "../server-db";
import { POST as chat } from "@/app/api/chat/route";
import { GET as usage } from "@/app/api/usage/route";
import { GET as detail } from "@/app/api/chat/threads/[id]/route";
import { GET as snapshot } from "@/app/api/chat/runs/[id]/route";
import { GET as events } from "@/app/api/chat/runs/[id]/events/route";
import { POST as control } from "@/app/api/chat/runs/[id]/commands/route";
import { confirmDispatch, claimDispatches } from "./store";
import { advanceTask } from "./worker";

const { auth, dispatchTask, wakeTask } = vi.hoisted(() => ({
  auth: vi.fn(),
  dispatchTask: vi.fn(),
  wakeTask: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/chat-runs/dispatch", () => ({ dispatchTask, wakeTask }));
vi.mock("@/lib/model-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-settings")>()),
  getModelAvailabilitySnapshot: async () => ({
    availablePrimaryModels: [],
    availableImageInputModels: [],
    imageGenerationAvailable: false,
  }),
}));
vi.mock("@/lib/telemetry", () => ({
  isTelemetryEnabled: false,
  flushTelemetry: vi.fn(),
}));

const url = "https://app.example.test/api/chat";
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, format = "application/json") =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": format },
    body: JSON.stringify(body),
  });
const get = (id: string) => snapshot(new Request(url), params(id));
const read = (id: string, after: number | string = 0) =>
  events(new Request(url + "?after=" + after), params(id));
const command = (
  id: string,
  action: object,
  expectedVersion = 1,
  commandId: string = randomUUID(),
) => control(post({ commandId, expectedVersion, action }), params(id));

async function session() {
  const owner = await taskOwner();
  auth.mockResolvedValue(owner);
  const turnId = randomUUID();
  const text = "Work on this in the background for one hour.";
  const question = {
    threadId: owner.threadId,
    turnId,
    task: 60,
    stream: true,
    messages: [{ role: "user", content: text }],
  };
  const send = (fields = {}) => chat(post({ ...question, ...fields }));
  const start = async () => {
    const response = await send();
    expect(response.status).toBe(202);
    return (await response.json()).run.id as string;
  };
  const quota = async () =>
    (await getInferenceQuota(owner.userId)).account.used;
  return { owner, turnId, text, question, send, start, quota };
}

database("saved task HTTP boundary", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.stubEnv("CHAT_TASK_STARTS", "1");
    vi.stubEnv("CHAT_TASK_WORKERS", "1");
    vi.stubEnv("CHAT_TASK_AUTO", "1");
    vi.stubEnv("CHAT_TASK_FILES", "0");
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    vi.stubEnv("CHAT_TASK_CONTRACTS", "0");
    vi.clearAllMocks();
    dispatchTask.mockResolvedValue(false); // the outbox survives an unavailable scheduler
    wakeTask.mockResolvedValue("pending");
  });

  it("accepts auto once, acknowledges only committed work and discovers the same task on the second device", async () => {
    const t = await session();
    expect((await (await usage()).json()).tasks).toEqual({ automatic: true });
    dispatchTask.mockImplementation(async (id) => {
      expect((await get(id)).status).toBe(200);
      expect(await t.quota()).toBe(1);
      return false;
    });
    const response = await t.send({ task: "auto" });
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const frames = [];
    for await (const frame of readChatApiResponse(response)) frames.push(frame);
    expect(frames).toHaveLength(1);
    const { id } = frames[0]!.run!;
    expect(frames[0]).toMatchObject({
      run: {
        id,
        threadId: t.owner.threadId,
        turnId: t.turnId,
        status: "starting",
      },
      done: true,
      persisted: true,
      quota: { used: 1 },
      message: "",
    });
    expect(dispatchTask).toHaveBeenCalledWith(id);
    const thread = await detail(new Request(url), params(t.owner.threadId));
    expect(thread.headers.get("cache-control")).toContain("no-store");
    expect((await thread.json()).data).toMatchObject({
      title: t.text,
      messages: [],
      activeRun: { id, turnId: t.turnId },
    });
    const snap = await get(id);
    expect(snap.headers.get("cache-control")).toContain("private");
    const { data } = await snap.json();
    expect(data).toMatchObject({
      input: { text: t.text, budgetMinutes: 60 },
      lastSeq: 1,
    });
    expect(JSON.stringify(data)).not.toMatch(
      /dispatchKey|workflowId|slot|usage|history|work_json|userId/,
    );
    expect((await t.send({ task: 30 })).status).toBe(409);
    expect((await t.send({ turnId: randomUUID() })).status).toBe(409);
    vi.stubEnv("CHAT_TASK_STARTS", "0");
    expect((await (await usage()).json()).tasks).toBeUndefined();
    expect((await (await t.send()).json()).run.id).toBe(id);
    expect((await (await t.send({ task: "auto" })).json()).run.id).toBe(id);
    expect(
      (
        await t.send({
          task: "short",
          messages: [{ role: "user", content: "Different" }],
        })
      ).status,
    ).toBe(409);
    expect(await t.quota()).toBe(1);
  });

  it("uses only authenticated ownership for acceptance, reads, streams and commands", async () => {
    const t = await session();
    const id = await t.start();
    for (const status of [404, 401]) {
      auth.mockResolvedValue(
        status === 401 ? { userId: null } : await taskOwner(),
      );
      expect((await t.send({ userId: t.owner.userId })).status).toBe(status);
      expect((await get(id)).status).toBe(status);
      expect((await read(id)).status).toBe(status);
      expect((await command(id, { type: "stop" })).status).toBe(status);
    }
    expect(wakeTask).not.toHaveBeenCalled();
    expect(await t.quota()).toBe(1);
  });

  it("checks content type, task capability, streaming, focus, temporary status, and the selected owner files", async () => {
    const t = await session();
    const other = await taskOwner();
    const data = Buffer.from("Private notes");
    const file = await saveChatFileForUser({
      ...other,
      data,
      file: {
        id: randomUUID(),
        name: "notes.txt",
        text: data.toString(),
        size: data.length,
        mediaType: "text/plain",
      },
    });
    expect((await chat(post(t.question, "text/plain"))).status).toBe(415);
    for (const fields of [
      { task: 90 },
      { task: "30" },
      { temporary: true },
      { turnId: undefined },
      { stream: false },
      { focusContractId: randomUUID() },
      { messages: [{ role: "user", content: t.text, fileIds: [file!.id] }] },
    ])
      expect((await t.send(fields)).status).toBe(400);
    vi.stubEnv("CHAT_TASK_WORKERS", "0");
    expect((await t.send()).status).toBe(404);
    expect(await t.quota()).toBe(0);
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("binds the selected contract to a timed turn, rejects foreign ids, and accepts only decisions with no replacement arguments", async () => {
    const t = await session();
    const other = await taskOwner();
    const contract = await createContractForUser({
      userId: t.owner.userId,
      title: "My agreement",
    });
    const foreign = await createContractForUser({
      userId: other.userId,
      title: "Other agreement",
    });
    const focusContractId = contract.id;
    expect((await t.send({ focusContractId })).status).toBe(400);
    vi.stubEnv("CHAT_TASK_CONTRACTS", "1");
    expect((await t.send({ focusContractId: foreign.id })).status).toBe(404);
    expect((await t.send({ focusContractId, taskCompute: true })).status).toBe(
      400,
    );
    expect(await t.quota()).toBe(0);
    expect((await (await usage()).json()).tasks).toEqual({
      automatic: true,
      contracts: true,
    });
    const response = await t.send({
      focusContractId: focusContractId.toUpperCase(),
    });
    expect(response.status).toBe(202);
    const {
      run: { id },
    } = await response.json();
    expect((await (await t.send({ focusContractId })).json()).run.id).toBe(id);
    expect((await t.send({ focusContractId: foreign.id })).status).toBe(409);
    const restored = await detail(new Request(url), params(t.owner.threadId));
    expect((await restored.json()).data.focus).toEqual({
      contractId: focusContractId,
      title: "My agreement",
    });
    expect(await t.quota()).toBe(1);
    expect((await (await get(id)).json()).data.input.focusContractId).toBe(
      focusContractId,
    );
    const action = {
      type: "approval",
      operationId: randomUUID(),
      approved: true,
    };
    expect(
      (
        await command(id, {
          ...action,
          input: { acceptanceReasons: "different" },
        })
      ).status,
    ).toBe(400);
    expect((await command(id, action)).status).toBe(409);
    expect(wakeTask).not.toHaveBeenCalled();
  });

  it("requires explicit consent on an enrolled saved timed turn and never infers it on a follow-up", async () => {
    const t = await session();
    const consent = { taskCompute: true };
    for (const fields of [
      { task: "auto" },
      { task: "short" },
      { task: undefined },
      { taskCompute: "true" },
      { taskCompute: false },
      { temporary: true },
      { focusContractId: randomUUID() },
    ])
      expect((await t.send({ ...consent, ...fields })).status).toBe(400);
    for (const [files, compute, owner] of [
      ["1", "0", t.owner.userId],
      ["0", "1", t.owner.userId],
      ["1", "1", "other"],
    ] as const) {
      vi.stubEnv("CHAT_TASK_FILES", files);
      vi.stubEnv("CHAT_TASK_COMPUTE", compute);
      vi.stubEnv("CHAT_TASK_OWNER_IDS", owner);
      expect((await t.send(consent)).status).toBe(404);
      expect((await (await usage()).json()).tasks?.compute).toBeUndefined();
    }
    expect(await t.quota()).toBe(0);
    vi.stubEnv("CHAT_TASK_OWNER_IDS", t.owner.userId);
    expect((await (await usage()).json()).tasks).toMatchObject({
      files: true,
      compute: true,
    });
    const accepted = await t.send(consent);
    expect(accepted.status).toBe(202);
    const { id } = (await accepted.json()).run;
    expect((await (await get(id)).json()).data.input.compute).toBe(true);
    expect((await t.send()).status).toBe(409);
    expect((await (await t.send(consent)).json()).run.id).toBe(id);
    expect(await t.quota()).toBe(1);
    expect(
      (
        await command(id, {
          type: "queue_next",
          text: "Another calculation",
          compute: true,
        })
      ).status,
    ).toBe(400);
    expect(
      (await command(id, { type: "queue_next", text: "Another question" }))
        .status,
    ).toBe(200);
    const queued = await db().query(
      "SELECT input_json FROM chat_runs WHERE thread_id=$1 AND status='queued'",
      [t.owner.threadId],
    );
    expect(queued.rows[0].input_json).not.toHaveProperty("compute");
    vi.stubEnv("CHAT_TASK_COMPUTE", "0");
    expect((await get(id)).status).toBe(200);
    expect((await command(id, { type: "stop" })).status).toBe(200);
    expect(await t.quota()).toBe(2);
  });

  it("returns the shared 429 without leaving a task, thread title or dispatch", async () => {
    const t = await session();
    const { principal, hourlyLimit } = admissionLimits(t.owner.userId);
    await db().query(
      "INSERT INTO chat_request_budgets(bucket,window_start,requests) VALUES ($1,date_trunc('hour',now()),$2)",
      [principal, hourlyLimit],
    );
    const response = await t.send();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeTruthy();
    expect(await response.json()).toMatchObject({
      reason: "hourly",
      quota: { remaining: 0 },
    });
    const { data } = await (
      await detail(new Request(url), params(t.owner.threadId))
    ).json();
    expect(data.activeRun).toBeFalsy();
    expect(data.title).not.toBe(t.text);
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("replays, detects missing or future event cursors and cancels only the subscription", async () => {
    const t = await session();
    const id = await t.start();
    const response = await read(id);
    const reader = response.body!.getReader();
    const frame = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(frame.value))).toMatchObject({
      seq: 1,
      status: "starting",
    });
    await reader.cancel();
    expect((await read(id, -1)).status).toBe(400);
    expect((await read(id, 99)).status).toBe(409);
    expect((await command(id, { type: "pause" })).status).toBe(200);
    expect((await command(id, { type: "resume" }, 2)).status).toBe(200);
    await db().query("DELETE FROM chat_run_events WHERE run_id=$1 AND seq=2", [
      id,
    ]);
    expect((await read(id)).status).toBe(409);
    const resumed = await read(id, 2);
    const resumedReader = resumed.body!.getReader();
    expect(
      JSON.parse(new TextDecoder().decode((await resumedReader.read()).value)),
    ).toMatchObject({ seq: 3, status: "working" });
    await resumedReader.cancel();
    expect(await t.quota()).toBe(1);
    expect(dispatchTask).toHaveBeenCalledOnce();
  });

  it("returns command receipts on lost responses, rejects stale edits and always allows Stop", async () => {
    const t = await session();
    const id = await t.start();
    const key = randomUUID();
    const steer = { type: "steer", text: "Keep it under one page." };
    const first = await command(id, steer, 1, key);
    expect(await first.json()).toMatchObject({
      acknowledged: true,
      commandId: key,
      appliedVersion: 2,
      duplicate: false,
    });
    expect(await (await command(id, steer, 1, key)).json()).toMatchObject({
      duplicate: true,
      appliedVersion: 2,
    });
    expect((await command(id, { type: "stop" }, 1, key)).status).toBe(409);
    const stale = await command(id, { type: "pause" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "stale" });
    expect(
      (await command(id, { type: "queue_next", text: "Write another note" }, 2))
        .status,
    ).toBe(200);
    expect(await t.quota()).toBe(2);
    vi.stubEnv("CHAT_TASK_WORKERS", "0");
    expect((await command(id, steer, 2)).status).toBe(409);
    expect((await command(id, { type: "pause" }, 2)).status).toBe(200);
    expect((await command(id, { type: "resume" }, 3)).status).toBe(409);
    expect((await command(id, { type: "stop" }, 1)).status).toBe(200);
    const snap = (await (await get(id)).json()).data;
    expect(snap).toMatchObject({
      status: "stopping",
      goalVersion: 2,
      queued: "Write another note",
      amendments: [steer.text],
    });
    const worker = {
      ...(await claimDispatches(id))[0]!,
      workflowId: randomUUID(),
    };
    expect(await confirmDispatch(worker)).toBe(true);
    expect(await advanceTask(worker)).toMatchObject({
      state: "done",
      nextId: expect.any(String),
    });
    expect((await (await get(id)).json()).data.status).toBe("cancelled");
    const backlog = (await (await read(id)).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(backlog.at(-1)).toMatchObject({ status: "cancelled" });
    expect((await command(id, { type: "stop" })).status).toBe(200);
    expect(await t.quota()).toBe(2);
  });

  it("rejects oversized, malformed and non-JSON commands before waking anything", async () => {
    const t = await session();
    const id = await t.start();
    expect(
      (await command(id, { type: "steer", text: "x".repeat(34000) })).status,
    ).toBe(413);
    expect((await command(id, { type: "stop", userId: "forged" })).status).toBe(
      400,
    );
    expect((await command(id, { type: "approve" })).status).toBe(400);
    expect((await control(post({}, "text/plain"), params(id))).status).toBe(
      415,
    );
    expect(wakeTask).not.toHaveBeenCalled();
  });
});
