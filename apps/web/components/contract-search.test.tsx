import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ContractSearchField,
  ContractSearchResults,
  ContractMatchExcerpt,
  ContractTextMatch,
  analysisMatchLabel,
  ownWordsMatchLabel,
  useContractSearch,
  type SearchableContract,
} from "@/components/contract-search";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/api-client", () => ({ apiClient: { get: mocks.get } }));

type Page = {
  data: SearchableContract[];
  total: number;
  limit: number;
  offset: number;
};

function page(
  data: SearchableContract[],
  total = data.length,
  offset = 0,
): { data: Page } {
  return { data: { data, total, limit: 50, offset } };
}

function urlParams(call: unknown[]) {
  return new URL(String(call[0]), "https://app.test").searchParams;
}

// Mirrors the dashboard: the field above, search results while a term is active, the list otherwise.
function Harness() {
  const search = useContractSearch();
  return (
    <>
      <ContractSearchField
        value={search.input}
        onChange={search.setInput}
        onClear={search.clear}
      />
      {search.search ? (
        <ContractSearchResults<SearchableContract>
          search={search.search}
          enabled
          onClear={search.clear}
          renderContracts={(contracts) => (
            <ul>
              {contracts.map((contract) => (
                <li key={contract.id}>
                  {contract.title}
                  {contract.projectTitle ? ` (${contract.projectTitle})` : ""}
                </li>
              ))}
            </ul>
          )}
          renderLoadError={(retry) => (
            <div role="alert">
              Couldn&apos;t load contracts
              <button type="button" onClick={retry}>
                Try again
              </button>
            </div>
          )}
        />
      ) : (
        <p>Standalone list</p>
      )}
    </>
  );
}

function renderHarness() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => mocks.get.mockReset());

