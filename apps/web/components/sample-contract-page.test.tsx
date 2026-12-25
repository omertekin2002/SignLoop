import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Any request the page makes fails the test: it must never reach the API.
const mocks = vi.hoisted(() => ({
  request: vi.fn(() => {
    throw new Error("The sample page made an API request");
  }),
  user: null as { id: string } | null,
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
  useAuth: () => ({ loading: false, user: mocks.user }),
}));

import { SampleContractPage } from "@/components/sample-contract-page";
import {
  SAMPLE_ANALYSIS,
  SAMPLE_CONTRACT_TEXT,
  SAMPLE_EARLIER_CONTRACT_TITLE,
  SAMPLE_PROJECT_DOCUMENT,
} from "@/lib/sample-contract";
import { SAMPLE_COMPARISON } from "@/lib/sample-comparison";
import { projectDifferencesView } from "@/lib/project-differences-view";

const PROVIDER = "Example Studio Ltd";
const CLIENT = "The Client";

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <SampleContractPage comparison={SAMPLE_COMPARISON} />
    </QueryClientProvider>,
  );
}

const region = (name: string | RegExp) => screen.getByRole("region", { name });
/** The page itself: the hidden printed brief under <body> repeats much of its text. */
const page = () => within(screen.getByRole("main"));
const FINDINGS_TOGGLE = "Findings and draft emails: 3 findings, no draft emails";

