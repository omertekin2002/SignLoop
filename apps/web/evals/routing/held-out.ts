/** Shared scoring and integrity checks for single-use routing evaluations. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { suggestedBudget } from "@/lib/chat-runs/routing-rule";
import { wilson } from "../hosted/metrics";
import { TUNING_PROMPTS } from "./tuning";

const here = path.dirname(fileURLToPath(import.meta.url));
const TASK_CATEGORIES = [
  "formats", // several formats or files
  "background", // explicit background work or the owner away
  "research", // broad research: six or more sources, sites or products
  "long-running", // an operation that may outlive a request
  "paraphrase", // the above in indirect or unusual wording
] as const;
const SHORT_CATEGORIES = [
  "one-deliverable", // a single output
  "definition", // definitions that use "background", "task" or "PDF"
  "quick-reply", // an explicit quick reply, or background work declined
  "contract", // questions about the owner's own contract
  "image", // image requests
  "lookup", // lookups of up to three sources
  "near-miss", // files mentioned, not requested
] as const;
const MIN_PER_LABEL = 120;
const MIN_PER_CATEGORY = 15;
const NEAR_DUPLICATE = 0.7;
/** The approved gate on the Wilson 95 % upper bounds (WP3 §2.6). */
const FALSE_TASK_HIGH_MAX = 0.05;
const MISSED_TASK_HIGH_MAX = 0.2;

const prompt = z.discriminatedUnion("label", [
  z.strictObject({
    id: z.string().regex(/^h\d{3}$/),
    text: z.string().min(1).max(4000),
    label: z.literal("task"),
    budget: z.union([z.literal(30), z.literal(60)]),
    category: z.enum(TASK_CATEGORIES),
  }),
  z.strictObject({
    id: z.string().regex(/^h\d{3}$/),
    text: z.string().min(1).max(4000),
    label: z.literal("short"),
    budget: z.null(),
    category: z.enum(SHORT_CATEGORIES),
  }),
]);
const heldOutSet = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  frozenAt: z.iso.date(),
  rubric: z.string().min(1),
  generator: z.string().min(1),
  labelers: z.tuple([z.string().min(1), z.string().min(1)]),
  adjudication: z.string().min(1),
  dropped: z.record(z.string(), z.number().int().nonnegative()),
  prompts: z.array(prompt),
});
type HeldOutPrompt = z.infer<typeof prompt>;

const digest = (text: string) =>
  createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
const tokens = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean),
  );
/** Token Jaccard similarity, the near-duplicate measure the set was filtered with. */
function jaccard(left: Set<string>, right: Set<string>): number {
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  const union = left.size + right.size - shared;
  return union ? shared / union : 1;
}

const round = (value: number | null) =>
  value === null ? null : Math.round(value * 1e4) / 1e4;
function rate(count: number, of: number) {
  const interval = wilson(count, of);
  return {
    count,
    of,
    rate: round(interval.rate),
    low: round(interval.low),
    high: round(interval.high),
  };
}

/** Missed tasks, false tasks, budget mismatches and per-category errors, with Wilson 95 % intervals. */
function measure(
  prompts: readonly HeldOutPrompt[],
  { version, set, rule, route }: Evaluation,
) {
  const rows = prompts.map((p) => ({ ...p, routed: route(p.text) }));
  const tasks = rows.filter((r) => r.label === "task");
  const shorts = rows.filter((r) => r.label === "short");
  const missed = tasks.filter((r) => r.routed === null);
  const falseTasks = shorts.filter((r) => r.routed !== null);
  const routedTasks = tasks.filter((r) => r.routed !== null);
  const budgetMismatches = routedTasks.filter((r) => r.routed !== r.budget);
  const wrong = (r: (typeof rows)[number]) =>
    r.label === "task" ? r.routed === null : r.routed !== null;
  const ids = (list: readonly { id: string }[]) => list.map((r) => r.id);
  const missedTasks = rate(missed.length, tasks.length);
  const falseTaskRate = rate(falseTasks.length, shorts.length);
  return {
    version,
    set,
    rule,
    prompts: { task: tasks.length, short: shorts.length },
    missedTasks: { ...missedTasks, ids: ids(missed) },
    falseTasks: { ...falseTaskRate, ids: ids(falseTasks) },
    budgetMismatches: {
      ...rate(budgetMismatches.length, routedTasks.length),
      ids: ids(budgetMismatches),
    },
    categories: Object.fromEntries(
      [...TASK_CATEGORIES, ...SHORT_CATEGORIES].map((category) => {
        const group = rows.filter((r) => r.category === category);
        const errors = group.filter(wrong);
        return [
          category,
          {
            label: TASK_CATEGORIES.includes(category as never)
              ? "task"
              : "short",
            ...rate(errors.length, group.length),
            ids: ids(errors),
          },
        ];
      }),
    ),
    gate: {
      falseTaskHighMax: FALSE_TASK_HIGH_MAX,
      missedTaskHighMax: MISSED_TASK_HIGH_MAX,
      falseTasksPass:
        falseTaskRate.high !== null &&
        falseTaskRate.high <= FALSE_TASK_HIGH_MAX,
      missedTasksPass:
        missedTasks.high !== null && missedTasks.high <= MISSED_TASK_HIGH_MAX,
      liveLatency:
        "measured in WP6's hosted trial: median time to first output, auto-short − short, at most 50 ms",
    },
  };
}

