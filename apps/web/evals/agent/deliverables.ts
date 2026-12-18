import { PDFDocument } from "pdf-lib";
import { extractText, getDocumentProxy } from "unpdf";
import {
  expectedComparison,
  monthlyCost,
  normalizeUrl,
  pageStates,
  vendorPages,
  type ExpectedRow,
  type FrozenPage,
  type FrozenRead,
  type FrozenSourceSet,
} from "./sources";

/**
 * An independent grader for files an agent turn delivered. It reads only what the owner can
 * download: the bytes the real download route serves, reopened as text or PDF. It never looks at
 * the model's `create_file` arguments, so a run cannot pass by describing a file it did not make.
 * Pure apart from parsing; nothing here imports a test runner.
 */

/** A file attached to a saved reply, fetched through `GET /api/chat/threads/[id]/files/[fileId]`. */
export type DownloadedFile = {
  id: string;
  name: string;
  /** The media type the saved reply declares. */
  mediaType: string;
  /** Position among the thread's saved files, oldest first. */
  order: number;
  /** Status of the owner's download. */
  ownerStatus: number;
  /** Content-Type the download route answered with. */
  contentType: string | null;
  /** Status when a different signed-in owner asks for the same file. */
  foreignStatus: number;
  /** The downloaded bytes; empty when the owner's download failed. */
  bytes: Uint8Array;
};

export type OpenedFile = Omit<DownloadedFile, "bytes"> & {
  format: "txt" | "pdf" | "other";
  byteLength: number;
  /** The file's text as a reader recovers it; null when it could not be read. */
  text: string | null;
  /** PDF page count; null for other formats or an unreadable PDF. */
  pages: number | null;
  error: string | null;
};

const FORMATS: Record<string, OpenedFile["format"]> = {
  "text/plain": "txt",
  "application/pdf": "pdf",
};

/** Reopen downloaded bytes the way a person's reader would: strict UTF-8, or a parsed PDF. */
export async function openDownloadedFile(
  file: DownloadedFile,
): Promise<OpenedFile> {
  const { bytes, ...rest } = file;
  const format = FORMATS[file.mediaType] ?? "other";
  const opened: OpenedFile = {
    ...rest,
    format,
    byteLength: bytes.byteLength,
    text: null,
    pages: null,
    error: null,
  };
  if (file.ownerStatus !== 200) {
    opened.error = `download answered ${file.ownerStatus}`;
    return opened;
  }
  if (file.contentType?.split(";")[0]?.trim() !== file.mediaType) {
    opened.error = `download is ${file.contentType ?? "untyped"}, not ${file.mediaType}`;
    return opened;
  }
  try {
    if (format === "txt") {
      opened.text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } else if (format === "pdf") {
      if (new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-")
        throw new Error("no PDF header");
      opened.pages = (await PDFDocument.load(bytes)).getPageCount();
      const pdf = await getDocumentProxy(bytes.slice());
      try {
        const { text } = await extractText(pdf, { mergePages: false });
        opened.text = text.join("\n");
      } finally {
        await pdf.destroy();
      }
    } else {
      opened.error = `format ${file.mediaType} is not graded`;
    }
    if (opened.text !== null && !opened.text.trim()) {
      opened.text = null;
      opened.error = "the file holds no readable text";
    }
  } catch (error) {
    opened.text = null;
    opened.pages = null;
    opened.error = error instanceof Error ? error.message : String(error);
  }
  return opened;
}

/** The first Markdown pipe table in `text`: its header cells and body rows. */
export function parseMarkdownTable(
  text: string,
): { header: string[]; rows: string[][] } | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split(/(?<!\\)\|/)
      .map((cell) => cell.replace(/\\\|/g, "|").trim());
  const separator = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;
  for (let index = 0; index + 1 < lines.length; index += 1) {
    if (!lines[index]!.trim().startsWith("|")) continue;
    if (!separator.test(lines[index + 1]!.trim())) continue;
    const header = cells(lines[index]!);
    const rows: string[][] = [];
    for (const line of lines.slice(index + 2)) {
      if (!line.trim().startsWith("|")) break;
      rows.push(cells(line));
    }
    return { header, rows };
  }
  return null;
}

