import { codeSpan, escapeMarkdown } from "./notes";
import {
  currentRecords,
  itemLabel,
  requirementStates,
  signalValue,
} from "./records";
import { clip } from "./text";
import type {
  EndStatus,
  EndingKind,
  RunInput,
  RunStatus,
  RunWork,
  VerifiedRow,
} from "./types";

export type { EndingKind } from "./types";

/**
 * Every non-Completed ending, composed from check records with app-written text only.
 * Each sentence comes from the catalogues below or fixed report text, filled with
 * app-derived values: requested product names (escaped), capture hostnames and HTTP
 * statuses, format labels, counts, sanitized plan names, app-computed totals and
 * currencies, captured page URLs as autolinks, and the owner's own criteria as code
 * spans. Record feedback, reviewer feedback and page text never appear.
 */

export const ENDING_KINDS = [
  "time",
  "verified_late",
  "wait",
  "budget",
  "auth",
  "model",
  "review",
  "compaction",
  "timeout",
  "unverified",
  "publication",
  "contract",
  "calendar_declined",
  "calendar_busy",
  "calendar_failed",
  "calendar_superseded",
  "calendar_access",
  "calendar_unknown",
  "sandbox_limit",
  "browser",
  "stall",
  "blocked_items",
  "answer_rejected",
  "failed",
  "faults",
  "cancelled",
  "allowance",
] as const satisfies readonly EndingKind[];

/** The length the report is built to; settlement's 4,000-character clip never cuts it. */
export const ENDING_BUDGET = 3800;

/** A non-delivering finish, assignable to settlement's Finish. */
export type EndingFinish = {
  status: Exclude<EndStatus, "completed">;
  reason: string;
};

export type EndingInput = {
  /** Defaults to the kind of `reason`, else `stall`. */
  kind?: EndingKind;
  /** A stored or overriding reason; defaults to the kind's catalogue reason. */
  reason?: string;
  input: Pick<RunInput, "budgetMinutes"> & Partial<Pick<RunInput, "calendar">>;
  work: RunWork;
  goalVersion: number;
  /** The run's status (a `wait` ending reads paused or needs_input from it). */
  status?: RunStatus;
  captures?: readonly { id: string; url: string; status: number }[];
  /** Requested product names (requestedItems), when the task is a comparison. */
  products?: readonly string[];
  /** Current drafts that were not delivered. */
  withheld?: number;
  /** browserBarrier(actions, goalVersion): a browser/messages.ts catalogue value. */
  barrier?: string;
  /** A committed contract or calendar effect exists. */
  effects?: boolean;
};

type Step = string | ((input: EndingInput) => string | undefined) | undefined;

const RESTART_STEP =
  "To finish, start the task again. If you changed or removed a selected file or the contract, select the current version.";
const SMALLER_STEP =
  "To finish, start a new task for the items still unmet, or ask for fewer items at once.";

export const BROWSER_STEP =
  "To finish, check the exact public page address, or share a public page with the same information.";
export const BROWSER_FALLBACK = "No permitted browser view could be verified.";

/** Task-level reasons and steps (§2.8, exact), plus the daily allowance. */
export const ENDINGS: Readonly<
  Record<EndingKind, { reason: string; step: Step }>
