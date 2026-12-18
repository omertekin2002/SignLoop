import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as choice from "@/lib/chat-runs/choice";
import { suggestedBudget } from "@/lib/chat-runs/routing-rule";
import { checkEvaluation } from "./held-out";

checkEvaluation({
  version: 2,
  set: "be6a3e1f0beadef05871e4fa10d1507b00ff81b75bbf063aeebf574f2d53caf4",
  rule: "e117a958d46d5e5d66f3e90f1e0ce1ef45e525531a2a5d9ae9c23ccc6589fdeb",
  ruleFile: "../../lib/chat-runs/routing-rule.ts",
  route: suggestedBudget,
});

it("measures the exact rule used by the chat route and composer", () => {
  expect(choice.suggestedBudget).toBe(suggestedBudget);
});

it("keeps automatic routing off until the owner approves the result", () => {
  const sample = readFileSync(
    new URL("../../.env.local.example", import.meta.url),
    "utf8",
  );
  expect(sample).toMatch(/^CHAT_TASK_AUTO=0$/m);
});
