import { expect, it } from "vitest";
import { AgentCaseSchema, AgentOracleSchema } from "@/evals/agent/case-schema";
import { buildAgentCase } from "@/evals/agent/dataset";
import { runAgentCase } from "@/evals/agent/harness";
import { CONTRACT_TOOL_NAMES } from "@/lib/contract-evidence";
import { CONTRACT_WRITE_TOOL_NAMES } from "@/lib/chat-approval";

// Keep the provider, owner, questions and answers identical. The only difference
// between these two executions is the selection policy used by POST /api/chat.
it("shrinks a prose request without planning and rediscovers agreements when asked", async () => {
  const id = "topic-switch";
  const loaded = buildAgentCase(
    AgentCaseSchema.parse({
      id,
      title: "The owner changes topics",
      provenance: "synthetic/hand-written",
      turns: [
        { user: "Write a haiku about spring." },
        { user: "Which agreements have I uploaded?" },
        { user: "Now write a haiku about autumn." },
      ],
      expected: {},
    }),
    new Map(),
    new Map(),
  );
  const oracle = AgentOracleSchema.parse({
    case: id,
    owner: "deny",
    steps: [
      {
        text: "Rain in the pine trees\nA small finch shakes out its wings\nThe new leaves unfold",
      },
      { tool_calls: [{ name: "list_contracts", input: {} }] },
      { text: "I found no uploaded agreements." },
      {
        text: "A rustle of leaves\nOne apple rolls down the hill\nDusk fills the orchard",
      },
    ],
  });
  const before = await runAgentCase(loaded, oracle, { profile: "baseline" });
  const after = await runAgentCase(loaded, oracle, { profile: "route" });
  expect(after.generations).toEqual({ started: 3, selectionRequested: 3 });
  expect(before.calls).toHaveLength(4);
  expect(after.calls).toHaveLength(4);
  const control = before.calls[0]!;
  expect(control.tools).toContain("record_decision");
  for (const index of [0, 3]) {
    const call = after.calls[index]!;
    expect(call.tools).toEqual(["find_tools"]);
    expect(call.toolDefinitionCharacters).toBeLessThan(
      control.toolDefinitionCharacters / 4,
    );
    for (const name of CONTRACT_TOOL_NAMES)
      expect(call.tools).not.toContain(name);
  }
  expect(after.calls[1]!.tools).toEqual(
    expect.arrayContaining(["list_contracts", "read_contract"]),
  );
  for (const name of CONTRACT_WRITE_TOOL_NAMES)
    expect(after.calls[1]!.tools).not.toContain(name);
  expect(after.exchanges.map((exchange) => exchange.status)).toEqual([
    200, 200, 200,
  ]);
  expect(after.writes).toEqual([]);
}, 30_000);
