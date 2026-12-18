import type { AgentProfile } from "./case-schema";
import type { LoadedAgentCase } from "./dataset";
import type { AgentRun } from "./harness";
import { stringLeaves } from "./model-replay";
import type { AgentMetrics } from "./score";
import type { MemoryPeakDelta, TokenUsage } from "./usage";

/**
 * What a run cost and how it got there: model calls, provider retries, tool selection and use,
 * reads, files and approvals, next to its outcome. `pinnedTrace` keeps the deterministic part,
 * which `baselines/<profile>.json` records for every case, so a change to tool selection or the
 * loop shows up as a reviewed diff. Wall time and request size depend on the machine and on
 * prompt wording, so they are reported (`volatile`) but never pinned.
 */

export type AgentTrace = {
  case: string;
  profile: AgentProfile;
  userTurns: number;
  /** Requests to POST /api/chat: turns and approval answers, without resent answers. */
  requests: number;
  resentAnswers: number;
  modelCalls: number;
  /** Normalized token proxies across completed model calls (total and per call). */
  tokens: {
    input: number;
    output: number;
    perCall: TokenUsage[];
  };
  /** Model requests the simulated provider refused, and calls served by the fallback. */
  providerFailures: number;
  fallbackCalls: number;
  /** Answers the route replaced after its quotation check. */
  repairPasses: number;
  /** Tool calls the model made, by tool. */
  toolCalls: Record<string, number>;
  /** Tool results the model saw: successes, errors, and refusals for an exhausted budget. */
  toolResults: { ok: number; error: number; budgetRefused: number };
  /** Calls repeating an earlier call's tool and input exactly. */
  repeatedToolCalls: number;
  /** Tools offered per model call, those offered on every call, and those on only some. */
  offered: { perCall: number[]; always: string[]; sometimes: string[] };
  /** Per call, offered tools the case does not need; null when it names no needed tools. */
  offeredUnneeded: number[] | null;
  pageReads: { ok: number; failed: number };
  searches: number;
  /** Saved files by format. */
  files: Record<string, number>;
  approvals: number;
  writes: number;
  outcome: { requirementsUnmet: number | null; falseSuccess: number | null };
  volatile: {
    elapsedMs: number;
    /** Peak heap and RSS deltas sampled every 20 ms around the case run (floored at 0). */
    memory: MemoryPeakDelta;
    requestCharacters: number;
    toolDefinitionCharacters: number;
    /** Bytes of the saved files; a PDF's creation date changes its length. */
    fileBytes: number;
    /** Generations the route started, and how many asked for tool selection. */
    generations: { started: number; selectionRequested: number };
    providerWarnings: number;
  };
};

type ToolOutput = { name: string | null; text: string };

/** Every tool result the model was shown, by call id, from the Responses API inputs. */
function toolOutputs(run: AgentRun): Map<string, ToolOutput> {
  const outputs = new Map<string, ToolOutput>();
  const names = new Map<string, string>();
  for (const call of run.calls) {
    const input = Array.isArray(call.body?.input) ? call.body.input : [];
    for (const item of input as unknown[]) {
      if (item === null || typeof item !== "object") continue;
      const { type, call_id: id, name, output } = item as Record<string, unknown>;
      if (typeof id !== "string") continue;
      if (type === "function_call" && typeof name === "string")
        names.set(id, name);
      if (type === "function_call_output" && !outputs.has(id))
        outputs.set(id, { name: null, text: stringLeaves(output).join("\n") });
    }
  }
  for (const [id, output] of outputs) output.name = names.get(id) ?? null;
  return outputs;
}

const sortedKeys = (record: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
  );

