import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The sample page must never reach the API.
const mocks = vi.hoisted(() => ({
  request: vi.fn(() => {
    throw new Error("The sample page made an API request");
  }),
}));
vi.mock("@/lib/api-client", () => ({
  apiClient: {
    get: mocks.request,
    post: mocks.request,
    put: mocks.request,
    patch: mocks.request,
    delete: mocks.request,
  },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ loading: false, user: null }),
}));

import { ContractSectionsNav } from "@/components/contract-sections-nav";
import { SampleContractPage } from "@/components/sample-contract-page";
import {
  CONTRACT_SECTION_IDS,
  contractSectionLinks,
} from "@/lib/contract-sections";
import type { AnalysisResult } from "@/lib/schemas";
import { SAMPLE_ANALYSIS, SAMPLE_CONTRACT_ID } from "@/lib/sample-contract";
import { SAMPLE_COMPARISON } from "@/lib/sample-comparison";

const CLIENT = "The Client";

const sampleAnalysis = (party: string | null, result: Partial<AnalysisResult> = SAMPLE_ANALYSIS) => ({
  contractId: SAMPLE_CONTRACT_ID,
  result,
  party,
  latest: true,
  stale: false,
  extractionWarning: null,
});

const ids = (links: ReturnType<typeof contractSectionLinks>) => links.map((link) => link.id);

/** The sample's analysis without its fictional client brief: as a contract in no project is stored. */
const SAMPLE_WITHOUT_PROJECT: Partial<AnalysisResult> = (() => {
  const result: Record<string, unknown> = { ...SAMPLE_ANALYSIS };
  delete result.project_context;
  delete result.project_differences;
  delete result.project_differences_unverified;
  return result as Partial<AnalysisResult>;
})();

const DECISION_SECTIONS = [
  "before-you-sign",
  "payments-and-fees",
  "term-and-exit",
  "obligations",
  "key-dates",
  "red-flags",
];
/** The sample's fictional client brief: its one difference, then the record of what was read. */
const PROJECT_SECTIONS = ["project-differences", "project-context"];

