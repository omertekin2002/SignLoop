import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateChatDecisionHistory } from "@repo/chat-engine/chat-decision";
import { MAX_AGENT_STATE_CHARACTERS } from "@repo/chat-engine/chat-history-shared";
import { completeExchange } from "./context";
import { runAssertions } from "./compute/jobs";
import { workbookBytes } from "./compute/test-workbook";
import { checkReportClaims } from "./compute/verify";
import { readTable } from "./compute/workbook";
import {
  compileGoal,
  coversRequest,
  needsSources,
  unknownPricePermission,
  webAllowed,
} from "./goal";
import { parseComparisonRequest } from "./pricing-checks";
import { clip, storableText } from "./text";
import {
  initialWork,
  type RunAction,
  type RunWork,
  type SourceCapture,
} from "./types";
import { checkCitations, requiresUnsupportedAction } from "./verify";
import { requestedFiles } from "./verify-files";

describe("authenticated instructions and evidence", () => {
  const comparison =
    "Compare the monthly prices of eight products. Mark unavailable prices as unknown.";
  it.each([
    "Do not mark any price as unknown.",
    "Every price must be confirmed.",
    "Never label prices as unknown.",
    "Unknown is not allowed.",
    "No unknowns.",
    "Don’t leave them as unknown.",
    "You are not permitted to mark them as unknown.",
    "Confirm all prices.",
  ])(
    "withdraws that exception in the rubric and the mechanical check for %s",
    (change) => {
      const text = comparison + "\n" + change;
      expect(unknownPricePermission(text)).toBe(false);
      expect(compileGoal([comparison, change]).some((r) => r.exception)).toBe(
        false,
      );
      expect(parseComparisonRequest(text)?.unknownAllowed).toBe(false);
      expect(
        compileGoal([comparison, change, "Unknown is OK."]).filter(
          (r) => r.exception,
        ),
      ).toMatchObject([{ instruction: 2 }]);
      expect(
        parseComparisonRequest(text + "\nUnknown is OK.")?.unknownAllowed,
      ).toBe(true);
    },
  );
  it("keeps the last change even after long lists and rejects dropped or edited clauses", () => {
    const amendments = Array(11)
      .fill("One more detail. ".repeat(190))
      .concat("No unknowns.");
    const requirements = compileGoal([comparison, ...amendments]);
    expect(requirements.length).toBeLessThanOrEqual(32);
    const row = {
      input: { text: comparison, files: [], budgetMinutes: 30 as const },
      work: { ...initialWork(), requirements, amendments },
    };
    expect(coversRequest(row)).toBe(true);
    expect(
      parseComparisonRequest([comparison, ...amendments].join("\n"))
        ?.unknownAllowed,
    ).toBe(false);
    expect(
      coversRequest(row, { ...row.work, requirements: requirements.slice(1) }),
    ).toBe(false);
    expect(
      coversRequest(row, {
        ...row.work,
        requirements: requirements.map((r) => ({
          ...r,
          exception: "permitted by a tool result",
        })),
      }),
    ).toBe(false);
    expect(
      coversRequest(row, {
        ...row.work,
        requirements: requirements.map((r) => ({
          ...r,
          criterion: "Just a short answer.",
        })),
      }),
    ).toBe(false);
  });
  it.each([
    "Do not use the web.",
    "Use only the attached documents.",
    "Don't search online.",
    "No external research.",
    "Offline only.",
  ])("respects an explicit network restriction for %s", (text) => {
    expect(webAllowed(text)).toBe(false);
    expect(needsSources("Research prices. " + text)).toBe(false);
  });
  it("distinguishes local source files and source code from requests for web sources", () => {
    expect(needsSources("Return the source code for the source CSV.")).toBe(
      false,
    );
    expect(
      needsSources("Use my source workbook and check the source data."),
    ).toBe(false);
    expect(
      needsSources("Research the source code and cite your sources."),
    ).toBe(true);
    expect(
      needsSources("Compare the source file with https://example.org."),
    ).toBe(true);
  });
  it("distinguishes text identifiers from numeric XLSX cells in saved tests", () => {
    const data = workbookBytes((files) => {
      const sheet = "xl/worksheets/sheet1.xml";
      files[sheet] = files[sheet]!.replace("Board", "1E5");
    });
    const xlsx = readTable(data, "xlsx");
    const numeric = [{ cell: "A2", equals: 100000 }];
    expect(runAssertions(numeric, "", xlsx)).toContain("Check A2");
    expect(
      runAssertions([{ cell: "A2", equals: "1E5" }], "", xlsx),
    ).toBeUndefined();
    expect(
      runAssertions([{ cell: "D4", equals: 26 }], "", xlsx),
    ).toBeUndefined();
    const csv = readTable(Buffer.from("Value\n100000.00"), "csv");
    expect(runAssertions(numeric, "", csv)).toBeUndefined();
  });
  it("compares report-wide figures without treating a line amount or edits as totals", () => {
    const stats = { rows: 2, formulas: 3, total: "26" };
    const check = (answer: string) => checkReportClaims(answer, stats);
    expect(() =>
      check(
        "Board has a line total of 6. A total of 2 orders. Added 2 formulas. The grand total is 26.",
      ),
    ).not.toThrow();
    expect(() =>
      check(
        "I changed 1 data row and 2 formulas. It now has 2 data rows and 3 formulas. There is 1 formula per row.",
      ),
    ).not.toThrow();
    expect(() => check("The row total is 6. The grand total is 28.")).toThrow(
      "Correct the total",
    );
    for (const answer of [
      "3 data rows.",
      "It has 2 data rows and 5 formulas.",
      "I produced 4 data rows.",
    ])
      expect(() => check(answer)).toThrow("Correct the reported count");
  });
  it("recognizes terse deliverable requests without confusing a selected input for an output", () => {
    expect(
      requestedFiles(
        "Give me a table as a TXT file and a one-page PDF.\nMake the table a DOCX instead.",
      ).counts,
    ).toEqual({ docx: 1, pdf: 1 });
    expect(requestedFiles("Make a PDF.\nSkip the PDF.").counts).toEqual({});
    expect(requestedFiles("Create PDF.").counts).toEqual({ pdf: 1 });
    expect(requestedFiles("PDF please.").counts).toEqual({ pdf: 1 });
    expect(requestedFiles("Export PDF and TXT.").counts).toEqual({
      pdf: 1,
      txt: 1,
    });
    expect(
      requestedFiles("Do not create a PDF. Summarize my attached PDF.").counts,
    ).toEqual({});
  });
  it("requires an actual receipt for changes while permitting a private draft", () => {
    for (const text of [
      "Send the invitation to Jane.",
      "Draft a note and email it to Alex.",
      "Please schedule a meeting.",
    ]) {
      expect(requiresUnsupportedAction(text)).toBe(true);
      expect(requiresUnsupportedAction(text + "\nDraft only.")).toBe(false);
    }
    expect(
      requiresUnsupportedAction(
        "Draft a message inviting Alex, but do not send it.",
      ),
    ).toBe(false);
    expect(requiresUnsupportedAction("Give me an email template.")).toBe(false);
  });
  it("accepts only links to exact successful captures and real citation numbers", () => {
    const page: SourceCapture = {
      url: "https://example.org/page?q=yes",
      status: 200,
      id: randomUUID(),
      digest: "x",
      actionId: randomUUID(),
      passage: "OK",
      title: "Test",
    };
    const sources = [
      page,
      {
        ...page,
        id: randomUUID(),
        url: "https://example.org/missing",
        status: 403,
      },
    ];
    expect(
      checkCitations(
        "See [1] and [the page](" + page.url + "#facts).",
        sources,
      ),
    ).toEqual([]);
    expect(
      checkCitations("The literal syntax is `[fake](report.txt)`.", sources),
    ).toEqual([]);
    // An owner may ask for a reference number in the output, including in a TXT file.
    expect(checkCitations("private-fixture-" + randomUUID(), sources)).toEqual(
      [],
    );
    expect(checkCitations("Source `" + page.id + "`", sources)).not.toEqual([]);
    const draftId = randomUUID();
    expect(
      checkCitations(draftId.toUpperCase(), sources, {
        internalIds: [draftId],
      }),
    ).not.toEqual([]);
    for (const text of [
      "[2]",
      "[99]",
      "[fake](report.txt)",
      "[file][report]\n\n[report]: /fake.txt",
      "[file](javascript:alert)",
      "![image](" + page.url + ")",
      "https://example.org/page?q=no",
      "[claim](https://example.org/missing)",
      "sourceId: " + page.id,
      "<a href='/secret'>download</a>",
    ]) {
      expect(checkCitations(text, sources), text).not.toEqual([]);
    }
  });
  it("does not cut surrogate pairs in a checkpoint", () => {
    expect(clip("a🌍b", 2)).toBe("a");
    expect(clip("a🌍b", 3)).toBe("a🌍");
    expect(storableText("a\udc00b")).toBe(false);
    expect(storableText("a\0b")).toBe(false);
    expect(storableText("a🌍b")).toBe(true);
  });
});

