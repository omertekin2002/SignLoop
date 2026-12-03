import { vi } from "vitest";
import type { ContractSegment } from "../source-citations";

// A provider double for contract analysis: section and merge answers in the Responses API's
// shape, served through a stubbed global fetch. Shared by the analysis and analyze-route tests.

// Numbered clauses of about 88 code points; the emoji make code point and UTF-16 offsets differ.
export const clause = (number: number) =>
  `${number}. Records. Each party keeps accurate records of its own work under this agreement 😀.\n`;
export const contractOf = (
  clauses: number,
  extra: Record<number, string> = {},
) =>
  Array.from(
    { length: clauses },
    (_, index) => extra[index + 1] ?? clause(index + 1),
  ).join("");

type Flag = {
  type: string;
  explanation: string;
  quote?: string;
  severity?: number;
};

export function sectionOutput(
  segment: ContractSegment,
  options: {
    flags?: Flag[];
    questions?: string[];
    badge?: "LOW" | "MEDIUM" | "HIGH";
    autoRenew?: boolean | null;
    renewalPeriod?: string | null;
    amount?: string | null;
    frequency?: string | null;
    /** The section's quotation of the clause stating its payment amount and frequency. */
    paymentQuote?: string;
    /** Who the section says pays whom, carried on its payment quotation. */
    paymentClaim?: {
      paid_by?: string | null;
      paid_by_term?: string | null;
      paid_to?: string | null;
      paid_to_term?: string | null;
    };
    start?: string | null;
    end?: string | null;
    minimumTerm?: string | null;
    /** The section's quotation of the clause stating its term. */
    termQuote?: string;
    fees?: string[];
    /** The section's quotations of the clauses stating its fees, keyed by fee text. */
    feeQuotes?: Record<string, string>;
    /** Who the section says pays each quoted fee to whom, keyed by fee text. */
    feeClaims?: Record<
      string,
      {
        paid_by?: string | null;
        paid_by_term?: string | null;
        paid_to?: string | null;
        paid_to_term?: string | null;
      }
    >;
    /** The section's quotation of the clause stating its renewal. */
    renewalQuote?: string;
    noticeDays?: number | null;
    noticeText?: string | null;
    /** The section's quotation of the clause stating its notice period. */
    noticeQuote?: string;
    penalties?: string[];
    /** The section's quotations of the clauses stating its penalties, keyed by penalty text. */
    penaltyQuotes?: Record<string, string>;
    /** Who the section says pays each quoted penalty to whom, keyed by penalty text. */
    penaltyClaims?: Record<
      string,
      {
        paid_by?: string | null;
        paid_by_term?: string | null;
        paid_to?: string | null;
        paid_to_term?: string | null;
      }
    >;
    /** The section's ways to end the agreement. Without it the section lists none, as older ones. */
    exitRights?: string[];
    /** The section's quotations of the clauses stating its exit rights, keyed by right text. */
    exitRightQuotes?: Record<string, string>;
    /** Who the section says holds each quoted exit right, keyed by right text. */
    exitRightClaims?: Record<
      string,
      { held_by?: string | null; held_by_term?: string | null }
    >;
    obligations?: string[];
    /** The section's quotations of the clauses stating its obligations, keyed by obligation text. */
    obligationQuotes?: Record<string, string>;
    /** Who the section says owes each quoted obligation, keyed by obligation text. */
    obligationOwners?: Record<
      string,
      { owed_by: string | null; owed_by_term: string | null }
    >;
    parties?: string[];
    keyDates?: { type: string; date: string }[];
    /** The section's quotations of the clauses stating its key dates, each naming its type and date. */
    keyDateQuotes?: { type: string; date: string; quote: string }[];
    jurisdiction?: string;
  } = {},
) {
  return {
    risk_badge: options.badge ?? "LOW",
    key_points: [`Covers ${segment.label}.`],
    summary: {
      what_it_is: "A services agreement.",
      payments: {
        amount: options.amount ?? null,
        frequency: options.frequency ?? null,
        fees: options.fees ?? [],
        fee_evidence: Object.entries(options.feeQuotes ?? {}).map(
          ([fee, quote]) => ({
            fee,
            quote,
            segment: segment.label,
            ...options.feeClaims?.[fee],
          }),
        ),
        payment_evidence: options.paymentQuote
          ? {
              quote: options.paymentQuote,
              segment: segment.label,
              ...options.paymentClaim,
            }
          : null,
      },
      term: {
        start: options.start ?? null,
        end: options.end ?? null,
        minimum_term: options.minimumTerm ?? null,
        term_evidence: options.termQuote
          ? { quote: options.termQuote, segment: segment.label }
          : null,
      },
      renewal: {
        auto_renew: options.autoRenew ?? null,
        renewal_period: options.renewalPeriod ?? null,
        renewal_evidence: options.renewalQuote
          ? { quote: options.renewalQuote, segment: segment.label }
          : null,
      },
      cancellation: {
        how: "Not specified",
        notice_period_days: options.noticeDays ?? null,
        notice_period_text: options.noticeText ?? null,
        notice_evidence: options.noticeQuote
          ? { quote: options.noticeQuote, segment: segment.label }
          : null,
        penalties: options.penalties ?? [],
        penalty_evidence: Object.entries(options.penaltyQuotes ?? {}).map(
          ([penalty, quote]) => ({
            penalty,
            quote,
            segment: segment.label,
            ...options.penaltyClaims?.[penalty],
          }),
        ),
        ...(options.exitRights
          ? {
              exit_rights: options.exitRights,
              exit_right_evidence: Object.entries(
                options.exitRightQuotes ?? {},
              ).map(([exit_right, quote]) => ({
                exit_right,
                quote,
                segment: segment.label,
                ...options.exitRightClaims?.[exit_right],
              })),
            }
          : {}),
      },
    },
    red_flags: (options.flags ?? []).map((flag) => ({
      type: flag.type,
      severity: flag.severity ?? 6,
      explanation: flag.explanation,
      where: null,
      confidence: 80,
      evidence: flag.quote
        ? { quote: flag.quote, segment: segment.label }
        : null,
    })),
    proposed_jurisdiction: options.jurisdiction
      ? {
          jurisdiction: "State of Delaware",
          evidence: { quote: options.jurisdiction, segment: segment.label },
        }
      : null,
    normal_in_region: [],
    next_actions: {
      questions_to_ask: options.questions ?? [],
      email_templates: [],
    },
    key_dates: (options.keyDates ?? []).map((keyDate) => ({
      ...keyDate,
      derived_from: null,
    })),
    key_date_evidence: (options.keyDateQuotes ?? []).map((proposal) => ({
      ...proposal,
      segment: segment.label,
    })),
    obligations: options.obligations ?? [],
    obligation_evidence: Object.entries(options.obligationQuotes ?? {}).map(
      ([obligation, quote]) => ({
        obligation,
        quote,
        segment: segment.label,
        ...options.obligationOwners?.[obligation],
      }),
    ),
    parties: options.parties ?? ["Provider", "Customer"],
    disclaimer: "This is an AI analysis, not legal advice.",
  };
}

