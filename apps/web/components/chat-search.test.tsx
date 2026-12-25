import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import {
  ChatMatchExcerpt,
  ChatSearchField,
  ChatSearchResults,
  useWorkspaceSearch,
  type SearchableChatThread,
} from "@/components/contract-search";
import { invalidateAfterWrite } from "@/lib/invalidate-after-write";
import { refreshWorkspaceList } from "@/lib/use-workspace-list";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@/lib/api-client", () => ({ apiClient: { get: mocks.get } }));

type Page = {
  data: SearchableChatThread[];
  total: number;
  limit: number;
  offset: number;
};

function page(
  data: SearchableChatThread[],
  total = data.length,
  offset = 0,
): { data: Page } {
  return { data: { data, total, limit: 50, offset } };
}

function requestUrl(call: unknown[]) {
  return new URL(String(call[0]), "https://app.test");
}

// Mirrors the sidebar: the field, search results while a term is active, the saved list otherwise.
function Harness({ onSelect = () => {} }: { onSelect?: (id: string) => void }) {
  const search = useWorkspaceSearch();
  return (
    <>
      <ChatSearchField
        value={search.input}
        onChange={search.setInput}
        onClear={search.clear}
      />
      {search.search ? (
        <ChatSearchResults<SearchableChatThread>
          search={search.search}
          enabled
          onClear={search.clear}
          renderThreads={(threads) =>
            threads.map((thread) => (
              <button
                key={thread.id}
                type="button"
                onClick={() => onSelect(thread.id)}
              >
                {thread.title}
                <ChatMatchExcerpt match={thread.match} search={search.search} />
              </button>
            ))
          }
          renderLoadError={(retry) => (
            <button type="button" onClick={retry}>
              Couldn&apos;t search chats. Retry
            </button>
          )}
        />
      ) : (
        <p>All chats</p>
      )}
    </>
  );
}

function renderWithClient(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  return client;
}

// A block body: a function returned from beforeEach would run as teardown.
beforeEach(() => {
  mocks.get.mockReset();
});

