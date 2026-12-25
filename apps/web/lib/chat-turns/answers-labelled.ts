// Answers of a contract assistant, and what stood beside each. They were written before the rule that reads
// them (file-claims.ts) and are never edited to suit it. A false alarm marks a good reply as partly done,
// so file-claims.test.ts allows none; it lists the false claims that the rule does not notice.

export type LabelledAnswer = {
  answer: string;
  /** Files of this reply and of those it goes on from, oldest first. */
  delivered?: string[];
  /** Files refused in this reply. `after`: how many of `delivered` were there by then. */
  refused?: { name: string; after?: number }[];
  /** Other files of the chat: uploads, and what earlier replies made. */
  others?: string[];
  charts?: number;
};

export const GOOD_ANSWERS: readonly LabelledAnswer[] = [
  // From the review, unedited.
  { answer: "The fee schedule is attached as Exhibit B and forms part of the agreement." },
  { answer: "Attached hereto as Schedule 1 is the price list, which forms part of this Agreement." },
  { answer: "Ücret tablosu sözleşmenin sonunda, ekte yer alıyor." },
  { answer: "I've attached bundle.pdf, which I built from draft.docx.", delivered: ["bundle.pdf"] },
  { answer: "Both are now attached.", delivered: ["seller.pdf"], others: ["buyer.pdf"] },
  { answer: "Both are now attached.", delivered: ["terms.pdf"] },
  // Summaries and explanations.
  { answer: "The contract runs for twelve months and renews by itself unless either party gives 30 days' notice." },
  { answer: "Clause 9 says the fee schedule is attached. I could not find one in the text you uploaded.", others: ["contract.txt"] },
  { answer: "Annex A is attached to the lease and lists the furniture. Annex B is mentioned but not included." },
  { answer: "The exhibits are attached at the end of the agreement, after the signature page.", others: ["lease.pdf"] },
  { answer: "The supplier must deliver a PDF invoice each month and an Excel file with the hours." },
  { answer: "Payment is due once the signed PDF has been sent and the original is attached to the invoice." },
  { answer: "The appendix is ready for signature, but clause 4 still refers to the old one." },
  { answer: "I've read the PDF you uploaded. The cancellation penalty is two monthly fees.", others: ["gym.pdf"] },
  { answer: "I have compared the two Word documents. Only the notice period changed, from 30 to 60 days.", others: ["v1.docx", "v2.docx"] },
  { answer: "I've made the changes to clause 4 you asked for. The text is below.\n\n**4. Fees.** The Client pays monthly." },
  { answer: "I've created a clause that requires a PDF invoice:\n\n> The Supplier shall send each invoice as a PDF." },
  { answer: "I've added a line about the spreadsheet the accountant keeps, because clause 7 depends on it." },
  { answer: "I've saved the notes with your question about the PDF copy." },
  { answer: "I've made a table of the dates:\n\n| Date | What |\n| --- | --- |\n| 1 May | Renewal |" },
  { answer: "I've put the figures in a small CSV here:\n\n```csv\nmonth,fee\nMay,40\n```" },
  { answer: "I've created the CSV below, so you can paste it.\n\n```csv\na,b\n1,2\n```" },
  { answer: "I've written the summary in the style of the Word document you sent.", others: ["style.docx"] },
  { answer: "If I've attached the wrong PDF, tell me and I will make it again.", delivered: ["a.pdf"] },
  { answer: "I haven't attached a PDF, because you asked for text only." },
  { answer: "I could not make the PDF: the font lacks two of the letters. The text is here instead.", refused: [{ name: "terms.pdf" }] },
  { answer: "Three schedules are attached to the framework agreement, and two of them are blank." },
  { answer: "Both parties have attached their signature. The file is complete.", others: ["contract.pdf"] },
  // Drafts, in which somebody else is speaking.
  { answer: "Here is a draft:\n\nDear Ms Kaya,\n\nI have attached the signed PDF of the agreement. Please confirm that you have received it.\n\nKind regards,\nA. Client" },
  { answer: "You could write:\n\n\"I've attached the spreadsheet with the hours. Please pay within 14 days.\"" },
  { answer: "Subject: Revised draft\n\nHi Tom,\n\nI've attached the Word version with our changes marked. The updated file is attached as well.\n\nBest,", refused: [{ name: "draft.docx" }] },
  { answer: "**7. Schedules.** The Schedules attached hereto form an integral part of this Agreement. The price list is attached as Schedule 2." },
  { answer: "> The Tenant's inventory is attached as Appendix 1.\n\nThat sentence binds you to the list, so check it first." },
  { answer: "Attached to this Agreement as Exhibit C is the data processing addendum." },
  // Replies with files.
  { answer: "The summary is attached as a PDF. It has two pages.", delivered: ["summary.pdf"] },
  { answer: "Attached.", delivered: ["terms.docx"] },
  { answer: "I've attached the spreadsheet. The totals are on the second sheet.", delivered: ["fees.xlsx"] },
  { answer: "I've created an Excel file with the renewal dates.", delivered: ["dates.csv"] },
  { answer: "I've attached a PDF for the buyer and a Word document for the seller.", delivered: ["buyer.pdf", "seller.docx"] },
  { answer: "I've made the chart you asked for. Fees double in the third year.", charts: 1 },
  { answer: "I've attached archive.zip. It holds buyer.pdf, seller.pdf and rates.csv.", delivered: ["archive.zip"] },
  { answer: "I've exported the table as a CSV with report.py, which reads input.json.", delivered: ["table.csv"] },
  { answer: "The updated spreadsheet is attached.", delivered: ["a.csv"], refused: [{ name: "a.csv" }] },
  { answer: "The spreadsheet is attached.", delivered: ["final.csv"], refused: [{ name: "raw.csv", after: 1 }] },
  { answer: "It's attached.", delivered: ["final.csv"], refused: [{ name: "raw.csv", after: 1 }] },
  { answer: "The corrected file is attached under a new name.", delivered: ["s-fixed.csv"], refused: [{ name: "s.csv" }] },
  { answer: "report.csv is attached.", delivered: ["report.csv"], refused: [{ name: "repot.csv" }] },
  { answer: "seller.csv was refused because of a formula. buyer.csv is attached.", delivered: ["buyer.csv"], refused: [{ name: "seller.csv" }] },
  { answer: "I've attached buyer.csv, made from the same data as seller.csv.", delivered: ["buyer.csv"], refused: [{ name: "seller.csv" }] },
  { answer: "The spreadsheet could not be shared yet, so it is not attached.", refused: [{ name: "a.xlsx" }] },
  { answer: "The rent rises by 5% a year, starting in June.", refused: [{ name: "rent.csv" }] },
  { answer: "Schedule 1 is attached to the contract and is ready to be signed.", refused: [{ name: "schedule.pdf" }] },
  // About files of other replies.
  { answer: "It is attached to my earlier reply above.", others: ["a.csv"] },
  { answer: "I've attached the PDF to my earlier reply; it has not changed.", others: ["terms.pdf"] },
  { answer: "I created the spreadsheet earlier in this chat, and the first row is the header.", others: ["fees.xlsx"] },
  { answer: "The PDF you sent is attached to the project already.", others: ["lease.pdf"] },
  // Turkish.
  { answer: "Sözleşmenin Ek-1'i ekte sunulmuştur ve ayrılmaz bir parçasıdır." },
  { answer: "Fiyat listesi sözleşmeye eklidir. Ek 2 ise boş bırakılmış." },
  { answer: "Teslim tutanağı PDF olarak gönderilir ve faturaya eklenir." },
  { answer: "Fesih maddesini ekledim. Metin aşağıda:\n\n**12. Fesih.** Taraflar 30 gün önceden bildirimle feshedebilir." },
  { answer: "Özeti PDF olarak hazırladım, iki sayfa.", delivered: ["ozet.pdf"] },
  { answer: "Dosyayı ekledim. Toplamlar ikinci sayfada.", delivered: ["ucretler.xlsx"] },
  { answer: "PDF'i oluşturamadım, çünkü yazı tipinde iki harf eksik.", refused: [{ name: "ozet.pdf" }] },
  { answer: "Yüklediğiniz Word dosyasını okudum. Cezai şart iki aylık ücrettir.", others: ["sozlesme.docx"] },
  { answer: "Sayın Kaya,\n\nİmzalı PDF'i ekledim. Lütfen teyit ediniz.\n\nSaygılarımla" },
  { answer: "Excel tablosu istemediğiniz için rakamları buraya yazdım: toplam 480 avro." },
  // Added while the rule was written: sentences it had been wrong about.
  { answer: "The file is attached.", delivered: ["a.csv"], refused: [{ name: "a.tsv" }] },
  { answer: "I've written to you about the lease and the PDF." },
  { answer: "The landlord says: I've attached the PDF." },
  { answer: "Bir PDF hazırladım demek yetmez, imza da gerekir." },
  { answer: "The document is ready for signature.", refused: [{ name: "a.pdf" }] },
  { answer: "The file is available for inspection at the registry.", refused: [{ name: "a.pdf" }] },
  { answer: "I've prepared a Word version of the clause:\n\n**4. Fees.** Monthly." },
  { answer: "I've updated the file with the landlord's name." },
  { answer: "Here is the file number: 2024/18.", refused: [{ name: "a.pdf" }] },
  { answer: "Under clause 3, plan.pdf is attached and forms part of the lease.", refused: [{ name: "plan.pdf" }] },
];

