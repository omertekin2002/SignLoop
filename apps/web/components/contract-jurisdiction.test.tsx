import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContractDetail } from "@/lib/workspace-query-options";

const mocks = vi.hoisted(() => ({ patch: vi.fn(), toastError: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { patch: mocks.patch },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

import { ContractJurisdiction } from "@/components/contract-jurisdiction";

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const CONFIRMED_AT = "2026-12-03T10:00:00.000Z";
const REGION = "England and Wales";
const DESCRIPTION = /Regional comparisons need a jurisdiction you confirm/;

type Report = { proposed: string | null; ranWith: string | null; isLatest: boolean } | null;

/** Renders the card the way the page does: its confirmed jurisdiction read from the contract's cache. */
function Harness({ report, onRerun }: { report: Report; onRerun: () => void }) {
  const { data: detail } = useQuery<ContractDetail>({
    queryKey: ["contract", CONTRACT_ID],
    queryFn: () => ({}),
    staleTime: Infinity,
  });
  return (
    <ContractJurisdiction
      contractId={CONTRACT_ID}
      confirmed={
        typeof detail?.confirmedJurisdiction === "string" ? detail.confirmedJurisdiction : null
      }
      report={report}
      onRerun={onRerun}
      rerunPending={false}
    />
  );
}

function renderJurisdiction({
  confirmed = null,
  report = { proposed: REGION, ranWith: null, isLatest: true },
}: { confirmed?: string | null; report?: Report } = {}) {
  const user = userEvent.setup({ delay: null });
  const onRerun = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData<ContractDetail>(["contract", CONTRACT_ID], {
    confirmedJurisdiction: confirmed,
  });
  render(
    <QueryClientProvider client={client}>
      <Harness report={report} onRerun={onRerun} />
    </QueryClientProvider>,
  );
  return { user, onRerun, client };
}

const card = () => document.getElementById("jurisdiction")!;
const isCompact = () => card().hasAttribute("data-compact");
const buttons = () => within(card()).getAllByRole("button").map((button) => button.textContent);

describe("ContractJurisdiction", () => {
  beforeEach(() => {
    mocks.patch.mockReset();
    mocks.toastError.mockReset();
  });

  it("is one line with Change jurisdiction once confirmed and the analysis ran with it", () => {
    renderJurisdiction({
      confirmed: REGION,
      report: { proposed: REGION, ranWith: REGION, isLatest: true },
    });

    expect(isCompact()).toBe(true);
    expect(screen.getByRole("heading", { level: 2, name: "Jurisdiction" })).toBeInTheDocument();
    expect(card()).toHaveAttribute("tabindex", "-1");
    expect(card()).toHaveTextContent(`Confirmed jurisdiction: ${REGION}`);
    expect(screen.queryByText(DESCRIPTION)).not.toBeInTheDocument();
    expect(buttons()).toEqual(["Change jurisdiction"]);
  });

  it("is compact before any analysis, which has no re-run to offer", () => {
    renderJurisdiction({ confirmed: REGION, report: null });
    expect(isCompact()).toBe(true);
    expect(buttons()).toEqual(["Change jurisdiction"]);
  });

  it("is compact on a historical report, which offers no re-run", () => {
    renderJurisdiction({
      confirmed: REGION,
      report: { proposed: REGION, ranWith: null, isLatest: false },
    });
    expect(isCompact()).toBe(true);
    expect(screen.queryByRole("button", { name: /Re-run/ })).not.toBeInTheDocument();
  });

  it("keeps the governing-law clause's different jurisdiction in the compact line", () => {
    renderJurisdiction({
      confirmed: REGION,
      report: { proposed: "Scotland", ranWith: REGION, isLatest: true },
    });
    expect(isCompact()).toBe(true);
    expect(card()).toHaveTextContent("The governing-law clause names Scotland.");
  });

  it("stays full, with the re-run notice and its button, while the latest analysis needs a re-run", async () => {
    const { user, onRerun } = renderJurisdiction({
      confirmed: REGION,
      report: { proposed: REGION, ranWith: null, isLatest: true },
    });

    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      `This analysis ran before a jurisdiction was confirmed, so it has no regional comparisons. Re-run it to compare terms with typical practice in ${REGION}.`,
    );
    await user.click(screen.getByRole("button", { name: `Re-run analysis with ${REGION}` }));
    expect(onRerun).toHaveBeenCalledOnce();
  });

  it("stays full when the analysis compared with another jurisdiction", () => {
    renderJurisdiction({
      confirmed: REGION,
      report: { proposed: REGION, ranWith: "Scotland", isLatest: true },
    });
    expect(isCompact()).toBe(false);
    expect(screen.getByRole("status")).toHaveTextContent("This analysis compared terms with Scotland.");
  });

  it("stays full, offering to confirm the proposal, while only proposed", () => {
    renderJurisdiction();
    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(buttons()).toEqual([`Confirm ${REGION}`, "Change jurisdiction"]);
  });

  it("stays full, offering to set one, with nothing proposed or confirmed", () => {
    renderJurisdiction({ report: { proposed: null, ranWith: null, isLatest: true } });
    expect(isCompact()).toBe(false);
    expect(card()).toHaveTextContent("This analysis found no governing-law clause naming a jurisdiction.");
    expect(buttons()).toEqual(["Set jurisdiction"]);
  });

  it("opens the full form from the compact line, and returns focus to Change jurisdiction on Escape", async () => {
    const { user } = renderJurisdiction({ confirmed: REGION, report: null });

    await user.click(screen.getByRole("button", { name: "Change jurisdiction" }));
    expect(isCompact()).toBe(false);
    expect(screen.getByText(DESCRIPTION)).toBeInTheDocument();
    expect(screen.getByLabelText("Jurisdiction")).toHaveFocus();
    expect(screen.getByLabelText("Jurisdiction")).toHaveValue(REGION);

    await user.keyboard("{Escape}");
    expect(isCompact()).toBe(true);
    expect(screen.getByRole("button", { name: "Change jurisdiction" })).toHaveFocus();
  });

  it("turns compact after confirming the proposal, with focus on Change jurisdiction", async () => {
    mocks.patch.mockResolvedValueOnce({
      data: { confirmedJurisdiction: REGION, jurisdictionConfirmedAt: CONFIRMED_AT },
    });
    const { user } = renderJurisdiction({ report: null });

    await user.click(screen.getByRole("button", { name: "Set jurisdiction" }));
    await user.type(screen.getByLabelText("Jurisdiction"), REGION);
    await user.click(screen.getByRole("button", { name: "Save jurisdiction" }));

    await waitFor(() => expect(isCompact()).toBe(true));
    expect(mocks.patch).toHaveBeenCalledWith(`/contracts/${CONTRACT_ID}`, { jurisdiction: REGION });
    expect(card()).toHaveTextContent(`Confirmed jurisdiction: ${REGION}`);
    expect(screen.getByRole("button", { name: "Change jurisdiction" })).toHaveFocus();
  });

  it("shows the confirmed jurisdiction at once, before the server answers", async () => {
    let answer: (value: unknown) => void = () => {};
    mocks.patch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    // A report that already ran with it, so confirming leaves no re-run to offer.
    const { user, client } = renderJurisdiction({
      report: { proposed: REGION, ranWith: REGION, isLatest: true },
    });

    await user.click(screen.getByRole("button", { name: `Confirm ${REGION}` }));

    // Written to the contract's cache, so the page shows it with no round trip.
    expect(isCompact()).toBe(true);
    expect(card()).toHaveTextContent(`Confirmed jurisdiction: ${REGION}`);
    expect(
      client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])?.confirmedJurisdiction,
    ).toBe(REGION);
    expect(screen.getByRole("button", { name: "Change jurisdiction" })).toBeDisabled();

    answer({ data: { confirmedJurisdiction: REGION, jurisdictionConfirmedAt: CONFIRMED_AT } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Change jurisdiction" })).toBeEnabled());
    expect(client.getQueryData<ContractDetail>(["contract", CONTRACT_ID])).toMatchObject({
      confirmedJurisdiction: REGION,
      jurisdictionConfirmedAt: CONFIRMED_AT,
    });
  });

  it("puts the earlier jurisdiction and the open form back when a save fails", async () => {
    mocks.patch.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    const { user, client } = renderJurisdiction({
      confirmed: "Scotland",
      report: { proposed: REGION, ranWith: "Scotland", isLatest: true },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");

    await user.click(screen.getByRole("button", { name: "Change jurisdiction" }));
    await user.clear(screen.getByLabelText("Jurisdiction"));
    await user.type(screen.getByLabelText("Jurisdiction"), REGION);
    await user.click(screen.getByRole("button", { name: "Save jurisdiction" }));

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Could not save the jurisdiction"),
    );
    expect(screen.getByLabelText("Jurisdiction")).toHaveValue(REGION);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["contract", CONTRACT_ID] });
  });
});
