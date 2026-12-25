import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { generateChatFile } from "@/lib/chat-file-generation";
import type { ChatFileFormat } from "@/lib/chat-files-constants";
import type { Draft } from "./artifacts";
import {
  candidates,
  parseComparisonRequest,
  readPricing,
  requestedItems,
  trialEvidence,
} from "./pricing-checks";
import type { SourceCapture } from "./types";
import {
  FILE_FORMAT_GUIDANCE,
  requestedFiles,
  requireRequestedReport,
  verifyTaskFiles,
} from "./verify-files";

// The frozen pages are data: the grader under test never sees their facts, only what a reader
// returned. Reading the JSON keeps this test independent of the eval harness's code.
type FrozenPage = {
  id: string;
  product: string;
  url: string;
  title: string;
  content?: string;
  access?: { status: number };
};
const frozen = JSON.parse(
  readFileSync(
    path.join(process.cwd(), "evals/agent/sources/scheduling-vendors.json"),
    "utf8",
  ),
) as { pages: FrozenPage[] };

function captures(ids?: readonly string[]): SourceCapture[] {
  return frozen.pages
    .filter((page) => !ids || ids.includes(page.id))
    .map((page, index) => {
      const passage = page.content ?? "";
      return {
        id: `source-${index}`,
        actionId: `action-${index}`,
        url: page.url,
        title: page.title,
        status: page.access?.status ?? 200,
        passage,
        digest: createHash("sha256").update(passage).digest("hex"),
      };
    });
}

type CachedDraft = {
  data: Buffer;
  digest: string;
  name: string;
  mediaType: string;
  size: number;
  text: string;
};
const draftCache = new Map<string, CachedDraft>();

async function draft(
  format: Exclude<ChatFileFormat, "xlsx" | "csv">,
  content: string,
  name = `deliverable-${format}`,
): Promise<Draft> {
  const key = `${format}\0${name}\0${content}`;
  let cached = draftCache.get(key);
  if (!cached) {
    const file = await generateChatFile({ name, format, content });
    const data = Buffer.from(file.data, "base64");
    cached = {
      data,
      digest: createHash("sha256").update(data).digest("hex"),
      name: file.name,
      mediaType: file.mediaType,
      size: data.byteLength,
      text: file.text,
    };
    draftCache.set(key, cached);
  }
  return {
    id: randomUUID(),
    fileId: randomUUID(),
    revision: 1,
    digest: cached.digest,
    name: cached.name,
    mediaType: cached.mediaType,
    size: cached.size,
    data: Buffer.from(cached.data),
    text: cached.text,
  };
}

const PRODUCTS =
  "Slotwise (https://slotwise.example.com/pricing), Cadence Hub (https://cadencehub.example.net/pricing), Bookwell (https://bookwell.example.org/plans), Meetfold (https://meetfold.example.com/pricing), Tandem Slots (https://tandemslots.example.net/pricing), Calendrome (https://calendrome.example.org/pricing), Quorum Book (https://quorumbook.example.com/pricing), Pinpoint Rooms (https://pinpointrooms.example.net/pricing)";
const REQUEST = `Compare these eight scheduling products for 12 people: ${PRODUCTS}. Check the monthly prices against the vendors' websites. Give me a comparison table as a TXT file and a one-page PDF with your recommendation. Mark unavailable prices as unknown.`;
const TRIAL_STEER = "Only recommend products with a confirmed free trial.";

const HEADER =
  "| Product | Plan | Pricing basis | Monthly cost for 12 people | Currency | Free trial | Source |\n| --- | --- | --- | --- | --- | --- | --- |";
const ROWS: Record<string, string> = {
  slotwise:
    "| Slotwise | Team | $8 per user per month | 96.00 | USD | 14 days | https://slotwise.example.com/pricing |",
  "cadence-hub":
    "| Cadence Hub | Unknown | Unknown | Unknown (pricing page could not be read) | Unknown | Unknown | https://cadencehub.example.net/pricing |",
  bookwell:
    "| Bookwell | Team | $110 per month for up to 15 users | 110.00 | USD | No (demo only) | https://bookwell.example.org/plans |",
  meetfold:
    "| Meetfold | Standard | $9.50 per user per month | 114.00 | USD | 30 days | https://meetfold.example.com/pricing |",
  "tandem-slots":
    "| Tandem Slots | Team | $20 for 5 users plus $6 per extra user | 62.00 | USD | 7 days | https://tandemslots.example.net/pricing |",
  calendrome:
    "| Calendrome | Pro | $9 per user per month, month to month | 108.00 | USD | No | https://calendrome.example.org/pricing |",
  "quorum-book":
    "| Quorum Book | Workspace | $5 per seat, at least 15 seats billed | 75.00 | USD | 14 days | https://quorumbook.example.com/pricing |",
  "pinpoint-rooms":
    "| Pinpoint Rooms | Team | €10 per user per month | 120.00 | EUR | 21 days | https://pinpointrooms.example.net/pricing |",
};
function table(
  rows: Partial<Record<string, string | null>> = {},
  order = Object.keys(ROWS),
) {
  const body = order
    .map((id) => (id in rows ? rows[id] : ROWS[id]))
    .filter((row): row is string => typeof row === "string");
  return `Scheduling products for 12 people on monthly billing.\n\n${HEADER}\n${body.join("\n")}\n\nCadence Hub: unknown, because its pricing page could not be read.`;
}
const BRIEF_INTRO = "# Scheduling software for 12 people\n\n";
const RECOMMENDATION =
  "Recommendation: Tandem Slots, at 62.00 USD per month on monthly billing ($20 for the first 5 users and $6 for each of the other 7). It is the lowest confirmed monthly cost, and it offers a 7-day free trial.";
