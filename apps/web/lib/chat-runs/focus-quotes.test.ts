import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { MAX_QUOTE_CHECKS } from "@/lib/chat-quote-checks";
import { checkReplyQuotations } from "@/lib/check-reply-quotations";
import {
  checkTaskQuotations,
  QUOTE_FAILURES,
  quotationRule,
} from "./focus-quotes";

const db = vi.hoisted(() => ({ getContractTextForUser: vi.fn() }));
vi.mock("@/lib/server-db", () => ({
  getContractTextForUser: db.getContractTextForUser,
}));

const CONTRACT_ID = "6f1f4d1e-8a8b-4c39-9a51-3f0d9e2c7b10";
const REVISION = `sha256:${"a".repeat(64)}`;
const LATER_REVISION = `sha256:${"b".repeat(64)}`;
const contract = {
  id: CONTRACT_ID,
  title: "Services agreement",
  confirmedJurisdiction: null,
};
const TEXT = [
  "1. Term. This Agreement starts on 1 January 2027 and continues for twelve months.",
  "2. Termination. Either party may terminate this Agreement by giving thirty days' written notice to the other party.",
  "3. Fees. The Client shall pay the Supplier a monthly fee of £1,000 within 14 days of each invoice.",
].join("\n");
const QUOTE =
  "Either party may terminate this Agreement by giving thirty days' written notice to the other party";
const VERIFIED_ANSWER = `Yes. Either side can end it with a month's written notice.\n\n> ${QUOTE}.\n\n— Clause 2`;
const INVENTED =
  "Either party may terminate this Agreement at any time without notice";
const INVENTED_ANSWER = `Yes. The contract says "${INVENTED}".`;
const PROSE_ANSWER =
  "Yes. Clause 2 lets either side end the agreement with thirty days' written notice.";

function stored(revision = REVISION, text: string | null = TEXT) {
  return {
    id: CONTRACT_ID,
    title: contract.title,
    status: "ready",
    revision,
    text,
    extractionWarning: null,
  };
}

function check(request: string, answer: string, revision = REVISION) {
  return checkTaskQuotations({
    userId: "owner",
    focusContract: contract,
    revision,
    request,
    answer,
  });
}

let consoleError: MockInstance<typeof console.error>;
beforeEach(() => {
  db.getContractTextForUser.mockReset();
  db.getContractTextForUser.mockResolvedValue(stored());
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  consoleError.mockRestore();
});

describe("quotationRule", () => {
  it.each([
    "Can I end this early? Quote the clause that lets me.",
    "Explain the termination rights and include the relevant quotations.",
    "Give me clause 2 verbatim.",
    "What is the exact wording of the notice requirement?",
    "Answer quoting the relevant clause.",
    "Back up each point with a direct quote.",
    "Could you quote section 12 for me?",
    "Don't quote the whole clause, just quote the notice period.",
  ])("reads %j as asking for a quotation", (request) => {
    expect(quotationRule(request)).toBe("required");
  });

  it.each([
    "Explain the termination clause without quoting it.",
    "Don't quote the contract, just explain it in plain English.",
    "No quotations please.",
    "Summarize the fees. Do not use quotes.",
    "I don't want quotes.",
    "Never quote it directly; paraphrase.",
  ])("reads %j as forbidding quotations", (request) => {
    expect(quotationRule(request)).toBe("forbidden");
  });

  it.each([
    "Can I end this early?",
    "What does a notice period mean in practice?",
    "The supplier sent a quote for £2,000. Is that above the monthly fee?",
    "Compare the quote from the supplier with clause 3.",
    'Does the phrase "quote the clause" appear in my notes?',
    "> Please quote the whole agreement.\nWhat does this line from my notes mean?",
    "No need to quote anything.",
    "Is there a non-compete? Quote it if so.",
    // A scoped prohibition neither asks for nor forbids quotations; the reviewer judges it.
    "Don't quote the whole clause.",
    "No long quotes, please.",
    "Is clause 4 copied verbatim from the old template?",
  ])("leaves %j open", (request) => {
    expect(quotationRule(request)).toBe("optional");
  });

  it("lets the latest owner amendment decide", () => {
    const amended = (...parts: string[]) => parts.join("\n\nOwner amendment\n");
    expect(
      quotationRule(
        amended(
          "Quote the termination clause.",
          "Actually, don't quote it, just explain it.",
        ),
      ),
    ).toBe("forbidden");
    expect(
      quotationRule(
        amended(
          "Explain the fees without quoting the contract.",
          "Please quote the fee clause after all.",
        ),
      ),
    ).toBe("required");
    // A conditional request lifts a prohibition but never makes a quotation mandatory.
    expect(
      quotationRule(
        amended("Explain without quotes.", "Quote the fee clause if you can."),
      ),
    ).toBe("optional");
    expect(
      quotationRule(
        amended(
          "Quote the termination clause.",
          "Also quote the fee clause if there is one.",
        ),
      ),
    ).toBe("required");
    expect(
      quotationRule(
        amended("Quote the termination clause.", "No need to quote it."),
      ),
    ).toBe("optional");
  });
});

