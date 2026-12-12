import { describe, expect, it } from "vitest";
import { contractSourceRevision } from "@/lib/analysis-sources";
import {
  ATTRIBUTION_KINDS,
  EvalCaseSchema,
  OracleSchema,
  type EvalCaseInput,
} from "./case-schema";
import {
  CONTRACT_ANALYSIS_LIMIT,
  SourceIdentitySchema,
} from "@/lib/source-citations";
import {
  applyPatch,
  buildLoadedCase,
  evalContractId,
  fixtureFiles,
  loadCases,
  loadOracles,
  loadPerturbations,
  locateGoldSpan,
  readFixture,
} from "./dataset";
import { findPii } from "./pii";
import { CLAUSE_CATEGORIES, resolveCategories, TAXONOMY } from "./taxonomy";

const cases = loadCases();

describe("evaluation cases", () => {
  it("locate every gold span exactly once, at production code point offsets", () => {
    expect(cases).toHaveLength(9);
    for (const loaded of cases) {
      const codePoints = Array.from(loaded.text);
      for (const clause of loaded.clauses) {
        expect(codePoints.slice(clause.start, clause.end).join("")).toBe(
          clause.span,
        );
      }
      const law = loaded.spec.governing_law;
      if (law) {
        expect(
          codePoints
            .slice(loaded.governingLaw!.start, loaded.governingLaw!.end)
            .join(""),
        ).toBe(law.span);
      }
    }
  });

  it("cover contracts with and without a governing-law clause", () => {
    expect(cases.filter((loaded) => loaded.governingLaw).length).toBeGreaterThan(0);
    for (const loaded of cases.filter((item) => item.governingLaw === null)) {
      expect(loaded.text).not.toMatch(/govern(?:ed|ing) by|governing law/i);
    }
    expect(cases.some((loaded) => loaded.governingLaw === null)).toBe(true);
  });

  it("include required gold spans from every section of a long contract, with absolute offsets", () => {
    const long = cases.filter((loaded) => loaded.segments.length > 1);
    expect(long.length).toBeGreaterThan(0);
    const sections = long.flatMap((loaded) =>
      loaded.clauses
        .filter((clause) => clause.required && clause.location !== "section-1")
        .map((clause) => ({ loaded, clause })),
    );
    expect(sections.length).toBeGreaterThan(0);
    for (const { loaded, clause } of sections) {
      const segment = loaded.segments.find(
        (candidate) => candidate.label === clause.location,
      )!;
      expect(clause.start).toBeGreaterThanOrEqual(segment.start);
      expect(clause.end).toBeLessThanOrEqual(segment.end);
      expect(segment.start).toBeGreaterThan(0);
    }
    // A long contract is sent whole, so production reports no coverage gap for it.
    for (const loaded of long)
      expect(loaded.expectedCoverageNotices).toEqual([]);
  });

  it("carry party attribution gold covering every kind, passive and either wording, a payee, and a later section", () => {
    const attributed = cases.filter((loaded) => loaded.attributions.length);
    expect(attributed.map((loaded) => loaded.spec.id)).toEqual(
      expect.arrayContaining([
        "gym-autorenew-01",
        "rental-notice-words-04",
        "consulting-no-renewal-03",
        "subscription-schedule-fees-06",
      ]),
    );
    const gold = attributed.flatMap((loaded) => loaded.attributions);
    expect(new Set(gold.map((entry) => entry.kind))).toEqual(
      new Set(ATTRIBUTION_KINDS),
    );
    expect(gold.some((entry) => entry.party === null)).toBe(true);
    expect(gold.some((entry) => entry.party === "either")).toBe(true);
    expect(gold.some((entry) => typeof entry.paid_to === "string")).toBe(true);
    expect(
      gold.some(
        (entry) => entry.location === "section-2" && entry.party !== null,
      ),
    ).toBe(true);
    for (const loaded of attributed) {
      const codePoints = Array.from(loaded.text);
      for (const entry of loaded.attributions) {
        expect(codePoints.slice(entry.start, entry.end).join("")).toBe(
          entry.span,
        );
      }
    }
  });

  it("derive distinct contract IDs that production source receipts accept", () => {
    expect(evalContractId("gym-autorenew-01")).toBe(
      evalContractId("gym-autorenew-01"),
    );
    expect(new Set(cases.map((loaded) => loaded.contractId)).size).toBe(
      cases.length,
    );
    for (const loaded of cases) {
      expect(
        SourceIdentitySchema.safeParse({
          contract_id: loaded.contractId,
          revision: contractSourceRevision(loaded.text),
          index_unit: "unicode-code-points",
        }).success,
      ).toBe(true);
    }
  });

  it("pair every case with one oracle, and every perturbation with an oracle path", () => {
    const oracles = loadOracles();
    expect(oracles.map((oracle) => oracle.case)).toEqual(
      cases.map((loaded) => loaded.spec.id),
    );
    const perturbations = loadPerturbations();
    expect(perturbations).toHaveLength(10);
    for (const perturbation of perturbations) {
      const oracle = oracles.find(
        (candidate) => candidate.case === perturbation.case,
      );
      expect(oracle).toBeDefined();
      expect(applyPatch(oracle!.output, perturbation.patch)).not.toEqual(
        oracle!.output,
      );
    }
  });
});

