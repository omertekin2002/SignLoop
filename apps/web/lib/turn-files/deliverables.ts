import { extname } from "node:path";

// Which files the owner plainly ordered, read from their own words without a model. It decides only
// whether a reply that lacks one is sent back, or says that it is missing. A wrong hit marks a good
// reply as unfinished, while a miss costs little, because the model makes the file anyway. So it accepts
// two forms and nothing else: an order whose object is the file ("make a PDF summary", "bir sunum
// hazırla"), and an order that names the form of its result ("save it as a PDF", "PDF'ye dönüştür").
// Questions, reports, clauses about files and files that are only a source stay silent.

const KINDS = {
  spreadsheet: {
    noun: "(?:excel |xlsx )?(?:spreadsheets?|workbooks?)|excel(?: (?:files?|sheets?|tables?|documents?))?|xlsx(?: files?)?",
    turkish: "excel|xlsx|hesap tablosu",
    endings: [".xlsx", ".csv"],
    label: "a spreadsheet",
  },
  presentation: {
    noun: "(?:slide ?|pitch )?decks?(?! of cards)|slides|slide ?shows?|(?:power ?point )?presentations?|power ?points?(?: files?)?|pptx(?: files?)?",
    turkish: "sunum|slayt gösterisi|power ?point|pptx",
    endings: [".pptx"],
    label: "a presentation",
  },
  word: {
    noun: "word (?:documents?|files?|docs?|versions?)|word|docx(?: files?)?",
    turkish: "word|docx",
    endings: [".docx"],
    label: "a Word document",
  },
  pdf: { noun: "pdfs?(?: (?:files?|documents?))?", turkish: "pdf", endings: [".pdf"], label: "a PDF" },
  csv: { noun: "csvs?(?: files?)?", turkish: "csv", endings: [".csv"], label: "a CSV file" },
  xml: { noun: "xml(?: (?:files?|documents?))?", turkish: "xml", endings: [".xml"], label: "an XML file" },
  page: {
    noun: "web ?(?:sites?|pages?)|html (?:files?|pages?)",
    turkish: "web (?:sitesi|sayfası)",
    endings: [".html", ".zip"],
    label: "a web page",
  },
  zip: { noun: "zips?(?: (?:files?|archives?|folders?))?", turkish: "z[iı]p", endings: [".zip"], label: "a ZIP file" },
  chart: {
    noun: "(?:bar |line |pie )?(?:charts?(?! of accounts)|graphs?)|(?:bar|line|scatter) plots?",
    turkish: "grafik|çizelge",
    endings: [".png", ".jpg", ".jpeg", ".webp", ".svg"],
    label: "a chart",
  },
} as const;
export type Deliverable = keyof typeof KINDS;
const NAMES = Object.keys(KINDS) as Deliverable[];
export const deliverableLabel = (kind: Deliverable): string => KINDS[kind].label;
const nounOf = (kind: Deliverable) => `(?:${KINDS[kind].noun})`;

const mention = Object.fromEntries(
  NAMES.map((kind) => [kind, new RegExp(`\\b(?:${KINDS[kind].noun})\\b|(?:^|\\s)(?:${KINDS[kind].turkish})`, "iu")]),
) as Record<Deliverable, RegExp>;
export const mentions = (text: string, kind: Deliverable): boolean => mention[kind].test(text);

export const sentencesOf = (text: string): string[] =>
  text.replace(/^>.*$/gmu, " ").split(/(?<=[.!?])\s+|\n+/u).filter((part) => part.trim());

type Counts = Map<Deliverable, number>;
const add = (counts: Counts, kind: Deliverable, n = 1) => counts.set(kind, Math.min(10, (counts.get(kind) ?? 0) + n));

// ---------------------------------------------------------------------------------------------
// English

