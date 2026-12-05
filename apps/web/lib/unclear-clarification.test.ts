import { describe, expect, it } from "vitest";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import type { AnalysisResult } from "@/lib/schemas";
import { unclearClarificationDraft } from "@/lib/unclear-clarification";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_CONTRACT_ID = "99999999-2222-4333-8444-555555555555";
const REVISION = `sha256:${"a".repeat(64)}`;
const SOURCE = {
  contract_id: CONTRACT_ID,
  revision: REVISION,
  index_unit: "unicode-code-points" as const,
};

function citation(quote: string, start = 100) {
  return {
    ...SOURCE,
    status: "verified" as const,
    quote,
    start,
    end: start + Array.from(quote).length,
  };
}

const QUOTES = {
  obligation: "The gym  shall be kept open, 6am–10pm.",
  payment: "Dues of £45 are payable each month.",
  fee: "A joining fee of £20 applies.",
  penalty: "An early exit fee is due on cancellation.",
  "exit-right": "This agreement may be cancelled on 30 days’ notice.",
} as const;

/** One quoted item of each kind, every stored attribution naming no party. */
function unclearResult(
  parties: unknown = ["Example Gym Ltd", "Member"],
): Partial<AnalysisResult> & Record<string, unknown> {
  return {
    source: SOURCE,
    parties: parties as string[],
    summary: {
      what_it_is: "A gym membership agreement.",
      payments: {
        amount: "£45",
        frequency: "Monthly",
        fees: ["Joining fee of £20"],
        payment_citation: citation(QUOTES.payment),
        fee_citations: [{ fee: "Joining fee of £20", citation: citation(QUOTES.fee) }],
        fee_parties: [{ fee: "Joining fee of £20", paid_by: null, paid_to: null }],
      },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: null, renewal_period: null },
      cancellation: {
        how: "",
        notice_period_days: null,
        notice_period_text: null,
        penalties: ["Early exit fee"],
        penalty_citations: [{ penalty: "Early exit fee", citation: citation(QUOTES.penalty) }],
        penalty_parties: [{ penalty: "Early exit fee", paid_by: null, paid_to: null }],
        exit_rights: ["Cancel on 30 days' notice"],
        exit_right_citations: [
          { exit_right: "Cancel on 30 days' notice", citation: citation(QUOTES["exit-right"]) },
        ],
        exit_right_holders: [{ exit_right: "Cancel on 30 days' notice", held_by: null }],
      },
    } as unknown as AnalysisResult["summary"],
    payment_parties: { paid_by: null, paid_to: null },
    obligations: ["Keep the gym open"],
    obligation_citations: [
      { obligation: "Keep the gym open", citation: citation(QUOTES.obligation) },
    ] as unknown as AnalysisResult["obligation_citations"],
    obligation_attributions: [{ obligation: "Keep the gym open", owed_by: null }],
    red_flags: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
  };
}

function drafts(result: Record<string, unknown>, contractId = CONTRACT_ID) {
  const checklist = clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: result });
  return checklist.unclear.map((item) => ({
    kind: item.kind,
    draft: unclearClarificationDraft(item, result, contractId),
  }));
}

describe("unclearClarificationDraft", () => {
  it("drafts a subject, body and fixed question for each of the five kinds", () => {
    const all = drafts(unclearResult());
    expect(all.map(({ kind, draft }) => [kind, draft?.question, draft?.subject])).toEqual([
      [
        "obligation",
        "Which party is responsible for this?",
        "Question before signing: who is responsible for this obligation",
      ],
      [
        "payment",
        "Which party pays this, and to whom?",
        "Question before signing: who pays this payment, and to whom",
      ],
      ["fee", "Which party pays this fee?", "Question before signing: who pays this fee"],
      [
        "penalty",
        "Which party pays this penalty?",
        "Question before signing: who pays this penalty",
      ],
      [
        "exit-right",
        "Which party holds this right to end the agreement?",
        "Question before signing: who holds this right to end the agreement",
      ],
    ]);
  });

  it("quotes the verified quotation exactly as stored and names two parties as the choices", () => {
    const [exitRight] = drafts(unclearResult()).filter(({ kind }) => kind === "exit-right");
    expect(exitRight!.draft!.body).toBe(
      [
        "Hello,",
        "",
        "I'm reviewing the draft agreement before signing, and I couldn't tell from this clause which party it applies to:",
        "",
        `"${QUOTES["exit-right"]}"`,
        "",
        "Which party holds this right to end the agreement? Could you confirm whether it is Example Gym Ltd, Member or both, and name that party in the clause?",
        "",
        "Thank you.",
      ].join("\n"),
    );
    // Not trimmed or normalised: the double space and the en dash survive.
    for (const { kind, draft } of drafts(unclearResult())) {
      expect(draft!.body).toContain(`"${QUOTES[kind]}"`);
    }
  });

  it("names no party unless the report lists two or more", () => {
    for (const parties of [[], ["Member"], null, "Member", ["  ", "Member", "Member"]]) {
      const list = drafts(unclearResult(parties));
      expect(list).toHaveLength(5);
      for (const { draft } of list) {
        expect(draft!.body).toContain(
          "Could you confirm which party it is, and name that party in the clause?",
        );
        expect(draft!.body).not.toContain("Member");
      }
    }
    const three = drafts(unclearResult(["A Ltd", "B Ltd", "C Ltd"]))[0]!.draft!;
    expect(three.body).toContain(
      "Could you confirm whether it is A Ltd, B Ltd, C Ltd or more than one of them, and name that party in the clause?",
    );
  });

  it("returns null when the item's citation does not resolve, never offering its value instead", () => {
    const result = unclearResult();
    const items = clarifyBeforeSigning({ contractId: CONTRACT_ID, resultJson: result }).unclear;
    // Another contract's id: the stored citations do not belong to it.
    for (const item of items) {
      expect(unclearClarificationDraft(item, result, OTHER_CONTRACT_ID)).toBeNull();
    }
    // A report whose citation is gone.
    const exitRight = items.find((item) => item.kind === "exit-right")!;
    const stripped = structuredClone(result);
    (stripped.summary as unknown as { cancellation: Record<string, unknown> }).cancellation
      .exit_right_citations = [];
    expect(unclearClarificationDraft(exitRight, stripped, CONTRACT_ID)).toBeNull();
    // A different revision.
    const revised = { ...structuredClone(result), source: { ...SOURCE, revision: `sha256:${"b".repeat(64)}` } };
    expect(unclearClarificationDraft(exitRight, revised, CONTRACT_ID)).toBeNull();
    expect(unclearClarificationDraft(exitRight, null, CONTRACT_ID)).toBeNull();
  });

  it("is the same with and without a confirmed party, decisions or notes", () => {
    const plain = drafts(unclearResult());
    const withExtras = drafts({
      ...unclearResult(),
      your_party: "Member",
      party: "Member",
      decisions: [{ itemKey: "v1:unclear:exit-right:abc", state: "resolved", reason: "Member" }],
      notes: [{ body: "Member holds it." }],
    });
    expect(withExtras).toEqual(plain);
  });

  it("is deterministic", () => {
    expect(drafts(unclearResult())).toEqual(drafts(unclearResult()));
  });
});
