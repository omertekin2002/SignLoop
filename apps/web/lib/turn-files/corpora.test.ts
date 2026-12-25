import { expect, it } from "vitest";
import { asksWhatToMake, requestedOutputs, unanswered } from "./deliverables";
import { REALISTIC_REQUESTS } from "./requests-realistic";
import { RECHECKED_REQUESTS } from "./requests-rechecked";
import { THIRD_REVIEW_REQUESTS } from "./requests-third-review";
import { REVIEWED_REQUESTS, type LabelledRequest } from "./requests-reviewed";

// A false hit marks a good reply as unfinished, so none is allowed. A miss only means that a missing file
// is not noticed; the ones known are named here, and a new one fails.
const MISSED = [
  "Redo the invoice with the new VAT rate and send me the PDF.",
  // "Can I get a PDF of the judgment?" is a question about a court. Nothing tells them apart.
  "Can I get a PDF of the final wording?",
  "Save the table as CSV, and also write up the summary in a Word document.",
  "Listeyi CSV formatında indirebileceğim şekilde paylaş.",
  "Raporu PDF, ham verileri de Excel olarak hazırla.",
];

const read = ([kinds, words]: LabelledRequest) => {
  const wanted = kinds ? kinds.split(",").sort() : [];
  const found: string[] = requestedOutputs(words.split("|")).sort();
  const left = [...wanted];
  const wrong = found.filter((kind) => {
    const at = left.indexOf(kind);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
  return { words, wrong, missed: left };
};

it.each([
  ["reviewed", REVIEWED_REQUESTS],
  ["realistic", REALISTIC_REQUESTS],
  ["rechecked", RECHECKED_REQUESTS],
  ["third review's", THIRD_REVIEW_REQUESTS],
])("finds no file in the %s requests that was not asked for", (_, requests) => {
  const all = requests.map(read);
  expect(all.filter(({ wrong }) => wrong.length)).toEqual([]);
  expect(all.filter(({ missed, words }) => missed.length && !MISSED.includes(words))).toEqual([]);
});

it("reads the words around a file's name", () => {
  for (const text of [
    "Give me the gist in a word",
    "Give me one word for this",
    "Write a 200 word summary",
    "Write a clause for a plot of land",
    "Can you give me a chart of accounts clause?",
    "Write a contract for building a deck",
    "Bir grafik tasarım teklifi hazırla",
    "I need a PDF. Is that what clause 4 says?",
    "I need a deck.",
    "I need a PDF of the signed lease before I can pay.",
    "We need a Word version of their terms.",
    "I want a PDF of the lease from the landlord.",
    "Write an email with the PDF attached",
  ])
    expect(requestedOutputs([text]), text).toEqual([]);
  expect(requestedOutputs(["I need a PDF of the final terms."])).toEqual(["pdf"]);
  expect(requestedOutputs(["Make two charts and a PDF"]).sort()).toEqual(["chart", "chart", "pdf"]);
});

it("gives each file to one request, and counts versions of a file once", () => {
  const file = (name: string, family = name) => ({ name, family });
  expect(unanswered(["pdf", "pdf"], [file("a.pdf")], 0)).toEqual(["pdf"]);
  expect(unanswered(["pdf", "pdf"], [file("a.pdf", "f"), file("a.pdf", "f")], 0)).toEqual(["pdf"]);
  expect(unanswered(["pdf", "pdf"], [file("a.pdf"), file("b.PDF")], 0)).toEqual([]);
  expect(unanswered(["spreadsheet", "csv"], [file("a.csv")], 0)).toEqual(["spreadsheet"]);
  expect(unanswered(["spreadsheet", "csv"], [file("a.csv"), file("b.xlsx")], 0)).toEqual([]);
  expect(unanswered(["chart", "presentation"], [file("a.pdf")], 1)).toEqual(["presentation"]);
});

it("takes only a question about the work as a reason to wait", () => {
  for (const text of ["Which columns do you want?", "Should the report cover 2025?", "Hangi yılı kapsasın?"]) expect(asksWhatToMake(text), text).toBe(true);
  for (const text of ["Here it is. Would you also like a chart?", "Anything else?", "Başka ne istersiniz?"]) expect(asksWhatToMake(text), text).toBe(false);
});