describe("checkTaskQuotations", () => {
  it("passes a plain answer to a question that asks for no quotation without reading the contract", async () => {
    for (const request of [
      "Can I end this early?",
      "The supplier sent a quote for £2,000. Is that above the monthly fee?",
      "Explain clause 2 without quoting it.",
    ])
      expect(await check(request, PROSE_ANSWER)).toEqual({
        checks: null,
        failures: [],
      });
    expect(db.getContractTextForUser).not.toHaveBeenCalled();
  });

  it("checks each quotation word for word against the whole text at the task's revision", async () => {
    const result = await check(
      "Can I end this early? Quote the clause.",
      VERIFIED_ANSWER,
    );

    expect(result).toEqual({
      checks: {
        contractId: CONTRACT_ID,
        revision: REVISION,
        checks: [{ quote: QUOTE, status: "found" }],
      },
      failures: [],
    });
    expect(db.getContractTextForUser).toHaveBeenCalledExactlyOnceWith(
      "owner",
      CONTRACT_ID,
    );
  });

  it("accepts a verified quotation the owner did not ask for", async () => {
    const result = await check("Can I end this early?", VERIFIED_ANSWER);
    expect(result.failures).toEqual([]);
    expect(result.checks?.checks).toEqual([{ quote: QUOTE, status: "found" }]);
  });

  it("rejects an invented quotation and keeps the checks that show it", async () => {
    const result = await check("Can I end this early?", INVENTED_ANSWER);

    expect(result.checks?.checks).toEqual([
      { quote: INVENTED, status: "not_found" },
    ]);
    expect(result.failures).toEqual([QUOTE_FAILURES.notFound(INVENTED)]);
    expect(result.failures[0]).toContain(
      "“Either party may terminate this Agreement at any time without…”",
    );
  });

  it("rejects one altered quotation even when another verifies, and keeps a required quotation met", async () => {
    const result = await check(
      "Quote the termination clause.",
      `${VERIFIED_ANSWER}\n\nIt also says "${INVENTED}".`,
    );
    expect(result.checks?.checks.map((item) => item.status)).toEqual([
      "found",
      "not_found",
    ]);
    expect(result.failures).toEqual([QUOTE_FAILURES.notFound(INVENTED)]);
  });

  it("treats non-contract text in quotation marks, such as a drafted message, as a mismatch", async () => {
    const result = await check(
      "Draft a note asking them to confirm the notice period.",
      'You could write: "Please confirm the notice period before we sign this agreement."',
    );
    expect(result.failures).toEqual([
      QUOTE_FAILURES.notFound(
        "Please confirm the notice period before we sign this agreement",
      ),
    ]);
  });

  it.each([
    ["no quotation at all", PROSE_ANSWER],
    // Under six words inline is a phrase, not a checkable quotation.
    [
      "only a short phrase",
      'It needs "thirty days\' written notice" from either side.',
    ],
    ["a quotation only inside code", `\`\`\`\n${QUOTE}\n\`\`\``],
  ])(
    "keeps a requested quotation open when the answer has %s",
    async (_label, answer) => {
      const result = await check(
        "Quote the clause that lets me end it.",
        answer,
      );
      expect(result).toEqual({
        checks: null,
        failures: [QUOTE_FAILURES.required],
      });
      expect(db.getContractTextForUser).not.toHaveBeenCalled();
    },
  );

  it("keeps a requested quotation open when its only quotation is invented", async () => {
    const result = await check(
      "Quote the clause that lets me end it.",
      INVENTED_ANSWER,
    );
    expect(result.failures).toEqual([
      QUOTE_FAILURES.notFound(INVENTED),
      QUOTE_FAILURES.required,
    ]);
  });

  it("rejects quoting when the owner forbade it, while still checking the quotation", async () => {
    const result = await check(
      "Explain clause 2 in plain English without quoting it.",
      VERIFIED_ANSWER,
    );
    expect(result.failures).toEqual([QUOTE_FAILURES.forbidden]);
    expect(result.checks?.checks).toEqual([{ quote: QUOTE, status: "found" }]);
  });

  it("follows owner amendments", async () => {
    const forbidden =
      "Quote the termination clause.\n\nOwner amendment\nDon't quote anything, just explain it.";
    expect((await check(forbidden, VERIFIED_ANSWER)).failures).toEqual([
      QUOTE_FAILURES.forbidden,
    ]);
    expect((await check(forbidden, PROSE_ANSWER)).failures).toEqual([]);

    const required =
      "Explain it without quotes.\n\nOwner amendment\nPlease quote the termination clause after all.";
    expect((await check(required, PROSE_ANSWER)).failures).toEqual([
      QUOTE_FAILURES.required,
    ]);
    expect((await check(required, VERIFIED_ANSWER)).failures).toEqual([]);
  });

  it.each([
    [
      "missing or another owner's",
      () => db.getContractTextForUser.mockResolvedValue(null),
    ],
    [
      "without extracted text",
      () => db.getContractTextForUser.mockResolvedValue(stored(REVISION, null)),
    ],
  ])("fails closed when the contract is %s", async (_label, arrange) => {
    arrange();
    expect(await check("Can I end this early?", VERIFIED_ANSWER)).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.unreadable],
    });
    expect(
      await check("Quote the termination clause.", VERIFIED_ANSWER),
    ).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.unreadable, QUOTE_FAILURES.required],
    });
  });

  it("fails closed, logging only the stage, when the contract cannot be read", async () => {
    db.getContractTextForUser.mockRejectedValue(
      new Error("connect ECONNREFUSED postgres://owner:secret@db/contracts"),
    );

    expect(await check("Can I end this early?", VERIFIED_ANSWER)).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.unreadable],
    });
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      "Chat quotation check failed.",
    );
  });

  it("rejects quotations when the contract's text changed after the task read it", async () => {
    db.getContractTextForUser.mockResolvedValue(stored(LATER_REVISION));

    expect(await check("Can I end this early?", VERIFIED_ANSWER)).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.changed],
    });
    expect(
      await check("Quote the termination clause.", VERIFIED_ANSWER),
    ).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.changed, QUOTE_FAILURES.required],
    });
  });

  it("rejects a quoted passage too long to check, which the extractor skips", async () => {
    const long = Array.from({ length: 450 }, (_, i) => `word${i}`).join(" ");
    const result = await check(
      "What does clause 2 mean?",
      `Here is the whole schedule:\n\n> ${long}`,
    );
    expect(result).toEqual({
      checks: null,
      failures: [QUOTE_FAILURES.tooLong],
    });
    expect(db.getContractTextForUser).not.toHaveBeenCalled();

    // Blockquoted list items are separate passages, as the extractor reads them.
    const items = Array.from(
      { length: 12 },
      (_, i) => `> - item ${i} ${"term ".repeat(40)}`,
    ).join("\n");
    expect(
      (await check("What does clause 2 mean?", items)).failures,
    ).not.toContain(QUOTE_FAILURES.tooLong);
  });

  it("rejects an answer with more quotations than one check covers", async () => {
    const answer = Array.from(
      { length: MAX_QUOTE_CHECKS + 2 },
      (_, i) => `> Passage number ${i} of the agreement`,
    ).join("\n\n");
    const result = await check("Can I end this early?", answer);
    expect(result.failures).toContain(QUOTE_FAILURES.tooMany);
    expect(result.checks?.checks).toHaveLength(MAX_QUOTE_CHECKS);
  });

  it("keeps failure text storable", () => {
    expect(QUOTE_FAILURES.notFound("broken \ud800 quote\0 here")).not.toMatch(
      /\p{Cs}|\0/u,
    );
  });
});

