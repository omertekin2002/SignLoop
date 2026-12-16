import { describe, expect, it } from "vitest";
import { compileGoal } from "./goal";
import {
  NOTE_LIMITS,
  NOTE_TEXT,
  codeSpan,
  escapeMarkdown,
  recordNote,
  replyNotes,
  validNote,
} from "./notes";
import { VERIFIERS } from "./records";
import { initialWork, type CheckRecord, type RunWork } from "./types";

describe("validNote", () => {
  it.each([
    "See https://example.com for the rule.",
    "Check ftp://files.example.org first.",
    "Prices come from www.example.",
    "Prices come from slotwise.example today.",
    "Rates follow example.com/pricing rules.",
    "Read [the page](https://example.com).",
    "Read [the page](notes) first.",
    "Shown as ![chart](x).",
    "Bold <b>prices</b> only.",
    "Use <script>alert(1)</script> nowhere.",
    "Run 0f8fad5b-d9cb-469f-a165-70867728950e again.",
    "Use `monthly` prices.",
    "Bad \u0000 byte.",
    "Lone \ud800 surrogate.",
    "ab",
    "x".repeat(241),
  ])("refuses %j", (text) => {
    expect(validNote(text)).toBe(false);
  });

  it.each([
    "Dates are written as day, month and year.",
    "Prices are rounded to two decimals, e.g. 9.50 USD.",
    "The table lists products A to Z.",
    "Totals use 12 seats; per-seat prices are multiplied.",
    "x".repeat(240),
  ])("accepts %j", (text) => {
    expect(validNote(text)).toBe(true);
  });
});

describe("recordNote", () => {
  const empty: Pick<RunWork, "assumptions" | "improvements"> = {
    assumptions: [],
  };

  it("appends, deduplicates without regard to case and folds whitespace", () => {
    const first = recordNote(
      empty,
      "assumption",
      "  Dates   use the day first. ",
    );
    expect(first).toEqual({
      ok: true,
      added: true,
      message: "Recorded an assumption",
      change: { assumptions: ["Dates use the day first."] },
    });
    const again = recordNote(
      { assumptions: ["Dates use the day first."] },
      "assumption",
      "DATES USE THE DAY FIRST.",
    );
    expect(again).toEqual({
      ok: true,
      added: false,
      message: "Recorded an assumption",
      change: { assumptions: ["Dates use the day first."] },
    });
    expect(recordNote(empty, "improvement", "Add a yearly column.")).toEqual({
      ok: true,
      added: true,
      message: "Noted an optional idea",
      change: { improvements: ["Add a yearly column."] },
    });
  });

  it("refuses links and identifiers with the kind's own message", () => {
    expect(recordNote(empty, "assumption", "Use https://example.com.")).toEqual(
      {
        ok: false,
        refusal:
          "Write the assumption as plain text without links or identifiers.",
      },
    );
    expect(recordNote(empty, "improvement", "Use `code` here.")).toEqual({
      ok: false,
      refusal: "Write the idea as plain text without links or identifiers.",
    });
  });

  it("caps assumptions at 8 and ideas at 5, but still accepts a duplicate", () => {
    const assumptions = Array.from(
      { length: 8 },
      (_, i) => `Assumption number ${i}.`,
    );
    const improvements = Array.from(
      { length: 5 },
      (_, i) => `Idea number ${i}.`,
    );
    expect(NOTE_LIMITS).toMatchObject({ assumptions: 8, improvements: 5 });
    expect(
      recordNote({ assumptions }, "assumption", "One more assumption."),
    ).toEqual({
      ok: false,
      refusal: NOTE_TEXT.assumptionsFull,
    });
    expect(NOTE_TEXT.assumptionsFull).toBe(
      "You have recorded the most assumptions this task allows.",
    );
    expect(
      recordNote(
        { assumptions: [], improvements },
        "improvement",
        "One more idea.",
      ),
    ).toEqual({
      ok: false,
      refusal: "You have recorded the most ideas this task allows.",
    });
    expect(
      recordNote({ assumptions }, "assumption", "assumption number 3."),
    ).toMatchObject({
      ok: true,
      added: false,
    });
    expect(
      recordNote(
        { assumptions: assumptions.slice(0, 7) },
        "assumption",
        "The eighth one.",
      ),
    ).toMatchObject({
      ok: true,
      added: true,
    });
  });
});

