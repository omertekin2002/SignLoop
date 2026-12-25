import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ProjectContextChangeNotice } from "@/components/project-context-change-notice";

const CHANGE = { added: 1, removed: [{ id: "doc-1", title: "Old brief" }] };

describe("ProjectContextChangeNotice", () => {
  it("says what changed and re-runs the analysis from its button", async () => {
    const user = userEvent.setup({ delay: null });
    const onRerun = vi.fn();
    render(
      <ProjectContextChangeNotice
        change={CHANGE}
        readDocuments
        onRerun={onRerun}
        rerunPending={false}
      />,
    );

    expect(screen.getByText("Project documents changed")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Your project's documents changed after this analysis: 1 document added, 1 document it read was deleted. The analysis used the documents listed under Project context used. Re-run it to read the project as it is now.",
      ),
    ).toBeInTheDocument();
    // It shows on load, so it is not an alert.
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Re-run analysis" }));
    expect(onRerun).toHaveBeenCalledTimes(1);
  });

  it("disables Re-run while a run is pending", () => {
    render(
      <ProjectContextChangeNotice
        change={CHANGE}
        readDocuments
        onRerun={() => {}}
        rerunPending
      />,
    );
    expect(screen.getByRole("button", { name: "Re-run analysis" })).toBeDisabled();
  });

  it("renders nothing without a change", () => {
    for (const change of [null, undefined, { added: 0, removed: [] }]) {
      const { container, unmount } = render(
        <ProjectContextChangeNotice
          change={change}
          readDocuments
          onRerun={() => {}}
          rerunPending={false}
        />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});
