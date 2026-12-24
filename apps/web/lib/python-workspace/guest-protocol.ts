import { z } from "zod";

// What the server and the workspace's root scripts say to each other. The scripts are in
// sandbox-image/jail and are baked into the image. Every command runs as root through the pinned
// session, with `sudo: true, env: {}, cwd: "/"`. Server only: no browser code needs any of this.

export const GUEST_COMMANDS = {
  /** No arguments. Mounts, cgroup, attestation, then Python. Prints one `InitLine`. */
  init: "/opt/sl/bin/sl-init",
  /** `<cellId> <wallMs>`. Relays output, then prints `SL-RECEIPT <sha256>` as its last line. */
  cell: "/opt/sl/bin/sl-cell",
  /** `<cellId> <epoch>`. Prints one `InterruptLine`. */
  interrupt: "/opt/sl/bin/sl-interrupt",
  /** No arguments. Reads `STAGE_PATH` and prints one `StageLine`. */
  stage: "/opt/sl/bin/sl-stage",
} as const;

/** Files the server writes here belong to the SDK's own user, which the jail cannot see. */
export const INBOX = "/sl/inbox";
export const STAGE_PATH = `${INBOX}/stage.json`;
export const cellSourcePath = (cellId: string) =>
  `${INBOX}/${cellIdSchema.parse(cellId)}.py`;
export const receiptPath = (cellId: string) =>
  `/sl/ctl/receipts/${cellIdSchema.parse(cellId)}.json`;

/** The supervisor's own limits (sandbox-image/limits.json). A test compares the two. */
export const GUEST_LIMITS = {
  codeBytes: 65_536,
  maxWallMs: 200_000,
  interruptGraceMs: 3_000,
  stdoutBytes: 49_152,
  stderrBytes: 16_384,
  fileBytes: 67_108_864,
  cellFiles: 64,
  removed: 500,
  unsynced: 64,
  images: 8,
  tables: 4,
  valueBytes: 4_096,
  stagedFiles: 2_000,
} as const;
/** Larger than any receipt the supervisor writes: JSON may spell one character in six bytes. */
export const RECEIPT_MAX_BYTES = 4 * 1024 * 1024;

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const utf8 = (limit: number) =>
  z.string().refine((s) => Buffer.byteLength(s, "utf8") <= limit, "Too long");

/** The rules of migration 045's chat_workspace_path_ok. */
export const workspacePathOk = (path: string) =>
  !/\p{Surrogate}/u.test(path) &&
  Buffer.byteLength(path, "utf8") <= 1024 &&
  // eslint-disable-next-line no-control-regex -- control characters are what it refuses
  !/[\x00-\x1f\x7f\\]/.test(path) &&
  path.normalize("NFC") === path &&
  path
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        Buffer.byteLength(part, "utf8") <= 255,
    );
const workspacePath = z.string().refine(workspacePathOk, "Invalid path");

export const cellIdSchema = z.string().regex(/^c[1-9][0-9]{0,8}$/);
/** Rises by one whenever the Python process is replaced, and its variables with it. */
export const epochSchema = z.number().int().min(1).max(1_000_000);

const probe = z.string().max(40);
export const attestationSchema = z.strictObject({
  v: z.literal(1),
  manifestSha256: digest,
  distributionsSha256: digest,
  executablesSha256: digest,
  python: z.string().max(40),
  uid: z.number().int(),
  gid: z.number().int(),
  groups: z.number().int(),
  /** True if the process holds any capability at all. */
  capabilities: z.boolean(),
  noNewPrivs: z.boolean(),
  /** 2 when a seccomp filter is active. */
  seccomp: z.number().int(),
  interfaces: z.array(z.string().max(40)).max(32),
  /** The names at the top of the jail. */
  root: z.array(z.string().max(255)).max(64),
  /** What the system answered to each forbidden act: an error name, or ALLOWED. */
  probes: z.strictObject({
    dns: probe,
    tcp: probe,
    exec: probe,
    sitePackages: probe,
    executableMemory: probe,
    madeExecutable: probe,
    memoryFile: probe,
    ownCode: probe,
  }),
  /** Read back from the cgroup and the file system by root, outside the jail. */
  limits: z.strictObject({
    memoryReserveBytes: bytes,
    swapMax: z.string().max(40),
    pidsMax: bytes,
    cpus: z.number(),
    workInodes: bytes,
    workBytes: bytes,
  }),
  /** Depends on the machine's memory, so there is no constant to compare it with. */
  machine: z.strictObject({ memoryMaxBytes: bytes }),
});
export type Attestation = z.output<typeof attestationSchema>;