/** Orders to make something. What follows is its object. */
const MAKE = "make|create|build|generate|produce|prepare|draw|plot|design|draft|write|put together|provide|export|compile";
const HAND = "give|send|get|hand";
/** Orders whose result can be named by its form. */
const SHAPE = `${MAKE}|${HAND}|save|convert|turn|transform|change|return|deliver|redo|format|type`;
/** Orders that put something into a file. */
const PUT = "put|turn|convert|transform|bundle|pack|combine|merge|compile|collect|export|write|copy|pull|gather|save|organi[sz]e|zip";
const PUT_IN = "put|draft|prepare|list|collect|compile|organi[sz]e|summari[sz]e|set out|lay out|give|deliver|type";
/** Other orders that can stand before one of those in the same sentence. */
const OTHER =
  "read|look at|go through|check|review|compare|extract|take|use|update|fix|research|find|edit|correct|translate|calculate|sort|group|add|remove|shorten|analy[sz]e|summari[sz]e|include|work out|list|rewrite|clean up";
const ORDER = `${SHAPE}|${PUT}|${PUT_IN}|${OTHER}`;
const FILLER = "(?:(?:please|now|then|next|also|just|actually|ok|okay|so|and|hi|hello|finally|instead|yes|no|great|thanks|lastly)\\b[,!]? *)*";
const ASKED_POLITELY = "(?:(?:can|could|would|will) you(?: please| kindly| just| also)* |(?:i|we)(?:['’]d| would)? (?:need|want|like) you to )?";
const WANT = "(?:i|we)(?:['’]d| would)? (?:also )?(?:need|want|like) (?!you\\b|to\\b)";

const orderAt = new RegExp(`^${FILLER}${ASKED_POLITELY}${FILLER}(${ORDER})\\b *(?!n['’]t)`, "iu");
const politeAt = new RegExp(`^${FILLER}(?:can|could|would|will) you\\b`, "iu");
const wantAt = new RegExp(`^${FILLER}${WANT}`, "iu");
/** From here on the words belong to something else than the order: a clause's content, a purpose, a
 * condition or a person's words. */
const ELSEWHERE =
  /\b(?:that|which|who|whose|where|when|while|because|since|if|unless|whether|before|after|until|how|why|asking|requiring|requesting|telling|saying|stating|explaining|reminding|about|shall|must|should|would|has to|have to|had|was|were|is|are|(?:to|for) (?=(?:parse|open|read|check|convert|be|send|file|show|explain|deliver|return|create|make|use|ask|tell|remind|review|compare|redact|edit|sign|print|process|extract|import)\b))/iu;

/** After "I need a PDF". What somebody needs is often somebody else's to make: "from the landlord", "by
 * March". Only words about what is in it are taken. */
const END_WANT = "(?=$|[.;:!)]|, *(?:please|and)\\b|\\s+(?:and|plus|please|of|with|listing|showing|containing|covering|explaining|comparing|tracking|summari[sz]ing|that (?:shows|lists|explains|compares|tracks))\\b)";
/** A deck can stand behind a house. */
const BARE_DECK = /^(?:an? )?(?:(?!slide|pitch)\w+ )?decks?\b/iu;

const NUMBERS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const countOf = (word: string) => {
  const n = /^\d+$/.test(word) ? Number(word) : NUMBERS.indexOf(word.toLowerCase()) + 1;
  return n >= 1 && n <= 10 ? n : 1;
};
/** What can follow "PDF" and still be the file itself. Anything else, such as an editor or a formula, is
 * another thing. */
const AS_FILE =
  "summary|summaries|copy|copies|report|reports|version|versions|letter|letters|invoice|invoices|export|draft|brief|memo|overview|handout|checklist|contract|agreement|quote|proposal|table|statement|form|template|one-pager|extract|tracker|certificate|receipt|list";
const DETERMINED = `(?:(an?|one|some|another|both|single|${NUMBERS.slice(1).join("|")}|\\d{1,2})(?: (?:separate|different|more|new|short|simple))*)`;
/** The end of the object: nothing more, or words that say what it holds or what it is for. */
const END = "(?=$|[,.;:!?)]|\\s+(?:and|or|plus|as well|of|for|from|with|to|in|on|by|over|under|listing|showing|containing|covering|using|based|(?:i|we|you|he|she|they)(?:['’](?:ll|d))? (?:can|could|will|would|may|might|need|want|have to)|so|too|please|this|next|today|tomorrow|comparing|tracking|summari[sz]ing|there|here|it)\\b)";
/** After "in a PDF". There "from", "with" or "I uploaded" tells of a file that is read, not made. */
const END_IN = "(?=$|[,.;:!?)]|\\s+(?:and|or|so|for|please|then|next|today|tomorrow|(?:that )?(?:i|we) can (?:send|share|sign|print|forward|give|show|use|download|edit))\\b)";