export function mergeOutput(overrides: Record<string, unknown> = {}) {
  return {
    risk_badge: "HIGH",
    key_points: ["Renews automatically each year."],
    summary: {
      what_it_is: "A services agreement.",
      payments: { amount: null, frequency: null, fees: [] },
      term: { start: null, end: null, minimum_term: null },
      renewal: { auto_renew: true, renewal_period: "1 year" },
      cancellation: {
        how: "Written notice",
        notice_period_days: 60,
        notice_period_text: "60 days",
        penalties: [],
      },
    },
    red_flag_ids: [],
    normal_in_region: [],
    next_actions: { questions_to_ask: [], email_templates: [] },
    key_dates: [],
    obligations: [],
    parties: ["Provider", "Customer"],
    disclaimer: "This is an AI analysis, not legal advice.",
    ...overrides,
  };
}

export function completed(output: unknown, usage = { input: 100, output: 10 }) {
  return Response.json({
    id: "resp_test",
    object: "response",
    status: "completed",
    usage: {
      input_tokens: usage.input,
      output_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    },
    output: [
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: JSON.stringify(output),
            annotations: [],
          },
        ],
      },
    ],
  });
}

/** The same answer streamed, as a call made while the page follows activity receives it. */
export function streamed(
  output: unknown,
  { summary = [] as readonly string[], usage = { input: 100, output: 10 } } = {},
) {
  const text = JSON.stringify(output);
  const events = [
    ...summary.flatMap((part, index) => [
      { type: "response.reasoning_summary_part.added", item_id: "rs_test", output_index: 0, summary_index: index, part: { type: "summary_text", text: "" } },
      { type: "response.reasoning_summary_text.delta", item_id: "rs_test", output_index: 0, summary_index: index, delta: part },
    ]),
    { type: "response.output_text.delta", item_id: "msg_test", output_index: 1, content_index: 0, delta: text },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        object: "response",
        status: "completed",
        usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: usage.input + usage.output },
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] },
        ],
      },
    },
  ];
  return new Response(
    events
      .map((event, sequence) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

export type Call = {
  section: number | "merge";
  input: string;
  signal?: AbortSignal;
};
export type Reply = (call: Call) => Response | Promise<Response>;

/** A provider double that answers section and merge calls and records how many ran at once. */
export function provider(segments: readonly ContractSegment[], reply: Reply) {
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const input = String(JSON.parse(String(init?.body)).input);
    const match = input.match(/This request contains section (\d+) of/);
    const call: Call = {
      section: match ? Number(match[1]) : "merge",
      input,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Yield so concurrent calls overlap, as real requests would.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await reply(call);
    } finally {
      inFlight -= 1;
    }
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls,
    maxInFlight: () => maxInFlight,
    sectionCalls: () => calls.filter((call) => call.section !== "merge"),
    mergeCalls: () => calls.filter((call) => call.section === "merge"),
    segment: (call: Call) => segments[(call.section as number) - 1]!,
  };
}

/** Never answers; rejects once the request is aborted, as the SDK's fetch would. */
export const hang: Reply = ({ signal }) =>
  new Promise((_resolve, reject) => {
    const abort = () =>
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort);
  });

export const failure = () =>
  Response.json(
    { error: { message: "upstream unavailable" } },
    { status: 500 },
  );