describe("gold span location", () => {
  const filler = (length: number) => "x".repeat(length);
  // One unbroken line, so sections are cut at exactly CONTRACT_ANALYSIS_LIMIT code points.
  const long = [
    filler(CONTRACT_ANALYSIS_LIMIT - 7),
    "BOUNDARY CLAUSE",
    filler(3000),
    "SECOND CLAUSE",
  ].join("");
  const short =
    "Fees renew yearly. Fees renew yearly. Notice must be in writing.";

  it("rejects missing and repeated spans", () => {
    expect(locateGoldSpan(short, "Late fees apply")).toMatchObject({
      ok: false,
      problem: "missing",
    });
    expect(locateGoldSpan(short, "Fees renew yearly.")).toMatchObject({
      ok: false,
      problem: "repeated",
    });
  });

  it("rejects spans outside their declared section or across a section boundary", () => {
    expect(locateGoldSpan(short, "Notice must be", "section-1")).toMatchObject({
      ok: false,
      problem: "out_of_segment",
    });
    expect(locateGoldSpan(long, "BOUNDARY CLAUSE")).toMatchObject({
      ok: false,
      problem: "out_of_segment",
    });
    expect(locateGoldSpan(long, "SECOND CLAUSE", "section-1")).toMatchObject({
      ok: false,
      problem: "out_of_segment",
    });
  });

  it("locates spans in the section that contains them", () => {
    expect(locateGoldSpan(short, "Notice must be")).toMatchObject({
      ok: true,
      location: "full",
    });
    expect(locateGoldSpan(long, "SECOND CLAUSE")).toMatchObject({
      ok: true,
      location: "section-2",
    });
  });

  it("patches only existing JSON pointer paths", () => {
    expect(
      applyPatch({ a: [{ b: 1 }] }, [{ path: "/a/0/b", value: 2 }]),
    ).toEqual({
      a: [{ b: 2 }],
    });
    expect(() =>
      applyPatch({ a: { b: 1 } }, [{ path: "/a/c", value: 2 }]),
    ).toThrow(/does not exist/);
  });
});

