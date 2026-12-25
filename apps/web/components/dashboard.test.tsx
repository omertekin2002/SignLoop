import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import Dashboard, { DashboardFromUrl } from "@/components/dashboard";
import { NavigatedInAppProvider } from "@/components/providers";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  delete: vi.fn(),
  push: vi.fn(),
  uploadContract: vi.fn(),
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
  chatPanel: vi.fn(),
  auth: { user: { id: "user" } as { id: string } | null, loading: false },
  searchParams: new URLSearchParams(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  apiClient: { get: mocks.get, delete: mocks.delete },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({
    user: mocks.auth.loading ? null : mocks.auth.user,
    loading: mocks.auth.loading,
    signOut: vi.fn(),
  }),
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ push: mocks.push }),
  useSearchParams: () => mocks.searchParams,
}));
vi.mock("@/lib/upload-contract", () => ({ uploadContract: mocks.uploadContract }));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
// The project dialog needs the app router; only its trigger is rendered here.
vi.mock("@/components/new-project-dialog", () => ({
  NewProjectDialog: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
// The chat itself is not under test, and its runtime needs a browser; its props are recorded.
vi.mock("@/components/chat-panel", () => ({
  ChatPanel: (props: Record<string, unknown>) => {
    mocks.chatPanel(props);
    return null;
  },
}));

type Row = { id: string; title: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function page(rows: Row[]) {
  return {
    data: {
      data: rows.map((row) => ({
        ...row,
        status: "ANALYZED",
        createdAt: "2026-01-05T10:00:00.000Z",
        updatedAt: "2026-01-05T10:00:00.000Z",
        messageCount: 2,
      })),
      total: rows.length,
      limit: 50,
      offset: 0,
    },
  };
}

const draft = { id: "a", title: "Lease draft" };
const renewal = { id: "b", title: "Lease renewal" };

/**
 * Serves one workspace list and its title search. The first search is held open, as a request
 * sent before a deletion finished and answered after it; later searches see the deletion.
 */
function serveList(listPath: string) {
  const earlierSearch = deferred<ReturnType<typeof page>>();
  const searches: string[] = [];
  let deleted = false;
  mocks.get.mockImplementation(async (url: string) => {
    const { pathname, searchParams } = new URL(url, "https://app.test");
    if (pathname === "/settings")
      return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
    if (pathname !== listPath) return page([]);
    if (!searchParams.get("q")) return page(deleted ? [renewal] : [draft, renewal]);
    searches.push(url);
    return searches.length === 1 ? earlierSearch.promise : page([renewal]);
  });
  const deletion = deferred<{ data: null }>();
  mocks.delete.mockImplementation(() => deletion.promise);
  return {
    searches,
    finishDeletion() {
      deleted = true;
      deletion.resolve({ data: null });
    },
    answerEarlierSearch: () => earlierSearch.resolve(page([draft, renewal])),
  };
}

async function openDashboard(
  client = new QueryClient({
    // The app's freshness window: an answer stored as fresh is not requested again for a minute.
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  }),
) {
  const user = userEvent.setup({ delay: null });
  render(
    <QueryClientProvider client={client}>
      <Dashboard />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Open sidebar" }));
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mocks.auth.user = { id: "user" };
  mocks.auth.loading = false;
  mocks.searchParams = new URLSearchParams();
  // The dashboard remembers its tab and open chat per browser tab; each test starts afresh.
  window.sessionStorage.clear();
});

it("opens an uploaded contract directly from the chat header", async () => {
  mocks.get.mockImplementation(async (url: string) => {
    if (url === "/uploads")
      return { data: { directUpload: null, maxFileSizeBytes: 4 * 1024 * 1024 } };
    if (url === "/settings")
      return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
    return page([]);
  });
  mocks.uploadContract.mockResolvedValue({ contractId: "new-contract" });
  const user = userEvent.setup({ delay: null });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Dashboard />
    </QueryClientProvider>,
  );

  const nav = within(screen.getByRole("navigation", { name: "Workspace" }));
  await user.click(nav.getByRole("button", { name: "Contracts" }));
  expect(await screen.findByRole("heading", { name: "No contracts found" })).toBeVisible();
  await user.click(nav.getByRole("button", { name: "Chat" }));
  await user.click(screen.getByRole("button", { name: "Upload contract" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Upload Contract" }));
  await dialog.findByText(/up to 4 MB/);
  const file = new File(["Fictional lease"], "Lease.txt", { type: "text/plain" });
  await user.upload(dialog.getByLabelText("Contract File"), file);
  expect(mocks.push).not.toHaveBeenCalled();
  await user.click(dialog.getByRole("button", { name: "Upload Contract" }));
  await waitFor(() => expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/contracts/new-contract"));
  expect(mocks.uploadContract).toHaveBeenCalledWith(expect.objectContaining({ title: "Lease", file }));
});

it("moves focus to the opened view when a pick closes the phone sidebar", async () => {
  mocks.get.mockImplementation(async (url: string) =>
    url === "/settings"
      ? { data: { primaryModel: "model", availablePrimaryModels: ["model"] } }
      : page([]),
  );
  const width = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
  try {
    const user = await openDashboard();
    await user.click(screen.getByRole("button", { name: "Contracts" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "Contracts" })).toHaveFocus(),
    );
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  }
});

describe("deleting from the dashboard", () => {
  it("searches chats again when a search sent before a deletion is still unanswered", async () => {
    const list = serveList("/chat/threads");
    const user = await openDashboard();

    await screen.findByText("Lease draft");
    await user.click(screen.getAllByRole("button", { name: "Delete chat" })[0]!);
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete Chat",
      }),
    );
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith("/chat/threads/a");

    // The confirmation has closed and the deletion is still running: the sidebar can be searched.
    await user.type(
      await screen.findByRole("searchbox", { name: "Search chats" }),
      "lease",
    );
    expect(await screen.findByText("Searching chats…")).toBeInTheDocument();
    await waitFor(() => expect(list.searches).toHaveLength(1));

    const rendered: string[] = [];
    const recorder = new MutationObserver(() => {
      rendered.push(document.body.textContent ?? "");
    });
    recorder.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    list.finishDeletion();
    await waitFor(() => expect(list.searches).toHaveLength(2));
    list.answerEarlierSearch();

    expect(await screen.findByText("1 chat matches “lease”")).toBeInTheDocument();
    recorder.disconnect();
    // Restarting the search must not flash its empty state in between.
    expect(rendered.join("\n")).not.toContain("No chats match");
    expect(screen.getByText("Lease renewal")).toBeInTheDocument();
    expect(screen.queryByText("Lease draft")).not.toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("searches contracts again when a search sent before a deletion is still unanswered", async () => {
    const list = serveList("/contracts");
    const user = await openDashboard();
    await user.click(screen.getByRole("button", { name: "Contracts" }));

    await user.click(
      await screen.findByRole("button", { name: "Delete Lease draft" }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete Contract",
      }),
    );
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith("/contracts/a");

    await user.type(
      await screen.findByRole("searchbox", { name: "Search contracts" }),
      "lease",
    );
    await waitFor(() => expect(list.searches).toHaveLength(1));

    list.finishDeletion();
    await waitFor(() => expect(list.searches).toHaveLength(2));
    list.answerEarlierSearch();

    expect(
      await screen.findByText("1 contract matches “lease”"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete Lease draft" }),
    ).not.toBeInTheDocument();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("invalidates other cached contract details when deleting a contract so revision links refresh", async () => {
    const list = serveList("/contracts");
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    client.setQueryData(["contract", "a"], { title: "Lease draft" });
    client.setQueryData(["contract", "b"], {
      title: "Lease renewal",
      revisionOf: { id: "a", title: "Lease draft" },
    });

    const user = await openDashboard(client);
    await user.click(screen.getByRole("button", { name: "Contracts" }));
    await user.click(
      await screen.findByRole("button", { name: "Delete Lease draft" }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete Contract",
      }),
    );

    list.finishDeletion();
    await waitFor(() =>
      expect(client.getQueryState(["contract", "b"])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["contract", "a"])).toBeUndefined();
  });
});

describe("filtering contracts on the dashboard", () => {
  const filed = { id: "c", title: "Warehouse lease", projectId: "p", projectTitle: "Property" };

  /** Serves the standalone list unfiltered; `answer` decides every filtered or searched request. */
  function serveContracts(answer: (params: URLSearchParams) => Promise<unknown> | unknown) {
    const filtered: URLSearchParams[] = [];
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname !== "/contracts") return page([]);
      if (!["q", "status", "added", "decisions"].some((name) => searchParams.has(name)))
        return page([draft, renewal]);
      filtered.push(searchParams);
      return answer(searchParams);
    });
    return filtered;
  }

  async function openContracts() {
    const user = await openDashboard();
    await user.click(screen.getByRole("button", { name: "Contracts" }));
    await screen.findByRole("button", { name: "Delete Lease draft" });
    return user;
  }

  it("switches layouts without losing a filtered contract or fetching it again", async () => {
    const requests = serveContracts(() => page([filed]));
    const user = await openContracts();
    const grid = screen.getByRole("button", { name: "Grid view" });
    const list = screen.getByRole("button", { name: "List view" });
    const status = screen.getByRole("combobox", { name: "Status" });
    expect(grid).toHaveAttribute("aria-pressed", "true");
    await user.selectOptions(status, "analyzed");
    const link = await screen.findByRole("link", { name: /Warehouse lease/ });
    await user.click(list);
    expect(list).toHaveAttribute("aria-pressed", "true");
    expect(grid).toHaveAttribute("aria-pressed", "false");
    expect(status).toHaveValue("analyzed");
    expect(link).toHaveAttribute("href", "/contracts/c");
    expect(within(link).getByText("Property")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete Warehouse lease" })).toBeEnabled();
    await user.click(grid);
    expect(grid).toHaveAttribute("aria-pressed", "true");
    expect(link).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });

  it("shows the active filter count while the phone controls are collapsed", async () => {
    serveContracts(() => page([filed]));
    const user = await openContracts();
    const toggle = screen.getByRole("button", { name: "Filters" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "analyzed");
    await user.selectOptions(screen.getByRole("combobox", { name: "Added" }), "30d");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAccessibleName("Filters (2)");
    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(toggle).toHaveAccessibleName("Filters");
  });

  it("filters by status and added date, combines them with a search, and clears back to the standalone list", async () => {
    const filtered = serveContracts(() => page([filed]));
    const user = await openContracts();

    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "analyzed");
    expect(
      await screen.findByText("1 contract matches the filters: analyzed"),
    ).toBeInTheDocument();
    // A filter spans every contract, so results can come from projects.
    expect(screen.getByText("Warehouse lease")).toBeInTheDocument();
    expect(screen.getByText("Property")).toBeInTheDocument();
    // The open sidebar still lists standalone contracts; the main grid no longer does.
    expect(screen.queryByRole("button", { name: "Delete Lease draft" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
    expect(Object.fromEntries(filtered.at(-1)!)).toEqual({
      standalone: "true",
      status: "analyzed",
      limit: "50",
      offset: "0",
    });

    await user.selectOptions(screen.getByRole("combobox", { name: "Added" }), "30d");
    expect(
      await screen.findByText(
        "1 contract matches the filters: analyzed, added in the last 30 days",
      ),
    ).toBeInTheDocument();

    await user.type(screen.getByRole("searchbox", { name: "Search contracts" }), "lease");
    expect(
      await screen.findByText(
        "1 contract matches “lease” and the filters: analyzed, added in the last 30 days",
      ),
    ).toBeInTheDocument();
    expect(Object.fromEntries(filtered.at(-1)!)).toMatchObject({
      q: "lease",
      status: "analyzed",
      added: "30d",
    });

    // Clearing the filters keeps the search; clearing the search then restores the standalone list.
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Added" })).toHaveValue("");
    expect(await screen.findByText("1 contract matches “lease”")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(await screen.findByRole("button", { name: "Delete Lease draft" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete Lease renewal" })).toBeInTheDocument();
    expect(screen.queryByText("Warehouse lease")).not.toBeInTheDocument();
  });

  it("says no contract matches the filters, distinct from an empty workspace, and clears from there", async () => {
    serveContracts(() => page([]));
    const user = await openContracts();

    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "draft");
    await user.selectOptions(screen.getByRole("combobox", { name: "Added" }), "7d");
    expect(
      await screen.findByRole("heading", {
        name: "No contracts match the filters: not analyzed yet, added in the last 7 days",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("No contracts found")).not.toBeInTheDocument();

    const clear = screen.getAllByRole("button", { name: "Clear filters" });
    // One beside the controls, one in the empty state.
    expect(clear).toHaveLength(2);
    await user.click(clear.at(-1)!);
    expect(await screen.findByRole("button", { name: "Delete Lease draft" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Added" })).toHaveValue("");
  });

  it("filters to contracts with still-open decisions, combines it with the others, and clears it", async () => {
    const filtered = serveContracts((params) =>
      page(params.get("status") === "draft" ? [] : [filed]),
    );
    const user = await openContracts();

    const decisions = screen.getByRole("combobox", { name: "Decisions" });
    expect(decisions).toHaveValue("");
    expect(
      within(decisions).getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Any decisions", "Still-open decisions"]);
    await user.selectOptions(decisions, "open");
    expect(
      await screen.findByText("1 contract matches the filters: with still-open decisions"),
    ).toBeInTheDocument();
    expect(screen.getByText("Warehouse lease")).toBeInTheDocument();
    expect(Object.fromEntries(filtered.at(-1)!)).toEqual({
      standalone: "true",
      decisions: "open",
      limit: "50",
      offset: "0",
    });

    // Combined with another filter: the no-match state names both and explains the rule.
    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "draft");
    expect(
      await screen.findByRole("heading", {
        name: "No contracts match the filters: not analyzed yet, with still-open decisions",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Still-open decisions count only on a contract's latest analysis\./),
    ).toBeInTheDocument();
    expect(Object.fromEntries(filtered.at(-1)!)).toMatchObject({
      status: "draft",
      decisions: "open",
    });

    await user.click(screen.getAllByRole("button", { name: "Clear filters" }).at(-1)!);
    expect(await screen.findByRole("button", { name: "Delete Lease draft" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Decisions" })).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Status" })).toHaveValue("");
  });

  it("shows where a search matched: an excerpt with the term highlighted for text, nothing extra for titles", async () => {
    const textHit = {
      id: "t",
      title: "Supplier agreement",
      match: { in: "text", snippet: "…either party may end it on a 60-day Notice period, and the notice…" },
    };
    const titleHit = { id: "h", title: "Notice of renewal", match: { in: "title" } };
    const filtered = serveContracts(() => page([textHit, titleHit]));
    const user = await openContracts();

    const field = screen.getByRole("searchbox", { name: "Search contracts" });
    expect(field).toHaveAttribute("placeholder", "Search titles, text, analyses, notes and decisions");
    await user.type(field, "notice");
    expect(await screen.findByText("2 contracts match “notice”")).toBeInTheDocument();
    expect(filtered.at(-1)!.get("q")).toBe("notice");

    const textCard = screen.getByText("Supplier agreement").closest("a")!;
    expect(within(textCard).getByText("Matched in contract text")).toBeInTheDocument();
    const marks = textCard.querySelectorAll("mark");
    expect([...marks].map((mark) => mark.textContent)).toEqual(["Notice", "notice"]);
    expect(marks[0]!.parentElement).toHaveTextContent(
      "…either party may end it on a 60-day Notice period, and the notice…",
    );

    const titleCard = screen.getByText("Notice of renewal").closest("a")!;
    expect(within(titleCard).queryByText("Matched in contract text")).not.toBeInTheDocument();
    expect(titleCard.querySelector("mark")).toBeNull();
    expect(screen.getAllByText("Matched in contract text")).toHaveLength(1);

    // Clearing the search restores the standalone list, whose cards carry no match.
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(await screen.findByRole("button", { name: "Delete Lease draft" })).toBeInTheDocument();
    expect(screen.queryByText("Matched in contract text")).not.toBeInTheDocument();
  });

  it("shows a match in the owner's decisions or notes under a label saying whose words matched", async () => {
    const decisionHit = {
      id: "d",
      title: "Flat lease",
      match: { in: "decision", snippet: "I accepted the late fee because it is capped.", state: "accepted" },
    };
    const notesHit = {
      id: "n",
      title: "Gym membership",
      match: { in: "notes", snippet: "…can I pause the late fee while travelling?…", field: "open_questions" },
    };
    serveContracts(() => page([decisionHit, notesHit]));
    const user = await openContracts();

    await user.type(screen.getByRole("searchbox", { name: "Search contracts" }), "late fee");
    expect(await screen.findByText("2 contracts match “late fee”")).toBeInTheDocument();

    const decisionCard = screen.getByText("Flat lease").closest("a")!;
    expect(within(decisionCard).getByText("Matched in your decision · Accepted")).toBeInTheDocument();
    expect(decisionCard.querySelector("mark")).toHaveTextContent("late fee");
    const notesCard = screen.getByText("Gym membership").closest("a")!;
    expect(within(notesCard).getByText("Matched in your notes · Open questions")).toBeInTheDocument();
    expect(notesCard.querySelector("mark")).toHaveTextContent("late fee");
    expect(screen.queryByText("Matched in contract text")).not.toBeInTheDocument();
  });

  it("shows a match in the latest analysis under its own label, apart from the owner's words and contract text", async () => {
    const findingHit = {
      id: "f",
      title: "Software licence",
      match: { in: "finding", snippet: "…an auto-renewal trap: the licence renews each year unless…" },
    };
    const questionHit = {
      id: "q",
      title: "Hosting agreement",
      match: { in: "question", snippet: "Can the auto-renewal be switched off?" },
    };
    serveContracts(() => page([findingHit, questionHit]));
    const user = await openContracts();

    await user.type(screen.getByRole("searchbox", { name: "Search contracts" }), "auto-renewal");
    expect(await screen.findByText("2 contracts match “auto-renewal”")).toBeInTheDocument();

    const findingCard = screen.getByText("Software licence").closest("a")!;
    expect(within(findingCard).getByText("Matched in the analysis · Finding")).toBeInTheDocument();
    expect(findingCard.querySelector("mark")).toHaveTextContent("auto-renewal");
    const questionCard = screen.getByText("Hosting agreement").closest("a")!;
    expect(within(questionCard).getByText("Matched in the analysis · Question to ask")).toBeInTheDocument();
    expect(questionCard.querySelector("mark")).toHaveTextContent("auto-renewal");
    expect(screen.queryByText("Matched in contract text")).not.toBeInTheDocument();
    expect(screen.queryByText(/Matched in your/)).not.toBeInTheDocument();
  });

  it("shows the load-error state, not an empty result, when a filtered load fails", async () => {
    let fail = true;
    const filtered = serveContracts(() => {
      if (fail) throw new Error("network");
      return page([filed]);
    });
    const user = await openContracts();

    await user.selectOptions(screen.getByRole("combobox", { name: "Added" }), "365d");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load contracts");
    expect(screen.queryByText(/No contracts match/)).not.toBeInTheDocument();

    fail = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByText("1 contract matches the filters: added in the last 12 months"),
    ).toBeInTheDocument();
    expect(filtered.every((params) => params.get("added") === "365d")).toBe(true);
  });
});

describe("opening a chat about a contract", () => {
  const contractId = "33333333-3333-4333-8333-333333333333";

  /** The latest props of the saved chat panel (the temporary one is always rendered too). */
  const savedPanel = () =>
    mocks.chatPanel.mock.calls
      .map(([props]) => props as Record<string, unknown>)
      .filter((props) => !props.temporary)
      .at(-1);

  function serveContract(answer: () => Promise<unknown>) {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname === `/contracts/${contractId}`) return answer();
      // An existing thread must not be opened in place of the new chat.
      if (pathname === "/chat/threads") return page([draft]);
      return page([]);
    });
  }

  function renderFocused() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Dashboard focusContractId={contractId} />
      </QueryClientProvider>,
    );
  }

  it("starts a new saved chat about the contract, with the title read from the user's own contract", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    serveContract(async () => ({ data: { title: "Office lease" } }));
    renderFocused();

    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" }),
    );
    expect(savedPanel()?.selectedThreadId).toBeNull();
    // Without an item to ask about, the panel builds the plain "About" draft itself.
    expect(savedPanel()?.focusDraft).toBeUndefined();
    expect(mocks.get).toHaveBeenCalledWith(`/contracts/${contractId}`, expect.anything());
    // The id is dropped from the address once read, so a reload does not start another draft.
    expect(replaceState).toHaveBeenCalledWith(null, "", "/dashboard");
    // The thread list loaded, and still the new chat stays selected.
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything()),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(savedPanel()?.selectedThreadId).toBeNull();
    replaceState.mockRestore();
  });

  it("marks the contract unavailable when it is missing or another user's", async () => {
    serveContract(async () => {
      throw Object.assign(new Error("Not found"), {
        isAxiosError: true,
        response: { status: 404, data: { error: "Contract not found" } },
      });
    });
    renderFocused();

    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: null }),
    );
  });

  it("marks the focused contract unavailable immediately when a refetch returns 404 after deletion", async () => {
    let deleted = false;
    serveContract(async () => {
      if (deleted) {
        throw Object.assign(new Error("Not found"), {
          isAxiosError: true,
          response: { status: 404, data: { error: "Contract not found" } },
        });
      }
      return { data: { title: "Office lease" } };
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    render(
      <QueryClientProvider client={client}>
        <Dashboard focusContractId={contractId} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" }),
    );
    deleted = true;
    await client.invalidateQueries({ queryKey: ["contract", contractId] });
    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: null }),
    );
  });

  it("marks the focused contract unavailable without refetching it when deleted from the sidebar", async () => {
    const detailGets: string[] = [];
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname === `/contracts/${contractId}`) {
        detailGets.push(pathname);
        return { data: { title: "Office lease" } };
      }
      if (pathname === "/contracts") {
        return page([{ id: contractId, title: "Office lease" }]);
      }
      return page([]);
    });
    mocks.delete.mockResolvedValue({ data: { deleted: true } });

    const user = userEvent.setup({ delay: null });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    render(
      <QueryClientProvider client={client}>
        <Dashboard focusContractId={contractId} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" }),
    );
    expect(detailGets).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Open sidebar" }));
    await user.click(screen.getByRole("button", { name: "Contracts" }));
    await user.click(
      await screen.findByRole("button", { name: "Delete Office lease" }),
    );
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete Contract",
      }),
    );

    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: null }),
    );
    expect(mocks.delete).toHaveBeenCalledExactlyOnceWith(`/contracts/${contractId}`);
    expect(detailGets).toHaveLength(1);
  });

  it("drops the focus when the user starts another new chat", async () => {
    serveContract(async () => ({ data: { title: "Office lease" } }));
    renderFocused();
    await waitFor(() => expect(savedPanel()?.focusContract).toMatchObject({ contractId }));

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Open sidebar" }));
    await user.click(screen.getByRole("button", { name: "New chat" }));

    await waitFor(() => expect(savedPanel()?.focusContract).toBeNull());
  });
});

