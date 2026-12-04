import { describe, expect, it } from "vitest";
import {
  CLARIFY_DECISION_KEY_MAX_CHARACTERS,
  CLARIFY_DECISION_LABEL_MAX_CHARACTERS,
  CLARIFY_DECISION_REASON_MAX_CHARACTERS,
  clarifyItemKeyStatus,
  hasAttachedClarifyDecision,
  parseClarifyDecisionDelete,
  parseClarifyDecisionSave,
} from "@/lib/clarify-decisions";
import {
  questionDecisionKey,
  unclearDecisionKey,
  unstatedDecisionKey,
} from "@/lib/clarify-keys";
import {
  citation,
  CONTRACT_ID,
  REVISION,
  storedAnalysis,
} from "@/lib/fixtures/clarify-analysis";

const ANALYSIS_ID = "22222222-3333-4444-8555-666666666666";
const valid = {
  analysisId: ANALYSIS_ID,
  itemKey: "v1:unstated:term",
  state: "accepted",
  reason: "Monthly is fine.",
  itemLabel: "Term: Not specified",
  expectedUpdatedAt: null,
};

describe("parseClarifyDecisionSave", () => {
  it("accepts a well-formed save, new or against a revision", () => {
    expect(parseClarifyDecisionSave(valid)).toEqual(valid);
    expect(parseClarifyDecisionSave({ ...valid, requireLatestAnalysis: true })).toEqual({
      ...valid,
      requireLatestAnalysis: true,
    });
    const update = { ...valid, expectedUpdatedAt: "2026-11-27T09:00:00.123+03:00" };
    expect(parseClarifyDecisionSave(update)).toEqual(update);
    for (const state of ["resolved", "accepted", "open"]) {
      expect(parseClarifyDecisionSave({ ...valid, state })).not.toBeNull();
    }
    expect(parseClarifyDecisionSave({ ...valid, reason: "" })).not.toBeNull();
  });

  it("counts the reason and label limits in code points, as PostgreSQL's char_length does", () => {
    // Each emoji is two UTF-16 code units but one code point.
    const reason = "😀".repeat(CLARIFY_DECISION_REASON_MAX_CHARACTERS);
    const itemLabel = "😀".repeat(CLARIFY_DECISION_LABEL_MAX_CHARACTERS);
    expect(parseClarifyDecisionSave({ ...valid, reason, itemLabel })).toMatchObject({ reason, itemLabel });
    expect(parseClarifyDecisionSave({ ...valid, reason: `${reason}a` })).toBeNull();
    expect(parseClarifyDecisionSave({ ...valid, itemLabel: `${itemLabel}a` })).toBeNull();
  });

  it.each([
    ["a NUL in the reason", { ...valid, reason: "a\u0000b" }],
    ["a NUL in the label", { ...valid, itemLabel: "a\u0000b" }],
    ["an empty label", { ...valid, itemLabel: "  " }],
    ["a source revision from the client", { ...valid, sourceRevision: `sha256:${"a".repeat(64)}` }],
    ["an unknown field", { ...valid, userId: "intruder" }],
    ["a non-boolean requireLatestAnalysis", { ...valid, requireLatestAnalysis: "yes" }],
    ["a bad state", { ...valid, state: "ignored" }],
    ["a missing state", { ...valid, state: undefined }],
    ["a malformed analysis id", { ...valid, analysisId: "not-a-uuid" }],
    ["a key that is not a clarify key", { ...valid, itemKey: "finding 3" }],
    ["an over-long key", { ...valid, itemKey: `v1:question:${"a".repeat(CLARIFY_DECISION_KEY_MAX_CHARACTERS)}` }],
    ["a missing expectedUpdatedAt", { ...valid, expectedUpdatedAt: undefined }],
    ["an expectedUpdatedAt that is not a timestamp", { ...valid, expectedUpdatedAt: "yesterday" }],
    ["a non-object body", "decision"],
    ["no body", null],
  ])("refuses %s", (_label, body) => {
    expect(parseClarifyDecisionSave(body)).toBeNull();
  });
});