/** "In a word" asks for brevity: the program's name alone is a file only without an article. */
const articled = (kind: Deliverable) => (kind === "word" ? "(?:word (?:documents?|files?|docs?|versions?)|docx(?: files?)?)" : nounOf(kind));

const objects = (END: string) => NAMES.map((kind) => ({
  kind,
  // "a one-page PDF summary", "two separate PDFs", "slides", "the spreadsheet we discussed"
  counted: new RegExp(`^${DETERMINED}(?: (?!(?:of|for|from|in|on|about|with|to|and|or|plus|an?|one|two|three)(?= ))[^\\s,.;:!?]+){0,4}? ${articled(kind)}(?: (?:${AS_FILE}))?${END}`, "iu"),
  bare: kind === "presentation" ? new RegExp(`^(?:\\d+ |a few |some )?slides${END}`, "iu") : null,
  known: new RegExp(`^the ${nounOf(kind)} (?:we|i|you)\\b`, "iu"),
  in: new RegExp(`\\bin (?:(?:an? |one )(?:[a-z-]+ )?${articled(kind)}|(?:(?!an?\\b|one\\b|the\\b)[a-z-]+ )?${nounOf(kind)})(?: format)?${END_IN}`, "iu"),
  asOnly: new RegExp(`\\bas (?:(?:an? |one )(?:(?!single\\b)[a-z-]+ )?${articled(kind)}|(?:(?!an?\\b|one\\b|the\\b|single\\b)[a-z-]+ )?${nounOf(kind)})(?: format)?${END}`, "iu"),
  into: new RegExp(`\\b(?:into|to) (?:(?:an? |one )(?:[a-z-]+ )?${articled(kind)}|(?:(?!an?\\b|one\\b|the\\b)[a-z-]+ )?${nounOf(kind)})(?: format)?${END}`, "iu"),
  // "I need the signed agreement converted to PDF"
  converted: new RegExp(`\\bconverted (?:in)?to (?:an? )?${nounOf(kind)}${END}`, "iu"),
}));
const OBJECT = objects(END);
/** A website is what many contracts are about, so a wish for one says nothing. */
const WANTED = objects(END_WANT).filter(({ kind }) => kind !== "page");

const FURTHER = /^(?:another|one more|an? (?:second|third|further|separate|additional))\b/iu;
const REPLACES = /\b(?:instead|rather|again|wrong|correct(?:ed)?|fix(?:ed)?|better|new version|replac\w+)\b/iu;

const starts = (verbs: string, verb: string) => new RegExp(`^(?:${verbs})$`, "iu").test(verb);

