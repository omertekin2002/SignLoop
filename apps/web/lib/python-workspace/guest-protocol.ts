import { z } from "zod";

// What the host and the machine's root programs say to each other. Another module of this name is
// written with the image; the two must stay the same. Every field is checked here again, because
// `reported` was written by code the model wrote.

export const GUEST = {
  init: "/opt/sl/bin/sl-init",
  cell: "/opt/sl/bin/sl-cell",
  interrupt: "/opt/sl/bin/sl-interrupt",
  stage: "/opt/sl/bin/sl-stage",
  inbox: "/sl/inbox",
  receipts: "/sl/ctl/receipts",
  outbox: "/sl/outbox",
} as const;

/** Combined limits of one receipt. The guest applies them first. */
export const GUEST_CAPS = {
  receiptBytes: 4 * 1024 * 1024,
  /** stdout and stderr in the receipt, each. */
  streamBytes: 64 * 1024,
  valueBytes: 4 * 1024,
  errorBytes: 16 * 1024,
  images: 8,
  tables: 4,
  tableRows: 50,
  tableColumns: 30,
  tableCellCharacters: 200,
  files: 5_000,
  pathBytes: 1_024,
} as const;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const path = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value) <= GUEST_CAPS.pathBytes);
const bounded = (bytes: number) =>
  z.string().refine((value) => Buffer.byteLength(value) <= bytes);

export const cellIdSchema = z.string().regex(/^c[1-9]\d{0,8}$/);
export const cellIdOf = (seq: number) => cellIdSchema.parse(`c${seq}`);

const observedFile = z.strictObject({
  path,
  size: count,
  sha256,
  outbox: z.string().regex(/^\/sl\/outbox\/[A-Za-z0-9._-]{1,200}$/),
  change: z.enum(["added", "modified"]),
});
const display = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("image"), path }),
  z.strictObject({
    kind: z.literal("table"),
    path,
    columns: z
      .array(z.string().max(GUEST_CAPS.tableCellCharacters))
      .max(GUEST_CAPS.tableColumns)
      .optional(),
    rows: z
      .array(
        z
          .array(z.string().max(GUEST_CAPS.tableCellCharacters))
          .max(GUEST_CAPS.tableColumns),
      )
      .max(GUEST_CAPS.tableRows)
      .optional(),
    truncated: z.boolean().optional(),
  }),
]);

export const receiptSchema = z.strictObject({
  v: z.literal(1),
  cellId: cellIdSchema,
  epoch: count,
  /** Written by the supervisor, outside the model's reach. */
  observed: z.strictObject({
    startedAt: z.string().max(64),
    finishedAt: z.string().max(64),
    wallMs: count,
    cpuMs: count,
    peakMemoryBytes: count,
    outcome: z.enum(["exited", "timeout", "oom", "killed", "interrupted"]),
    kernelReplaced: z.boolean(),
    files: z.array(observedFile).max(GUEST_CAPS.files),
    removed: z.array(path).max(GUEST_CAPS.files),
    unsynced: z
      .array(z.strictObject({ path, size: count, reason: z.string().max(200) }))
      .max(GUEST_CAPS.files),
  }),
  /** What the interpreter said. The model's code can forge all of it. */
  reported: z.strictObject({
    status: z.enum(["ok", "error"]),
    stdout: bounded(GUEST_CAPS.streamBytes),
    stderr: bounded(GUEST_CAPS.streamBytes),
    value: bounded(GUEST_CAPS.valueBytes).nullable(),
    error: z
      .strictObject({
        name: z.string().max(200),
        message: bounded(GUEST_CAPS.errorBytes),
        traceback: bounded(GUEST_CAPS.errorBytes),
      })
      .nullable(),
    displays: z.array(display).max(GUEST_CAPS.images + GUEST_CAPS.tables),
  }),
});
export type Receipt = z.output<typeof receiptSchema>;

export const initSchema = z.strictObject({
  ok: z.literal(true),
  attestation: z.record(z.string(), z.unknown()),
});
export type Attestation = z.output<typeof initSchema>["attestation"];

export type StageRequest = {
  files: { path: string; staged: string; sha256: string; readOnly: boolean }[];
  remove: string[];
};
export const stageSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    failed: z
      .array(z.strictObject({ path: z.string(), reason: z.string().max(400) }))
      .max(GUEST_CAPS.files),
  }),
]);

const RECEIPT_LINE = /^SL-RECEIPT ([0-9a-f]{64})$/;
/** The digest sl-cell prints last. A line the model's code printed before it does not count. */
export function receiptDigest(stdoutTail: string): string | null {
  const last = stdoutTail.trimEnd().split("\n").at(-1) ?? "";
  return RECEIPT_LINE.exec(last.trim())?.[1] ?? null;
}
