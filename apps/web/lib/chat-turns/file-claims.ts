import { extname } from "node:path";

// Whether an answer says that it hands over a file which nobody has. The page shows what is attached, so a
// claim that is missed costs little, while a wrong alarm marks a good reply as partly done. So it speaks
// only with hard evidence: the answer says so in the first person and there is no file of that kind, or a
// file was refused in this very reply and the answer says that it is there. Contracts are full of schedules
// that "are attached". answers-labelled.ts holds the answers this must stay silent on.

/** Kinds of file by the words for them. `drawn`: their text can stand in the answer itself. */
const KINDS: { words: string; turkish?: string; endings: readonly string[]; drawn?: true; attachedOnly?: true }[] = [
  { words: "pdfs?(?: (?:files?|documents?))?", turkish: "pdf(?: dosyası| belgesi)?", endings: [".pdf"] },
  { words: "word (?:documents?|files?|versions?)|docx(?: files?)?", turkish: "word (?:dosyası|belgesi)|docx", endings: [".docx"] },
  { words: "(?:excel )?(?:spreadsheets?|workbooks?)|excel (?:files?|sheets?)|xlsx(?: files?)?", turkish: "excel (?:dosyası|tablosu)|xlsx", endings: [".xlsx", ".csv"] },
  { words: "powerpoints?(?: files?)?|pptx(?: files?)?|slide decks?", turkish: "pptx", endings: [".pptx"] },
  { words: "zip (?:files?|archives?)", turkish: "zip dosyası", endings: [".zip"] },
  { words: "csvs?(?: files?)?", turkish: "csv(?: dosyası)?", endings: [".csv"], drawn: true },
  { words: "presentations?", endings: [".pptx"], attachedOnly: true },
  { words: "files?", turkish: "dosya", endings: [] },
  { words: "documents?", endings: [], attachedOnly: true },
];

