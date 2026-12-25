import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  DeleteAnalysisDialog,
  DeleteOlderAnalysesDialog,
} from "./analysis-history-delete";

describe("DeleteAnalysisDialog", () => {
  it("names the analysis it deletes, says what stays, and deletes only on confirm", async () => {
    const user = userEvent.setup({ delay: null });
    const onConfirm = vi.fn();
    render(
      <DeleteAnalysisDialog
        riskBadge="HIGH"
        dateLabel="Dec 2, 14:05"
        pending={false}
        onConfirm={onConfirm}
      />,
    );

    // Nothing asks before the button is pressed.
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete this analysis?",
    });
    expect(dialog).toHaveAccessibleDescription(
      "This permanently deletes the HIGH analysis from Dec 2, 14:05. The contract, its text, your notes and your decisions stay. This cannot be undone.",
    );

    // Cancel closes it and deletes nothing.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();

    // Confirming deletes once and closes the dialog.
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("cannot be opened again while a deletion runs", () => {
    render(
      <DeleteAnalysisDialog
        riskBadge="LOW"
        dateLabel="Nov 30, 09:00"
        pending
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });
});

describe("DeleteOlderAnalysesDialog", () => {
  it("says every analysis but the latest goes and what stays, and deletes only on confirm", async () => {
    const user = userEvent.setup({ delay: null });
    const onConfirm = vi.fn();
    render(<DeleteOlderAnalysesDialog pending={false} onConfirm={onConfirm} />);

    await user.click(
      screen.getByRole("button", { name: "Delete older analyses" }),
    );
    const dialog = screen.getByRole("alertdialog", {
      name: "Delete older analyses?",
    });
    expect(dialog).toHaveAccessibleDescription(
      "This permanently deletes every analysis of this contract except the latest, including any not loaded in the history yet. The latest analysis stays. The contract, its text, your notes and your decisions stay. This cannot be undone.",
    );

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("button", { name: "Delete older analyses" }),
    );
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Delete",
      }),
    );
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("disables its trigger while a deletion runs", () => {
    render(<DeleteOlderAnalysesDialog pending onConfirm={vi.fn()} />);
    expect(
      screen.getByRole("button", { name: "Delete older analyses" }),
    ).toBeDisabled();
  });
});