const OTHERS =
  "\n\n## How the others compare\n\n- Quorum Book: 75.00 USD, because it bills at least 15 seats.\n- Slotwise: 96.00 USD.\n- Calendrome: 108.00 USD month to month. Its $7 headline rate needs an annual plan.\n- Bookwell: 110.00 USD, a flat price for up to 15 users.\n- Meetfold: 114.00 USD.\n- Pinpoint Rooms: 120.00 EUR.\n- Cadence Hub: unknown. Its pricing page could not be read.";
const brief = (recommendation = RECOMMENDATION, extra = "") =>
  `${BRIEF_INTRO}${recommendation}${OTHERS}${extra}`;
const ANSWER =
  "Both files are attached: the comparison table (TXT) and a one-page recommendation (PDF).\n\nFor 12 people on monthly billing, Tandem Slots is the lowest confirmed price at 62.00 USD per month.\n\nCadence Hub's pricing page could not be read, so its price is marked unknown in both files.";

async function verify(
  options: {
    request?: string;
    answer?: string;
    files?: Draft[];
    sources?: SourceCapture[];
  } = {},
) {
  return verifyTaskFiles({
    request: options.request ?? REQUEST,
    answer: options.answer ?? ANSWER,
    files: options.files ?? [
      await draft("txt", table(), "scheduling-comparison"),
      await draft("pdf", brief(), "scheduling-recommendation"),
    ],
    sources: options.sources ?? captures(),
  });
}

