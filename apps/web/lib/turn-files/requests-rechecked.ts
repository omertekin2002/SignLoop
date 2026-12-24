import type { LabelledRequest } from "./requests-reviewed";

// 27 requests from a second independent review, which wrote them without seeing the rules. As in the
// other corpora, none is ever edited to suit a rule.

export const RECHECKED_REQUESTS: readonly LabelledRequest[] = [
  ["", "Can you explain how to make a PDF accessible to screen readers?"],
  ["", "Does the vendor have to provide a CSV every month?"],
  ["", "Please summarize the PDF in three bullets here."],
  ["", "We need to send a PDF tomorrow. What should it include?"],
  ["", "I tried to generate a spreadsheet but it failed. Why?"],
  ["", "If I ask you to create a Word document later, will you retain the metadata?"],
  ["", "Draft a clause requiring the supplier to deliver a PDF copy."],
  ["", "Do not create a PDF or spreadsheet, just paste the figures here."],
  ["", "Show me the Python code to write a CSV without the index column."],
  ["", "Please create a list of issues in the attached PDF."],
  ["", "Sözleşmedeki PDF teslim şartını açıklar mısın?"],
  ["", "Bana PDF hazırlama, cevabı buraya yaz."],
  ["", "Excel dosyası nasıl oluşturulur?"],
  ["", "PDF dosyasını okuyup burada kısaca özetle."],
  ["", "Müşteri Excel dosyası istiyor. Buna hakkı var mı?"],
  ["", "Bir PDF hazırlamak zorunda mıyım?"],
  ["pdf", "Can I get a PDF of the final wording?"],
  ["csv", "Export these invoices as a CSV, please."],
  ["word,pdf", "Please send me both a Word document and a PDF of the revised draft."],
  ["spreadsheet", "Put the payment schedule into an Excel workbook for me."],
  ["pdf", "I'd like the revised agreement as a downloadable PDF."],
  ["pdf", "Özeti PDF olarak paylaşır mısın?"],
  ["spreadsheet", "Vadeleri bir Excel tablosuna aktar."],
  ["csv", "Bana indirilebilir bir CSV hazırla."],
  ["word,pdf", "Hem Word hem de PDF olarak gönderir misin?"],
  ["pdf", "Bu metni PDF'ye dönüştür."],
  ["", "Summarize the payment terms in a PDF I uploaded yesterday."],
];