describe("opening a saved chat from a contract page", () => {
  const threadId = "55555555-5555-4555-8555-555555555555";
  const contractId = "33333333-3333-4333-8333-333333333333";

  const savedPanel = () =>
    mocks.chatPanel.mock.calls
      .map(([props]) => props as Record<string, unknown>)
      .filter((props) => !props.temporary)
      .at(-1);

  it("selects the named thread, not the newest one, and clears the URL", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      // The named thread is not on the sidebar's first page; it must stay selected anyway.
      if (pathname === "/chat/threads") return page([draft, renewal]);
      return page([]);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        {/* A thread wins over a contract in the same URL. */}
        <Dashboard focusThreadId={threadId} focusContractId={contractId} />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(savedPanel()?.selectedThreadId).toBe(threadId));
    expect(savedPanel()?.focusContract).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", "/dashboard");
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything()),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(savedPanel()?.selectedThreadId).toBe(threadId);
    // No new chat about the contract was started, so its detail was never read.
    expect(mocks.get).not.toHaveBeenCalledWith(`/contracts/${contractId}`, expect.anything());
    replaceState.mockRestore();
  });
});

describe("asking about one Before you sign item", () => {
  const contractId = "33333333-3333-4333-8333-333333333333";
  const latestId = "44444444-4444-4444-8444-444444444444";
  const olderId = "55555555-5555-4555-8555-555555555555";
  const PREFIX = "About “Office lease”: ";

  const result = (findingType: string) => ({
    summary: {
      payments: { amount: null, frequency: null, fees: [] },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: null, renewal_period: null },
      cancellation: { notice_period_days: null, notice_period_text: null, penalties: [] },
    },
    red_flags: [{ type: findingType, severity: 8, explanation: "", where: null, confidence: 80 }],
    next_actions: { questions_to_ask: ["Can I cancel early?"], email_templates: [] },
  });

  const savedPanel = () =>
    mocks.chatPanel.mock.calls
      .map(([props]) => props as Record<string, unknown>)
      .filter((props) => !props.temporary)
      .at(-1);

  function serve(older: () => Promise<unknown> = async () => ({ data: { id: olderId, resultJson: result("Late fee") } })) {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname === `/contracts/${contractId}`)
        return {
          data: {
            title: "Office lease",
            // The detail carries only the latest analysis's result.
            analyses: [
              { id: latestId, resultJson: result("Auto-renewal trap") },
              { id: olderId, resultJson: null },
            ],
          },
        };
      if (pathname === `/contracts/${contractId}/analysis/${olderId}`) return older();
      if (pathname.startsWith(`/contracts/${contractId}/analysis/`))
        throw Object.assign(new Error("Not found"), {
          isAxiosError: true,
          response: { status: 404, data: { error: "Analysis not found" } },
        });
      return page([]);
    });
  }

  function renderAsk(analysisId: string, itemKey: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Dashboard
          focusContractId={contractId}
          focusAsk={{ analysisId, itemKey: itemKey as never }}
        />
      </QueryClientProvider>,
    );
  }

  it("drafts the question from the named analysis's stored item, and clears the URL", async () => {
    const replaceState = vi.spyOn(window.history, "replaceState");
    serve();
    renderAsk(latestId, "finding-1");

    await waitFor(() =>
      expect(savedPanel()?.focusDraft).toBe(
        `${PREFIX}Explain the finding “Auto-renewal trap”: which clause it relies on, and what I should clarify before signing. Quote the clause, or say none was found.`,
      ),
    );
    expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" });
    expect(replaceState).toHaveBeenCalledWith(null, "", "/dashboard");
    // The latest analysis's result came with the detail; nothing else was read.
    expect(mocks.get).not.toHaveBeenCalledWith(
      expect.stringContaining("/analysis/"),
      expect.anything(),
    );
    replaceState.mockRestore();
  });

  it("reads an older analysis on its own before drafting, and waits meanwhile", async () => {
    let answer!: (value: unknown) => void;
    serve(() => new Promise((resolve) => (answer = resolve)));
    renderAsk(olderId, "question-1");

    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(
        `/contracts/${contractId}/analysis/${olderId}`,
        expect.anything(),
      ),
    );
    expect(savedPanel()?.focusDraft).toBeNull();
    answer({ data: { id: olderId, resultJson: result("Late fee") } });
    await waitFor(() =>
      expect(savedPanel()?.focusDraft).toBe(
        `${PREFIX}Can I cancel early? Answer from the contract and quote the clause you rely on.`,
      ),
    );
  });

  it("falls back to the plain draft for an unknown analysis or a key that names no item", async () => {
    serve();
    renderAsk("66666666-6666-4666-8666-666666666666", "finding-1");
    await waitFor(() => expect(savedPanel()?.focusDraft).toBe(PREFIX));
  });

  it("falls back to the plain draft when the key no longer resolves (after a re-analysis)", async () => {
    serve();
    renderAsk(latestId, "finding-2");
    await waitFor(() => expect(savedPanel()?.focusDraft).toBe(PREFIX));
  });

  it("falls back to the plain draft for a contract with no analysis", async () => {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname === `/contracts/${contractId}`)
        return { data: { title: "Office lease", analyses: [] } };
      if (pathname.startsWith(`/contracts/${contractId}/analysis/`))
        throw Object.assign(new Error("Not found"), {
          isAxiosError: true,
          response: { status: 404, data: { error: "Analysis not found" } },
        });
      return page([]);
    });
    renderAsk(latestId, "question-1");
    await waitFor(() => expect(savedPanel()?.focusDraft).toBe(PREFIX));
  });

  it("drops the item's draft with the focus when the user starts another new chat", async () => {
    serve();
    renderAsk(latestId, "question-1");
    await waitFor(() => expect(typeof savedPanel()?.focusDraft).toBe("string"));

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Open sidebar" }));
    await user.click(screen.getByRole("button", { name: "New chat" }));

    await waitFor(() => expect(savedPanel()?.focusContract).toBeNull());
    expect(savedPanel()?.focusDraft).toBeUndefined();
  });
});

