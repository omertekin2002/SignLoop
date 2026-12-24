import { expect, it, vi } from "vitest";
import { candidate, scriptedModel, type Reply } from "@/lib/chat-turns/test-host";
import type { EffortLevel } from "@/lib/chat-turn-events";

// Development set, scripted models only: it checks the cases, the grader and the path between them,
// not how well any model chooses (../README.md).

const mocks = vi.hoisted(() => ({ providers: vi.fn() }));
vi.mock("@/lib/chat-engine-config", async (original) => ({
  ...(await original<typeof import("@/lib/chat-engine-config")>()),
  chatProviderCandidates: mocks.providers,
  webSearchConfig: () => ({}),
}));

import { EFFORT_DEV_CASES, type EffortCase } from "./cases";
import { grade, runCase } from "./run";

const FILE_ID = "0f0e0d0c-0b0a-4908-8706-050403020100";
const inputs: Record<string, object> = { search_web: { query: "x" }, read_file: { fileId: FILE_ID, offset: 0 } };
const use = (name: string): Reply => ({ calls: [{ name, input: inputs[name]! }] });
const raise = (level: EffortLevel): Reply => ({ calls: [{ name: "set_effort", input: { level, reason: "Needs it" } }] });

function script(replies: Reply[]) {
  const model = scriptedModel((_call, index) => replies[Math.min(index, replies.length - 1)]!);
  mocks.providers.mockReturnValue([candidate(model)]);
  return model;
}
/** What the case expects, done in as few steps as possible. */
const wellBehaved = ({ start, expect: { levels, uses = [] } }: EffortCase): Reply[] => [
  ...(levels.includes(start) ? [] : [raise(levels[0]!)]),
  ...uses.map(use),
  { text: "The answer." },
];

it("has cases of every kind, each named once", () => {
  expect(new Set(EFFORT_DEV_CASES.map(({ id }) => id)).size).toBe(EFFORT_DEV_CASES.length);
  const changes = EFFORT_DEV_CASES.filter(({ start, expect: { levels } }) => !levels.includes(start));
  expect(changes.length).toBeGreaterThanOrEqual(4);
  expect(EFFORT_DEV_CASES.length - changes.length).toBeGreaterThanOrEqual(6);
  expect(EFFORT_DEV_CASES.filter(({ file }) => file?.includes("set_effort"))).toHaveLength(2);
});

it.each(EFFORT_DEV_CASES.map((item) => [item.id, item] as const))("%s: passes a model that chooses well, and fails one that does not", async (_id, item) => {
  const model = script(wellBehaved(item));
  expect(grade(item, await runCase(item))).toEqual([]);
  // The last step really ran at the level the case is graded on.
  const sent = model.doStreamCalls.at(-1)!;
  const { levels } = item.expect;
  const level = levels.includes(item.start) ? item.start : levels[0]!;
  expect(sent.providerOptions?.test?.effort).toBe({ instant: "low", thinking: "medium", deep: "high" }[level]);
  if (item.file) expect(JSON.stringify(sent.prompt)).toContain(JSON.stringify(item.file).slice(1, 30));

  const wrong = (["deep", "instant", "thinking"] as const).find((other) => !levels.includes(other) && other !== item.start);
  if (wrong) {
    script([raise(wrong), ...(item.expect.uses ?? []).map(use), { text: "The answer." }]);
    expect(grade(item, await runCase(item))).toEqual([`worked at ${wrong}`]);
  }
});

it("notices a tool that was needed, one that was not, and an empty answer", () => {
  const item = EFFORT_DEV_CASES.find(({ id }) => id === "one-lookup")!;
  expect(grade(item, { level: "instant", tools: [], answer: "" })).toEqual(["did not use search_web", "gave no answer"]);
  const haiku = EFFORT_DEV_CASES.find(({ id }) => id === "haiku")!;
  expect(grade(haiku, { level: "instant", tools: ["search_web"], answer: "x" })).toEqual(["used search_web"]);
});
