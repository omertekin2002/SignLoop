import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildAnalysisPrompt,
  mergeSectionResults,
  type AnalysisContextDocument,
} from "./analysis";
import { finalizeAnalysisResult } from "./analysis-sources";
import {
  completed,
  contractOf,
  failure,
  mergeOutput,
  provider,
  sectionOutput,
} from "./fixtures/analysis-provider";
import {
  carriedProjectDifferences,
  MAX_PROJECT_DIFFERENCES,
  withProjectDifferenceProposals,
} from "./project-differences";
import { AnalysisResultSchema, type AnalysisResult } from "./schemas";
import { contractAnalysisSegments } from "./source-citations";

const CONTRACT_ID = "5d7c6a3e-2f41-4b8a-9c0d-7e1f2a3b4c5d";
const STORED_MARKER = "\n\n[Context excerpt omitted from the middle]\n\n";

const REVISIONS = "The Designer provides one round of revisions.";
const DEPOSIT = "The Customer pays a deposit of five percent.";
const text = contractOf(20, {
  3: `3. Revisions. ${REVISIONS}\n`,
  7: `7. Deposit. ${DEPOSIT}\n`,
});

// A short brief the prompt holds whole.
const BRIEF_PROMISE = "The client brief promises two rounds of revisions.";
const brief: AnalysisContextDocument = {
  id: "brief-id",
  title: "Client brief",
  documentType: "client_brief",
  text: `${BRIEF_PROMISE} Delivery is planned for May.`,
};

// A stored excerpt, as getProjectContextForAnalysis returns a long document: its head and tail
// around the stored marker, which the prompt keeps as it is.
const PRIOR_HEAD_END =
  "The prior agreement asked for a deposit of ten percent.";
const PRIOR_TAIL_START = "Invoices were due within thirty days.";
const prior: AnalysisContextDocument = {
  id: "prior-id",
  title: "Prior agreement",
  documentType: "prior_contract",
  text: `Prior agreement terms. ${PRIOR_HEAD_END}${STORED_MARKER}${PRIOR_TAIL_START} Signed in London.`,
  originalCharacterCount: 20_000,
};

// A raw long document the prompt cuts itself, keeping its first 1,950 and last 1,050 characters.
const sentence = (index: number) =>
  `Policy line ${String(index).padStart(3, "0")} sets the fee at ${index} pounds. `;
const longText = Array.from({ length: 140 }, (_, index) =>
  sentence(index + 1),
).join("");
const policy: AnalysisContextDocument = {
  id: "policy-id",
  title: "Pricing policy",
  documentType: "policy",
  text: longText,
};
const HEAD_CHARS = 1_950;
const TAIL_CHARS = 1_050;

const contextDocuments = [brief, prior, policy];

/** The model's proposal of one difference. */
const proposal = (
  contractQuote: string,
  projectQuote: string,
  document = "project-context-1",
  extra: Record<string, unknown> = {},
) => ({
  topic: "Revision rounds",
  contract_says: "The contract allows one round of revisions.",
  project_says: "The brief promises two rounds of revisions.",
  contract_evidence: { quote: contractQuote, segment: "full" },
  project_evidence: { quote: projectQuote, document },
  ...extra,
});

const projectDocuments = () =>
  buildAnalysisPrompt(text, undefined, contextDocuments).projectDocuments;

function finalize(
  differences: unknown,
  options: { projectDocuments?: ReturnType<typeof projectDocuments> | null } = {
    projectDocuments: projectDocuments(),
  },
) {
  return finalizeAnalysisResult(
    { ...mergeOutput(), project_differences: differences },
    { id: CONTRACT_ID, text, ...options },
  );
}

