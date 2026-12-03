import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AnalysisActivityPanel } from "@/components/analysis-activity-panel";
import type { AnalysisActivityCall } from "@/lib/analysis-activity";

const call = (overrides: Partial<AnalysisActivityCall>): AnalysisActivityCall => ({
  id: "contract",
  label: "Reading the contract",
  status: "running",
  model: "gpt-6.2-sol",
  attempt: 1,
  failedModels: [],
  reasoning: "",
  ...overrides,
});

describe("AnalysisActivityPanel", () => {
  it("renders nothing before the first call", () => {
    const { container } = render(<AnalysisActivityPanel calls={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("lists each call with its model and state, and its reasoning with headings in bold", () => {
    render(
      <AnalysisActivityPanel
        calls={[
          call({
            id: "section-1",
            label: "Reading section 1 of 3",
            status: "done",
            reasoning: "**Reading the fees**\n\nThe fee is <b>monthly</b>.\n\n**Checking renewal**",
          }),
          call({ id: "section-2", label: "Reading section 2 of 3" }),
          call({ id: "section-3", label: "Reading section 3 of 3", status: "writing", reasoning: "**Fees**" }),
          call({ id: "merge", label: "Combining the sections", status: "skipped", model: undefined }),
        ]}
      />,
    );

    const panel = screen.getByRole("region", { name: "What the model is doing" });
    const [first, second, writing, third] = within(panel).getAllByRole("listitem");
    expect(first).toHaveTextContent("Reading section 1 of 3Donegpt-6.2-sol");
    expect(within(first!).getByText("Reading the fees").tagName).toBe("STRONG");
    expect(within(first!).getByText("Checking renewal").tagName).toBe("STRONG");
    // Model text is shown as text, never as markup.
    expect(first).toHaveTextContent("The fee is <b>monthly</b>.");
    expect(second).toHaveTextContent("In progress");
    expect(second).toHaveTextContent("Thinking…");
    expect(writing).toHaveTextContent("Writing the result…");
    expect(writing).not.toHaveTextContent("Thinking…");
    expect(third).toHaveTextContent("Skipped: out of time");
    expect(third).not.toHaveTextContent("Thinking…");
  });

  it("names the models a call fell back from", () => {
    render(
      <AnalysisActivityPanel
        calls={[
          call({
            model: "openai/gpt-oss-120b:free",
            attempt: 3,
            failedModels: ["gpt-6.2-sol", "google/gemma-4-31b-it:free"],
          }),
        ]}
      />,
    );
    expect(
      screen.getByText("Retried after gpt-6.2-sol, google/gemma-4-31b-it:free failed."),
    ).toBeInTheDocument();
  });
});