describe("parseClarifyDecisionDelete", () => {
  it("needs exactly a timestamp revision", () => {
    const body = { expectedUpdatedAt: "2026-11-27T09:00:00.123Z" };
    expect(parseClarifyDecisionDelete(body)).toEqual(body);
    expect(parseClarifyDecisionDelete({ expectedUpdatedAt: null })).toBeNull();
    expect(parseClarifyDecisionDelete({})).toBeNull();
    expect(parseClarifyDecisionDelete({ ...body, id: "x" })).toBeNull();
    expect(parseClarifyDecisionDelete(null)).toBeNull();
  });
});

describe("clarifyItemKeyStatus", () => {
  it("accepts a key that names one item of the analysis's checklist", () => {
    const result = storedAnalysis();
    expect(clarifyItemKeyStatus(CONTRACT_ID, result, unstatedDecisionKey("Term"))).toBe("ok");
    expect(
      clarifyItemKeyStatus(CONTRACT_ID, result, questionDecisionKey("How much is the early exit fee?")),
    ).toBe("ok");
  });

  it("refuses a key the checklist does not list, including a quoted fact's", () => {
    const result = storedAnalysis();
    expect(clarifyItemKeyStatus(CONTRACT_ID, result, questionDecisionKey("Something else?"))).toBe("unknown");
    // Renewal is quoted in the fixture, so it is not on the list.
    expect(clarifyItemKeyStatus(CONTRACT_ID, result, unstatedDecisionKey("Renewal"))).toBe("unknown");
    // An empty analysis lists every singular fact as not stated, and nothing else.
    expect(clarifyItemKeyStatus(CONTRACT_ID, null, unstatedDecisionKey("Term"))).toBe("ok");
    expect(
      clarifyItemKeyStatus(CONTRACT_ID, null, questionDecisionKey("How much is the early exit fee?")),
    ).toBe("unknown");
  });

  it("refuses a key that names more than one item", () => {
    const result = storedAnalysis();
    const question = "Can the renewal be switched off?";
    result.next_actions = { questions_to_ask: [question, question], email_templates: [] };
    expect(clarifyItemKeyStatus(CONTRACT_ID, result, questionDecisionKey(question))).toBe("ambiguous");
  });
});

describe("hasAttachedClarifyDecision", () => {
  const exitFee = questionDecisionKey("How much is the early exit fee?");
  const decision = (
    itemKey: string,
    state: "open" | "resolved" | "accepted" = "open",
    sourceRevision: string = REVISION,
  ) => ({ itemKey, state, sourceRevision });

  it("counts a decision in the state that the page attaches to an item", () => {
    const result = storedAnalysis();
    expect(hasAttachedClarifyDecision(CONTRACT_ID, result, [decision(exitFee)], "open")).toBe(true);
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        result,
        [decision(unstatedDecisionKey("Term"), "resolved"), decision(exitFee)],
        "open",
      ),
    ).toBe(true);
    // The contract id is compared as analysisSourceRevision compares it.
    expect(
      hasAttachedClarifyDecision(CONTRACT_ID.toUpperCase(), result, [decision(exitFee)], "open"),
    ).toBe(true);
  });

  it("ignores a decision in another state, on an earlier revision, or with no source revision", () => {
    const result = storedAnalysis();
    expect(hasAttachedClarifyDecision(CONTRACT_ID, result, [decision(exitFee, "resolved")], "open")).toBe(false);
    expect(
      hasAttachedClarifyDecision(CONTRACT_ID, result, [decision(exitFee, "open", `sha256:${"0".repeat(64)}`)], "open"),
    ).toBe(false);
    expect(
      hasAttachedClarifyDecision(CONTRACT_ID, { ...result, source: undefined }, [decision(exitFee)], "open"),
    ).toBe(false);
    // The analysis names another contract.
    expect(
      hasAttachedClarifyDecision("99999999-2222-4333-8444-555555555555", result, [decision(exitFee)], "open"),
    ).toBe(false);
    expect(hasAttachedClarifyDecision(CONTRACT_ID, result, [], "open")).toBe(false);
  });

  it("ignores a decision whose key a re-analysis dropped, or that names more than one item", () => {
    const dropped = storedAnalysis();
    dropped.next_actions = { questions_to_ask: ["Can the renewal be switched off?"], email_templates: [] };
    expect(hasAttachedClarifyDecision(CONTRACT_ID, dropped, [decision(exitFee)], "open")).toBe(false);

    const ambiguous = storedAnalysis();
    const question = "How much is the early exit fee?";
    ambiguous.next_actions = { questions_to_ask: [question, question], email_templates: [] };
    expect(hasAttachedClarifyDecision(CONTRACT_ID, ambiguous, [decision(exitFee)], "open")).toBe(false);
  });
});