describe("chat search", () => {
  it("searches saved chats after typing pauses, with a count", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(
      page([
        { id: "a", title: "Lease renewal questions" },
        { id: "b", title: "Office lease review" },
      ]),
    );
    renderWithClient(<Harness />);

    const field = screen.getByRole("searchbox", { name: "Search chats" });
    expect(field).toHaveAttribute(
      "placeholder",
      "Search titles and messages",
    );
    // The field caps its value in code points itself; a native maxLength counts UTF-16 code units.
    expect(field).not.toHaveAttribute("maxLength");
    await user.type(field, "  lease ");
    expect(screen.getByText("All chats")).toBeInTheDocument();

    expect(
      await screen.findByRole("button", { name: "Lease renewal questions" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Office lease review" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 chats match “lease”",
    );
    // One request for the settled, trimmed term against the chat threads list.
    expect(mocks.get).toHaveBeenCalledOnce();
    const url = requestUrl(mocks.get.mock.calls[0]!);
    expect(url.pathname).toBe("/chat/threads");
    expect(url.searchParams.get("q")).toBe("lease");
    expect(
      screen.queryByRole("button", { name: "Load more" }),
    ).not.toBeInTheDocument();
  });

  it("shows a searching state while the first page loads", async () => {
    const user = userEvent.setup({ delay: null });
    let finish!: (value: { data: Page }) => void;
    mocks.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "lease",
    );

    // The searching state renders as the results mount, but the request starts in an effect
    // after that render: wait for it too, or there is no request to answer yet.
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Searching chats…");
      expect(mocks.get).toHaveBeenCalledOnce();
    });
    finish(page([{ id: "a", title: "Lease" }]));
    expect(
      await screen.findByRole("button", { name: "Lease" }),
    ).toBeInTheDocument();
  });

  it("says when exactly one chat matches, and opens it when selected", async () => {
    const user = userEvent.setup({ delay: null });
    const onSelect = vi.fn();
    mocks.get.mockResolvedValue(page([{ id: "a", title: "Vendor terms" }]));
    renderWithClient(<Harness onSelect={onSelect} />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "vendor",
    );

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "1 chat matches “vendor”",
      ),
    );
    await user.click(screen.getByRole("button", { name: "Vendor terms" }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("shows a distinct no-match state whose Clear search restores the list", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderWithClient(<Harness />);

    const field = screen.getByRole("searchbox", { name: "Search chats" });
    await user.type(field, "zebra");

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "No chats match “zebra”",
      ),
    );
    expect(
      screen.getByText(
        "Search looks at chat titles and, for 3 or more characters, your messages and the answers in each chat. Try a different word or phrase.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("No chats yet")).not.toBeInTheDocument();

    const clearButtons = screen.getAllByRole("button", {
      name: "Clear search",
    });
    // The field's own clear button and the no-match state's.
    expect(clearButtons).toHaveLength(2);
    await user.click(clearButtons[clearButtons.length - 1]!);

    expect(screen.getByText("All chats")).toBeInTheDocument();
    expect(field).toHaveValue("");
  });

  it("clears from the field with Escape", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([]));
    renderWithClient(<Harness />);

    const field = screen.getByRole("searchbox", { name: "Search chats" });
    await user.type(field, "zebra");
    await screen.findByText("No chats match “zebra”");
    await user.keyboard("{Escape}");

    expect(field).toHaveValue("");
    expect(screen.getByText("All chats")).toBeInTheDocument();
  });

  it("shows the load-error state with a retry instead of an empty result", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockRejectedValueOnce(new Error("offline"));
    renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "vendor",
    );

    const retry = await screen.findByRole("button", {
      name: "Couldn't search chats. Retry",
    });
    expect(screen.queryByText(/No chats match/)).not.toBeInTheDocument();
    expect(screen.queryByText("No chats yet")).not.toBeInTheDocument();

    mocks.get.mockResolvedValueOnce(page([{ id: "a", title: "Vendors" }]));
    await user.click(retry);
    expect(
      await screen.findByRole("button", { name: "Vendors" }),
    ).toBeInTheDocument();
  });

  it("pages through more than 50 results with Load more", async () => {
    const user = userEvent.setup({ delay: null });
    const rows = Array.from({ length: 55 }, (_, index) => ({
      id: `t${index}`,
      title: `Deal ${index}`,
    }));
    mocks.get.mockImplementation(async (url: string) => {
      const offset = Number(requestUrl([url]).searchParams.get("offset"));
      return page(rows.slice(offset, offset + 50), rows.length, offset);
    });
    renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "deal",
    );
    expect(
      await screen.findByRole("button", { name: "Deal 49" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Deal 50")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "55 chats match “deal”",
    );

    await user.click(screen.getByRole("button", { name: "Load more" }));

    expect(
      await screen.findByRole("button", { name: "Deal 54" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Load more" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      mocks.get.mock.calls.map((call) =>
        requestUrl(call).searchParams.get("q"),
      ),
    ).toEqual(["deal", "deal"]);
    expect(
      mocks.get.mock.calls.map((call) =>
        requestUrl(call).searchParams.get("offset"),
      ),
    ).toEqual(["0", "50"]);
  });

  it("refreshes an open search when a new or retitled chat refreshes the list", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(page([{ id: "a", title: "Lease draft" }]));
    const client = renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "lease",
    );
    await screen.findByRole("button", { name: "Lease draft" });

    // The chat panel refreshes the unfiltered list after creating a chat or finishing a turn.
    mocks.get.mockImplementation(async (url: string) =>
      requestUrl([url]).searchParams.get("q")
        ? page([
            { id: "b", title: "Lease renewal" },
            { id: "a", title: "Lease draft" },
          ])
        : page([{ id: "b", title: "Lease renewal" }]),
    );
    await refreshWorkspaceList(client, "chat-threads", "/chat/threads");

    expect(
      await screen.findByRole("button", { name: "Lease renewal" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 chats match “lease”",
    );
  });

  it("restarts a search that is still loading when the list refreshes, without an empty state in between", async () => {
    const user = userEvent.setup({ delay: null });
    // The first search request is sent before the new chat exists and is answered late, without it.
    let answerEarlierSearch!: (value: { data: Page }) => void;
    let searches = 0;
    mocks.get.mockImplementation(async (url: string) => {
      if (!requestUrl([url]).searchParams.get("q"))
        return page([{ id: "b", title: "Lease renewal" }]);
      searches += 1;
      if (searches > 1)
        return page([
          { id: "b", title: "Lease renewal" },
          { id: "a", title: "Lease draft" },
        ]);
      return new Promise((resolve) => {
        answerEarlierSearch = resolve;
      });
    });
    const client = renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "lease",
    );
    expect(await screen.findByText("Searching chats…")).toBeInTheDocument();
    // The request starts in an effect after the searching state renders; wait until it is sent.
    await waitFor(() => expect(searches).toBe(1));

    const rendered: string[] = [];
    const recorder = new MutationObserver(() => {
      rendered.push(document.body.textContent ?? "");
    });
    recorder.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const refresh = refreshWorkspaceList(
      client,
      "chat-threads",
      "/chat/threads",
    );
    answerEarlierSearch(page([{ id: "a", title: "Lease draft" }]));
    await refresh;

    expect(
      await screen.findByRole("button", { name: "Lease renewal" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 chats match “lease”",
    );
    recorder.disconnect();
    expect(rendered.join("\n")).not.toContain("No chats match");
  });

  it("drops a deleted chat from an open search when the list is invalidated", async () => {
    const user = userEvent.setup({ delay: null });
    mocks.get.mockResolvedValue(
      page([
        { id: "a", title: "Lease draft" },
        { id: "b", title: "Lease renewal" },
      ]),
    );
    const client = renderWithClient(<Harness />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "lease",
    );
    await screen.findByRole("button", { name: "Lease draft" });

    mocks.get.mockResolvedValue(page([{ id: "b", title: "Lease renewal" }]));
    // Deleting a chat invalidates the ["chat-threads"] prefix.
    await invalidateAfterWrite(client, ["chat-threads"]);

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Lease draft" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "1 chat matches “lease”",
    );
    expect(client.getQueryData(["chat-threads", { q: "lease" }])).toBeDefined();
  });

  it("labels a chat matched in the owner's message or in the answer, with the search highlighted", async () => {
    const user = userEvent.setup({ delay: null });
    const onSelect = vi.fn();
    mocks.get.mockResolvedValue(
      page([
        {
          id: "asked",
          title: "Office lease",
          match: {
            in: "message",
            role: "user",
            snippet: "…can they raise the FEE mid-term?",
          },
        },
        {
          id: "answered",
          title: "Supplier terms",
          match: {
            in: "message",
            role: "assistant",
            snippet: "The fee rises **only** once a year, and the fee is capped…",
          },
        },
        { id: "titled", title: "Fee schedule", match: { in: "title" } },
      ]),
    );
    renderWithClient(<Harness onSelect={onSelect} />);

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "fee",
    );

    const asked = await screen.findByRole("button", { name: /^Office lease/ });
    expect(asked).toHaveTextContent("Matched in your message");
    expect(asked).not.toHaveTextContent("Matched in the answer");
    expect(
      [...asked.querySelectorAll("mark")].map((mark) => mark.textContent),
    ).toEqual(["FEE"]);
    expect(asked).toHaveTextContent("…can they raise the FEE mid-term?");

    const answered = screen.getByRole("button", { name: /^Supplier terms/ });
    expect(answered).toHaveTextContent("Matched in the answer");
    expect(
      [...answered.querySelectorAll("mark")].map((mark) => mark.textContent),
    ).toEqual(["fee", "fee"]);
    // An answer's excerpt is plain text: Markdown in it is shown as written, never rendered.
    expect(answered).toHaveTextContent(
      "The fee rises **only** once a year, and the fee is capped…",
    );
    expect(answered.querySelector("strong")).toBeNull();

    // The owner's words sit in a filled panel; the answer's in an unfilled hairline panel, never a
    // dashed outline, which DESIGN.md keeps for file drop zones.
    const askedExcerpt = within(asked)
      .getByText("Matched in your message")
      .closest(".rounded-md");
    const answerExcerpt = within(answered)
      .getByText("Matched in the answer")
      .closest(".rounded-md");
    expect(askedExcerpt).toHaveClass("border", "bg-secondary/40");
    expect(askedExcerpt).not.toHaveClass("border-dashed");
    expect(answerExcerpt).toHaveClass("border");
    expect(answerExcerpt).not.toHaveClass("border-dashed");
    expect(answerExcerpt).not.toHaveClass("bg-secondary/40");

    // A title match shows nothing extra.
    const titled = screen.getByRole("button", { name: "Fee schedule" });
    expect(titled).toHaveTextContent(/^Fee schedule$/);
    expect(titled.querySelector("mark")).toBeNull();

    // Selecting a matched chat opens it as from the list.
    await user.click(answered);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("answered");
  });

  it("shows no excerpt outside a search or for a title match", () => {
    const { container: unsearched } = render(
      <ChatMatchExcerpt match={undefined} search="fee" />,
    );
    expect(unsearched).toBeEmptyDOMElement();
    const { container: titled } = render(
      <ChatMatchExcerpt match={{ in: "title" }} search="fee" />,
    );
    expect(titled).toBeEmptyDOMElement();
  });
});
