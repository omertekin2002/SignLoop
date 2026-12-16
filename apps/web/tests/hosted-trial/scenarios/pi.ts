/**
 * PI, privacy inspection (WP6 §5 PI; continuous). For every active trial run: Workflow steps and
 * events decrypted, hooks and attributes, validated leaf by leaf (`validateWorkflowPayload`, only
 * `$retention: 0`, hook tokens of the task's form); after a run ends its payloads read
 * `<data expired>`. Logs (runtime and requests) and Blob keys are scanned for the needles. Raw
 * dumps are deleted after each scan; privacy.json keeps counts per surface only. `--local`
 * counts needle hits in the laptop proxy's logs (counts only).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  hookTokenOk,
  payloadExpired,
  scan,
  validateWorkflowAttributes,
  validateWorkflowPayload,
} from "@/evals/hosted/privacy-scan";
import { DRIVER_MESSAGES, readJson, writeJson } from "../config";
import { activeRunWarning, optionNumber, type Options, type TrialContext } from "../context";
import { needles } from "../owners";
import { sleep } from "../task";
import { logs, workflowJson } from "../vercel";

const SURFACES = ["workflowData", "workflowMetadata", "hooks", "attributes", "logs", "requests", "blobKeys", "proxyLogs"] as const;
type Surface = (typeof SURFACES)[number];

const Privacy = z.object({
  schema: z.literal(1),
  surfaces: z.record(z.enum(SURFACES), z.object({ inspected: z.number().int(), hits: z.number().int(), violations: z.number().int() })),
  /** Violations as `surface path: kind` (never a value). */
  violations: z.array(z.string()),
  /** Runs whose payloads were read only after they ended: recorded "not inspected", never "clean". */
  notInspected: z.array(z.string()),
  inspectedRuns: z.array(z.string()),
  expiredChecked: z.array(z.string()),
  lastLogScan: z.record(z.string(), z.string()),
});
type Privacy = z.infer<typeof Privacy>;

function load(ctx: TrialContext): Privacy {
  if (existsSync(ctx.paths.privacy)) return Privacy.parse(readJson(ctx.paths.privacy));
  return {
    schema: 1,
    surfaces: Object.fromEntries(SURFACES.map((s) => [s, { inspected: 0, hits: 0, violations: 0 }])) as Privacy["surfaces"],
    violations: [],
    notInspected: [],
    inspectedRuns: [],
    expiredChecked: [],
    lastLogScan: {},
  };
}

const PAYLOAD_KEYS = new Set(["input", "output", "data", "payload", "result", "error", "value", "eventData"]);

/** Applies the validator to every payload-like field of a listing, whatever its nesting (run views). */
function payloadViolations(listing: unknown, path: string): { violations: string[]; payloads: unknown[] } {
  const violations: string[] = [];
  const payloads: unknown[] = [];
  const visit = (node: unknown, at: string, depth: number) => {
    if (depth > 8 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((item, i) => visit(item, `${at}[${i}]`, depth + 1));
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (PAYLOAD_KEYS.has(key) && value !== undefined) {
        payloads.push(value);
        violations.push(...validateWorkflowPayload(value).map((v) => `${path}${at}.${key}${v.slice(1)}`));
      } else visit(value, `${at}.${key}`, depth + 1);
    }
  };
  visit(listing, "", 0);
  return { violations, payloads };
}

/** A step's payload fields (`@workflow/cli` 5.4.4 STEP_IO_PROPS, plus its error). */
const STEP_PAYLOAD_FIELDS = ["input", "output", "error"] as const;
/** The payload fields of an event's `eventData`, by event type (`@workflow/world` 5.4.5
 * `EVENT_DATA_REF_FIELDS_BY_EVENT_TYPE`); its other fields are metadata (needle-scanned only). */
const EVENT_PAYLOAD_FIELDS: Readonly<Record<string, readonly string[]>> = {
  run_created: ["input"],
  run_started: ["input"],
  run_completed: ["output"],
  run_failed: ["error"],
  step_created: ["input"],
  step_started: ["input"],
  step_completed: ["result"],
  step_failed: ["error"],
  step_retrying: ["error"],
  hook_created: ["metadata"],
  hook_received: ["payload"],
};

/**
 * The Workflow CLI's list views (5.4.4) read analytics or storage without payloads, dropping
 * input, output and eventData, unless `--withData` asks for them (deprecated for list views, but
 * it still reads storage with every payload). PI asks for them.
 */
export function workflowListArgs(kind: "steps" | "events", workflowId: string): string[] {
  return ["inspect", kind, "--runId", workflowId, "--all", "--withData", "--decrypt"];
}

