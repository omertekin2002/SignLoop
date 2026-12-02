import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { ContractRevisionLinks } from "@/components/contract-revision-links";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    className,
  }: {
    children: ReactNode;
    href: string;
    className?: string;
  }) => (
    <a href={href} className={className}>
      {children}
    </a>
  ),
}));

const EARLIER_ID = "11111111-2222-4333-8444-555555555555";
const LATER_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const LATEST_ID = "22222222-3333-4444-8555-666666666666";

describe("ContractRevisionLinks", () => {
  it("renders nothing for a contract with no linked drafts", () => {
    const { container } = render(<ContractRevisionLinks revisionOf={null} revisedBy={[]} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/Earlier draft/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Revised by/)).not.toBeInTheDocument();
  });

  it("renders nothing when the detail predates the links", () => {
    const { container } = render(<ContractRevisionLinks />);
    expect(container).toBeEmptyDOMElement();
  });

  it("links the earlier draft alone", () => {
    render(
      <ContractRevisionLinks revisionOf={{ id: EARLIER_ID, title: "Lease v1" }} revisedBy={[]} />,
    );
    expect(screen.getByText(/Earlier draft:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Lease v1" })).toHaveAttribute(
      "href",
      `/contracts/${EARLIER_ID}`,
    );
    expect(screen.queryByText(/Revised by/)).not.toBeInTheDocument();
  });

  it("links every revised draft in the order given, oldest first, as plain text", () => {
    render(
      <ContractRevisionLinks
        revisionOf={{ id: EARLIER_ID, title: "Lease v1" }}
        revisedBy={[
          { id: LATER_ID, title: "<b>Lease v3</b>", createdAt: "2026-11-02T00:00:00.000Z" },
          { id: LATEST_ID, title: "  ", createdAt: "2026-11-03T00:00:00.000Z" },
        ]}
      />,
    );
    const line = screen.getByText(/Revised by:/);
    const links = Array.from(line.querySelectorAll("a"));
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["<b>Lease v3</b>", `/contracts/${LATER_ID}`],
      ["Untitled contract", `/contracts/${LATEST_ID}`],
    ]);
    expect(line).toHaveTextContent("Revised by: <b>Lease v3</b>, Untitled contract");
    expect(line.querySelector("b")).toBeNull();
    expect(screen.getByRole("link", { name: "Lease v1" })).toBeInTheDocument();
  });
});
