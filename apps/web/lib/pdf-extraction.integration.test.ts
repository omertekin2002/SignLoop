import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  concatTransformationMatrix,
  drawObject,
  PDFDocument,
  PDFName,
  PDFString,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type PDFPage,
} from "pdf-lib";
import { getDocumentProxy } from "unpdf";
import { describe, expect, it } from "vitest";
import { largestPageRaster } from "./pdf-rasters";
import { extractTextFromPdf } from "./text-extraction";
import { getExtractionWarning } from "./upload-pipeline";

const OCR_TEXT = "Termination fee: 250 USD Notice period: 30 days";

// A tiny, one-page Quartz PDF. Keep this as bytes so the test exercises the real unpdf/PDF.js
// boundary rather than the mocked extraction guard suite.
const PDF_FIXTURE_BASE64 =
  "JVBERi0xLjMKJcTl8uXrp/Og0MTGCjMgMCBvYmoKPDwgL0ZpbHRlciAvRmxhdGVEZWNvZGUgL0xlbmd0aCAxMSA+PgpzdHJlYW0KeAErVAgEAAHnAOMKZW5kc3RyZWFtCmVuZG9iagoxIDAgb2JqCjw8IC9UeXBlIC9QYWdlIC9QYXJlbnQgMiAwIFIgL1Jlc291cmNlcyA0IDAgUiAvQ29udGVudHMgMyAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL1Byb2NTZXQgWyAvUERGIF0gPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9NZWRpYUJveCBbMCAwIDYxMiA3OTJdIC9Db3VudCAxIC9LaWRzIFsgMSAwIFIgXSA+PgplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjYgMCBvYmoKPDwgL0NyZWF0aW9uRGF0ZSAoRDoyMDI2MDcxMTE0MjExN1owMCcwMCcpIC9Qcm9kdWNlciAobWFjT1MgVmVyc2lvbiAyNi4zLjEgXChhXCkgXChCdWlsZCAyNUQ3NzEyODBhXCkgUXVhcnR6IFBERkNvbnRleHQpCi9Nb2REYXRlIChEOjIwMjYwNzExMTQyMTE3WjAwJzAwJykgPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDEwNCAwMDAwMCBuIAowMDAwMDAwMjIzIDAwMDAwIG4gCjAwMDAwMDAwMjIgMDAwMDAgbiAKMDAwMDAwMDE4NCAwMDAwMCBuIAowMDAwMDAwMzA2IDAwMDAwIG4gCjAwMDAwMDAzNTUgMDAwMDAgbiAKdHJhaWxlcgo8PCAvU2l6ZSA3IC9Sb290IDUgMCBSIC9JbmZvIDYgMCBSIC9JRCBbIDw0ZmU2ZTdkMzU2YjliMmIxYWJhMGYxZmRlMDMxZDUzOD4KPDRmZTZlN2QzNTZiOWIyYjFhYmEwZjFmZGUwMzFkNTM4PiBdID4+CnN0YXJ0eHJlZgo1MjkKJSVFT0YK";

/** Build a synthetic annotation without using any uploaded customer documents. */
function addPdfAnnotation(
  document: PDFDocument,
  page: PDFPage,
  subtype: string,
  text: string,
  y: number,
  flags = 4,
): void {
  const annotation = document.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of(subtype),
    Rect: [40, y, 430, y + 24],
    Contents: PDFString.of(text),
    DA: PDFString.of("/Helv 12 Tf 0 g"),
    F: flags,
  });
  page.node.addAnnot(document.context.register(annotation));
}

