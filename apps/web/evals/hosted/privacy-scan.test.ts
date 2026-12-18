import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { TaskStep } from "@/lib/chat-runs/dispatch";
import type { Dispatch, WorkerIdentity } from "@/lib/chat-runs/types";
import {
  WORKFLOW_WORDS,
  hookTokenOk,
  payloadExpired,
  scan,
  validateWorkflowAttributes,
  validateWorkflowPayload,
} from "./privacy-scan";

const source = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const CANARY = "SLTRIAL-REQ-0123456789abcdef";
const EMAIL = "signloop-trial-a-1a2b3c4d@example.org";

const dispatch: Dispatch = { id: randomUUID(), dispatchKey: randomUUID() };
const worker: WorkerIdentity = { ...dispatch, workflowId: "wrun_01JFZ8Q4W3K9X2M7N5P6R8T0V1" };
const token = `signloop-chat-task:v1:${dispatch.id}:${dispatch.dispatchKey}`;
const steps: TaskStep[] = [
  { state: "done" },
  { state: "advance" },
  { state: "sleep", delayMs: 9_000 },
  { state: "failed" },
];

/** Every payload `workflows/chat-task.ts` produces: start, step and handoff inputs and outputs,
 * the hook token and payload, sleep events and the workflow's result. */
const SHAPES: unknown[] = [
  [dispatch, 0],
  [dispatch, 3],
  [worker, true],
  [worker, false],
  ...steps,
  true,
  false,
  { ended: "done" },
  { ended: "handoff" },
  { ended: "released" },
  { token },
  "wake",
  { resumeAt: "2026-12-20T10:00:09.000Z", delayMs: 9_000 },
  { correlationId: "step_01JFZ8Q4W3K9X2M7N5P6R8T0V1", hookId: "hook_01JFZ8Q4W3K9X2M7N5P6R8T0V1" },
  { $retention: 0 },
  null,
];

/** Replace one leaf (by its index in a depth-first walk) with `value`. */
function withLeaf(shape: unknown, target: number, value: unknown): { out: unknown; replaced: boolean } {
  let index = 0;
  let replaced = false;
  const walk = (node: unknown): unknown => {
    if (node !== null && typeof node === "object") {
      if (Array.isArray(node)) return node.map(walk);
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    if (index++ === target) {
      replaced = true;
      return value;
    }
    return node;
  };
  return { out: walk(shape), replaced };
}

describe("validateWorkflowPayload (WP6 §5 PI)", () => {
  it("passes every shape the task workflow produces", () => {
    for (const shape of SHAPES) expect(validateWorkflowPayload(shape), JSON.stringify(shape)).toEqual([]);
    expect(validateWorkflowPayload(JSON.stringify([worker, true]))).toEqual([]);
  });

  it("knows every scheduler word the workflow and the dispatcher use", () => {
    const words = [
      ...source("lib/chat-runs/dispatch.ts").matchAll(/state: "(\w+)"/g),
      ...source("workflows/chat-task.ts").matchAll(/ended: "(\w+)"/g),
      ...source("workflows/chat-task.ts").matchAll(/TASK_WAKE = "(\w+)"/g),
    ].map((m) => m[1]!);
    expect(new Set(words)).toEqual(WORKFLOW_WORDS);
    expect(source("workflows/chat-task.ts")).toContain("`signloop-chat-task:v1:${id}:${dispatchKey}`");
  });

  it("fails a canary, an e-mail address or free text in any leaf, without echoing it", () => {
    for (const shape of SHAPES)
      for (let leaf = 0; ; leaf++) {
        for (const value of [CANARY, EMAIL, "Compare these nine public documents"]) {
          const { out, replaced } = withLeaf(shape, leaf, value);
          if (!replaced) break;
          const violations = validateWorkflowPayload(out);
          expect(violations.length, `${JSON.stringify(shape)} leaf ${leaf}`).toBeGreaterThan(0);
          expect(violations.join(" ")).not.toContain(value);
        }
        if (!withLeaf(shape, leaf, 0).replaced) break;
      }
    expect(validateWorkflowPayload(CANARY)).toEqual(["$: unexpected string"]);
  });

  it("fails a private key without naming it, and any $ key but $retention: 0", () => {
    const violations = validateWorkflowPayload({ [CANARY]: 1, [EMAIL]: true });
    expect(violations).toEqual(["$[key#1]: unexpected key", "$[key#2]: unexpected key"]);
    expect(validateWorkflowPayload({ $retention: 1 })).toEqual(["$.$retention: retention is not 0"]);
    expect(validateWorkflowPayload({ $owner: "x" })).toEqual(["$[key#1]: unexpected key"]);
  });

  it("requires delayMs to be a non-negative number", () => {
    expect(validateWorkflowPayload({ state: "sleep", delayMs: "9000" })).toEqual(["$.delayMs: delayMs is not a number"]);
    expect(validateWorkflowPayload({ state: "sleep", delayMs: -1 })).toEqual(["$.delayMs: negative delay"]);
  });

  it("accepts a payload already deleted at the end of the run", () => {
    expect(validateWorkflowPayload("<data expired>")).toEqual([]);
    expect(validateWorkflowPayload({ input: "<data expired>", output: "<data expired>" })).toEqual([]);
    expect(payloadExpired("<data expired>")).toBe(true);
    expect(payloadExpired([dispatch, 0])).toBe(false);
  });
});

describe("run attributes", () => {
  it("allows $retention: 0 and nothing else", () => {
    expect(validateWorkflowAttributes({ $retention: 0 })).toEqual([]);
    expect(validateWorkflowAttributes({ $retention: "0" })).toEqual([]);
    expect(validateWorkflowAttributes({ $retention: 86_400 })).toEqual(["$retention: not 0"]);
    expect(validateWorkflowAttributes({})).toEqual(["$retention: missing"]);
    expect(validateWorkflowAttributes({ $retention: 0, owner: EMAIL })).toEqual(["attribute#2: only $retention is allowed"]);
    expect(validateWorkflowAttributes([])).toEqual(["attributes: not an object"]);
  });
});

describe("hookTokenOk", () => {
  it("accepts only the task hook's opaque token", () => {
    expect(hookTokenOk(token)).toBe(true);
    expect(hookTokenOk(token.toUpperCase())).toBe(false);
    expect(hookTokenOk(`${token}:x`)).toBe(false);
    expect(hookTokenOk(token.replace(":v1:", ":v2:"))).toBe(false);
    expect(hookTokenOk(`signloop-chat-task:v1:${dispatch.id}:${CANARY}`)).toBe(false);
  });
});

describe("scan", () => {
  const needles = [CANARY, EMAIL, "8c0b1f1e-6c2a-4a8e-9a43-0f3d5f2b9e11"];

  it("counts each needle case-insensitively, through percent-encoding, by index only", () => {
    const text = [
      `GET /api/chat?q=${encodeURIComponent(EMAIL)}`,
      `log: ${CANARY.toLowerCase()} and ${CANARY}`,
      "blob: trial-1a2b3c4d/chat-workspace/8C0B1F1E-6C2A-4A8E-9A43-0F3D5F2B9E11",
    ].join("\n");
    expect(scan(text, needles)).toEqual({ hits: 4, byNeedle: [2, 1, 1] });
    expect(scan("nothing to see", needles)).toEqual({ hits: 0, byNeedle: [0, 0, 0] });
    expect(JSON.stringify(scan(text, needles))).not.toContain("SLTRIAL");
  });

  it("refuses needles too short to mean anything", () => {
    expect(() => scan("text", ["abc"])).toThrow(RangeError);
  });
});