describe("the way into the sample contract", () => {
  function serveEmpty() {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      return page([]);
    });
  }

  /** The state's container: the element holding its heading. */
  const stateOf = (heading: HTMLElement) => heading.parentElement!;
  const filledButtons = (container: HTMLElement) =>
    Array.from(container.querySelectorAll<HTMLElement>(".bg-primary"));

  it("links to /sample from the empty dashboard, beside a New Contract that stays the only filled button", async () => {
    serveEmpty();
    const user = await openDashboard();
    await user.click(screen.getByRole("button", { name: "Contracts" }));

    const state = stateOf(await screen.findByRole("heading", { name: "No contracts found" }));
    expect(
      within(state).getByRole("link", { name: "See a sample contract first" }),
    ).toHaveAttribute("href", "/sample");
    expect(state).toHaveTextContent(
      "Upload a contract to analyze it, or create a project for context-aware reviews.",
    );
    expect(state).not.toHaveTextContent("instantly");
    expect(state).toHaveTextContent("fictional agreement");
    expect(filledButtons(state).map((button) => button.textContent)).toEqual(["New Contract"]);
  });

  it("links to /sample from the signed-out Contracts tab, not from the Projects tab", async () => {
    mocks.auth.user = null;
    const user = await openDashboard();

    await user.click(screen.getByRole("button", { name: "Contracts" }));
    const contracts = stateOf(screen.getByRole("heading", { name: "Log in to use contracts" }));
    expect(
      within(contracts).getByRole("link", { name: "See a sample contract" }),
    ).toHaveAttribute("href", "/sample");
    expect(contracts).toHaveTextContent("no upload or account needed");
    expect(filledButtons(contracts).map((button) => button.textContent)).toEqual(["Log in"]);

    await user.click(screen.getByRole("button", { name: "Projects" }));
    const projects = stateOf(screen.getByRole("heading", { name: "Log in to use projects" }));
    expect(within(projects).queryByRole("link", { name: /sample contract/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /sample contract/ })).not.toBeInTheDocument();
    // Signed out, nothing is requested from the account's lists.
    expect(mocks.get).not.toHaveBeenCalledWith(expect.stringMatching(/^\/contracts/));
  });
});