/** The files one order names as what it makes, each as often as it asks for it. */
function readOrder(verb: string, rest: string, wanted: Counts) {
  const found: Counts = new Map();
  const made = rest.replace(/^(?:(?:me|us|him|her|them|it|this|that|these|those)\b(?! (?:file|document)s?\b) *)/iu, "");
  const reach = ELSEWHERE.exec(made)?.index ?? made.length;
  const own = made.slice(0, reach).trimEnd();
  const hands = starts(HAND, verb);
  const wish = verb === "want";
  // What a wish names may be somebody else's to make, and what was left out may say so.
  if (wish && /\b(?:from|before|by|until|of (?:the |a )?signed|of (?:their|his|her))\b/iu.test(made)) return;
  const told = /^(?:explaining|that (?:shows|lists|explains|compares|tracks))\b/iu.exec(made.slice(reach))?.[0] ?? "…";
  const subject = wish && own.length < made.trimEnd().length ? `${own} ${told}` : own;
  if (starts(MAKE, verb) || hands || /^show$/iu.test(verb) || (wish && !BARE_DECK.test(own))) {
    // A list of objects ends with the first that is not one: what follows belongs to that.
    let left = subject;
    for (;;) {
      left = left.replace(/^(?:[,&] *|and |plus |or |also |then |both )+/iu, "");
      const item = (wish ? WANTED : OBJECT).map(({ kind, counted, bare, known }) => {
        if (/^show$/iu.test(verb) && kind !== "chart") return null;
        const match = counted.exec(left) ?? bare?.exec(left) ?? (hands || wish ? null : known.exec(made));
        return match && { kind, match };
      }).find((entry) => entry);
      if (!item) break;
      const { kind, match } = item;
      add(found, kind, kind === "presentation" ? 1 : countOf(match[1] ?? ""));
      const next = /,? (?:and|plus)(?: also)? (?=(?:an?|one|two|three|another|\d)\b)|, (?=(?:an?|one|two|three|another|\d)\b)/iu.exec(left.slice(match[0].length));
      // "one for the buyer and one for the seller" explains the two that were counted.
      if (!next || (countOf(match[1] ?? "") > 1 && /^one\b/iu.test(left.slice(match[0].length + next.index + next[0].length)))) break;
      left = left.slice(match[0].length + next.index + next[0].length);
    }
  }
  if (!found.size)
    for (const { kind, in: inside, asOnly, into, converted } of wish ? WANTED : OBJECT) {
      const formed =
        ((starts(`${SHAPE}|${PUT_IN}`, verb) || wish) && asOnly.test(subject)) ||
        (starts(PUT_IN, verb) && inside.test(own)) ||
        (starts(PUT, verb) && into.test(own)) ||
        (wish && converted.test(subject));
      if (formed) add(found, kind);
    }
  // "Another PDF" comes on top of those asked for before, unless it is to replace one.
  const more = FURTHER.test(own) && !REPLACES.test(rest);
  for (const [kind, n] of found) wanted.set(kind, more ? Math.min(10, n + (wanted.get(kind) ?? 0)) : Math.max(n, wanted.get(kind) ?? 0));
}

const DROP = new RegExp(
  `^${FILLER}(?:skip|drop|forget|cancel|leave out|never ?mind|instead of|rather than|(?:there['’]s |there is )?no need for|(?:i|we) (?:do not|don['’]t) (?:need|want)|(?:do not|don['’]t) (?:make|create|build|generate|produce|prepare|write|draw|send|give me))\\b`,
  "iu",
);
const DROP_ALL = /\b(?:never ?mind|forget (?:it|the files?|that)|just (?:answer|tell me|reply) (?:here|in (?:the )?chat|in text)|no files?(?: please)?$)\b/iu;
const NEGATED = new RegExp(`^${FILLER}(?:do not|don['’]t|never|no)\\b`, "iu");
/** Where another order begins in the same sentence. */
const AND_THEN = new RegExp(`(?:[,;:] *(?:(?:and|but|then|so|please|also) +)*|\\s+(?:and|but)(?: then| also| please)* +)(?=(?:${ORDER}|skip|drop|instead of)\\b)`, "iu");
/** The same after words that are no order: only where it plainly turns to the reader. */
const TURNS_TO_READER = new RegExp(`[,;:] *(?:(?:and|but|then|so) +)*(?=(?:please|can you|could you|would you|will you) )|[,;] *so +(?=(?:${MAKE}) (?:me|us)\\b)`, "iu");

/** `wishes`: whether "I need…" can be an order. In a message that also asks something, it is what the
 * question is about. */
