// Limits of the Python workspace. limits.test.ts checks every value against the table in
// docs/agent-loop-capacity.md; change them together. Imports nothing.

const MIB = 1024 * 1024;

export const WORKSPACE = {
  vcpus: 2,
  memoryMb: 4_096,
  /** How long a machine stays after its last cell. */
  idleMs: 5 * 60_000,
  /** A machine is replaced before a cell that would run past this age. The platform ends it at 45. */
  recycleMs: 40 * 60_000,
  /** Creating, checking and preparing a machine. */
  setupMs: 25_000,
  /** After a cell's own time: ending it, reading its receipt and files, and saving them. */
  finishMs: 15_000,
  /** Its cleanup is due this long after its launch was saved, unless the launch succeeds. */
  launchGraceMs: 3 * 60_000,
  /** Its cleanup is due this long after the platform should have ended it. */
  cleanupSlackMs: 60_000,
} as const;

export const CELLS = {
  defaultSeconds: 60,
  maxSeconds: 200,
  codeBytes: 65_536,
  perTurn: 60,
  /** Machine time of one reply's cells. */
  turnSeconds: 2_700,
  /** The same code with the same error this often in a row is not run again. */
  sameFailure: 3,
  perOwnerDay: 2_000,
  /** What the model reads of a cell's output: this much from the start, and from the end. */
  modelHeadBytes: 12 * 1024,
  modelTailBytes: 4 * 1024,
  /** Live output shown to the owner: per event, and in all. */
  outputEventBytes: 4 * 1024,
  outputBytes: 64 * 1024,
  viewedImages: 10,
  imagePixels: 2_000,
  imageBytes: 3 * MIB,
} as const;

export const WORKSPACES = {
  livePerOwner: 4,
  liveService: 8,
  createdPerOwnerDay: 100,
} as const;

export const FILES = {
  inlineBytes: 64 * 1024,
  fileBytes: 64 * MIB,
  threadBytes: 200 * MIB,
  /** Half of what Cloudflare gives away, because the account holds other projects too. */
  totalBytes: 5 * 1024 * MIB,
  perThread: 5_000,
  stagedPerCell: 2_000,
  savedPerCell: 64,
  uploadBytes: 32 * MIB,
  /** One request's share of an upload. Vercel takes 4.5 MB. */
  uploadPartBytes: 4 * MIB,
} as const;

/** The platform's monthly allowances, and the shares at which SignLoop warns and stops. */
export const MONTHLY = {
  vm_mb_seconds: 420 * 1_024 * 3_600,
  vm_cpu_ms: 5 * 3_600_000,
  vm_creations: 5_000,
} as const;
export const MONTHLY_WARN = 0.8;
export const MONTHLY_STOP = 0.95;