describe("SampleContractPage", () => {
  beforeEach(() => {
    mocks.request.mockClear();
    mocks.user = null;
  });

  it("shows the fictional agreement's analysis under a banner that cannot be dismissed", () => {
    renderPage();
    const banner = region("This is a fictional sample agreement");
    expect(banner).toHaveTextContent("nothing is saved");
    expect(banner).toHaveTextContent("The analysis and client brief are examples");
    expect(banner).toHaveTextContent("No AI model runs here");
    expect(banner).toHaveTextContent("SignLoop is not legal advice");
    expect(within(banner).queryByRole("button", { name: /dismiss|close/i })).toBeNull();
    // Signed out, the one filled action goes to sign-in, which returns to the dashboard.
    expect(within(banner).getByRole("link", { name: "Upload your own" })).toHaveAttribute(
      "href",
      "/sign-in",
    );

    for (const name of [
      "Overview",
      "Before you sign: what to clarify",
      "Payments and fees",
      "Term, renewal and how it ends",
      "Obligations in the contract",
      "Key dates",
      "Findings and draft emails",
    ])
      expect(region(name)).toBeInTheDocument();
    expect(page().getByText(SAMPLE_ANALYSIS.summary!.what_it_is)).toBeInTheDocument();
    expect(page().getByText("Ways to end it")).toBeInTheDocument();
    expect(region("Overview")).not.toHaveTextContent("LLM:");
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("links a signed-in visitor straight to the dashboard", () => {
    mocks.user = { id: "user-1" };
    renderPage();
    expect(screen.getByRole("link", { name: "Upload your own" })).toHaveAttribute(
      "href",
      "/dashboard",
    );
  });

  it("renders no control that writes, asks or downloads", () => {
    renderPage();
    for (const name of [
      /Record decision/,
      /^Ask /,
      /Re-run/,
      /Delete/,
      /Download/,
      /Print/,
      /Upload revised/,
      /Carry/,
      /Confirm/,
      /Change jurisdiction/,
      /Clear party/,
      /notes?/i,
    ]) {
      expect(screen.queryAllByRole("button", { name })).toEqual([]);
      expect(screen.queryAllByRole("link", { name })).toEqual([]);
    }
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText(/Chats about this contract/)).toBeNull();
    // Compare's only control opens the fixed comparison; there is no draft picker.
    expect(
      screen.queryAllByRole("button", { name: /Compare/ }).map((button) => button.textContent),
    ).toEqual(["Compare with its earlier draft"]);
    expect(screen.queryAllByRole("link", { name: /Compare/ })).toEqual([]);
  });

  it("opens Compare with the fictional earlier draft in local state, read-only, ahead of Overview", async () => {
    const user = userEvent.setup({ delay: null });
    const replaceState = vi.spyOn(window.history, "replaceState");
    const pushState = vi.spyOn(window.history, "pushState");
    renderPage();
    const heading = `Changes since ${SAMPLE_EARLIER_CONTRACT_TITLE}`;
    const toggle = screen.getByRole("button", { name: "Compare with its earlier draft" });
    // An outline action: Upload your own stays the page's one filled one.
    expect(toggle.className.split(/\s+/)).not.toContain("bg-primary");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: heading })).toBeNull();
    const nav = () => within(screen.getByRole("navigation", { name: "Contract sections" }));
    expect(nav().queryByRole("link", { name: "Changes since the earlier draft" })).toBeNull();

    await user.click(toggle);
    const card = region(heading);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls", "compare");
    expect(card).toHaveAttribute("id", "compare");
    expect(within(card).getByRole("heading", { level: 2, name: heading })).toHaveFocus();
    expect(card).toHaveTextContent("The earlier draft is fictional too");
    expect(card).toHaveTextContent("not a line-by-line redline");
    // The fee change, the added finding, the changed question and the payment's party move.
    expect(card).toHaveTextContent("1,500 GBP");
    expect(card).toHaveTextContent("1,200 GBP");
    expect(within(card).getByText("Late payment interest")).toBeInTheDocument();
    expect(card).toHaveTextContent("Can the late-payment interest be reduced?");
    expect(card).toHaveTextContent("Why did the monthly fee rise to 1,500 GBP?");
    expect(within(card).getByText("Who owes, pays or holds this changed")).toBeInTheDocument();
    // Nothing to carry and nowhere to go: no carry control and no contract page link.
    expect(within(card).queryAllByRole("button", { name: /Carry/ })).toEqual([]);
    expect(card.querySelector('a[href^="/contracts/"]')).toBeNull();
    expect(document.body.querySelector('a[href^="/contracts/"]')).toBeNull();

    // The nav lists it first, and the card sits ahead of Overview, as on the contract page.
    const links = nav().getAllByRole("link");
    expect(links[0]).toHaveAccessibleName("Changes since the earlier draft");
    expect(links[0]).toHaveAttribute("href", "#compare");
    expect(links[1]).toHaveAccessibleName("Overview");
    expect(
      card.compareDocumentPosition(region("Overview")) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // The brief stays as it was: no comparison in it.
    const printed = document.body.querySelector<HTMLElement>(":scope > [data-print-brief]")!;
    expect(printed).not.toHaveTextContent("Changes from the earlier draft");
    expect(printed).not.toHaveTextContent(SAMPLE_EARLIER_CONTRACT_TITLE);

    await user.click(within(card).getByRole("button", { name: "Stop comparing" }));
    expect(screen.queryByRole("region", { name: heading })).toBeNull();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveFocus();
    expect(nav().queryByRole("link", { name: "Changes since the earlier draft" })).toBeNull();

    // The toggle closes it too.
    await user.click(toggle);
    expect(region(heading)).toBeInTheDocument();
    await user.click(toggle);
    expect(screen.queryByRole("region", { name: heading })).toBeNull();

    expect(replaceState).not.toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    replaceState.mockRestore();
    pushState.mockRestore();
  });

  it("switches party in local state, with Your side and the You pay wording", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    const switcher = () => screen.getByRole("radiogroup", { name: "Which party are you?" });
    expect(within(switcher()).getByRole("radio", { name: "Not set" })).toBeChecked();
    expect(screen.queryByRole("region", { name: "Your side" })).toBeNull();

    await user.click(within(switcher()).getByRole("radio", { name: PROVIDER }));
    expect(region("Your side")).toBeInTheDocument();
    expect(page().getAllByText("The Client pays you").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Change party" }));
    await user.click(within(switcher()).getByRole("radio", { name: CLIENT }));
    expect(region("Your side")).toBeInTheDocument();
    expect(page().getAllByText(`You pay ${PROVIDER}`).length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Change party" }));
    await user.click(within(switcher()).getByRole("radio", { name: "Not set" }));
    expect(screen.queryByRole("region", { name: "Your side" })).toBeNull();
    expect(page().getAllByText(`Paid by ${CLIENT} to ${PROVIDER}`).length).toBeGreaterThan(0);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("turns the party switch compact once a party is picked, and reopens it in place on Change party", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    const card = () => document.getElementById("your-party")!;
    const description = /Try the sample from either side/;
    expect(card()).not.toHaveAttribute("data-compact");
    expect(page().getByText(description)).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: CLIENT }));
    expect(card()).toHaveAttribute("data-compact");
    expect(within(card()).getByRole("status")).toHaveTextContent(`You are ${CLIENT}.`);
    expect(screen.queryByText(description)).toBeNull();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Which party are you?" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();

    // Change reopens the group on the chosen party; Done keeps it.
    await user.click(screen.getByRole("button", { name: "Change party" }));
    expect(card()).not.toHaveAttribute("data-compact");
    expect(screen.getByRole("radio", { name: CLIENT })).toBeChecked();
    expect(screen.getByRole("radio", { name: CLIENT })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(card()).toHaveAttribute("data-compact");
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();

    // Not set goes back to the full switch, with no Your side.
    await user.click(screen.getByRole("button", { name: "Change party" }));
    await user.click(screen.getByRole("radio", { name: "Not set" }));
    expect(card()).not.toHaveAttribute("data-compact");
    expect(screen.getByRole("radio", { name: "Not set" })).toBeChecked();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Your side" })).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("lets arrow keys browse the parties without closing the switch, and Done close it", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    const card = () => document.getElementById("your-party")!;

    // Tab lands on the checked radio, Not set; an arrow key moves the choice, as in any radio group.
    screen.getByRole("radio", { name: "Not set" }).focus();
    await user.keyboard("{ArrowLeft}");
    const picked = screen.getByRole("radio", { checked: true });
    expect(picked).not.toHaveAccessibleName("Not set");
    expect(picked).toHaveFocus();
    expect(card()).not.toHaveAttribute("data-compact");
    expect(region("Your side")).toBeInTheDocument();

    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("radiogroup", { name: "Which party are you?" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { checked: true })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(card()).toHaveAttribute("data-compact");
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("keeps the sample's Jurisdiction card full: the sample never confirms one", () => {
    renderPage();
    expect(document.getElementById("jurisdiction")).not.toHaveAttribute("data-compact");
    expect(page().getByText(/The sample keeps the analysis's proposal as it is/)).toBeInTheDocument();
  });

  it("opens a finding's and an exit right's quotation in the sample text, with no request", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();

    // Findings and draft emails starts collapsed behind its count.
    await user.click(screen.getByRole("button", { name: FINDINGS_TOGGLE }));
    await user.click(screen.getByRole("button", { name: "View matched quotation for finding 1" }));
    let dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(dialog).toHaveTextContent("fictional sample agreement. Nothing was uploaded.");
    expect(
      await within(dialog).findByText("Quotation matched in the analyzed text. Highlighted below."),
    ).toBeInTheDocument();
    expect(dialog.querySelector("mark")).toHaveTextContent(SAMPLE_ANALYSIS.red_flags![0]!.citation!.quote);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "View matched quotation of exit right 3" }));
    dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(await within(dialog).findByText(/Highlighted below/)).toBeInTheDocument();
    expect(dialog.querySelector("mark")).toHaveTextContent(
      "This agreement may be terminated by written notice if the services are suspended for more than 30 days.",
    );
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "View source text" }));
    dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    const passage = await within(dialog).findByRole("region", { name: "Source passage" });
    expect(passage.textContent).toBe(SAMPLE_CONTRACT_TEXT);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("shows Against your project and Project context used for the fictional client brief, collapsed, with no change caution", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    const difference = projectDifferencesView(SAMPLE_ANALYSIS)!.items[0]!.difference;
    const nav = within(screen.getByRole("navigation", { name: "Contract sections" }));
    const navNames = nav.getAllByRole("link").map((link) => link.textContent);
    // Against your project after Findings, then Project context used, as on the contract page.
    expect(navNames.indexOf("Against your project")).toBeGreaterThan(
      navNames.indexOf("Findings and draft emails"),
    );
    expect(navNames.indexOf("Project context used")).toBe(
      navNames.indexOf("Against your project") + 1,
    );

    const differencesToggle = screen.getByRole("button", { name: "Against your project: 1 difference" });
    const contextToggle = screen.getByRole("button", { name: "Project context used: 1 document" });
    expect(differencesToggle).toHaveAttribute("aria-expanded", "false");
    expect(contextToggle).toHaveAttribute("aria-expanded", "false");
    // A fixed sample: its project never changes, so no caution about its documents.
    expect(screen.queryByText(/Your project's documents changed after this analysis/)).toBeNull();
    expect(screen.queryByText(/deleted from the project since/)).toBeNull();

    await user.click(contextToggle);
    const context = region("Project context used");
    expect(within(context).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringContaining(SAMPLE_PROJECT_DOCUMENT.title),
    ]);

    await user.click(differencesToggle);
    const card = region("Against your project");
    expect(within(card).getByRole("heading", { level: 3, name: difference.topic })).toBeInTheDocument();
    expect(within(card).getByText(difference.contract_says)).toBeInTheDocument();
    expect(within(card).getByText(difference.project_says)).toBeInTheDocument();
    const projectQuote = within(card).getByText(`“${difference.project_citation.quote}”`);
    expect(
      within(card).getByRole("figure", {
        name: `From your project: ${SAMPLE_PROJECT_DOCUMENT.title}`,
      }),
    ).toContainElement(projectQuote);
    expect(within(card).getByText(/it can't show what either document leaves out/)).toBeInTheDocument();
    // Only the contract side opens the source viewer.
    expect(within(projectQuote.closest("figure")!).queryByRole("button")).toBeNull();
    // The card's own toggle, then one View in contract.
    expect(within(card).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "1 difference",
      "View in contract",
    ]);

    await user.click(within(card).getByRole("button", { name: /^View in contract/ }));
    const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
    expect(await within(dialog).findByText(/Highlighted below/)).toBeInTheDocument();
    expect(dialog.querySelector("mark")).toHaveTextContent(difference.contract_citation.quote);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("still opens a quotation where the page has no Web Crypto (a non-secure origin)", async () => {
    vi.stubGlobal("crypto", {});
    try {
      const user = userEvent.setup({ delay: null });
      renderPage();
      await user.click(screen.getByRole("button", { name: FINDINGS_TOGGLE }));
      await user.click(screen.getByRole("button", { name: "View matched quotation for finding 2" }));
      const dialog = await screen.findByRole("dialog", { name: "Extracted contract text" });
      expect(await within(dialog).findByText(/Highlighted below/)).toBeInTheDocument();
      expect(dialog.querySelector("mark")).toHaveTextContent(
        SAMPLE_ANALYSIS.red_flags![1]!.citation!.quote,
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("offers the brief under an outline Export menu, marked as a sample and following the party", async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    const exportButton = screen.getByRole("button", { name: "Export" });
    expect(exportButton.className.split(/\s+/)).not.toContain("bg-primary");
    // Upload your own stays the page's one filled action.
    const filled = Array.from(document.body.querySelectorAll<HTMLElement>("a, button")).filter(
      (element) => element.className.split(/\s+/).includes("bg-primary"),
    );
    expect(filled.map((element) => element.textContent?.trim())).toEqual(["Upload your own"]);

    await user.click(exportButton);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Download brief",
      "Print brief",
    ]);
    await user.keyboard("{Escape}");

    const printed = () => document.body.querySelector<HTMLElement>(":scope > [data-print-brief]")!;
    expect(printed()).toHaveTextContent("Fictional sample. Every name and clause is invented.");
    expect(printed()).toHaveTextContent(
      "Exported from SignLoop's fixed sample analysis. No model ran to produce this brief.",
    );
    expect(printed()).not.toHaveTextContent("Your party");
    expect(printed()).toHaveTextContent("Against your project");
    expect(printed()).toHaveTextContent(`From your project: ${SAMPLE_PROJECT_DOCUMENT.title}`);
    expect(printed()).toHaveTextContent("Project context used");

    await user.click(
      within(screen.getByRole("radiogroup", { name: "Which party are you?" })).getByRole("radio", {
        name: CLIENT,
      }),
    );
    expect(printed()).toHaveTextContent(`Your party: ${CLIENT} (chosen on the sample page)`);
    expect(printed()).not.toHaveTextContent("confirmed by you");
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
