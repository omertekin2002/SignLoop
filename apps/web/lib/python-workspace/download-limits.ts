// Limits of download_to_workspace. downloads.test.ts checks every value against the table in
// docs/agent-loop-capacity.md; change them together. Imports nothing.

export const DOWNLOADS = {
  /** Each also counts as a page read of the reply (TURN_LIMITS.pageReads). */
  perTurn: 20,
  /** One file, as declared and as it arrives, after decompression. */
  fileBytes: 64 * 1024 * 1024,
  redirects: 5,
  /** From the first request to the last byte, redirects included. */
  fetchMs: 60_000,
  /** Afterwards: looking at the bytes, storing them and saving the file. */
  saveMs: 40_000,
  /** With less time than this left for the request, none is sent. */
  leastMs: 5_000,
  /** What the model is shown of a text file. */
  previewBytes: 1_024,
} as const;
