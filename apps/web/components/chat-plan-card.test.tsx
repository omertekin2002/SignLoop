import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ChatPlanCard } from "@/components/chat-plan-card";
import type { ChatPlan } from "@/lib/chat-plan";

const plan: ChatPlan = {
  items: [
    { text: "Read the payment clause", status: "done" },
    { text: "Check the renewal notice", status: "in_progress" },
    { text: "Draft the questions", status: "pending" },
  ],
  updatedAt: "2026-12-14T00:00:00.000Z",
};

describe("ChatPlanCard", () => {
  it("renders nothing without a plan", () => {
    const { container, rerender } = render(<ChatPlanCard plan={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ChatPlanCard plan={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("starts collapsed to its progress and current step, and expands to every step with its status", async () => {
    render(<ChatPlanCard plan={plan} />);

    const toggle = screen.getByRole("button", { name: /Plan/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("1 of 3 done");
    expect(toggle).toHaveTextContent("Check the renewal notice");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();

    await userEvent.setup({ delay: null }).click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const items = screen.getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "Read the payment clause · Done",
      "Check the renewal notice · In progress",
      "Draft the questions · To do",
    ]);
    // The current step moves out of the toggle once the list shows it.
    expect(toggle).not.toHaveTextContent("Check the renewal notice");

    await userEvent.setup({ delay: null }).click(toggle);
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("names the next pending step when none is in progress, and none once all are done", () => {
    const { rerender } = render(
      <ChatPlanCard
        plan={{
          ...plan,
          items: plan.items.map((item) =>
            item.status === "in_progress" ? { ...item, status: "pending" } : item,
          ),
        }}
      />,
    );
    expect(screen.getByRole("button", { name: /Plan/ })).toHaveTextContent(
      "Check the renewal notice",
    );

    rerender(
      <ChatPlanCard
        plan={{
          ...plan,
          items: plan.items.map((item) => ({ ...item, status: "done" })),
        }}
      />,
    );
    const toggle = screen.getByRole("button", { name: /Plan/ });
    expect(toggle).toHaveTextContent("3 of 3 done");
    expect(toggle.textContent).not.toContain("·");
  });
});
