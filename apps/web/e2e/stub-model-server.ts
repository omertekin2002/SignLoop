import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  asksForJsonObject,
  createStubTaskControl,
  decideTask,
  holdExpiredAnswer,
  isRecord,
  isResearcherCall,
  readTaskCall,
  selectScript,
  STUB_TASK_FAILURE,
  toolNames,
  userMessageText,
  type StubControl,
  type TaskAnswer,
  type TaskCall,
  type TaskHoldOutcome,
} from "./stub-task-mode";
import {
  createStubTurnControl,
  decideTurn,
  readTurnCall,
  STUB_TURN_FAILURE,
  turnCallId,
  type TurnCall,
} from "./stub-turn-mode";

export type StubModelServer = {
  url: string;
  requests(): StubModelRequest[];
  close(): Promise<void>;
};

export type StubModelServerOptions = {
  /** How long a held task decision waits before the stub answers it anyway (HOLD_LIMIT_MS by default). */
  holdLimitMs?: number;
};

/** What the stub keeps of each POST /responses it answered, for the tests' assertions. */
export type StubModelRequest = {
  model: string;
  kind: "title" | "reply" | "analysis" | "task" | "task-review" | "turn";
  /**
   * The text of the last user message in the request; for an analysis, its whole prompt; for a
   * task or scripted-turn request, the token of the script that answered it ("" for none).
   */
  question: string;
  /** Names of the tools the request offered; the stub calls one only in task and turn mode. */
  tools: string[];
  /** The request's system text (instructions and system or developer messages), bounded. */
  system: string;
  // Task and turn records only: recorded on receipt and completed when the request is answered or aborted,
  // so a spec can read a held decision's request while it waits.
  /** The registered token that selected the script. */
  token?: string;
  /** A decision's current request, or a review's instructions JSON, bounded. */
  request?: string;
  /** The tool names the answer called, ["text"] for an answer, or ["error"] for HTTP 500. */
  answered?: string[];
  /** The client went away while the decision was held; nothing was written. */
  aborted?: true;
  /** The hold reached its limit before a release. */
  expired?: true;
  /** How long the decision was held, in milliseconds. */
  heldMs?: number;
  /** Turn records only: the script step this request asked for, from 0. */
  step?: number;
  /** Turn records only: the owner's messages that arrived while the turn worked. */
  steers?: string[];
  /** When the stub received the request, in milliseconds since the epoch. */
  receivedAt?: number;
};

export const STUB_MODEL = "e2e-stub";

/** The reasoning summary a streamed analysis sends before its JSON, in two parts. */
export const STUB_ANALYSIS_REASONING = [
  "**Reading the stub contract**\n\nThe e2e stub returns its fixed analysis.",
  "**Checking the quotations**\n\nEvery quotation appears in the fixture contract.",
] as const;

// The app names a new saved chat through the same pipeline as the answer (lib/chat-title.ts); its
// system prompt starts with this sentence.
const TITLE_PROMPT = "Create a short, specific title for a conversation";

// Kept bounded so a long run cannot grow the stub's memory without limit.
const MAX_RECORDED_REQUESTS = 200;
const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const MAX_RECORDED_SYSTEM_CHARACTERS = 32_000;
const MAX_RECORDED_TASK_REQUEST_CHARACTERS = 1_000;

/** A question's first line: all the stub's reply quotes and its title names. */
function firstLine(question: string): string {
  return question.split("\n", 1)[0]!;
}

/**
 * The fixed reply, with some Markdown, quoting the question's first line so a test can see it
 * arrived. Later lines are not quoted, so words only there are held by the question alone (the
 * chat search test finds a chat by them).
 */
export function stubReply(question: string): string {
  return [
    `Stub reply to: ${firstLine(question)}`,
    "",
    "- **Notice period:** sixty days",
    "- **Renewal:** automatic",
    "",
    "This reply comes from the end-to-end stub model.",
  ].join("\n");
}

// A saved chat about one contract carries this note in its instructions (lib/contract-tools.ts).
const FOCUS_NOTE = "This conversation is about one of the user's contracts";

/** In a reply about the fixture contract: a quotation that appears in it word for word. */
export const STUB_FOCUSED_FOUND_QUOTE =
  "The Provider's total liability under this agreement is limited to the fees paid in the previous month";
/** In the same reply: a quotation the fixture contract does not contain. */
export const STUB_FOCUSED_INVENTED_QUOTE =
  "The Client may cancel at any time without paying any fee";

/**
 * The reply to a chat about a contract: the plain reply, then one verbatim quotation of the fixture
 * contract in a blockquote and one invented inline quotation, so the app's quotation check marks one
 * found and one not found.
 */
export function stubFocusedReply(question: string): string {
  return [
    stubReply(question),
    "",
    `> ${STUB_FOCUSED_FOUND_QUOTE}.`,
    "",
    `It also says "${STUB_FOCUSED_INVENTED_QUOTE}."`,
  ].join("\n");
}

/**
 * The contract the analysis fixture describes (e2e/fixtures/e2e-services-agreement.txt). Every
 * quotation in stubAnalysis() appears in it exactly once, word for word, so the app's citation check
 * (lib/source-citations.ts) verifies them when the stub analyses this text.
 */
export const STUB_CONTRACT_FIXTURE = new URL("./fixtures/e2e-services-agreement.txt", import.meta.url);

/** The findings the stub's analysis reports, each with the contract sentence it quotes. */
export const STUB_ANALYSIS_FLAGS = [
  {
    type: "Automatic renewal",
    explanation: "The agreement renews for another year unless notice is given 60 days before the term ends.",
    quote:
      "This agreement renews automatically for successive twelve-month terms unless either party gives 60 days' written notice before the end of the current term.",
  },
  {
    type: "Late payment interest",
    explanation: "Unpaid invoices accrue interest at 4% a month, which compounds quickly.",
    quote: "Late payments accrue interest at 4% per month until paid in full.",
  },
  {
    type: "Liability cap",
    explanation: "The Provider's liability is capped at one month of fees.",
    quote: "The Provider's total liability under this agreement is limited to the fees paid in the previous month.",
  },
] as const;

/** The stub's quotation of the clause stating the notice period, with what starts its clock. */
export const STUB_NOTICE_QUOTE =
  "unless either party gives 60 days' written notice before the end of the current term.";

/**
 * The stub's quotation of the clause stating that the agreement renews and for how long. The first
 * finding quotes the whole sentence, which starts with it.
 */
export const STUB_RENEWAL_QUOTE = "This agreement renews automatically for successive twelve-month terms";

/**
 * The stub's quotation of the clause stating the payment amount and frequency. The late-interest
 * finding quotes the next line, which also mentions payments.
 */
export const STUB_PAYMENT_QUOTE =
  "The Client will pay the Provider a monthly fee of 1,200 GBP, invoiced on the first day of each month.";

/**
 * Who the stub says pays whom on that payment, exactly as its `parties` lists them, and the words
 * in the quotation naming each. The payer is named first and the payee after it, with no third
 * party, so the server's check (`lib/payment-parties.ts`) keeps both.
 */
