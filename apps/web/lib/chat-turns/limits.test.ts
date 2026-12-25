import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
import {
  ACTIVITY,
  APPROVED_SEND,
  BACKGROUND_HOST,
  EVENT_FLUSH_MS,
  EVENT_RETENTION_SECONDS,
  HEARTBEAT_MS,
  INLINE_HOST,
  LONG_WORK,
  MAX_DEFERRED_MS,
  MAX_QUEUED,
  NOTICE,
  QUEUE_RETRY_SECONDS,
  TURN_ADMISSION,
  TURN_DISPATCH,
  TURN_FOLLOW,
  TURN_LEASE,
  TURN_LIMITS,
  TURN_REPLAY,
  WRAP_UP_AT,
  inlineDetachedMs,
  turnFollowPollMs,
  turnFollowWaitingPollMs,
} from "./limits";
import { runEventsPollMs } from "../local-timing";
import { LEASE_SECONDS } from "../chat-runs/operations";
import { maxDuration as chatDuration } from "@/app/api/chat/route";
import { maxDuration as commandDuration } from "@/app/api/chat/runs/[id]/commands/route";

const flat = (name: string, values: object) =>
  Object.entries(values).map(([key, value]) => [`${name}.${key}`, value as number] as const);
const VALUES = new Map<string, number>([
  ...flat("TURN_LIMITS", TURN_LIMITS),
  ...flat("TURN_REPLAY", TURN_REPLAY),
  ...flat("TURN_ADMISSION", TURN_ADMISSION),
  ...flat("INLINE_HOST", INLINE_HOST),
  ...flat("BACKGROUND_HOST", BACKGROUND_HOST),
  ...flat("TURN_DISPATCH", TURN_DISPATCH),
  ...flat("TURN_FOLLOW", TURN_FOLLOW),
  ...flat("TURN_LEASE", TURN_LEASE),
  ...flat("LONG_WORK", LONG_WORK),
  ...flat("NOTICE", NOTICE),
  ...flat("APPROVED_SEND", APPROVED_SEND),
  ...flat("ACTIVITY", ACTIVITY),
  ["MAX_QUEUED", MAX_QUEUED],
  ["QUEUE_RETRY_SECONDS", QUEUE_RETRY_SECONDS],
  ["WRAP_UP_AT", WRAP_UP_AT],
  ["MAX_DEFERRED_MS", MAX_DEFERRED_MS],
  ["EVENT_RETENTION_SECONDS", EVENT_RETENTION_SECONDS],
  ["EVENT_FLUSH_MS", EVENT_FLUSH_MS],
  ["HEARTBEAT_MS", HEARTBEAT_MS],
]);

it("matches the table in docs/agent-loop-capacity.md, row by row", () => {
  const doc = readFileSync(new URL("../../../../docs/agent-loop-capacity.md", import.meta.url), "utf8");
  const section = doc.split("## 9. Unified turns")[1]!.split(/\n##+ /)[0]!;
  const rows = [...section.matchAll(/^\| ([\d,.]+) \| `([\w.]+)` \|/gm)].map(
    ([, value, name]) => [name!, Number(value!.replaceAll(",", ""))] as const,
  );
  expect(new Map(rows)).toEqual(VALUES);
  expect(rows).toHaveLength(VALUES.size);
});

it("leaves the request time to save and end before the function does", () => {
  expect(INLINE_HOST.softMs).toBeLessThan(INLINE_HOST.hardMs);
  for (const seconds of [chatDuration, commandDuration])
    expect(INLINE_HOST.hardMs + 20_000).toBeLessThanOrEqual(seconds * 1_000);
  expect(INLINE_HOST.slotSeconds).toBeGreaterThan(chatDuration);
  expect(TURN_LEASE.seconds).toBe(LEASE_SECONDS);
  const { functionMs, softReserveMs, hardReserveMs, slotSeconds } = BACKGROUND_HOST;
  expect(functionMs).toBe(chatDuration * 1_000);
  expect(softReserveMs).toBeGreaterThan(hardReserveMs);
  expect(hardReserveMs).toBeGreaterThanOrEqual(20_000);
  expect(slotSeconds * 1_000).toBeGreaterThan(functionMs);
  for (const need of Object.values(APPROVED_SEND)) expect(need).toBeLessThan(MAX_DEFERRED_MS);
  // A fresh background host has room for the longest call another host may put off.
  expect(MAX_DEFERRED_MS).toBeLessThan(functionMs - hardReserveMs);
  expect(TURN_FOLLOW.streamMs).toBeLessThan(chatDuration * 1_000);
  // The last thing a function does: wait for the page, then send.
  expect(NOTICE.graceMs + NOTICE.sendMs).toBeLessThan(functionMs - INLINE_HOST.hardMs);
  expect(NOTICE.graceMs + NOTICE.sendMs).toBeLessThan(hardReserveMs);
  expect(TURN_LEASE.renewMs * 3).toBeLessThan(TURN_LEASE.seconds * 1_000);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const LOCAL_WAITS = [
  ["CHAT_TURN_DETACHED_MS", inlineDetachedMs, 30_000, 250],
  ["CHAT_TURN_FOLLOW_POLL_MS", turnFollowPollMs, 1_000, 50],
  ["CHAT_TURN_FOLLOW_WAITING_POLL_MS", turnFollowWaitingPollMs, 5_000, 100],
  ["CHAT_RUN_EVENTS_POLL_MS", runEventsPollMs, 2_500, 50],
] as const;

it.each(LOCAL_WAITS)(
  "%s only shortens a local server's wait",
  (name, wait, normal, least) => {
    expect(INLINE_HOST.detachedMs).toBe(30_000);
    expect(TURN_FOLLOW).toMatchObject({ pollMs: 1_000, waitingPollMs: 5_000 });
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv(name, undefined);
    expect(wait()).toBe(normal);
    for (const ignored of ["", " ", "0.5", "-1", "1e2", "300ms"]) {
      vi.stubEnv(name, ignored);
      expect(wait(), ignored).toBe(normal);
    }
    vi.stubEnv(name, "300");
    expect(wait()).toBe(300);
    vi.stubEnv(name, "0");
    expect(wait()).toBe(least);
    vi.stubEnv(name, "9999999");
    expect(wait()).toBe(normal);
    for (const deployed of ["production", "preview", "development"]) {
      vi.stubEnv("VERCEL_ENV", deployed);
      vi.stubEnv(name, "300");
      expect(wait(), deployed).toBe(normal);
    }
  },
);
