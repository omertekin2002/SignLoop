import { z } from "zod";
import { CHAT_FILE_TYPES, computeFormat } from "@/lib/chat-files-constants";
import { canonicalDigest } from "../store";
import type { FileRef, RunAction } from "../types";
import { storableText } from "../text";
import { jobHandle, wallSeconds } from "./handle";
import { RUNTIME_IMAGE } from "./sandbox";
import { matchesNumber, requireTable, type Table } from "./table";

const cell = z.string().regex(/^[A-Z][1-9]\d{0,3}$/);
const assertion = z.union([
  z.strictObject({ stdout: z.string().min(1).max(2048).refine(storableText) }),
  z.strictObject({
    cell,
    equals: z.union([
      z.string().max(256).refine(storableText),
      z.number().finite(),
    ]),
  }),
]);
const index = z.number().int().min(1).max(26);
const report = z.strictObject({
  name: z
    .string()
    .trim()
    .regex(/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,120}\.(?:xlsx|csv)$/u),
  calculation: z
    .strictObject({
      heading: z.string().trim().min(1).max(80).refine(storableText),
      left: index,
      operator: z.enum(["+", "-", "*", "/"]),
      right: index,
    })
    .optional(),
  totalColumn: index.min(2).optional(),
});

export const runCode = z.strictObject({
  scriptId: z.uuid(),
  inputIds: z.array(z.uuid()).max(4),
  report: report.optional(),
});
/** run_code with long jobs on: an optional wall limit makes the job a submitted long job. */
export const runLongCode = runCode.extend({
  timeLimitSeconds: wallSeconds.optional(),
});
/** The run_code input schema: today's, or with long jobs on, one that accepts a wall limit. */
export const runCodeSchema = (long: boolean) => (long ? runLongCode : runCode);
export const runTests = z.strictObject({
  jobId: z.uuid(),
  assertions: z.array(assertion).min(1).max(8).optional(),
});
export const jobOutput = z.strictObject({ jobId: z.uuid() });
const version = z.object({
  id: z.uuid(),
  fileId: z.uuid(),
  name: z.string().max(180),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.number().int().positive(),
});
const receipt = z.object({
  kind: z.literal("compute-v1"),
  image: z.literal(RUNTIME_IMAGE),
  status: z.enum(["running", "interrupted", "failed", "passed"]),
  summary: z.string().max(500),
  script: version,
  inputs: z.array(version).max(4),
  report: report.optional(),
  buildId: z.uuid().optional(),
  checks: z.array(assertion).max(8),
  exitCode: z.number().int().nullable(),
  stdout: z.string().max(8192),
  stderr: z.string().max(8192),
  seconds: z.number().int().nonnegative().optional(),
  output: version.optional(),
  resultDigest: z.string().optional(),
  sheet: z
    .object({
      rows: z.number(),
      formulas: z.number(),
      total: z.string().nullable(),
    })
    .optional(),
  assertionFailed: z.literal(true).optional(),
  /** A long job's wall limit; run_tests reuses its build's. */
  wallSeconds: wallSeconds.optional(),
  /** Where a submitted long job runs, until it is collected. */
  handle: jobHandle.optional(),
});
export type JobReceipt = z.infer<typeof receipt>;
export type Job = {
  id: string;
  tool: string;
  goalVersion: number;
  state: string;
  record: JobReceipt;
};
export type JobRef = Pick<
  RunAction,
  "id" | "tool" | "goalVersion" | "state" | "receipt"
>;
export function jobVersion({
  id,
  fileId,
  name,
  digest,
  revision,
}: z.infer<typeof version>) {
  return { id, fileId, name, digest, revision };
}
export function sameVersion(file: FileRef, saved: JobReceipt["script"]) {
  return (
    file.id === saved.id &&
    file.digest === saved.digest &&
    file.fileId === saved.fileId &&
    file.name === saved.name &&
    file.revision === saved.revision
  );
}
export const isProgram = (f: FileRef) =>
  f.mediaType === CHAT_FILE_TYPES.py || f.mediaType === CHAT_FILE_TYPES.js;