export const STUB_PAYER = "The Client";
export const STUB_PAYER_TERM = "The Client";
export const STUB_PAYEE = "Example Studio Ltd";
export const STUB_PAYEE_TERM = "the Provider";

/**
 * The model's claim of who pays whom, carried on each payment quotation and on the fee quotation the
 * stub proposes (both name the same payer and payee by the same words).
 */
const STUB_PAYMENT_CLAIM = {
  paid_by: STUB_PAYER,
  paid_by_term: STUB_PAYER_TERM,
  paid_to: STUB_PAYEE,
  paid_to_term: STUB_PAYEE_TERM,
};

/**
 * The stub's quotation of the clause stating the term: when it starts and how long it lasts. The
 * next two lines, quoted for renewal and the penalty, also speak of the term.
 */
export const STUB_TERM_QUOTE =
  "This agreement starts on the date of the order form and lasts for twelve months.";

/** The stub's one cancellation penalty, as the Penalties box lists it. */
export const STUB_PENALTY = "Early termination fee equal to two months' fees";

/** The stub's quotation of the clause stating that penalty. */
export const STUB_PENALTY_QUOTE =
  "If the Client ends this agreement before the end of the current term, the Client must pay an early termination fee equal to two months' fees.";

/**
 * Who the stub says pays that penalty: the Client, named first in its quotation. The quotation
 * names no payee, so the claim gives none and the page says "Paid by The Client".
 */
export const STUB_PENALTY_PAYER_TERM = "Client";
const STUB_PENALTY_CLAIM = {
  paid_by: STUB_PAYER,
  paid_by_term: STUB_PENALTY_PAYER_TERM,
  paid_to: null,
  paid_to_term: null,
};

/**
 * The stub's first way to end the agreement, as "Ways to end it" lists it: either party may stop the
 * renewal. Its quotation is the renewal sentence up to the notice, which gives the right to "either
 * party" with no party named before it, so the server's check (`lib/exit-rights.ts`) keeps "either".
 * It stops short of the whole sentence, which the first finding quotes, so each has its own text.
 */
export const STUB_EITHER_EXIT_RIGHT =
  "Either party may stop automatic renewal with 60 days' written notice before the end of the current term";
export const STUB_EITHER_EXIT_RIGHT_QUOTE =
  "This agreement renews automatically for successive twelve-month terms unless either party gives 60 days' written notice";

/**
 * The stub's second way to end the agreement: the Client may end it early. Its quotation is the
 * early-termination sentence's condition, which names the Client first by "Client"; the penalty
 * quotes the whole sentence.
 */
export const STUB_CLIENT_EXIT_RIGHT = "The Client may end the agreement before the end of the current term";
export const STUB_CLIENT_EXIT_RIGHT_QUOTE =
  "If the Client ends this agreement before the end of the current term";
export const STUB_CLIENT_EXIT_RIGHT_HOLDER_TERM = "Client";

/**
 * The stub's third way to end the agreement. Its quotation is passive ("may be terminated") and names
 * no party, so the stub claims no holder and the server stores it as Unclear: a quoted item the
 * "Before you sign" card lists under "Unclear who owes, pays or holds this".
 */
export const STUB_UNCLEAR_EXIT_RIGHT =
  "End the agreement by written notice if the services are suspended for more than 30 days";
export const STUB_UNCLEAR_EXIT_RIGHT_QUOTE =
  "This agreement may be terminated by written notice if the services are suspended for more than 30 days.";

/** The stub's one extra fee, as the Fees group lists it. */
export const STUB_FEE = "Late payment fee of 50 GBP";

/**
 * The stub's quotation of the clause stating that fee. It names the payer first and the payee after
 * it, like the payment's, so the server's check keeps both for the fee too.
 */
export const STUB_FEE_QUOTE =
  "The Client must pay the Provider a late payment fee of 50 GBP for any invoice paid more than 14 days after its due date.";

/** The stub's one obligation, as the Obligations in the contract card lists it. */
export const STUB_OBLIGATION = "Design, host and maintain the Client's website";

/** The stub's quotation of the clause stating that obligation. */
export const STUB_OBLIGATION_QUOTE =
  "The Provider will design, host and maintain the Client's website as described in the order form.";

/**
 * The party the stub says owes that obligation, exactly as its `parties` lists it, and the words in
 * the quotation naming it. The quotation also names "the Client" after the Provider, so the
 * first-named-party rule (`lib/obligation-attribution.ts`) keeps the attribution.
 */
export const STUB_OBLIGATION_OWNER = "Example Studio Ltd";
export const STUB_OBLIGATION_OWNER_TERM = "The Provider";

/**
 * A second obligation the stub states without proposing a quotation, so the page and the brief mark
 * it "No verified quotation" and list it under Before you sign.
 */
export const STUB_UNQUOTED_OBLIGATION = "Pay each invoice within 14 days of its due date";

/** The stub's one key date, as the Key dates card lists it: its exact type and date. */
export const STUB_KEY_DATE = { type: "PRICE_REVIEW", date: "1 April each year" } as const;

/** The analysis's own explanation of where that date comes from (`derived_from`), not contract text. */
export const STUB_KEY_DATE_DERIVED_FROM = "The yearly fee review in the Fees clause";

/** The stub's quotation of the clause stating that key date. */
export const STUB_KEY_DATE_QUOTE = "The Provider may review the monthly fee once a year, on 1 April.";

/** The stub's one question to ask, which the page lists only under Before you sign. */
export const STUB_QUESTION = "Can the late-payment interest be reduced?";

/** The fixture analysis's risk badge, as the Analysis History card shows it. */
export const STUB_RISK_BADGE = "MEDIUM";

export const STUB_ANALYSIS_SUMMARY = "A twelve-month agreement for website design, hosting and maintenance.";

/**
 * A revised draft of the fixture contract (e2e/fixtures/e2e-services-agreement-revised.txt): the
 * monthly fee rises to 1,500 GBP and the late-payment interest clause is gone. Its text carries
 * STUB_REVISED_MARKER, which makes the stub answer with stubRevisedAnalysis() instead.
 */
export const STUB_REVISED_CONTRACT_FIXTURE = new URL(
  "./fixtures/e2e-services-agreement-revised.txt",
  import.meta.url,
);

/** The line that marks the revised draft, so the stub can tell the two drafts apart. */
export const STUB_REVISED_MARKER = "This revised draft replaces the earlier draft of this agreement.";

/** The revised draft's payment clause, with the new monthly fee. */
export const STUB_REVISED_PAYMENT_QUOTE =
  "The Client will pay the Provider a monthly fee of 1,500 GBP, invoiced on the first day of each month.";

/** The revised draft's one question to ask, in place of STUB_QUESTION. */
export const STUB_REVISED_QUESTION = "Why did the monthly fee rise to 1,500 GBP?";

/** The topic and sentences of the stub's one project difference (stubProjectDifference). */
export const STUB_PROJECT_DIFFERENCE = {
  topic: "Fee",
  contract_says: "The contract sets a monthly fee of 1,200 GBP.",
  project_says: "The project document states its own terms for the fee.",
} as const;