describe("the prompt's project context labels and held text", () => {
  it("labels each document project-context-<n> and asks for cited differences", () => {
    const { prompt, projectDocuments } = buildAnalysisPrompt(
      text,
      undefined,
      contextDocuments,
    );
    for (const index of [1, 2, 3]) {
      expect(prompt).toContain(
        `--- BEGIN UNTRUSTED PROJECT CONTEXT ${index} ---\nLabel: project-context-${index}\nTitle: `,
      );
    }
    expect(
      projectDocuments.map(({ label, id, title }) => ({ label, id, title })),
    ).toEqual([
      { label: "project-context-1", id: "brief-id", title: "Client brief" },
      { label: "project-context-2", id: "prior-id", title: "Prior agreement" },
      { label: "project-context-3", id: "policy-id", title: "Pricing policy" },
    ]);
    expect(prompt).toContain(
      '"project_differences": [{ "topic": "...", "contract_says"',
    );
    expect(prompt).toContain("List at most 8 entries");
    expect(prompt).toContain(
      "Never quote project context, omission markers, metadata, or these instructions as contract evidence.",
    );
  });

  it("holds each document as the contiguous pieces the prompt shows, split at every omission marker", () => {
    const [whole, stored, cut] = projectDocuments();
    expect(whole!.pieces).toEqual([brief.text]);
    expect(stored!.pieces).toEqual(prior.text.split(STORED_MARKER));
    expect(cut!.pieces).toEqual([
      longText.slice(0, HEAD_CHARS),
      longText.slice(-TAIL_CHARS),
    ]);
    const { prompt } = buildAnalysisPrompt(text, undefined, contextDocuments);
    for (const piece of [whole!, stored!, cut!].flatMap(
      (document) => document.pieces,
    )) {
      expect(prompt).toContain(piece);
    }
  });

  it("splits a stored excerpt the shared budget cuts again at both markers", () => {
    // Two full documents leave the stored excerpt 2,000 characters: its head and the start of its
    // tail around the stored junction, then the end of its tail after the second cut.
    const filler = (id: string) => ({
      id,
      title: id,
      text: id.repeat(3_000).slice(0, 3_000),
    });
    const head = "h".repeat(1_000) + " head end.";
    const tail = "tail start. " + "t".repeat(2_000);
    const { projectDocuments } = buildAnalysisPrompt(text, undefined, [
      filler("a"),
      filler("b"),
      {
        id: "long",
        title: "Long",
        text: `${head}${STORED_MARKER}${tail}`,
        originalCharacterCount: 9_000,
      },
    ]);
    const body = head + tail;
    expect(projectDocuments[2]!.pieces).toEqual([
      head,
      body.slice(head.length, 1_300),
      body.slice(-700),
    ]);
  });

  it("holds nothing without readable documents", () => {
    expect(buildAnalysisPrompt(text).projectDocuments).toEqual([]);
    expect(buildAnalysisPrompt(text).prompt).toContain(
      "It is an empty array when no project context documents were provided",
    );
  });
});

