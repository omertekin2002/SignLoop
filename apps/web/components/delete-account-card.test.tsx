import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ delete: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
  apiClient: { delete: mocks.delete },
  getApiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { GOOGLE_CONNECTIONS_URL } from "@/components/calendar-connection";
import { DeleteAccountCard } from "@/components/delete-account-card";

describe("DeleteAccountCard", () => {
  it("names the Google Calendar connection and where to check that SignLoop's access is gone afterwards", async () => {
    const user = userEvent.setup({ delay: null });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DeleteAccountCard />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Delete account" }));
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete your account?",
    });
    expect(
      within(dialog)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "contracts, their uploaded files, and analyses",
      "projects and their reference documents",
      "saved chats, with their images and files",
      "your Google Calendar connection, if you have one. SignLoop asks Google to revoke its access. If SignLoop is still listed in your Google Account's third-party connections afterwards, remove it there.",
      "your settings and notifications",
      "your SignLoop sign-in",
    ]);
    // Deletion signs the owner out and never shows Google's answer, so the
    // list can't rest its advice on whether Google confirmed.
    expect(within(dialog).getByRole("list")).not.toHaveTextContent(/confirm/i);
    const connections = within(dialog).getByRole("link", {
      name: "Google Account's third-party connections",
    });
    expect(connections).toHaveAttribute(
      "href",
      "https://myaccount.google.com/connections",
    );
    expect(connections).toHaveAttribute("href", GOOGLE_CONNECTIONS_URL);
    expect(connections).toHaveAttribute("target", "_blank");
    expect(connections).toHaveAttribute(
      "rel",
      expect.stringContaining("noopener"),
    );
    expect(mocks.delete).not.toHaveBeenCalled();
  });
});