// The first project context document as buildAnalysisPrompt (lib/analysis.ts) lays it out: its
// label, title and type lines, an optional line counting what the stored excerpt omits, its text.
const FIRST_PROJECT_CONTEXT =
  /--- BEGIN UNTRUSTED PROJECT CONTEXT 1 ---\nLabel: (project-context-1)\nTitle: .*\nType: .*\n(?:\[The stored excerpt omits \d+ characters from the original document\.\]\n)?([\s\S]*?)\n--- END UNTRUSTED PROJECT CONTEXT 1 ---/;

/**
 * The stub's one project difference, when the prompt holds project context: the fixture's payment
 * clause against the first sentence (up to its first full stop, within its first line) of the
 * first project context document, quoted from the prompt as a model would, so both quotations
 * verify. Null when the prompt holds no project context.
 */
export function stubProjectDifference(prompt: string) {
  const match = FIRST_PROJECT_CONTEXT.exec(prompt);
  if (!match) return null;
  const firstLine = match[2]!.trimStart().split("\n")[0]!;
  const stop = firstLine.indexOf(". ");
  const quote = (stop >= 0 ? firstLine.slice(0, stop + 1) : firstLine).trim();
  if (!quote) return null;
  return {
    ...STUB_PROJECT_DIFFERENCE,
    contract_evidence: { quote: STUB_PAYMENT_QUOTE, segment: "full" },
    project_evidence: { quote, document: match[1]! },
  };
}

/**
 * The fixed analysis, in the JSON shape lib/analysis.ts asks a model for (buildAnalysisPrompt) and
 * parses (AnalysisResultSchema). The fixture is short enough to be one "full" segment. An analysis
 * prompt holding STUB_REVISED_MARKER gets stubRevisedAnalysis() instead, and one holding
 * STUB_LONG_MARKER or STUB_LONG_SUMMARY (a section of the long fixture, or the merge of its
 * sections) gets stubLongAnalysis(). A prompt holding project context also gets
 * `project_differences` with stubProjectDifference(); one without is answered exactly as before,
 * with no such key.
 */
export function stubAnalysis(prompt = "") {
  if (prompt.includes(STUB_LONG_MARKER) || prompt.includes(STUB_LONG_SUMMARY)) {
    return stubLongAnalysis(prompt);
  }
  const analysis = prompt.includes(STUB_REVISED_MARKER) ? stubRevisedAnalysis() : fixtureAnalysis();
  const difference = stubProjectDifference(prompt);
  return difference ? { ...analysis, project_differences: [difference] } : analysis;
}

/** The analysis of the fixture contract itself. */
function fixtureAnalysis() {
  return {
    risk_badge: STUB_RISK_BADGE,
    key_points: [
      "The agreement renews automatically each year.",
      "Late payments accrue interest every month.",
    ],
    summary: {
      what_it_is: STUB_ANALYSIS_SUMMARY,
      payments: {
        amount: "1,200 GBP",
        frequency: "Monthly",
        fees: [STUB_FEE],
        fee_evidence: [
          { fee: STUB_FEE, quote: STUB_FEE_QUOTE, segment: "full", ...STUB_PAYMENT_CLAIM },
        ],
        payment_evidence: { quote: STUB_PAYMENT_QUOTE, segment: "full", ...STUB_PAYMENT_CLAIM },
      },
      term: {
        start: "The date of the order form",
        end: null,
        minimum_term: "12 months",
        term_evidence: { quote: STUB_TERM_QUOTE, segment: "full" },
      },
      renewal: {
        auto_renew: true,
        renewal_period: "12 months",
        renewal_evidence: { quote: STUB_RENEWAL_QUOTE, segment: "full" },
      },
      cancellation: {
        how: "Written notice before the end of the current term.",
        notice_period_days: 60,
        notice_period_text: "60 days",
        notice_evidence: { quote: STUB_NOTICE_QUOTE, segment: "full" },
        penalties: [STUB_PENALTY],
        penalty_evidence: [
          { penalty: STUB_PENALTY, quote: STUB_PENALTY_QUOTE, segment: "full", ...STUB_PENALTY_CLAIM },
        ],
        exit_rights: [STUB_EITHER_EXIT_RIGHT, STUB_CLIENT_EXIT_RIGHT, STUB_UNCLEAR_EXIT_RIGHT],
        exit_right_evidence: [
          {
            exit_right: STUB_EITHER_EXIT_RIGHT,
            quote: STUB_EITHER_EXIT_RIGHT_QUOTE,
            segment: "full",
            held_by: "either",
            held_by_term: null,
          },
          {
            exit_right: STUB_CLIENT_EXIT_RIGHT,
            quote: STUB_CLIENT_EXIT_RIGHT_QUOTE,
            segment: "full",
            held_by: STUB_PAYER,
            held_by_term: STUB_CLIENT_EXIT_RIGHT_HOLDER_TERM,
          },
          {
            exit_right: STUB_UNCLEAR_EXIT_RIGHT,
            quote: STUB_UNCLEAR_EXIT_RIGHT_QUOTE,
            segment: "full",
            held_by: null,
            held_by_term: null,
          },
        ],
      },
    },
    red_flags: STUB_ANALYSIS_FLAGS.map(({ type, explanation, quote }, index) => ({
      type,
      severity: 7 - index,
      explanation,
      where: null,
      confidence: 90,
      evidence: { quote, segment: "full" },
    })),
    proposed_jurisdiction: null,
    normal_in_region: [],
    next_actions: {
      questions_to_ask: [STUB_QUESTION],
      email_templates: [],
    },
    key_dates: [{ ...STUB_KEY_DATE, derived_from: STUB_KEY_DATE_DERIVED_FROM }],
    key_date_evidence: [{ ...STUB_KEY_DATE, quote: STUB_KEY_DATE_QUOTE, segment: "full" }],
    obligations: [STUB_OBLIGATION, STUB_UNQUOTED_OBLIGATION],
    obligation_evidence: [
      {
        obligation: STUB_OBLIGATION,
        quote: STUB_OBLIGATION_QUOTE,
        segment: "full",
        owed_by: STUB_OBLIGATION_OWNER,
        owed_by_term: STUB_OBLIGATION_OWNER_TERM,
      },
    ],
    parties: [STUB_OBLIGATION_OWNER, STUB_PAYER],
    disclaimer: "This is an AI analysis, not legal advice.",
  };
}

/**
 * The analysis of the revised draft: the payment states the new fee from its new clause, without
 * claiming a payee (so Compare lists the payment under "Who owes, pays or holds this changed": paid
 * by the Client to the Provider, then by the Client), the late-payment interest finding is gone
 * with its clause, and the question changes. Everything else is stubAnalysis()'s, quoting clauses
 * the revised draft keeps word for word.
 */
export function stubRevisedAnalysis() {
  const analysis = fixtureAnalysis();
  return {
    ...analysis,
    summary: {
      ...analysis.summary,
      payments: {
        ...analysis.summary.payments,
        amount: "1,500 GBP",
        payment_evidence: {
          quote: STUB_REVISED_PAYMENT_QUOTE,
          segment: "full",
          ...STUB_PAYMENT_CLAIM,
          paid_to: null,
          paid_to_term: null,
        },
      },
    },
    red_flags: analysis.red_flags.filter((flag) => flag.type !== "Late payment interest"),
    next_actions: { ...analysis.next_actions, questions_to_ask: [STUB_REVISED_QUESTION] },
  };
}

