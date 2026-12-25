import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { ContractDecisionSections } from "@/components/contract-decision-sections";
import { ContractSectionDisclosureProvider } from "@/components/contract-section-disclosure";
import { ContractSectionsNav } from "@/components/contract-sections-nav";
import { contractSectionLinks } from "@/lib/contract-sections";
import { SampleContractPage } from "@/components/sample-contract-page";
import { contractSectionCounts } from "@/lib/contract-section-counts";
import type { AnalysisResult } from "@/lib/schemas";
import { SAMPLE_ANALYSIS } from "@/lib/sample-contract";
import { SAMPLE_COMPARISON } from "@/lib/sample-comparison";

const CLIENT = "The Client";
const PAYMENTS = "Payments and fees";
const TERM = "Term, renewal and how it ends";
const OBLIGATIONS = "Obligations in the contract";
const KEY_DATES = "Key dates";
const FINDINGS = "Findings and draft emails";
const PROJECT_DIFFERENCES = "Against your project";
const PROJECT_CONTEXT = "Project context used";

/** The sample's toggles, named by their card and showing the fixture's counts. */
const TOGGLES: Record<string, string> = {
  [PAYMENTS]: `Hide ${PAYMENTS}`,
  [TERM]: `Hide ${TERM}`,
  [OBLIGATIONS]: `${OBLIGATIONS}: 2 obligations`,
  [KEY_DATES]: `${KEY_DATES}: 1 key date`,
  [FINDINGS]: `${FINDINGS}: 3 findings, no draft emails`,
  // The sample's fictional client brief.
  [PROJECT_DIFFERENCES]: `${PROJECT_DIFFERENCES}: 1 difference`,
  [PROJECT_CONTEXT]: `${PROJECT_CONTEXT}: 1 document`,
};

function renderSample() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <SampleContractPage comparison={SAMPLE_COMPARISON} />
    </QueryClientProvider>,
  );
}

const region = (name: string) => screen.getByRole("region", { name });
/** A card's toggle: the one button whose name starts with its title (or Show/Hide and its title). */
const toggle = (name: string) =>
  within(region(name)).getByRole("button", { name: new RegExp(`^(Show |Hide )?${name}`) });
/** The content a toggle controls. */
const content = (name: string) => {
  const id = toggle(name).getAttribute("aria-controls");
  const element = id ? document.getElementById(id) : null;
  if (!element) throw new Error(`${name}'s toggle controls nothing`);
  return element;
};
const isOpen = (name: string) => toggle(name).getAttribute("aria-expanded") === "true";
const nav = () => screen.getByRole("navigation", { name: "Contract sections" });

const scrollIntoView = vi.fn();

beforeEach(() => {
  mocks.request.mockClear();
  scrollIntoView.mockClear();
  // jsdom lays nothing out, so it has no scrollIntoView.
  Element.prototype.scrollIntoView = scrollIntoView;
  window.history.replaceState(null, "", "/sample");
});