describe("contract title search", () => {
  it("searches after typing pauses and names the project of each result", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(
      page([
        {
          id: "a",
          title: "Warehouse lease",
          projectId: "p",
          projectTitle: "Property",
        },
        { id: "b", title: "Office lease", projectId: null, projectTitle: null },
      ]),
    );
    renderHarness();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    await user.type(field, "  lease ");
    expect(screen.getByText("Standalone list")).toBeInTheDocument();

    expect(
      await screen.findByText("Warehouse lease (Property)"),
    ).toBeInTheDocument();
    expect(screen.getByText("Office lease")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 contracts match “lease”",
    );
    // One request for the settled, trimmed term rather than one per keystroke.
    expect(mocks.get).toHaveBeenCalledOnce();
    expect(urlParams(mocks.get.mock.calls[0]!).get("q")).toBe("lease");
    expect(
      screen.queryByRole("button", { name: "Load more" }),
    ).not.toBeInTheDocument();
  });

  it("accepts a search of 200 emoji, the longest the API takes, and cuts a longer one", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderHarness();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    // The API counts code points. An emoji is one, but two of the UTF-16 code units that a native
    // maxLength counts, so that attribute would stop this search at 100 emoji.
    const longest = "😀".repeat(200);
    await user.click(field);
    await user.paste(longest);
    expect(field).toHaveValue(longest);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledOnce());
    expect(urlParams(mocks.get.mock.calls[0]!).get("q")).toBe(longest);

    await user.paste("😀 and more");
    expect(field).toHaveValue(longest);
  });

  it("keeps all of a 200-character search pasted after a space, which the API accepts once trimmed", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderHarness();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    const longest = `${"lease ".repeat(33)}ab`;
    expect(longest).toHaveLength(200);
    await user.click(field);
    await user.paste(` ${longest}`);
    expect(field).toHaveValue(` ${longest}`);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledOnce());
    expect(urlParams(mocks.get.mock.calls[0]!).get("q")).toBe(longest);

    await user.paste("c");
    expect(field).toHaveValue(` ${longest}`);
  });

  it("shows a distinct no-match state whose Clear search restores the list", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderHarness();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    await user.type(field, "zebra");

    expect(
      await screen.findByRole("heading", {
        name: "No contracts match “zebra”",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("No contracts found")).not.toBeInTheDocument();
    expect(
      screen.getByText(
        /Search looks at contract titles and, for 3 or more characters,\s+contract text, the findings and\s+questions of each contract's\s+latest analysis/,
      ),
    ).toBeInTheDocument();

    const clearButtons = screen.getAllByRole("button", {
      name: "Clear search",
    });
    await user.click(clearButtons[clearButtons.length - 1]!);

    expect(screen.getByText("Standalone list")).toBeInTheDocument();
    expect(field).toHaveValue("");
    expect(
      screen.queryByRole("heading", { name: /No contracts match/ }),
    ).not.toBeInTheDocument();
  });

  it("clears from the field with Escape", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderHarness();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    await user.type(field, "zebra");
    await screen.findByRole("heading", { name: "No contracts match “zebra”" });
    await user.keyboard("{Escape}");

    expect(field).toHaveValue("");
    expect(screen.getByText("Standalone list")).toBeInTheDocument();
  });

  it("shows the load-error state with a retry instead of an empty result", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockRejectedValueOnce(new Error("offline"));
    renderHarness();

    await user.type(
      screen.getByRole("searchbox", { name: "Search contracts" }),
      "lease",
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load contracts");
    expect(
      screen.queryByRole("heading", { name: /No contracts match/ }),
    ).not.toBeInTheDocument();

    mocks.get.mockResolvedValueOnce(page([{ id: "a", title: "Office lease" }]));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Office lease")).toBeInTheDocument();
  });

  it("pages through more than 50 results with Load more", async () => {
    const user = userEvent.setup({ delay: null });
    const rows = Array.from({ length: 55 }, (_, index) => ({
      id: `c${index}`,
      title: `Lease ${index}`,
    }));
    mocks.get.mockImplementation(async (url: string) => {
      const offset = Number(urlParams([url]).get("offset"));
      return page(rows.slice(offset, offset + 50), rows.length, offset);
    });
    renderHarness();

    await user.type(
      screen.getByRole("searchbox", { name: "Search contracts" }),
      "lease",
    );
    expect(await screen.findByText("Lease 49")).toBeInTheDocument();
    expect(screen.queryByText("Lease 50")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "55 contracts match “lease”",
    );

    await user.click(screen.getByRole("button", { name: "Load more" }));

    expect(await screen.findByText("Lease 54")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Load more" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      mocks.get.mock.calls.map((call) => urlParams(call).get("offset")),
    ).toEqual(["0", "50"]);
    expect(
      mocks.get.mock.calls.every(
        (call) => urlParams(call).get("q") === "lease",
      ),
    ).toBe(true);
  });
});

describe("ContractTextMatch", () => {
  it("labels the excerpt and highlights every match of the search in it", () => {
    render(
      <ContractTextMatch
        snippet="…pay within 30 days of the invoice; late invoices accrue…"
        search="INVOICE"
      />,
    );

    expect(screen.getByText("Matched in contract text")).toBeInTheDocument();
    const marks = document.querySelectorAll("mark");
    expect([...marks].map((mark) => mark.textContent)).toEqual(["invoice", "invoice"]);
    expect(marks[0]!.parentElement).toHaveTextContent(
      "…pay within 30 days of the invoice; late invoices accrue…",
    );
  });

  it("highlights a search that spans collapsed whitespace and takes its symbols literally", () => {
    render(<ContractTextMatch snippet="…a fee of 5% (net_30) is due…" search="5%  (net_30)" />);

    expect([...document.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "5% (net_30)",
    ]);
  });
});