/**
 * The long fixture (stubLongContract()): the fixture contract followed by STUB_LONG_SCHEDULE_COUNT
 * schedules, long enough (over the 15,000-code-point CONTRACT_ANALYSIS_LIMIT) that the app analyses
 * it in several sections and then merges them (analyzeSections in lib/analysis.ts). Every schedule
 * ends with this line, as a page footer would, so every section's prompt holds it and the stub
 * answers that prompt with stubLongAnalysis().
 */
export const STUB_LONG_MARKER = "Long services agreement, signed-in performance fixture: end of schedule.";

/**
 * The long analysis's `what_it_is`. The merge prompt holds each section's summary, so this marks the
 * merge of the long fixture's sections as STUB_LONG_MARKER marks a section.
 */
export const STUB_LONG_SUMMARY =
  "Stub long analysis: a website services agreement with twenty-four schedules of services.";

const LONG_TOPICS = [
  "Hosting", "Backups", "Security patches", "Content updates", "Analytics", "Search optimisation",
  "Accessibility", "Email delivery", "Domain management", "Payment gateway", "Translations",
  "Image library", "Support desk", "Uptime monitoring", "Data exports", "Training", "Design reviews",
  "Load testing", "Newsletter", "Forms", "Archive", "Mobile layout", "Reporting", "Handover",
] as const;
export const STUB_LONG_SCHEDULE_COUNT = LONG_TOPICS.length;

/** How many project differences the long analysis holds: MAX_PROJECT_DIFFERENCES, the stored cap. */
export const STUB_LONG_DIFFERENCE_COUNT = 12;

// buildAnalysisPrompt asks for at most MAX_PROMPT_PROJECT_DIFFERENCES (lib/project-differences.ts)
// differences per prompt, and the stub obeys it as a model would.
const PROMPT_DIFFERENCE_CAP = 8;

/**
 * The project documents the contract-performance spec adds to the long fixture's project, in the
 * prompt's order (most recent first, so the spec adds them last to first), as the analysis reads
 * them: the first two longer than the 3,000-character per-document budget, so the database query
 * and the prompt cut them; five short ones read whole; and the last cut by what is left of the
 * 8,000-character total budget. Each document starts with the project quotations of the
 * differences it holds (`differences`, numbered from 1), which every cut keeps.
 */
export const STUB_LONG_PROJECT_DOCUMENTS = [
  { title: "Statement of work", documentType: "statement_of_work", length: 4_200, differences: [1, 2, 3] },
  { title: "Client brief", documentType: "brief", length: 3_600, differences: [4, 5] },
  { title: "Kickoff meeting notes", documentType: "notes", length: 0, differences: [6] },
  { title: "Week two meeting notes", documentType: "notes", length: 0, differences: [7] },
  { title: "Support policy", documentType: "policy", length: 0, differences: [8] },
  { title: "Hosting checklist", documentType: "checklist", length: 0, differences: [9] },
  { title: "Email from the client", documentType: "email", length: 0, differences: [10] },
  { title: "Prior agreement", documentType: "prior_contract", length: 2_400, differences: [11, 12] },
].map(({ title, documentType, length, differences }) => {
  const quotes = differences.map((number) => longDifferenceProjectQuote(number)).join(" ");
  // A short document is its quotations and one closing sentence; a long one is padded to `length`.
  let text = `${quotes} Nothing else in this document concerns the schedules.`;
  for (let note = 1; text.length < length; note++)
    text += ` Note ${note}: the ${title.toLowerCase()} repeats the usual working arrangements for this project.`;
  return { title, documentType, text: length ? text.slice(0, length) : text };
});

/** The schedule (1-based) whose response-time clause the `number`th long difference quotes. */
function longDifferenceSchedule(number: number) {
  return number * 2;
}

function longDifferenceProjectQuote(number: number) {
  const topic = LONG_TOPICS[longDifferenceSchedule(number) - 1]!;
  return `${topic} responses are expected within ${number + 20} business days.`;
}

/** One schedule of the long fixture: its clauses and the analysis items quoting them. */
function longSchedule(index: number) {
  const number = index + 1;
  const topic = LONG_TOPICS[index]!;
  const lower = topic.toLowerCase();
  // The even-numbered schedules hold the differences, so they spread over every section and none
  // holds more than one prompt may list.
  const difference = number % 2 === 0 ? number / 2 : null;
  return {
    number,
    topic,
    finding: {
      type: `${topic} suspension`,
      explanation: `Stub finding: the Provider may suspend ${lower} work when an invoice is ${number + 5} days late.`,
      quote: `For ${lower}, the Provider may suspend work under schedule ${number} without notice if any invoice is more than ${number + 5} days late.`,
    },
    question: number <= 10 ? `Stub question: can schedule ${number} allow longer before ${lower} work is suspended?` : null,
    obligation: {
      text: `Deliver each ${lower} request under schedule ${number} within ${number + 2} business days`,
      quote: `The Provider will deliver each ${lower} request under schedule ${number} within ${number + 2} business days of receiving it.`,
    },
    keyDate:
      number <= 15
        ? {
            type: "OTHER" as const,
            date: `${number} June 2027`,
            quote: `The Provider will send the schedule ${number} ${lower} report on ${number} June 2027.`,
          }
        : null,
    fee:
      number <= 10
        ? {
            text: `${topic} change fee of ${number * 25} GBP`,
            quote: `The Client must pay the Provider a ${lower} change fee of ${number * 25} GBP for each change request under schedule ${number}.`,
          }
        : null,
    exitRight:
      number <= 6
        ? {
            text: `The Client may end schedule ${number} (${lower}) on ${number * 5} days' written notice`,
            quote: `The Client may end schedule ${number} on ${number * 5} days' written notice to the Provider.`,
          }
        : null,
    difference:
      difference === null
        ? null
        : {
            topic: `${topic} response time`,
            contract_says: `The contract sets the ${lower} response time at ${number + 1} business days.`,
            project_says: `The project document expects ${lower} responses within ${difference + 20} business days.`,
            contractQuote: `Schedule ${number} sets the ${lower} response time at ${number + 1} business days.`,
            projectQuote: longDifferenceProjectQuote(difference),
          },
    filler: [
      `Work under schedule ${number} follows the change procedure in the order form.`,
      `Each ${lower} request under schedule ${number} names the pages it affects and the person who approves it.`,
      `The Provider keeps a log of schedule ${number} requests, and the Client may read that log on request.`,
      `Neither party may hand schedule ${number} work to a subcontractor without the other's written consent, which may not be unreasonably withheld.`,
      `Records of schedule ${number} work are kept for the length of this agreement and for twelve months after it ends.`,
    ].join(" "),
  };
}

const longSchedules = () => LONG_TOPICS.map((_, index) => longSchedule(index));

/**
 * The long fixture's text: the fixture contract, then its schedules, each clause on its own
 * numbered line and each schedule closed by STUB_LONG_MARKER. Every quotation in
 * stubLongAnalysis() appears in it exactly once, on one line, so it never straddles two sections.
 */