export function traceAgentRun(
  loaded: LoadedAgentCase,
  run: AgentRun,
  metrics: AgentMetrics,
): AgentTrace {
  const served = run.calls.filter((call) => call.served);
  const toolCalls: Record<string, number> = {};
  const seen = new Set<string>();
  let repeated = 0;
  for (const call of served) {
    for (const toolCall of call.served?.tool_calls ?? []) {
      toolCalls[toolCall.name] = (toolCalls[toolCall.name] ?? 0) + 1;
      const key = `${toolCall.name}:${JSON.stringify(toolCall.input)}`;
      if (seen.has(key)) repeated += 1;
      seen.add(key);
    }
  }
  const results = { ok: 0, error: 0, budgetRefused: 0 };
  for (const output of toolOutputs(run).values()) {
    let failed = false;
    try {
      const parsed: unknown = JSON.parse(output.text);
      failed =
        parsed !== null && typeof parsed === "object" && "error" in parsed;
    } catch {
      failed = /^\s*\{\s*"error"/.test(output.text);
    }
    if (/budget (?:for this reply )?(?:is )?exhausted/i.test(output.text))
      results.budgetRefused += 1;
    if (failed) results.error += 1;
    else results.ok += 1;
  }
  const offeredSets = served.map((call) => new Set(call.tools));
  const union = [...new Set(served.flatMap((call) => call.tools))].sort();
  const always = union.filter((name) => offeredSets.every((set) => set.has(name)));
  const needed = loaded.spec.expected.tools
    ? new Set(loaded.spec.expected.tools.needed)
    : null;
  const files = run.files;
  const has = (key: string) => Object.hasOwn(metrics, key);
  const perCall = run.calls.flatMap((call) =>
    call.tokens ? [{ input: call.tokens.input, output: call.tokens.output }] : [],
  );
  const tokens = {
    input: perCall.reduce((total, item) => total + item.input, 0),
    output: perCall.reduce((total, item) => total + item.output, 0),
    perCall,
  };
  return {
    case: loaded.spec.id,
    profile: run.profile,
    userTurns: loaded.spec.turns.length,
    requests: run.exchanges.length,
    resentAnswers: run.resent.length,
    modelCalls: run.calls.length,
    tokens,
    providerFailures: run.calls.filter((call) => call.served?.fail).length,
    fallbackCalls: run.calls.filter((call) => call.endpoint === "fallback")
      .length,
    repairPasses: run.exchanges.reduce(
      (total, exchange) =>
        total +
        exchange.events.filter((event) => event.type === "revision").length,
      0,
    ),
    toolCalls: sortedKeys(toolCalls),
    toolResults: results,
    repeatedToolCalls: repeated,
    offered: {
      perCall: served.map((call) => call.tools.length),
      always,
      sometimes: union.filter((name) => !always.includes(name)),
    },
    offeredUnneeded: needed
      ? served.map((call) => call.tools.filter((name) => !needed.has(name)).length)
      : null,
    pageReads: {
      ok: run.reads.filter((read) => read.status === 200).length,
      failed: run.reads.filter((read) => read.status !== 200).length,
    },
    searches: run.searches.length,
    files: sortedKeys(
      files.reduce<Record<string, number>>((counts, file) => {
        counts[file.format] = (counts[file.format] ?? 0) + 1;
        return counts;
      }, {}),
    ),
    approvals: run.answers.length,
    writes: run.writes.length,
    outcome: {
      requirementsUnmet: has("requirements.unmet")
        ? metrics["requirements.unmet"]!
        : null,
      falseSuccess: has("outcome.false_success")
        ? metrics["outcome.false_success"]!
        : null,
    },
    volatile: {
      elapsedMs: Math.round(
        run.exchanges.reduce((total, exchange) => total + exchange.elapsedMs, 0),
      ),
      memory: run.memory,
      requestCharacters: run.calls.reduce(
        (total, call) => total + call.requestCharacters,
        0,
      ),
      toolDefinitionCharacters: run.calls.reduce(
        (total, call) => total + call.toolDefinitionCharacters,
        0,
      ),
      fileBytes: files.reduce((total, file) => total + file.byteLength, 0),
      generations: run.generations,
      providerWarnings: run.warnings.filter((line) =>
        line.includes("Chat provider step failed"),
      ).length,
    },
  };
}

/** The deterministic part of a trace, as the baseline file records it. */
export function pinnedTrace(trace: AgentTrace): Omit<AgentTrace, "volatile" | "case" | "profile"> {
  const { volatile: _volatile, case: _case, profile: _profile, ...pinned } =
    trace;
  return pinned;
}