describe("verifying project differences", () => {
  it("stores a difference whose two quotations verify, with the document resolved from its label", () => {
    const stored = finalize([
      proposal(REVISIONS, BRIEF_PROMISE),
      proposal(DEPOSIT, PRIOR_HEAD_END, "project-context-2", {
        topic: "Deposit",
      }),
      proposal(DEPOSIT, sentence(3).trim(), "project-context-3", {
        topic: "Fee",
      }),
    ]);
    expect(stored.project_differences_unverified).toBe(0);
    expect(stored.project_differences).toEqual([
      {
        topic: "Revision rounds",
        contract_says: "The contract allows one round of revisions.",
        project_says: "The brief promises two rounds of revisions.",
        contract_citation: expect.objectContaining({
          contract_id: CONTRACT_ID,
          status: "verified",
          quote: REVISIONS,
        }),
        project_citation: {
          document_id: "brief-id",
          title: "Client brief",
          quote: BRIEF_PROMISE,
        },
      },
      expect.objectContaining({
        topic: "Deposit",
        project_citation: {
          document_id: "prior-id",
          title: "Prior agreement",
          quote: PRIOR_HEAD_END,
        },
      }),
      expect.objectContaining({
        topic: "Fee",
        project_citation: {
          document_id: "policy-id",
          title: "Pricing policy",
          quote: sentence(3).trim(),
        },
      }),
    ]);
    const { contract_citation: citation } = stored.project_differences![0]!;
    expect(Array.from(text).slice(citation.start, citation.end).join("")).toBe(
      REVISIONS,
    );
    // A stored report parses with its differences.
    expect(
      AnalysisResultSchema.parse({ ...stored, red_flags: [] })
        .project_differences,
    ).toEqual(stored.project_differences);
  });

  it("forgives whitespace and quotation marks in a project quotation, as the contract-source check does", () => {
    const stored = finalize([
      proposal(
        REVISIONS,
        "The  client brief promises\ntwo rounds of revisions.",
      ),
    ]);
    expect(stored.project_differences).toHaveLength(1);
  });

  it.each([
    [
      "a project quotation across the stored excerpt's junction",
      // The excerpt's two sides as they would read with the marker taken out.
      proposal(
        DEPOSIT,
        `${PRIOR_HEAD_END}${PRIOR_TAIL_START}`,
        "project-context-2",
      ),
    ],
    [
      "a project quotation holding the stored excerpt's marker",
      proposal(
        DEPOSIT,
        `${PRIOR_HEAD_END}${STORED_MARKER}${PRIOR_TAIL_START}`,
        "project-context-2",
      ),
    ],
    [
      "a project quotation across the prompt's second cut",
      proposal(
        DEPOSIT,
        `${longText.slice(HEAD_CHARS - 30, HEAD_CHARS)}${longText.slice(-TAIL_CHARS, -TAIL_CHARS + 30)}`,
        "project-context-3",
      ),
    ],
    [
      "a project quotation from text past the prompt's budget",
      proposal(DEPOSIT, sentence(70).trim(), "project-context-3"),
    ],
    [
      "a project quotation from a different document than its label",
      proposal(REVISIONS, BRIEF_PROMISE, "project-context-2"),
    ],
    [
      "an unknown label",
      proposal(REVISIONS, BRIEF_PROMISE, "project-context-4"),
    ],
    [
      "an unverifiable contract quotation",
      proposal(
        "The Designer provides three rounds of revisions.",
        BRIEF_PROMISE,
      ),
    ],
    [
      "a project quotation offered as contract evidence",
      proposal(BRIEF_PROMISE, BRIEF_PROMISE),
    ],
    [
      "a contract quotation offered as project evidence",
      proposal(REVISIONS, REVISIONS),
    ],
    [
      "a contract quotation in the wrong segment",
      {
        ...proposal(REVISIONS, BRIEF_PROMISE),
        contract_evidence: { quote: REVISIONS, segment: "section-1" },
      },
    ],
  ])("drops and counts %s", (_name, offered) => {
    // The sentence past the budget is in the document, but not in the text the prompt held.
    expect(longText).toContain(sentence(70));
    const stored = finalize([offered, proposal(REVISIONS, BRIEF_PROMISE)]);
    expect(stored.project_differences).toEqual([
      expect.objectContaining({
        project_citation: {
          document_id: "brief-id",
          title: "Client brief",
          quote: BRIEF_PROMISE,
        },
      }),
    ]);
    expect(stored.project_differences_unverified).toBe(1);
  });

  it("drops and counts a repeat of a stored difference", () => {
    const stored = finalize([
      proposal(REVISIONS, BRIEF_PROMISE),
      proposal(
        REVISIONS,
        "The client  brief promises two rounds of revisions.",
        "project-context-1",
        {
          topic: "Again",
        },
      ),
    ]);
    expect(stored.project_differences).toHaveLength(1);
    expect(stored.project_differences_unverified).toBe(1);
  });

  it("counts malformed proposals read from the model's answer, and never the model's own count", () => {
    const read = withProjectDifferenceProposals({
      risk_badge: "LOW",
      project_differences: [
        proposal(REVISIONS, BRIEF_PROMISE),
        { topic: "No evidence", contract_says: "x", project_says: "y" },
        "not an object",
      ],
      project_differences_unverified: 99,
    });
    expect(read).toEqual({
      risk_badge: "LOW",
      project_differences: [proposal(REVISIONS, BRIEF_PROMISE)],
      project_differences_unverified: 2,
    });
    expect(
      withProjectDifferenceProposals({
        risk_badge: "LOW",
        project_differences_unverified: 3,
      }),
    ).toEqual({
      risk_badge: "LOW",
    });
    const stored = finalize(
      (read as { project_differences: unknown }).project_differences,
    );
    expect(stored.project_differences_unverified).toBe(0);
    const carried = finalizeAnalysisResult(
      { ...mergeOutput(), ...(read as object) },
      { id: CONTRACT_ID, text, projectDocuments: projectDocuments() },
    );
    expect(carried.project_differences).toHaveLength(1);
    expect(carried.project_differences_unverified).toBe(2);
  });

  it("never keeps a model-sent citation", () => {
    const stored = finalize([
      {
        ...proposal(REVISIONS, "An invented project sentence."),
        project_citation: {
          document_id: "brief-id",
          title: "Client brief",
          quote: "An invented project sentence.",
        },
        contract_citation: { status: "verified", quote: REVISIONS },
      },
    ]);
    expect(stored.project_differences).toEqual([]);
    expect(stored.project_differences_unverified).toBe(1);
  });

  it("stores no project text but the verified project quotations", () => {
    const stored = finalizeAnalysisResult(
      {
        ...mergeOutput(),
        project_differences: [proposal(REVISIONS, BRIEF_PROMISE)],
      },
      {
        id: CONTRACT_ID,
        text,
        projectContext: buildAnalysisPrompt(text, undefined, contextDocuments)
          .projectContext,
        projectDocuments: projectDocuments(),
      },
    );
    const json = JSON.stringify(stored);
    expect(json).toContain(BRIEF_PROMISE);
    for (const unquoted of [
      "Delivery is planned for May",
      PRIOR_HEAD_END,
      PRIOR_TAIL_START,
      "Policy line",
    ]) {
      expect(json).not.toContain(unquoted);
    }
    expect(JSON.stringify(stored.project_context)).not.toContain(BRIEF_PROMISE);
    expect(stored).not.toHaveProperty("pieces");
  });

  it("stores no differences for a contract in no project, or in one with nothing to read", () => {
    for (const options of [
      {},
      { projectDocuments: [] },
      { projectDocuments: null },
    ]) {
      const stored = finalize([proposal(REVISIONS, BRIEF_PROMISE)], options);
      expect(stored).not.toHaveProperty("project_differences");
      expect(stored).not.toHaveProperty("project_differences_unverified");
    }
  });

  it("stores an empty list when the prompt held documents and the model proposed none", () => {
    const stored = finalizeAnalysisResult(mergeOutput(), {
      id: CONTRACT_ID,
      text,
      projectDocuments: projectDocuments(),
    });
    expect(stored.project_differences).toEqual([]);
    expect(stored.project_differences_unverified).toBe(0);
  });

  it(`stores at most ${MAX_PROJECT_DIFFERENCES}`, () => {
    const quotes = Array.from({ length: 14 }, (_, index) =>
      sentence(index + 1).trim(),
    );
    const stored = finalize(
      quotes.map((quote) => proposal(DEPOSIT, quote, "project-context-3")),
    );
    expect(stored.project_differences).toHaveLength(MAX_PROJECT_DIFFERENCES);
  });
});