export const initLineSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), attestation: attestationSchema }),
  z.strictObject({ ok: z.literal(false), reason: z.string().max(1_000) }),
]);
export type InitLine = z.output<typeof initLineSchema>;

export const interruptLineSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), receipt: digest }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(["not_running", "no_receipt"]),
  }),
]);
export type InterruptLine = z.output<typeof interruptLineSchema>;

export const stageRequestSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        /** Below /work. Files under uploads/, contracts/ and sources/ are always read-only. */
        path: workspacePath,
        staged: z
          .string()
          .regex(/^\/sl\/inbox\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/),
        sha256: digest,
        readOnly: z.boolean(),
      }),
    )
    .max(GUEST_LIMITS.stagedFiles),
  remove: z.array(workspacePath).max(GUEST_LIMITS.stagedFiles),
});
export type StageRequest = z.output<typeof stageRequestSchema>;

export const stageLineSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    /** Every other file of the request was placed. */
    failed: z
      .array(
        z.strictObject({
          path: z.string().max(4_096),
          reason: z.enum([
            "invalid_path",
            "missing",
            "digest",
            "too_large",
            "not_contained",
            "conflict",
            "no_space",
            "io",
          ]),
        }),
      )
      .max(2 * GUEST_LIMITS.stagedFiles),
  }),
]);
export type StageLine = z.output<typeof stageLineSchema>;

export const OUTCOMES = [
  "exited",
  "timeout",
  "oom",
  "killed",
  "interrupted",
] as const;

export const receiptSchema = z.strictObject({
  v: z.literal(1),
  cellId: cellIdSchema,
  /** The epoch the cell ran in. With `kernelReplaced`, the next cell's is higher. */
  epoch: epochSchema,
  /** Seen by root from outside the jail. */
  observed: z.strictObject({
    startedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime(),
    wallMs: bytes,
    cpuMs: bytes,
    /** 0 when the machine could not say. */
    peakMemoryBytes: bytes,
    /** How the cell ended. "oom" without `kernelReplaced` means only a program it started died. */
    outcome: z.enum(OUTCOMES),
    kernelReplaced: z.boolean(),
    files: z
      .array(
        z.strictObject({
          path: workspacePath,
          size: bytes.max(GUEST_LIMITS.fileBytes),
          sha256: digest,
          /** A copy made while the jail was frozen. It stays until the second cell after this one starts. */
          outbox: z.string().regex(/^\/sl\/outbox\/[0-9a-f]{32}$/),
          change: z.enum(["added", "modified"]),
        }),
      )
      .max(GUEST_LIMITS.cellFiles),
    removed: z.array(workspacePath).max(GUEST_LIMITS.removed),
    /** Files that were not copied. For display only: these names need not be valid paths. */
    unsynced: z
      .array(
        z.strictObject({
          path: z.string().max(1_024),
          size: bytes,
          reason: z.enum([
            "too_large",
            "too_many",
            "budget",
            "too_deep",
            "invalid_path",
            "not_regular",
            "hard_link",
          ]),
        }),
      )
      .max(GUEST_LIMITS.unsynced),
  }),
  /** Said by the jail. Model code can forge every word of it. */
  reported: z.strictObject({
    status: z.enum(["ok", "error"]),
    stdout: utf8(GUEST_LIMITS.stdoutBytes + 100),
    stderr: utf8(GUEST_LIMITS.stderrBytes + 100),
    value: utf8(GUEST_LIMITS.valueBytes).nullable(),
    error: z
      .strictObject({
        name: utf8(200),
        message: utf8(2_048),
        traceback: utf8(8_192),
      })
      .nullable(),
    displays: z
      .array(
        z.discriminatedUnion("kind", [
          z.strictObject({
            kind: z.literal("image"),
            path: z.string().regex(/^\.display\/c[0-9]{1,9}\/[0-9]{1,9}\.png$/),
          }),
          z.strictObject({
            kind: z.literal("table"),
            path: z
              .string()
              .regex(/^\.display\/c[0-9]{1,9}\/[0-9]{1,9}\.json$/),
            columns: z.array(utf8(200)).max(30),
            rows: z.array(z.array(utf8(200)).max(30)).max(50),
            truncated: z.boolean(),
          }),
        ]),
      )
      .max(GUEST_LIMITS.images + GUEST_LIMITS.tables),
  }),
});
export type Receipt = z.output<typeof receiptSchema>;

/** The digest `sl-cell` ends with, or null. Only its last line counts: anything before it was
 * written by the cell, which can print the same words. */
export function receiptDigest(stdout: string): string | null {
  const last = stdout.replace(/\n$/, "").split("\n").at(-1) ?? "";
  return /^SL-RECEIPT ([0-9a-f]{64})$/.exec(last)?.[1] ?? null;
}
