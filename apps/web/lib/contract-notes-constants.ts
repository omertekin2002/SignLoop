// Zod-free, so the contract page and the dashboard search can label notes without bundling the
// request schema in `lib/contract-notes.ts`, which re-exports everything here.

/** Each note's limit in Unicode code points, matching migration 022's char_length checks. */
export const CONTRACT_NOTE_MAX_CHARACTERS = 10_000;

export type ContractNotes = {
  acceptanceReasons: string;
  openQuestions: string;
};

/** Each note field's name, as the notes card labels it and the dashboard search names a match. */
export const CONTRACT_NOTE_FIELD_LABELS: Record<keyof ContractNotes, string> = {
  acceptanceReasons: "Why I'd accept",
  openQuestions: "Open questions",
};
