import { createHash } from "node:crypto";
import { appAssumptions, withCoverage } from "./coverage";
import { parseComparisonRequest } from "./pricing-checks";
import { clip } from "./text";
import type { Requirement, RunRow, RunWork } from "./types";

/** Return the last explicit instruction about a missing price. A prohibition
 * takes precedence within its clause, including "do not mark ... as unknown".
 * Both the mechanical checks and the requirement list use this decision. */
export function unknownPricePermission(
  text: string,
): string | false | undefined {
  let decision: string | false | undefined;
  for (const clause of text.split(/[.!?;\n]+/)) {
    if (
      /\b(?:every|all|each)\b.{0,40}\b(?:prices?|costs?)\b.{0,60}\b(?:must|should|need to) (?:all )?be (?:confirmed|verified|known)\b|\b(?:verify|confirm) (?:all|each|every)\b.{0,40}\b(?:prices?|costs?)\b/i.test(
        clause,
      )
    ) {
      decision = false;
      continue;
    }
    if (!/\bunknowns?\b/i.test(clause)) continue;
    if (
      /\b(?:no|never|not|without|avoid|forbid|cannot|can['’]t|don['’]t|mustn['’]t|shouldn['’]t|isn['’]t|aren['’]t)\b/i.test(
        clause,
      )
    ) {
      decision = false;
      continue;
    }
    const permit = clause.match(
      /\b(?:mark|leave|list|show|record|report|put|label|flag|treat|allow|use)\b.{0,80}\bunknowns?\b|\bunknowns? (?:is|are) (?:fine|ok|okay|acceptable|allowed|permitted)\b|\b(?:can|may) be (?:left|marked|listed|reported|shown)\b.{0,40}\bunknown\b/i,
    );
    if (permit) decision = permit[0];
  }
  return decision;
}

/** Keep every authenticated clause in the rubric, including exclusions and later
 * qualifications. A plan item, tool result or model proposal cannot remove any. */
export function compileGoal(instructions: readonly string[]): Requirement[] {
  const items: Requirement[] = [];
  let permission: Requirement | undefined;
  instructions.forEach((instruction, index) => {
    const pieces = instruction
      .trim()
      .split(/(?<=[.!?])\s+(?=\p{Lu}|\d)|\n+/u)
      .filter((s) => s.trim());
    // Group long lists without dropping, summarizing or splitting URLs and decimals.
    const perItem = Math.max(
      1,
      Math.ceil(pieces.length / (index === 0 ? 8 : 2)),
    );
    const clauses: string[] = [];
    for (let start = 0; start < pieces.length; start += perItem)
      clauses.push(
        pieces
          .slice(start, start + perItem)
          .join(" ")
          .trim(),
      );
    for (const [ordinal, criterion] of clauses.entries()) {
      const id = createHash("sha256")
        .update(JSON.stringify([index, ordinal, criterion]))
        .digest("hex")
        .slice(0, 16);
      const exception = unknownPricePermission(criterion);
      if (exception !== undefined && permission) delete permission.exception;
      items.push({
        id,
        instruction: index,
        criterion,
        evidence: needsSources(criterion)
          ? "A captured public source for each factual claim"
          : /\b(?:PDF|TXT|DOCX|XLSX|CSV|workbook|spreadsheet|download|file)\b/i.test(
                criterion,
              )
            ? "Checked contents of the requested files"
            : "Independent review of the result",
        dependsOn:
          items.length &&
          /\b(?:recommend\w*|brief|summary|total|report)\b/i.test(criterion)
            ? items.slice(-8).map((r) => r.id)
            : [],
        ...(exception ? { exception } : {}),
      });
      if (exception) permission = items.at(-1);
    }
  });
  return items;
}

export const instructionsFor = (run: Pick<RunRow, "input" | "work">) => [
  run.input.text,
  ...run.work.amendments,
];
export const requestFor = (run: Pick<RunRow, "input" | "work">) =>
  instructionsFor(run).join("\n\nOwner amendment\n");
export function webAllowed(request: string) {
  return !/\b(?:offline(?: only)?|(?:no|without) (?:the )?(?:web|internet|browsing|external (?:sources|research))|(?:do not|don['’]t|never) (?:browse|search|visit|go online|(?:use|access|consult|check) (?:the )?(?:web|internet|external sources|online sources))|(?:only (?:use|consult)|(?:use|consult) only) (?:my |the )?(?:attached|provided|uploaded)|(?:attached|provided|uploaded) (?:files?|documents?) only)\b/i.test(
    request,
  );
}

export function needsSources(request: string) {
  if (
    !webAllowed(request) ||
    /\bfrom (?:my |the )?(?:attached|provided|uploaded) (?:files?|documents?)\b/i.test(
      request,
    )
  )
    return false;
  // A local source file or source code is an input, not a request to browse.
  const wording = request.replace(
    /\bsource[- ](?:code|scripts?|files?|rows?|tables?|workbooks?|spreadsheets?|data|csv|xlsx)\b/gi,
    "",
  );
  return /\b(?:research|look (?:it |them )?up|cite|sources?|on (?:the )?web|websites?|latest|current prices?|pricing pages?|check (?:their|the|each|all) (?:monthly )?prices?)\b|https?:\/\//i.test(
    wording,
  );
}
function taskRequirements(run: Pick<RunRow, "input" | "work">) {
  const required = compileGoal(instructionsFor(run));
  if (run.input.calendar) {
    for (const item of required) item.evidence = "The selected primary calendar, a private draft or a verified event for the exact approved invitation";
  }
  if (run.input.focusContractId)
    for (const item of required) {
      item.evidence =
        "The selected contract and its current records, with receipts for changes and verified quotations";
    }
  return required;
}

export function coversRequest(
  run: Pick<RunRow, "input" | "work">,
  work: RunWork = run.work,
) {
  const required = taskRequirements(run);
  return (
    required.length > 0 &&
    required.length === work.requirements.length &&
    required.every((item, i) => {
      const actual = work.requirements[i]!;
      return (
        item.id === actual.id &&
        item.criterion === actual.criterion &&
        item.instruction === actual.instruction &&
        item.evidence === actual.evidence &&
        item.exception === actual.exception &&
        item.dependsOn.join(",") === actual.dependsOn.join(",")
      );
    })
  );
}

/**
 * The plan step: the requirement list, a seeded checklist, the request's interpretation and
 * policy version (set together by withCoverage), and app assumptions for silent checker
 * defaults ahead of any the worker records. Records, invalidations, ideas and the working
 * summary carried by the checkpoint are kept.
 */
export function planTask(run: RunRow): RunWork {
  const requirements = taskRequirements(run);
  const work = withCoverage(run, {
    ...run.work,
    next: "decide",
    requirements,
    checks: [],
    plan: requirements.slice(0, 12).map((r, i) => ({
      text: clip(r.criterion, 200),
      status: i === 0 ? "in_progress" : "pending",
    })),
  });
  const assumptions = appAssumptions(
    work.coverage ?? [],
    run.input.calendar ? null : parseComparisonRequest(requestFor(run)),
  );
  return {
    ...work,
    assumptions: [...new Set([...assumptions, ...run.work.assumptions])],
  };
}