> = Object.freeze({
  time: {
    reason: "Time ran out before I could verify every requirement.",
    step: ({ input }) =>
      input.budgetMinutes === 60
        ? "To finish, start a new task for the items still unmet."
        : "To finish, start a new task with 60 minutes or ask for fewer items at once.",
  },
  verified_late: {
    reason:
      "Every requirement was checked, but the time limit ended before the result could be delivered.",
    step: "The checked result was withheld because it wasn't delivered in time. To finish, start the task again.",
  },
  wait: {
    reason: "The 24-hour wait for your response ended.",
    step: ({ status, work }) =>
      status === "paused"
        ? "To finish, start a new task. A paused task ends after 24 hours."
        : work.question
          ? "To finish, start a new task and include your answer."
          : "To finish, start a new task. The proposed changes expired and were not made.",
  },
  budget: {
    reason: "This task reached its usage limit.",
    step: "To finish, start a new task for the items still unmet. Each task has its own usage limit.",
  },
  auth: {
    reason: "Background work is no longer enabled for this account.",
    step: "Background tasks are off for your account. Send the request as a normal chat message instead.",
  },
  model: {
    reason: "The model could not produce a usable next step.",
    step: "To finish, try the task again in a few minutes.",
  },
  review: {
    reason: "The independent reviewer could not verify every requirement.",
    step: "The result was withheld because it couldn't be checked. To finish, try the task again in a few minutes.",
  },
  compaction: {
    reason: "The latest results were too large to continue safely.",
    step: SMALLER_STEP,
  },
  timeout: {
    reason: "A step timed out before its result could be verified.",
    step: SMALLER_STEP,
  },
  unverified: {
    reason:
      "The saved evidence or a selected file changed, so this task could not continue safely.",
    step: RESTART_STEP,
  },
  publication: {
    reason: "The final result or its files could no longer be verified.",
    step: RESTART_STEP,
  },
  contract: {
    reason: "One or more requested contract changes were not made.",
    step: "To finish, review the changes listed below and ask again with the current values.",
  },
  calendar_declined: {
    reason: "You declined the invitation. No event was created.",
    step: "To send a different invitation, start a new task.",
  },
  calendar_busy: {
    reason: "Your calendar is busy at that time. No invitation was sent.",
    step: "To try another time, start a new task.",
  },
  calendar_failed: {
    reason: "The requested invitation could not be sent.",
    step: "To try again, start a new task.",
  },
  calendar_superseded: {
    reason: "The invitation was confirmed for an earlier version of this task.",
    step: "To change it, edit the event in Google Calendar.",
  },
  calendar_access: {
    reason:
      "Google Calendar access changed or could not be verified. Check the connection in Settings.",
    step: undefined,
  },
  calendar_unknown: {
    reason:
      "Google Calendar couldn't be checked again, so the invitation's outcome is unknown. Check Google Calendar before trying again.",
    step: undefined,
  },
  sandbox_limit: {
    reason:
      "The daily limit for running code has been reached. It resets at 00:00 UTC.",
    step: "To finish, start the task again after 00:00 UTC.",
  },
  browser: {
    reason: BROWSER_FALLBACK,
    // WP4's barriers carry their own "To finish" advice; Phase D's get this step.
    step: BROWSER_STEP,
  },
  stall: {
    reason: "Repeated attempts made no further progress.",
    step: "To finish, point to where the information is or ask a narrower question.",
  },
  blocked_items: {
    reason:
      "I finished the work I could do, but some items can't be completed.",
    step: undefined,
  },
  answer_rejected: {
    reason:
      "The answer kept failing SignLoop's checks of its links, citations or claims.",
    step: "To finish, ask again and say which sources or claims matter most.",
  },
  failed: {
    reason:
      "SignLoop hit an internal error and stopped this task. Nothing else will run for it.",
    step: "To finish, start the task again.",
  },
  faults: {
    reason:
      "SignLoop hit repeated internal errors and stopped this task. Nothing else will run for it.",
    step: "To finish, start the task again later.",
  },
  cancelled: {
    reason: "You stopped this task.",
    step: "To finish the remaining items, start a new task.",
  },
  allowance: {
    reason:
      "Background tasks reached today's allowance before this task could finish.",
    step: "To finish, start the task again after 00:00 UTC.",
  },
});

/** Reasons stored by earlier builds, matched to the kind whose step they get. */
const LEGACY_REASONS: Readonly<Record<string, EndingKind>> = Object.freeze({
  "A different approach still left required work unverified.": "stall",
  "The last result could not be safely restored for another decision.":
    "compaction",
  "I could not safely verify the saved evidence or continue from this checkpoint.":
    "unverified",
});

/** The kind of a stored reason: endings written by code that sets no kind (calendar
 * delivery, the sandbox limit) and endings in older checkpoints. */
export function kindOfReason(
  reason: string | undefined,
): EndingKind | undefined {
  const text = reason?.trim();
  if (!text) return undefined;
  for (const kind of ENDING_KINDS)
    if (ENDINGS[kind].reason === text) return kind;
  return LEGACY_REASONS[text];
}

