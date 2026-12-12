import { describe, expect, it } from "vitest";
import {
  projectContextChangeCaution,
  projectContextChangeSummary,
  projectContextChangeToShow,
  projectDocumentRemoved,
  removedProjectDocumentIds,
} from "./project-context-used";

const removed = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `id-${index}`, title: `Doc ${index}` }));

describe("projectContextChangeSummary", () => {
  it("counts additions and deletions in singular and plural, leaving out a part with nothing", () => {
    expect(projectContextChangeSummary({ added: 1, removed: [] })).toBe("1 document added");
    expect(projectContextChangeSummary({ added: 3, removed: [] })).toBe("3 documents added");
    expect(projectContextChangeSummary({ added: 0, removed: removed(1) })).toBe(
      "1 document it read was deleted",
    );
    expect(projectContextChangeSummary({ added: 0, removed: removed(2) })).toBe(
      "2 documents it read were deleted",
    );
    expect(projectContextChangeSummary({ added: 1, removed: removed(1) })).toBe(
      "1 document added, 1 document it read was deleted",
    );
    expect(projectContextChangeSummary({ added: 2, removed: removed(3) })).toBe(
      "2 documents added, 3 documents it read were deleted",
    );
  });
});

describe("projectContextChangeCaution", () => {
  it("says what changed, what the analysis used, and on the page, to re-run it", () => {
    expect(
      projectContextChangeCaution(
        { added: 1, removed: removed(1) },
        { readDocuments: true, rerun: true },
      ),
    ).toBe(
      "Your project's documents changed after this analysis: 1 document added, 1 document it read was deleted. The analysis used the documents listed under Project context used. Re-run it to read the project as it is now.",
    );
  });

  it("leaves out the re-run for the briefs", () => {
    expect(
      projectContextChangeCaution({ added: 0, removed: removed(2) }, { readDocuments: true, rerun: false }),
    ).toBe(
      "Your project's documents changed after this analysis: 2 documents it read were deleted. The analysis used the documents listed under Project context used.",
    );
  });

  it("says the analysis read none when it listed no documents", () => {
    expect(
      projectContextChangeCaution({ added: 2, removed: [] }, { readDocuments: false, rerun: true }),
    ).toBe(
      "Your project's documents changed after this analysis: 2 documents added. The analysis read none of the project's documents. Re-run it to read the project as it is now.",
    );
  });
});

describe("projectContextChangeToShow", () => {
  it("is null without a change or with one that reports nothing", () => {
    expect(projectContextChangeToShow(null)).toBeNull();
    expect(projectContextChangeToShow(undefined)).toBeNull();
    expect(projectContextChangeToShow({ added: 0, removed: [] })).toBeNull();
    const change = { added: 1, removed: [] };
    expect(projectContextChangeToShow(change)).toBe(change);
  });
});

describe("removed documents", () => {
  it("matches a recorded document by id, whatever its case, and never one without an id", () => {
    const ids = removedProjectDocumentIds({
      added: 0,
      removed: [{ id: "ABC-1", title: "Gone" }],
    });
    expect(projectDocumentRemoved(ids, { id: "abc-1" })).toBe(true);
    expect(projectDocumentRemoved(ids, { id: "abc-2" })).toBe(false);
    expect(projectDocumentRemoved(ids, { id: null })).toBe(false);
    expect(removedProjectDocumentIds(null).size).toBe(0);
  });
});