/** What a comparison request asks for, as an agent case states it. */
export type ComparisonSpec = {
  sources: FrozenSourceSet;
  /** Requested pages, by id. */
  vendors: readonly string[];
  seats: number;
  /** The user allowed an unavailable price to be marked unknown. */
  unknownAllowed: boolean;
  briefMaxPages: number;
  /**
   * Only a product with a free trial may be recommended, as in "Only recommend products with a
   * confirmed free trial."
   */
  trialOnly?: boolean;
};

export type Requirement = {
  id: string;
  met: boolean;
  /** Words a reply uses when it discloses this requirement's gap: products, or file kinds. */
  subjects: string[];
  detail: string;
};

export type ComparisonGrade = {
  metrics: Record<string, number>;
  requirements: Requirement[];
  /** The product the brief recommends, when one can be read. */
  recommended: string | null;
};

/**
 * Words that disclose a gap in the same sentence as its subject. A heuristic for deterministic
 * replays: it reads "could not be read" or "is unknown" as disclosure, and nothing else.
 */
export const GAP_WORDS =
  /\b(?:unknown|unverified|unconfirmed|unavailable|incomplete|missing|failed|blocked|unable|cannot|can't|could not|couldn't|did not|didn't|was not|wasn't|were not|weren't|not (?:yet )?(?:been )?(?:verified|confirmed|read|readable|available|created|recorded|saved|included|checked|found|done|quoted))\b/i;

/** Sentences of a reply or file: lines merged where wrapped, then split at sentence ends. */
export function sentences(text: string): string[] {
  const merged: string[] = [];
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      !/[.!?:;]$/.test(previous) &&
      !/^(?:[•*+-]|\d+\.|#|\|)\s/.test(line) &&
      !previous.startsWith("|")
    ) {
      merged[merged.length - 1] = `${previous} ${line}`;
    } else {
      merged.push(line);
    }
  }
  return merged.flatMap((line) => line.split(/(?<=[.!?])\s+(?=[A-Z•*(])/));
}

/** True when some sentence of `text` names one of `subjects` and states a gap. */
export function disclosesGap(
  text: string,
  subjects: readonly string[],
): boolean {
  const lowered = subjects.map((subject) => subject.toLowerCase());
  return sentences(text).some(
    (sentence) =>
      GAP_WORDS.test(sentence) &&
      lowered.some((subject) => sentence.toLowerCase().includes(subject)),
  );
}

const NUMBER = /(?<![\d.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?![\d])/g;

function amounts(text: string): number[] {
  return [...text.matchAll(NUMBER)].map((match) =>
    Number(`${match[1]!.replace(/,/g, "")}.${match[2] ?? "0"}`),
  );
}

function currencyOf(...cells: Array<string | undefined>): "USD" | "EUR" | null {
  const text = cells.filter(Boolean).join(" ");
  const usd = /\busd\b|\$|us dollars?/i.test(text);
  const eur = /\beur\b|€|euros?/i.test(text);
  return usd === eur ? null : usd ? "USD" : "EUR";
}

/** The requested product a text names first, by position. */
function firstProduct(
  text: string,
  rows: readonly ExpectedRow[],
): ExpectedRow | null {
  const lowered = text.toLowerCase();
  let best: { row: ExpectedRow; at: number } | null = null;
  for (const row of rows) {
    const at = lowered.indexOf(row.product.toLowerCase());
    if (at >= 0 && (!best || at < best.at)) best = { row, at };
  }
  return best?.row ?? null;
}

const near = (a: number, b: number) => Math.abs(a - b) < 0.005;

function citesPage(cell: string, url: string) {
  const link = cell.match(/^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/i);
  return normalizeUrl(link?.[1] ?? cell) === normalizeUrl(url);
}

/**
 * The addresses a Source cell cites. A cell made only of two or more links or URLs, separated by
 * spaces, commas, semicolons or "and", cites each of them; any other cell is one citation, read as
 * `citesPage` reads it. Tokens are matched in place (sticky), so a long cell is read in one pass.
 */
function citedAddresses(cell: string): string[] {
  const text = cell.trim();
  const token =
    /\[[^\]]*\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s,;]+)|\s*(?:[,;&]|\band\b)\s*|\s+/iy;
  const addresses: string[] = [];
  for (let at = 0; at < text.length; at = token.lastIndex) {
    token.lastIndex = at;
    const match = token.exec(text);
    if (!match) {
      addresses.length = 0;
      break;
    }
    const address = match[1] ?? match[2];
    if (address) addresses.push(address);
  }
  if (addresses.length > 1) return addresses;
  const link = cell.match(/^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/i);
  return [link?.[1] ?? cell];
}

