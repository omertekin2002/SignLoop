import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContractHeaderActions } from "@/components/contract-header-actions";
import type { AnalysisResult } from "@/lib/schemas";

const mocks = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("next/link", () => ({
  default: ({ children, href, ...rest }: { children: ReactNode; href: string }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const CONTRACT_ID = "11111111-2222-4333-8444-555555555555";
const CONTRACT = { id: CONTRACT_ID, title: "Gym membership", status: "ANALYZED" };
const RESULT: Partial<AnalysisResult> = {
  risk_badge: "MEDIUM",
  key_points: ["Renews every year."],
  red_flags: [],
  disclaimer: "This is an AI analysis, not legal advice.",
};
const ANALYSIS = { createdAt: "2026-10-29", riskBadge: "MEDIUM", resultJson: RESULT };

type Props = ComponentProps<typeof ContractHeaderActions>;

function setup(overrides: Partial<Props> = {}) {
  const props: Props = {
    contractId: CONTRACT_ID,
    chatAvailable: true,
    hasAnalysis: true,
    brief: { contract: CONTRACT, analysis: ANALYSIS },
    source: <button type="button">View source text</button>,
    upload: <button type="button">Upload revised draft</button>,
    onCompare: vi.fn(),
    onRerun: vi.fn(),
    rerunPending: false,
    onDelete: vi.fn(),
    deletePending: false,
    usage: null,
    ...overrides,
  };
  const user = userEvent.setup({ delay: null });
  const view = render(
    <main>
      <ContractHeaderActions {...props} />
    </main>,
  );
  return { user, props, ...view };
}

/** The `default` (filled) Button variant is the one with the primary background. */
function filledControls(): HTMLElement[] {
  return Array.from(document.body.querySelectorAll<HTMLElement>("a, button")).filter((element) =>
    element.className.split(/\s+/).includes("bg-primary"),
  );
}

/** The controls in the header row, by accessible name, in order (menus closed). */
function mainRow(): string[] {
  const row = screen.getByRole("main");
  return Array.from(row.querySelectorAll<HTMLElement>("a, button"))
    .map((element) => element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "");
}

describe("ContractHeaderActions", () => {
  const createObjectURL = vi.fn((_: Blob) => "blob:brief");
  const printMock = vi.fn();
  const fetchMock = vi.fn();

  beforeEach(() => {
    createObjectURL.mockClear();
    printMock.mockReset();
    fetchMock.mockReset();
    mocks.toast.error.mockClear();
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    vi.stubGlobal("print", printMock);
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("makes Ask the one filled action, and keeps Re-run and Delete out of the main row", () => {
    setup({ usage: "2 of 10 analyses used this month." });

    expect(filledControls()).toHaveLength(1);
    const ask = screen.getByRole("link", { name: "Ask about this contract" });
    expect(filledControls()[0]).toBe(ask);
    expect(ask).toHaveAttribute("href", `/dashboard?contract=${CONTRACT_ID}`);

    expect(mainRow()).toEqual([
      "Ask about this contract",
      "View source text",
      "Upload revised draft",
      "Compare with an earlier draft",
      "Export",
      "More actions",
    ]);
    expect(screen.getByRole("button", { name: "Export" })).toHaveAttribute("aria-haspopup", "menu");
    expect(screen.getByRole("button", { name: "More actions" })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
    expect(screen.queryByText("Re-run Analysis")).toBeNull();
    expect(screen.queryByText("Delete Contract")).toBeNull();
    expect(screen.queryByText("Download brief")).toBeNull();
    expect(screen.getByText("2 of 10 analyses used this month.")).toBeInTheDocument();
  });

  it("has no filled action, Export, Compare or Re-run before the first analysis", async () => {
    const { user } = setup({
      hasAnalysis: false,
      brief: { contract: CONTRACT, analysis: null },
      onCompare: undefined,
      usage: "2 of 10 analyses used this month.",
    });

    // The body's Start Analysis is the page's one filled button until an analysis exists.
    expect(filledControls()).toHaveLength(0);
    expect(mainRow()).toEqual([
      "Ask about this contract",
      "View source text",
      "Upload revised draft",
      "More actions",
    ]);
    // The allowance caption sits by Start Analysis instead.
    expect(screen.queryByText("2 of 10 analyses used this month.")).toBeNull();
    expect(document.body.querySelector("[data-print-brief]")).toBeNull();

    await user.click(screen.getByRole("button", { name: "More actions" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Delete Contract",
    ]);
  });

  it("leaves Ask out, and nothing filled, without contract text", () => {
    setup({ chatAvailable: false });
    expect(screen.queryByRole("link", { name: "Ask about this contract" })).toBeNull();
    expect(filledControls()).toHaveLength(0);
  });

  it("keeps the printed brief mounted while the Export menu is closed", async () => {
    setup();
    const articles = document.body.querySelectorAll(":scope > [data-print-brief]");
    expect(articles).toHaveLength(1);
    // Its Markdown renderer is a chunk of its own, loaded once the article mounts.
    await waitFor(() => expect(articles[0]).toHaveTextContent("Decision brief: Gym membership"));
  });

  it("downloads and prints the brief from the Export menu, by keyboard", async () => {
    const { user } = setup();
    const trigger = screen.getByRole("button", { name: "Export" });

    trigger.focus();
    await user.keyboard("{Enter}");
    let menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Download brief",
      "Print brief",
    ]);
    // Enter opens on the first item; select it.
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Download brief" })).toHaveFocus(),
    );
    await user.keyboard("{Enter}");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(await createObjectURL.mock.calls[0]![0].text()).toContain(
      "# Decision brief: Gym membership",
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());

    // ArrowDown opens it too; arrows move between the items.
    await user.keyboard("{ArrowDown}");
    menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Download brief" })).toHaveFocus(),
    );
    await user.keyboard("{ArrowDown}");
    expect(within(menu).getByRole("menuitem", { name: "Print brief" })).toHaveFocus();
    await user.keyboard(" ");
    expect(printMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Escape closes it without choosing anything, and returns focus to its trigger.
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(trigger).toHaveFocus();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(printMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-runs the analysis from the More menu, and disables it while one runs", async () => {
    const onRerun = vi.fn();
    const { user, rerender, props } = setup({ onRerun });

    await user.click(screen.getByRole("button", { name: "More actions" }));
    let menu = await screen.findByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Re-run Analysis",
      "Delete Contract",
    ]);
    expect(within(menu).getByRole("separator")).toBeInTheDocument();
    await user.click(within(menu).getByRole("menuitem", { name: "Re-run Analysis" }));
    expect(onRerun).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    rerender(
      <main>
        <ContractHeaderActions {...props} rerunPending />
      </main>,
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    menu = await screen.findByRole("menu");
    const rerun = within(menu).getByRole("menuitem", { name: "Re-run Analysis" });
    expect(rerun).toHaveAttribute("aria-disabled", "true");
    await user.click(rerun);
    expect(onRerun).toHaveBeenCalledTimes(1);
  });

  it("asks before deleting, returns focus to More actions on Cancel, and deletes on confirm", async () => {
    const onDelete = vi.fn();
    const { user } = setup({ onDelete });
    const more = screen.getByRole("button", { name: "More actions" });

    await user.click(more);
    await user.click(await screen.findByRole("menuitem", { name: "Delete Contract" }));
    let dialog = await screen.findByRole("alertdialog", { name: "Delete this contract?" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(dialog).toHaveTextContent("This cannot be undone.");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onDelete).not.toHaveBeenCalled();
    await waitFor(() => expect(more).toHaveFocus());

    await user.click(more);
    await user.click(await screen.findByRole("menuitem", { name: "Delete Contract" }));
    dialog = await screen.findByRole("alertdialog", { name: "Delete this contract?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("disables the dialog's buttons while the delete is pending", async () => {
    const { user } = setup({ deletePending: true });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete Contract" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Deleting..." })).toBeDisabled();
  });
});
