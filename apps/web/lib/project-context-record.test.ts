import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnalysisPrompt, type AnalysisContextDocument } from "./analysis";
import { finalizeAnalysisResult } from "./analysis-sources";
import {
  completed,
  contractOf,
  mergeOutput,
  provider,
  sectionOutput,
} from "./fixtures/analysis-provider";
import { contractAnalysisSegments } from "./source-citations";
import type { ProjectContextRecord } from "./schemas";

const STORED_MARKER = "\n\n[Context excerpt omitted from the middle]\n\n";

type PromptExcerpt = { title: string; excerpt: string; marked: boolean };

/**
 * Reads each project context document back out of a prompt: its excerpt with every omission marker
 * removed, and whether the prompt holds a marker for it (the stored excerpt's, the line counting
 * what the stored excerpt omits, or a second cut's).
 */
function excerptsIn(prompt: string): PromptExcerpt[] {
  const blocks = [
    ...prompt.matchAll(
      /--- BEGIN UNTRUSTED PROJECT CONTEXT (\d+) ---\nLabel: project-context-\1\nTitle: (.*)\nType: .*\n([\s\S]*?)\n--- END UNTRUSTED PROJECT CONTEXT \1 ---/g,
    ),
  ];
  return blocks.map(([, index, title, body]) => {
    let excerpt = body!;
    let marked = false;
    const omits = /^\[The stored excerpt omits \d+ characters from the original document\.\]\n/;
    if (omits.test(excerpt)) {
      excerpt = excerpt.replace(omits, "");
      marked = true;
    }
    if (excerpt.includes(STORED_MARKER)) {
      excerpt = excerpt.replace(STORED_MARKER, "");
      marked = true;
    }
    const cut = new RegExp(
      `\\n\\n\\[\\d+ characters omitted from the middle of project context document ${index}\\]\\n\\n`,
    );
    if (cut.test(excerpt)) {
      excerpt = excerpt.replace(cut, "");
      marked = true;
    }
    return { title: title!, excerpt, marked };
  });
}

const doc = (
  id: string,
  text: string,
  extra: Partial<AnalysisContextDocument> = {},
): AnalysisContextDocument => ({
  id,
  title: `Document ${id}`,
  documentType: "client_brief",
  text,
  ...extra,
});

// What getProjectContextForAnalysis returns for a long document: the head and tail around its
// marker, exactly 3,000 characters, with the whole document's length.
const storedExcerpt = (head: string, tail: string, total: number) => {
  const room = 3_000 - STORED_MARKER.length;
  const headChars = Math.ceil(room * 0.65);
  return {
    text: `${head.repeat(headChars).slice(0, headChars)}${STORED_MARKER}${tail.repeat(room - headChars).slice(0, room - headChars)}`,
    originalCharacterCount: total,
  };
};