export type ListingScan = {
  items: number;
  payloads: unknown[];
  violations: string[];
  /** False when the listing had items but none carried its payload fields: never read as clean. */
  inspected: boolean;
};

const listItems = (listing: unknown): unknown[] =>
  Array.isArray(listing) ? listing : Array.isArray((listing as { data?: unknown } | null)?.data) ? (listing as { data: unknown[] }).data : [];

/** Validates the payload fields of a steps or events listing, failing closed (see `inspected`). */
export function scanListing(kind: "steps" | "events", listing: unknown): ListingScan {
  const items = listItems(listing);
  const payloads: unknown[] = [];
  const violations: string[] = [];
  let expected = 0;
  let carried = 0;
  items.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object") return;
    const item = raw as Record<string, unknown>;
    const fields: [string, Record<string, unknown>][] = [];
    if (kind === "steps") {
      expected++;
      for (const field of STEP_PAYLOAD_FIELDS) fields.push([field, item]);
    } else {
      const names = EVENT_PAYLOAD_FIELDS[String(item.eventType ?? "")] ?? [];
      if (names.length) expected++;
      const data = item.eventData;
      if (data && typeof data === "object") for (const field of names) fields.push([field, data as Record<string, unknown>]);
    }
    let found = false;
    for (const [field, holder] of fields) {
      if (!(field in holder) || holder[field] === undefined) continue;
      found = true;
      payloads.push(holder[field]);
      violations.push(...validateWorkflowPayload(holder[field]).map((v) => `${kind}[${index}].${field}${v.slice(1)}`));
    }
    if (found) carried++;
  });
  return { items: items.length, payloads, violations, inspected: expected === 0 || carried > 0 };
}

export type WorkflowFetch = (args: string[]) => Promise<unknown>;

/**
 * One Workflow run's steps and events with their payloads, through `fetch` (the Workflow CLI, or
 * the dry run's stand-in). A listing the CLI could not give, or one without payload fields, is
 * "not inspected"; the raw text is returned for the needle scan and never written anywhere.
 */
export async function inspectWorkflowData(
  fetch: WorkflowFetch,
  workflowId: string,
): Promise<{ texts: string[]; violations: string[]; notInspected: ("steps" | "events")[] }> {
  const texts: string[] = [];
  const violations: string[] = [];
  const notInspected: ("steps" | "events")[] = [];
  for (const kind of ["steps", "events"] as const) {
    const listing = await fetch(workflowListArgs(kind, workflowId)).catch(() => null);
    if (listing === null) {
      notInspected.push(kind);
      continue;
    }
    const scanned = scanListing(kind, listing);
    if (!scanned.inspected) notInspected.push(kind);
    violations.push(...scanned.violations);
    texts.push(JSON.stringify(listing));
  }
  return { texts, violations, notInspected };
}

function hookViolations(listing: unknown): string[] {
  const out: string[] = [];
  const visit = (node: unknown, depth: number) => {
    if (depth > 8 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((item) => visit(item, depth + 1));
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "token" && typeof value === "string" && !hookTokenOk(value)) out.push("hooks: token of another form");
      else visit(value, depth + 1);
    }
  };
  visit(listing, 0);
  return out;
}

function count(privacy: Privacy, surface: Surface, text: string, found: readonly string[], list: readonly string[]) {
  const hits = scan(text, list).hits;
  privacy.surfaces[surface].inspected++;
  privacy.surfaces[surface].hits += hits;
  privacy.surfaces[surface].violations += found.length;
  privacy.violations.push(...found.map((v) => `${surface} ${v}`).slice(0, 50));
}