describe("project differences through analyzeText", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("PRIMARY_LLM_BASE_URL", "https://analysis.test/v1");
    vi.stubEnv("PRIMARY_LLM_API_KEY", "test-primary-key");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("parses, verifies and counts one call's differences", async () => {
    const segments = contractAnalysisSegments(text);
    provider(segments, () =>
      completed({
        ...sectionOutput(segments[0]!, {}),
        project_differences: [
          proposal(REVISIONS, BRIEF_PROMISE),
          proposal(REVISIONS, BRIEF_PROMISE, "project-context-9"),
          { topic: "Malformed" },
        ],
        project_differences_unverified: 40,
      }),
    );
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText(text, undefined, { contextDocuments });
    expect(answer.result.project_differences).toHaveLength(2);
    expect(answer.result.project_differences_unverified).toBe(1);
    expect(answer.projectDocuments).toEqual(projectDocuments());

    const stored = finalizeAnalysisResult(answer.result, {
      id: CONTRACT_ID,
      text,
      projectContext: answer.projectContext,
      projectDocuments: answer.projectDocuments,
    });
    expect(stored.project_differences).toEqual([
      expect.objectContaining({ topic: "Revision rounds" }),
    ]);
    expect(stored.project_differences_unverified).toBe(2);
  });

  it("answers as before when the model sends no differences", async () => {
    const segments = contractAnalysisSegments(text);
    provider(segments, () => completed(sectionOutput(segments[0]!, {})));
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText(text);
    expect(answer.result).not.toHaveProperty("project_differences");
    expect(answer.result).not.toHaveProperty("project_differences_unverified");
    expect(answer.projectDocuments).toEqual([]);
    const stored = finalizeAnalysisResult(answer.result, {
      id: CONTRACT_ID,
      text,
    });
    expect(stored).not.toHaveProperty("project_differences");
  });

  describe("for a long contract", () => {
    const longContract = contractOf(400, {
      3: `3. Revisions. ${REVISIONS}\n`,
      350: `350. Deposit. ${DEPOSIT}\n`,
    });
    const segments = contractAnalysisSegments(longContract);
    const sectionOf = (quote: string) =>
      segments.findIndex((segment) => segment.text.includes(quote));
    const revisionsSection = sectionOf(REVISIONS);
    const depositSection = sectionOf(DEPOSIT);
    const labelled = (
      quote: string,
      projectQuote: string,
      document: string,
      at: number,
    ) => ({
      ...proposal(quote, projectQuote, document),
      contract_evidence: { quote, segment: segments[at]!.label },
    });
    const sectionDifferences = (index: number) => {
      if (index === revisionsSection) {
        return [
          labelled(REVISIONS, BRIEF_PROMISE, "project-context-1", index),
          // The same difference twice in one answer.
          labelled(REVISIONS, BRIEF_PROMISE, "project-context-1", index),
          // A contract quotation from another section.
          labelled(DEPOSIT, PRIOR_HEAD_END, "project-context-2", index),
        ];
      }
      if (index === depositSection) {
        return [labelled(DEPOSIT, PRIOR_HEAD_END, "project-context-2", index)];
      }
      return [];
    };

    it("lies in two different sections", () => {
      expect(segments.length).toBeGreaterThan(2);
      expect(revisionsSection).toBe(0);
      expect(depositSection).toBeGreaterThan(0);
    });

    it.each([
      ["the model merge", "model"],
      ["the merge without a model", "fallback"],
    ])("carries the sections' differences through %s", async (_name, path) => {
      const double = provider(segments, (call) => {
        if (call.section === "merge") {
          if (path === "fallback") return failure();
          // A merge model's own differences are never kept.
          return completed(
            mergeOutput({
              project_differences: [
                proposal(REVISIONS, "Invented by the merge model."),
              ],
              project_differences_unverified: 50,
            }),
          );
        }
        const index = (call.section as number) - 1;
        return completed({
          ...sectionOutput(segments[index]!, {}),
          project_differences: sectionDifferences(index),
        });
      });
      const { analyzeText } = await import("./analysis");

      const answer = await analyzeText(longContract, undefined, {
        contextDocuments,
      });
      expect(double.mergeCalls()).toHaveLength(1);
      // The merge prompt holds no differences and no project quotation.
      const mergePrompt = double.mergeCalls()[0]!.input;
      expect(mergePrompt).not.toContain("project_differences");
      expect(mergePrompt).not.toContain(BRIEF_PROMISE);
      expect(mergePrompt).not.toContain(PRIOR_HEAD_END);

      expect(
        answer.result.project_differences?.map((item) =>
          "project_evidence" in item ? item.project_evidence.quote : null,
        ),
      ).toEqual([BRIEF_PROMISE, PRIOR_HEAD_END]);
      // The repeat and the quotation from another section.
      expect(answer.result.project_differences_unverified).toBe(2);
      expect(JSON.stringify(answer.result)).not.toContain(
        "Invented by the merge model.",
      );

      const stored = finalizeAnalysisResult(answer.result, {
        id: CONTRACT_ID,
        text: longContract,
        projectDocuments: answer.projectDocuments,
      });
      expect(
        stored.project_differences?.map((item) =>
          "contract_citation" in item ? item.contract_citation.quote : null,
        ),
      ).toEqual([REVISIONS, DEPOSIT]);
      expect(stored.project_differences_unverified).toBe(2);
    });
  });
});