describe("real PDF extraction", () => {
  it("passes owned Uint8Array data to PDF.js without detaching the upload buffer", async () => {
    const source = Buffer.from(PDF_FIXTURE_BASE64, "base64");
    const original = Buffer.from(source);

    const result = await extractTextFromPdf(source);

    expect(["pdf_parse", "pdf_scanned"]).toContain(result.method);
    expect(source.equals(original)).toBe(true);
    expect(source.length).toBeGreaterThan(0);
  });

  it("flags an image-only page between text pages and keeps the text layer", async () => {
    // Synthetic three-page PDF; page 2 is a raster with no text (fixtures/README.md).
    const source = await readFile(
      new URL("./fixtures/pdf-scanned-middle-page.pdf", import.meta.url),
    );

    const result = await extractTextFromPdf(source);

    expect(result).toEqual({
      text:
        "MASTER SERVICES AGREEMENT " +
        "1. Services. The Supplier will provide the services described in Schedule A. " +
        "2. Fees. The Customer will pay the fees in Schedule B within thirty days of invoice. " +
        "3. Term. This Agreement starts on the Effective Date and lasts twelve months. " +
        "4. Termination. Either party may terminate on sixty days written notice.",
      method: "pdf_parse",
      pageCount: 3,
      confidence: 66,
      sparseTextPages: [2],
      // The 8×8 raster is too small to hold content, so the page is classified blank.
      unreadPageReasons: [{ page: 2, reason: "blank" }],
    });
  });

  it("keeps a short cover page's selectable text while flagging the page as sparse", async () => {
    // Synthetic three-page text PDF; page 1 carries only "EXHIBIT A" (fixtures/README.md).
    const source = await readFile(
      new URL("./fixtures/pdf-short-cover-page.pdf", import.meta.url),
    );

    const result = await extractTextFromPdf(source);

    expect(result).toEqual({
      text:
        "EXHIBIT A " +
        "SCHEDULE OF SERVICES " +
        "1. Scope. The Supplier will host and maintain the Customer portal. " +
        "2. Support. The Supplier will answer support requests within one business day. " +
        "3. Fees. The Customer will pay a monthly fee of 2,000 USD in advance. " +
        "4. Termination. Either party may end this Exhibit on thirty days written notice.",
      method: "pdf_parse",
      pageCount: 3,
      confidence: 66,
      sparseTextPages: [1],
      // Nothing but its few words of text is drawn on the page.
      unreadPageReasons: [{ page: 1, reason: "blank" }],
    });
  });
  it("extracts visible FreeText values even when they are absent from the page text layer", async () => {
    const document = await PDFDocument.create();
    const page = document.addPage();
    page.drawText("Transfer funds to the IBAN written in the blank line below.", {
      x: 40,
      y: 730,
    });

    const syntheticIban = "TR000000000000000000000000";
    for (let index = 0; index < 3; index++)
      addPdfAnnotation(document, page, "FreeText", syntheticIban, 650 - index * 40);
    // Sticky-note comments are not visible field values and should not enter the document text.
    addPdfAnnotation(document, page, "Text", "Internal review comment", 350);
    // The display-intent read must exclude hidden annotations.
    addPdfAnnotation(document, page, "FreeText", "HIDDEN_PRIVATE_VALUE", 310, 2);

    const source = Buffer.from(await document.save());
    const original = Buffer.from(source);
    const result = await extractTextFromPdf(source);

    expect(result.text).toContain("Transfer funds to the IBAN");
    expect(result.text.match(/TR000000000000000000000000/g)).toHaveLength(3);
    expect(result.text).not.toContain("Internal review comment");
    expect(result.text).not.toContain("HIDDEN_PRIVATE_VALUE");
    expect(source.equals(original)).toBe(true);
  });

  it("includes populated text form fields and omits empty ones", async () => {
    const document = await PDFDocument.create();
    const page = document.addPage();
    page.drawText("Bank instruction with an account field.", { x: 40, y: 730 });

    const form = document.getForm();
    const account = form.createTextField("recipientAccount");
    account.setText("EXAMPLE-ACCOUNT-123");
    account.addToPage(page, { x: 40, y: 650, width: 250, height: 24 });
    const emptyField = form.createTextField("unfilledField");
    emptyField.addToPage(page, { x: 40, y: 600, width: 250, height: 24 });

    const source = Buffer.from(await document.save());
    const result = await extractTextFromPdf(source);

    expect(result.text).toContain("recipientAccount: EXAMPLE-ACCOUNT-123");
    expect(result.text).not.toContain("unfilledField");
  });
  it.each(["FreeText", "Widget", "Choice"])(
    "preserves a %s value when unrelated page text contains it",
    async (kind) => {
      const document = await PDFDocument.create();
      const page = document.addPage();
      page.drawText("Contract signed in 2026. Payment term (days):", {
        x: 40,
        y: 730,
      });
      // Test both a substring of an unrelated year and an exact value elsewhere.
      page.drawText("30", { x: 40, y: 700 });
      for (const [index, value] of ["20", "30"].entries()) {
        const y = 650 - index * 40;
        if (kind === "FreeText") {
          addPdfAnnotation(document, page, kind, value, y);
        } else {
          const form = document.getForm();
          const name = `paymentTermDays${index}`;
          if (kind === "Choice") {
            const field = form.createDropdown(name);
            field.addOptions([value]);
            field.select(value);
            field.addToPage(page, { x: 40, y, width: 250, height: 24 });
          } else {
            const field = form.createTextField(name);
            field.setText(value);
            field.addToPage(page, { x: 40, y, width: 250, height: 24 });
          }
        }
      }

      const result = await extractTextFromPdf(
        Buffer.from(await document.save()),
      );

      expect(result.text).toContain(
        kind === "FreeText"
          ? "Visible annotations: 20 | 30"
          : "Visible annotations: paymentTermDays0: 20 | paymentTermDays1: 30",
      );
    },
  );

  it.each(["FreeText", "Widget"])(
    "keeps a scanned-page warning with a one-character %s annotation",
    async (kind) => {
      const source = await readFile(
        new URL("./fixtures/pdf-scanned-middle-page.pdf", import.meta.url),
      );
      const document = await PDFDocument.load(source);
      const page = document.getPage(1);
      if (kind === "FreeText") {
        addPdfAnnotation(document, page, kind, "X", 650);
      } else {
        const field = document
          .getForm()
          .createTextField("Long internal field name that is not page text");
        field.setText("X");
        field.addToPage(page, { x: 40, y: 650, width: 250, height: 24 });
      }

      const result = await extractTextFromPdf(
        Buffer.from(await document.save()),
      );

      expect(result.text).toContain("Visible annotations:");
      expect(result).toMatchObject({
        method: "pdf_parse",
        confidence: 66,
        sparseTextPages: [2],
      });
    },
  );

  it("deduplicates only the annotation at the matching text-layer location", async () => {
    const document = await PDFDocument.create();
    const page = document.addPage();
    page.drawText("Agreement with two account fields below.", {
      x: 40,
      y: 730,
    });
    const value = "EXAMPLE-ACCOUNT-123";
    page.drawText(value, { x: 40, y: 660, size: 12 });
    addPdfAnnotation(document, page, "FreeText", value, 650);
    addPdfAnnotation(document, page, "FreeText", value, 610);

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result.text.split(value)).toHaveLength(3);
    expect(result.text).toContain(`Visible annotations: ${value}`);
  });

  it("reads a page that is only a raster of text with the bundled OCR engine", async () => {
    // Synthetic one-page PDF; the page is a 1275×1650 raster of known text (fixtures/README.md).
    const source = await readFile(
      new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
    );
    const original = Buffer.from(source);

    const result = await extractTextFromPdf(source);

    expect(result.text.replace(/\s+/g, " ")).toBe(OCR_TEXT);
    expect(result).toMatchObject({
      method: "pdf_ocr",
      confidence: 99,
      ocrPages: [1],
    });
    expect(result.ocrConfidence).toBeGreaterThan(80);
    expect(result.sparseTextPages).toBeUndefined();
    expect(source.equals(original)).toBe(true);
    expect(existsSync(path.join(process.cwd(), "eng.traineddata"))).toBe(false);
  }, 60_000);

  it("puts an OCR'd raster page's text between text-layer pages in page order", async () => {
    const raster = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    const document = await PDFDocument.create();
    const first = document.addPage();
    first.drawText(
      "1. Services. The Supplier will provide the services in Schedule A.",
      { x: 40, y: 730, size: 11 },
    );
    const [scanned] = await document.copyPages(raster, [0]);
    document.addPage(scanned);
    const last = document.addPage();
    last.drawText(
      "3. Term. This Agreement lasts twelve months from the Effective Date.",
      { x: 40, y: 730, size: 11 },
    );

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result.text.replace(/\s+/g, " ")).toBe(
      "1. Services. The Supplier will provide the services in Schedule A. " +
        `${OCR_TEXT} ` +
        "3. Term. This Agreement lasts twelve months from the Effective Date.",
    );
    expect(result).toMatchObject({
      method: "pdf_ocr",
      confidence: 99,
      ocrPages: [2],
    });
    expect(result.sparseTextPages).toBeUndefined();

    const warning = getExtractionWarning({
      method: result.method,
      confidence: result.confidence ?? null,
      sparseTextPages: result.sparseTextPages,
      ocrPages: result.ocrPages,
      ocrConfidence: result.ocrConfidence,
    });
    expect(warning).toMatch(/^Page 2 was read by OCR/);
    expect(warning).not.toMatch(/missing|little or no selectable text/i);
  }, 60_000);

  it("reads a black-and-white (1-bit) scanned page", async () => {
    // Threshold the fixture's raster to one bit per pixel, the usual form of office scans.
    const fixture = await getDocumentProxy(
      new Uint8Array(
        await readFile(
          new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
        ),
      ),
    );
    const raster = await largestPageRaster(fixture, 1, () => true);
    await fixture.destroy();
    const { width, height, channels, data } = raster!;
    const rowBytes = Math.ceil(width / 8);
    const bits = new Uint8Array(rowBytes * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        if (data[(y * width + x) * channels]! >= 128)
          bits[y * rowBytes + (x >> 3)]! |= 0x80 >> (x & 7);

    const document = await PDFDocument.create();
    const page = document.addPage([612, 792]);
    const image = document.context.flateStream(bits, {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ColorSpace: "DeviceGray",
      BitsPerComponent: 1,
    });
    page.node.setXObject(PDFName.of("Scan"), document.context.register(image));
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(612, 0, 0, 792, 0, 0),
      drawObject("Scan"),
      popGraphicsState(),
    );

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result.text.replace(/\s+/g, " ")).toBe(OCR_TEXT);
    expect(result).toMatchObject({ method: "pdf_ocr", ocrPages: [1] });
  }, 60_000);

  it("does not OCR text hidden under a whiteout box and keeps the page flagged", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    document.getPage(0).drawRectangle({
      x: 0,
      y: 0,
      width: 612,
      height: 792,
      color: rgb(1, 1, 1),
    });

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result).toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 1,
      confidence: 0,
      sparseTextPages: [1],
      unreadPageReasons: [{ page: 1, reason: "image_unusable" }],
    });
  });

  it("does not OCR a raster that the page's crop box cuts off and keeps the page flagged", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    // The page shows one point of the raster's corner; none of its text is visible.
    document.getPage(0).setCropBox(0, 0, 1, 1);

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result).toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 1,
      confidence: 0,
      sparseTextPages: [1],
      unreadPageReasons: [{ page: 1, reason: "image_unusable" }],
    });
  });

  it("does not OCR text under a thick line drawn over it and keeps the page flagged", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    // A stroke as tall as the page: it covers the raster the way a marker covers a clause.
    document.getPage(0).drawLine({
      start: { x: 0, y: 396 },
      end: { x: 612, y: 396 },
      thickness: 792,
      color: rgb(0, 0, 0),
    });

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result).toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 1,
      confidence: 0,
      sparseTextPages: [1],
      unreadPageReasons: [{ page: 1, reason: "image_unusable" }],
    });
  });

  it("does not OCR a raster painted with no opacity and keeps the page flagged", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    // Wrap the page's content in a graphics state with fill opacity 0: the page shows nothing.
    const page = document.getPage(0);
    const state = page.node.newExtGState(
      "Hidden",
      document.context.obj({ Type: "ExtGState", ca: 0 }),
    );
    page.node.wrapContentStreams(
      document.context.register(
        document.context.stream(`q ${state.asString()} gs`),
      ),
      document.context.register(document.context.stream("Q")),
    );

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result).toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 1,
      confidence: 0,
      sparseTextPages: [1],
      unreadPageReasons: [{ page: 1, reason: "image_unusable" }],
    });
  });

  it("keeps a page flagged when its scan is over the image pixel limit, even beside a readable raster", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    // A 5001×5000 black-and-white scan (25,005,000 pixels): PDF.js leaves it out of the page, so
    // without the strict check the fixture's own raster would be read as the whole page.
    const page = document.getPage(0);
    const scan = document.context.flateStream(
      new Uint8Array(Math.ceil(5001 / 8) * 5000),
      {
        Type: "XObject",
        Subtype: "Image",
        Width: 5001,
        Height: 5000,
        ColorSpace: "DeviceGray",
        BitsPerComponent: 1,
      },
    );
    page.node.setXObject(PDFName.of("Big"), document.context.register(scan));
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(612, 0, 0, 792, 0, 0),
      drawObject("Big"),
      popGraphicsState(),
    );

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result).toEqual({
      text: "",
      method: "pdf_scanned",
      pageCount: 1,
      confidence: 0,
      sparseTextPages: [1],
      // The strict reading shows PDF.js left the over-limit scan out, so nothing is said of the page.
      unreadPageReasons: [{ page: 1, reason: "unknown" }],
    });
  });

  it("keeps a scanned page's own selectable text, such as a stamp, with its OCR text", async () => {
    const document = await PDFDocument.load(
      await readFile(
        new URL("./fixtures/pdf-ocr-raster-page.pdf", import.meta.url),
      ),
    );
    document.getPage(0).drawText("VOID", { x: 40, y: 40, size: 10 });

    const result = await extractTextFromPdf(Buffer.from(await document.save()));

    expect(result.text.replace(/\s+/g, " ")).toBe(`VOID ${OCR_TEXT}`);
    expect(result).toMatchObject({ method: "pdf_ocr", ocrPages: [1] });
  }, 60_000);
});
