import type { ContractWriteToolName } from "@/lib/chat-approval";
import type { TurnAction } from "./approvals";

// Checks an answer against what the turn did (plan section 4.8, tier 1), without a model: a change or
// a file the answer says it made must have a receipt, and one the owner plainly asked for must at
// least have been tried. The words only decide whether the model is asked to look again. What was
// really done is listed beside the reply from the receipts, whatever the text says.

type Kind = ContractWriteToolName | "file";

const NOUNS: Record<Kind, RegExp> = {
  record_decision: /\bdecisions?\b|\bkarar/iu,
  save_notes: /\bnotes?\b|\bnot(?:u|lar|unu|ları)?\b/iu,
  set_party: /\b(?:confirmed |your )party\b|\btaraf/iu,
  set_jurisdiction: /\bjurisdiction\b|\byargı/iu,
  file: /\b(?:pdf|docx?|word (?:file|document)|text file|\.txt|spreadsheet|download)\b|\bdosya/iu,
};
const LABELS: Record<Kind, string> = {
  record_decision: "a checklist decision",
  save_notes: "contract notes",
  set_party: "the confirmed party",
  set_jurisdiction: "the confirmed jurisdiction",
  file: "a file",
};
/** The answer says that it did something: in the first person, or as a finished fact. */
const CLAIM =
  /\b(?:I(?:['’]ve| have)?(?: now| just| also)?|(?:has|have) (?:now )?been|is now|are now) (?:saved|recorded|updated|set|added|marked|changed|created|attached|exported|generated|cleared)\b|^\W*(?:done|saved|recorded|updated)\b|\b(?:kaydettim|kaydedildi|güncelledim|güncellendi|işaretledim|oluşturdum|oluşturuldu|ekledim)\b/iu;
const UNDONE =
  /\b(?:not|never|nothing|unable|if|once|declined|denied|earlier|previously|already)\b|n['’]t\b/iu;
/** The answer explains itself: it says why not, or offers. */
const EXPLAINS =
  /\b(?:not|never|nothing|unable|cannot|could|would|declined|denied|already)\b|n['’]t\b/iu;
const ASKED: Record<Kind, RegExp> = {
  record_decision: /\b(?:record|mark|save|log)\b[^.?!\n]{0,60}\b(?:decision|resolved|accepted|still open)\b|\bkararı?[^.?!\n]{0,40}kaydet/iu,
  save_notes: /\b(?:save|add|write|record|update|put)\b[^.?!\n]{0,60}\bnotes?\b|\bnot(?:lar)?[^.?!\n]{0,40}(?:kaydet|ekle)/iu,
  set_party: /\b(?:set|confirm|change|clear)\b[^.?!\n]{0,40}\bparty\b/iu,
  set_jurisdiction: /\b(?:set|confirm|change|clear)\b[^.?!\n]{0,40}\bjurisdiction\b/iu,
  file: /\b(?:give me|make|create|export|save|send|generate|download)\b[^.?!\n]{0,60}\b(?:pdf|docx|word (?:file|document)|text file|\.txt)\b/iu,
};
const REFUSING = /\b(?:do not|don['’]t|never|without|how (?:do|can|would) (?:I|you|we)|should I)\b/iu;

const sentences = (text: string) =>
  text
    // Quoted wording is not the answer's own claim.
    .replace(/^>.*$/gmu, " ")
    .split(/(?<=[.!?])\s+|\n+/u);

/** Whether the answer says that something of this kind was done. */
export const claims = (answer: string, kind: Kind): boolean =>
  sentences(answer).some((sentence) => CLAIM.test(sentence) && !UNDONE.test(sentence) && NOUNS[kind].test(sentence));

export function commitmentGaps(input: {
  /** The question and every message the owner added, newest last. */
  requests: readonly string[];
  answer: string;
  actions: readonly Pick<TurnAction, "tool" | "state">[];
  files: number;
  /** What is asked and said of files is compared elsewhere (verify.ts), with the files themselves. */
  filesChecked?: boolean;
  /** The replies this one goes on from, whose requests still stand. */
  earlier?: { requests: readonly string[]; actions: readonly Pick<TurnAction, "tool" | "state">[]; files: number };
  /** Contract changes were on the menu. */
  canWrite: boolean;
  /** What was asked for but not tried is pointed out once only. */
  first: boolean;
}): string[] {
  const { answer, actions } = input;
  const { earlier } = input;
  const did = (kind: Kind) =>
    kind === "file" ? input.files > 0 : actions.some(({ tool }) => tool === kind);
  const didBefore = (kind: Kind) =>
    kind === "file" ? Boolean(earlier?.files) : Boolean(earlier?.actions.some(({ tool }) => tool === kind));
  /** What was tried in this reply decides. Where nothing was, what the replies before it did counts. */
  const receipt = (kind: Kind) =>
    kind === "file"
      ? did(kind) || didBefore(kind)
      : (did(kind) ? actions : (earlier?.actions ?? [])).some(({ tool, state }) => tool === kind && state === "succeeded");
  const kinds = (Object.keys(NOUNS) as Kind[]).filter((kind) => kind !== "file" || !input.filesChecked);
  const claimed = kinds.filter((kind) => !receipt(kind) && claims(answer, kind));
  const missing = input.first
    ? kinds.filter(
        (kind) =>
          !claimed.includes(kind) &&
          (kind === "file" || input.canWrite) &&
          !did(kind) &&
          !didBefore(kind) &&
          [...(earlier?.requests ?? []), ...input.requests].some((request) =>
            sentences(request).some(
              (sentence) => ASKED[kind].test(sentence) && !REFUSING.test(sentence),
            ),
          ) &&
          // An answer that asks back, or says why not, has dealt with it.
          !/\?\s*$/u.test(answer.trim()) &&
          !EXPLAINS.test(answer),
      )
    : [];
  return [
    ...claimed.map((kind) =>
      did(kind)
        ? `The answer says that ${LABELS[kind]} was saved, but it was not.`
        : `The answer says that ${LABELS[kind]} was saved or made, but no tool did that in this reply.`,
    ),
    ...missing.map(
      (kind) => `The user asked for ${LABELS[kind]}, and no tool was called for it.`,
    ),
  ];
}

const COUNTS: Record<string, number> = { both: 2, two: 2, three: 3, four: 4, five: 5, ikisi: 2, üçü: 3 };
const COUNTED =
  /\b(both|two|three|four|five)(?: of them)?(?: (?:separate )?(?:files?|documents?|pdfs?|spreadsheets?|versions|schedules|letters|charts))?(?: are)?(?: now)? attached\b(?! to\b)|\battached (?:the )?(both|two|three|four|five)\b|(?:^|\s)(ikisi|üçü)(?: de)? ekte/iu;
/** The answer hands something over itself. "The lease is attached" can also mean what its owner sent. */
const HANDS_OVER = /^\W*(?:(?:it|they|both)(?:['’]s| is| are)? )?(?:now )?attached\b(?! to\b)|\bI(?:['’]ve| have)?(?: now| just| also)? attached\b/iu;
const MAY_HAND_OVER = /\b(?:is|are) (?:now )?attached\b(?! to\b)|\bekte\b/iu;
const FILE_NAME = /[\p{L}\p{N}_][\p{L}\p{N}_.-]*\.(?:pdf|docx|xlsx|pptx|csv|tsv|txt|md|json|xml|html|svg|zip|png|jpe?g|webp|py)\b/giu;
/** Another reply, or what its owner sent. */
const ELSEWHERE = /\b(?:above|you|your|yours)\b|\byukarıda/iu;

/**
 * What the answer says it hands over and does not: `delivered` are the names of the files this reply and
 * those it goes on from gave their owner, one for each file, and `others` of every other file of the chat.
 */
export function fileClaimGaps(answer: string, delivered: readonly string[], others: readonly string[]): { count?: number; name?: string }[] {
  const has = (name: string) => [...delivered, ...others].some((known) => known.toLowerCase().endsWith(name.toLowerCase()));
  const gaps: { count?: number; name?: string }[] = [];
  let empty = false;
  for (const sentence of sentences(answer)) {
    if (UNDONE.test(sentence) || ELSEWHERE.test(sentence)) continue;
    const counted = COUNTED.exec(sentence);
    const count = counted ? COUNTS[(counted[1] ?? counted[2] ?? counted[3])!.toLowerCase()]! : 0;
    const hands = HANDS_OVER.test(sentence);
    if (delivered.length && count > delivered.length) gaps.push({ count });
    if (count || hands || MAY_HAND_OVER.test(sentence))
      for (const [name] of sentence.matchAll(FILE_NAME)) if (!has(name)) gaps.push({ name });
    empty ||= !delivered.length && (count > 0 || hands || (!others.length && (MAY_HAND_OVER.test(sentence) || claims(sentence, "file"))));
  }
  return empty && !gaps.length ? [{}] : gaps;
}
