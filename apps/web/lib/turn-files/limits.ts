// Limits of shared files, their previews and the check before a reply ends. reading.test.ts checks
// every value against the table in docs/agent-loop-capacity.md; change them together. Imports nothing.

const MIB = 1024 * 1024;

export const SHARING = {
  /** Files one reply may share from the workspace. */
  perReply: 10,
  /** Versions reply files may have in one chat, all files together. */
  perThread: 500,
  /** Versions one message may name. */
  refs: 4,
  /** One call: fetching, checking and saving its files. */
  callMs: 60_000,
  /** Without R2, shared files over 64 KiB go to Vercel Blob: this many uploads a month… */
  blobUploadsPerMonth: 1_000,
  /** …while everything SignLoop keeps there stays below this. Blob is full at 1 GB, and then
   * contracts could not be uploaded either. */
  blobBytes: 700 * MIB,
} as const;

export const PREVIEWS = {
  sheets: 20,
  /** Of each sheet. */
  rows: 500,
  columns: 50,
  cellCharacters: 200,
  textCharacters: 200_000,
  /** Of a CSV: what is read to show its first rows. */
  scanBytes: 8 * MIB,
  outlineLines: 2_000,
  /** A stored preview, or one page of it. */
  bytes: 3 * MIB,
  /** Pages of a PDF that are drawn. */
  pages: 20,
  pageBytes: 512 * 1024,
  /** The longest side of a drawn page, in pixels. */
  pagePixels: 1_400,
  /** Drawing them, on a machine of its own. */
  renderSeconds: 60,
  /** Machines one owner may start for this in a UTC day. */
  rendersPerOwnerDay: 100,
  keepDays: 30,
} as const;

export const CHECKS = {
  /** Figures of a reply that are listed as found only in program output. */
  figures: 12,
  /** A plan this long has its result read by the second reader, when that is switched on. */
  reviewPlanItems: 3,
  reviewMs: 90_000,
  reviewOutputTokens: 4_096,
  /** What it reads of each shared file, and of all of them. */
  reviewFileCharacters: 20_000,
  reviewCharacters: 80_000,
} as const;
