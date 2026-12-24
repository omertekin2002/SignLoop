import { extname } from "node:path";

// Which files the owner plainly asked for, read from their own words without a model. It decides only
// whether a reply that lacks one is sent back, or says that it is missing. So it looks for a request to
// make something, and stays silent when a file is merely mentioned.

const KINDS = {
  spreadsheet: {
    noun: "spreadsheets?|excel(?: (?:files?|workbooks?|sheets?))?|xlsx|workbooks?",
    turkish: "excel(?: dosyası)?|xlsx|hesap tablosu",
    endings: [".xlsx", ".csv"],
    label: "a spreadsheet",
  },
  presentation: {
    noun: "(?:slide ?)?decks?|slides|slide ?shows?|presentations?|power ?points?|pptx",
    turkish: "sunum|slayt|pptx",
    endings: [".pptx"],
    label: "a presentation",
  },
  word: { noun: "word (?:documents?|files?|docs?)|docx", turkish: "word dosyası|docx", endings: [".docx"], label: "a Word document" },
  pdf: { noun: "pdfs?(?: (?:files?|documents?|reports?|versions?))?", turkish: "pdf(?: dosyası)?", endings: [".pdf"], label: "a PDF" },
  csv: { noun: "csvs?(?: files?)?", turkish: "csv(?: dosyası)?", endings: [".csv"], label: "a CSV file" },
  xml: { noun: "xmls?(?: (?:files?|documents?|extracts?))?", turkish: "xml(?: dosyası)?", endings: [".xml"], label: "an XML file" },
  page: { noun: "web ?(?:sites?|pages?)|html (?:files?|pages?)", turkish: "web (?:sitesi|sayfası)", endings: [".html", ".zip"], label: "a web page" },
  zip: { noun: "zips?(?: (?:files?|archives?))?", turkish: "zip(?: dosyası)?", endings: [".zip"], label: "a ZIP file" },
  chart: { noun: "charts?|graphs?|plots?|diagrams?", turkish: "grafik|çizelge", endings: [".png", ".jpg", ".jpeg", ".webp", ".svg"], label: "a chart" },
} as const;
export type Deliverable = keyof typeof KINDS;
const NAMES = Object.keys(KINDS) as Deliverable[];
export const deliverableLabel = (kind: Deliverable): string => KINDS[kind].label;

const MAKE =
  /\b(?:make|create|build|generate|produce|prepare|export|write|draw|plot|design|draft|(?:give|send|get|show) (?:me|us)|(?:i|we)(?:['’]d)? (?:need|want|like)|put together|turn|convert|save|deliver|return)\b/iu;
const NOT_ASKING = /\b(?:do not|don['’]t|never|how (?:do|can|would|should) (?:i|you|we|one)|should (?:i|we)|what (?:is|are))\b/iu;
/** Words that end a list of things to make, or say that the noun is what it is made from. */
const FROM = "of|from|in|on|about|with|for|using|this|that|these|those|my|our|your|the|its|their|attached";
const asked = (noun: string) =>
  new RegExp(
    `(?<!\\b(?:of|from|in|on|about|with|for|using|reading) )\\b(?:an?|one|two|three|four|five|some|another|\\d+|and|plus|or|as|into|to) (?:(?!(?:${FROM}) )[^\\s.,;:!?]+ ){0,4}(?:${noun})\\b`,
    "iu",
  );
const askedInTurkish = (noun: string) =>
  new RegExp(
    `(?:^|\\s)(?:${noun})(?!['’]?[td][ae]n?\\b)[^.!?\\n]{0,40}(?:hazırla|oluştur|yap|üret|ver|gönder|kaydet|çiz|çıkar)`,
    "iu",
  );
const DROPPED = /\b(?:skip|drop|forget|never ?mind|no need for|don['’]t need|do without|leave out|instead of|cancel)\b|\b(?:gerek yok|boş ver|vazgeç)/iu;
const DROPPED_ALL = /\b(?:never ?mind|forget (?:it|the files?|that)|just (?:answer|tell me|reply) (?:here|in (?:the )?chat|in text)|no files?)\b/iu;

const PATTERNS = NAMES.map((kind) => {
  const { noun, turkish } = KINDS[kind];
  return { kind, english: asked(noun), turkish: askedInTurkish(turkish), mention: new RegExp(`\\b(?:${noun})\\b|(?:${turkish})`, "iu") };
});
export const mentions = (text: string, kind: Deliverable): boolean =>
  PATTERNS.find((item) => item.kind === kind)!.mention.test(text);

export const sentencesOf = (text: string): string[] =>
  text.replace(/^>.*$/gmu, " ").split(/(?<=[.!?])\s+|\n+/u).filter((part) => part.trim());

/** What the owner asked for and has not taken back, from the question and what they added, in order. */
export function requestedOutputs(requests: readonly string[]): Deliverable[] {
  const wanted = new Set<Deliverable>();
  for (const sentence of requests.flatMap(sentencesOf)) {
    if (DROPPED_ALL.test(sentence)) wanted.clear();
    const drops = DROPPED.test(sentence);
    for (const { kind, english, turkish, mention } of PATTERNS) {
      if (drops) {
        if (mention.test(sentence)) wanted.delete(kind);
      } else if (!NOT_ASKING.test(sentence) && ((MAKE.test(sentence) && english.test(sentence)) || turkish.test(sentence)))
        wanted.add(kind);
    }
  }
  return [...wanted];
}

export const provides = (kind: Deliverable, names: readonly string[], charts: number): boolean =>
  (kind === "chart" && charts > 0) ||
  names.some((name) => (KINDS[kind].endings as readonly string[]).includes(extname(name).toLowerCase()));