describe("carrying sections' differences", () => {
  const segments = contractAnalysisSegments(
    contractOf(400, { 3: `3. Revisions. ${REVISIONS}\n` }),
  );
  const section = (
    differences: unknown[] | undefined,
    unverified?: number,
  ) => ({
    segment: segments[0]!,
    result: {
      ...(sectionOutput(segments[0]!, {}) as unknown as AnalysisResult),
      ...(differences
        ? {
            project_differences:
              differences as AnalysisResult["project_differences"],
          }
        : {}),
      ...(unverified !== undefined
        ? { project_differences_unverified: unverified }
        : {}),
    },
  });
  const quoted = (projectQuote: string) => ({
    ...proposal(REVISIONS, projectQuote),
    contract_evidence: { quote: REVISIONS, segment: segments[0]!.label },
  });

  it(`carries every proposal and adds up the sections' counts, so the ${MAX_PROJECT_DIFFERENCES} stored are verified ones`, () => {
    // Fourteen proposals whose project quotations are invented, then one that verifies.
    const invented = Array.from({ length: 14 }, (_, index) =>
      quoted(`Brief line ${index}.`),
    );
    const merged = mergeSectionResults([
      section(invented, 1),
      section([quoted(BRIEF_PROMISE)], 2),
    ]);
    expect(merged.project_differences).toHaveLength(15);
    expect(merged.project_differences_unverified).toBe(3);

    const longContract = contractOf(400, { 3: `3. Revisions. ${REVISIONS}\n` });
    const stored = finalizeAnalysisResult(merged, {
      id: CONTRACT_ID,
      text: longContract,
      projectDocuments: buildAnalysisPrompt(
        longContract,
        undefined,
        contextDocuments,
      ).projectDocuments,
    });
    expect(stored.project_differences).toEqual([
      expect.objectContaining({
        project_citation: expect.objectContaining({ quote: BRIEF_PROMISE }),
      }),
    ]);
    expect(stored.project_differences_unverified).toBe(17);
  });

  it("adds no keys when no section answered with them", () => {
    const merged = mergeSectionResults([
      section(undefined),
      section(undefined),
    ]);
    expect(merged).not.toHaveProperty("project_differences");
    expect(merged).not.toHaveProperty("project_differences_unverified");
    expect(carriedProjectDifferences([{}, {}])).toEqual({});
  });
});