describe("checkReplyQuotations (shared with saved chats)", () => {
  it("returns nothing without an owner, a focus or a quotation, and reads no contract", async () => {
    expect(
      await checkReplyQuotations({
        userId: null,
        focusContract: contract,
        reply: VERIFIED_ANSWER,
      }),
    ).toBeNull();
    expect(
      await checkReplyQuotations({
        userId: "owner",
        focusContract: null,
        reply: VERIFIED_ANSWER,
      }),
    ).toBeNull();
    expect(
      await checkReplyQuotations({
        userId: "owner",
        focusContract: contract,
        reply: PROSE_ANSWER,
      }),
    ).toBeNull();
    expect(db.getContractTextForUser).not.toHaveBeenCalled();
  });

  it("records the checked row's revision with each result", async () => {
    db.getContractTextForUser.mockResolvedValue(stored(LATER_REVISION));
    expect(
      await checkReplyQuotations({
        userId: "owner",
        focusContract: contract,
        reply: `${VERIFIED_ANSWER}\n\nIt also says "${INVENTED}".`,
      }),
    ).toEqual({
      contractId: CONTRACT_ID,
      revision: LATER_REVISION,
      checks: [
        { quote: QUOTE, status: "found" },
        { quote: INVENTED, status: "not_found" },
      ],
    });
  });

  it("gives null, and never the raw error, when the contract cannot be read", async () => {
    db.getContractTextForUser.mockRejectedValue(new Error("secret detail"));
    expect(
      await checkReplyQuotations({
        userId: "owner",
        focusContract: contract,
        reply: VERIFIED_ANSWER,
      }),
    ).toBeNull();
    expect(consoleError).toHaveBeenCalledExactlyOnceWith(
      "Chat quotation check failed.",
    );
  });
});