/** Somebody else is speaking: a letter, a quotation, a clause or code. */
const LETTER = /^\W*(?:dear|hi|hello|subject|to whom|sayın|merhaba|konu)\b[^\n]{0,80}[,:]|\b(?:kind|best|warm) regards\b|\bsincerely\b|saygılarım/imu;
const withoutQuotes = (text: string) =>
  text
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, " ")
    .replace(/^>.*$/gmu, " ")
    .replace(/["“„][^"”“\n]*["”“]/gu, " … ");
const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/u).filter((part) => part.trim());

const CONTRACT_WORDS = /\b(?:schedules?|exhibits?|annex(?:es)?|appendi(?:x|ces)|addendum|clauses?|hereto|hereby|agreement as)\b|(?:^|\s)ek(?:[-\s]?\d|leri|i|'|’)|\bsözleşme|\bmadde/iu;
/** It says that something is not so, or only may be. */
const UNSURE = /\b(?:not|never|nothing|no|unable|cannot|could|would|if|once|unless|until|when|failed|fails|refused|rejected|blocked|instead|workspace)\b|n['’]t\b|(?:ma|me)d[ıi]|\b(?:değil|yok|eğer)\b|(?:a|e)ma(?:d|z)/iu;
/** It points to a file from elsewhere in the chat. */
const POINTS = /\b(?:above|earlier|previous(?:ly)?|already|your|you (?:sent|uploaded|gave|shared))\b|\b(?:yukarıda|önceki|daha önce|yüklediğiniz|gönderdiğiniz)/iu;

const MADE = "created|made|exported|saved|generated|prepared|built|produced";
/** At the start of a sentence, where it can only be the answer's own voice. */
const FIRST = `^\\W*(?:(?:done|okay|ok|yes|sure|also|now|finally|as (?:you )?(?:asked|requested|discussed))\\b[,.:!]* )*I(?:['’]ve| have)?(?: now| just| also)* (attached|${MADE}) `;
/** With up to three words between "the" and the kind. */
const BEFORE = "(?:the|an?|your|both|two|three) (?:(?!(?:and|or|of|for|to|in|on|with|from|as|about|that|which|who|by|line|clause|table|list|changes?|sentence)\\b)[\\p{L}\\d-]+ ){0,3}?";
/** After the kind: anything else, such as "PDF requirement", is another thing. */
const AFTER = "(?=[.,;!)]|$|\\s+(?:with|of|for|and|which|named|called|under|to you|now|so|letter|summary|report|version|copy|letters|reports)\\b)";
const ANY_KIND = KINDS.map(({ words }) => words).join("|");
const own = (words: string) => ({
  // "the spreadsheet and the PDF letter": what stands before "and" is a file too.
  direct: new RegExp(`${FIRST}(?:${BEFORE}(?:${ANY_KIND})(?: [\\p{L}-]+)? and )?${BEFORE}(?:${words})${AFTER}`, "iu"),
  as: new RegExp(`${FIRST}[^.;:]{1,40}? (?:as|to) (?:an? )?(?:${words})(?=[.,;!)]|$)`, "iu"),
});
const TURKISH_FIRST = "(?:ekledim|oluşturdum|hazırladım|kaydettim|dışa aktardım|paylaştım)(?=\\s*(?:[.,;:!]|$|ve ))";
const SPOKEN = KINDS.map((kind) => ({
  ...kind,
  ...own(kind.words),
  first: kind.turkish
    ? new RegExp(`(?<![\\p{L}])(?:${kind.turkish})(?:['’]?[yn]?[ıiuü]|(?: dosyası)? olarak)? ${TURKISH_FIRST}`, "iu")
    : null,
}));
const ANY_FILE_NAME = /[\p{L}\p{N}_][\p{L}\p{N}_-]*(\.(?:pdf|docx|xlsx|pptx|csv|zip))/iu;
const NAMED = new RegExp(`${FIRST}(?:the |an? |your )?\\W?${ANY_FILE_NAME.source}`, "iu");

export type StoodBeside = {
  /** Names of the files of this reply and of those it goes on from, in order. */
  delivered: readonly string[];
  /** Files refused in this reply. `after`: how many of `delivered` were there by then. One without a name
   * could not be made. */
  refused: readonly { name: string; after: number }[];
  /** Names of the chat's other files. */
  others: readonly string[];
};

const endingOf = (name: string) => extname(name).toLowerCase();
const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const lower = (text: string) => text.normalize("NFKC").toLowerCase();

/** What a sentence in the first person hands over: the endings that would do, none for any file. */
function handsOver(sentence: string, inline: boolean): (readonly string[])[] {
  if (/^\W*attached\W*$/iu.test(sentence)) return [[]];
  if (CONTRACT_WORDS.test(sentence.replace(/\bof the .*$/iu, "")) || /\b(?:below|here)\b|\başağıda/iu.test(sentence)) return [];
  const verb = new RegExp(FIRST, "iu").exec(sentence)?.[1]?.toLowerCase();
  // What was made follows in the answer itself.
  if (verb !== "attached" && /:\W*$/u.test(sentence)) return [];
  const named = NAMED.exec(sentence)?.[2];
  // "bundle.pdf, which I built from draft.docx": only the first is handed over.
  if (named) return [[named.toLowerCase()]];
  return SPOKEN.filter(
    ({ direct, as, first, drawn, attachedOnly }) =>
      !(drawn && inline) &&
      ((verb && (!attachedOnly || verb === "attached") && (direct.test(sentence) || as.test(sentence))) || first?.test(lower(sentence))),
  ).map(({ endings }) => endings);
}

const READY = "(?:attached|ready|updated|here|ekte|hazır)";
const NEWER = "(?:(?:new|updated|corrected|revised|changed|edited|fixed|final|requested) )?";
/** "Ready for signature" is said of the contract. */
const THERE = "(?:attached|ready|here)(?=\\W*$|[,;:!]| (?:now|above|with)\\b)";
/** Whether one of these files is what a word with these endings means. Without endings any is. */
const has = (names: readonly string[], endings: readonly string[]) =>
  names.some((name) => !endings.length || endings.includes(endingOf(name)));

/** The answer says that this refused file is there, or one of its kind, and `there` holds none. */
function saysItIsThere(sentence: string, refused: string, there: readonly string[]): boolean {
  if (CONTRACT_WORDS.test(sentence)) return false;
  const text = lower(sentence);
  const name = escaped(lower(refused));
  if (
    refused &&
    (new RegExp(`(?<![\\p{L}\\p{N}_.-])${name}\\W*(?:(?:and|,|ve) \\S+ ){0,8}(?:(?:is|are|has been|have been) )?(?:now )?${READY}(?![\\p{L}])`, "u").test(text) ||
    new RegExp(`\\b(?:attached|shared|updated|here is|here's) (?:(?:the|your|an?) )?(?:(?!from|as|than|like|of)[\\p{L}]+ )?\\W?${name}`, "u").test(text))
  )
    return true;
  if (!there.length && /^\W*(?:it|this)(?:['’]s| is) (?:now )?attached\W*$/u.test(text)) return true;
  const ending = endingOf(refused) === ".tsv" ? ".csv" : endingOf(refused);
  // The word the answer uses decides what would do: any file for "the file", a PDF for "the PDF".
  return KINDS.some(({ words, turkish, endings, attachedOnly }) => {
    if ((endings.length ? !endings.includes(ending) : attachedOnly) || has(there, endings)) return false;
    const own = endings.includes(".xlsx") ? `${turkish}|tablo(?:su)?` : turkish;
    return (
      new RegExp(`^\\W*(?:the|your) ${NEWER}(?:${words})(?: is| are)(?: now)? ${THERE}`, "u").test(text) ||
      new RegExp(`^\\W*(?:here is|here's|attached is) (?:the|your) ${NEWER}(?:${words})(?=\\W*$|[,;!:](?!\\s*\\d)| (?:with|now|you)\\b)`, "u").test(text) ||
      (own !== undefined && new RegExp(`^\\W*(?:(?:yeni|güncel|güncellenmiş|düzeltilmiş) )?(?:${own}) (?:ekte|hazır)\\W*$`, "u").test(text))
    );
  });
}

export type FileClaim = { refused: string } | { missing: true };

/** The first claim of the answer that is certainly not so, or null. */
export function falseFileClaim(answer: string, { delivered, refused, others }: StoodBeside): FileClaim | null {
  if (LETTER.test(answer)) return null;
  const inline = /```|~~~|^\s*\|.*\|/mu.test(answer);
  for (const sentence of sentencesOf(withoutQuotes(answer))) {
    if (UNSURE.test(sentence)) continue;
    const points = POINTS.test(sentence);
    for (const { name, after } of refused) {
      const since = delivered.slice(after);
      if (since.some((item) => lower(item) === lower(name))) continue;
      if (points && others.length) continue;
      // Another file from before can be the one it means. An older version of this one is not.
      const there = delivered.filter((item, n) => n >= after || lower(item) !== lower(name));
      if (saysItIsThere(sentence, name, there)) return { refused: name };
    }
    for (const endings of handsOver(sentence, inline))
      if (!has(delivered, endings) && !(points && has(others, endings))) return { missing: true };
  }
  return null;
}