describe("keeping the chat steady while the sidebar is used", () => {
  const savedPanel = () =>
    mocks.chatPanel.mock.calls
      .map(([props]) => props as Record<string, unknown>)
      .filter((props) => !props.temporary)
      .at(-1);

  it("opens the moved thread with its draft and clears the old temporary conversation", async () => {
    serveList("/chat/threads");
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Dashboard startTemporary />
      </QueryClientProvider>,
    );
    const temporaryPanel = () => mocks.chatPanel.mock.calls
      .map(([props]) => props as React.ComponentProps<typeof import("./chat-panel").ChatPanel>)
      .filter((props) => props.temporary)
      .at(-1)!;
    const text = "Create a PDF and a TXT.";
    expect(temporaryPanel().active).toBe(true);
    await act(async () => temporaryPanel().onPromotedThread!({
      threadId: "moved", draft: { text, budget: 30 },
    }));
    expect(savedPanel()).toMatchObject({
      active: true, selectedThreadId: "moved", focusContract: null,
      copiedDraft: { text, budget: 30 },
    });
    expect(temporaryPanel()).toMatchObject({ active: false, temporarySessionKey: 1 });
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Open sidebar" }));
    await user.click(await screen.findByText("Lease renewal"));
    expect(savedPanel()?.selectedThreadId).toBe(renewal.id);
    expect(savedPanel()?.copiedDraft).toBeUndefined();
  });

  it("does not re-render the chat panels on each keystroke in the sidebar search, and keeps their callbacks", async () => {
    serveList("/chat/threads");
    const user = await openDashboard();
    await screen.findByText("Lease draft");
    const onThreadSelected = savedPanel()?.onThreadSelected;
    expect(onThreadSelected).toEqual(expect.any(Function));
    const rendersBefore = mocks.chatPanel.mock.calls.length;

    await user.type(
      screen.getByRole("searchbox", { name: "Search chats" }),
      "lease",
    );
    expect(screen.getByRole("searchbox", { name: "Search chats" })).toHaveValue("lease");
    // Five keystrokes, two panels: at most the one render when the term settles, not ten.
    expect(mocks.chatPanel.mock.calls.length - rendersBefore).toBeLessThanOrEqual(2);

    expect(await screen.findByText("Searching chats…")).toBeInTheDocument();
    expect(savedPanel()?.onThreadSelected).toBe(onThreadSelected);
  });

  it("passes the same focus object while the focused contract and its title are unchanged", async () => {
    const contractId = "33333333-3333-4333-8333-333333333333";
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === `/contracts/${contractId}`) return { data: { title: "Office lease" } };
      return page([]);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Dashboard focusContractId={contractId} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" }),
    );
    const focus = savedPanel()?.focusContract;

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("button", { name: "Open sidebar" }));
    expect(savedPanel()?.focusContract).toBe(focus);
  });
});

