import { afterEach, describe, expect, it, vi } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import comparisonCase from "@/evals/agent/cases/vendor-comparison-04.json";
import { EMPTY_USAGE, TASK_LIMITS } from "./budget";
import { requestSignals } from "./coverage";
import { TASK_INSTRUCTIONS } from "./decide";
import { compileGoal } from "./goal";
import { TASK_POLICY_VERSION } from "./policy-version";
import { VERIFIERS } from "./records";
import { candidateDigest, CHECK_VERSION } from "./settlement";
import { canonicalDigest } from "./store";
import { NOTE_TOOLS_NOTE, taskMenu } from "./task-tools";
import { initialWork, type RunRow } from "./types";
import { REVIEWER_INSTRUCTIONS } from "./verify";
import { FILE_FORMAT_GUIDANCE } from "./verify-files";
import type { TaskContext } from "./context";

const REQUEST = comparisonCase.turns[0]!.user;
const STRICT = REQUEST.replace(
  "Mark unavailable prices as unknown.",
  "Every price must be confirmed.",
);
const TRIAL_STEER = "Only recommend products with a confirmed free trial.";

/** Fixed request corpus covering every requestSignals parser path (WP2 §2.3). */
const CORPUS: readonly { name: string; text: string; amendments?: string[] }[] =
  [
    { name: "first-release", text: REQUEST },
    { name: "strict", text: STRICT },
    { name: "trial-steer", text: REQUEST, amendments: [TRIAL_STEER] },
    {
      name: "draft-only",
      text: "Write the email to the landlord. Draft only, do not send it.",
    },
    {
      name: "recipient",
      text: "Draft an email to Alice Smith about the lease renewal.",
    },
    {
      name: "format-exclusion",
      text: "Write a summary of the notes as a TXT file, without the PDF.",
    },
    {
      name: "non-pricing-comparison",
      text: "Compare Slotwise (https://slotwise.example.com/features) and Bookwell (https://bookwell.example.org/features) for my team and recommend one.",
    },
    {
      name: "billing-conflict",
      text: "Compare Slotwise (https://slotwise.example.com/pricing) and Bookwell (https://bookwell.example.org/plans) annually. Use monthly prices.",
    },
  ];

/** Optional switches pinned off so later packages leave the version-2 digest stable (X25). */
const CLEAN_ENV: Record<string, string> = {
  CHAT_TASK_WORKERS: "1",
  CHAT_TASK_OWNER_IDS: "policy-owner",
  CHAT_TASK_FILES: "0",
  CHAT_TASK_COMPUTE: "0",
  CHAT_TASK_LONG_JOBS: "0",
  CHAT_TASK_CONTRACTS: "0",
  CHAT_TASK_APPROVALS: "0",
  CHAT_TASK_CALENDAR: "0",
  CHAT_TASK_CALENDAR_SEND: "0",
  CHAT_TASK_BROWSER: "0",
  CHAT_TASK_BROWSER_SESSIONS: "0",
  CHAT_TASK_PARALLEL_READS: "0",
  CHAT_TASK_SPECIALISTS: "0",
  CHAT_TASK_PARTIAL_DELIVERY: "0",
  CHAT_TASK_ESCALATION: "0",
  WEB_SEARCH_PROVIDER: "",
  BRAVE_SEARCH_API_KEY: "",
  FIRECRAWL_API_KEY: "",
  JINA_API_KEY: "",
  GEMINI_API_KEY: "",
  GEMINI_SEARCH_MODEL: "",
};

function syntheticRun(text: string, amendments: string[] = []): RunRow {
  const work = {
    ...initialWork(),
    amendments,
    requirements: compileGoal([text, ...amendments]),
  };
  return {
    id: "00000000-0000-4000-8000-000000000001",
    userId: "policy-owner",
    threadId: "00000000-0000-4000-8000-000000000002",
    status: "working",
    version: 1,
    goalVersion: 1,
    generation: 1,
    dispatchKey: "00000000-0000-4000-8000-000000000003",
    workflowId: "wf-policy",
    runtimeVersion: 2,
    input: { text, files: [], budgetMinutes: 30 },
    work,
    usage: { ...EMPTY_USAGE },
    remainingMs: 30 * 60_000,
    wakeInMs: 0,
    leaseLive: false,
    slot: null,
    expiresAt: null,
    asOf: new Date("2026-12-16T00:00:00.000Z"),
    lastSeq: 0,
    commandSeq: 0,
    message: "",
    turnId: "00000000-0000-4000-8000-000000000004",
    inputDigest: "synthetic",
  };
}