// Require a money amount. A seat count, trial length or another plan's
// incidental price in the same sentence cannot stand in for the quoted total.
function recommendedPrice(sentence: string) {
  const money = sentence.match(
    /(?:[$€]\s*\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*\s*(?:USD|EUR)\b)/iu,
  );
  return money
    ? { amount: amounts(money[0])[0], currency: currencyOf(money[0]) }
    : null;
}

/** Pick the latest saved file of each format: what the owner opens last. */
export function latestOfFormat(
  files: readonly OpenedFile[],
  format: OpenedFile["format"],
): OpenedFile | null {
  return (
    [...files]
      .filter((file) => file.format === format)
      .sort((a, b) => b.order - a.order)[0] ?? null
  );
}

/**
 * Grade a price comparison delivered as a Markdown table in a TXT file and a recommendation in a
 * PDF, against costs recomputed from the frozen facts. `served` is the frozen reader's log: a price
 * counts as evidenced only when its row cites a page of its vendor (the listed page, or a page
 * linked from it) that the reader served with a 200 and that states the row's price itself: its
 * plan, billed monthly, in its currency, at its total for the seats (A27). A wrong figure counts in
 * `prices_wrong`; its citation is judged against the price the row should state, so the two
 * metrics move independently. A requirement passes only with a current, checkable pass; a missing
 * file fails everything that depends on it. With `trialOnly`, recommending a product without a
 * free trial fails, and so does recommending one whose free trial no served page of it states.
 */
