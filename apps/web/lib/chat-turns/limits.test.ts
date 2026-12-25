import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
import {
  EVENT_FLUSH_MS,
  HEARTBEAT_MS,
  INLINE_HOST,
  TURN_ADMISSION,
  TURN_LEASE,
  TURN_LIMITS,
  TURN_REPLAY,
  WRAP_UP_AT,
} from "./limits";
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
  ...flat("TURN_LEASE", TURN_LEASE),
  ["WRAP_UP_AT", WRAP_UP_AT],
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
  expect(TURN_LEASE.renewMs * 3).toBeLessThan(TURN_LEASE.seconds * 1_000);
});