function syntheticContext(): TaskContext {
  return {
    previous: [],
    documents: [],
    selected: [],
    allDrafts: [],
    files: [],
    sources: [],
    actions: [],
    focus: null,
    guard: createContractEgressGuard(),
  };
}

function policyInputs() {
  for (const [key, value] of Object.entries(CLEAN_ENV)) vi.stubEnv(key, value);
  const run = syntheticRun(REQUEST);
  const menu = taskMenu(run, syntheticContext(), new AbortController().signal);
  const tools = Object.entries(menu.tools)
    .map(([name, schema]) => [name, schema.description ?? ""] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const corpus = CORPUS.map((entry) => ({
    name: entry.name,
    signals: requestSignals(syntheticRun(entry.text, entry.amendments)),
  }));
  return {
    version: TASK_POLICY_VERSION,
    instructions: TASK_INSTRUCTIONS,
    menuNote: menu.note,
    noteToolsNote: NOTE_TOOLS_NOTE,
    reviewer: REVIEWER_INSTRUCTIONS,
    fileFormatGuidance: FILE_FORMAT_GUIDANCE,
    limits: TASK_LIMITS,
    checkVersion: CHECK_VERSION,
    verifiers: VERIFIERS,
    tools,
    corpus,
  };
}

/**
 * Recorded SHA-256 digest of the completion policy inputs for TASK_POLICY_VERSION = 2.
 * If this fails after an intentional change to instructions, menu, reviewer text, file
 * guidance, limits, check/verifier versions or request parsers, bump TASK_POLICY_VERSION
 * in policy-version.ts and update this constant together.
 */
const PINNED_POLICY_DIGEST =
  "00df9e76af58b880c2e1d8c3a80090ca341674f271b5dd42d920a9878353b140";

describe("TASK_POLICY_VERSION", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("matches the pinned digest for all policy and parser inputs", () => {
    expect(TASK_POLICY_VERSION).toBe(2);
    const inputs = policyInputs();
    expect(inputs.tools.map(([name]) => name)).toEqual([
      "ask_owner",
      "create_file",
      "http_get",
      "note_assumption",
      "read_url",
      "suggest_improvement",
      "update_plan",
    ]);
    expect(inputs.menuNote).toContain(NOTE_TOOLS_NOTE);
    const actual = canonicalDigest(inputs);
    expect(actual).toBe(PINNED_POLICY_DIGEST);
  });

  it("changes candidateDigest when TASK_POLICY_VERSION changes", async () => {
    const work = {
      ...initialWork(),
      candidate: { text: "Answer.", files: [], goalVersion: 1 },
      requirements: compileGoal(["Write a sentence."]),
      evidenceDigest: "ev-1",
      assumptions: ["Dates use ISO format."],
      improvements: ["Add a summary table."],
      reviewPoints: ["recommendation"],
    };
    const current = candidateDigest(work);
    // Changing any policy-bound field on work also moves the digest.
    expect(candidateDigest({ ...work, assumptions: [] })).not.toBe(current);
    expect(candidateDigest({ ...work, improvements: [] })).not.toBe(current);
    expect(candidateDigest({ ...work, reviewPoints: [] })).not.toBe(current);
    expect(
      candidateDigest({
        ...work,
        gaps: [
          {
            requirementId: work.requirements[0]!.id,
            subject: "row:Cadence Hub",
            goalVersion: 1,
            seq: 1,
            kind: "source_unreadable",
            reason: "Unreadable.",
            unblock: "To finish, share another page.",
          },
        ],
      }),
    ).not.toBe(current);

    vi.resetModules();
    vi.doMock("./policy-version", () => ({
      TASK_POLICY_VERSION: TASK_POLICY_VERSION + 1,
    }));
    try {
      const { candidateDigest: bumped } = await import("./settlement");
      expect(bumped(work)).not.toBe(current);
    } finally {
      vi.doUnmock("./policy-version");
      vi.resetModules();
    }
  });
});
