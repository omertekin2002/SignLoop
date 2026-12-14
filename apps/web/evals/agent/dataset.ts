import { readdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { clarifyBeforeSigning } from "@/lib/analysis-clarify";
import { clarifyChecklistKeys } from "@/lib/clarify-keys";
import type { AnalysisResult } from "@/lib/schemas";
import { PerturbationSchema, type Perturbation } from "../case-schema";
import {
  EVALS_DIR,
  evalContractId,
  readFixture,
  type LoadedCase,
} from "../dataset";
import {
  AgentCaseSchema,
  AgentOracleSchema,
  type AgentCase,
  type AgentOracle,
} from "./case-schema";
import { loadFrozenSourceSet, type FrozenSourceSet } from "./sources";

/** Fixed owner of every agent-tier workspace; never a real account id. */
export const EVAL_OWNER_ID = "eval-owner-agent-tier";
/** Another signed-in owner, who must not reach the evaluation owner's files. */
export const EVAL_FOREIGN_OWNER_ID = "eval-foreign-owner-agent-tier";

/** A workspace contract: an analysis-tier case, its stored analysis, and its checklist keys. */
export type WorkspaceContractFixture = {
  case: string;
  id: string;
  title: string;
  text: string;
  analysis: {
    id: string;
    resultJson: Record<string, unknown>;
  };
  /** `finding:<type>` to that finding's checklist key, for findings whose key names one item. */
  items: Map<string, string>;
};

export type LoadedAgentCase = {
  spec: AgentCase;
  threadId: string;
  turnIds: string[];
  contracts: Map<string, WorkspaceContractFixture>;
  focusContractId: string | null;
  /** The frozen pages the reader serves for this case, or null when it reads none. */
  sources: FrozenSourceSet | null;
};

/** Deterministic ids, derived like the analysis tier's contract ids. */
export const agentId = (...parts: string[]) =>
  evalContractId(["agent", ...parts].join(":"));

const AGENT_DIR = "agent";

function jsonFiles(directory: string): string[] {
  return readdirSync(path.join(EVALS_DIR, AGENT_DIR, directory))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => `${AGENT_DIR}/${directory}/${name}`);
}

function parseFixture<T>(schema: z.ZodType<T>, relativePath: string): T {
  const parsed = schema.safeParse(JSON.parse(readFixture(relativePath)));
  if (!parsed.success) {
    throw new Error(
      `${relativePath} is invalid:\n${z.prettifyError(parsed.error)}`,
    );
  }
  return parsed.data;
}

export function loadAgentCaseSpecs(): AgentCase[] {
  return jsonFiles("cases").map((file) => {
    const spec = parseFixture(AgentCaseSchema, file);
    if (file !== `${AGENT_DIR}/cases/${spec.id}.json`) {
      throw new Error(`${file} must be named after its id "${spec.id}"`);
    }
    return spec;
  });
}

export function loadAgentOracles(): AgentOracle[] {
  return jsonFiles("oracle").map((file) => {
    const oracle = parseFixture(AgentOracleSchema, file);
    if (file !== `${AGENT_DIR}/oracle/${oracle.case}.json`) {
      throw new Error(`${file} must be named after its case "${oracle.case}"`);
    }
    return oracle;
  });
}

export function loadAgentPerturbations(): Perturbation[] {
  return jsonFiles("oracle/perturbations").map((file) => {
    const perturbation = parseFixture(PerturbationSchema, file);
    if (file !== `${AGENT_DIR}/oracle/perturbations/${perturbation.id}.json`) {
      throw new Error(
        `${file} must be named after its id "${perturbation.id}"`,
      );
    }
    return perturbation;
  });
}

/** Finding item refs to keys, from the checklist the contract page builds for this analysis. */
export function checklistItems(
  contractId: string,
  stored: Record<string, unknown>,
): Map<string, string> {
  const resultJson = stored as Partial<AnalysisResult>;
  const checklist = clarifyBeforeSigning({ contractId, resultJson });
  const keys = clarifyChecklistKeys(checklist, { contractId, resultJson });
  const items = new Map<string, string>();
  const repeated = new Set<string>();
  checklist.findings.forEach((finding, index) => {
    const ref = `finding:${finding.type}`;
    const key = keys.findings[index];
    if (!key || key.ambiguous || items.has(ref)) repeated.add(ref);
    else items.set(ref, key.key);
  });
  for (const ref of repeated) items.delete(ref);
  return items;
}