/** A plan name as owner text: letters, digits, spaces and + & ' - only, else "—". */
export function planName(plan: string | null | undefined): string {
  const squashed = (plan ?? "").replace(/\s+/g, " ").trim();
  return /^[\p{L}\p{N} +&'-]{1,40}$/u.test(squashed) ? squashed : "—";
}

/** A captured page URL as an autolink, or undefined when it cannot be one safely. */
export function pageLink(url: string, max = 320): string | undefined {
  if (url.length > max || !/^https?:\/\/[^\s<>]+$/i.test(url)) return undefined;
  return "<" + url.replace(/\|/g, "%7C") + ">";
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};

const productOf = (subject: string) => subject.slice(subject.indexOf(":") + 1);

/** Verified rows of the current goal: table-stage rows when any, else page-stage rows. */
function verifiedRows(work: RunWork, goalVersion: number) {
  const current = currentRecords(work, goalVersion).filter(
    (r) => r.result === "passed" && r.row && Number.isFinite(r.row.total),
  );
  const pick = (prefix: string) => {
    const rows = new Map<string, VerifiedRow>();
    for (const r of current)
      if (r.subject.startsWith(prefix) && !rows.has(productOf(r.subject)))
        rows.set(productOf(r.subject), r.row!);
    return [...rows.values()];
  };
  const table = pick("row:");
  return table.length
    ? { stage: "table" as const, rows: table }
    : { stage: "page" as const, rows: pick("found:") };
}

function requestedCount(input: EndingInput, rows: number) {
  const signals = input.work.coverage ?? [];
  const counted = signals.flatMap((s) =>
    s.kind === "count"
      ? [Number.parseInt(signalValue(s), 10)]
      : s.kind === "products"
        ? [Number.parseInt(s.check, 10)]
        : [],
  );
  const products = new Set(
    currentRecords(input.work, input.goalVersion)
      .filter((r) => /^(?:row|found):/.test(r.subject))
      .map((r) => productOf(r.subject)),
  );
  return input.products?.length
    ? input.products.length
    : Math.max(rows, products.size, ...counted.filter(Number.isFinite));
}

function verifiedSentence(
  input: EndingInput,
  stage: "table" | "page",
  count: number,
) {
  const n = requestedCount(input, count);
  if (stage === "page")
    return `Prices found on the vendors' pages for ${count} of ${n} products. They were not checked against a finished table.`;
  const signals = input.work.coverage ?? [];
  const seats = Number.parseInt(
    signalValue(signals.find((s) => s.kind === "seats") ?? { key: "" }),
    10,
  );
  const billing = signalValue(
    signals.find((s) => s.kind === "billing") ?? { key: "" },
  );
  const who =
    Number.isInteger(seats) && seats > 0
      ? ` for ${seats} ${seats === 1 ? "person" : "people"}`
      : "";
  const period =
    billing === "monthly" || billing === "yearly" ? `, ${billing} billing` : "";
  return `Verified ${count} of ${n} prices${who}${period}.`;
}

const TABLE_HEAD = [
  "| Product | Plan | Monthly cost | Currency | Source |",
  "| --- | --- | --- | --- | --- |",
];
const tableRow = (row: VerifiedRow) =>
  `| ${escapeMarkdown(row.product) || "—"} | ${planName(row.plan)} | ${row.total.toFixed(2)} | ${
    row.currency && /^[A-Z]{3}$/.test(row.currency) ? row.currency : "—"
  } | ${pageLink(row.url) ?? "—"} |`;
const more = (n: number) => `- … and ${n} more`;

/** One report section. `entries` are admitted whole, in order, by priority; a section
 * that does not fit whole ends with "… and N more". */
type Section = {
  order: number;
  priority: number;
  head: string[];
  entries: string[];
  /** A table: its header renders only when at least one entry fits. */
  table?: string[];
};

function render(sections: readonly Section[], admitted: Map<Section, number>) {
  return [...admitted.keys()]
    .sort((a, b) => a.order - b.order)
    .map((section) => {
      const count = admitted.get(section)!;
      const rest = section.entries.length - count;
      const shown = section.entries.slice(0, count);
      if (section.table) {
        const parts = [section.head.join("\n")];
        if (count) parts.push([...section.table, ...shown].join("\n"));
        if (rest) parts.push(more(rest));
        return parts.filter(Boolean).join("\n\n");
      }
      return [...section.head, ...shown, ...(rest ? [more(rest)] : [])].join(
        "\n",
      );
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Admit sections by priority within the budget, never cutting a line. */
function budgeted(sections: readonly Section[], budget = ENDING_BUDGET) {
  const admitted = new Map<Section, number>();
  const fits = () => render(sections, admitted).length <= budget;
  for (const section of [...sections].sort(
    (a, b) => a.priority - b.priority || a.order - b.order,
  )) {
    if (!section.head.length && !section.entries.length) continue;
    admitted.set(section, 0);
    while (admitted.get(section)! < section.entries.length) {
      admitted.set(section, admitted.get(section)! + 1);
      if (!fits()) {
        admitted.set(section, admitted.get(section)! - 1);
        break;
      }
    }
    while (!fits() && admitted.get(section)! > 0)
      admitted.set(section, admitted.get(section)! - 1);
    if (!fits()) admitted.delete(section);
  }
  return render(sections, admitted);
}

const plainStatus = (
  kind: EndingKind,
  verified: boolean,
  effects: boolean,
): EndingFinish["status"] =>
  kind === "cancelled"
    ? "cancelled"
    : kind === "failed" || kind === "faults"
      ? "failed"
      : verified || effects
        ? "partial"
        : "blocked";

/**
 * Compose a non-delivering ending: status from the records (Partial only when a
 * verified portion or a committed effect exists), and the report of §2.8 within 3,800
 * characters: reason, verified rows, the Checked list, unmet items with what would
 * unblock them, the task-level step when no item names one, unreadable pages, withheld
 * drafts and (Blocked only) the pages read.
 */
export function composeEnding(input: EndingInput): EndingFinish {
  const kind = input.kind ?? kindOfReason(input.reason) ?? "stall";
  const { work, goalVersion } = input;
  const reason = clip(
    (
      input.reason?.trim() ||
      (kind === "browser" ? input.barrier?.trim() : undefined) ||
      ENDINGS[kind].reason
    ).replace(/\s*\n\s*/g, " "),
    1000,
  );
  const { stage, rows } = verifiedRows(work, goalVersion);
  const status = plainStatus(kind, rows.length > 0, Boolean(input.effects));

  const states = requirementStates(work, goalVersion);
  const checked = states.flatMap((r) => {
    const span = codeSpan(r.criterion, 120);
    if (!span) return [];
    if (r.state === "checked" || r.state === "exception") return [`- ${span}`];
    if (r.state === "provisional")
      return [`- ${span} (checked so far, not independently reviewed)`];
    return [];
  });
  const blockers = (work.blockers ?? []).filter(
    (b) => b.goalVersion === goalVersion,
  );
  const items = blockers.map(
    (b) =>
      `- ${itemLabel(work, b.requirementId, b.subject, escapeMarkdown)}: ${escapeMarkdown(b.reason)} ${escapeMarkdown(b.unblock)}`,
  );
  const blockedIds = new Set(blockers.map((b) => b.requirementId));
  const notChecked = states.flatMap((r) =>
    ["failed", "pending", "kept"].includes(r.state) && !blockedIds.has(r.id)
      ? codeSpan(r.criterion, 160)
        ? [`- Not checked: ${codeSpan(r.criterion, 160)}`]
        : []
      : [],
  );

  // X11, for every kind: a barrier that names its own step (WP4's) is shown alone, and
  // a Phase D barrier is followed by WP2's browser step, so the page gets exactly one
  // step. A browser ending whose reason is the barrier takes no other step; any other
  // ending keeps its task-level step after the barrier, since that step answers its
  // own reason (time, budget, …) rather than the page.
  const barrierText = input.barrier?.trim().replace(/\s*\n\s*/g, " ") ?? "";
  const barrier =
    barrierText && barrierText !== reason
      ? [
          escapeMarkdown(barrierText),
          ...(/\bTo finish\b/.test(barrierText) ? [] : [BROWSER_STEP]),
        ].join("\n\n")
      : "";
  const catalogued = ENDINGS[kind].step;
  const step =
    kind === "browser" && (/\bTo finish\b/.test(reason) || barrier)
      ? undefined
      : typeof catalogued === "function"
        ? catalogued(input)
        : catalogued;

  const captures = input.captures ?? [];
  const read = new Set(
    captures.filter((c) => c.status >= 200 && c.status < 300).map((c) => c.url),
  );
  const unreadable = [
    ...new Set(captures.filter((c) => !read.has(c.url)).map((c) => c.url)),
  ];
  const hosts = [...new Set(unreadable.map(hostOf).filter(Boolean))].slice(
    0,
    4,
  );
  const pages = [...read].flatMap((url) => pageLink(url) ?? []).slice(0, 5);

  const sections: Section[] = [
    { order: 0, priority: 0, head: [escapeMarkdown(reason)], entries: [] },
    {
      order: 1,
      priority: 0,
      head: barrier ? [barrier] : [],
      entries: [],
    },
    {
      order: 2,
      priority: 3,
      head: rows.length
        ? ["**Verified**", verifiedSentence(input, stage, rows.length)]
        : [],
      entries: rows.map(tableRow),
      table: TABLE_HEAD,
    },
    {
      order: 3,
      priority: 2,
      head: checked.length ? ["**Checked**"] : [],
      entries: checked,
    },
    {
      order: 4,
      priority: 1,
      head: items.length || notChecked.length ? ["**Still unmet**"] : [],
      entries: [...items, ...notChecked],
    },
    {
      order: 5,
      priority: 1,
      head: step && !items.length ? [step] : [],
      entries: [],
    },
    {
      order: 6,
      priority: 4,
      head: unreadable.length
        ? [
            `I could not read ${unreadable.length} requested ${unreadable.length === 1 ? "page" : "pages"}${
              hosts.length
                ? " (" + hosts.map(escapeMarkdown).join(", ") + ")"
                : ""
            }. An accessible source could resolve that gap.`,
          ]
        : [],
      entries: [],
    },
    {
      order: 7,
      priority: 5,
      // A verified_late result passed every check; its step says why it was withheld.
      head:
        input.withheld && kind !== "verified_late"
          ? [
              "The draft files were withheld because they did not pass every check.",
            ]
          : [],
      entries: [],
    },
    {
      order: 8,
      priority: 6,
      head: status === "blocked" && pages.length ? ["Pages I read:"] : [],
      entries: status === "blocked" ? pages.map((link) => `- ${link}`) : [],
    },
  ];
  return { status, reason: budgeted(sections) };
}
