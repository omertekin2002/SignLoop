import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractDetail } from "@/lib/workspace-query-options";

const mocks = vi.hoisted(() => ({ patch: vi.fn(), toastError: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { patch: mocks.patch },
  getApiErrorMessage: (error: { response?: { data?: { error?: string } } }, fallback: string) =>
    error?.response?.data?.error ?? fallback,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

import { ContractParty } from "@/components/contract-party";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const CONFIRMED_AT = "2026-12-03T10:00:00.000Z";
const PARTIES = ["Example Studio Ltd", "Client Co"];

const ok = (data: unknown) => Promise.resolve({ data });
const refused = (status: number, error: string) =>
  Promise.reject(Object.assign(new Error(error), { response: { status, data: { error } } }));

function newClient(detail: ContractDetail = { confirmedParty: null }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["contract", CONTRACT_ID], detail);
  return client;
}

/** Renders the card the way the page does: its confirmed party read from the contract's cache. */
function Harness({
  latestParties,
  earlierParty,
  client,
}: {
  latestParties: unknown;
  earlierParty: string | null;
  client: QueryClient;
}) {
  const { data: detail } = useQuery({
    queryKey: ["contract", CONTRACT_ID],
    queryFn: () => client.getQueryData<ContractDetail>(["contract", CONTRACT_ID]) ?? {},
    staleTime: Infinity,
  });
  return (
    <ContractParty
      contractId={CONTRACT_ID}
      confirmed={detail?.confirmedParty ?? null}
      latestParties={latestParties}
      earlierParty={earlierParty}
    />
  );
}

function renderParty({
  confirmed = null,
  latestParties = PARTIES,
  earlierParty = null,
}: {
  confirmed?: string | null;
  latestParties?: unknown;
  earlierParty?: string | null;
} = {}) {
  const user = userEvent.setup({ delay: null });
  const client = newClient({ confirmedParty: confirmed });
  const view = render(
    <QueryClientProvider client={client}>
      <Harness latestParties={latestParties} earlierParty={earlierParty} client={client} />
    </QueryClientProvider>,
  );
  return { user, client, ...view };
}

const choiceGroup = () => screen.getByRole("group", { name: "Which party are you?" });
const choiceNames = () =>
  within(choiceGroup())
    .getAllByRole("button")
    .map((button) => button.textContent);

const patchBodies = () => mocks.patch.mock.calls.map(([url, body]) => ({ url, body }));

const DESCRIPTION = /Pick yourself from the parties the analysis names/;
const card = () => screen.getByRole("region", { name: "Which party are you?" });
const isCompact = () => card().hasAttribute("data-compact");

describe("ContractParty", () => {
  beforeEach(() => {
    mocks.patch.mockReset();
    mocks.toastError.mockReset();
  });

  it("explains that the choice waits for an analysis when there is none", () => {
    renderParty({ latestParties: null });

    expect(screen.getByRole("region", { name: "Which party are you?" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Which party are you?" })).toBeInTheDocument();
    expect(screen.getByText(/appears once an analysis names the parties/)).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
  });

  it("says the latest analysis names no parties when it has none to pick", () => {
    renderParty({ latestParties: ["Unknown", "  "] });

    expect(screen.getByText(/names no parties/)).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("offers one button per party and confirms in one click", async () => {
    mocks.patch.mockReturnValueOnce(ok({ confirmedParty: "Client Co", partyConfirmedAt: CONFIRMED_AT }));
    const { user, client } = renderParty();

    expect(choiceNames()).toEqual(PARTIES);
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Client Co" }));

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("You are Client Co."));
    expect(patchBodies()).toEqual([{ url: `/contracts/${CONTRACT_ID}`, body: { party: "Client Co" } }]);
    expect(client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])).toMatchObject({
      confirmedParty: "Client Co",
      partyConfirmedAt: CONFIRMED_AT,
    });
    // The buttons give way to Change and Clear, and focus follows to Change.
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Clear party" })).toBeInTheDocument();
  });

  it("shows a confirmed, listed party as \"You are\", changes it, and clears it", async () => {
    mocks.patch
      .mockReturnValueOnce(ok({ confirmedParty: "Example Studio Ltd", partyConfirmedAt: CONFIRMED_AT }))
      .mockReturnValueOnce(ok({ confirmedParty: null, partyConfirmedAt: null }));
    const { user } = renderParty({ confirmed: "Client Co" });

    expect(screen.getByRole("status")).toHaveTextContent("You are Client Co.");
    await user.click(screen.getByRole("button", { name: "Change party" }));
    expect(choiceNames()).toEqual(PARTIES);
    expect(screen.getByRole("button", { name: "Example Studio Ltd" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Example Studio Ltd" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("You are Example Studio Ltd."),
    );

    await user.click(screen.getByRole("button", { name: "Clear party" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(""));
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
    expect(choiceNames()).toEqual(PARTIES);
    expect(screen.getByRole("button", { name: "Example Studio Ltd" })).toHaveFocus();
    expect(patchBodies().map(({ body }) => body)).toEqual([
      { party: "Example Studio Ltd" },
      { party: null },
    ]);
  });

  it("shows the chosen party at once, before the server answers, and moves focus once it has", async () => {
    let answer: (value: unknown) => void = () => {};
    mocks.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const { user, client } = renderParty();

    await user.click(screen.getByRole("button", { name: "Client Co" }));

    // Written to the contract's cache, so the page regroups the report with no round trip.
    expect(screen.getByRole("status")).toHaveTextContent("You are Client Co.");
    expect(client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])?.confirmedParty).toBe(
      "Client Co",
    );
    expect(screen.getByRole("button", { name: "Change party" })).toBeDisabled();

    answer({ data: { confirmedParty: "Client Co", partyConfirmedAt: CONFIRMED_AT } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus());
    expect(client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])).toMatchObject({
      confirmedParty: "Client Co",
      partyConfirmedAt: CONFIRMED_AT,
    });
  });

  it("puts the earlier party and the open picker back when a change fails", async () => {
    mocks.patch.mockImplementationOnce(() => refused(500, "Server error"));
    const { user, client } = renderParty({ confirmed: "Client Co" });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    await user.click(screen.getByRole("button", { name: "Change party" }));
    await user.click(screen.getByRole("button", { name: "Example Studio Ltd" }));

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Server error"));
    expect(client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])?.confirmedParty).toBe(
      "Client Co",
    );
    expect(screen.getByRole("status")).toHaveTextContent("You are Client Co.");
    expect(choiceNames()).toEqual(PARTIES);
    // And the contract is read again, in case the failed request saved anyway.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["contract", CONTRACT_ID] });
  });

  it("cancels a change without saving", async () => {
    const { user } = renderParty({ confirmed: "Client Co" });

    await user.click(screen.getByRole("button", { name: "Change party" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("asks again, never saying \"You are\", when the latest analysis no longer lists the party", () => {
    renderParty({ confirmed: "Example Studio Limited" });

    expect(screen.getByRole("status")).toHaveTextContent(
      "You confirmed Example Studio Limited, which the latest analysis doesn't list. Pick again.",
    );
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
    expect(choiceNames()).toEqual(PARTIES);
    expect(screen.queryByRole("button", { name: "Change party" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear party" })).toBeInTheDocument();
  });

  it("keeps Clear for a confirmed party once the latest analysis names no parties", () => {
    renderParty({ confirmed: "Client Co", latestParties: [] });

    expect(screen.getByRole("status")).toHaveTextContent(/doesn't list/);
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear party" })).toBeInTheDocument();
  });

  it("on a revised draft, hints at the earlier draft's party and lists it first, waiting for a click", () => {
    renderParty({ earlierParty: "Client Co" });

    expect(screen.getByText(/On the earlier draft you confirmed/)).toHaveTextContent(
      "On the earlier draft you confirmed Client Co.",
    );
    expect(choiceNames()).toEqual(["Client Co", "Example Studio Ltd"]);
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
    expect(mocks.patch).not.toHaveBeenCalled();
  });

  it("keeps the analysis's order when the earlier draft's party is not listed", () => {
    renderParty({ earlierParty: "Someone Else" });

    expect(screen.getByText(/On the earlier draft you confirmed/)).toHaveTextContent("Someone Else");
    expect(choiceNames()).toEqual(PARTIES);
  });

  it("reports a refused party and refreshes the contract to show the latest parties", async () => {
    mocks.patch.mockImplementationOnce(() =>
      refused(409, "Pick one of the parties the latest analysis names."),
    );
    const { user, client } = renderParty();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    await user.click(screen.getByRole("button", { name: "Client Co" }));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Pick one of the parties the latest analysis names."),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["contract", CONTRACT_ID] });
    expect(screen.queryByText(/You are/)).not.toBeInTheDocument();
  });

  it("invalidates cached revised drafts pointing to this contract when confirming or clearing party", async () => {
    const REVISION_ID = "22222222-3333-4444-8555-666666666666";
    const UNRELATED_ID = "33333333-4444-4555-8666-777777777777";
    mocks.patch
      .mockReturnValueOnce(ok({ confirmedParty: "Client Co", partyConfirmedAt: CONFIRMED_AT }))
      .mockReturnValueOnce(ok({ confirmedParty: null, partyConfirmedAt: null }));
    const { user, client } = renderParty();
    client.setQueryData<ContractDetail>(["contract", REVISION_ID], {
      title: "Lease v2",
      revisionOf: { id: CONTRACT_ID, title: "Lease v1", confirmedParty: null },
    });
    client.setQueryData<ContractDetail>(["contract", UNRELATED_ID], {
      title: "Other contract",
      revisionOf: null,
    });

    await user.click(screen.getByRole("button", { name: "Client Co" }));
    await waitFor(() =>
      expect(client.getQueryState(["contract", REVISION_ID])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["contract", UNRELATED_ID])?.isInvalidated).toBe(false);

    // Reset the cached revision to fresh, then verify clearing also invalidates it.
    client.setQueryData<ContractDetail>(["contract", REVISION_ID], {
      title: "Lease v2",
      revisionOf: { id: CONTRACT_ID, title: "Lease v1", confirmedParty: "Client Co" },
    });
    expect(client.getQueryState(["contract", REVISION_ID])?.isInvalidated).toBe(false);

    await user.click(screen.getByRole("button", { name: "Clear party" }));
    await waitFor(() =>
      expect(client.getQueryState(["contract", REVISION_ID])?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(["contract", UNRELATED_ID])?.isInvalidated).toBe(false);
  });
});

describe("ContractParty compact state", () => {
  beforeEach(() => {
    mocks.patch.mockReset();
    mocks.toastError.mockReset();
  });

  it("is one line with Change party and Clear party for a listed confirmed party", () => {
    renderParty({ confirmed: "Client Co" });

    expect(isCompact()).toBe(true);
    expect(screen.getByRole("heading", { level: 2, name: "Which party are you?" })).toBeInTheDocument();
    expect(card()).toHaveAttribute("id", "your-party");
    expect(card()).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("status")).toHaveTextContent("You are Client Co.");
    expect(screen.queryByText(DESCRIPTION)).not.toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(within(card()).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Change party",
      "Clear party",
    ]);
  });

  it("stays full, as before, while no party is confirmed", () => {
    renderParty();

    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(choiceNames()).toEqual(PARTIES);
  });

  it("stays full, with its notice, for a confirmed party the latest analysis doesn't list", () => {
    renderParty({ confirmed: "Example Studio Limited" });

    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/doesn't list\. Pick again\./);
  });

  it("stays full, with the earlier draft's hint, on a revised draft before a party is picked", () => {
    renderParty({ earlierParty: "Client Co" });

    expect(isCompact()).toBe(false);
    expect(screen.getByText(/On the earlier draft you confirmed/)).toBeInTheDocument();
  });

  it("stays full before an analysis names the parties", () => {
    renderParty({ latestParties: null });

    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
  });

  it("opens the picker in place on Change party, and turns compact again after a save", async () => {
    mocks.patch.mockReturnValueOnce(
      ok({ confirmedParty: "Example Studio Ltd", partyConfirmedAt: CONFIRMED_AT }),
    );
    const { user } = renderParty({ confirmed: "Client Co" });

    await user.click(screen.getByRole("button", { name: "Change party" }));
    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(choiceNames()).toEqual(PARTIES);
    expect(screen.getByRole("button", { name: "Example Studio Ltd" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Example Studio Ltd" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("You are Example Studio Ltd."),
    );
    expect(isCompact()).toBe(true);
    expect(screen.getByRole("button", { name: "Change party" })).toHaveFocus();
  });

  it("goes back to the full picker after Clear party, with focus on the first choice", async () => {
    mocks.patch.mockReturnValueOnce(ok({ confirmedParty: null, partyConfirmedAt: null }));
    const { user } = renderParty({ confirmed: "Client Co" });

    await user.click(screen.getByRole("button", { name: "Clear party" }));
    await waitFor(() => expect(isCompact()).toBe(false));
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Example Studio Ltd" })).toHaveFocus();
  });
});