describe("ContractMatchExcerpt", () => {
  it("labels a decision match with its state and a notes match with its field, apart from contract text", () => {
    expect(ownWordsMatchLabel({ in: "decision", snippet: "", state: "open" })).toBe(
      "Matched in your decision · Still open",
    );
    expect(ownWordsMatchLabel({ in: "decision", snippet: "", state: "resolved" })).toBe(
      "Matched in your decision · Resolved",
    );
    expect(ownWordsMatchLabel({ in: "decision", snippet: "", state: "accepted" })).toBe(
      "Matched in your decision · Accepted",
    );
    expect(ownWordsMatchLabel({ in: "notes", snippet: "", field: "acceptance_reasons" })).toBe(
      "Matched in your notes · Why I'd accept",
    );
    expect(ownWordsMatchLabel({ in: "notes", snippet: "", field: "open_questions" })).toBe(
      "Matched in your notes · Open questions",
    );
  });

  it("highlights the search in the owner's words, set apart from the contract text label", () => {
    const { container } = render(
      <ContractMatchExcerpt
        match={{ in: "decision", snippet: "I accepted the LATE FEE; a late fee is capped.", state: "accepted" }}
        search="late fee"
      />,
    );

    expect(screen.getByText("Matched in your decision · Accepted")).toBeInTheDocument();
    expect(screen.queryByText("Matched in contract text")).not.toBeInTheDocument();
    expect([...container.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "LATE FEE",
      "late fee",
    ]);
    // Styled like the notes card, so it reads as the owner's writing rather than the contract.
    expect(container.firstElementChild).toHaveClass("bg-secondary/40");
  });

  it("shows a notes match's excerpt as text, never as markup", () => {
    const { container } = render(
      <ContractMatchExcerpt
        match={{ in: "notes", snippet: "<b>Ask</b> about parking", field: "open_questions" }}
        search="parking"
      />,
    );

    expect(screen.getByText("Matched in your notes · Open questions")).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    expect(container).toHaveTextContent("<b>Ask</b> about parking");
    expect(container.querySelector("mark")).toHaveTextContent("parking");
  });

  it("labels a finding or a question as the analysis's words, apart from the owner's and the contract's", () => {
    expect(analysisMatchLabel({ in: "finding", snippet: "" })).toBe("Matched in the analysis · Finding");
    expect(analysisMatchLabel({ in: "question", snippet: "" })).toBe(
      "Matched in the analysis · Question to ask",
    );

    const { container, rerender } = render(
      <ContractMatchExcerpt
        match={{ in: "finding", snippet: "…an Auto-renewal trap: the term renews unless…" }}
        search="auto-renewal"
      />,
    );
    expect(screen.getByText("Matched in the analysis · Finding")).toBeInTheDocument();
    expect(screen.queryByText("Matched in contract text")).not.toBeInTheDocument();
    expect(screen.queryByText(/Matched in your/)).not.toBeInTheDocument();
    expect([...container.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "Auto-renewal",
    ]);
    // An unfilled hairline panel: neither the notes card's filled panel nor the contract text's
    // bare excerpt, and never a dashed outline, which DESIGN.md keeps for file drop zones.
    expect(container.firstElementChild).toHaveClass("border");
    expect(container.firstElementChild).not.toHaveClass("border-dashed");
    expect(container.firstElementChild).not.toHaveClass("bg-secondary/40");

    rerender(
      <ContractMatchExcerpt
        match={{ in: "question", snippet: "Who owns the <b>IP</b> clause's output?" }}
        search="ip clause"
      />,
    );
    expect(screen.getByText("Matched in the analysis · Question to ask")).toBeInTheDocument();
    expect(container.querySelector("b")).toBeNull();
    expect(container).toHaveTextContent("Who owns the <b>IP</b> clause's output?");
    expect(container.firstElementChild).toHaveClass("border");
    expect(container.firstElementChild).not.toHaveClass("border-dashed");
  });

  it("shows the contract text excerpt for a text match, and nothing for a title match or no search", () => {
    const { container, rerender } = render(
      <ContractMatchExcerpt match={{ in: "text", snippet: "…a 60-day notice…" }} search="notice" />,
    );
    expect(screen.getByText("Matched in contract text")).toBeInTheDocument();

    rerender(<ContractMatchExcerpt match={{ in: "title" }} search="notice" />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ContractMatchExcerpt match={undefined} search="" />);
    expect(container).toBeEmptyDOMElement();
  });
});