describe("the project context record", () => {
  it("matches the prompt: characters read equal each excerpt, and truncated means a marker", () => {
    const cases: AnalysisContextDocument[][] = [
      // Whole documents, a stored excerpt, a stored excerpt cut again by the shared budget.
      [
        doc("a", "Short brief about the client's goals."),
        doc("b", "", storedExcerpt("h", "t", 41_200)),
        doc("c", "", storedExcerpt("x", "y", 9_000)),
        doc("d", "", storedExcerpt("p", "q", 12_000)),
      ],
      // A raw long document with no stored excerpt is cut in the prompt itself.
      [doc("e", "r".repeat(7_000)), doc("f", "Prior agreement summary.")],
      // A stored excerpt that fits but reports a longer original, without a marker of its own.
      [doc("g", "Clipped elsewhere", { originalCharacterCount: 500 })],
      // Characters outside the Basic Multilingual Plane, as a stored excerpt and as a raw document.
      [
        doc("emoji-stored", "", storedExcerpt("😀", "🎉", 3_001)),
        doc("emoji-raw", "📄".repeat(900)),
      ],
      // The shared budget leaves the fourth document a single character.
      [
        doc("h", "1".repeat(3_000)),
        doc("i", "2".repeat(3_000)),
        doc("j", "3".repeat(1_999)),
        doc("k", "ABCDEFGHIJ"),
      ],
    ];

    for (const documents of cases) {
      const { prompt, projectContext } = buildAnalysisPrompt(
        "Contract body",
        undefined,
        documents,
      );
      const excerpts = excerptsIn(prompt);
      expect(projectContext.documents).toHaveLength(excerpts.length);
      projectContext.documents.forEach((entry, index) => {
        const excerpt = excerpts[index]!;
        expect(entry.title).toBe(excerpt.title);
        expect(entry.charactersRead).toBe(Array.from(excerpt.excerpt).length);
        expect(entry.truncated).toBe(excerpt.marked);
        expect(entry.truncated).toBe(entry.charactersRead < entry.charactersTotal);
      });
    }
  });

  it("records ids, titles, types and totals, and never the context text", () => {
    const stored = storedExcerpt("h", "t", 41_200);
    const { projectContext } = buildAnalysisPrompt("Contract body", undefined, [
      doc("brief-id", "", { ...stored, title: "Client brief", documentType: "brief" }),
      doc("prior-id", "SECRET-CONTEXT-TEXT", {
        title: "  Prior   agreement ",
        documentType: null,
      }),
    ]);

    expect(projectContext).toEqual({
      documents: [
        {
          id: "brief-id",
          title: "Client brief",
          documentType: "brief",
          charactersRead: 3_000 - STORED_MARKER.length,
          charactersTotal: 41_200,
          truncated: true,
        },
        {
          id: "prior-id",
          title: "Prior agreement",
          documentType: "other",
          charactersRead: "SECRET-CONTEXT-TEXT".length,
          charactersTotal: "SECRET-CONTEXT-TEXT".length,
          truncated: false,
        },
      ],
      notRead: 0,
    });
    expect(JSON.stringify(projectContext)).not.toContain("SECRET-CONTEXT-TEXT");
    expect(JSON.stringify(projectContext)).not.toContain("hhhh");
  });

  it("lists eight documents and counts the rest of the project as not read", () => {
    const documents = Array.from({ length: 9 }, (_, index) =>
      doc(`d${index + 1}`, `Context document ${index + 1}`),
    );

    const fetched = buildAnalysisPrompt("Contract body", undefined, documents);
    expect(fetched.projectContext.documents.map((entry) => entry.id)).toEqual(
      documents.slice(0, 8).map((document) => document.id),
    );
    expect(fetched.projectContext.notRead).toBe(1);

    // The query fetches one document past the cap and counts the project's readable documents.
    const counted = buildAnalysisPrompt("Contract body", undefined, documents, undefined, 12);
    expect(counted.projectContext.documents).toHaveLength(8);
    expect(counted.projectContext.notRead).toBe(4);
    expect(counted.prompt).toBe(fetched.prompt);
  });

  it("counts documents the shared budget left no room for as not read", () => {
    const documents = [1, 2, 3, 4, 5].map((index) => doc(`d${index}`, `${index}`.repeat(3_000)));
    const { prompt, projectContext } = buildAnalysisPrompt("Contract body", undefined, documents);

    expect(projectContext.documents.map((entry) => [entry.id, entry.charactersRead])).toEqual([
      ["d1", 3_000],
      ["d2", 3_000],
      ["d3", 2_000],
    ]);
    expect(projectContext.documents.map((entry) => entry.truncated)).toEqual([false, false, true]);
    expect(projectContext.notRead).toBe(2);
    expect(prompt).not.toContain("Title: Document d4");
  });

  it("keeps no tail when the shared budget leaves a single character", () => {
    const { prompt, projectContext } = buildAnalysisPrompt("Contract body", undefined, [
      doc("h", "1".repeat(3_000)),
      doc("i", "2".repeat(3_000)),
      doc("j", "3".repeat(1_999)),
      doc("k", "ABCDEFGHIJ"),
    ]);
    expect(projectContext.documents[3]).toMatchObject({
      id: "k",
      charactersRead: 1,
      charactersTotal: 10,
      truncated: true,
    });
    expect(prompt).toContain(
      "A\n\n[9 characters omitted from the middle of project context document 4]\n\n\n--- END UNTRUSTED PROJECT CONTEXT 4 ---",
    );
  });

  it("counts characters as code points, the unit of the stored original count", () => {
    // What getProjectContextForAnalysis returns for 3,001 emoji: 1,914 + 1,045 of them around the
    // marker, and char_length's count of the whole.
    const room = 3_000 - STORED_MARKER.length;
    const head = Math.ceil(room * 0.65);
    const stored = `${"😀".repeat(head)}${STORED_MARKER}${"😀".repeat(room - head)}`;
    const { projectContext } = buildAnalysisPrompt("Contract body", undefined, [
      doc("emoji", stored, { originalCharacterCount: 3_001 }),
      doc("whole", "📄".repeat(100)),
    ]);
    const [cut, whole] = projectContext.documents;
    expect(cut!.charactersTotal).toBe(3_001);
    // The prompt cuts by UTF-16 code units, so it holds 3,000 units of the excerpt: 1,500 emoji.
    expect(cut!.charactersRead).toBe(1_500);
    expect(cut!.truncated).toBe(true);
    expect(whole).toMatchObject({ charactersRead: 100, charactersTotal: 100, truncated: false });
  });

  it("is empty with no readable documents", () => {
    expect(buildAnalysisPrompt("Contract body").projectContext).toEqual({
      documents: [],
      notRead: 0,
    });
    expect(
      buildAnalysisPrompt("Contract body", undefined, [doc("blank", "   \n ")]).projectContext,
    ).toEqual({ documents: [], notRead: 0 });
  });
});