export function jobs(actions: readonly JobRef[]): Job[] {
  return actions.flatMap(({ id, tool, goalVersion, state, receipt: raw }) => {
    if (tool !== "run_code" && tool !== "run_tests") return [];
    const parsed = receipt.safeParse(raw);
    if (!parsed.success) return [];
    return [{ id, tool, goalVersion, state, record: parsed.data }];
  });
}
export function outputFor(job: Job) {
  const { status, summary, script, exitCode, seconds, output, sheet, checks } =
    job.record;
  return {
    jobId: job.id,
    tool: job.tool,
    goalVersion: job.goalVersion,
    status,
    summary,
    script,
    exitCode,
    seconds,
    output,
    sheet,
    checks,
  };
}
export function runAssertions(
  checks: JobReceipt["checks"],
  stdout: string,
  table?: Table,
) {
  for (const test of checks) {
    if ("stdout" in test) {
      if (
        table ||
        stdout.replace(/\r?\n$/, "") !== test.stdout.replace(/\r?\n$/, "")
      )
        return "The expected output did not match. Correct the script and run the same tests.";
    } else {
      const value =
        table?.rows[Number(test.cell.slice(1)) - 1]?.[
          test.cell.charCodeAt(0) - 65
        ];
      let matches = false;
      if (value !== undefined) {
        try {
          // CSV has no type metadata. An XLSX text identifier such as 1E5
          // must never satisfy a numeric assertion for 100000.
          matches =
            typeof test.equals === "number"
              ? (table?.format === "csv" ||
                  !!table?.numericCells.has(test.cell)) &&
                matchesNumber(value, test.equals)
              : value === test.equals;
        } catch {
          matches = false;
        }
      }
      if (!matches)
        return (
          "Check " + test.cell + ". Correct the script and run the same tests."
        );
    }
  }
}

/** An owner amendment starts a new goal. Within a goal previously attempted
 * checks persist, even after a failure, a lost worker or a new tool-call ID. */
export function retainedChecks(
  prior: Job[],
  build: Job,
  requested?: JobReceipt["checks"],
) {
  const old = [...prior].reverse().find((j) => j.tool === "run_tests");
  const checks = requested ?? old?.record.checks ?? [];
  requireTable(
    checks.length > 0 &&
      checks.every((a) => "cell" in a === !!build.record.report),
    "Specify expected cells for a report or exact stdout for a program.",
  );
  requireTable(
    !old ||
      old.record.checks.every((test) =>
        checks.some((a) => canonicalDigest(test) === canonicalDigest(a)),
      ),
    "Keep all previous test cases. Omit assertions to reuse them.",
  );
  return checks;
}

export function validateRepair(
  prior: Job[],
  plan: Pick<JobReceipt, "script" | "inputs" | "report">,
) {
  const test = [...prior].reverse().find((j) => j.tool === "run_tests");
  if (!test) return;
  const prev = test.record;
  requireTable(
    plan.script.fileId === prev.script.fileId &&
      canonicalDigest(plan.inputs) === canonicalDigest(prev.inputs) &&
      canonicalDigest(plan.report ?? null) ===
        canonicalDigest(prev.report ?? null),
    "Apply an exact patch to the same script and keep the original input and report specification.",
  );
  const failed = [...prior].reverse().find((j) => j.record.assertionFailed);
  if (failed)
    requireTable(
      plan.script.revision > failed.record.script.revision &&
        plan.script.digest !== failed.record.script.digest,
      "Patch the failing version with edit_file before rerunning it.",
    );
}

export const proofDigest = (actions: readonly JobRef[]) =>
  canonicalDigest(
    actions
      .filter((a) => a.tool === "run_code" || a.tool === "run_tests")
      .map(({ id, state, tool, goalVersion, receipt }) => ({
        id,
        state,
        tool,
        goalVersion,
        receipt,
      })),
  );

/** Gate the exact last revision, even when the script itself stays private. */
export function checkedJob(
  actions: readonly JobRef[],
  goalVersion: number,
  files: readonly FileRef[],
) {
  const prior = jobs(actions).filter((a) => a.goalVersion === goalVersion);
  const test = prior.at(-1);
  const build = [...prior].reverse().find((a) => a.tool === "run_code");
  requireTable(
    test?.tool === "run_tests" &&
      build &&
      test.record.buildId === build.id &&
      test.record.checks.length &&
      [test, build].every(
        (a) =>
          a.state === "succeeded" &&
          a.record.status === "passed" &&
          a.record.exitCode === 0 &&
          a.record.resultDigest,
      ) &&
      build.record.resultDigest === test.record.resultDigest,
    "Run the final version with run_code, then reproduce it with run_tests in a fresh sandbox.",
  );
  const plan = build.record;
  requireTable(
    canonicalDigest([plan.script, plan.inputs, plan.report, plan.output]) ===
      canonicalDigest([
        test.record.script,
        test.record.inputs,
        test.record.report,
        test.record.output,
      ]),
    "Recheck the exact script, inputs and output.",
  );
  validateRepair(prior.slice(0, prior.indexOf(build)), plan);
  retainedChecks(prior.slice(0, -1), build, test.record.checks);
  requireTable(
    !!plan.report === !!plan.output &&
      (!plan.output || files.some((f) => sameVersion(f, plan.output!))) &&
      files.every(
        (f) =>
          !computeFormat(f.mediaType) ||
          (isProgram(f)
            ? sameVersion(f, plan.script)
            : !!plan.output && sameVersion(f, plan.output)),
      ),
    "Deliver only the exact script or spreadsheet versions that passed their tests. Include the checked report.",
  );
  return { test, build };
}