describe("party attribution gold", () => {
  const text =
    "Example Plans LLC and the Subscriber agree. The Subscriber shall pay $10 monthly. Either party may end this plan. Fees apply. Fees apply.";
  const base: EvalCaseInput = {
    id: "attribution-unit",
    title: "Attribution schema unit case",
    provenance: "synthetic/hand-written",
    contract: "contracts/attribution-unit.txt",
    context: [],
    clauses: [],
    fields: {},
    parties: [{ name: "Example Plans LLC" }, { name: "Subscriber" }],
  };
  const withGold = (attributions: unknown[]) =>
    ({ ...base, attributions }) as EvalCaseInput;
  const issues = (attributions: unknown[]) => {
    const parsed = EvalCaseSchema.safeParse(withGold(attributions));
    return parsed.success
      ? []
      : parsed.error.issues.map((issue) => issue.message);
  };

  it("accepts parties, either on an exit right, null, and payees on paid kinds", () => {
    expect(
      issues([
        { kind: "payment", span: "The Subscriber shall pay $10 monthly.", party: "Subscriber", paid_to: null },
        { kind: "exit_right", span: "Either party may end this plan.", party: "either" },
        { kind: "fee", span: "Fees apply.", party: null },
      ]),
    ).toEqual([]);
  });

  it("rejects a party the case does not list, and either on any kind but an exit right", () => {
    expect(
      issues([
        { kind: "obligation", span: "The Subscriber shall pay $10 monthly.", party: "Customer" },
      ]),
    ).toEqual(["Customer is not one of the case's parties"]);
    expect(
      issues([
        { kind: "payment", span: "The Subscriber shall pay $10 monthly.", party: "Subscriber", paid_to: "Provider" },
      ]),
    ).toEqual(["Provider is not one of the case's parties"]);
    expect(
      issues([
        { kind: "obligation", span: "Either party may end this plan.", party: "either" },
      ]),
    ).toEqual(['"either" holds only an exit right, not a obligation']);
    expect(
      issues([
        { kind: "exit_right", span: "Either party may end this plan.", party: "either", paid_to: null },
      ]),
    ).toEqual(["A exit_right has no payee"]);
  });

  it("rejects a span that is not unique or not in the contract", () => {
    expect(() =>
      buildLoadedCase({
        spec: withGold([{ kind: "fee", span: "Fees apply.", party: null }]),
        text,
      }),
    ).toThrow(/attribution 0 \(fee\) repeated/);
    expect(() =>
      buildLoadedCase({
        spec: withGold([{ kind: "fee", span: "Late fees apply.", party: null }]),
        text,
      }),
    ).toThrow(/attribution 0 \(fee\) missing/);
    expect(
      buildLoadedCase({
        spec: withGold([{ kind: "payment", span: "The Subscriber shall pay $10 monthly.", party: "Subscriber" }]),
        text,
      }).attributions,
    ).toMatchObject([{ kind: "payment", location: "full", start: 44 }]);
  });

  it("never lets an oracle excuse a wrong or fabricated party", () => {
    const oracle = (ideal: Record<string, number>) =>
      OracleSchema.safeParse({ case: "x", ideal, output: {} }).success;
    expect(oracle({ "attributions.obligation.unclear": 1 })).toBe(true);
    expect(oracle({ "attributions.obligation.wrong": 1 })).toBe(false);
    expect(oracle({ "attributions.fee.fabricated": 0 })).toBe(false);
    expect(oracle({ "attributions.payment.payee.wrong": 1 })).toBe(false);
  });
});