function readEnglish(sentence: string, wanted: Counts, wishes: boolean) {
  const asks = /\?\s*["”')]*$/u.test(sentence);
  let left = sentence.trim();
  let polite = false;
  while (left) {
    polite ||= politeAt.test(left);
    const order = orderAt.exec(left) ?? /^(?:please )?(show)\b (?=me|us)/iu.exec(left);
    const want = order ? null : wantAt.exec(left);
    const drops = DROP.test(left);
    const plain = order || want || drops || NEGATED.test(left);
    const next = (plain ? AND_THEN : TURNS_TO_READER).exec(left);
    // Words after "that", "asking" or "if" can hold an order that is not the owner's.
    const buried = plain && !drops && next && ELSEWHERE.test(left.slice(order?.[0].length ?? want?.[0].length ?? 0, next.index));
    const part = next && !buried ? left.slice(0, next.index) : left;
    if (drops) {
      for (const kind of NAMES) if (mentions(part, kind)) wanted.delete(kind);
    } else if (!asks || polite) {
      if (order) readOrder(order[1]!, part.slice(order[0].length), wanted);
      else if (want && wishes) readOrder("want", part.slice(want[0].length), wanted);
    }
    if (!next || buried) return;
    left = left.slice(next.index + next[0].length);
  }
}

// ---------------------------------------------------------------------------------------------
// Turkish, where the verb comes last and its form says whether it is an order.

const stems = {
  make: ["hazırla", "oluştur", "yap", "üret", "ver", "çiz", "çıkar", "yaz", "düzenle", "tasarla"],
  hand: ["gönder", "yolla", "kaydet", "ilet", "at", "paylaş", "indir", "dışa aktar"],
  shape: ["dönüştür", "çevir", "aktar", "dök", "koy", "geçir"],
};
const AORIST: Record<string, string> = {
  hazırla: "hazırlar", oluştur: "oluşturur", yap: "yapar", üret: "üretir", ver: "verir", çiz: "çizer", çıkar: "çıkarır", yaz: "yazar",
  düzenle: "düzenler", tasarla: "tasarlar", gönder: "gönderir", yolla: "yollar", kaydet: "kaydeder", ilet: "iletir", at: "atar", paylaş: "paylaşır",
  indir: "indirir", "dışa aktar": "dışa aktarır", dönüştür: "dönüştürür", çevir: "çevirir", aktar: "aktarır", dök: "döker", koy: "koyar", geçir: "geçirir",
};
/** Orders and polite questions: "hazırla", "hazırlayın", "hazırlar mısın", "hazırlamanı istiyorum". */
const orderOf = (list: readonly string[]) =>
  `(?:${list
    .flatMap((stem) => [`${stem}(?:y?[ıiuü]n(?:[ıiuü]z)?)?`, `${AORIST[stem]} m[ıi]s[ıi]n(?:[ıi]z)?`, `${stem}m[ae]n[ıi](?:z[ıi])? (?:istiyorum|rica ediyorum)`])
    .join("|")})(?=\\s*(?:$|[,.;!?:)]|(?:ve|lütfen|bana|sonra)(?:[\\s.,!?]|$)))`;
const MAKES = orderOf(stems.make);
const SHAPES = orderOf([...stems.shape, "kaydet", "yaz"]);
const ANY = orderOf([...stems.make, ...stems.hand, ...stems.shape]);
const TURKISH_NUMBERS = ["bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz", "on"];
const START = "(?<![\\p{L}\\p{N}])";
const TURKISH = NAMES.map((kind) => {
  const name = `${START}(?:${KINDS[kind].turkish})`;
  return {
    kind,
    // "PDF olarak kaydet", "Word dosyası olarak bana ver", "PDF formatında istiyorum"
    as: new RegExp(`${name}(?: (?:dosyası|belgesi|tablosu|dökümanı|dokümanı))? (?:olarak|formatında|halinde)(?: (?:bana|bize|lütfen|müşteriye))? (?:${ANY}|istiyorum|isterim|rica ediyorum)`, "u"),
    // "hem Word hem de PDF olarak gönder", "Word ve PDF olarak kaydet"
    both: new RegExp(`${name} (?:ve|hem(?: de)?) (?:${NAMES.map((other) => KINDS[other].turkish).join("|")}) olarak (?:(?:bana|bize|lütfen) )?${ANY}`, "u"),
    // "PDF'ye dönüştür", "bir Excel tablosuna dök", "CSV dosyasına aktar"
    into: new RegExp(`${name}(?:['’]?y?[ea]| (?:dosyasına|belgesine|tablosuna|formatına|haline)) ${SHAPES}`, "u"),
    // "bir sunum hazırla", "iki ayrı PDF hazırla", "tek sayfalık bir PDF özet hazırla", "grafik çiz"
    made: new RegExp(
      `(?<!${START}(?:bu|şu|o|ekteki|gönderdiğim|yüklediğim) )(?:${START}(?:ikinci |üçüncü |başka )?(${TURKISH_NUMBERS.join("|")}|\\d{1,2}) (?:ayrı |farklı |adet |tane |tek )?(?:[\\p{L}-]+ ){0,2}?)?${name}(?: (?:dosyası|belgesi|tablosu|özet|özeti|rapor|raporu|kopya|kopyası|sürümü))?(?: daha)? ${MAKES}`,
      "u",
    ),
  };
});
const FURTHER_TURKISH = /(?:^|\s)(?:ikinci|üçüncü|başka|daha)(?=\s)/u;
const TURKISH_DROP = /(?:gerek yok|boş ?ver|vazgeç|istemiyorum|iptal et|hazırlama|yapma)(?=\s*(?:$|[,.;!?]))/u;

function readTurkish(sentence: string, wanted: Counts) {
  // Turkish has its own lower case: I is ı, and İ is i.
  const text = sentence.toLocaleLowerCase("tr").trim();
  if (TURKISH_DROP.test(text)) {
    for (const { kind } of TURKISH) if (new RegExp(`${START}(?:${KINDS[kind].turkish})`, "u").test(text)) wanted.delete(kind);
    return;
  }
  for (const { kind, as, both, into, made } of TURKISH) {
    const object = made.exec(text);
    if (!object && !as.test(text) && !both.test(text) && !into.test(text)) continue;
    const said = object?.[1];
    const n = !said || kind === "presentation" ? 1 : /^\d/.test(said) ? countOf(said) : TURKISH_NUMBERS.indexOf(said) + 1;
    const before = wanted.get(kind) ?? 0;
    // "Bir PDF daha", "ikinci bir PDF": on top of those before.
    wanted.set(kind, object && FURTHER_TURKISH.test(object[0]) ? Math.min(10, before + 1) : Math.max(1, n, before));
  }
}

/**
 * What the owner ordered and has not taken back, from the question and what they added, in order. A kind
 * stands as often as they asked for separate files of it.
 */
export function requestedOutputs(requests: readonly string[]): Deliverable[] {
  const wanted: Counts = new Map();
  for (const { sentence, wishes } of requests.flatMap((request) => sentencesOf(request).map((sentence) => ({ sentence, wishes: !request.includes("?") })))) {
    // Words in quotation marks are somebody else's, or a clause.
    const own = sentence.replace(/["“„][^"”“\n]*["”“]/gu, " … ");
    if (DROP_ALL.test(own)) wanted.clear();
    readEnglish(own, wanted, wishes);
    readTurkish(own, wanted);
  }
  return [...wanted].flatMap(([kind, n]) => Array<Deliverable>(n).fill(kind));
}

export const provides = (kind: Deliverable, name: string): boolean =>
  (KINDS[kind].endings as readonly string[]).includes(extname(name).toLowerCase());

/**
 * The orders that no file answers. Each file answers one, and versions of one file are one. A kind with
 * the fewest endings chooses first, so that a CSV goes to whoever asked for a CSV.
 */
export function unanswered(wanted: readonly Deliverable[], files: readonly { name: string; family: string }[], charts: number): Deliverable[] {
  const left = [...new Map(files.map((file) => [file.family, file])).values()];
  let pictures = charts;
  return wanted
    .map((kind, order) => ({ kind, order }))
    .sort((a, b) => KINDS[a.kind].endings.length - KINDS[b.kind].endings.length)
    .filter(({ kind }) => {
      if (kind === "chart" && pictures > 0) {
        pictures -= 1;
        return false;
      }
      const at = left.findIndex(({ name }) => provides(kind, name));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    })
    .sort((a, b) => a.order - b.order)
    .map(({ kind }) => kind);
}

/** The answer ends by asking what exactly it should make. Offering something more is no such question,
 * nor is asking for leave. */
export function asksWhatToMake(answer: string): boolean {
  const last = sentencesOf(answer).at(-1)?.trim() ?? "";
  return (
    /\?["”')*_]*$/u.test(last) &&
    !/\b(?:also|as well|else|another|anything|in addition|too)\b|\b(?:ayrıca|başka)\b/iu.test(last) &&
    /\b(?:which|what|who|whose|where|how (?:many|long|should)|should (?:it|the|they)|do you (?:want|prefer|need) (?:it|the|this|them))\b|(?:^|\s)(?:hangi|kaç|nasıl|kimin|ne tür|hangisi)/iu.test(last)
  );
}
