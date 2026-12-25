/** Shared policy for text generation, including title generation and provider fallbacks. */
export const TEXT_REASONING_EFFORT = "high" as const;

/** How hard a turn thinks. Each provider candidate maps a level to its own setting. */
export const EFFORT_LEVELS = ["instant", "thinking", "deep"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Reasoning effort of an OpenAI-compatible candidate that declares no effortOptions of its own. */
export const DEFAULT_OPENAI_EFFORTS = {
  instant: "low",
  thinking: "high",
  // Not every endpoint accepts more than "high"; one that does says so in its effortOptions.
  deep: "high",
} as const satisfies Record<EffortLevel, string>;
