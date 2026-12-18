import { computeFormat } from "@/lib/chat-files-constants";
import type { RunRow } from "../types";
import type { TaskContext } from "../context";
import type { Draft } from "../artifacts";
import { canonicalDigest, digest } from "../store";
import { requestFor } from "../goal";
import { isItemTotal, requireRequestedReport } from "../verify-files";
import { clip } from "../text";
import { checkedJob, runAssertions } from "./jobs";
import { materialize } from "./tools";
import { readTable } from "./workbook";
import {
  matchesNumber,
  numeric,
  reconcile,
  requireTable,
  TableError,
  type Table,
} from "./table";

/** Cross-check explicit whole-sheet figures. Leave item-level figures,
 * counts of edits and other qualified claims to the independent reviewer. */
export function checkReportClaims(
  text: string,
  stats: ReturnType<typeof reconcile>,
) {
  const plain = text.replace(/[*_`]/g, "");
  for (const match of plain.matchAll(
    /\b(\d{1,6}) (data rows?|formulas?)\b/gi,
  )) {
    const before = plain.slice(Math.max(0, match.index - 96), match.index);
    if (
      /\b(?:add(?:s|ed|ing)?|insert(?:s|ed|ing)?|replac(?:es?|ed|ing)|remov(?:es?|ed|ing)|chang(?:es?|ed|ing))\s+(?:\d{1,6} (?:data rows?|formulas?)(?:,| and) )?$/i.test(
        before,
      ) ||
      /^\s+(?:per|for each|in each|in (?:column|row)|were (?:added|inserted|removed|replaced|changed))\b/i.test(
        plain.slice(match.index + match[0].length),
      )
    )
      continue;
    const expected = /^data/i.test(match[2]!) ? stats.rows : stats.formulas;
    requireTable(
      Number(match[1]) === expected,
      "Correct the reported count to match the reopened spreadsheet.",
    );
  }
  if (!stats.total) return;
  for (const match of plain.matchAll(
    /\b(?:grand )?total\s*(?:is|of|:|=)\s*[$€£]?(-?\d{1,15}(?:,\d{3}){0,4}(?:\.\d{1,17})?)(?![\d.,]*\d|[%\w])/gi,
  )) {
    const before = plain.slice(Math.max(0, match.index - 48), match.index);
    if (
      isItemTotal(before) ||
      /^\s+(?:data )?(?:rows?|formulas?|columns?|items?|records?|orders?|products?|units?|entries)\b/i.test(
        plain.slice(match.index + match[0].length),
      )
    )
      continue;
    requireTable(
      matchesNumber(match[1]!.replaceAll(",", ""), numeric(stats.total)),
      "Correct the total in the reply to match the reopened spreadsheet.",
    );
  }
}

/** Read the original copies and the exact delivery bytes during verification
 * and again for the independent reviewer. Never invoke a submitted script here. */
export async function checkComputation(
  run: RunRow,
  ctx: TaskContext,
  files: Draft[],
  failures: string[],
) {
  if (!run.input.compute) {
    if (
      files.some((f) => computeFormat(f.mediaType)) ||
      /\b(?:I|we)(?:['’]ve| have)? (?:successfully |just )?(?:ran|run|executed|tested) (?:the |your |a |my |all )?(?:\d{1,4} |Python |JavaScript |Node(?:\.js)? )?(?:tests?|code|program|script|test suite)\b|\b(?:tests? (?:all )?(?:passed|ran successfully)|(?:script|code|program) (?:was |has been )?(?:executed|ran successfully))\b/i.test(
        run.work.candidate?.text ?? "",
      )
    )
      failures.push(
        "This task has no code execution receipts. Remove the unsupported claim.",
      );
    return;
  }
  try {
    const { test, build } = checkedJob(ctx.actions, run.goalVersion, files);
    const plan = build.record;
    const { program, source } = await materialize(run, ctx, plan);
    const report = files.find((f) => f.id === plan.output?.id);
    let table: Table | undefined;
    if (plan.report) {
      requireTable(
        report &&
          source &&
          report.digest === digest(report.data) &&
          report.name === plan.report.name,
      );
      const format = computeFormat(report.mediaType);
      requireTable(format === "xlsx" || format === "csv");
      table = readTable(report.data, format);
      const stats = reconcile(source, plan.report, table);
      requireTable(
        canonicalDigest(stats) === canonicalDigest(plan.sheet ?? null),
        "Report results do not match the saved verification.",
      );
      requireRequestedReport(requestFor(run), plan.report);
      checkReportClaims(run.work.candidate?.text ?? "", stats);
    }
    for (const { record } of [build, test]) {
      const hash = canonicalDigest({
        exitCode: record.exitCode,
        stdout: record.stdout,
        stderr: record.stderr,
        bytes: report?.digest ?? null,
      });
      requireTable(
        hash === record.resultDigest,
        "The saved output changed after execution.",
      );
    }
    const problem = runAssertions(test.record.checks, plan.stdout, table);
    requireTable(!problem, problem);
    return {
      script: plan.script,
      program: clip(program.script.toString("utf8"), 32_000),
      truncated: program.script.length > 32_000,
      inputs: plan.inputs,
      report: plan.report,
      sheet: plan.sheet,
      stdout: plan.stdout,
      stderr: plan.stderr,
      exitCode: plan.exitCode,
      reproduced: true,
      passed: test.record.checks,
    };
  } catch (error) {
    failures.push(
      error instanceof TableError
        ? error.message
        : "The saved job results could not be verified.",
    );
  }
}
