/**
 * Held-out routing set v1 (WP3 §2.6): how often the automatic-routing rule
 * (`lib/chat-runs/routing-rule.ts`) misses a task or turns a quick question into one, measured on
 * prompts written and labelled without the rule (see README.md). The set is single-use: both
 * files are pinned by SHA-256, so a changed rule or set fails here instead of being re-measured
 * on prompts it may have been tuned against. The result is pinned in `result-v1.json`.
 * `CHAT_TASK_AUTO` stays 0 until the owner approves the result and WP6's live latency check.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as choice from "@/lib/chat-runs/choice";
import { suggestedBudget } from "@/lib/chat-runs/routing-rule";
import { wilson } from "../hosted/metrics";
import { TUNING_PROMPTS } from "./tuning";

const here = path.dirname(fileURLToPath(import.meta.url));
const SET_FILE = path.join(here, "held-out-v1.json");
const RULE_FILE = path.join(here, "../../lib/chat-runs/routing-rule.ts");
const ENV_EXAMPLE = path.join(here, "../../.env.local.example");

/** Pinned when the set was frozen and measured: SHA-256 of each file's text with LF line endings,
 * so a checkout that converts line endings (Git for Windows' `core.autocrlf=true`) still matches. */
const SET_SHA256 = "2f78231f19d1bec578fb9b47500c5da9da642409acde480b4e2cc33b1e44bddf";
const RULE_SHA256 = "7e3ed2c21f071ec98cabcf52d1eedad0e07b810a1118fb0936d5e13f306c84d4";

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
  version: z.literal(1),
  frozenAt: z.iso.date(),
  rubric: z.string().min(1),
  generator: z.string().min(1),
  labelers: z.tuple([z.string().min(1), z.string().min(1)]),
  adjudication: z.string().min(1),
  dropped: z.record(z.string(), z.number().int().nonnegative()),
  prompts: z.array(prompt),
});
type HeldOutPrompt = z.infer<typeof prompt>;

const V2_MESSAGE =
  "Held-out set v1 was measured against an earlier rule set. Write held-out set v2 before measuring again.";

const digest = (text: string) =>
  createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
const sha256 = (file: string) => digest(readFileSync(file, "utf8"));
const tokens = (text: string) =>
  new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
/** Token Jaccard similarity, the near-duplicate measure the set was filtered with. */
function jaccard(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  const union = left.size + right.size - shared;
  return union ? shared / union : 1;
}

const round = (value: number | null) => (value === null ? null : Math.round(value * 1e4) / 1e4);
function rate(count: number, of: number) {
  const interval = wilson(count, of);
  return { count, of, rate: round(interval.rate), low: round(interval.low), high: round(interval.high) };
}

/** Missed tasks, false tasks, budget mismatches and per-category errors, with Wilson 95 % intervals. */
function measure(prompts: readonly HeldOutPrompt[]) {
  const rows = prompts.map((p) => ({ ...p, routed: suggestedBudget(p.text) }));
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
    version: 1,
    set: SET_SHA256,
    rule: RULE_SHA256,
    prompts: { task: tasks.length, short: shorts.length },
    missedTasks: { ...missedTasks, ids: ids(missed) },
    falseTasks: { ...falseTaskRate, ids: ids(falseTasks) },
    budgetMismatches: { ...rate(budgetMismatches.length, routedTasks.length), ids: ids(budgetMismatches) },
    categories: Object.fromEntries(
      [...TASK_CATEGORIES, ...SHORT_CATEGORIES].map((category) => {
        const group = rows.filter((r) => r.category === category);
        const errors = group.filter(wrong);
        return [
          category,
          {
            label: TASK_CATEGORIES.includes(category as never) ? "task" : "short",
            ...rate(errors.length, group.length),
            ids: ids(errors),
          },
        ];
      }),
    ),
    gate: {
      falseTaskHighMax: FALSE_TASK_HIGH_MAX,
      missedTaskHighMax: MISSED_TASK_HIGH_MAX,
      falseTasksPass: falseTaskRate.high !== null && falseTaskRate.high <= FALSE_TASK_HIGH_MAX,
      missedTasksPass: missedTasks.high !== null && missedTasks.high <= MISSED_TASK_HIGH_MAX,
      liveLatency: "measured in WP6's hosted trial: median time to first output, auto-short − short, at most 50 ms",
    },
  };
}

describe("held-out routing set v1", () => {
  const set = heldOutSet.parse(JSON.parse(readFileSync(SET_FILE, "utf8")));

  it("measures only the rule it was frozen against", () => {
    expect(sha256(RULE_FILE), V2_MESSAGE).toBe(RULE_SHA256);
    expect(
      sha256(SET_FILE),
      "held-out-v1.json changed after it was frozen. Write held-out set v2 instead of editing v1.",
    ).toBe(SET_SHA256);
  });

  it("is the rule the chat route and the composer use", () => {
    // `choice.ts` must re-export the hashed function itself: a wrapper there would change routing
    // without changing `routing-rule.ts`'s digest.
    expect(choice.suggestedBudget, V2_MESSAGE).toBe(suggestedBudget);
  });

  it("ignores line-ending conversion of the pinned files", () => {
    for (const [file, pinned] of [
      [RULE_FILE, RULE_SHA256],
      [SET_FILE, SET_SHA256],
    ] as const) {
      const lf = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      const crlf = lf.replace(/\n/g, "\r\n");
      expect(crlf, file).not.toBe(lf);
      expect(digest(crlf), file).toBe(pinned);
    }
  });

  it("holds enough distinct prompts in every category", () => {
    const count = (predicate: (p: HeldOutPrompt) => boolean) => set.prompts.filter(predicate).length;
    expect(count((p) => p.label === "task")).toBeGreaterThanOrEqual(MIN_PER_LABEL);
    expect(count((p) => p.label === "short")).toBeGreaterThanOrEqual(MIN_PER_LABEL);
    for (const category of [...TASK_CATEGORIES, ...SHORT_CATEGORIES])
      expect(count((p) => p.category === category), category).toBeGreaterThanOrEqual(MIN_PER_CATEGORY);
    expect(new Set(set.prompts.map((p) => p.id)).size).toBe(set.prompts.length);
    expect(new Set(set.prompts.map((p) => p.text.trim().toLowerCase())).size).toBe(set.prompts.length);
  });

  it("shares no prompt or near duplicate with the tuning prompts", () => {
    const overlaps = set.prompts.flatMap((p) =>
      TUNING_PROMPTS.filter((tuning) => jaccard(p.text, tuning) >= NEAR_DUPLICATE).map(
        (tuning) => `${p.id}: ${tuning}`,
      ),
    );
    expect(overlaps).toEqual([]);
  });

  it("pins the rule's confusion counts with Wilson 95 % intervals", async () => {
    await expect(`${JSON.stringify(measure(set.prompts), null, 2)}\n`).toMatchFileSnapshot(
      "./result-v1.json",
    );
  });

  it("keeps automatic routing off until the owner approves the result", () => {
    expect(readFileSync(ENV_EXAMPLE, "utf8")).toMatch(/^CHAT_TASK_AUTO=0$/m);
  });
});