describe("finalizing the project context record", () => {
  const CONTRACT_ID = "11e3e947-f71f-4ecd-a901-adbf24edbb8a";
  const text = "The Customer pays 50 EUR each month.";
  const record: ProjectContextRecord = {
    documents: [
      {
        id: "doc-1",
        title: "Client brief",
        documentType: "brief",
        charactersRead: 3_000,
        charactersTotal: 41_200,
        truncated: true,
      },
    ],
    notRead: 2,
  };
  const modelResult = {
    ...mergeOutput(),
    project_context: {
      documents: [
        {
          id: "invented",
          title: "Invented",
          documentType: "brief",
          charactersRead: 1,
          charactersTotal: 1,
          truncated: false,
          text: "MODEL-SUPPLIED TEXT",
        },
      ],
      notRead: 0,
    },
  };

  it("stores the server's record in place of a model-supplied one", () => {
    const stored = finalizeAnalysisResult(modelResult, {
      id: CONTRACT_ID,
      text,
      projectContext: record,
    });
    expect(stored.project_context).toEqual(record);
  });

  it("stores no record for a contract in no project, whatever the model sends", () => {
    const stored = finalizeAnalysisResult(modelResult, { id: CONTRACT_ID, text });
    expect(stored).not.toHaveProperty("project_context");
    expect(JSON.stringify(stored)).not.toContain("MODEL-SUPPLIED TEXT");
  });

  it("keeps only the record's own fields", () => {
    const stored = finalizeAnalysisResult(mergeOutput(), {
      id: CONTRACT_ID,
      text,
      projectContext: {
        documents: [{ ...record.documents[0]!, text: "CONTEXT TEXT" } as never],
        notRead: 0,
      },
    });
    expect(JSON.stringify(stored.project_context)).not.toContain("CONTEXT TEXT");
    expect(stored.project_context?.documents[0]).toEqual(record.documents[0]);
  });

  it("stores an empty record for a project with no documents to read", () => {
    const stored = finalizeAnalysisResult(mergeOutput(), {
      id: CONTRACT_ID,
      text,
      projectContext: { documents: [], notRead: 0 },
    });
    expect(stored.project_context).toEqual({ documents: [], notRead: 0 });
  });
});

describe("analyzeText's project context record", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("PRIMARY_LLM_BASE_URL", "https://analysis.test/v1");
    vi.stubEnv("PRIMARY_LLM_API_KEY", "test-primary-key");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  const contextDocuments = [
    doc("brief", "", { ...storedExcerpt("h", "t", 41_200), title: "Client brief" }),
    doc("prior", "Prior agreement: a monthly fee of forty pounds.", { title: "Prior agreement" }),
  ];

  it("returns the record of the prompt it sent for a contract analysed in one call", async () => {
    const text = contractOf(20);
    const segments = contractAnalysisSegments(text);
    expect(segments).toHaveLength(1);
    const double = provider(segments, () => completed(sectionOutput(segments[0]!, {})));
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText(text, undefined, {
      contextDocuments,
      contextDocumentCount: 3,
    });

    expect(double.calls).toHaveLength(1);
    const sent = excerptsIn(double.calls[0]!.input);
    expect(answer.projectContext.documents.map((entry) => entry.charactersRead)).toEqual(
      sent.map((excerpt) => Array.from(excerpt.excerpt).length),
    );
    expect(answer.projectContext).toEqual(
      buildAnalysisPrompt(text, undefined, contextDocuments, undefined, 3).projectContext,
    );
    expect(answer.projectContext.notRead).toBe(1);
    expect(answer.result).not.toHaveProperty("project_context");
  });

  it("records the same context for a long contract, whose every section read it", async () => {
    const text = contractOf(400);
    const segments = contractAnalysisSegments(text);
    expect(segments.length).toBeGreaterThan(1);
    const double = provider(segments, (call) =>
      call.section === "merge"
        ? completed(mergeOutput())
        : completed(sectionOutput(double.segment(call), {})),
    );
    const { analyzeText } = await import("./analysis");

    const answer = await analyzeText(text, undefined, { contextDocuments });

    const expected = buildAnalysisPrompt(text, undefined, contextDocuments).projectContext;
    expect(answer.projectContext).toEqual(expected);
    expect(expected.documents.map((entry) => entry.id)).toEqual(["brief", "prior"]);
    for (const call of double.sectionCalls()) {
      expect(
        excerptsIn(call.input).map((excerpt) => Array.from(excerpt.excerpt).length),
      ).toEqual(expected.documents.map((entry) => entry.charactersRead));
    }
  });
});