export function stubLongContract(): string {
  const schedules = longSchedules().map((schedule) =>
    [
      `Schedule ${schedule.number}. ${schedule.topic}`,
      `${schedule.number}.1 ${schedule.finding.quote}`,
      `${schedule.number}.2 ${schedule.obligation.quote}`,
      schedule.keyDate && `${schedule.number}.3 ${schedule.keyDate.quote}`,
      schedule.fee && `${schedule.number}.4 ${schedule.fee.quote}`,
      schedule.exitRight && `${schedule.number}.5 ${schedule.exitRight.quote}`,
      schedule.difference && `${schedule.number}.6 ${schedule.difference.contractQuote}`,
      `${schedule.number}.7 ${schedule.filler}`,
      STUB_LONG_MARKER,
    ]
      .filter((line): line is string => Boolean(line))
      .join("\n"),
  );
  const fixture = readFileSync(STUB_CONTRACT_FIXTURE, "utf8").trim();
  return `${[fixture, "6. Schedules", ...schedules].join("\n\n")}\n`;
}

// Every project context document in a prompt, by its label, as buildAnalysisPrompt lays them out.
const PROJECT_CONTEXT_BLOCKS =
  /--- BEGIN UNTRUSTED PROJECT CONTEXT (\d+) ---\nLabel: (project-context-\d+)\n([\s\S]*?)\n--- END UNTRUSTED PROJECT CONTEXT \1 ---/g;

/** Sets every `segment` label in a stub answer to `label`, the segment the prompt holds. */
function withSegment<T>(value: T, label: string): T {
  if (Array.isArray(value)) return value.map((item: unknown) => withSegment(item, label)) as T;
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, key === "segment" ? label : withSegment(item, label)]),
  ) as T;
}

/**
 * The analysis of the long fixture. For one section's prompt (it holds STUB_LONG_MARKER), it lists
 * only what that section's text states, quoting it under the section's label, as a model would:
 * the fixture contract's items and facts where the section holds them (the first does), then each
 * schedule's finding, obligation, key date, fee and exit right, and, when the prompt holds project
 * context, each difference whose contract clause the section holds and whose project quotation one
 * of the prompt's documents holds (at most PROMPT_DIFFERENCE_CAP, as the prompt asks). For the merge
 * prompt (it holds STUB_LONG_SUMMARY and no contract text), it lists everything, without differences:
 * the app takes red flags, quotations and differences from the sections, not from the merge.
 * Without a prompt it answers as for the merge.
 */
export function stubLongAnalysis(prompt = "") {
  const section = prompt.includes(STUB_LONG_MARKER);
  const label = /Contract segment: (full|section-\d+) /.exec(prompt)?.[1] ?? "full";
  const holds = (quote: string) => !section || prompt.includes(quote);
  const fixture = withSegment(fixtureAnalysis(), label);
  const summary = fixture.summary;
  const evidence = (quote: string) => ({ quote, segment: label });
  // Each item on its own: a section may end inside a schedule.
  const schedules = longSchedules();
  const listed = <T extends { quote: string }>(items: readonly T[]) => items.filter((item) => holds(item.quote));
  const findings = schedules.filter((schedule) => holds(schedule.finding.quote));
  const obligations = listed(schedules.map((schedule) => schedule.obligation));
  const keyDates = listed(schedules.flatMap((schedule) => (schedule.keyDate ? [schedule.keyDate] : [])));
  const fees = listed(schedules.flatMap((schedule) => (schedule.fee ? [schedule.fee] : [])));
  const exitRights = listed(schedules.flatMap((schedule) => (schedule.exitRight ? [schedule.exitRight] : [])));
  const fixtureExitRights = listed(summary.cancellation.exit_right_evidence);
  const fixtureObligations = listed(fixture.obligation_evidence);
  const fixtureHeld = holds(STUB_PAYMENT_QUOTE);

  const blocks = [...prompt.matchAll(PROJECT_CONTEXT_BLOCKS)].map((match) => ({
    label: match[2]!,
    text: match[3]!,
  }));
  const differences = section
    ? schedules
        .flatMap((schedule) => (schedule.difference ? [schedule.difference] : []))
        .flatMap(({ contractQuote, projectQuote, ...difference }) => {
          const document = blocks.find((block) => block.text.includes(projectQuote));
          return document && holds(contractQuote)
            ? [
                {
                  ...difference,
                  contract_evidence: evidence(contractQuote),
                  project_evidence: { quote: projectQuote, document: document.label },
                },
              ]
            : [];
        })
        .slice(0, PROMPT_DIFFERENCE_CAP)
    : [];

  const analysis = {
    ...fixture,
    risk_badge: "HIGH" as const,
    key_points: [
      "Stub key point: every schedule may be suspended when an invoice is late.",
      "Stub key point: each schedule sets its own response time.",
    ],
    summary: {
      what_it_is: STUB_LONG_SUMMARY,
      payments: {
        amount: fixtureHeld ? summary.payments.amount : null,
        frequency: fixtureHeld ? summary.payments.frequency : null,
        fees: [...listed(summary.payments.fee_evidence).map((item) => item.fee), ...fees.map((fee) => fee.text)],
        fee_evidence: [
          ...listed(summary.payments.fee_evidence),
          ...fees.map((fee) => ({ fee: fee.text, ...evidence(fee.quote), ...STUB_PAYMENT_CLAIM })),
        ],
        payment_evidence: fixtureHeld ? summary.payments.payment_evidence : null,
      },
      term: holds(STUB_TERM_QUOTE)
        ? summary.term
        : { start: null, end: null, minimum_term: null, term_evidence: null },
      renewal: holds(STUB_RENEWAL_QUOTE)
        ? summary.renewal
        : { auto_renew: null, renewal_period: null, renewal_evidence: null },
      cancellation: {
        ...(holds(STUB_NOTICE_QUOTE)
          ? summary.cancellation
          : { how: "Not specified", notice_period_days: null, notice_period_text: null, notice_evidence: null }),
        penalties: listed(summary.cancellation.penalty_evidence).map((item) => item.penalty),
        penalty_evidence: listed(summary.cancellation.penalty_evidence),
        exit_rights: [
          ...fixtureExitRights.map((item) => item.exit_right),
          ...exitRights.map((right) => right.text),
        ],
        exit_right_evidence: [
          ...fixtureExitRights,
          ...exitRights.map((right) => ({
            exit_right: right.text,
            ...evidence(right.quote),
            held_by: STUB_PAYER,
            held_by_term: STUB_PAYER_TERM,
          })),
        ],
      },
    },
    red_flags: [
      ...fixture.red_flags.filter((flag) => holds(flag.evidence.quote)),
      ...findings.map((schedule) => ({
        type: schedule.finding.type,
        severity: 6 - (schedule.number % 5),
        explanation: schedule.finding.explanation,
        where: `Schedule ${schedule.number}`,
        confidence: 80,
        evidence: evidence(schedule.finding.quote),
      })),
    ],
    next_actions: {
      questions_to_ask: [
        ...(fixtureHeld ? fixture.next_actions.questions_to_ask : []),
        ...findings.flatMap((schedule) => (schedule.question ? [schedule.question] : [])),
      ],
      email_templates: [],
    },
    key_dates: [
      ...(holds(STUB_KEY_DATE_QUOTE) ? fixture.key_dates : []),
      ...keyDates.map(({ type, date }) => ({ type, date, derived_from: null })),
    ],
    key_date_evidence: [
      ...listed(fixture.key_date_evidence),
      ...keyDates.map(({ type, date, quote }) => ({ type, date, ...evidence(quote) })),
    ],
    obligations: [
      ...fixtureObligations.map((item) => item.obligation),
      ...(fixtureHeld ? [STUB_UNQUOTED_OBLIGATION] : []),
      ...obligations.map((obligation) => obligation.text),
    ],
    obligation_evidence: [
      ...fixtureObligations,
      ...obligations.map((obligation) => ({
        obligation: obligation.text,
        ...evidence(obligation.quote),
        owed_by: STUB_OBLIGATION_OWNER,
        owed_by_term: STUB_OBLIGATION_OWNER_TERM,
      })),
    ],
  };
  return blocks.length && section ? { ...analysis, project_differences: differences } : analysis;
}