describe("returning to the dashboard", () => {
  function serveEmpty() {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/settings")
        return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      return page([]);
    });
  }

  function renderDashboard(element = <Dashboard />, { navigatedInApp = true } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <NavigatedInAppProvider value={navigatedInApp}>{element}</NavigatedInAppProvider>
      </QueryClientProvider>,
    );
  }

  it("reopens the tab the user left when the dashboard is reached within the app", async () => {
    serveEmpty();
    const user = await openDashboard();
    await user.click(screen.getByRole("button", { name: "Projects" }));
    expect(screen.getByRole("heading", { level: 1, name: "Projects" })).toBeInTheDocument();
    cleanup();

    // Auth is already known when it mounts, as after following a link back from a project.
    renderDashboard();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Projects" }),
    ).toBeInTheDocument();
  });

  it("starts on Chat on a page load even when auth is known before the dashboard mounts", async () => {
    serveEmpty();
    window.sessionStorage.setItem("signloop:dashboard-tab:user", "projects");
    renderDashboard(<Dashboard />, { navigatedInApp: false });
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything()),
    );
    expect(screen.queryByRole("heading", { level: 1, name: "Projects" })).toBeNull();
    expect(window.sessionStorage.getItem("signloop:dashboard-tab:user")).toBe("chat");
  });

  it("starts on Chat when the URL names a contract to ask about", async () => {
    serveEmpty();
    window.sessionStorage.setItem("signloop:dashboard-tab:user", "projects");
    renderDashboard(<Dashboard focusContractId="33333333-3333-4333-8333-333333333333" />);
    await waitFor(() => expect(mocks.chatPanel).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { level: 1, name: "Projects" })).toBeNull();
  });

  it("starts on Chat on a page load, where auth resolves after the dashboard mounts", async () => {
    serveEmpty();
    window.sessionStorage.setItem("signloop:dashboard-tab:user", "projects");
    mocks.auth.loading = true;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>,
    );
    mocks.auth.loading = false;
    view.rerender(
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything()),
    );
    expect(screen.queryByRole("heading", { level: 1, name: "Projects" })).toBeNull();
    // What the user sees now is remembered instead.
    expect(window.sessionStorage.getItem("signloop:dashboard-tab:user")).toBe("chat");
  });

  it("reads the last opened chat alongside the thread list, not after it", async () => {
    const lastThreadId = "77777777-7777-4777-8777-777777777777";
    window.sessionStorage.setItem("signloop:dashboard-thread:user", lastThreadId);
    const threadList = deferred<ReturnType<typeof page>>();
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/chat/threads") return threadList.promise;
      return page([]);
    });
    const fetchMock = vi.fn(async () =>
      Response.json({ data: { id: lastThreadId, title: "Last chat", messages: [], hasMore: false, focus: null } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`/api/chat/threads/${lastThreadId}`, expect.anything()),
    );
    // The list has not answered yet: the two reads overlap.
    expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything());
    await waitFor(() =>
      expect(client.getQueryData(["chat-thread", lastThreadId])).toMatchObject({ title: "Last chat" }),
    );

    // The list's newest thread still opens, and is remembered for the next visit.
    threadList.resolve(page([draft]));
    await waitFor(() =>
      expect(window.sessionStorage.getItem("signloop:dashboard-thread:user")).toBe(draft.id),
    );
  });

  it("reads no remembered chat when the URL names one", async () => {
    window.sessionStorage.setItem(
      "signloop:dashboard-thread:user",
      "77777777-7777-4777-8777-777777777777",
    );
    serveEmpty();
    const fetchMock = vi.fn(async () => Response.json({ error: "Not found" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    renderDashboard(<Dashboard focusThreadId="55555555-5555-4555-8555-555555555555" />);
    await waitFor(() =>
      expect(mocks.get).toHaveBeenCalledWith(expect.stringMatching(/^\/chat\/threads/), expect.anything()),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/chat/threads/77777777-7777-4777-8777-777777777777",
      expect.anything(),
    );
  });
});

describe("deleting a contract with cached chats", () => {
  const contractId = "88888888-8888-4888-8888-888888888888";
  const thread = (id: string, extra: Record<string, unknown>) => ({
    id,
    title: "Chat",
    hasMore: false,
    messages: [],
    ...extra,
  });

  it("refreshes only the chats that may show the contract", async () => {
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === "/contracts") return page([{ id: contractId, title: "Office lease" }]);
      return page([]);
    });
    mocks.delete.mockResolvedValue({ data: { deleted: true } });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    client.setQueryData(["chat-thread", "unrelated"], thread("unrelated", { focus: null }));
    client.setQueryData(
      ["chat-thread", "about-it"],
      thread("about-it", { focus: { contractId, title: "Office lease" } }),
    );
    client.setQueryData(
      ["chat-thread", "read-it"],
      thread("read-it", {
        focus: null,
        messages: [
          {
            id: "m",
            position: 0,
            role: "assistant",
            content: "From the lease",
            createdAt: "2026-01-05T10:00:00.000Z",
            toolActivity: [{ tool: "read_contract", input: { contractId: contractId.toUpperCase() } }],
          },
        ],
      }),
    );
    // Cached before its first turn was saved: what it is about is not known.
    client.setQueryData(["chat-thread", "unknown"], thread("unknown", {}));

    const user = await openDashboard(client);
    await user.click(screen.getByRole("button", { name: "Contracts" }));
    await user.click(await screen.findByRole("button", { name: "Delete Office lease" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete Contract",
      }),
    );

    await waitFor(() =>
      expect(client.getQueryState(["chat-thread", "about-it"])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["chat-thread", "read-it"])?.isInvalidated).toBe(true);
    expect(client.getQueryState(["chat-thread", "unknown"])?.isInvalidated).toBe(true);
    expect(client.getQueryState(["chat-thread", "unrelated"])?.isInvalidated).toBe(false);
  });
});

