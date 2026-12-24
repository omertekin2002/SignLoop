import { expect, it } from "vitest";
import { commitmentGaps } from "./commitments";

const check = (answer: string, change: Partial<Parameters<typeof commitmentGaps>[0]> = {}) =>
  commitmentGaps({ requests: ["Tell me about it"], answer, actions: [], files: 0, canWrite: true, first: true, ...change });

it.each([
  "I've recorded the decision.", "I have saved your notes for this contract.", "The decision has been recorded.",
  "Done. The jurisdiction is now set to Turkey.", "I've attached the PDF.", "Kararı kaydettim.",
])("finds a claim without a receipt: %s", (answer) => {
  expect(check(answer)).toHaveLength(1);
});

it.each([
  "The decision could not be recorded.", "I have not saved the notes.", "The decision you recorded in May still stands.",
  "The parties agreed to record notes of each meeting.", "Your notes say that the fee was already set.",
  "> The decision has been recorded.\n\nThat is the clause.", "The fee is 40 euros.", "Would you like me to save a note?",
])("leaves other words alone: %s", (answer) => {
  expect(check(answer)).toEqual([]);
});

it("accepts a claim with its receipt, and not one for something that was declined", () => {
  const answer = "I've recorded the decision.";
  expect(check(answer, { actions: [{ tool: "record_decision", state: "succeeded" }] })).toEqual([]);
  expect(check(answer, { actions: [{ tool: "record_decision", state: "denied" }] })).toEqual([
    "The answer says that a checklist decision was saved, but it was not.",
  ]);
  expect(check(answer, { actions: [{ tool: "save_notes", state: "succeeded" }] })).toHaveLength(1);
  expect(check("I've attached the PDF.", { files: 1 })).toEqual([]);
});

it("points out once what was plainly asked for and not tried", () => {
  const requests = ["Record a decision that we accept the late-payment clause"];
  const answer = "The late-payment clause allows interest at 8%.";
  expect(check(answer, { requests })).toEqual(["The user asked for a checklist decision, and no tool was called for it."]);
  expect(check(answer, { requests, first: false })).toEqual([]);
  expect(check(answer, { requests, canWrite: false })).toEqual([]);
  expect(check(answer, { requests, actions: [{ tool: "record_decision", state: "denied" }] })).toEqual([]);
  expect(check("Which contract do you mean?", { requests })).toEqual([]);
  expect(check("I could not find that contract.", { requests })).toEqual([]);
  expect(check(answer, { requests: ["How do I record a decision?"] })).toEqual([]);
  expect(check(answer, { requests: ["Do not save any notes"] })).toEqual([]);
});

it("remembers what the reply it goes on from was asked, unless that was tried there", () => {
  const earlier = { requests: ["Please save a note that the fee is open"], actions: [], files: 0 };
  expect(check("Finished.", { requests: ["Keep working"] })).toEqual([]);
  expect(check("Finished.", { requests: ["Keep working"], earlier })).toEqual([expect.stringContaining("asked for contract notes")]);
  expect(check("Finished.", { requests: ["Keep working"], earlier: { ...earlier, actions: [{ tool: "save_notes", state: "succeeded" }] } })).toEqual([]);
  // What was done there is no receipt for a claim made here.
  expect(check("I've saved your notes.", { earlier: { ...earlier, actions: [{ tool: "save_notes", state: "failed" }] } })).toHaveLength(1);
});