describe("escaping", () => {
  it("escapes inline Markdown and folds newlines", () => {
    expect(escapeMarkdown("a\\b *c* _d_ [e] <f> #g |h| ~i~ `j`\n\nk")).toBe(
      "a\\\\b \\*c\\* \\_d\\_ \\[e\\] \\<f\\> \\#g \\|h\\| \\~i\\~ \\`j\\` k",
    );
  });

  it("escapes dollar signs, which chat replies render as math", () => {
    expect(escapeMarkdown("$10 per seat, not $12")).toBe(
      "\\$10 per seat, not \\$12",
    );
    expect(
      replyNotes(
        {
          ...initialWork(),
          assumptions: ["Prices shown as $10 per seat, not $12."],
          improvements: ["Render $\\Huge x$ larger."],
        },
        1,
        false,
      ),
    ).toEqual([
      "_Assumptions:_ Prices shown as \\$10 per seat, not \\$12.",
      "_Optional ideas, not done:_ Render \\$\\\\Huge x\\$ larger.",
    ]);
  });

  it("turns a criterion into a bounded code span", () => {
    expect(codeSpan("Use `monthly`\nprices.", 120)).toBe(
      "`Use monthly prices.`",
    );
    expect(codeSpan("x".repeat(200), 120)).toBe("`" + "x".repeat(120) + "`");
    expect(codeSpan(" ` ", 120)).toBe("");
  });
});

describe("replyNotes", () => {
  const poem = compileGoal(["Write a two-line poem. Mention a river."]);
  const base: RunWork = { ...initialWork(), requirements: poem };

  it("lists assumptions, ideas and the requirements only the reviewer judged", () => {
    expect(
      replyNotes(
        {
          ...base,
          assumptions: ["Lines rhyme loosely.", "The river is unnamed"],
          improvements: ["Add a third line;", "Title it *Flow*"],
        },
        1,
        false,
      ),
    ).toEqual([
      "_Assumptions:_ Lines rhyme loosely; The river is unnamed.",
      "_Optional ideas, not done:_ Add a third line; Title it \\*Flow\\*.",
      "_Reviewed for:_ `Write a two-line poem.` · `Mention a river.`",
    ]);
    expect(replyNotes(base, 1, false)).toEqual([
      "_Reviewed for:_ `Write a two-line poem.` · `Mention a river.`",
    ]);
  });

  it("leaves out requirements a record vouched for in the latest verification", () => {
    const record = (requirementId: string, seq: number): CheckRecord => ({
      requirementId,
      subject: "sources",
      family: "evidence",
      goalVersion: 2,
      inputDigest: "i",
      outputs: [],
      outputDigest: "o",
      verifier: VERIFIERS.evidence,
      result: "passed",
      evidence: [],
      feedback: "Read.",
      seq,
    });
    const work: RunWork = {
      ...base,
      coverage: [
        {
          key: "sources",
          kind: "sources",
          words: "w",
          check: "c",
          requirementId: poem[0]!.id,
          by: "check",
        },
        {
          key: "recipient:ana",
          kind: "recipient",
          words: "w",
          check: "c",
          requirementId: poem[1]!.id,
          by: "review",
        },
      ],
      records: [record(poem[0]!.id, 4)],
      // checkSeq was 3 when the latest verification began; it wrote seq 4.
      verifiedSeq: 3,
    };
    expect(replyNotes(work, 2, false)).toEqual([
      "_Reviewed for:_ `Mention a river.`",
    ]);
    // A record from before the latest verification vouches for nothing.
    expect(replyNotes({ ...work, verifiedSeq: 4 }, 2, false)).toEqual([
      "_Reviewed for:_ `Write a two-line poem.` · `Mention a river.`",
    ]);
    // Nor does a record of an earlier goal version.
    expect(replyNotes(work, 3, false)).toHaveLength(1);
    expect(replyNotes(work, 3, false)[0]).toContain("Write a two-line poem.");
  });

  it("adds nothing to a calendar reply", () => {
    expect(
      replyNotes(
        { ...base, assumptions: ["A."], improvements: ["B."] },
        1,
        true,
      ),
    ).toEqual([]);
  });

  it("skips empty sections", () => {
    expect(
      replyNotes(
        { ...initialWork(), assumptions: ["...", " "], improvements: [] },
        1,
        false,
      ),
    ).toEqual([]);
  });
});