describe("reading the URL on the client", () => {
  const savedPanel = () =>
    mocks.chatPanel.mock.calls
      .map(([props]) => props as Record<string, unknown>)
      .filter((props) => !props.temporary)
      .at(-1);

  it("opens the contract chat the dashboard's URL names, and keeps it once the URL is cleared", async () => {
    const contractId = "33333333-3333-4333-8333-333333333333";
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      if (pathname === `/contracts/${contractId}`) return { data: { title: "Office lease" } };
      return page([]);
    });
    mocks.searchParams = new URLSearchParams(`contract=${contractId.toUpperCase()}`);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (
      <QueryClientProvider client={client}>
        <DashboardFromUrl />
      </QueryClientProvider>
    );
    const view = render(tree);

    // The first render already holds the focus, so the new chat is selected from the start.
    expect(savedPanel()?.focusContract).toEqual({ contractId, title: undefined });
    expect(savedPanel()?.selectedThreadId).toBeNull();
    await waitFor(() =>
      expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" }),
    );

    // The dashboard clears its URL, which Next mirrors into useSearchParams.
    mocks.searchParams = new URLSearchParams();
    view.rerender(tree);
    expect(savedPanel()?.focusContract).toEqual({ contractId, title: "Office lease" });
  });
});

describe("what the chat list says about each chat", () => {
  const usage = (turns?: object) => ({
    data: { account: { limit: 30, used: 1, remaining: 29, resetAt: "2099-01-01T00:00:00Z", concurrency: { limit: 4, inUse: 0 } }, service: "ok", shared: [], ...(turns ? { turns } : {}) },
  });
  const chats: Row[] = [{ id: "open", title: "Open chat" }, { id: "b", title: "Report" }, { id: "c", title: "Lease" }, { id: "d", title: "Quiet" }];
  function serve(state: { threads: object[]; busy: boolean; latest?: string }, turns: object | undefined = {}, listed: object = {}) {
    const asked: string[] = [];
    mocks.get.mockImplementation(async (url: string) => {
      const { pathname } = new URL(url, "https://app.test");
      asked.push(pathname);
      if (pathname === "/settings") return { data: { primaryModel: "model", availablePrimaryModels: ["model"] } };
      if (pathname === "/usage") return usage(turns);
      if (pathname === "/chat/threads/activity") return { data: { data: structuredClone(state) } };
      if (pathname === "/chat/threads") {
        const list = page(chats);
        return { data: { ...list.data, data: list.data.data.map((row) => ({ ...row, ...listed })) } };
      }
      return page([]);
    });
    return asked;
  }
  const row = (title: string) => screen.getByRole("button", { name: new RegExp(`^${title}`) });

  it("shows work, a new reply and what needs its owner, and counts the news in the tab's title", async () => {
    document.title = "SignLoop";
    const state = {
      threads: [{ id: "open", unread: true }, { id: "b", activity: "working" }, { id: "c", activity: "needs_you" }] as object[],
      busy: true,
    };
    serve(state);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
    await openDashboard(client);
    await waitFor(() => expect(row("Report")).toHaveTextContent("Working"));
    expect(row("Lease")).toHaveTextContent("Needs you");
    expect(row("Quiet")).toHaveTextContent("2 msgs");
    // The chat on screen shows its own reply.
    expect(row("Open chat")).toHaveTextContent("2 msgs");
    expect(document.title).toBe("(1) SignLoop");

    state.threads = [{ id: "b", unread: true }, { id: "c", activity: "failed", unread: true }];
    state.busy = false;
    Object.assign(state, { latest: "2026-01-05T11:00:00.000Z" });
    const lists = () => mocks.get.mock.calls.filter(([url]) => String(url).startsWith("/chat/threads?")).length;
    const before = lists();
    await act(() => client.invalidateQueries({ queryKey: ["chat-threads", "activity"] }));
    await waitFor(() => expect(row("Report")).toHaveTextContent("New reply"));
    expect(row("Lease")).toHaveTextContent("Couldn’t finish");
    expect(document.title).toBe("(2) SignLoop");
    // A reply that ended changes the list too: its order, its title, its count.
    await waitFor(() => expect(lists()).toBe(before + 1));
    // Also a chat further down than the list is loaded.
    state.threads.push({ id: "elsewhere", activity: "needs_you" });
    await act(() => client.invalidateQueries({ queryKey: ["chat-threads", "activity"] }));
    await waitFor(() => expect(document.title).toBe("(3) SignLoop"));
    await userEvent.setup({ delay: null }).click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(screen.getByRole("button", { name: "Open sidebar. News in 3 chats" })).toBeVisible();
    cleanup();
    expect(document.title).toBe("SignLoop");
  });

  it("asks nothing more for an account without turns, and lists its chats as before", async () => {
    const asked = serve({ threads: [], busy: false }, undefined);
    // `undefined` would take the default.
    mocks.get.mockImplementation(((inner) => async (url: string) => (url === "/usage" ? usage() : inner(url)))(mocks.get.getMockImplementation()!));
    await openDashboard();
    await waitFor(() => expect(row("Report")).toHaveTextContent("2 msgs"));
    expect(asked).not.toContain("/chat/threads/activity");
    expect(screen.queryByText(/Working|New reply/)).toBeNull();
    cleanup();
    serve({ threads: [], busy: false }, undefined, { taskActive: true });
    mocks.get.mockImplementation(((inner) => async (url: string) => (url === "/usage" ? usage() : inner(url)))(mocks.get.getMockImplementation()!));
    await openDashboard();
    await waitFor(() => expect(row("Report")).toHaveTextContent("Task in progress"));
  });

  it("opens the reply a notification names", async () => {
    serve({ threads: [], busy: false });
    const thread = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
    const reply = "33e3e947-f71f-4ecd-a901-adbf24edbb8a";
    mocks.searchParams = new URLSearchParams({ thread, reply });
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <DashboardFromUrl />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(mocks.chatPanel).toHaveBeenCalledWith(expect.objectContaining({ selectedThreadId: thread, focusReplyId: reply, onScreen: true })),
    );
  });
});