/**
 * The fixed title for a conversation that starts with `question`, as the app stores it. It names
 * only the question's first line, as the reply quotes only that.
 */
export function stubTitle(question: string): string {
  // The app drops a title's ending punctuation (lib/chat-title.ts).
  return `Stub chat ${firstLine(question.trim()).trim().replace(/[.!?]+$/, "")}`;
}

// A deterministic local stand-in for an OpenAI-compatible endpoint, for the signed-in suite's
// PRIMARY_LLM_BASE_URL. GET /models lists one text model, the shape lib/model-settings.ts reads.
// POST /responses streams a fixed reply as the Responses API's server-sent events, limited to the
// ones @ai-sdk/openai parses into text (packages/chat-engine/src/routing.ts uses
// createOpenAI(...).responses(model)). A request that asks for a JSON object, as contract analysis
// does (createResponsesPreferringJson in lib/analysis.ts), gets stubAnalysis() (stubRevisedAnalysis()
// for the revised draft): streamed after STUB_ANALYSIS_REASONING when the page follows the
// analysis's activity, otherwise as one completed Responses object. An unstreamed request with
// tools is a saved task's decision or review, answered in task mode (e2e/stub-task-mode.ts): by
// the script a spec registered under a token in the task's current request, or "Stub task answer."
// without one, and refused when it offers researchers' `done`; any other unstreamed request is
// refused. GET /__e2e/requests returns what it received, since the
// specs run in worker processes and the stub in the runner's global setup. The task controls are
// POST /__e2e/tasks ({ token, script, hold? }), DELETE /__e2e/tasks?token=, POST
// /__e2e/tasks/release ({ token }) and GET /__e2e/tasks/held?token=. A streamed request with tools
// whose current words name a token registered at /__e2e/turns, which has the same controls, is
// answered in turn mode (e2e/stub-turn-mode.ts): streamed function calls, then the answer to their
// results. It listens on 127.0.0.1 only
// and makes no outbound calls.
export async function startStubModelServer(
  port: number,
  options: StubModelServerOptions = {},
): Promise<StubModelServer> {
  const received: StubModelRequest[] = [];
  let responseCount = 0;
  const record = (request: StubModelRequest) => {
    received.push(request);
    if (received.length > MAX_RECORDED_REQUESTS) received.shift();
  };
  const tasks = createStubTaskControl({ holdLimitMs: options.holdLimitMs });
  const turns = createStubTurnControl({ holdLimitMs: options.holdLimitMs });

  // One task decision or review: recorded on receipt, held while its script's registration holds,
  // then answered with the script's next step (or update_plan at the hold limit).
  const answerTask = async (
    body: Record<string, unknown>,
    call: TaskCall,
    response: ServerResponse,
  ) => {
    if (isResearcherCall(call)) {
      sendJson(response, 400, { error: { message: "The stub does not answer researchers' requests." } });
      return;
    }
    const model = typeof body.model === "string" ? body.model : "";
    const registration = selectScript(call, tasks.registrations());
    const receivedAt = Date.now();
    const entry: StubModelRequest = {
      model,
      kind: call.role === "review" ? "task-review" : "task",
      question: registration?.token ?? "",
      tools: call.tools,
      system: systemText(body),
      ...(registration ? { token: registration.token } : {}),
      request: call.request.slice(0, MAX_RECORDED_TASK_REQUEST_CHARACTERS),
      receivedAt,
    };
    record(entry);
    let outcome: TaskHoldOutcome | null = null;
    if (call.role === "decision" && registration?.hold) {
      outcome = await tasks.hold(registration.token, receivedAt, clientGone(response));
      entry.heldMs = Date.now() - receivedAt;
      if (outcome === "aborted") {
        entry.aborted = true;
        return;
      }
      if (outcome === "expired") entry.expired = true;
    }
    const answer =
      outcome === "expired"
        ? holdExpiredAnswer(call, registration?.script)
        : decideTask(call, registration?.script);
    if ("status" in answer) {
      entry.answered = ["error"];
      sendJson(response, 500, { error: { message: STUB_TASK_FAILURE } });
      return;
    }
    entry.answered = "text" in answer ? ["text"] : answer.calls.map((stepCall) => stepCall.name);
    responseCount += 1;
    sendJson(response, 200, taskResponse(`resp_e2e_${responseCount}`, model || STUB_MODEL, answer));
  };

  // One step of a scripted turn: recorded on receipt, then streamed. A held response opens first
  // (streamTurn), because the app gives up on a provider that stays silent; at the hold limit it
  // goes on with the same step.
  const answerTurn = async (
    body: Record<string, unknown>,
    call: TurnCall,
    response: ServerResponse,
  ) => {
    const model = typeof body.model === "string" ? body.model : "";
    const { token } = call.registration;
    const receivedAt = Date.now();
    const entry: StubModelRequest = {
      model,
      kind: "turn",
      question: token,
      tools: call.tools,
      system: systemText(body),
      token,
      step: call.step,
      steers: call.steers,
      receivedAt,
    };
    record(entry);
    const answer = decideTurn(call);
    if ("status" in answer) {
      entry.answered = ["error"];
      sendJson(response, 500, { error: { message: STUB_TURN_FAILURE } });
      return;
    }
    responseCount += 1;
    const finished = await streamTurn(response, `resp_e2e_${responseCount}`, model || STUB_MODEL, call.step, answer, async () => {
      const outcome = await turns.hold(token, Date.now(), clientGone(response));
      entry.heldMs = Date.now() - receivedAt;
      if (outcome === "aborted") entry.aborted = true;
      if (outcome === "expired") entry.expired = true;
      return outcome !== "aborted";
    });
    if (finished) entry.answered = "text" in answer ? ["text"] : answer.calls.map(({ name }) => name);
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (request.method === "GET" && path === "/models") {
      sendJson(response, 200, {
        object: "list",
        // No input_modalities: an unknown id without them is text-only (lib/model-image-input.ts).
        data: [{ id: STUB_MODEL, object: "model", owned_by: "e2e" }],
      });
    } else if (request.method === "POST" && path === "/responses") {
      void readJson(request)
        .then((body) => {
          if (!isRecord(body)) {
            sendJson(response, 400, { error: { message: "The request body must be a JSON object." } });
            return;
          }
          const model = typeof body.model === "string" ? body.model : "";
          const question = lastUserText(body.input);
          if (body.stream === true && asksForJsonObject(body.text)) {
            record({ model, kind: "analysis", question, tools: toolNames(body.tools), system: systemText(body) });
            responseCount += 1;
            streamResponse(
              response,
              `resp_e2e_${responseCount}`,
              model || STUB_MODEL,
              JSON.stringify(stubAnalysis(question)),
              STUB_ANALYSIS_REASONING,
            );
            return;
          }
          const call = readTaskCall(body);
          if (call) return answerTask(body, call, response);
          const turn = readTurnCall(body, turns.registrations());
          if (turn) return answerTurn(body, turn, response);
          if (body.stream !== true) {
            if (!asksForJsonObject(body.text)) {
              sendJson(response, 400, {
                error: { message: "The stub streams chat replies and answers only JSON analysis requests without streaming." },
              });
              return;
            }
            record({ model, kind: "analysis", question, tools: toolNames(body.tools), system: systemText(body) });
            responseCount += 1;
            sendJson(
              response,
              200,
              completedResponse(
                `resp_e2e_${responseCount}`,
                model || STUB_MODEL,
                JSON.stringify(stubAnalysis(question)),
              ),
            );
            return;
          }
          // System messages travel in `input` (or, with some settings, in `instructions`).
          const isTitle = JSON.stringify([body.instructions, body.input]).includes(TITLE_PROMPT);
          const kind = isTitle ? "title" : "reply";
          record({ model, kind, question, tools: toolNames(body.tools), system: systemText(body) });
          responseCount += 1;
          // The title request quotes the message as JSON (lib/chat-title.ts).
          const focused = JSON.stringify([body.instructions, body.input]).includes(FOCUS_NOTE);
          const text =
            kind === "title"
              ? stubTitle(unquote(question))
              : focused
                ? stubFocusedReply(question)
                : stubReply(question);
          streamResponse(response, `resp_e2e_${responseCount}`, model || STUB_MODEL, text);
        })
        .catch(() => sendJson(response, 400, { error: { message: "Invalid JSON body." } }));
    } else if (request.method === "GET" && path === "/__e2e/requests") {
      sendJson(response, 200, { data: received });
    } else if (path === "/__e2e/tasks" || path.startsWith("/__e2e/tasks/")) {
      void controlScripts(tasks, "/__e2e/tasks", request, response, url).catch(() =>
        sendJson(response, 400, { error: { message: "Invalid JSON body." } }),
      );
    } else if (path === "/__e2e/turns" || path.startsWith("/__e2e/turns/")) {
      void controlScripts(turns, "/__e2e/turns", request, response, url).catch(() =>
        sendJson(response, 400, { error: { message: "Invalid JSON body." } }),
      );
    } else {
      sendJson(response, 404, { error: { message: "Not found." } });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;

  return {
    url: `http://127.0.0.1:${boundPort}`,
    // Copies: a held task record is still completed after it is read.
    requests: () => received.map((entry) => ({ ...entry })),
    close: () =>
      new Promise<void>((resolve) => {
        tasks.close();
        turns.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// The controls of one scripted mode, under `base`. Registering a token that is already registered is refused (409), so a spec
// never answers with a stale script; unregistering answers the token's held decisions with their
// script's normal step; releasing answers them and stops holding.
async function controlScripts<T extends { token: string }>(
  scripts: StubControl<T>,
  base: string,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
) {
  const path = url.pathname;
  const tokenParameter = url.searchParams.get("token");
  if (request.method === "POST" && path === base) {
    const registered = scripts.register(await readJson(request));
    if (registered.status === 201) sendJson(response, 201, { token: registered.token });
    else sendJson(response, registered.status, { error: { message: registered.message } });
  } else if (request.method === "DELETE" && path === base) {
    if (!tokenParameter) sendJson(response, 400, { error: { message: "Name the token: ?token=" } });
    else sendJson(response, 200, { unregistered: scripts.unregister(tokenParameter) });
  } else if (request.method === "POST" && path === `${base}/release`) {
    const body = await readJson(request);
    const token = isRecord(body) && typeof body.token === "string" ? body.token : null;
    const released = token === null ? null : scripts.release(token);
    if (released === null) sendJson(response, 404, { error: { message: "No script is registered under that token." } });
    else sendJson(response, 200, { released });
  } else if (request.method === "GET" && path === `${base}/held`) {
    if (!tokenParameter) sendJson(response, 400, { error: { message: "Name the token: ?token=" } });
    else sendJson(response, 200, scripts.held(tokenParameter));
  } else {
    sendJson(response, 404, { error: { message: "Not found." } });
  }
}

/** Aborts when the client goes away before the response has ended. */
function clientGone(response: ServerResponse): AbortSignal {
  const gone = new AbortController();
  response.on("close", () => {
    if (!response.writableEnded) gone.abort();
  });
  // A client that left before the listener existed.
  if (!response.socket || response.socket.destroyed) gone.abort();
  return gone.signal;
}

// A finished, non-streamed Responses API object answering a task request: one `function_call` item
// per call, each with its own ids, or one assistant message, with fixed usage. This is the shape
// tests/workflows/built-task.test.ts proves @ai-sdk/openai reads as tool calls.
function taskResponse(id: string, model: string, answer: Exclude<TaskAnswer, { status: 500 }>) {
  const output =
    "text" in answer
      ? [
          {
            type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
            content: [{ type: "output_text", text: answer.text, annotations: [] }],
          },
        ]
      : answer.calls.map(({ name, input }) => ({
          type: "function_call",
          id: `fc_${randomUUID()}`,
          call_id: `call_${randomUUID()}`,
          name,
          arguments: JSON.stringify(input),
          status: "completed",
        }));
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "completed",
    error: null,
    incomplete_details: null,
    output,
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  };
}

// The events, in order, of one streamed message: created, the message item, its text in a few
// deltas (so the client sees a stream, not one chunk), the finished item, then completed with usage.
// With reasoning summary parts, a reasoning item streaming them comes first, as gpt models send it,
// and the completed response lists both items, as the primary endpoint does.
function streamResponse(
  response: ServerResponse,
  id: string,
  model: string,
  text: string,
  reasoning: readonly string[] = [],
) {
  const itemId = `msg_${id}`;
  const reasoningId = `rs_${id}`;
  const messageIndex = reasoning.length ? 1 : 0;
  const createdAt = Math.floor(Date.now() / 1000);
  const deltas = text.match(/[^\n]*\n?/g)!.filter(Boolean);
  const reasoningItem = {
    type: "reasoning", id: reasoningId,
    summary: reasoning.map((part) => ({ type: "summary_text", text: part })),
  };
  const messageItem = {
    type: "message", id: itemId, role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events: Record<string, unknown>[] = [
    { type: "response.created", response: { id, object: "response", created_at: createdAt, model, status: "in_progress" } },
    ...(reasoning.length
      ? [
          { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: reasoningId, summary: [] } },
          ...reasoning.flatMap((part, summaryIndex) => [
            { type: "response.reasoning_summary_part.added", item_id: reasoningId, output_index: 0, summary_index: summaryIndex, part: { type: "summary_text", text: "" } },
            { type: "response.reasoning_summary_text.delta", item_id: reasoningId, output_index: 0, summary_index: summaryIndex, delta: part },
            { type: "response.reasoning_summary_text.done", item_id: reasoningId, output_index: 0, summary_index: summaryIndex, text: part },
            { type: "response.reasoning_summary_part.done", item_id: reasoningId, output_index: 0, summary_index: summaryIndex, part: { type: "summary_text", text: part } },
          ]),
          { type: "response.output_item.done", output_index: 0, item: reasoningItem },
        ]
      : []),
    { type: "response.output_item.added", output_index: messageIndex, item: { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] } },
    ...deltas.map((delta) => ({ type: "response.output_text.delta", item_id: itemId, output_index: messageIndex, content_index: 0, delta })),
    { type: "response.output_item.done", output_index: messageIndex, item: messageItem },
    {
      type: "response.completed",
      response: {
        id, object: "response", created_at: createdAt, model, status: "completed",
        incomplete_details: null,
        ...(reasoning.length ? { output: [reasoningItem, messageItem] } : {}),
        usage: { input_tokens: 10, output_tokens: deltas.length, total_tokens: 10 + deltas.length },
      },
    },
  ];
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (const [sequence, event] of events.entries()) {
    response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`);
  }
  response.end();
}

/** The reasoning a held turn opens with, so the app has received content before the wait. */
export const STUB_HOLD_REASONING = "Waiting for the spec to release this step.";

// One step of a scripted turn as Responses events: narration and text as message items, and each
// call as a `function_call` item whose arguments arrive in two deltas. A held response streams a
// reasoning item, or the answer's first line, then waits. False when the client left meanwhile.
async function streamTurn(
  response: ServerResponse,
  id: string,
  model: string,
  step: number,
  answer: { say?: string; calls: { name: string; input: unknown }[]; hold?: "before" } | { text: string; hold?: "before" | "midAnswer" },
  waitForRelease: () => Promise<boolean>,
): Promise<boolean> {
  let sequence = 0;
  let outputIndex = 0;
  const createdAt = Math.floor(Date.now() / 1000);
  const send = (event: Record<string, unknown>) => {
    response.write(`event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n`);
    sequence += 1;
  };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  send({ type: "response.created", response: { id, object: "response", created_at: createdAt, model, status: "in_progress" } });

  if (answer.hold === "before") {
    const itemId = `rs_${id}`;
    const at = { item_id: itemId, output_index: outputIndex, summary_index: 0 };
    const part = { type: "summary_text", text: STUB_HOLD_REASONING };
    send({ type: "response.output_item.added", output_index: outputIndex, item: { type: "reasoning", id: itemId, summary: [] } });
    send({ type: "response.reasoning_summary_part.added", ...at, part: { type: "summary_text", text: "" } });
    send({ type: "response.reasoning_summary_text.delta", ...at, delta: STUB_HOLD_REASONING });
    if (!(await waitForRelease())) return false;
    send({ type: "response.reasoning_summary_text.done", ...at, text: STUB_HOLD_REASONING });
    send({ type: "response.reasoning_summary_part.done", ...at, part });
    send({ type: "response.output_item.done", output_index: outputIndex, item: { type: "reasoning", id: itemId, summary: [part] } });
    outputIndex += 1;
  }

  const words = "text" in answer ? answer.text : answer.say;
  if (words) {
    const itemId = `msg_${id}`;
    send({ type: "response.output_item.added", output_index: outputIndex, item: { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] } });
    for (const [index, delta] of words.match(/[^\n]*\n?/g)!.filter(Boolean).entries()) {
      send({ type: "response.output_text.delta", item_id: itemId, output_index: outputIndex, content_index: 0, delta });
      if (index === 0 && answer.hold === "midAnswer" && !(await waitForRelease())) return false;
    }
    send({
      type: "response.output_item.done", output_index: outputIndex,
      item: { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text: words, annotations: [] }] },
    });
    outputIndex += 1;
  }

  for (const { name, input } of "calls" in answer ? answer.calls : []) {
    const itemId = `fc_${randomUUID()}`;
    const item = { type: "function_call", id: itemId, call_id: turnCallId(step, randomUUID()), name };
    const args = JSON.stringify(input);
    const half = Math.ceil(args.length / 2);
    send({ type: "response.output_item.added", output_index: outputIndex, item: { ...item, arguments: "", status: "in_progress" } });
    for (const delta of [args.slice(0, half), args.slice(half)].filter(Boolean))
      send({ type: "response.function_call_arguments.delta", item_id: itemId, output_index: outputIndex, delta });
    send({ type: "response.function_call_arguments.done", item_id: itemId, output_index: outputIndex, arguments: args });
    send({ type: "response.output_item.done", output_index: outputIndex, item: { ...item, arguments: args, status: "completed" } });
    outputIndex += 1;
  }

  send({
    type: "response.completed",
    response: {
      id, object: "response", created_at: createdAt, model, status: "completed", incomplete_details: null,
      usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 },
    },
  });
  response.end();
  return true;
}

// A finished, non-streamed Responses API object with one assistant message, the shape the openai
// SDK's responses.create returns (it derives output_text from `output`).
function completedResponse(id: string, model: string, text: string) {
  return {
    id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "completed",
    error: null,
    incomplete_details: null,
    output: [
      {
        type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
  };
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = "";
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_REQUEST_BODY_BYTES) throw new Error("Request body too large");
    body += chunk;
  }
  return JSON.parse(body);
}

// Responses API input: a list of items, where a user message's content is a string or a list of
// parts, its text in `input_text` parts (userMessageText). Skip internal quotation-repair feedback
// prompts so the stub keeps answering the user's original question during a repair pass.
function lastUserText(input: unknown): string {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return "";
  const users = input.filter((item): item is Record<string, unknown> => isRecord(item) && item.role === "user");
  for (let index = users.length - 1; index >= 0; index -= 1) {
    const text = userMessageText(users[index]!);
    if (!text.startsWith("Quotation verification failed for your previous answer.")) {
      return text;
    }
  }
  return users.length ? userMessageText(users.at(-1)!) : "";
}

function systemText(body: Record<string, unknown>): string {
  const parts = typeof body.instructions === "string" ? [body.instructions] : [];
  if (Array.isArray(body.input))
    for (const item of body.input) {
      if (!isRecord(item) || (item.role !== "system" && item.role !== "developer")) continue;
      if (typeof item.content === "string") parts.push(item.content);
      else if (Array.isArray(item.content))
        for (const part of item.content)
          if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
    }
  return parts.join("\n").slice(0, MAX_RECORDED_SYSTEM_CHARACTERS);
}

function unquote(text: string): string {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" ? value : text;
  } catch {
    return text;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}