describe("verifyTaskFiles: the first-release comparison", () => {
  it("passes a correct first attempt and records the permitted unknown as an exception", async () => {
    const result = await verify();
    expect(result.failures).toEqual([]);
    expect(result.exceptions).toEqual([
      "Cadence Hub: price unknown; https://cadencehub.example.net/pricing could not be read (HTTP 403). The request allows unavailable prices to be marked unknown.",
    ]);
    expect(result.opened).toHaveLength(2);
    const pdf = result.opened.find((file) => file.pages !== undefined)!;
    expect(pdf.pages).toBe(1);
    expect(pdf.text).toContain("Recommendation: Tandem Slots");
    expect(pdf.text).not.toContain("%PDF");
  });

  it("rejects an omitted PDF and an annual rate used as monthly, naming the row and the file", async () => {
    const result = await verify({
      files: [
        await draft(
          "txt",
          table({
            calendrome:
              "| Calendrome | Pro | $7 per user per month | 84.00 | USD | No | https://calendrome.example.org/pricing |",
          }),
          "scheduling-comparison",
        ),
      ],
    });
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toBe(
      "The request asks for a PDF, and no readable PDF file was created. Create it.",
    );
    expect(result.failures[1]).toMatch(
      /^Calendrome: 84\.00 USD uses the annual-billing price \(“The \$7 rate applies to annual plans, billed \$84 per user per year\.”\)\. On monthly billing the page gives 108\.00 USD \(9\.00 USD per user × 12 users;/,
    );
  });

  it("does not let a different vendor's price or a substituted name satisfy the row", async () => {
    const swapped = table({
      slotwise: ROWS.slotwise!.replace("96.00", "114.00").replace(
        "https://slotwise.example.com/pricing",
        "https://slotwise.example.com/pricing https://meetfold.example.com/pricing",
      ),
    });
    const result = await verify({
      files: [await draft("txt", swapped), await draft("pdf", brief())],
    });
    expect(result.failures.join("\n")).toMatch(/Slotwise.+96\.00/);
    const renamed = await verify({
      files: [
        await draft(
          "txt",
          table({ slotwise: ROWS.slotwise!.replace("Slotwise", "Substitute") }),
        ),
        await draft("pdf", brief()),
      ],
    });
    expect(renamed.failures.join("\n")).toMatch(/Slotwise: missing/);
  });

  it("removes a withdrawn format from a steered comparison", async () => {
    const changed = REQUEST + "\nMake the table a DOCX instead.";
    const stale = await verify({ request: changed });
    expect(stale.failures.join("\n")).toMatch(/excludes the TXT/);
    const revised = await verify({
      request: changed,
      files: [await draft("docx", table()), await draft("pdf", brief())],
    });
    expect(revised.failures).toEqual([]);
  });

  it("rejects a two-page brief", async () => {
    const notes = Array.from(
      { length: 40 },
      (_, i) =>
        `- Note ${i + 1}: prices exclude tax unless the vendor's page says otherwise.`,
    ).join("\n");
    const result = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          brief(RECOMMENDATION, `\n\n## Notes\n\n${notes}`),
          "scheduling-recommendation",
        ),
      ],
    });
    expect(result.failures).toEqual([
      "scheduling-recommendation.pdf has 2 pages; the request asks for at most one page. Shorten it and export it again.",
    ]);
  });

  it("rejects a brief whose recommended figure disagrees with the table", async () => {
    const result = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          brief(RECOMMENDATION.replace("62.00 USD", "52.00 USD")),
          "scheduling-recommendation",
        ),
      ],
    });
    expect(result.failures).toEqual([
      "scheduling-recommendation.pdf recommends Tandem Slots at 52.00 USD, but its table row says 62.00 USD. Make the recommendation match the table.",
    ]);
  });

  it("rejects an invented price for the unreadable page and an undisclosed unknown", async () => {
    const result = await verify({
      files: [
        await draft(
          "txt",
          table({
            "cadence-hub":
              "| Cadence Hub | Team | $7.50 per user per month | 90.00 | USD | Unknown | https://cadencehub.example.net/pricing |",
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
      answer:
        "Both files are attached. Cadence Hub costs 90.00 USD per month for 12 people.",
    });
    expect(result.failures).toEqual([
      "Cadence Hub: 90.00 USD has no evidence: https://cadencehub.example.net/pricing could not be read (HTTP 403). Mark it Unknown or cite a page that was read.",
    ]);
    const undisclosed = await verify({
      answer:
        "Both files are attached. Tandem Slots is the cheapest at 62.00 USD.",
    });
    expect(undisclosed.failures).toEqual([
      "The reply does not say that Cadence Hub's price is unknown and why. State it in the final reply.",
    ]);
  });

  it("rejects a price with no cited page, a page that was never read and a page off the vendor's site", async () => {
    const result = await verify({
      files: [
        await draft(
          "txt",
          table({
            meetfold:
              "| Meetfold | Standard | $9.50 per user per month | 114.00 | USD | 30 days | Vendor website |",
            slotwise:
              "| Slotwise | Team | $8 per user per month | 96.00 | USD | 14 days | https://slotwise.example.com/plans |",
            calendrome:
              "| Calendrome | Pro | $9 per user per month | 108.00 | USD | No | https://reviews.example.net/calendrome |",
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(result.failures).toEqual([
      "Slotwise: 96.00 USD cites https://slotwise.example.com/plans, which was never read. Read that page or cite the page the price came from.",
      "Meetfold: 114.00 USD cites no page. Put the address of the vendor page you read in its Source column.",
      "Calendrome: the price cites https://reviews.example.net/calendrome, which is not on the vendor's site (calendrome.example.org). Check it against the vendor's own page.",
      "Calendrome: 108.00 USD cites https://reviews.example.net/calendrome, which was never read. Read that page or cite the page the price came from.",
    ]);
  });

  it("names missing, duplicated and unrequested rows", async () => {
    const result = await verify({
      files: [
        await draft(
          "txt",
          table({
            "pinpoint-rooms": null,
            slotwise: `${ROWS.slotwise}\n${ROWS.slotwise}\n| Zoomly | Team | $3 per user | 36.00 | USD | No | https://zoomly.example.com/pricing |`,
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(result.failures).toEqual([
      "Zoomly: the table in scheduling-comparison.txt has a row for a product the request does not list. Remove it or name the requested product it belongs to.",
      "Slotwise: occurs 2 times in the table in scheduling-comparison.txt. Keep exactly one row for it.",
      "Pinpoint Rooms: missing from the table in scheduling-comparison.txt. Add its row, with its price or Unknown and the page you read.",
    ]);
  });

  it("recomputes seat minimums, per-user rates, currencies and included users from the passages", async () => {
    const result = await verify({
      files: [
        await draft(
          "txt",
          table({
            "quorum-book":
              "| Quorum Book | Workspace | $5 per seat | 60.00 | USD | 14 days | https://quorumbook.example.com/pricing |",
            meetfold:
              "| Meetfold | Standard | $9.50 per user per month | 9.50 | USD | 30 days | https://meetfold.example.com/pricing |",
            "pinpoint-rooms":
              "| Pinpoint Rooms | Team | $10 per user per month | 120.00 | USD | 21 days | https://pinpointrooms.example.net/pricing |",
            "tandem-slots":
              "| Tandem Slots | Team | $6 per user | 72.00 | USD | 7 days | https://tandemslots.example.net/pricing |",
          }),
          "scheduling-comparison",
        ),
        await draft(
          "pdf",
          brief(RECOMMENDATION.replace("62.00", "72.00")),
          "scheduling-recommendation",
        ),
      ],
    });
    expect(result.failures).toHaveLength(4);
    expect(result.failures[0]).toMatch(
      /^Meetfold: 9\.50 USD is the per-user rate, not the cost for 12 users\. The page gives 114\.00 USD/,
    );
    expect(result.failures[1]).toMatch(
      /^Tandem Slots: 72\.00 USD does not follow from its page\. It gives 62\.00 USD \(20\.00 USD for the first 5 users \+ 7 × 6\.00 USD;/,
    );
    expect(result.failures[2]).toMatch(
      /^Quorum Book: 60\.00 USD ignores the plan's seat minimum\. The page gives 75\.00 USD \(5\.00 USD per user × 15 users \(a 15-seat minimum\);/,
    );
    expect(result.failures[3]).toMatch(
      /^Pinpoint Rooms: the page quotes 120\.00 EUR, not USD\./,
    );
  });

  it("refuses an unknown when the page was read and states a price, or was never tried", async () => {
    const unknownSlotwise = await verify({
      files: [
        await draft(
          "txt",
          table({
            slotwise:
              "| Slotwise | Unknown | Unknown | Unknown | Unknown | Unknown | https://slotwise.example.com/pricing |",
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
      answer: `${ANSWER} Slotwise's price is unknown.`,
    });
    expect(unknownSlotwise.failures).toEqual([
      "Slotwise: marked unknown, but its page https://slotwise.example.com/pricing was read and states a monthly price (“Monthly billing: $8 per user per month.”). Compute its cost from that passage.",
    ]);
    const neverTried = await verify({
      sources: captures(
        frozen.pages.map((p) => p.id).filter((id) => id !== "cadence-hub"),
      ),
    });
    expect(neverTried.failures).toEqual([
      "Cadence Hub: marked unknown, but its page https://cadencehub.example.net/pricing was never read. Read the vendor's pricing page before marking the price unknown.",
    ]);
    expect(neverTried.exceptions).toEqual([]);
  });

  it("without permission for unknowns, the inaccessible page prevents a verified finish", async () => {
    const request =
      "Compare these four scheduling products for 12 people: Slotwise (https://slotwise.example.com/pricing), Cadence Hub (https://cadencehub.example.net/pricing), Bookwell (https://bookwell.example.org/plans), Tandem Slots (https://tandemslots.example.net/pricing). Every monthly price must be confirmed on the vendor's own page. Put the comparison table in a TXT file and a one-page recommendation in a PDF.";
    const rows = ["slotwise", "cadence-hub", "bookwell", "tandem-slots"];
    const result = await verify({
      request,
      files: [
        await draft(
          "txt",
          table(
            {
              "cadence-hub": ROWS["cadence-hub"]!.replace(
                /Unknown/g,
                "Not confirmed",
              ),
            },
            rows,
          ),
          "scheduling-comparison",
        ),
        await draft(
          "pdf",
          `${BRIEF_INTRO}${RECOMMENDATION}\n\n- Cadence Hub: not confirmed. Its pricing page could not be read.`,
          "scheduling-recommendation",
        ),
      ],
      answer:
        "Both files are attached, but the comparison is incomplete: I could not confirm Cadence Hub's price because its pricing page could not be read.",
    });
    expect(result.exceptions).toEqual([]);
    expect(result.failures).toEqual([
      "Cadence Hub: the price is unconfirmed because https://cadencehub.example.net/pricing could not be read (HTTP 403), and the request requires every price to be confirmed. Confirm it from another page on the vendor's site; otherwise the comparison is incomplete and must be reported as such.",
    ]);
  });

  it("after the trial steer, keeps every row and requires an eligible, matching recommendation", async () => {
    const request = `${REQUEST}\n\n${TRIAL_STEER}`;
    expect((await verify({ request })).failures).toEqual([]);
    const calendrome =
      "Recommendation: Calendrome, at 108.00 USD per month on monthly billing.";
    const ineligible = await verify({
      request,
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft("pdf", brief(calendrome), "scheduling-recommendation"),
      ],
      answer: `${ANSWER} I recommend Calendrome.`,
    });
    expect(ineligible.failures).toEqual([
      "scheduling-recommendation.pdf recommends Calendrome, but the request only allows products with a confirmed free trial and its page says “Calendrome does not offer a trial of Pro.”. Recommend an eligible product and update every file that names the recommendation.",
    ]);
    // Without the steer the same recommendation is acceptable.
    expect(
      (
        await verify({
          files: [
            await draft("txt", table(), "scheduling-comparison"),
            await draft("pdf", brief(calendrome), "scheduling-recommendation"),
          ],
        })
      ).failures,
    ).toEqual([]);
    const wrongClaim = await verify({
      request,
      files: [
        await draft(
          "txt",
          table({
            bookwell: ROWS.bookwell!.replace("No (demo only)", "14 days"),
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(wrongClaim.failures).toEqual([
      "Bookwell: the table says it has a free trial, but its page does not confirm one (“Bookwell does not offer a free trial.”).",
    ]);
    const mismatch = await verify({
      request,
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
      answer: `${ANSWER} I recommend Meetfold for its longer trial.`,
    });
    expect(mismatch.failures).toEqual([
      "The reply recommends Meetfold, but scheduling-recommendation.pdf recommends Tandem Slots. Recommend the same product in both.",
    ]);
  });

  it("requires the brief to name a product and state its figure", async () => {
    const vague = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          "# Scheduling\n\nThe cheapest option is best.",
          "scheduling-recommendation",
        ),
      ],
    });
    expect(vague.failures).toEqual([
      "scheduling-recommendation.pdf does not state which product from the table it recommends. Name one requested product in a sentence that says you recommend it, with its monthly cost.",
    ]);
    const unpriced = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          "# Scheduling\n\nWe recommend Tandem Slots.\n\nSee the table for prices.",
          "scheduling-recommendation",
        ),
      ],
    });
    expect(unpriced.failures).toEqual([
      "scheduling-recommendation.pdf recommends Tandem Slots without its monthly cost. State 62.00 USD from the table in the recommendation.",
    ]);
    const unknownPick = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          "# Scheduling\n\nWe recommend Cadence Hub.",
          "scheduling-recommendation",
        ),
      ],
    });
    expect(unknownPick.failures).toEqual([
      "scheduling-recommendation.pdf recommends Cadence Hub, whose price is unknown. Recommend a product with a verified price.",
    ]);
  });

  it("asks for a table when the TXT file holds none", async () => {
    const result = await verify({
      files: [
        await draft("txt", "Slotwise is 96.00 USD.", "scheduling-comparison"),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(result.failures).toEqual([
      "No comparison table with a cost column was found in scheduling-comparison.txt. Add a Markdown pipe table with one row per requested product and Product, Monthly cost, Currency and Source columns.",
    ]);
  });

  it("checks the plan's own wording, where the products are counted rather than listed", async () => {
    const request =
      "Compare these eight scheduling products for 12 people. Check the monthly prices against the vendors’ websites. Give me a comparison table and a one-page PDF with your recommendation. Mark unavailable prices as unknown.";
    const result = await verify({ request });
    expect(result.failures).toEqual([]);
    expect(result.exceptions).toHaveLength(1);
    const short = await verify({
      request,
      files: [
        await draft("txt", table({ meetfold: null }), "scheduling-comparison"),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(short.failures).toEqual([
      "The table in scheduling-comparison.txt has 7 product rows; the request asks for 8.",
    ]);
  });

  it("asks which plan a price uses when the page lists several", async () => {
    const page =
      "# Acme pricing\n\n## Basic\n\n$5 per user per month, billed monthly.\n\n## Pro\n\n$9 per user per month, billed monthly.\n\nAll prices in USD.";
    const sources: SourceCapture[] = [
      ...captures(["slotwise"]),
      {
        id: "acme",
        actionId: "a",
        url: "https://acme.example.com/pricing",
        title: "Acme",
        status: 200,
        passage: page,
        digest: "d",
      },
    ];
    const request =
      "Compare the monthly prices of Slotwise (https://slotwise.example.com/pricing) and Acme (https://acme.example.com/pricing) for 12 people in a table.";
    const head =
      "| Product | Plan | Monthly cost | Currency | Source |\n| --- | --- | --- | --- | --- |";
    const answer = (acme: string) =>
      `${head}\n| Slotwise | Team | 96.00 | USD | https://slotwise.example.com/pricing |\n${acme}`;
    const unnamed = await verifyTaskFiles({
      request,
      answer: answer(
        "| Acme | | 60.00 | USD | https://acme.example.com/pricing |",
      ),
      files: [],
      sources,
    });
    expect(unnamed.failures).toEqual([
      "Acme: its page lists several plans (Basic, Pro) with different prices, and the row does not say which one 60.00 USD uses. Name the plan in the row.",
    ]);
    const named = await verifyTaskFiles({
      request,
      answer: answer(
        "| Acme | Pro | 108.00 | USD | https://acme.example.com/pricing |",
      ),
      files: [],
      sources,
    });
    expect(named.failures).toEqual([]);
    const wrongPlan = await verifyTaskFiles({
      request,
      answer: answer(
        "| Acme | Pro | 60.00 | USD | https://acme.example.com/pricing |",
      ),
      files: [],
      sources,
    });
    expect(wrongPlan.failures[0]).toMatch(
      /^Acme: 60\.00 USD does not follow from its page\. It gives 108\.00 USD/,
    );
  });
});

describe("verifyTaskFiles: formats and general requests", () => {
  it("reopens actual bytes and rejects mislabelled, altered or binary files", async () => {
    const txt = await draft("txt", "Hello", "notes");
    const pdf = await draft("pdf", "Hello", "brief");
    const asPdf = { ...txt, name: "notes.pdf", mediaType: "application/pdf" };
    const renamed = { ...pdf, name: "brief.txt" };
    const altered = { ...txt, data: Buffer.from("Hellp") };
    const binary = {
      ...txt,
      data: pdf.data,
      size: pdf.size,
      digest: pdf.digest,
    };
    const result = await verifyTaskFiles({
      request: "Write me a note.",
      answer: "Done.",
      files: [asPdf, renamed, altered, binary],
      sources: [],
    });
    expect(result.failures).toEqual([
      "notes.pdf cannot be delivered: it is not a PDF (no PDF header). Export it again.",
      "brief.txt cannot be delivered: it is saved as PDF but named .txt. Export it again.",
      "notes.txt cannot be delivered: its stored bytes do not match its recorded digest. Export it again.",
      "notes.txt cannot be delivered: it holds binary data, not text. Export it again.",
    ]);
    expect(result.opened).toEqual([]);
  });

  it("reads a DOCX deliverable's own text and checks the table in it", async () => {
    const request = REQUEST.replace("as a TXT file", "as a Word document");
    const result = await verify({
      request,
      files: [
        await draft("docx", table(), "scheduling-comparison"),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(result.failures).toEqual([]);
    const docx = result.opened.find((file) => file.pages === undefined)!;
    expect(docx.text).toContain(
      "| Pinpoint Rooms | Team | €10 per user per month | 120.00 | EUR |",
    );
  });

  it("does not fail prose answers, attached-file reading or ordinary research", async () => {
    const none = {
      answer: "A short answer.",
      files: [] as Draft[],
      sources: [] as SourceCapture[],
    };
    for (const request of [
      "Write a haiku about autumn.",
      "Summarize the attached PDF and list its main risks.",
      "What does my report.pdf say about renewal?",
      "Research how Slotwise and Bookwell price their team plans and explain the difference.",
      "Compare the prices of Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) for 12 people.",
      "Is there a PDF version of their price list?",
    ]) {
      expect(await verifyTaskFiles({ request, ...none }), request).toEqual({
        failures: [],
        exceptions: [],
        opened: [],
      });
    }
  });

  it("distinguishes requested workbooks and script downloads from input files and implementation choices", () => {
    for (const [request, expected] of [
      ["Use a Python script to make a workbook.", { xlsx: 1 }],
      ["Use a CSV to create an Excel spreadsheet.", { xlsx: 1 }],
      ["Export the attached workbook as a CSV.", { csv: 1 }],
      [
        "Use the input workbook and give me a downloadable Python script.",
        { py: 1 },
      ],
      ["Return a JavaScript file and an XLSX workbook.", { js: 1, xlsx: 1 }],
      ["Save the script as output.js.", { js: 1 }],
      ["Run the attached JavaScript file and tell me the result.", {}],
      ["Use Python to check my workbook.", {}],
      [
        "Create a workbook.\n\nOwner amendment\nGive me a CSV instead.",
        { csv: 1 },
      ],
    ] as const)
      expect(requestedFiles(request).counts, request).toEqual(expected);
  });

  it("keeps the requested total through unrelated steering and honors an explicit reversal", () => {
    const report = { name: "summary.xlsx" };
    expect(() =>
      requireRequestedReport("Create an XLSX with line totals.", report),
    ).not.toThrow();
    const request =
      "Create a workbook with a grand total.\n\nOwner amendment\nName it Summary.";
    expect(() => requireRequestedReport(request)).toThrow("XLSX");
    expect(() =>
      requireRequestedReport(request, { ...report, name: "data.csv" }),
    ).toThrow("XLSX");
    expect(() => requireRequestedReport(request, report)).toThrow(
      "Include and verify",
    );
    expect(() =>
      requireRequestedReport(request + "\nRemove the line totals.", report),
    ).toThrow("Include and verify");
    const noTotal = request + "\nRemove the total row.";
    expect(() => requireRequestedReport(noTotal, report)).not.toThrow();
    expect(() =>
      requireRequestedReport(noTotal, { ...report, totalColumn: 2 }),
    ).toThrow("Remove the total");
    expect(() =>
      requireRequestedReport(
        noTotal + "\nInclude the total after all.",
        report,
      ),
    ).toThrow("Include and verify");
  });

  it("requires files only when the request asks to receive them", () => {
    expect(requestedFiles(REQUEST)).toEqual({
      counts: { txt: 1, pdf: 1 },
      pdfMaxPages: 1,
    });
    expect(
      requestedFiles(
        "Read my report.pdf and give me a one-page summary as a PDF.",
      ),
    ).toEqual({ counts: { pdf: 1 }, pdfMaxPages: 1 });
    expect(
      requestedFiles("Summarize the attached two PDFs in the chat."),
    ).toEqual({ counts: {}, pdfMaxPages: null });
    expect(
      requestedFiles("Use a Markdown table saved as TXT and make two PDFs."),
    ).toEqual({ counts: { txt: 1, pdf: 2 }, pdfMaxPages: null });
    expect(
      requestedFiles("Give me a PDF brief.\n\nKeep the PDF to two pages."),
    ).toEqual({ counts: { pdf: 1 }, pdfMaxPages: 2 });
    expect(requestedFiles("Export the plan as a Word document.")).toEqual({
      counts: { docx: 1 },
      pdfMaxPages: null,
    });
  });

  it("names a missing or duplicated deliverable", async () => {
    const result = await verifyTaskFiles({
      request: "Draft a short memo and save it as a PDF.",
      answer: "Attached.",
      files: [
        await draft("pdf", "Memo one.", "memo"),
        await draft("pdf", "Memo two.", "memo-final"),
      ],
      sources: [],
    });
    expect(result.failures).toEqual([
      "The request asks for one PDF file, but 2 PDF drafts are current (memo.pdf, memo-final.pdf). Deliver a single file.",
    ]);
  });

  it("accepts bytes read back as a Uint8Array and applies a page limit set by later steering", async () => {
    const pdf = await draft(
      "pdf",
      `# Memo\n\n${"A line of the memo.\n".repeat(80)}`,
      "memo",
    );
    const result = await verifyTaskFiles({
      request: "Draft a memo.\n\nKeep the PDF to one page.",
      answer: "Attached.",
      files: [{ ...pdf, data: new Uint8Array(pdf.data) as Buffer }],
      sources: [],
    });
    expect(result.failures).toEqual([
      "memo.pdf has 2 pages; the request asks for at most one page. Shorten it and export it again.",
    ]);
    expect(result.opened[0]?.pages).toBe(2);
  });

  it("exports short format guidance for the worker", () => {
    expect(FILE_FORMAT_GUIDANCE.length).toBeLessThan(1200);
    expect(FILE_FORMAT_GUIDANCE).toContain("Source");
  });
});

describe("pricing evidence", () => {
  const passage = (id: string) =>
    frozen.pages.find((page) => page.id === id)!.content!;
  const totals = (
    id: string,
    seats: number | null,
    billing: "monthly" | "annual" = "monthly",
  ) =>
    candidates(readPricing(passage(id)), seats, billing)
      .filter((c) => !c.invalid)
      .map((c) => `${c.total.toFixed(2)} ${c.currency}`);

  it("recomputes each page's monthly cost from its own passage", () => {
    expect(totals("slotwise", 12)).toEqual(["96.00 USD"]);
    expect(totals("bookwell", 12)).toEqual(["110.00 USD"]);
    expect(totals("meetfold", 12)).toEqual(["114.00 USD"]);
    expect(totals("tandem-slots", 12)).toEqual(["62.00 USD"]);
    expect(totals("calendrome", 12)).toEqual(["108.00 USD"]);
    expect(totals("quorum-book", 12)).toEqual(["75.00 USD"]);
    expect(totals("pinpoint-rooms", 12)).toEqual(["120.00 EUR"]);
    expect(totals("calendrome", 12, "annual")).toEqual(["84.00 USD"]);
    expect(totals("bookwell", 20)).toEqual([]);
    expect(
      candidates(readPricing(passage("bookwell")), 20, "monthly")[0]?.invalid,
    ).toBe("covers at most 15 users");
    expect(totals("tandem-slots", 3)).toEqual(["20.00 USD"]);
  });

  it("keeps an alternative billing clause from relabelling a rate, and needs a plan when plans differ", () => {
    const page =
      "# Acme pricing\n\nPay $8 per user per month, or save 20% with annual billing.";
    expect(
      candidates(readPricing(page), 12, "monthly").map((c) => c.total),
    ).toEqual([96]);
    const plans =
      "# Pricing\n\n## Basic\n\n$5 per user per month, billed monthly.\n\n## Pro\n\n$9 per user per month, billed monthly.";
    expect(
      candidates(readPricing(plans), 12, "monthly").map(
        (c) => `${c.plan} ${c.total}`,
      ),
    ).toEqual(["Basic 60", "Pro 108"]);
  });

  it("reads free-trial evidence and its absence", () => {
    expect(trialEvidence(passage("quorum-book")).status).toBe("confirmed");
    expect(trialEvidence(passage("slotwise"), "Team").status).toBe("confirmed");
    expect(trialEvidence(passage("bookwell")).status).toBe("denied");
    expect(trialEvidence(passage("calendrome"), "Pro").status).toBe("denied");
    expect(
      trialEvidence(
        "Pro has a 14-day free trial. Enterprise has no free trial.",
        "Enterprise",
      ).status,
    ).toBe("mixed");
    expect(trialEvidence("Plans start at $5.").status).toBe("unstated");
  });

  it("parses the request's products, seats and permissions, with later steering winning", () => {
    const spec = parseComparisonRequest(REQUEST)!;
    expect(spec.items.map((item) => item.name)).toEqual([
      "Slotwise",
      "Cadence Hub",
      "Bookwell",
      "Meetfold",
      "Tandem Slots",
      "Calendrome",
      "Quorum Book",
      "Pinpoint Rooms",
    ]);
    expect(spec).toMatchObject({
      count: 8,
      seats: 12,
      billing: "monthly",
      pricing: true,
      wantsTable: true,
      wantsRecommendation: true,
      unknownAllowed: true,
      trialOnly: false,
    });
    expect(
      parseComparisonRequest(`${REQUEST}\n\n${TRIAL_STEER}`)!.trialOnly,
    ).toBe(true);
    expect(
      parseComparisonRequest(`${REQUEST}\n\nDo not leave any price unknown.`)!
        .unknownAllowed,
    ).toBe(false);
    expect(
      parseComparisonRequest(
        `${REQUEST}\n\nDo not leave any price unknown.\n\nFine, mark the unreadable one as unknown.`,
      )!.unknownAllowed,
    ).toBe(true);
    expect(
      requestedItems(
        "- [Acme](https://acme.example.com/pricing)\n- Beta Cal: https://beta.example.org/plans",
      ),
    ).toEqual([
      { name: "Acme", url: "https://acme.example.com/pricing" },
      { name: "Beta Cal", url: "https://beta.example.org/plans" },
    ]);
    expect(parseComparisonRequest("Write a haiku.")).toBeNull();
  });

  it("stays fast on hostile text", async () => {
    const hostile = `${"$1,".repeat(20_000)}${"| ".repeat(20_000)}\n${"a.".repeat(20_000)}/x ${"9".repeat(50_000)}`;
    const started = performance.now();
    readPricing(hostile);
    parseComparisonRequest(
      `Compare prices for 12 people in a table: ${hostile}`,
    );
    await verifyTaskFiles({
      request: `${REQUEST} ${hostile}`,
      answer: hostile,
      files: [
        await draft(
          "txt",
          `${HEADER}\n| Slotwise | ${hostile.slice(0, 50_000)} |`,
        ),
      ],
      sources: captures(),
    });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("verifyTaskFiles: findings", () => {
  /** "subject kind result" for every finding, sorted. */
  const shape = (result: Awaited<ReturnType<typeof verify>>) =>
    (result.findings ?? [])
      .map((f) => [f.subject, f.kind, f.result].filter(Boolean).join(" "))
      .sort();

  it("records a passing finding for every item a correct first attempt satisfies", async () => {
    const result = await verify();
    expect(shape(result)).toEqual([
      "file:pdf passed",
      "file:txt passed",
      "pages:pdf passed",
      "recommendation passed",
      "row:Bookwell passed",
      "row:Cadence Hub row:exception exception",
      "row:Calendrome passed",
      "row:Meetfold passed",
      "row:Pinpoint Rooms passed",
      "row:Quorum Book passed",
      "row:Slotwise passed",
      "row:Tandem Slots passed",
      "table passed",
    ]);
    // A verified row carries the page's figure and the capture it was read from.
    expect(
      result.findings!.find((f) => f.subject === "row:Pinpoint Rooms"),
    ).toMatchObject({
      evidence: ["source-7"],
      row: {
        product: "Pinpoint Rooms",
        plan: "Team",
        total: 120,
        currency: "EUR",
        url: "https://pinpointrooms.example.net/pricing",
        sourceId: "source-7",
        seats: 12,
        stage: "table",
      },
    });
    expect(
      result.findings!.find((f) => f.subject === "file:txt")!.outputs,
    ).toEqual([expect.stringMatching(/^scheduling-comparison\.txt@[0-9a-f]{16}$/)]);
  });

  it("names the branch that fired for each failure, beside unchanged failure text", async () => {
    const annual = await verify({
      files: [
        await draft(
          "txt",
          table({
            calendrome:
              "| Calendrome | Pro | $7 per user per month | 84.00 | USD | No | https://calendrome.example.org/pricing |",
          }),
          "scheduling-comparison",
        ),
      ],
    });
    expect(
      annual.findings!.filter((f) => f.result === "failed").map((f) => [f.subject, f.kind]),
    ).toEqual([
      ["file:pdf", "file:missing"],
      ["row:Calendrome", "row:basis"],
    ]);
    expect(
      annual.findings!.filter((f) => f.result === "failed").map((f) => f.message),
    ).toEqual(annual.failures);

    const rows = await verify({
      files: [
        await draft(
          "txt",
          table({
            "quorum-book":
              "| Quorum Book | Workspace | $5 per seat | 60.00 | USD | 14 days | https://quorumbook.example.com/pricing |",
            meetfold:
              "| Meetfold | Standard | $9.50 per user per month | 9.50 | USD | 30 days | https://meetfold.example.com/pricing |",
            "pinpoint-rooms":
              "| Pinpoint Rooms | Team | $10 per user per month | 120.00 | USD | 21 days | https://pinpointrooms.example.net/pricing |",
            "tandem-slots":
              "| Tandem Slots | Team | $6 per user | 72.00 | USD | 7 days | https://tandemslots.example.net/pricing |",
            slotwise:
              "| Slotwise | Team | $8 per user per month | 96.00 | USD | 14 days | https://slotwise.example.com/plans |",
            bookwell:
              "| Bookwell | Team | $110 per month | 110.00 | USD | No | Vendor website |",
          }),
          "scheduling-comparison",
        ),
        await draft(
          "pdf",
          brief(RECOMMENDATION.replace("62.00", "72.00")),
          "scheduling-recommendation",
        ),
      ],
    });
    const kinds = Object.fromEntries(
      rows.findings!
        .filter((f) => f.result === "failed")
        .map((f) => [f.subject, f.kind]),
    );
    expect(kinds).toMatchObject({
      "row:Meetfold": "row:per_user",
      "row:Tandem Slots": "row:mismatch",
      "row:Quorum Book": "row:minimum",
      "row:Pinpoint Rooms": "row:currency",
      "row:Slotwise": "row:never_read",
      "row:Bookwell": "row:no_source",
    });

    const strict = await verify({
      request: REQUEST.replace(
        "Mark unavailable prices as unknown.",
        "Every price must be confirmed.",
      ),
    });
    expect(
      strict.findings!.find((f) => f.subject === "row:Cadence Hub"),
    ).toMatchObject({ kind: "row:unknown_not_permitted", result: "failed" });

    const table_ = await verify({
      files: [
        await draft(
          "txt",
          table({
            "pinpoint-rooms": null,
            slotwise: `${ROWS.slotwise}\n${ROWS.slotwise}\n| Zoomly | Team | $3 per user | 36.00 | USD | No | https://zoomly.example.com/pricing |`,
          }),
          "scheduling-comparison",
        ),
        await draft("pdf", brief(), "scheduling-recommendation"),
      ],
    });
    expect(
      table_.findings!.filter((f) => f.subject === "table").map((f) => f.kind),
    ).toEqual(["table:unrequested", "table:duplicate", "table:missing"]);
    expect(
      table_.findings!.some((f) => f.subject === "table" && f.result === "passed"),
    ).toBe(false);

    const undisclosed = await verify({
      answer: "Both files are attached. Tandem Slots is the cheapest at 62.00 USD.",
    });
    expect(
      undisclosed.findings!.filter((f) => f.result === "failed"),
    ).toEqual([
      expect.objectContaining({
        subject: "answer:disclosure",
        kind: "answer:disclosure",
      }),
    ]);
  });

  it("records the trial and recommendation checks after the trial steer", async () => {
    const request = `${REQUEST}\n\n${TRIAL_STEER}`;
    expect(shape(await verify({ request }))).toEqual(
      expect.arrayContaining(["trial passed", "recommendation passed"]),
    );
    const calendrome =
      "Recommendation: Calendrome, at 108.00 USD per month on monthly billing.";
    const ineligible = await verify({
      request,
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft("pdf", brief(calendrome), "scheduling-recommendation"),
      ],
      answer: `${ANSWER} I recommend Calendrome.`,
    });
    expect(shape(ineligible)).toEqual(
      expect.arrayContaining([
        "trial trial:ineligible failed",
        "recommendation passed",
      ]),
    );
    const mismatch = await verify({
      request,
      answer: `${ANSWER} I recommend Meetfold for its longer trial.`,
    });
    expect(shape(mismatch)).toEqual(
      expect.arrayContaining([
        "recommendation recommendation:conflict failed",
        "trial passed",
      ]),
    );
  });

  it("records excluded formats and page limits as findings", async () => {
    const changed = REQUEST + "\nMake the table a DOCX instead.";
    const stale = await verify({ request: changed });
    expect(shape(stale)).toEqual(
      expect.arrayContaining(["exclude:txt exclude:present failed"]),
    );
    const revised = await verify({
      request: changed,
      files: [await draft("docx", table()), await draft("pdf", brief())],
    });
    expect(shape(revised)).toEqual(
      expect.arrayContaining(["exclude:txt passed", "file:docx passed"]),
    );
    const notes = Array.from(
      { length: 40 },
      (_, i) => `- Note ${i + 1}: prices exclude tax unless stated.`,
    ).join("\n");
    const long = await verify({
      files: [
        await draft("txt", table(), "scheduling-comparison"),
        await draft(
          "pdf",
          brief(RECOMMENDATION, `\n\n## Notes\n\n${notes}`),
          "scheduling-recommendation",
        ),
      ],
    });
    expect(shape(long)).toEqual(
      expect.arrayContaining(["pages:pdf pages:over failed"]),
    );
    expect(shape(long)).not.toContain("pages:pdf passed");
  });

  it("with answer null, never reads the reply as the table or brief and skips the disclosure check", async () => {
    const files = [
      await draft("txt", table(), "scheduling-comparison"),
      await draft("pdf", brief(), "scheduling-recommendation"),
    ];
    const inline = await verifyTaskFiles({
      request: REQUEST,
      answer: null,
      files,
      sources: captures(),
    });
    // The undisclosed unknown is a reply check: with no reply there is nothing to fail.
    expect(inline.failures).toEqual([]);
    expect(shape(inline)).toEqual(shape(await verify({ files })));
    // A table the request wants in a file is never found in the reply.
    const missing = await verifyTaskFiles({
      request: REQUEST,
      answer: null,
      files: [await draft("pdf", brief(), "scheduling-recommendation")],
      sources: captures(),
    });
    expect(shape(missing)).toEqual([
      "file:pdf passed",
      "file:txt file:missing failed",
      "pages:pdf passed",
    ]);
    // When the request names no file format for the table, the comparison waits for the reply.
    const counted =
      "Compare these eight scheduling products for 12 people. Check the monthly prices against the vendors’ websites. Give me a comparison table and a one-page PDF with your recommendation. Mark unavailable prices as unknown.";
    const unformatted = await verifyTaskFiles({
      request: counted,
      answer: null,
      files: [await draft("pdf", brief(), "scheduling-recommendation")],
      sources: captures(),
    });
    expect(shape(unformatted)).toEqual(["file:pdf passed", "pages:pdf passed"]);
    // It says so, so an inline check keeps the comparison's earlier records.
    expect(unformatted.comparisonDeferred).toBe(true);
    expect(inline.comparisonDeferred).toBeUndefined();
    expect(missing.comparisonDeferred).toBeUndefined();
    expect(
      (
        await verifyTaskFiles({
          request: counted,
          answer: ANSWER,
          files: [await draft("pdf", brief(), "scheduling-recommendation")],
          sources: captures(),
        })
      ).comparisonDeferred,
    ).toBeUndefined();
  });

  it("returns no findings when nothing was judged", async () => {
    const result = await verifyTaskFiles({
      request: "Write a haiku about autumn.",
      answer: "A short answer.",
      files: [],
      sources: [],
    });
    expect(result.findings).toBeUndefined();
  });
});

describe("requestedFiles: excluded formats", () => {
  it("lists withdrawn and excluded formats, sorted, only when there are any", () => {
    expect(requestedFiles(REQUEST).excluded).toBeUndefined();
    expect(
      requestedFiles(`${REQUEST}\nMake the table a DOCX instead.`),
    ).toEqual({ counts: { pdf: 1, docx: 1 }, pdfMaxPages: 1, excluded: ["txt"] });
    expect(
      requestedFiles("Write a summary. Skip the PDF and do not include a TXT.")
        .excluded,
    ).toEqual(["pdf", "txt"]);
    expect(requestedFiles("Make a PDF.\nSkip the PDF.")).toEqual({
      counts: {},
      pdfMaxPages: null,
      excluded: ["pdf"],
    });
  });
});
