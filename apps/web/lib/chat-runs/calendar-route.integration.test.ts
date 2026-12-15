import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getInferenceQuota } from "../server-db";
import { POST as chat } from "@/app/api/chat/route";
import { syntheticCalendar } from "./test-calendar";
import type { CalendarMode, CalendarSelection } from "./calendar/types";

// The composer posts the slot and guests as taskCalendar. The route names the
// first problem beside its field, and never stands in for a task it accepted.
const { auth, dispatchTask } = vi.hoisted(() => ({ auth: vi.fn(), dispatchTask: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/chat-runs/dispatch", () => ({ dispatchTask, wakeTask: vi.fn() }));
vi.mock("@/lib/model-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-settings")>()),
  getModelAvailabilitySnapshot: async () => ({
    availablePrimaryModels: [],
    availableImageInputModels: [],
    imageGenerationAvailable: false,
  }),
}));
vi.mock("@/lib/telemetry", () => ({ isTelemetryEnabled: false, flushTelemetry: vi.fn() }));

async function composer(mode: CalendarMode = "invite") {
  const owner = await taskOwner();
  auth.mockResolvedValue(owner);
  const g = await syntheticCalendar(owner.userId);
  const turnId = randomUUID();
  const send = (fields: Partial<CalendarSelection> = {}) => chat(new Request("https://app.example.test/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      threadId: owner.threadId, turnId, task: 30, stream: true,
      messages: [{ role: "user", content: g.request(mode) }],
      taskCalendar: { accountId: g.account.id, ...g.fields(mode), ...fields },
    }),
  }));
  const runs = async () => (await db().query<{ id: string; input: { calendar?: unknown } }>(
    "SELECT id,input_json AS input FROM chat_runs WHERE thread_id=$1", [owner.threadId])).rows;
  const charged = async () => (await getInferenceQuota(owner.userId)).account.used;
  return { owner, g, send, runs, charged };
}

database("calendar fields at the chat route", () => {
  setupTaskDatabase();
  beforeEach(() => {
    vi.clearAllMocks();
    dispatchTask.mockResolvedValue(false); // the outbox survives an unavailable scheduler
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("names the first problem beside its field, and starts, charges and dispatches nothing", async () => {
    const t = await composer();
    const slot = t.g.fields("invite").slot;
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const cases: [Partial<CalendarSelection>, { error: string; field: string }][] = [
      [{ slot: { ...slot, date: yesterday } }, { error: "Choose a start time in the future.", field: "start" }],
      [{ slot: { ...slot, end: "09:00" } }, { error: "The end time must be after the start time, on the same day.", field: "end" }],
      [{ slot: { ...slot, timeZone: "Mars/Olympus_Mons" } }, { error: "Choose a time zone from the list.", field: "timeZone" }],
      [{ guests: ["Owner@Example.com"] }, { error: "owner@example.com is your connected account, the organizer. List only the guests.", field: "guests" }],
      [{ guests: ["a!b@example.com"] }, { error: "a!b@example.com isn't a valid email address.", field: "guests" }],
      [{ mode: "availability", guests: ["guest@example.org"] }, { error: "Checking availability takes no guests.", field: "guests" }],
    ];
    for (const [fields, problem] of cases) {
      const response = await t.send(fields);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toEqual(problem);
    }
    expect(await t.runs()).toEqual([]);
    expect(await t.charged()).toBe(0);
    expect(dispatchTask).not.toHaveBeenCalled();
    // The refused turn can still start with fields that bind.
    const accepted = await t.send();
    expect(accepted.status).toBe(202);
    const { id } = (await accepted.json()).run;
    expect(await t.runs()).toEqual([{ id, input: expect.objectContaining({ calendar: t.g.task("invite") }) }]);
    expect(dispatchTask).toHaveBeenCalledWith(id);
    expect(t.g.unexpected).toEqual([]);
  });

  it("keeps the connection's refusal when the fields themselves bind", async () => {
    const t = await composer();
    const response = await t.send({ accountId: randomUUID() });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Check your Google Calendar connection and the permission selected for this task." });
    expect(await t.runs()).toEqual([]);
  });

  it("replays an accepted turn retried after its slot has started, instead of naming a problem", async () => {
    const t = await composer();
    const first = await t.send();
    expect(first.status).toBe(202);
    const { id } = (await first.json()).run;
    // The acknowledgement was lost, and the owner retries once the slot has begun.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(t.g.slot.start) + 60_000 });
    const retry = await t.send();
    vi.useRealTimers();
    expect(retry.status).toBe(202);
    expect((await retry.json()).run.id).toBe(id);
    expect((await t.runs()).map((run) => run.id)).toEqual([id]);
    expect(await t.charged()).toBe(1);
  });
});