describe("contractSectionLinks", () => {
  it("gives every section its own id, and keeps red-flags for Before you sign's finding links", () => {
    const all = Object.values(CONTRACT_SECTION_IDS);
    expect(new Set(all).size).toBe(all.length);
    expect(CONTRACT_SECTION_IDS.findings).toBe("red-flags");
  });

  it("lists the sample's sections without Your side while no party is chosen", () => {
    expect(ids(contractSectionLinks({ analysis: sampleAnalysis(null) }))).toEqual([
      "overview",
      "your-party",
      "jurisdiction",
      ...DECISION_SECTIONS,
      ...PROJECT_SECTIONS,
    ]);
  });

  it("adds Your side after the party and Jurisdiction cards once the sample's party is chosen", () => {
    expect(ids(contractSectionLinks({ analysis: sampleAnalysis(CLIENT) }))).toEqual([
      "overview",
      "your-party",
      "jurisdiction",
      "your-side",
      ...DECISION_SECTIONS,
      ...PROJECT_SECTIONS,
    ]);
  });

  it("lists only the cards a contract without an analysis has", () => {
    expect(
      ids(contractSectionLinks({ analysis: null, chats: true, notes: true, history: false })),
    ).toEqual(["your-party", "jurisdiction", "chats", "notes"]);
  });

  it("puts a draft comparison first and the chats, notes and history last for a latest analysis", () => {
    expect(
      ids(
        contractSectionLinks({
          compare: true,
          analysis: sampleAnalysis(CLIENT),
          chats: true,
          notes: true,
          history: true,
        }),
      ),
    ).toEqual([
      "compare",
      "overview",
      "your-party",
      "jurisdiction",
      "your-side",
      ...DECISION_SECTIONS,
      ...PROJECT_SECTIONS,
      "chats",
      "notes",
      "history",
    ]);
  });

  it("leaves Your side out of an earlier analysis", () => {
    const links = contractSectionLinks({
      analysis: { ...sampleAnalysis(CLIENT), latest: false },
      chats: true,
      notes: true,
      history: true,
    });
    expect(ids(links)).not.toContain("your-side");
    expect(ids(links)).not.toContain("compare");
  });

  it("links Regional comparisons, after Findings, only when the analysis has a card of them", () => {
    const withComparisons: Partial<AnalysisResult> = {
      ...SAMPLE_WITHOUT_PROJECT,
      comparisons_withheld: false,
      normal_in_region: [
        {
          topic: "Notice period",
          label: "typical",
          typical_range: "30 days",
          yours: "30 days",
          jurisdiction: "England and Wales",
        },
      ],
    };
    expect(ids(contractSectionLinks({ analysis: sampleAnalysis(null, withComparisons) }))).toEqual([
      "overview",
      "your-party",
      "jurisdiction",
      ...DECISION_SECTIONS,
      "regional-comparisons",
    ]);
    // Withheld comparisons are a note inside the page, not a section.
    expect(ids(contractSectionLinks({ analysis: sampleAnalysis(null) }))).not.toContain(
      "regional-comparisons",
    );
  });

  it("links Project context used, last of the detail groups, only when the analysis read project documents", () => {
    const projectContext = {
      documents: [
        {
          id: "doc-1",
          title: "Client brief",
          documentType: "brief",
          charactersRead: 120,
          charactersTotal: 120,
          truncated: false,
        },
      ],
      notRead: 0,
    };
    const withContext: Partial<AnalysisResult> = {
      ...SAMPLE_WITHOUT_PROJECT,
      comparisons_withheld: false,
      normal_in_region: [
        {
          topic: "Notice period",
          label: "typical",
          typical_range: "30 days",
          yours: "30 days",
          jurisdiction: "England and Wales",
        },
      ],
      project_context: projectContext,
    };
    const links = contractSectionLinks({ analysis: sampleAnalysis(null, withContext), notes: true });
    expect(ids(links)).toEqual([
      "overview",
      "your-party",
      "jurisdiction",
      ...DECISION_SECTIONS,
      "regional-comparisons",
      "project-context",
      "notes",
    ]);
    expect(links.find((link) => link.id === "project-context")?.label).toBe("Project context used");
    // A contract in no project, one in a project with nothing to read, and an analysis from before
    // the record show no card.
    for (const result of [
      SAMPLE_WITHOUT_PROJECT,
      { ...SAMPLE_WITHOUT_PROJECT, project_context: { documents: [], notRead: 0 } },
    ]) {
      expect(ids(contractSectionLinks({ analysis: sampleAnalysis(null, result) }))).not.toContain(
        "project-context",
      );
    }
  });

  it("links Against your project, between Regional comparisons and Project context used, only when the analysis stored differences", () => {
    const projectContext = {
      documents: [
        {
          id: "doc-1",
          title: "Client brief",
          documentType: "brief",
          charactersRead: 120,
          charactersTotal: 120,
          truncated: false,
        },
      ],
      notRead: 0,
    };
    const withComparisons: Partial<AnalysisResult> = {
      ...SAMPLE_WITHOUT_PROJECT,
      comparisons_withheld: false,
      normal_in_region: [
        {
          topic: "Notice period",
          label: "typical",
          typical_range: "30 days",
          yours: "30 days",
          jurisdiction: "England and Wales",
        },
      ],
      project_context: projectContext,
    };
    const before = ids(contractSectionLinks({ analysis: sampleAnalysis(null, withComparisons), notes: true }));
    // An empty list still gets its card: it says no differences were found.
    for (const project_differences of [[], [{ topic: "Leftover proposal" }]]) {
      const links = contractSectionLinks({
        analysis: sampleAnalysis(null, {
          ...withComparisons,
          project_differences,
        } as Partial<AnalysisResult>),
        notes: true,
      });
      expect(ids(links)).toEqual([
        "overview",
        "your-party",
        "jurisdiction",
        ...DECISION_SECTIONS,
        "regional-comparisons",
        "project-differences",
        "project-context",
        "notes",
      ]);
      expect(links.find((link) => link.id === "project-differences")?.label).toBe(
        "Against your project",
      );
    }
    // Without the list (no project, or an analysis stored before it) the links are unchanged.
    expect(before).toEqual([
      "overview",
      "your-party",
      "jurisdiction",
      ...DECISION_SECTIONS,
      "regional-comparisons",
      "project-context",
      "notes",
    ]);
    for (const result of [
      SAMPLE_WITHOUT_PROJECT,
      { ...withComparisons, project_differences: null },
      { ...withComparisons, project_differences_unverified: 2 },
    ]) {
      expect(
        ids(contractSectionLinks({ analysis: sampleAnalysis(null, result as Partial<AnalysisResult>) })),
      ).not.toContain("project-differences");
    }
    expect(
      ids(contractSectionLinks({ analysis: sampleAnalysis(null, SAMPLE_WITHOUT_PROJECT) })),
    ).toEqual(["overview", "your-party", "jurisdiction", ...DECISION_SECTIONS]);
  });
});

