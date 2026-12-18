/**
 * Privacy inspection of operator surfaces (WP6 §5 PI). Pure. Violations name a path and a kind,
 * never the value, and needle scans return counts only, so nothing private reaches a report.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Opaque Workflow identifiers (runs, steps, hooks, waits, events, streams). */
const WORKFLOW_ID = /^(?:wrun|step|hook|wait|evnt|strm)_[0-9A-Za-z]{8,64}$/;
const HOOK_TOKEN =
  /^signloop-chat-task:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** `TaskStep.state`, the hook payload (`TASK_WAKE`) and `chatTask`'s `ended` values. */
export const WORKFLOW_WORDS = new Set([
  "done",
  "advance",
  "sleep",
  "failed",
  "handoff",
  "released",
  "wake",
]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RETENTION = "$retention";
const DATA_EXPIRED = "<data expired>";

/** The start hook's token: `signloop-chat-task:v1:<run id>:<dispatch key>` (`workflows/chat-task.ts`). */
export function hookTokenOk(token: string): boolean {
  return HOOK_TOKEN.test(token);
}

function stringLeafOk(value: string) {
  return (
    UUID.test(value) ||
    WORKFLOW_ID.test(value) ||
    WORKFLOW_WORDS.has(value) ||
    hookTokenOk(value) ||
    INSTANT.test(value)
  );
}

const retentionZero = (value: unknown) => value === 0 || value === "0";

/**
 * Every leaf of a decrypted Workflow payload must be opaque: a UUID, a Workflow ID, a number, a
 * boolean, null, a scheduler word (`done advance sleep failed handoff released wake`), a hook
 * token or a timestamp. Keys must be plain identifiers; `delayMs` must be a non-negative
 * number; the only `$` key allowed is `$retention: 0`. A payload already deleted reads
 * `<data expired>` and passes. Returns the violations as `path: kind`.
 */
export function validateWorkflowPayload(json: unknown): string[] {
  let value = json;
  if (typeof json === "string") {
    if (json === DATA_EXPIRED) return [];
    try {
      value = JSON.parse(json);
    } catch {
      return stringLeafOk(json) ? [] : ["$: unexpected string"];
    }
  }
  const violations: string[] = [];
  const visit = (node: unknown, path: string, key: string | null) => {
    if (node === null || typeof node === "boolean") return;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) violations.push(`${path}: non-finite number`);
      else if (key === "delayMs" && node < 0) violations.push(`${path}: negative delay`);
      return;
    }
    if (key === "delayMs") {
      violations.push(`${path}: delayMs is not a number`);
      return;
    }
    if (typeof node === "string") {
      if (node !== DATA_EXPIRED && !stringLeafOk(node)) violations.push(`${path}: unexpected string`);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => visit(item, `${path}[${index}]`, null));
      return;
    }
    if (typeof node === "object") {
      let index = 0;
      for (const [name, child] of Object.entries(node as Record<string, unknown>)) {
        index++;
        if (name === RETENTION) {
          if (!retentionZero(child)) violations.push(`${path}.${RETENTION}: retention is not 0`);
          continue;
        }
        if (!IDENTIFIER.test(name)) {
          violations.push(`${path}[key#${index}]: unexpected key`);
          continue;
        }
        visit(child, `${path}.${name}`, name);
      }
      return;
    }
    violations.push(`${path}: unexpected ${typeof node}`);
  };
  visit(value, "$", null);
  return violations;
}

/** Run attributes (`vercel workflow inspect attributes`): exactly `$retention: 0` (U7.3). */
export function validateWorkflowAttributes(attributes: unknown): string[] {
  if (attributes === null || typeof attributes !== "object" || Array.isArray(attributes))
    return ["attributes: not an object"];
  const entries = Object.entries(attributes as Record<string, unknown>);
  const violations: string[] = [];
  if (!entries.some(([name]) => name === RETENTION)) violations.push(`${RETENTION}: missing`);
  entries.forEach(([name, value], index) => {
    if (name !== RETENTION) violations.push(`attribute#${index + 1}: only ${RETENTION} is allowed`);
    else if (!retentionZero(value)) violations.push(`${RETENTION}: not 0`);
  });
  return violations;
}

/** After a run ends, its payloads read `<data expired>` (retention 0). */
export function payloadExpired(json: unknown): boolean {
  return json === DATA_EXPIRED;
}

const MIN_NEEDLE = 8;

function decodePercentRuns(text: string) {
  let decoded = text;
  for (let pass = 0; pass < 3; pass++) {
    const next = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

/**
 * Counts occurrences of each needle (canaries, trial owners' application IDs, e-mail addresses,
 * WorkOS user IDs), case-insensitively, also through percent-encoding as in request paths and
 * Blob keys. Returns counts by needle index only.
 */
export function scan(text: string, needles: readonly string[]): { hits: number; byNeedle: number[] } {
  if (needles.some((n) => n.length < MIN_NEEDLE))
    throw new RangeError(`Needles are at least ${MIN_NEEDLE} characters, or every scan would hit`);
  const haystack = decodePercentRuns(text).toLowerCase();
  const byNeedle = needles.map((needle) => {
    const target = needle.toLowerCase();
    let hits = 0;
    for (let at = haystack.indexOf(target); at >= 0; at = haystack.indexOf(target, at + target.length)) hits++;
    return hits;
  });
  return { hits: byNeedle.reduce((a, b) => a + b, 0), byNeedle };
}
