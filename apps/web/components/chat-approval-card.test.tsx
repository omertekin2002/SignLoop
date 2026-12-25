import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChatApprovalCard } from "@/components/chat-approval-card";
import type { PendingToolApproval } from "@/lib/chat-approval";

function getDefinitionValue(term: string): HTMLElement {
  const dt = screen.getByText(term, { selector: "dt" });
  const dd = dt.nextElementSibling;
  if (!(dd instanceof HTMLElement) || dd.tagName !== "DD") {
    throw new Error(`Expected <dd> sibling after <dt>${term}</dt>`);
  }
  return dd;
}

describe("ChatApprovalCard", () => {
  it("renders record_decision with item, mapped state label, and reason", () => {
    const request: PendingToolApproval = {
      approvalId: "approval-decision-1",
      tool: "record_decision",
      input: {
        contractId: "11111111-1111-4111-8111-111111111111",
        analysisId: "22222222-2222-4222-8222-222222222222",
        itemKey: "v1:finding:indemnity",
        itemLabel: "Mutual indemnity cap",
        state: "accepted",
        reason: "Vendor agreed to cap liability at 12 months of fees.",
        expectedUpdatedAt: null,
      },
    };

    render(
      <ChatApprovalCard
        request={request}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Approve checklist decision" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Approval required")).toBeInTheDocument();
    expect(getDefinitionValue("Contract")).toHaveTextContent("11111111-1111-4111-8111-111111111111");
    expect(getDefinitionValue("Item")).toHaveTextContent("Mutual indemnity cap");
    expect(getDefinitionValue("New state")).toHaveTextContent("Accepted");
    expect(getDefinitionValue("Reason")).toHaveTextContent(
      "Vendor agreed to cap liability at 12 months of fees.",
    );
  });

  it("renders record_decision fallback reason and other decision state labels", () => {
    const request: PendingToolApproval = {
      approvalId: "approval-decision-2",
      tool: "record_decision",
      input: {
        itemLabel: "Auto-renewal notice window",
        state: "open",
        reason: "   ",
      },
    };

    render(
      <ChatApprovalCard
        request={request}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(getDefinitionValue("Item")).toHaveTextContent(
      "Auto-renewal notice window",
    );
    expect(getDefinitionValue("New state")).toHaveTextContent("Still open");
    expect(getDefinitionValue("Reason")).toHaveTextContent("No reason provided");
  });

  it("renders save_notes with acceptance reasons and open questions, including cleared values", () => {
    const { rerender } = render(
      <ChatApprovalCard
        request={{
          approvalId: "approval-notes-1",
          tool: "save_notes",
          input: {
            acceptanceReasons: "Pricing aligns with Q4 budget.",
            openQuestions: "Confirm data residency region before signature.",
          },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Approve contract notes update" }),
    ).toBeInTheDocument();
    expect(getDefinitionValue("Acceptance reasons")).toHaveTextContent(
      "Pricing aligns with Q4 budget.",
    );
    expect(getDefinitionValue("Open questions")).toHaveTextContent(
      "Confirm data residency region before signature.",
    );

    rerender(
      <ChatApprovalCard
        request={{
          approvalId: "approval-notes-2",
          tool: "save_notes",
          input: {
            acceptanceReasons: "",
            openQuestions: "  ",
          },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(getDefinitionValue("Acceptance reasons")).toHaveTextContent("Cleared");
    expect(getDefinitionValue("Open questions")).toHaveTextContent("Cleared");
  });

  it("says that nothing changes in a field that already holds its new value", () => {
    render(
      <ChatApprovalCard
        request={{
          approvalId: "approval-notes-3",
          tool: "save_notes",
          input: { acceptanceReasons: "", openQuestions: "Who pays?" },
        }}
        unchanged={["acceptanceReasons"]}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );
    expect(getDefinitionValue("Acceptance reasons")).toHaveTextContent(/^No change$/);
    expect(getDefinitionValue("Open questions")).toHaveTextContent(/^Who pays\?$/);
    expect(screen.queryByText("Cleared")).toBeNull();
  });

  it("renders set_party for both setting and clearing a party", () => {
    const { rerender } = render(
      <ChatApprovalCard
        request={{
          approvalId: "approval-party-1",
          tool: "set_party",
          input: { party: "Northwind Studio LLC" },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Approve confirmed party" }),
    ).toBeInTheDocument();
    expect(getDefinitionValue("Confirmed party")).toHaveTextContent(
      "Northwind Studio LLC",
    );

    rerender(
      <ChatApprovalCard
        request={{
          approvalId: "approval-party-2",
          tool: "set_party",
          input: { party: null },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(getDefinitionValue("Confirmed party")).toHaveTextContent(
      "Clear confirmed party",
    );
  });

  it("renders set_jurisdiction for both setting and clearing a jurisdiction", () => {
    const { rerender } = render(
      <ChatApprovalCard
        request={{
          approvalId: "approval-jurisdiction-1",
          tool: "set_jurisdiction",
          input: { jurisdiction: "California, United States" },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("region", { name: "Approve confirmed jurisdiction" }),
    ).toBeInTheDocument();
    expect(getDefinitionValue("Confirmed jurisdiction")).toHaveTextContent(
      "California, United States",
    );

    rerender(
      <ChatApprovalCard
        request={{
          approvalId: "approval-jurisdiction-2",
          tool: "set_jurisdiction",
          input: { jurisdiction: null },
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(getDefinitionValue("Confirmed jurisdiction")).toHaveTextContent(
      "Clear confirmed jurisdiction",
    );
  });

  it("calls onApprove and onDeny with the pending approval request", async () => {
    const user = userEvent.setup({ delay: null });
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const request: PendingToolApproval = {
      approvalId: "approval-actions-1",
      tool: "set_party",
      input: { party: "Acme Corp" },
    };

    render(
      <ChatApprovalCard
        request={request}
        onApprove={onApprove}
        onDeny={onDeny}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(request);

    await user.click(screen.getByRole("button", { name: "Deny" }));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledWith(request);
  });

  it("disables both buttons and shows working labels during busy and disabled states", () => {
    const request: PendingToolApproval = {
      approvalId: "approval-busy-1",
      tool: "set_jurisdiction",
      input: { jurisdiction: "England and Wales" },
    };

    const { rerender } = render(
      <ChatApprovalCard
        request={request}
        busyDecision="approve"
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Approving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();

    rerender(
      <ChatApprovalCard
        request={request}
        busyDecision="deny"
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Denying…" })).toBeDisabled();

    rerender(
      <ChatApprovalCard
        request={request}
        disabled
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
  });

  it("renders a non-empty error message inside an alert region", () => {
    const request: PendingToolApproval = {
      approvalId: "approval-error-1",
      tool: "save_notes",
      input: {
        acceptanceReasons: "Reviewed with counsel.",
        openQuestions: "",
      },
    };

    const { rerender } = render(
      <ChatApprovalCard
        request={request}
        error="Approval expired. Ask again to retry."
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Approval expired. Ask again to retry.");

    rerender(
      <ChatApprovalCard
        request={request}
        error={null}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("names the contract the change applies to when the server read its title", () => {
    render(
      <ChatApprovalCard
        request={{
          approvalId: "approval-party",
          tool: "set_party",
          input: { contractId: "11111111-1111-4111-8111-111111111111", party: "The Client" },
          contractTitle: "Studio services agreement",
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(getDefinitionValue("Contract")).toHaveTextContent("Studio services agreement");
    expect(getDefinitionValue("Confirmed party")).toHaveTextContent("The Client");
  });

  it("shows an answered request without buttons while the step's other requests wait", () => {
    const request: PendingToolApproval = {
      approvalId: "approval-notes",
      tool: "save_notes",
      input: { acceptanceReasons: "Cap agreed.", openQuestions: "" },
    };
    const { rerender } = render(
      <ChatApprovalCard
        request={{ ...request, decision: { approved: true } }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(screen.getByText(/^Approved\. It runs once you answer/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    rerender(
      <ChatApprovalCard
        request={{ ...request, decision: { approved: false } }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );
    expect(screen.getByText(/^Denied\./)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