describe("ContractSectionsNav", () => {
  beforeEach(() => {
    mocks.request.mockClear();
    // A link clicked in one test must not open a card in the next.
    window.history.replaceState(null, "", "/");
  });

  it("renders nothing without links", () => {
    const { container } = render(<ContractSectionsNav links={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  function renderSample() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <SampleContractPage comparison={SAMPLE_COMPARISON} />
      </QueryClientProvider>,
    );
  }

  const nav = () => screen.getByRole("navigation", { name: "Contract sections" });
  const hrefs = () =>
    within(nav())
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
  // Every element on the page carrying a section id, in document order.
  const SECTION_IDS = new Set<string>(Object.values(CONTRACT_SECTION_IDS));
  const renderedSections = () =>
    Array.from(document.querySelectorAll<HTMLElement>("[id]"))
      .filter((element) => SECTION_IDS.has(element.id))
      .map((element) => `#${element.id}`);

  it("links /sample's rendered sections in page order, each to an element that exists", () => {
    renderSample();
    const targets = hrefs().map((href) => {
      expect(href).toMatch(/^#/);
      const target = document.getElementById(href!.slice(1));
      expect(target, `${href} has no target`).not.toBeNull();
      return target!;
    });
    // The nav sits before the first section, and each target follows the one before it.
    [nav(), ...targets].reduce((previous, target) => {
      expect(
        previous.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING,
        `${target.id} comes after ${previous.id || "the nav"}`,
      ).toBeTruthy();
      return target;
    });
    expect(hrefs()).not.toContain("#your-side");
    expect(hrefs()).toEqual(renderedSections());
    expect(hrefs()).toEqual([
      "#overview",
      "#your-party",
      "#jurisdiction",
      "#before-you-sign",
      "#payments-and-fees",
      "#term-and-exit",
      "#obligations",
      "#key-dates",
      "#red-flags",
      "#project-differences",
      "#project-context",
    ]);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("adds Your side when a party is chosen, and moves focus to the section a link names", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    await user.click(screen.getByRole("radio", { name: CLIENT }));
    expect(hrefs()).toContain("#your-side");
    expect(document.getElementById("your-side")).not.toBeNull();
    // Your side follows the party and Jurisdiction cards, and the nav still matches the page.
    expect(hrefs().slice(0, 5)).toEqual([
      "#overview",
      "#your-party",
      "#jurisdiction",
      "#your-side",
      "#before-you-sign",
    ]);
    expect(hrefs()).toEqual(renderedSections());

    await user.click(within(nav()).getByRole("link", { name: "Key dates" }));
    expect(document.getElementById("key-dates")).toHaveFocus();
    expect(screen.getByRole("region", { name: "Key dates" })).toHaveFocus();
  });

  it("keeps one h1 on /sample, with section cards as h2 and no skipped level", () => {
    renderSample();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    // The page's outline; the printed brief, hidden on screen, is a separate document under <body>.
    const main = screen.getByRole("main");
    expect(within(main).getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const levels = Array.from(
      main.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    ).map((heading) => Number(heading.tagName.slice(1)));
    levels.reduce((previous, level) => {
      expect(level - previous).toBeLessThanOrEqual(1);
      return level;
    });
    for (const name of ["Overview", "Jurisdiction", "Which party are you?", "Key dates"]) {
      expect(within(main).getByRole("heading", { level: 2, name })).toBeInTheDocument();
    }
  });
});