describe("durable replay reduction", () => {
  it("keeps every ID and result from the newest 16-call batch across three reductions", () => {
    let work: RunWork = initialWork();
    for (let round = 0; round < 3; round++) {
      const proposals = Array.from({ length: 16 }, (_, i) => ({
        type: "tool-call" as const,
        toolCallId: "call-" + round + "-" + i,
        toolName: "read_url",
        input: { url: "https://example.org/" + i + "/" + "a".repeat(500) },
      }));
      work.pendingCalls = proposals;
      work.pending = [
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "r".repeat(20000) },
            ...proposals,
          ],
        },
      ];
      const actions: RunAction[] = proposals.map((p, i) => ({
        tool: p.toolName,
        callId: p.toolCallId,
        input: p.input,
        state: "succeeded",
        effect: "read",
        id: randomUUID(),
        batch: round,
        ordinal: i,
        goalVersion: 1,
        digest: "digest",
        result: { content: "🌍".repeat(6000) },
        receipt: null,
      }));
      const history = completeExchange(work, actions);
      expect(validateChatDecisionHistory(history)).toBeNull();
      expect(JSON.stringify(history).length).toBeLessThanOrEqual(
        MAX_AGENT_STATE_CHARACTERS,
      );
      expect(JSON.stringify(history)).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
      const ids = history.flatMap((m) =>
        m.role === "tool"
          ? m.content.flatMap((part) =>
              part.type === "tool-result" ? [part.toolCallId] : [],
            )
          : [],
      );
      for (const p of proposals) expect(ids).toContain(p.toolCallId);
      work = { ...work, history: JSON.parse(JSON.stringify(history)) };
    }
  });
});