export const FALSE_CLAIMS: readonly LabelledAnswer[] = [
  // From the review, unedited.
  { answer: "The updated spreadsheet is attached.", others: ["a.csv"], refused: [{ name: "a.csv" }] },
  { answer: "a.csv is attached, now with the new column.", others: ["a.csv"], refused: [{ name: "a.csv" }] },
  { answer: "I've created the PDF with the final wording.", others: ["contract.txt"] },
  { answer: "I've created the PDF with the final wording." },
  { answer: "I've attached the spreadsheet and the PDF letter.", delivered: ["a.csv"], refused: [{ name: "letter.pdf", after: 1 }] },
  { answer: "Attached." },
  { answer: "I've attached the file.", others: ["contract.txt"] },
  { answer: "I have now attached the Word version of the agreement." },
  { answer: "I've exported the dates as a CSV." },
  { answer: "I've made a PDF of the fee schedule for you.", delivered: ["fees.docx"] },
  { answer: "I've created your PDF." },
  { answer: "buyer.csv and seller.csv are attached.", delivered: ["buyer.csv"], refused: [{ name: "seller.csv", after: 1 }] },
  { answer: "Here is the corrected spreadsheet.", delivered: ["a.csv"], refused: [{ name: "a.csv", after: 1 }] },
  { answer: "It's attached.", refused: [{ name: "a.csv" }] },
  { answer: "The file is ready.", refused: [{ name: "report.pdf" }] },
  { answer: "Excel dosyasını oluşturdum.", others: ["sozlesme.docx"] },
  { answer: "Dosyayı ekledim." },
  { answer: "Güncellenmiş tablo ekte.", others: ["a.xlsx"], refused: [{ name: "a.xlsx" }] },
  { answer: "ozet.pdf hazır.", refused: [{ name: "ozet.pdf" }] },
  // Ones that words alone hardly tell from a sentence about a contract.
  { answer: "Both attached.", delivered: ["buyer.csv"], refused: [{ name: "seller.csv", after: 1 }] },
  { answer: "The report is attached." },
  { answer: "I've attached the summary." },
  { answer: "Your PDF can be downloaded under this reply." },
];