describe("project difference gold", () => {
  const text = "The Designer provides one round of revisions. Fees apply.";
  const context = [
    { title: "  Client   brief ", documentType: "client_brief", text: "Two rounds of revisions. Two rounds of revisions." },
    { title: "Prior agreement", documentType: "prior_contract", text: "One round only." },
  ];
  const spec = (projectDifferences: unknown[]): EvalCaseInput =>
    ({
      id: "difference-unit",
      title: "Project difference schema unit case",
      provenance: "synthetic/hand-written",
      contract: "contracts/difference-unit.txt",
      context: context.map(({ title, documentType }) => ({
        title,
        document_type: documentType,
        file: "contracts/difference-unit-context.txt",
      })),
      clauses: [],
      fields: {},
      project_differences: projectDifferences,
    }) as EvalCaseInput;

  it("locates the contract span and titles the document as the prompt does", () => {
    expect(
      buildLoadedCase({
        spec: spec([
          { span: "The Designer provides one round of revisions.", context: 2, context_span: "One round only." },
        ]),
        text,
        context,
      }).projectDifferences,
    ).toMatchObject([{ location: "full", start: 0, title: "Prior agreement", context: 2 }]);
  });

  it("rejects a document the case does not have, and a span not found exactly once", () => {
    expect(EvalCaseSchema.safeParse(spec([{ span: "Fees apply.", context: 3, context_span: "x" }])).error?.issues.map((issue) => issue.message)).toEqual([
      "The case has no context document 3",
    ]);
    expect(() =>
      buildLoadedCase({
        spec: spec([{ span: "Fees apply.", context: 1, context_span: "Two rounds of revisions." }]),
        text,
        context,
      }),
    ).toThrow(/project difference 0 context_span must occur exactly once in context document 1/);
    expect(() =>
      buildLoadedCase({
        spec: spec([{ span: "Late fees apply.", context: 2, context_span: "One round only." }]),
        text,
        context,
      }),
    ).toThrow(/project difference 0 missing/);
  });
});

describe("fixture privacy", () => {
  it("keeps contracts, cases, and oracle outputs free of personal data", () => {
    const findings = fixtureFiles().flatMap((file) =>
      findPii(readFixture(file)).map(
        (finding) => `${file}: ${finding.kind} ${finding.match}`,
      ),
    );
    expect(fixtureFiles().length).toBeGreaterThan(20);
    expect(findings).toEqual([]);
  });

  it.each([
    ["email", "Write to alex@acme-legal.com today."],
    ["card", "Card 4111 1111 1111 1111 on file."],
    ["iban", "Pay GB82 WEST 1234 5698 7654 32 monthly."],
    ["ssn", "SSN 123-45-6789."],
    ["phone", "Call (123) 456-7890."],
    ["phone", "Call 555-1212."],
    ["phone", "Call +44 20 7946 0958."],
  ])("flags a %s", (kind, text) => {
    expect(findPii(text).map((finding) => finding.kind)).toContain(kind);
  });

  it("allows reserved example domains, fictional numbers, and invalid checksums", () => {
    expect(
      findPii(
        [
          "billing@example.com ops@mail.example.org desk@corp.test",
          "(303) 555-0117, 303.555.0199, 555-0100",
          "4111 1111 1111 1112, GB00 WEST 1234 5698 7654 32",
          "Dates 2026-07-01 and amounts $18,000.00 are not personal data.",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("clause taxonomy", () => {
  it("defines aliases and a source for every category", () => {
    expect(Object.keys(TAXONOMY).sort()).toEqual([...CLAUSE_CATEGORIES].sort());
    for (const category of CLAUSE_CATEGORIES) {
      expect(TAXONOMY[category].aliases.length).toBeGreaterThan(0);
      expect(TAXONOMY[category].source).not.toBe("");
    }
  });

  it.each([
    ["Automatic renewal", ["auto_renewal"]],
    ["Auto-Renew", ["auto_renewal"]],
    ["Month-to-month continuation", ["auto_renewal"]],
    ["No automatic renewal", []],
    ["Non-renewal notice deadline", ["cancellation_notice"]],
    ["Kill fee on early termination", ["early_termination_fee"]],
    ["No termination fee", []],
    ["Mandatory arbitration and class action waiver", ["arbitration"]],
    ["No liability cap", ["uncapped_liability"]],
    ["Liability cap", ["limitation_of_liability"]],
    ["Annual fee escalator", ["price_increase"]],
    ["Non-solicitation and no-hire restriction", ["non_solicitation"]],
  ])("resolves %j", (label, categories) => {
    expect(resolveCategories(label)).toEqual(categories);
  });
});