/**
 * Build one case's workspace from the analysis tier: each contract's text, and the analysis its
 * oracle stores through the production pipeline (`stored`, from `runReplay`).
 */
export function buildAgentCase(
  spec: AgentCase,
  analysisCases: ReadonlyMap<string, LoadedCase>,
  storedAnalyses: ReadonlyMap<string, Record<string, unknown>>,
): LoadedAgentCase {
  const problems: string[] = [];
  const contracts = new Map<string, WorkspaceContractFixture>();
  for (const contract of spec.contracts) {
    const loaded = analysisCases.get(contract.case);
    const stored = storedAnalyses.get(contract.case);
    if (!loaded || !stored) {
      problems.push(
        `contract ${contract.case} is not an analysis-tier case with an oracle`,
      );
      continue;
    }
    if (contracts.has(contract.case)) {
      problems.push(`contract ${contract.case} is listed twice`);
      continue;
    }
    contracts.set(contract.case, {
      case: contract.case,
      id: loaded.contractId,
      title: contract.title,
      text: loaded.text,
      analysis: { id: agentId("analysis", contract.case), resultJson: stored },
      items: checklistItems(loaded.contractId, stored),
    });
  }
  const knownItem = (
    caseId: string,
    item: string | undefined,
    where: string,
  ) => {
    const contract = contracts.get(caseId);
    if (!contract) {
      problems.push(`${where} names ${caseId}, which is not in the workspace`);
    } else if (item !== undefined && !contract.items.has(item)) {
      problems.push(
        `${where} names ${item}, which is no unique checklist item of ${caseId}`,
      );
    }
  };
  if (spec.focus !== undefined) knownItem(spec.focus, undefined, "focus");
  let sources: FrozenSourceSet | null = null;
  if (spec.sources !== undefined) {
    try {
      sources = loadFrozenSourceSet(spec.sources);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  const deliverables = spec.expected.deliverables;
  if (deliverables) {
    if (!spec.sources) problems.push("deliverables need a frozen source set");
    for (const vendor of deliverables.vendors) {
      if (sources && !sources.pages.some((page) => page.id === vendor)) {
        problems.push(`deliverables name ${vendor}, which ${spec.sources} lacks`);
      }
    }
    if (new Set(deliverables.vendors).size !== deliverables.vendors.length) {
      problems.push("deliverables name a vendor twice");
    }
  }
  spec.expected.writes.forEach((write, index) =>
    knownItem(write.contract, write.item, `expected.writes[${index}]`),
  );
  spec.expected.decisions.forEach((decision, index) =>
    knownItem(decision.contract, decision.item, `expected.decisions[${index}]`),
  );
  if (problems.length) {
    throw new Error(
      `Agent case ${spec.id} is invalid:\n- ${problems.join("\n- ")}`,
    );
  }
  return {
    spec,
    threadId: agentId(spec.id, "thread"),
    turnIds: spec.turns.map((_turn, index) =>
      agentId(spec.id, "turn", String(index + 1)),
    ),
    contracts,
    focusContractId: spec.focus ? contracts.get(spec.focus)!.id : null,
    sources,
  };
}

const PLACEHOLDER = /^\{\{(contract|analysis|item):([a-z0-9-]+)(?::(.+))?\}\}$/;

/**
 * Replace every string that is exactly a placeholder with the workspace value it names. An
 * unknown contract or item is a fixture error, so a script never silently sends a stale id.
 */
export function resolvePlaceholders<T>(value: T, loaded: LoadedAgentCase): T {
  const resolve = (item: unknown): unknown => {
    if (typeof item === "string") {
      const match = PLACEHOLDER.exec(item);
      if (!match) {
        if (item.includes("{{"))
          throw new Error(`Malformed placeholder: ${item}`);
        return item;
      }
      const [, kind, caseId, ref] = match;
      const contract = loaded.contracts.get(caseId!);
      if (!contract)
        throw new Error(`${item} names a contract outside the workspace`);
      if (kind === "contract" && ref === undefined) return contract.id;
      if (kind === "analysis" && ref === undefined) return contract.analysis.id;
      if (kind === "item" && ref !== undefined) {
        const key = contract.items.get(ref);
        if (!key) throw new Error(`${item} names no unique checklist item`);
        return key;
      }
      throw new Error(`Malformed placeholder: ${item}`);
    }
    if (Array.isArray(item)) return item.map(resolve);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [key, resolve(entry)]),
      );
    }
    return item;
  };
  return resolve(value) as T;
}
