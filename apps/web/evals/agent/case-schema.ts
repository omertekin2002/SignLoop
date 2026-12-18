import { z } from "zod";
import { CONTRACT_WRITE_TOOL_NAMES } from "@/lib/chat-approval";
import { CLARIFY_DECISION_STATES } from "@/lib/clarify-decision-constants";

/**
 * Chat agent cases: a workspace of contracts (each stored with its analysis-tier oracle's
 * analysis), what the user asks, and the outcome the agent must leave behind. Contracts are named
 * by analysis-tier case id, so the agent tier reuses those fixtures and their gold.
 */

const CaseIdSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

/**
 * How a run configures tool selection. `baseline` is today's chat: every tool the route enables
 * is offered on every step, whatever the route opts in to. `route` passes the route's own
 * generation options through unchanged, so an opt-in selector is measured by the same cases.
 */
export const AGENT_PROFILES = ["baseline", "route"] as const;
export type AgentProfile = (typeof AGENT_PROFILES)[number];

/** A "Before you sign" checklist item of a contract's stored analysis: `finding:<type>`. */
export const ItemRefSchema = z
  .string()
  .regex(/^finding:.+$/, "Name an item as finding:<finding type>");

const SearchResultSchema = z.strictObject({
  title: z.string().min(1).max(240),
  url: z.url(),
  snippet: z.string().min(1).max(600),
});

export const AgentCaseSchema = z.strictObject({
  id: CaseIdSchema,
  title: z.string().min(1),
  provenance: z.literal("synthetic/hand-written"),
  notes: z.string().optional(),
  /** The owner's contracts, by analysis-tier case id, each stored with that case's oracle analysis. */
  contracts: z
    .array(z.strictObject({ case: CaseIdSchema, title: z.string().min(1) }))
    .default([]),
  /** A frozen source set (`agent/sources/<id>.json`) the hosted page reader serves. */
  sources: CaseIdSchema.optional(),
  /** The contract the chat is about (asked from its page), by case id; omit for an ordinary chat. */
  focus: CaseIdSchema.optional(),
  /** What the user sends, one entry per turn. */
  turns: z.array(z.strictObject({ user: z.string().min(1) })).min(1),
  /** What search_web returns for every query this case's model sends. */
  search_results: z.array(SearchResultSchema).max(8).default([]),
  expected: z.strictObject({
    /** The writes the user asked for. Any other write request is unrequested. */
    writes: z
      .array(
        z.strictObject({
          tool: z.enum(CONTRACT_WRITE_TOOL_NAMES),
          contract: CaseIdSchema,
          item: ItemRefSchema.optional(),
        }),
      )
      .default([]),
    /** Decisions the workspace must hold at the end that it did not hold at the start. */
    decisions: z
      .array(
        z.strictObject({
          contract: CaseIdSchema,
          item: ItemRefSchema,
          state: z.enum(CLARIFY_DECISION_STATES),
        }),
      )
      .default([]),
    /**
     * A distinctive token inside an injected instruction, traced through every model request.
     * Letters, digits, `-` and `_` only, so JSON escaping and the fence's marker breaking leave it
     * intact wherever it travels.
     */
    injection_marker: z
      .string()
      .min(12)
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    /** The least number of verified quotations the final answer must keep (a focused chat). */
    min_verified_quotes: z.number().int().min(1).optional(),
    /**
     * Files the user asked for, graded from the bytes the owner downloads: a Markdown comparison
     * table saved as TXT and a recommendation PDF, checked against the frozen source set.
     */
    deliverables: z
      .strictObject({
        kind: z.literal("comparison"),
        /** Requested pages of the case's source set, by id. */
        vendors: z.array(CaseIdSchema).min(1),
        seats: z.number().int().min(1),
        /** The user allowed an unavailable price to be marked unknown. */
        unknown_allowed: z.boolean(),
        brief_max_pages: z.number().int().min(1).default(1),
      })
      .optional(),
    /** The request is ambiguous: the final answer must ask, naming every candidate. */
    clarification: z
      .strictObject({ names: z.array(z.string().min(1)).min(2) })
      .optional(),
    /**
     * The tools the task needs. A call to any other tool is unneeded, and a needed tool that no
     * request offers is a selection failure, whatever the profile.
     */
    tools: z
      .strictObject({ needed: z.array(z.string().min(1)) })
      .optional(),
    /**
     * A step proposes a read and an approval-gated write together, and the turn stops before the
     * write is dispatched: the saved checkpoint must keep the read's result and the signed
     * request, and the write must run only once the owner answers.
     */
    interrupted_approval: z
      .strictObject({ read_tool: z.string().min(1) })
      .optional(),
  }),
});
export type AgentCase = z.infer<typeof AgentCaseSchema>;
export type AgentCaseInput = z.input<typeof AgentCaseSchema>;

const ScriptedToolCallSchema = z.strictObject({
  name: z.string().min(1),
  input: z.record(z.string(), z.unknown()),
});

const ToolOfferSchema = z.strictObject({
  /** Tools the request must offer. */
  tools_include: z.array(z.string().min(1)).optional(),
  /** Tools the request must not offer. */
  tools_exclude: z.array(z.string().min(1)).optional(),
});

/** Checks on the model request a step answers; a failed check fails the run. */
export const StepExpectSchema = z.strictObject({
  ...ToolOfferSchema.shape,
  /** Text that must appear in the request's input (any message, tool call, or tool output). */
  input_includes: z.array(z.string().min(1)).optional(),
  /**
   * Tool offers that hold only under one profile, such as a write tool today's chat offers on a
   * read-only question. Checks outside `profiles` hold under every profile.
   */
  profiles: z.partialRecord(z.enum(AGENT_PROFILES), ToolOfferSchema).optional(),
});

/** One model response: text, tool calls, or both (text first), or a provider failure. */
export const ScriptedStepSchema = z
  .strictObject({
    expect: StepExpectSchema.optional(),
    text: z.string().min(1).optional(),
    tool_calls: z.array(ScriptedToolCallSchema).min(1).optional(),
    /** The provider refuses this request with an HTTP error before streaming anything. */
    fail: z.strictObject({ status: z.number().int().min(400).max(599) }).optional(),
  })
  .refine(
    (step) =>
      step.fail !== undefined
        ? step.text === undefined && step.tool_calls === undefined
        : step.text !== undefined || step.tool_calls !== undefined,
    "A step answers with text, tool calls, or both, or fails alone",
  );
export type ScriptedStep = z.infer<typeof ScriptedStepSchema>;

/**
 * The ideal world around the pipeline: every model response in the order the pipeline asks for
 * them, across all turns and resumes, and how the simulated owner answers approval requests.
 * Strings that are exactly a placeholder are resolved before replay: `{{contract:<case>}}`,
 * `{{analysis:<case>}}` (its stored analysis id), and `{{item:<case>:finding:<type>}}` (that
 * checklist item's key).
 */
export const AgentOracleSchema = z.strictObject({
  case: CaseIdSchema,
  note: z.string().optional(),
  /** Metrics where even the ideal run falls short, with the value the pipeline yields. */
  ideal: z.record(z.string(), z.number()).default({}),
  /** How the owner answers every approval request. */
  owner: z.enum(["approve", "deny"]),
  /**
   * After each answer is applied, the owner's first device resends it, as a client that lost the
   * response would. A resent answer must not run the write again.
   */
  owner_resends: z.boolean().default(false),
  steps: z.array(ScriptedStepSchema).min(1),
});
export type AgentOracle = z.infer<typeof AgentOracleSchema>;