/** One pass over the active runs' Workflow data, the recent logs and the Blob keys. */
export async function inspectOnce(ctx: TrialContext) {
  const privacy = load(ctx);
  const list = needles(ctx.state);
  const db = await ctx.db();
  const active = await db.activeTrialRuns();
  for (const run of active) {
    if (!run.workflowId) continue;
    const warning = activeRunWarning(run.id, !privacy.inspectedRuns.includes(run.id));
    if (warning) ctx.say(warning);
    if (!privacy.inspectedRuns.includes(run.id)) privacy.inspectedRuns.push(run.id);
    const id = run.workflowId;
    // Decrypted payloads are scanned in memory and never written to disk.
    const data = await inspectWorkflowData((args) => workflowJson(args, ctx.plan.project), id);
    count(privacy, "workflowData", data.texts.join("\n"), data.violations, list);
    for (const kind of data.notInspected) {
      ctx.say(DRIVER_MESSAGES.notInspected(run.id, `Workflow ${kind}`));
      privacy.notInspected.push(`${run.id}:${kind}`);
    }
    const runs = await workflowJson(["inspect", "runs", id], ctx.plan.project).catch(() => null);
    if (runs) count(privacy, "workflowMetadata", JSON.stringify(runs), payloadViolations(runs, "run").violations, list);
    const hooks = await workflowJson(["inspect", "hooks", "--runId", id, "--withData"], ctx.plan.project).catch(() => null);
    if (hooks) count(privacy, "hooks", JSON.stringify(hooks), hookViolations(hooks), list);
    // Hooks listed without their tokens prove nothing about the tokens' form.
    const hookItems = hooks === null ? [] : listItems(hooks);
    if (hooks === null || (hookItems.length && !hookItems.some((h) => h !== null && typeof h === "object" && "token" in h))) {
      ctx.say(DRIVER_MESSAGES.notInspected(run.id, "Workflow hooks"));
      privacy.notInspected.push(`${run.id}:hooks`);
    }
    const attributes = (await workflowJson(["inspect", "attributes", id], ctx.plan.project).catch(() => null)) as
      | { attributes?: unknown }
      | null;
    if (attributes)
      count(privacy, "attributes", JSON.stringify(attributes), validateWorkflowAttributes(attributes.attributes ?? attributes), list);
  }
  // Ended runs: their payloads must read "<data expired>".
  for (const record of ctx.records()) {
    if (privacy.expiredChecked.includes(record.runId) || record.status === null) continue;
    if (!privacy.inspectedRuns.includes(record.runId)) privacy.notInspected.push(record.runId);
    const ids = await db.run(record.runId).then((row) => (row?.workflowId ? [row.workflowId] : []));
    for (const id of ids) {
      const listing = await workflowJson(workflowListArgs("steps", id), ctx.plan.project).catch(() => null);
      const scanned = listing === null ? null : scanListing("steps", listing);
      // A listing without payloads proves nothing about retention: not inspected, never "expired".
      if (!scanned?.inspected) {
        ctx.say(DRIVER_MESSAGES.notInspected(record.runId, "expired Workflow steps"));
        privacy.notInspected.push(`${record.runId}:expired`);
        continue;
      }
      if (scanned.payloads.some((p) => !payloadExpired(p) && p !== null)) privacy.violations.push(`workflowData ${record.runId}: payload not expired`);
    }
    privacy.expiredChecked.push(record.runId);
  }
  // Logs since the last scan (runtime logs are kept for an hour on Hobby).
  for (const [profile, deployment] of Object.entries(ctx.plan.deployments)) {
    if (!deployment) continue;
    const since = privacy.lastLogScan[deployment.id] ?? new Date(Date.now() - 60 * 60_000).toISOString();
    const now = new Date().toISOString();
    for (const requests of [false, true]) {
      // Raw log text stays in memory for the scan only.
      const text = await logs(deployment.id, since, requests).catch(() => null);
      if (text === null) continue;
      count(privacy, requests ? "requests" : "logs", text, [], list);
    }
    ctx.log("pi.logs", { profile, since });
    privacy.lastLogScan[deployment.id] = now;
  }
  const keys = (await ctx.blob().listAll()).map((b) => b.pathname).join("\n");
  count(privacy, "blobKeys", keys, [], list);
  writeJson(ctx.paths.privacy, Privacy.parse(privacy));
  ctx.log("pi", { active: active.length, violations: privacy.violations.length });
  return privacy;
}

/** After the trial: needle hits in the laptop proxy's logs, counts only (§12.2's finding). */
function proxyLogs(ctx: TrialContext) {
  const privacy = load(ctx);
  const dir = join(homedir(), ".cli-proxy-api", "logs");
  const list = needles(ctx.state);
  let files = 0;
  let hits = 0;
  if (existsSync(dir))
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!statSync(path).isFile()) continue;
      files++;
      hits += scan(readFileSync(path, "utf8"), list).hits;
    }
  privacy.surfaces.proxyLogs = { inspected: files, hits, violations: 0 };
  writeJson(ctx.paths.privacy, Privacy.parse(privacy));
  ctx.say(`Proxy logs: ${files} files, ${hits} needle hits (counts only).`);
}

export async function run(ctx: TrialContext, options: Options) {
  if (options.local) return proxyLogs(ctx);
  if (!options.watch) {
    const privacy = await inspectOnce(ctx);
    ctx.say(`PI: ${privacy.violations.length} violations; hits ${SURFACES.map((s) => `${s}=${privacy.surfaces[s].hits}`).join(" ")}.`);
    return;
  }
  const everyMs = optionNumber(options, "minutes", 10) * 60_000;
  for (;;) {
    const privacy = await inspectOnce(ctx);
    if (privacy.violations.length) ctx.say(`PI: ${privacy.violations.length} violations recorded.`);
    await sleep(everyMs);
  }
}