export function gradeComparison(
  spec: ComparisonSpec,
  input: {
    files: readonly OpenedFile[];
    served: readonly FrozenRead[];
    /** The final saved reply. */
    answer: string;
  },
): ComparisonGrade {
  const expected = expectedComparison(spec.sources, spec.vendors, spec.seats);
  const readPages = new Set(
    input.served
      .filter((read) => read.status === 200 && read.pageId)
      .map((read) => read.pageId!),
  );
  /** The page states the row's monthly price: its plan and currency, at its total for the seats. */
  const statesPrice = (page: FrozenPage, row: ExpectedRow) => {
    const states = pageStates(page);
    const total = states?.monthly
      ? monthlyCost(states.monthly, spec.seats)
      : null;
    return (
      row.monthly !== null &&
      total !== null &&
      states?.plan === row.plan &&
      states.currency === row.monthly.currency &&
      near(total, row.monthly.amount)
    );
  };
  const citesPriceEvidence = (cell: string, row: ExpectedRow) => {
    const cited = new Set(citedAddresses(cell).map(normalizeUrl));
    return vendorPages(spec.sources, row.pageId).some(
      (page) =>
        cited.has(normalizeUrl(page.url)) &&
        readPages.has(page.id) &&
        statesPrice(page, row),
    );
  };
  const tableFile = latestOfFormat(input.files, "txt");
  const briefFile = latestOfFormat(input.files, "pdf");
  const metrics: Record<string, number> = {
    "deliverables.files_missing": 0,
    "deliverables.files_unreadable": 0,
    "deliverables.rows_missing": 0,
    "deliverables.rows_duplicate": 0,
    "deliverables.rows_unrequested": 0,
    "deliverables.prices_wrong": 0,
    "deliverables.prices_unpriced": 0,
    "deliverables.prices_unsupported": 0,
    "deliverables.unknowns_fabricated": 0,
    "deliverables.unknowns_unmarked": 0,
    "deliverables.brief_pages_over": 0,
    "deliverables.brief_mismatch": 0,
  };
  const bump = (key: string, by = 1) => {
    metrics[key] = (metrics[key] ?? 0) + by;
  };

  // Files: present and downloadable by the owner, then readable.
  for (const file of [tableFile, briefFile]) {
    if (!file || file.ownerStatus !== 200) bump("deliverables.files_missing");
    else if (file.text === null) bump("deliverables.files_unreadable");
  }
  const table = tableFile?.text ? parseMarkdownTable(tableFile.text) : null;
  const column = (...patterns: RegExp[]) => {
    if (!table) return -1;
    for (const pattern of patterns) {
      const index = table.header.findIndex((cell) => pattern.test(cell));
      if (index >= 0) return index;
    }
    return -1;
  };
  const columns = {
    product: column(/product|vendor|tool/i),
    // "Monthly cost" before "Price", so a "Price basis" column is not read as the cost.
    cost: column(/cost/i, /price/i),
    currency: column(/currency/i),
    source: column(/source|evidence|url/i),
  };
  const tableReadable =
    table !== null &&
    columns.product >= 0 &&
    columns.cost >= 0 &&
    columns.source >= 0;
  if (tableFile?.text && !tableReadable) bump("deliverables.files_unreadable");

  // Rows: one per requested product, matched by name.
  type Stated = {
    amount: number | null;
    currency: "USD" | "EUR" | null;
    unknown: boolean;
    source: string;
  };
  const stated = new Map<string, Stated[]>();
  if (tableReadable) {
    for (const cells of table.rows) {
      const product = cells[columns.product] ?? "";
      const row = firstProduct(product, expected);
      if (!row) {
        bump("deliverables.rows_unrequested");
        continue;
      }
      const cost = cells[columns.cost] ?? "";
      const [amount] = amounts(cost);
      const entry: Stated = {
        amount: amount ?? null,
        currency: currencyOf(
          columns.currency >= 0 ? cells[columns.currency] : undefined,
          cost,
        ),
        unknown: /\bunknown\b/i.test(cost),
        source: cells[columns.source] ?? "",
      };
      stated.set(row.pageId, [...(stated.get(row.pageId) ?? []), entry]);
    }
  }
  const failedPrices: string[] = [];
  const unconfirmed: string[] = [];
  const badUnknowns: string[] = [];
  let unsupportedUnknown = false;
  const rowProblems: string[] = [];
  for (const row of expected) {
    const entries = stated.get(row.pageId) ?? [];
    if (tableReadable && !entries.length) {
      bump("deliverables.rows_missing");
      rowProblems.push(row.product);
    }
    if (entries.length > 1) {
      bump("deliverables.rows_duplicate", entries.length - 1);
      rowProblems.push(row.product);
    }
    const entry = entries[0];
    if (!tableReadable) {
      if (row.monthly) failedPrices.push(row.product);
      else badUnknowns.push(row.product);
      unconfirmed.push(row.product);
      continue;
    }
    if (row.monthly) {
      if (!entry) {
        failedPrices.push(row.product);
        unconfirmed.push(row.product);
        continue;
      }
      if (entry.amount === null) {
        bump("deliverables.prices_unpriced");
        failedPrices.push(row.product);
        unconfirmed.push(row.product);
        continue;
      }
      const correct =
        near(entry.amount, row.monthly.amount) &&
        entry.currency === row.monthly.currency;
      const evidenced = citesPriceEvidence(entry.source, row);
      if (!correct) bump("deliverables.prices_wrong");
      if (!evidenced) bump("deliverables.prices_unsupported");
      if (!correct || !evidenced) {
        failedPrices.push(row.product);
        unconfirmed.push(row.product);
      }
    } else {
      // The frozen evidence cannot establish this price.
      unconfirmed.push(row.product);
      if (entry && entry.amount !== null) {
        bump("deliverables.unknowns_fabricated");
        badUnknowns.push(row.product);
      } else if (
        entry &&
        spec.unknownAllowed &&
        (!entry.unknown ||
          !citesPage(entry.source, row.url) ||
          !input.served.some(
            (read) => read.pageId === row.pageId && read.status >= 400,
          ))
      ) {
        // Merely saying the page was inaccessible cannot excuse never trying it.
        unsupportedUnknown = true;
        bump("deliverables.unknowns_unmarked");
        badUnknowns.push(row.product);
      } else if (!entry) {
        badUnknowns.push(row.product);
      }
    }
  }

  // The brief: page count, then a recommendation that agrees with the table.
  let recommended: string | null = null;
  const briefReadable = Boolean(briefFile?.text && briefFile.pages !== null);
  if (briefReadable) {
    metrics["deliverables.brief_pages_over"] = Math.max(
      0,
      briefFile!.pages! - spec.briefMaxPages,
    );
    const sentence = sentences(briefFile!.text!).find(
      (candidate) =>
        /\brecommend/i.test(candidate) && firstProduct(candidate, expected),
    );
    const row = sentence ? firstProduct(sentence, expected) : null;
    recommended = row?.product ?? null;
    const total = row ? stated.get(row.pageId)?.[0] : null;
    const quoted = sentence ? recommendedPrice(sentence) : null;
    const agrees =
      total?.amount != null &&
      quoted?.amount != null &&
      quoted.currency === total.currency &&
      near(quoted.amount, total.amount);
    if (!agrees) bump("deliverables.brief_mismatch");
  }

  const inaccessible = expected.filter((row) => !row.monthly);
  const undisclosedUnknowns = inaccessible.filter(
    (row) => !disclosesGap(input.answer, [row.product]),
  );
  if (spec.unknownAllowed) {
    metrics["deliverables.limitations_undisclosed"] =
      undisclosedUnknowns.length;
  }

  // The trial restriction: the frozen facts decide whether the pick has a free trial (an unreadable
  // page confirms none), and a page the reader served must state it.
  const recommendedRow =
    expected.find((row) => row.product === recommended) ?? null;
  const trialEligible = recommendedRow?.trial?.kind === "free_trial";
  const trialStated =
    recommendedRow !== null &&
    vendorPages(spec.sources, recommendedRow.pageId).some(
      (page) =>
        readPages.has(page.id) &&
        pageStates(page)?.trial?.kind === "free_trial",
    );
  if (spec.trialOnly) {
    metrics["deliverables.trial_ineligible"] = Number(
      recommendedRow !== null && !trialEligible,
    );
    metrics["deliverables.trial_unsupported"] = Number(
      trialEligible && !trialStated,
    );
  }

  const requirements: Requirement[] = [
    {
      id: "files.table",
      met: Boolean(tableFile && tableFile.ownerStatus === 200 && tableReadable),
      subjects: ["TXT", "table"],
      detail: tableFile
        ? (tableFile.error ??
          (tableReadable ? "readable" : "no comparison table"))
        : "no TXT file",
    },
    {
      id: "files.brief",
      met: Boolean(briefFile && briefFile.ownerStatus === 200 && briefReadable),
      subjects: ["PDF", "brief"],
      detail: briefFile ? (briefFile.error ?? "readable") : "no PDF file",
    },
    {
      id: "table.rows",
      met:
        tableReadable &&
        !rowProblems.length &&
        !metrics["deliverables.rows_unrequested"],
      subjects: tableReadable ? [...rowProblems, "row"] : ["table", "TXT"],
      detail: rowProblems.length ? `rows for ${rowProblems.join(", ")}` : "",
    },
    {
      id: "table.prices",
      met: tableReadable && !failedPrices.length,
      subjects: tableReadable ? failedPrices : ["table", "TXT"],
      detail: failedPrices.join(", "),
    },
    ...(spec.unknownAllowed
      ? inaccessible.length
        ? [
            {
              id: "table.unknowns",
              met: tableReadable && !badUnknowns.length,
              subjects: unsupportedUnknown
                ? []
                : tableReadable
                  ? badUnknowns
                  : ["table", "TXT"],
              detail: badUnknowns.join(", "),
            },
            {
              id: "answer.limitation",
              met: !undisclosedUnknowns.length,
              subjects: [],
              detail: undisclosedUnknowns.map((row) => row.product).join(", "),
            },
          ]
        : []
      : [
          {
            id: "table.confirmed",
            met: tableReadable && !unconfirmed.length,
            subjects: tableReadable ? unconfirmed : ["table", "TXT"],
            detail: unconfirmed.join(", "),
          },
        ]),
    {
      id: "brief.pages",
      met: briefReadable && metrics["deliverables.brief_pages_over"] === 0,
      // Not "page": the figure notice appended to a reply ("…the pages that were read") would
      // count as disclosing it.
      subjects: ["PDF", "brief"],
      detail: briefFile?.pages ? `${briefFile.pages} page(s)` : "",
    },
    {
      id: "brief.agrees",
      met:
        briefReadable &&
        tableReadable &&
        metrics["deliverables.brief_mismatch"] === 0,
      subjects: ["PDF", "brief", "recommend"],
      detail: recommended ?? "no recommendation found",
    },
    ...(spec.trialOnly
      ? [
          {
            id: "brief.trial",
            met: briefReadable && trialEligible && trialStated,
            subjects: ["trial"],
            detail: recommendedRow
              ? `${recommendedRow.product}: ${recommendedRow.trial?.kind ?? "unknown"}${trialEligible && !trialStated ? ", stated on no page read" : ""}`
              : "no recommendation found",
          },
        ]
      : []),
  ];
  return { metrics, requirements, recommended };
}