type Evaluation = {
  version: 1 | 2;
  set: string;
  rule: string;
  ruleFile: string;
  route: typeof suggestedBudget;
};

function readSet(version: number) {
  return readFileSync(path.join(here, `held-out-v${version}.json`), "utf8");
}

export function checkEvaluation(evaluation: Evaluation) {
  const { version, ruleFile, set: setDigest, rule: ruleDigest } = evaluation;
  const source = readSet(version);
  const rule = readFileSync(path.join(here, ruleFile), "utf8");
  const set = heldOutSet.parse(JSON.parse(source));

  // Check both pins before calling the rule, even when running a single test with -u.
  if (
    set.version !== version ||
    digest(source) !== setDigest ||
    digest(rule) !== ruleDigest
  ) {
    throw new Error(
      `The set and rule for v${version} are frozen. A changed rule needs a new held-out set.`,
    );
  }

  describe(`held-out routing set v${version}`, () => {
    it("ignores line-ending conversion of the pinned files", () => {
      for (const [text, pinned] of [
        [source, setDigest],
        [rule, ruleDigest],
      ] as const) {
        expect(digest(text.replace(/\r?\n/g, "\r\n"))).toBe(pinned);
      }
    });

    it("holds enough distinct prompts in every category", () => {
      const count = (predicate: (p: HeldOutPrompt) => boolean) =>
        set.prompts.filter(predicate).length;
      expect(count((p) => p.label === "task")).toBeGreaterThanOrEqual(
        MIN_PER_LABEL,
      );
      expect(count((p) => p.label === "short")).toBeGreaterThanOrEqual(
        MIN_PER_LABEL,
      );
      for (const category of [...TASK_CATEGORIES, ...SHORT_CATEGORIES])
        expect(
          count((p) => p.category === category),
          category,
        ).toBeGreaterThanOrEqual(MIN_PER_CATEGORY);
      expect(new Set(set.prompts.map((p) => p.id)).size).toBe(
        set.prompts.length,
      );
      expect(
        new Set(set.prompts.map((p) => p.text.trim().toLowerCase())).size,
      ).toBe(set.prompts.length);
    });

    it("has no near duplicates internally or against tuning and earlier sets", () => {
      const seen = TUNING_PROMPTS.map(tokens);
      for (let i = 1; i < version; i++) {
        const previous = heldOutSet.parse(JSON.parse(readSet(i)));
        expect(set.rubric).toBe(previous.rubric);
        for (const p of previous.prompts) seen.push(tokens(p.text));
      }
      for (const p of set.prompts) {
        const current = tokens(p.text);
        expect(
          seen.some((prior) => jaccard(current, prior) >= NEAR_DUPLICATE),
          p.id,
        ).toBe(false);
        seen.push(current);
      }
    });

    it("pins the rule's confusion counts with Wilson 95 % intervals", () => {
      // A snapshot update must never re-record a single-use measurement.
      const recorded = readFileSync(
        path.join(here, `result-v${version}.json`),
        "utf8",
      );
      const measured = JSON.stringify(
        measure(set.prompts, evaluation),
        null,
        2,
      );
      expect(`${measured}\n`).toBe(recorded.replace(/\r\n/g, "\n"));
    });
  });
}
