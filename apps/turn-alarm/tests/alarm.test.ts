import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as entry from "../src/index";
import worker, { RunAlarm, type Env } from "../src/index";
import type { ObjectState } from "../src/runtime";
import { MAX_FAILURES, MIN_GAP, retryDelay } from "../src/schedule";

const RUN = "6f1c3c9a-5d0b-4a39-9a67-1d6f0e3b2a11";
const SECRET = "s".repeat(40);
const NOW = Date.UTC(2026, 11, 24);

/** One object's storage, and the alarm the runtime would keep for it. */
function objects() {
  const data = new Map<string, unknown>();
  const state = { data, at: null as number | null };
  const storage: ObjectState["storage"] = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (entries) => Object.entries(entries).forEach(([key, value]) => data.set(key, value)),
    deleteAll: async () => data.clear(),
    setAlarm: async (at) => void (state.at = at),
    deleteAlarm: async () => void (state.at = null),
  };
  const names: string[] = [];
  const env: Env = {
    APP_URL: "https://app.example/api/internal/chat-run-dispatch",
    ALARM_SECRET: SECRET,
    RUNS: { getByName: (name) => (names.push(name), object) },
  };
  const object = new RunAlarm({ storage }, env);
  /** The runtime clears an alarm before it runs. */
  const ring = async () => {
    vi.setSystemTime(state.at!);
    state.at = null;
    await object.alarm();
  };
  return { state, env, names, ring };
}
const put = (env: Env, path = `/runs/${RUN}`, options: { secret?: string; body?: unknown; method?: string } = {}) =>
  worker.fetch(
    new Request("https://alarm.example" + path, {
      method: options.method ?? "PUT",
      headers: { Authorization: `Bearer ${options.secret ?? SECRET}` },
      ...(options.method === "GET" ? {} : { body: JSON.stringify(options.body ?? { at: NOW + 135_000 }) }),
    }),
    env,
  );
const app = vi.fn<typeof fetch>();
const answers = (next: unknown) => app.mockImplementation(async () => Response.json({ next }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubGlobal("fetch", app.mockReset());
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps only an opaque id and a time, and calls the app then with its own secret", async () => {
  const { state, env, names, ring } = objects();
  expect((await put(env)).status).toBe(204);
  expect(names).toEqual([RUN]);
  expect([...state.data]).toEqual([["run", RUN], ["failures", 0]]);
  expect(state.at).toBe(NOW + 135_000);
  answers(NOW + 270_000);
  await ring();
  const [url, init] = app.mock.calls[0]!;
  expect(url).toBe(env.APP_URL);
  expect(init).toMatchObject({ method: "POST", redirect: "manual", body: JSON.stringify({ run: RUN }) });
  expect(new Headers(init!.headers).get("Authorization")).toBe(`Bearer ${SECRET}`);
  // The app said when to look again.
  expect(state.at).toBe(NOW + 270_000);
});

it("forgets the run once the app has nothing left to do", async () => {
  const { state, env, ring } = objects();
  await put(env);
  answers(null);
  await ring();
  expect(state.data.size).toBe(0);
  expect(state.at).toBeNull();
});

it("tries again later and later while the app is down, and gives up in the end", async () => {
  const { state, env, ring } = objects();
  await put(env);
  app.mockRejectedValueOnce(new Error("down"));
  await ring();
  expect(state.at).toBe(Date.now() + retryDelay(1));
  // An error, a redirect and an answer that says nothing count as down too.
  for (const response of [new Response(null, { status: 503 }), new Response(null, { status: 307 }), Response.json({ next: "soon" })]) {
    app.mockResolvedValueOnce(response);
    await ring();
  }
  expect(state.at).toBe(Date.now() + retryDelay(4));
  expect([1, 2, 3, 4, 5, 6].map((n) => retryDelay(n) / 60_000)).toEqual([1, 2, 4, 8, 15, 15]);
  // One answer starts the count again.
  answers(Date.now() + 3_600_000);
  await ring();
  expect(state.data.get("failures")).toBe(0);
  app.mockRejectedValue(new Error("down"));
  for (let n = 0; n < MAX_FAILURES; n++) await ring();
  expect(state.at).not.toBeNull();
  await ring();
  expect(state).toMatchObject({ at: null });
  expect(state.data.size).toBe(0);
});

it("never calls in a tight loop, whatever time it is given", async () => {
  const { state, env, ring } = objects();
  await put(env, undefined, { body: { at: 0 } });
  expect(state.at).toBe(NOW + MIN_GAP);
  answers(1);
  await ring();
  expect(state.at).toBe(Date.now() + MIN_GAP);
});

it("shows a stranger nothing, and refuses what is not a run and a time", async () => {
  const { state, env } = objects();
  expect((await put(env, undefined, { secret: "x".repeat(40) })).status).toBe(404);
  expect((await put({ ...env, ALARM_SECRET: "short" }, undefined, { secret: "short" })).status).toBe(404);
  expect((await put(env, "/runs/someone@example.com")).status).toBe(404);
  expect((await put(env, undefined, { method: "GET" })).status).toBe(405);
  for (const body of [{}, { at: "soon" }, { at: 1.5 }, null])
    expect((await put(env, undefined, { body: body ?? "x" })).status).toBe(400);
  expect(state.at).toBeNull();
});

it("exports only what the Workers runtime accepts from an entry module", () => {
  expect(Object.keys(entry).sort()).toEqual(["RunAlarm", "default"]);
});