afterEach(() => {
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

describe("collapsible reference cards on /sample", () => {
  it("loads the reference lists collapsed behind their counts, and the commercial terms open", () => {
    renderSample();
    for (const name of [OBLIGATIONS, KEY_DATES, FINDINGS, PROJECT_DIFFERENCES, PROJECT_CONTEXT]) {
      expect(toggle(name)).toHaveAccessibleName(TOGGLES[name]);
      expect(toggle(name).tagName).toBe("BUTTON");
      expect(toggle(name)).toHaveAttribute("aria-expanded", "false");
      expect(content(name)).not.toBeVisible();
      expect(within(region(name)).getByRole("heading", { level: 2, name })).toBeVisible();
    }
    for (const name of [PAYMENTS, TERM]) {
      expect(toggle(name)).toHaveAccessibleName(TOGGLES[name]);
      expect(toggle(name)).toHaveAttribute("aria-expanded", "true");
      expect(content(name)).toBeVisible();
    }
    // The collapsed content stays in the page, so its ids and anchors still resolve.
    expect(document.getElementById("finding-1")).not.toBeNull();
    expect(within(screen.getByRole("main")).getByText(SAMPLE_ANALYSIS.obligations![0]!)).not.toBeVisible();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("never collapses Overview, the party and Jurisdiction cards, Your side or Before you sign", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    await user.click(screen.getByRole("radio", { name: CLIENT }));
    expect(region("Your side")).toBeVisible();
    for (const id of ["overview", "your-party", "jurisdiction", "your-side", "before-you-sign"]) {
      const card = document.getElementById(id)!;
      expect(card).not.toHaveAttribute("data-collapsible-section");
      expect(card).not.toHaveAttribute("data-state");
      // No toggle beside the heading, and nothing of the card's own hidden. (Before you sign's
      // clarification drafts are disclosures of their own, closed until asked for.)
      expect(card.querySelector(":scope > div > div > button[aria-expanded]")).toBeNull();
      expect(card.querySelector(":scope > [hidden]")).toBeNull();
      expect(card.querySelector(":scope > div:last-child")).toBeVisible();
    }
  });

  it("shows counts that match what each card renders once open", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    const counts = contractSectionCounts(SAMPLE_ANALYSIS);
    // Each listed obligation is one item with its own quotation control.
    expect(within(region(OBLIGATIONS)).getAllByRole("listitem")).toHaveLength(counts.obligations);
    expect(
      within(within(region(KEY_DATES)).getByRole("list", { name: KEY_DATES })).getAllByRole(
        "listitem",
      ),
    ).toHaveLength(counts.keyDates);
    expect(region(FINDINGS).querySelectorAll("[id^='finding-']")).toHaveLength(counts.findings);
    expect(within(region(FINDINGS)).getByText("No draft emails were suggested in this analysis.")).toBeVisible();
    expect(counts.draftEmails).toBe(0);
  });

  it("opens and closes one card from its toggle", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    await user.click(toggle(OBLIGATIONS));
    expect(isOpen(OBLIGATIONS)).toBe(true);
    expect(content(OBLIGATIONS)).toBeVisible();
    expect(within(screen.getByRole("main")).getByText(SAMPLE_ANALYSIS.obligations![0]!)).toBeVisible();
    // The count stays the button's label; only its state changes.
    expect(toggle(OBLIGATIONS)).toHaveAccessibleName(TOGGLES[OBLIGATIONS]);
    expect(toggle(OBLIGATIONS)).toHaveFocus();
    await user.click(toggle(OBLIGATIONS));
    expect(content(OBLIGATIONS)).not.toBeVisible();

    await user.click(toggle(PAYMENTS));
    expect(isOpen(PAYMENTS)).toBe(false);
    expect(toggle(PAYMENTS)).toHaveAccessibleName(`Show ${PAYMENTS}`);
    expect(content(PAYMENTS)).not.toBeVisible();
    // The card's heading and region stay.
    expect(within(region(PAYMENTS)).getByRole("heading", { level: 2, name: PAYMENTS })).toBeVisible();
  });

  it("opens a collapsed card from its nav link and moves focus to it", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    await user.click(within(nav()).getByRole("link", { name: "Obligations" }));
    expect(isOpen(OBLIGATIONS)).toBe(true);
    expect(content(OBLIGATIONS)).toBeVisible();
    expect(region(OBLIGATIONS)).toHaveFocus();

    // A link to a card that is already open leaves it open.
    await user.click(within(nav()).getByRole("link", { name: PAYMENTS }));
    expect(isOpen(PAYMENTS)).toBe(true);
    expect(region(PAYMENTS)).toHaveFocus();
  });

  it("opens Findings and draft emails from a finding's link in Before you sign, focusing that finding", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    const link = within(region("Before you sign: what to clarify"))
      .getAllByRole("link")
      .find((element) => element.getAttribute("href") === "#finding-2")!;
    await user.click(link);
    expect(isOpen(FINDINGS)).toBe(true);
    const finding = document.getElementById("finding-2")!;
    expect(finding).toBeVisible();
    expect(finding).toHaveFocus();
  });

  it("opens every card with Expand all, and closes them all with Collapse all", async () => {
    const user = userEvent.setup({ delay: null });
    renderSample();
    const all = [PAYMENTS, TERM, OBLIGATIONS, KEY_DATES, FINDINGS, PROJECT_DIFFERENCES, PROJECT_CONTEXT];
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    for (const name of all) expect(isOpen(name)).toBe(true);
    expect(screen.queryByRole("button", { name: "Expand all" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    for (const name of all) expect(isOpen(name)).toBe(false);

    // Once every card is open by hand, the button offers Collapse all.
    for (const name of all) await user.click(toggle(name));
    expect(screen.getByRole("button", { name: "Collapse all" })).toBeInTheDocument();
    await user.click(toggle(TERM));
    expect(screen.getByRole("button", { name: "Expand all" })).toBeInTheDocument();
  });

  it("keeps the page's one filled action: Expand all is a ghost button", () => {
    renderSample();
    const expand = screen.getByRole("button", { name: "Expand all" });
    expect(expand.className).not.toContain("bg-primary");
    expect(
      Array.from(document.querySelectorAll("a, button")).filter((element) =>
        element.className.includes("bg-primary "),
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["#obligations", OBLIGATIONS, "obligations"],
    ["#key-dates", KEY_DATES, "key-dates"],
    ["#finding-1", FINDINGS, "finding-1"],
    ["#project-differences", PROJECT_DIFFERENCES, "project-differences"],
  ])("opens the card holding the fragment the page loads with (%s)", (hash, name, id) => {
    window.history.replaceState(null, "", `/sample${hash}`);
    renderSample();
    expect(isOpen(name)).toBe(true);
    const target = document.getElementById(id)!;
    expect(target).toBeVisible();
    expect(target).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(target);
    // Nothing else opened.
    for (const other of [OBLIGATIONS, KEY_DATES, FINDINGS, PROJECT_DIFFERENCES, PROJECT_CONTEXT].filter(
      (card) => card !== name,
    ))
      expect(isOpen(other)).toBe(false);
  });

  it("leaves the cards as they are for a fragment naming an open section", () => {
    window.history.replaceState(null, "", "/sample#before-you-sign");
    renderSample();
    expect(isOpen(OBLIGATIONS)).toBe(false);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("opens the card a later hashchange names", () => {
    renderSample();
    act(() => {
      window.history.replaceState(null, "", "/sample#finding-3");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(isOpen(FINDINGS)).toBe(true);
    expect(document.getElementById("finding-3")).toHaveFocus();
  });
});

describe("ContractDecisionSections without a disclosure provider", () => {
  it("renders every card open, with no toggle", () => {
    render(
      <ContractDecisionSections
        contractId="11111111-2222-4333-8444-555555555555"
        result={SAMPLE_ANALYSIS}
        extractionWarning={null}
        riskBadge="MEDIUM"
        analyzedOn="Jan 2, 10:00"
        model={null}
        stale={false}
        partyCard={null}
        jurisdictionCard={null}
      />,
    );
    expect(screen.queryByRole("button", { expanded: false })).toBeNull();
    expect(document.querySelector("[aria-expanded]")).toBeNull();
    for (const element of screen.getAllByText(SAMPLE_ANALYSIS.obligations![0]!))
      expect(element).toBeVisible();
  });
});

describe("Regional comparisons card", () => {
  const comparison = {
    topic: "Notice period",
    jurisdiction: "England and Wales",
    typical_range: "30–90 days",
    yours: "60 days",
    label: "typical",
  } as AnalysisResult["normal_in_region"][number];

  function renderWith(result: Partial<AnalysisResult>) {
    return render(
      <ContractSectionDisclosureProvider>
        <ContractDecisionSections
          contractId="11111111-2222-4333-8444-555555555555"
          result={result}
          extractionWarning={null}
          riskBadge="MEDIUM"
          analyzedOn="Jan 2, 10:00"
          model={null}
          stale={false}
          partyCard={null}
          jurisdictionCard={null}
        />
      </ContractSectionDisclosureProvider>,
    );
  }

  it("loads collapsed with its count, keeping its description on screen", async () => {
    const user = userEvent.setup({ delay: null });
    renderWith({ comparisons_withheld: false, normal_in_region: [comparison, comparison] });
    const card = region("Regional comparisons");
    const button = within(card).getByRole("button", {
      name: "Regional comparisons: 2 comparisons",
    });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(within(card).getByText(/Compared with typical practice/)).toBeVisible();
    expect(within(card).getAllByText("Notice period", { exact: false })[0]).not.toBeVisible();
    await user.click(button);
    expect(within(card).getAllByRole("heading", { level: 3 })).toHaveLength(2);
  });

  it("keeps the unconfirmed warning on screen while collapsed", () => {
    renderWith({ normal_in_region: [comparison] });
    const card = region("Regional comparisons");
    expect(within(card).getByRole("button", { name: "Regional comparisons: 1 comparison" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(within(card).getByText(/Generated without a confirmed jurisdiction/)).toBeVisible();
  });

  it("never collapses the withheld note", () => {
    renderWith({ comparisons_withheld: true, normal_in_region: [] });
    expect(screen.getByRole("note")).toBeVisible();
    expect(screen.getByRole("note").querySelector("button")).toBeNull();
  });
});

describe("Against your project card", () => {
  const AGAINST = "Against your project";
  const result = {
    ...SAMPLE_ANALYSIS,
    project_differences: [
      {
        topic: "Monthly fee",
        contract_says: "The contract sets a monthly fee.",
        project_says: "The client brief budgets less.",
        contract_citation: null,
        project_citation: { document_id: "brief-id", title: "Client brief", quote: "A lower budget." },
      },
      {
        topic: "Delivery",
        contract_says: "The contract sets delivery for June.",
        project_says: "The proposal promises May.",
        contract_citation: {
          contract_id: "11111111-2222-4333-8444-555555555555",
          revision: `sha256:${"a".repeat(64)}`,
          index_unit: "unicode-code-points",
          status: "verified",
          quote: "Delivery is due in June.",
          start: 0,
          end: 24,
        },
        project_citation: { document_id: "proposal-id", title: "Proposal", quote: "Delivery in May." },
      },
    ],
  } as Partial<AnalysisResult>;

  function renderWithNav() {
    const links = contractSectionLinks({
      analysis: {
        contractId: "11111111-2222-4333-8444-555555555555",
        result,
        party: null,
        latest: true,
        stale: false,
        extractionWarning: null,
      },
    });
    return render(
      <ContractSectionDisclosureProvider>
        <ContractSectionsNav links={links} />
        <ContractDecisionSections
          contractId="11111111-2222-4333-8444-555555555555"
          result={result}
          extractionWarning={null}
          riskBadge="MEDIUM"
          analyzedOn="Jan 2, 10:00"
          model={null}
          stale={false}
          partyCard={null}
          jurisdictionCard={null}
        />
      </ContractSectionDisclosureProvider>,
    );
  }

  it("loads collapsed behind the count of well-formed differences", () => {
    renderWithNav();
    // The first entry has no contract citation, so it is skipped and not counted.
    expect(toggle(AGAINST)).toHaveAccessibleName(`${AGAINST}: 1 difference`);
    expect(isOpen(AGAINST)).toBe(false);
    expect(content(AGAINST)).not.toBeVisible();
  });

  it("opens from its nav link and moves focus to it", async () => {
    const user = userEvent.setup({ delay: null });
    renderWithNav();
    await user.click(within(nav()).getByRole("link", { name: AGAINST }));
    expect(isOpen(AGAINST)).toBe(true);
    expect(content(AGAINST)).toBeVisible();
    expect(region(AGAINST)).toHaveFocus();
  });

  it("opens from a #project-differences fragment on load", () => {
    window.history.replaceState(null, "", "/contracts/1#project-differences");
    renderWithNav();
    expect(isOpen(AGAINST)).toBe(true);
    expect(region(AGAINST)).toHaveFocus();
    expect(isOpen(OBLIGATIONS)).toBe(false);
  });

  it("opens with Expand all, and closes with Collapse all", async () => {
    const user = userEvent.setup({ delay: null });
    renderWithNav();
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(isOpen(AGAINST)).toBe(true);
    expect(within(region(AGAINST)).getByText("Delivery")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(isOpen(AGAINST)).toBe(false);
  });
});