describe("Unclear attribution keys", () => {
  function withUnclearObligation() {
    const result = storedAnalysis();
    result.parties = ["Example Gym Ltd", "Member"];
    result.obligations = ["Pay monthly dues"];
    result.obligation_citations = [
      { obligation: "Pay monthly dues", citation: citation("The member pays £45 each month.") },
    ] as unknown as typeof result.obligation_citations;
    result.obligation_attributions = [{ obligation: "Pay monthly dues", owed_by: null }];
    return result;
  }
  const unclearKey = () =>
    unclearDecisionKey("obligation", citation("The member pays £45 each month."));

  it("is a key the decisions API's grammar accepts", () => {
    const itemKey = unclearDecisionKey("exit-right", citation("The member pays £45 each month."));
    expect(parseClarifyDecisionSave({ ...valid, itemKey })).not.toBeNull();
  });

  it("is accepted by the decisions API when it names one Unclear item", () => {
    expect(clarifyItemKeyStatus(CONTRACT_ID, withUnclearObligation(), unclearKey())).toBe("ok");
  });

  it("is unknown once the item is no longer Unclear, and ambiguous when it names two", () => {
    const named = withUnclearObligation();
    named.obligation_attributions = [{ obligation: "Pay monthly dues", owed_by: "Member" }];
    expect(clarifyItemKeyStatus(CONTRACT_ID, named, unclearKey())).toBe("unknown");
    // Another kind's key over the same quotation is a different key.
    expect(
      clarifyItemKeyStatus(
        CONTRACT_ID,
        withUnclearObligation(),
        unclearDecisionKey("fee", citation("The member pays £45 each month.")),
      ),
    ).toBe("unknown");

    const twice = withUnclearObligation();
    twice.obligations = ["Pay monthly dues", "Pay dues each month"];
    twice.obligation_citations = [
      { obligation: "Pay monthly dues", citation: citation("The member pays £45 each month.") },
      { obligation: "Pay dues each month", citation: citation("The member pays £45 each month.") },
    ] as unknown as typeof twice.obligation_citations;
    twice.obligation_attributions = [
      { obligation: "Pay monthly dues", owed_by: null },
      { obligation: "Pay dues each month", owed_by: null },
    ];
    expect(clarifyItemKeyStatus(CONTRACT_ID, twice, unclearKey())).toBe("ambiguous");
  });

  it("counts an open decision on an Unclear item as attached, and a resolved one only as resolved", () => {
    const result = withUnclearObligation();
    const itemKey = unclearKey();
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        result,
        [{ itemKey, sourceRevision: REVISION, state: "open" }],
        "open",
      ),
    ).toBe(true);
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        result,
        [{ itemKey, sourceRevision: REVISION, state: "resolved" }],
        "open",
      ),
    ).toBe(false);
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        result,
        [{ itemKey, sourceRevision: REVISION, state: "resolved" }],
        "resolved",
      ),
    ).toBe(true);
    // On another revision, or once a re-analysis names the party, it no longer counts.
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        result,
        [{ itemKey, sourceRevision: "rev-other", state: "open" }],
        "open",
      ),
    ).toBe(false);
    const named = withUnclearObligation();
    named.obligation_attributions = [{ obligation: "Pay monthly dues", owed_by: "Member" }];
    expect(
      hasAttachedClarifyDecision(
        CONTRACT_ID,
        named,
        [{ itemKey, sourceRevision: REVISION, state: "open" }],
        "open",
      ),
    ).toBe(false);
  });
});
