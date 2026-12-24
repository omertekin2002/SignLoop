# Owner-approved sandbox toolset

**revised 24 December 2026 · Status: initial manifest, built as the first image ([results](#the-image-as-built)) · [Plan §5.6](unified-agent-chat-plan.md#56-image-and-the-owner-approved-manifest)**

The manifest is the fixed list of Python packages, command-line programs, models, fonts and other data that may run inside the computation sandbox. It lives in the repository as a versioned file and is reviewed like code. Each approved change builds a new image. The image digest is pinned in code and checked when each sandbox is created. The sandbox has no network or installer. Model-written Python still runs under the [enforcement limits](unified-agent-chat-plan.md#57-enforcement-layers-and-their-limits). The owner approves every addition, removal or version change. This initial list was settled on 19 December 2026 from the six research areas and the two fact-checks. Duplicate names keep the tier the fact-checks chose.

## Base runtime

Pin CPython 3.14, standard GIL. The current sandbox image is `vercel/sandbox/universal` (Ubuntu 26.04). `runtime.ts` runs `/usr/bin/python3`. Vercel documents that image as Ubuntu with Python 3.14. Amazon Linux applies only to the legacy `al-` tags. The Ubuntu package candidate is 3.14.4-1ubuntu0.2 (published 8 September 2026). The managed `python:3.14` image is a separate build documented as 3.14.8. A November 2026 note said `universal:latest` would move to 3.15 on 16 December 2026; current image docs still say 3.14. Pin the digest and record the guest patch with `python3 -VV` at build time. Every core package has a CPython 3.14 wheel, an abi3 wheel, or a pure-Python wheel. Changing to 3.12 or 3.13 does not remove the one sdist-only core dependency (`docopt`).

Build the toolset `FROM` the pinned universal digest. Install Python packages into `/usr/local/lib/python3.14/dist-packages`. Use `pip install --ignore-installed` without `--prefix` ([spike](sandbox-spike.md#for-phase-8)). Keep every tool, model, tessdata file and font under `/usr`, because today's job chroot bind-mounts only `/usr`. Precompile bytecode at build time (`uv pip install --compile-bytecode` or `python3 -m compileall`). Jobs run with `-B` on a read-only `/usr`.

Remove the installers after the lock is installed: purge `python3-pip`, `pip`, `pip3`, `uv`, `uvx`, `python3.14-venv`, and the stdlib `ensurepip` package plus its bundled wheels. `python -m ensurepip` otherwise restores pip offline from those wheels. `setuptools` stays, because spaCy and thinc import it. It is not an installer once pip is gone.

Headless settings, set in-process because the launcher clears the environment with `env -i`:

- `MPLBACKEND=Agg` before importing `matplotlib.pyplot`. Set `text.usetex=False`.
- For each LibreOffice conversion, copy the read-only profile template under `/usr` to a fresh private, writable directory in the jail. Pass `-env:UserInstallation=file:///tmp/lo-<id>`. Apply the [conversion rules](#security-notes-for-the-toolset) in both the workspace and the separate preview image.
- Copy `fonts.conf` under `/usr` and set `FONTCONFIG_FILE`. Set `OMP_THREAD_LIMIT=1`, `OPENBLAS_NUM_THREADS=1` and `ORT_DISABLE_TELEMETRY=1` in the script. Pass `TIMEZONE` and `RELATIVE_BASE` to dateparser. Keep `n_jobs=1`.

Offline settings: `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `DO_NOT_TRACK=1`, no update checks, no `nltk.download`, no `spacy download`, no DuckDB extension autoinstall. Load models and schemas by absolute path under `/usr/share`.

Baked data:

- spaCy `en_core_web_sm-3.8.0` (12.8 MB, MIT, GitHub release wheel). No Turkish spaCy 3.8 model is approved.
- NLTK data in `/usr/share/nltk_data`: `punkt_tab` (includes Turkish and English), `stopwords` (includes Turkish), `cmudict`.
- Tesseract `eng`, `tur` and `osd` traineddata under `/usr/share/tesseract-ocr/5/tessdata`.
- Fonts with Turkish glyphs: Liberation, DejaVu core and mono, Noto core. Carlito and Caladea as metric-compatible substitutes for Calibri and Cambria. Embed a TTF for Turkish PDF text. The standard 14 PDF fonts lack ğşıİŞĞ.
- Zoneinfo for Europe/Istanbul and Europe/London. UTF-8 locale.

Before the first image ships, mount `/etc/libreoffice` read-only or relocate its configuration under `/usr`. Today the chroot mounts only `/usr`. Raise the jail's `/tmp` from 16 MiB to 1 GiB and `fsize` from 512 KiB to 256 MiB ([plan §5.3](unified-agent-chat-plan.md#53-vm-parameters)). Conversion jobs also need more than today's `nproc` 32, `nofile` 64 and 8 s CPU. Threads count against `nproc`. Measure and record the higher limits in the image smoke test.

## Extraction

Core items first.

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| pdfplumber (0.11.11) | Extract fee and payment tables. Find quotation boxes. Isolate headers, footers and signature blocks. | MIT | Pins pdfminer.six==20260107. Slow on long PDFs. |
| pdfminer.six (20260107) | Layout-aware text. Second reader for CID fonts. ocrmypdf uses it to detect existing text. | MIT | CMaps bundled. Pin explicitly. |
| pypdfium2 (5.15.2) | Independent text engine. Often maps Turkish şğıİ correctly. Render pages for OCR and redaction. | BSD-3-Clause OR Apache-2.0 | Bundled PDFium. Works without fontconfig. |
| pypdf (7.4.1, extra `crypto`) | Read metadata, form fields, comments, attachments and outlines. Detect encryption. | BSD-3-Clause | AES needs cryptography. 7.4.1 is two days old. |
| cryptography (51.0.1) | Open owner-password PDFs. Used by pypdf, pdfminer.six and pyHanko. | Apache-2.0 OR BSD-3-Clause | abi3 wheel. Keep the pin current. |
| docx2python (3.7.2) | Read footnotes, endnotes and comments with author and date. | MIT | Does not rebuild printed clause numbers such as 12.3(b). Read `w:lvlText` with lxml. |
| charset-normalizer (3.5.3) | Decode TXT and CSV in windows-1254, ISO-8859-9 or UTF-8. | MIT | Heuristic on very short files. Report the detected encoding. |
| python-magic (0.4.27) | Confirm a file is the type its extension claims. Tell DOCX from other ZIPs. | MIT | Needs libmagic, already in the base image. Load `libmagic.so.1` by path; the chroot has no `ld.so.cache`. |
| ftfy (6.3.1) | Repair mojibake such as `SÃ¶zleÅŸme` before matching. | Apache-2.0 | Keep the original text and quote from it. |

python-docx, lxml, openpyxl, pandas, numpy and Pillow are core and appear in later tables.

## OCR and PDF

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| cli:tesseract (Ubuntu 5.5.0-1build1; data eng+tur+osd 4.1.0) | OCR scanned contracts. `-l tur+eng` for bilingual pages. `osd` finds rotated pages. TSV gives word boxes. | Apache-2.0 | Needs tesseract-ocr-eng, tesseract-ocr-tur, tesseract-ocr-osd. Set `OMP_THREAD_LIMIT=1`. About 1–3 s per page per language at 300 dpi. |
| pytesseract (0.3.13) | OCR one page or crop. Flag low-confidence amounts and dates. | Apache-2.0 | Calls the tesseract CLI. Writes temporary images. Fact-check kept it core. |
| ocrmypdf (17.15.1) | Add a searchable text layer. `--sidecar` for quotable text. PDF/A-2b with `--pdfa-backend internal`. | MPL-2.0 | Needs Tesseract. Pass `--jobs 1`. v17 does not need Ghostscript. Do not use `--force-ocr` or `--clean-final` on evidence copies. |
| pikepdf (10.18.5, extra `pdfa`) | Repair, merge, split. Overlay Bates stamps. List attachments. `sanitize` removes JavaScript. Check PDF/A. | MPL-2.0 | Bundled qpdf. Form appearances cannot render Turkish ğşıİŞĞ. |
| cli:qpdf (Ubuntu 12.3.2-1) | `qpdf --check`, repair, `--pages` bundles, decrypt with a supplied password, `--json` structure dump. | Apache-2.0 | `--generate-appearances` turns Turkish letters into `?`. |
| cli:poppler-utils (Ubuntu 26.01.0-2ubuntu0.3) | `pdftotext -layout`, `pdftoppm`, `pdfinfo`, `pdfimages`, `pdfdetach`, `pdffonts`, `pdfsig`. | GPL-2.0-only OR GPL-3.0-only | Unmodified server-side use. Needs fonts and a `fonts.conf` under `/usr`. `pdfsig` checks digest integrity; trust needs an NSS database. |
| Pillow (13.0.0) | Paint redaction boxes. Crop and threshold scans. Thumbnails for quotations. | MIT-CMU | Keep the default `MAX_IMAGE_PIXELS` guard. |
| img2pdf (0.6.3) | Rebuild a PDF from page images after rasterize-and-redact. | LGPL-3.0-or-later | Lossless for JPEG. Used by ocrmypdf. |
| pyhanko (0.38.2) with pyhanko-certvalidator (0.33.1) | Check that a signed PDF is intact. Report coverage, later edits, signer and PAdES level. | MIT | Always `ValidationContext(trust_roots=[...], allow_fetching=False)`. Turkish Kamu SM roots are not baked. Do not put signing keys in the sandbox. |

## DOCX and document generation

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| python-docx (1.2.0) | Read and write DOCX. Build a decision brief. Add ordinary comments on body runs. | MIT | No high-level tracked changes, content controls or custom XML. Those stay lxml recipes. Pin exactly. |
| lxml (6.2.1) | Edit OOXML parts. Read `w:ins`/`w:del`. Rebuild printed clause numbers from `numbering.xml`. Bind custom XML to content controls. | BSD-3-Clause | Parse with `resolve_entities=False`, `no_network=True`, `load_dtd=False`, `huge_tree=False`. XSLT needs `XSLTAccessControl.DENY_ALL`. |
| Jinja2 (3.1.6) | Render bilingual notices and letter sections from validated variables. | BSD-3-Clause | Never compile a contract as a template. Use `StrictUndefined`. |
| docxtpl (0.20.2) | Fill party names, repeat obligation rows, include or drop renewal clauses. | LGPL-2.1-only | Escape XML. Tags split across Word runs can fail. Templates must have no macros. |
| redlines (0.6.2) | Markdown or HTML redline of two clause texts for the decision brief. | MIT | Not native Word tracked changes. Never install the `[levenshtein]` extra. |
| mistune (3.4.0) | Turn brief headings, lists and tables into Word blocks or HTML. | BSD-3-Clause | `escape=True`. No remote images. |
| reportlab (5.1.3) | Bates overlays, CONFIDENTIAL / GİZLİDİR stamps, exhibit covers. Draw Turkish form values with an embedded TTF. | BSD-3-Clause | Standard 14 fonts lack Turkish glyphs. Escape Paragraph markup. |
| fpdf2 (2.9.0) | Turkish stamps, indices and page labels. ocrmypdf draws the OCR text layer with it. | LGPL-3.0-only | Embed a baked TTF. |

## XML and schemas

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| xmlschema (4.3.2) | Validate XML against XSD 1.1, including Akoma Ntoso once the schema is baked. Convert validated XML to JSON. | MIT | Defaults are not defused. Use `defuse='always'` and `allow='sandbox'` or `'none'`. |
| elementpath (5.1.4) | XPath 2 expressions, date arithmetic, XSD 1.1 assertions. | MIT | Pure Python. Bound evaluation time. |
| defusedxml (0.7.1) | Safe stdlib parse of uploaded XML and customXml parts. | PSF-2.0 | Use `forbid_dtd=True`. Do not use deprecated `defusedxml.lxml`. |
| xmltodict (1.1.1) | Turn e-invoice or customXml data into JSON, and dicts back into simple XML. | MIT | Keep `disable_entities=True`. |
| jsonschema (4.26.0) | Validate structured obligations, payments, dates and findings before export. | MIT | Always pass an explicit `referencing.Registry`. The default registry fetches remote `$ref`s. |
| PyYAML (6.0.5) | Read YAML clause libraries and checklists. Write YAML summaries. | MIT | `safe_load` or `CSafeLoader` only. |

Bake OASIS Akoma Ntoso 3.0 XSD if cobalt is later approved. cobalt already bundles `akomantoso30.xsd`. LegalRuleML has no maintained Python library; use lxml plus baked schemas.

## Spreadsheets, slides and data

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| openpyxl (3.1.5) | Read fee schedules, formulas versus cached values, hidden sheets and comments. Write annotated copies. | MIT | No formula engine. `data_only` can be stale. Check ZIP sizes before open. |
| XlsxWriter (3.3.6) | Export obligation registers, fee breakdowns and renewal calendars. | BSD-2-Clause | `write_string` for untrusted data. Disable `strings_to_formulas` and `strings_to_urls`. |
| pandas (3.1.2) | Join fee tables, flag duplicate rows, build a deadline register. | BSD-3-Clause | Keep identifiers as strings. Use Decimal for money. |
| python-pptx (1.0.2) | Risk-committee slide deck. | MIT | Does not render slides. |
| numpy (2.5.5) | Day-count arrays and similarity scores. pandas and scikit-learn depend on it. | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | Core-only resolve selected 2.5.5. Approving presidio-analyzer later caps numpy below 2.5. |
| matplotlib (3.11.2) | Charts of indexed rent, cumulative payments and termination timelines. | Matplotlib license (PSF-derived) | Agg backend. Close figures. Bound size and DPI. |
| tabulate (0.10.0) | Side-by-side amounts and clause references in text reports. | MIT | Do not parse leading-zero IDs as numbers. |

python-pptx writes decks. To check the layout, the model converts the deck to PDF with `soffice` (Impress), renders slides to PNG under `/work/` with `pdftoppm` and inspects them with `view_image` ([plan §6.3](unified-agent-chat-plan.md#63-schemas)). Keep the longest side at most 2,000 px. Use Carlito, Caladea, Liberation or DejaVu to match the preview. Avoid external links and OLE objects.

## Legal text analysis

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| python-dateutil (4.0.0) | Notice and cure periods, end-of-month rules, renewal dates, payment `rrule`s. | BSD-3-Clause | 4.0 `isoparse` is stricter. |
| dateparser (1.5.1) | Parse "1 Ocak 2027" and "the 1st day of March 2027". `search_dates` in Turkish and English. | BSD-3-Clause | Require >=1.5.1. Pass `languages=['tr','en']`, `DATE_ORDER='DMY'`, a fixed `RELATIVE_BASE`. |
| holidays (0.111) | UK (GB subdiv ENG) and Turkish business-day deadlines, including half-day arife. | MIT | Does not model adli tatil (20 July–31 August) or bridge days. |
| Babel (2.19.0) | Parse `1.250.000,50` as tr_TR and `1,250,000.50` as en_GB. Format ₺ and £. | BSD-3-Clause | CLDR data bundled. |
| num2words (0.5.14) | Check "five thousand pounds (£5,000)" and Turkish amount-in-words. | LGPL-2.1 | Depends on sdist-only docopt. Turkish amounts below 1 lira return `bedelsiz`. Joined words need space normalisation. |
| RapidFuzz (4.0.1) | Check that a quotation appears in the contract. Match clauses, parties and defined terms. | MIT | 4.0 is two days old and breaking. Research suggested 3.14.7 if the image is frozen immediately. Turkish I/ı needs a casing helper. |
| diff-match-patch (20241021) | Character-level redlines. Locate a quotation near an expected offset. | Apache-2.0 | Set `Diff_Timeout` on long texts. |
| regex (2026.12.10) | Clause numbers, defined terms, "Clause 12.3", "madde 5/b", UK and Turkish citations. | Apache-2.0 AND CNRI-Python | Use `timeout=`. |
| spaCy (3.8.21) | English NER, obligation subjects, PhraseMatcher for defined terms. | MIT | Bake `en_core_web_sm-3.8.0`. Never `spacy download`. Import plus load costs about 1–2 s. |
| NLTK (3.10.4) | Turkish and English sentence split with `punkt_tab`. Stopwords. cmudict for optional textstat. | Apache-2.0 | Require >=3.10.4. Load only baked data. |
| nupunkt (0.8.0) | English legal sentence split that keeps "Ltd.", "cl. 4.2" and numbered sub-clauses intact. | MIT | English only. Pin 0.8.0. |
| py3langid (0.4.0) | Detect Turkish or English before choosing parsers and date settings. | BSD-3-Clause | Restrict with `set_languages(['tr','en'])`. |
| scikit-learn (1.10.0) | TF-IDF clause similarity and near-duplicate drafts. | BSD-3-Clause | `n_jobs=1`. Never call `fetch_*`. |
| PyStemmer (3.2.1) | Stem Turkish and English terms for search. | MIT and BSD-3-Clause | Combine with simplemma when precision matters. |
| simplemma (2.0.0) | Lemmatise Turkish clause text. There is no approved Turkish spaCy model. | MIT | Dictionaries bundled. |
| python-stdnum (2.2) | Check IBANs, Turkish VKN and T.C. Kimlik No, UK VAT, UTR and company numbers. | LGPL-2.1-or-later | Do not call online checks (`check_vies`, `check_kps`). |

SQLite FTS5 is listed under System programs. Use `blank('tr')` plus simplemma, PyStemmer, NLTK `punkt_tab` Turkish and regex for Turkish NLP.

## Document management

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| cli:python3.14 (3.14.4-1ubuntu0.2) | SHA-256 of original bytes, version IDs, ZIP member inspection, CSV, Decimal totals, `difflib`. | PSF-2.0 | hashlib, zipfile, tarfile, csv, sqlite3 and zoneinfo are stdlib. Never request them from PyPI. |
| cli:sqlite3 (SQLite 3.46.1) | In-memory clause index with FTS5, phrase, prefix, NEAR and trigram search. | Public domain | Already in the universal image. FTS5 folds İ but not ı. |

pypdf and pikepdf, listed under OCR and PDF, stamp Bates numbers and build bundle indexes. Hash originals first. Near-duplicate scores never justify deleting a file.

## System programs

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| cli:fc-match (fontconfig 2.17.1-3ubuntu1) | Check Calibri→Carlito, Cambria→Caladea, Arial→Liberation Sans, and Turkish fallback. | Fontconfig license | Set `FONTCONFIG_FILE`. Prebuild the cache under `/usr`. |
| cli:soffice (LibreOffice 26.2.7.3) | Deliver DOCX as PDF. Convert `.doc`, `.rtf` and `.odt` to DOCX. Render PPTX to PDF for layout checks. Recalculate a copy of a spreadsheet. | MPL-2.0 | Run Writer, Calc and Impress headless as subprocesses, one conversion at a time. |
| fonts-liberation (1:2.1.5-3build1) | Arial and Times metrics for clause line length. | SIL OFL-1.1 | Metrics do not guarantee Word pagination. |
| fonts-dejavu-core (2.37-8build1) | Turkish text, currency and chart labels. | Bitstream Vera | Embed in generated PDFs. |
| fonts-dejavu-mono (2.37-8build1) | Exhibit IDs and fixed-width diffs. | Bitstream Vera | |
| fonts-noto-core (20201225-2build1) | Missing glyphs in multilingual party names. | SIL OFL-1.1 | About 42 MiB installed. |
| fonts-crosextra-carlito (20230309-2) | Calibri-compatible body text. | SIL OFL-1.1 | |
| fonts-crosextra-caladea (20200211-2) | Cambria-compatible headings. | SIL OFL-1.1 | |

`file` and libmagic are already in the universal image. Tesseract, qpdf, poppler-utils and sqlite3 are listed in the tables above.

Approximate Ubuntu 26.04 installed sizes from the research, excluding shared library closure: Tesseract CLI plus libraries 7.2 MiB; eng 3.9, tur 4.4, osd 10.1; poppler-utils plus libpoppler 4.7; qpdf plus libqpdf 2.8; Liberation 4.2; DejaVu core+mono 3.5; Noto core 41.6; Carlito 2.6; Caladea 0.34; fontconfig stack 1.7. Pandoc is about 198 MiB.

Install Ubuntu 26.04 `libreoffice-writer-nogui`, `libreoffice-calc-nogui` and `libreoffice-impress-nogui` with `--no-install-recommends` and no Java runtime. The Writer stack alone is about 222 MiB. Calc and Impress add to that. Record the installed size and exact package versions at build.

## Optional (approve case by case)

These stay off the initial image. Approving one means a new manifest version, a new image and a new digest.

| Package (pinned version) | What the agent uses it for in legal work | License | Notes (native deps, data, risks) |
| --- | --- | --- | --- |
| cli:pandoc (Ubuntu 3.7.0.2+ds-1; upstream 3.15 on 16 December 2026) | `--track-changes=all`. Convert ODT or RTF. Build a brief from a reference DOCX. | GPL-2.0-or-later | Always `--sandbox`. Do not pass URLs. About 198 MiB. |
| weasyprint (70.0) | Briefs with headers, page numbers and bilingual tables. | BSD-3-Clause | Needs Pango, HarfBuzz, fontconfig. Deny-by-default URL fetcher. Pyphen has no Turkish hyphenation dictionary. |
| Markdown (3.11.4) | Markdown brief to HTML for a local PDF path. | BSD-3-Clause | Raw HTML can pass through. |
| python-redlines (3.1.1) | Wrapper that calls a comparison engine to emit a Word redline. | MIT | The bare wrapper has no engine. Approve only with an engine. |
| python-redlines-docxodus (3.1.1) | Native Word redline (`w:ins`/`w:del`) of two DOCX drafts. | MIT | .NET engine about 46 MB. Extract the binary at build time. Chroot behaviour is unverified. |
| docx-revisions (0.1.5) | List pending edits or propose a targeted replacement. | MIT | Young library. Check moves, tables and fields. |
| docx-plus (0.6.2) | Read content controls, numbering and fields. | MIT | Beta. Custom XML binding still needs an independent check. |
| docxcompose (2.2.0) | Append schedules and signature forms. | MIT | First document supplies headers and footers. |
| docx-mailmerge2 (1.0.4) | Fill existing Word MERGEFIELDs. | MIT | Review regional dates. |
| camelot-py (2.2.0) | Ruled fee and rate-card tables. | MIT | Never install `[ml]` or `[ocr]`. `[ocr]` needs rapidocr-onnxruntime, which requires Python <3.13. Pulls opencv-python-headless. |
| mammoth (1.13.1) | DOCX to HTML by heading. | BSD-2-Clause | Leave `external_file_access` false. |
| markdownify (1.2.4) | HTML to Markdown for quoting. | MIT | Pulls beautifulsoup4. |
| beautifulsoup4 (4.15.0) | HTML email bodies and saved web terms. | MIT | |
| python-calamine (0.11.0) | Read `.xls` and `.ods` fee schedules. | MIT | Values only. |
| striprtf (0.0.35) | RTF contract text. | BSD-3-Clause | Loses tables and numbering. |
| extract-msg (0.58.3) | Outlook `.msg` wording, dates, parties and attachments. | GPL-3.0 | Imports GPL code. Pulls oletools, RTFDE, easygui, chardet via other extras, and sdist-only red-black-tree-mod. |
| olefile (0.47) | Legacy `.doc` metadata: author, revision, dates. | BSD-2-Clause | |
| msoffcrypto-tool (6.1.2) | Open a password-protected DOCX or XLSX when the user supplies the password. | MIT | Keep the password out of logs. |
| cli:antiword (0.37-17) | Extract plain text from legacy `.doc` without converting to DOCX. Core Writer handles conversion. | GPL-2.0-or-later | Old C parser. |
| puremagic (2.3.0) | Fallback type sniffing if libmagic fails in the chroot. | MIT | |
| pdf2image (1.17.1) | `convert_from_path` plus pytesseract idiom. | MIT | Needs poppler. Writes temporary images. |
| tesserocr (2.13.0) | In-process OCR of many small crops. | MIT | Bundles Tesseract 5.5.4, a second build beside the CLI 5.5.0. Pass `path=` to tessdata. |
| rapidocr (3.10.1) | Second-opinion OCR for numbers and table cells. | Apache-2.0 | Needs onnxruntime and OpenCV. Bake the orientation model. About 340 MB extra. |
| onnxruntime (1.32.0) | Backend for RapidOCR or quantulum3's neural extra. | MIT | Set `ORT_DISABLE_TELEMETRY=1` before import. Official wheels ship 1DS telemetry on by default. |
| opencv-python-headless (5.1.0.95) | Deskew and denoise hard scans. Required by RapidOCR and camelot. | Apache-2.0 | manylinux_2_28 wheel is 63.7 MB. |
| cli:unpaper (7.0.0) | ocrmypdf `--clean` on dirty scans. | GPL-2.0-only | Never `--clean-final` on evidence copies. Pulls FFmpeg libraries. |
| cli:jbig2 (0.30-2) | Lossless JBIG2 via ocrmypdf `-O2`/`-O3`. | Apache-2.0 | Never run lossy `jbig2 -s`. |
| cli:pngquant (2.18.0) | Shrink colour scans. | GPL-3.0-or-later | Lossy. Keep evidence copies at `-O1`. |
| cli:exiftool (13.50) | Forensic metadata dump, including GPS on photographed contracts. | GPL-1.0-or-later OR Artistic-1.0 | Read-only. PDF edits are incremental and reversible. |
| pyhanko-cli (0.6.0) | One-line signature report. | MIT | Pass `--trust`. The Python API is enough for core. |
| price-parser (0.5.1) | Heuristic amount and currency when the locale is unknown. | BSD-3-Clause | Does not know `₺`. Prefer Babel with an explicit locale. |
| text2num (3.1.0) | English words to numbers for "thirty (30) days". | MIT | No Turkish. |
| lingua-language-detector (2.2.0) | Split bilingual contracts into language runs. | Apache-2.0 | Wheel about 170 MB. Build from English and Turkish only. |
| model2vec (0.13.0) | Semantic match of "Fesih" to "Termination". Ranking aid only. | MIT | Bake weights. `from_pretrained` falls back to the Hugging Face hub. Never use scores as quotation proof. |
| bm25s (0.3.17) | Rank clauses in a library. | MIT | Do not use Hugging Face helpers. |
| tantivy (0.27.0) | Larger clause libraries with a Turkish stemmer. | MIT | In-RAM index only. |
| textstat (0.7.13) | English plain-language checks on a brief. | MIT (pyphen GPL-2.0+ OR LGPL-2.1+) | Bake cmudict or it calls `nltk.download`. No Turkish formulas. |
| quantulum3 (0.12.0) | English quantities in service levels. | MIT | Neural extra needs onnxruntime. |
| pint (0.26.2) | Convert m² and sq ft, kWh and MWh. | BSD-3-Clause | Leave `cache_folder` unset. |
| snowballstemmer (3.2.1) | Pure-Python stemmer. | BSD-3-Clause | Slower than PyStemmer. |
| anyascii (0.3.3) | Accent-insensitive keys only. | ISC | Never use for quotations. |
| PyICU (apt python3-icu 2.16.1) | Turkish case folding and collation. ICU spellout for spaced Turkish number words. | MIT (ICU Unicode License) | PyPI 2.17 is sdist-only and needs ICU headers and a C++ compiler. Prefer the distro package, and only with an explicit manifest change. Do not install both. |
| schwifty (2026.11.4) | IBAN bank and BIC lookup. | MIT | Registry data ages. |
| phonenumbers (9.0.45) | Normalise +90 and +44 notice numbers. | Apache-2.0 | |
| pycountry (26.2.16) | Jurisdiction and currency codes. | LGPL-2.1-only | |
| pyahocorasick (2.3.1) | Find thousands of defined terms in one pass. | BSD-3-Clause | |
| presidio-analyzer (2.2.366) | Suggest personal-data spans before export. | MIT | Requires >=2.2.363 on Python 3.14. Caps numpy<2.5 and preshed<3.0.14. Disable tldextract's public-suffix fetch. |
| saxonche (13.1.1) | XSLT 2/3 and XQuery. | MPL-2.0 | About 113 MB. Pin >=13.1.1. Set allowed protocols to file. |
| xsdata (26.12) | Typed models for AKN or UBL. | MIT | Point codegen at baked schemas. Skip the `[soap]` extra. |
| signxml (5.4.1) | Check XMLDSig or XAdES on a UBL-TR invoice. | Apache-2.0 | Pass explicit trust anchors. No revocation check offline. |
| xmldiff (3.0) | Diff two AKN or customXml trees. | MIT | Superlinear on large trees. |
| pydantic-xml (2.22.0) | One model that validates JSON and emits custom XML. | Unlicense | Pin pydantic with it. |
| ruamel.yaml (0.19.1) | Edit YAML libraries without dropping comments. | MIT | `typ='safe'` or `'rt'` only. |
| cobalt (9.0.1) | Build or read Akoma Ntoso. Validate against the bundled XSD. | LGPL-3.0-or-later | Record LGPL in the licence inventory. |
| bluebell-akn (5.1.1) | Contract text to AKN with eIds. | LGPL-3.0-or-later | Classifiers list 3.12 and 3.13. Smoke-test on 3.14. |
| rnc2rng (2.9.0) | Convert compact schemas to Relax NG. | MIT | Convert at image build and bake the `.rng`. |
| cli:xmllint (libxml2 2.15.2) | One-line XSD check. | MIT | Always `--nonet`. Never `--noent` or `--huge`. |
| polars (2.2.0) | Large delimited schedules. | MIT | Cap threads. |
| duckdb (2.0.1) | SQL joins over CSV or Parquet. | MIT | Set `autoinstall_known_extensions=false` and `autoload_known_extensions=false`. Bake any Excel extension. |
| pyarrow (26.0.1) | Decimal-safe Parquet exports. | Apache-2.0 | Large wheel. No remote filesystems. |
| seaborn (0.13.2) | Distribution charts on local frames. | BSD-3-Clause | Never `load_dataset`. |
| datasketch (2.0.0) | Near-duplicate shortlist for a large set. | MIT | Never delete on a match. |
| py7zr (1.1.4) | Inventory a 7z disclosure set. | LGPL-2.1-or-later | Stream with caps. Reject links and nested archives. |
| clevercsv (0.8.5) | Semicolon Turkish CSVs with comma decimals. | MIT | Pulls chardet, which is excluded as a direct pick. Check dialect against control totals. |
| formulas (1.3.4) | Recalculate a trusted interest or penalty workbook. | EUPL 1.1+ | Owner should accept EUPL. Reject external references. `formulas[excel]` was outside the bare-name resolve. |

## Excluded and why

Count each excluded row once after duplicate resolution. The two packages for the same UNO bridge share one row.

| Package | Why it is excluded | Alternative in this manifest |
| --- | --- | --- |
| amagi-binder | Young release and unsafe loss of Turkish title characters. Reuse verified embedded-font overlays instead. | ReportLab plus pikepdf with a structured index. |
| bates | Would not stamp evidence. | ReportLab and pikepdf. |
| blackstone | Unmaintained and not installable alongside spaCy 3.8. | regex for UK citations; spaCy 3 rules |
| borb | License problem, and redundant. | pypdf, pikepdf, reportlab, fpdf2 |
| chardet | Redundant with charset-normalizer, which pdfminer.six already requires. | charset-normalizer |
| citeurl | Low value for English, Welsh and Turkish contracts. Plain regex is simpler and auditable. | regex |
| cli:catdoc | Core Writer converts `.doc` to DOCX. Optional antiword extracts plain text. | cli:soffice, cli:antiword |
| cli:convert | Pillow and pypdfium2 cover the image work more safely. | Pillow, pypdfium2, img2pdf |
| cli:gs | OCRmyPDF 17 no longer needs it: pypdfium2 is the default rasterizer, and PDF/A can be built internally and checked by pikepdf.pdfa. With --pdfa-backend internal, files it can't fix fail with exit code 10. If the owner accepts AGPL for an unmodified, separately invoked program and wants the widest PDF/A coverage, re-add it as optional (subprocess only, -dSAFER, kept on security updates). | ocrmypdf --pdfa-backend internal, pikepdf, pypdfium2, qpdf |
| cli:jing | Java-dependent; lxml, rnc2rng and saxonche cover the same needs natively. | lxml.etree.RelaxNG with .rng files converted at build time; saxonche |
| cli:mutool | AGPL, and qpdf, pikepdf, pypdfium2 and poppler already cover it. | qpdf, pikepdf, pypdfium2, poppler-utils |
| cli:openjdk | Nothing in the recommended set needs Java. | n/a |
| cli:pdftk | Java-dependent and redundant with qpdf, pikepdf and pypdf. | qpdf, pikepdf, pypdf |
| cli:unrar | Avoid for a ZIP-first intake workflow. | zipfile, tarfile or py7zr. |
| cli:verapdf | Java-dependent. OCRmyPDF 17.13 dropped it in favor of pikepdf.pdfa validation. | pikepdf.pdfa (core) |
| cli:xmlstarlet | Unmaintained, and lxml does everything it does. | lxml; cli:xmllint |
| cli:xsltproc | Redundant with lxml.etree.XSLT, which has an explicit DENY_ALL access control. | lxml |
| cmudict | Not needed. textstat 0.7.13 uses NLTK's cmudict corpus (unrestricted license) instead. | NLTK cmudict corpus |
| datefinder | dateparser.search_dates covers Turkish and English. | dateparser |
| defusedexpat | Obsolete. | stdlib expat 2.7 plus defusedxml |
| docling | Impractical in this sandbox. Revisit only with baked models and long jobs if pdfplumber or camelot tables prove inadequate. | pdfplumber, camelot-py |
| docx-mailmerge | Last release in 2019 and superseded by a maintained fork. | docx-mailmerge2. |
| docx2pdf | Cannot run on headless Linux. Core Writer converts DOCX to PDF. | cli:soffice |
| docx2txt | Strictly worse than python-docx and docx2python. | docx2python, python-docx |
| easyocr | Heavy, slow and network-dependent by default. Tesseract (and optionally RapidOCR) already cover tur/eng. | Tesseract, RapidOCR |
| endesive | Redundant with pyhanko, which validates more thoroughly with a smaller footprint. | pyhanko |
| eyecite | US-centric (no UK neutral citations or Turkish law references), and it has a dependency without wheels for the target Python. | regex patterns for UK citations ([2024] UKSC 1, EWHC) and Turkish statute references ("6098 sayılı TBK m. 117") |
| fast-diff-match-patch | No wheels for the target Python, and the pure-Python diff-match-patch is enough. | diff-match-patch |
| fastembed | Redundant with model2vec, and network-first by design. | model2vec |
| fastjsonschema | Redundant and limited to old drafts. | jsonschema |
| fasttext | Archived upstream with no wheels for the target Python. | py3langid; lingua |
| filetype | python-magic (core) and puremagic (optional) are more accurate and maintained. | python-magic, puremagic |
| fuzzywuzzy | GPL and unmaintained. | rapidfuzz |
| generateDS | Superseded by xsdata (actively maintained, MIT, no network dependency). | xsdata |
| ghostscript | Ghostscript itself is excluded. | pypdfium2, ocrmypdf internal PDF/A |
| hachoir | Overlaps approved format-specific readers with limited benefit for contracts. | ExifTool, Pillow or pikepdf. |
| html2text | Redundant with markdownify (MIT). | markdownify, pandoc |
| html5lib | lxml.html and bs4 with the lxml or html.parser backend are enough for legal HTML. | lxml, beautifulsoup4 |
| isodate | Contracts don't use ISO 8601 durations; stdlib fromisoformat plus dateutil cover dates. The XML or e-invoice area can add it if needed. | datetime.fromisoformat; dateutil |
| jellyfish | rapidfuzz covers the distances, and phonetic matching suits Turkish names poorly. | rapidfuzz |
| jsonschema-rs | Redundant with jsonschema for document-sized payloads, and its defaults reach for the network and filesystem. | jsonschema |
| kaleido | Chrome is separate since Kaleido 1. Exceeds the needs of static charting. | Matplotlib Agg. |
| langdetect | Unmaintained and non-deterministic by default. | py3langid; lingua |
| Levenshtein | GPL. rapidfuzz.distance.Levenshtein (MIT) provides the same functions. | rapidfuzz.distance |
| lexnlp | AGPL, not installable on the target Python, and network-dependent. | dateparser plus babel plus regex plus spaCy |
| lxml-stubs | Development-time typing only. | none needed |
| markitdown | A redundant layer over libraries already in core, with onnxruntime and network features attached. | mammoth or docx2python plus markdownify, pdfplumber |
| numerizer | text2num covers the same ground better. | text2num |
| ocrmypdf-easyocr | Its engines are excluded. OCRmyPDF's built-in RapidOCR engine covers the same need. | ocrmypdf --ocr-engine rapidocr |
| odfpy | Core Writer converts ODT to DOCX. lxml reads `content.xml` directly. Optional python-calamine reads ODS. | cli:soffice, lxml, python-calamine |
| oletools | Not an extraction tool. It still arrives transitively, through RTFDE, if extract-msg is approved. | olefile |
| paddleocr | Not installable on the pinned Python 3.14. RapidOCR runs the same PP-OCR models on ONNX Runtime. | rapidocr (optional) |
| pdf-redactor | Unmaintained and not a reliable redaction method. | Rasterize-and-rebuild redaction (pypdfium2 + Pillow + img2pdf + ocrmypdf); PyMuPDF only with a commercial license |
| pdfCropMargins | Niche, and pikepdf/pypdf can set the CropBox directly. | pikepdf, pypdf (page.cropbox) |
| pdfrw | Unmaintained. | pypdf, pikepdf |
| pdftotext | The pdftotext CLI (core) and pdfplumber/pypdfium2 cover it without compiling. | cli pdftotext, pdfplumber, pypdfium2 |
| pendulum | Redundant with stdlib zoneinfo plus dateutil.relativedelta. Keeping one date stack avoids inconsistent results. | python-dateutil |
| plotly | Offline self-contained HTML is possible but unsuitable for the current controlled static outputs. | Matplotlib Agg. |
| py-moneyed | Little value over Decimal plus babel, and it is stale. | decimal.Decimal with an ISO 4217 code; babel for formatting |
| pycel | Unmaintained dependency constraints are unsuitable for a modern shared runtime. | formulas or explicit calculations. |
| pycpdflib | Unmaintained wrapper around a library with AGPL or commercial licensing. Everything it does is covered elsewhere. | pypdf/pikepdf + reportlab for Bates and stamps |
| pyexiftool | Not needed: call exiftool through subprocess if the optional CLI is included. | subprocess + exiftool -json, pikepdf |
| pymupdf | License problem for a proprietary service unless the owner buys an Artifex commercial license. pypdfium2, pdfplumber and pypdf cover its extraction role. | pypdfium2, pdfplumber, pypdf, pikepdf |
| pymupdf4llm | Same license family as PyMuPDF. | pdfplumber, pypdfium2, pdftotext |
| pypandoc | A fixed direct subprocess call avoids another discovery and installation path. | cli:pandoc. |
| pypandoc-binary | Choose one independently pinned converter. | cli:pandoc. |
| PyPDF2 | Deprecated. Models sometimes import it; steer them to pypdf instead. | pypdf |
| pysbd | Unmaintained, and nupunkt plus NLTK cover it. | nupunkt; NLTK punkt_tab |
| pyschematron | Its lxml pin would block lxml security upgrades, and its licence is copyleft. | lxml.isoschematron (XSLT1 query binding, in core); SchXslt stylesheets run with saxonche for XPath 2/3 Schematron |
| python-doctr | Too heavy for the benefit. Network-dependent by default. | Tesseract, RapidOCR |
| python-poppler | No wheels, unmaintained, redundant. | poppler-utils CLI, pypdfium2 |
| python-redlines-ooxmlpowertools | Redundant deprecated engine. | python-redlines-docxodus. |
| python3-uno and unoserver | The UNO bridge targets the system Python instead of the pinned CPython 3.14 environment. unoserver also needs a listening socket. | Call `soffice` as a subprocess. |
| PyXB-X | Unmaintained lineage, superseded by xsdata and xmlschema. | xsdata; xmlschema |
| rank-bm25 | Superseded by bm25s and FTS5. | bm25s; SQLite FTS5 |
| rapidocr-onnxruntime | Python version cap; replaced by rapidocr. | rapidocr |
| rarfile | Limited demand does not justify an extra unarchiver and its license review. | Request a ZIP archive and use zipfile. |
| ruml-parser | Not LegalRuleML, and a single unproven release. | lxml plus the OASIS LegalRuleML schemas |
| saxonpy | Unmaintained; the official saxonche replaces it. | saxonche |
| sentence-transformers | Value doesn't justify weight under current limits. model2vec covers semantic similarity. Revisit if long jobs are enabled. | model2vec; scikit-learn TF-IDF |
| simhash | No release since 2022 and redundant with better maintained similarity tools. | datasketch and RapidFuzz. |
| spacy-lookups-data | simplemma gives better-maintained Turkish and English lemmatisation in a fifth of the size. | simplemma |
| stanza | Its weight and network-default design are not justified while long jobs are off. Revisit only if Turkish NER or morphology proves essential and long jobs are enabled. | spaCy blank('tr') plus simplemma plus regex; the model's own reading |
| surya-ocr | Commercial weight restrictions and infrastructure needs make it unsuitable. | Tesseract, RapidOCR |
| tabula-py | Needs Java and does not run in the current chroot. pdfplumber (core) and camelot (optional) cover tables. | pdfplumber, camelot-py |
| textacy | Stale, with runtime downloads; spaCy plus scikit-learn cover it. | spaCy; scikit-learn |
| textract | Redundant wrapper. The core libraries give better structure. | The core stack |
| thefuzz | A redundant wrapper; use rapidfuzz directly. | rapidfuzz |
| tika | Network- and Java-dependent, as the task anticipated. | The core stack |
| torch | Only needed by excluded packages. | onnxruntime (smaller) where a neural runtime is needed |
| trafilatura | Web-oriented. bs4 and lxml cover in-sandbox HTML. | beautifulsoup4, lxml |
| trnlp | GPL, unmaintained alpha. | simplemma; num2words |
| turkce-kit | Duplicates num2words's Turkish support and has no track record. | num2words |
| Unidecode | GPL. anyascii (ISC) does the same job. | anyascii |
| unstructured | Telemetry and lazy-download behaviour, heavy, and it duplicates the core stack with less legal-specific fidelity (comments, tracked changes, numbering). | The core PDF and DOCX stack |
| untangle | Redundant with xmltodict and lxml. | xmltodict; lxml.objectify |
| whoosh | Unmaintained. | SQLite FTS5; tantivy |
| Whoosh-Reloaded | Stale fork; better options exist. | SQLite FTS5; tantivy |
| word2number | Unmaintained, sdist only and English only. | text2num (English); num2words round-trip checks; a small in-house Turkish parser |
| words2num2 | Too new and unstable to approve for legal amount verification. Revisit once it has a track record. | in-house Turkish parser cross-checked with num2words |
| workalendar | holidays covers TR and GB with confirmed tables and working-day helpers. This one is stale and adds GPL-3 and sdist-only dependencies. | holidays |
| xlrd | Redundant with python-calamine (optional), which also covers .xlsb and .ods. .xls is not a sandbox input. Add it only if formatting_info on .xls is needed. | python-calamine |
| xmlsec | signxml covers XMLDSig and XAdES in pure Python on top of cryptography. XML Encryption is not a contract-analysis need. | signxml |
| xsdata-pydantic | Redundant: use xsdata dataclasses, or pydantic-xml for hand-written models. | xsdata; pydantic-xml |
| yake | License problem (AGPL in the repository), with modest value. | scikit-learn TF-IDF keywords; spaCy noun chunks |
| zemberek-python | Stale, with old pins. simplemma plus PyStemmer cover the needs. | simplemma; PyStemmer |

## What this lets the agent do

1. Extract every defined term and cross-reference from a DOCX. python-docx and lxml read the document XML. regex finds "Clause 12.3" and "madde 5/b". Printed numbers such as 12.3(b) come from `numbering.xml` `w:lvlText`, not from docx2python.
2. Build a text redline of two drafts for the brief. redlines and diff-match-patch mark changed words. A downloadable Word redline needs optional python-redlines-docxodus, or a reviewed lxml recipe that writes `w:delText`.
3. Fill a PDF form and flatten it. pypdf or pikepdf set field values. Turkish values cannot use qpdf or pikepdf appearance generation. Draw the values with reportlab and a baked TTF, then remove the fields.
4. Bates-number a bundle. reportlab draws PREFIX-000123. pikepdf or pypdf overlays each page. Keep a map of source hash, page and Bates ID.
5. Generate Akoma Ntoso XML from a contract and validate it. Core can emit XML with lxml and validate with xmlschema once the XSD is baked. Optional cobalt and bluebell-akn add the AKN model and parser.
6. Build a custom XML part bound to DOCX content controls. python-docx stores the package. lxml writes `customXml/item1.xml`, `itemProps1.xml`, and `w:sdt` with `w:dataBinding`. Cache the visible text in `w:sdtContent`.
7. Compute notice deadlines with UK or Turkish business days. dateparser reads the clause date. holidays supplies GB-ENG and TR public holidays. dateutil adds the period. Adli tatil still needs an explicit rule.
8. OCR a Turkish scan. pypdfium2 or pdftoppm renders the page. tesseract `-l tur+eng` or ocrmypdf writes a searchable PDF and a sidecar.
9. Convert DOCX to PDF with Writer. Deliver the PDF or use it like any born-digital PDF for PDF/A. ocrmypdf `--pdfa-backend internal` writes PDF/A and pikepdf.pdfa checks it.
10. Check that a signed PDF is intact. pyhanko reports digest, coverage and later incremental edits. Trust stays unknown until anchors are baked.
11. Repair a damaged upload and extract attachments. qpdf `--check`, pikepdf, poppler `pdfdetach`.
12. Decode a Turkish TXT or CSV and repair mojibake. python-magic, charset-normalizer, ftfy.
13. Reconcile a fee schedule. openpyxl or pandas reads the sheet. Babel parses tr_TR amounts. python-stdnum checks IBANs.
14. Rasterize-and-redact a page so the hidden text cannot be extracted. pdfplumber boxes, pypdfium2 render, Pillow paint, img2pdf rebuild, then pdftotext to verify.
15. Export an obligation register. pandas or XlsxWriter writes XLSX. matplotlib Agg draws a payment timeline. tabulate prints a text table.
16. Build a risk-committee deck with python-pptx. Convert it to PDF with Impress and inspect PNGs rendered by `pdftoppm` with `view_image`.

## Known limits found by the fact-checks

| Limit | Workaround |
| --- | --- |
| docx2python 3.7.2 does not apply `numbering.xml` `lvlText`. It emits a basic counter and always suffixes `)`. python-docx also omits automatic numbers. | Read `w:numPr`, `w:abstractNum` and `w:lvlText` with lxml. Do not cite docx2python numbers. |
| num2words Turkish currency returns `bedelsiz` whenever `int(value)==0`, so 0.01, 0.50 and 0.99 TRY become "free". Joined forms such as `ikiyüzbin` need spaces. | Handle amounts below 1 lira in kuruş with a small audited helper. Normalise spaces before comparing. |
| No approved maintained Turkish words-to-number package. | Optional PyICU spellout parses spaced forms such as "on iki" if the whole phrase is consumed. Joined forms and "elli kuruş" need extra rules. |
| Pyphen 0.19.0 has no Turkish hyphenation dictionary. The first image omits Java, which Ubuntu's Turkish LibreOffice hyphenation needs. | Leave Turkish hyphenation off in LibreOffice and WeasyPrint unless a standalone `hyph_tr` dictionary is baked and tested. |
| onnxruntime 1.32.0 official wheels enable 1DS telemetry by default and post to Microsoft OneCollector. | If onnxruntime is approved, set `ORT_DISABLE_TELEMETRY=1` in-process before import. Deny-all blocks the upload; the library still tries. |
| holidays does not model adli tatil or administrative bridge days. | Add explicit procedural rules. Do not treat a holidays working day as a court working day in that window. |
| No spaCy 3.8 Turkish NER model is approved. | `blank('tr')` plus simplemma, PyStemmer, NLTK Turkish `punkt_tab` and regex. |
| No dedicated UK or Turkish citation parser. | Reviewed regex. eyecite and citeurl stay excluded. |
| pikepdf and qpdf form appearances cannot render ğşıİŞĞ. | Overlay embedded-TTF text and flatten by removing fields. |
| pyHanko and pdfsig can check integrity offline. Turkish Kamu SM and e-imza anchors are not in the manifest and go stale. | Report integrity without claiming trust, or bake and refresh anchors as a separate owner decision. |
| python-docx has no high-level content-control or custom-XML API. | lxml recipes. Pin python-docx 1.2.0. |
| No core library writes native Word tracked changes. python-docx comments omit replies and resolved state. | Text redlines with redlines. Optional python-redlines-docxodus, or lxml with `w:delText`. |
| DOCX pagination in Writer can differ from Word even with metric-compatible fonts. | Check page breaks in the converted PDF before sharing it. |
| Turkish glyphs in generated PDFs need an embedded TTF. | Register DejaVu, Liberation, Noto, Carlito or Caladea. |
| openpyxl reads cached formula values. | Recalculate a copy with Calc or recompute with Decimal. |
| camelot-py `[ocr]` cannot install on Python 3.14. | Use camelot without extras. Tables otherwise come from pdfplumber. |
| Today's 512 KiB `fsize` and 16 MiB tmpfs block realistic OCR and Office conversions. | The first image requires `fsize` 256 MiB and a 1 GiB jail `/tmp`. The stored or shared file cap stays at 64 MiB. |
| textstat calls `nltk.download('cmudict')` if the corpus is missing. jsonschema fetches unknown remote `$ref`s. python-stdnum has online checkers. rapidocr downloads missing models. model2vec falls back to the hub. presidio's tldextract fetches the public suffix list. | Bake the data. Pass a local jsonschema registry. Call only offline stdnum checks. Disable downloads in code. |

## Security notes for the toolset

Parse untrusted XML with defusedxml (`forbid_dtd=True`) or with lxml `XMLParser(resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)`. Reject documents that declare a DTD or entities. Never call `xinclude()` on untrusted input. XSLT must use `XSLTAccessControl.DENY_ALL`. xmlschema needs `defuse='always'`. Keep xmltodict `disable_entities=True`. YAML uses safe loaders only.

Keep Pillow `Image.MAX_IMAGE_PIXELS` at its default. Before opening a DOCX, XLSX or other ZIP, cap member count, uncompressed size and compression ratio. Reject absolute paths, `..`, links and nested archives. The same rules apply to optional py7zr.

Bake the LibreOffice profile template under `/usr` read-only. Disable macros, set macro security to the highest level and leave trusted locations empty. Set link updates to Never, disable external links and linked sections, and disable Java. Block PackageKit from installing fonts or language packs at runtime. Rebuild the image for LibreOffice security updates because it parses untrusted files.

Launch one `soffice` subprocess at a time per job with a fresh private profile and `--headless --norestore --nolockcheck --nodefault --nologo`. Use `--convert-to` with an explicit filter and `--outdir` set to `/tmp` or `/work/outputs`. Never start a listener with `--accept` or open a UNO socket. Kill the process with the job and discard each profile after use.

In the workspace, LibreOffice runs in the same no-network jail as arbitrary model-written Python, under the same unprivileged user. Exploiting the parser there gives no additional privileges. The separate preview image processes files outside model control and carries more risk. Use the same LibreOffice pin and hardened profile template there. Run one file per ephemeral, network-less VM with no model code.

Strip PDF JavaScript and active content with `pikepdf.sanitize` on a copy. Drawing a black box is not redaction. Use rasterize-and-rebuild, then verify that the redacted string no longer extracts.

Licences that need an owner decision:

- AGPL tools (Ghostscript, PyMuPDF, MuPDF, borb, LexNLP, YAKE) stay excluded. AGPL's network clause matters for a hosted service: offering the program to users over a network can trigger source duties unless a commercial licence is bought. Recommended replacements are pypdfium2, pdfplumber, pikepdf, pypdf, ocrmypdf's internal PDF/A path, and regex.
- GPL command-line tools (poppler-utils, and optional Pandoc, antiword, unpaper, pngquant) run unmodified as separate programs. GPL has no network clause. Keep them unmodified.
- GPL or LGPL libraries that would be imported: extract-msg (GPL-3.0), cobalt and bluebell-akn (LGPL-3.0), docxtpl, fpdf2, img2pdf, python-stdnum, num2words. Unmodified import inside a non-distributed sandbox is the research position. The owner should still accept each copyleft import explicitly. The repository has no LICENSE file.
- formulas is EUPL 1.1+. textstat depends on pyphen (GPL-2.0+ or LGPL-2.1+). Both stay optional until the owner accepts those licences.
- MPL-2.0 (pikepdf, ocrmypdf) is file-level copyleft on those libraries' own files.

The image cannot stop pure-Python code from running. Removing pip does not stop `eval`, `exec`, or a script that reads other files the job can see. The sandbox still needs input allowlists, output checks, no network, and no import of uploaded modules.

Network-capable libraries remain in the core lock (requests, aiohttp, httpx2) because spaCy and pyHanko depend on them. Deny-all and the empty network namespace block the calls. Code must still pass local paths and `allow_fetching=False`.

## Image facts

Checked on 19 December 2026.

- Python: CPython 3.14, standard GIL, x86_64 manylinux_2_28. Guest patch to be recorded at build time. Ubuntu candidate 3.14.4.
- Direct core names: 65 unique items after duplicate resolution. Of those, 52 are Python distributions and 13 are system programs, fonts or the interpreter.
- Optional: 65. Excluded: 106 rows (107 names including both UNO packages).
- Core lockfile: 131 pinned distributions (52 direct, 79 transitive). File size 7,604 bytes, 423 lines, uv `--no-header --annotate`. The only addition was `python-pptx==1.0.2`. Its dependencies lxml, Pillow, XlsxWriter and typing-extensions were already pinned. Every other version stayed the same.
- Combined core-plus-optional resolve on the same day had 248 distributions and 811.0 MB of wheels. That resolve is not the core image.
- Core wheel bytes for one best compatible file per distribution: 220,454,611 bytes (220.5 MB decimal, 210.2 MiB), including the 472,788-byte python-pptx wheel. This excludes the docopt sdist, system packages, the spaCy model, NLTK data, tessdata, fonts and unpacked size.
- sdist-only in the core lock: `docopt==0.6.2`, pulled by num2words. Build that wheel in an isolated builder and install it with hashes. Optional sdist-only packages, if later approved: `pyicu==2.17` and `red-black-tree-mod==1.22`.
- Resolution conflicts: none in the core-only resolve. The earlier combined resolve needed `presidio-analyzer>=2.2.363` because 2.2.362 declares `Requires-Python <3.14`. That constraint does not apply to the core set. Core selected numpy 2.5.5 and preshed 3.0.16. Approving presidio-analyzer later requires a new resolve with numpy<2.5 and preshed<3.0.14.
- Install extras used for the core resolve: `pikepdf[pdfa]`, `pypdf[crypto]`. redlines without `[levenshtein]`.
- spaCy `en_core_web_sm-3.8.0` is a GitHub release wheel, not a PyPI pin.

Reproduce the core lock:

```
uv pip compile requirements.in --python-version 3.14 --python-platform x86_64-manylinux_2_28 --exclude-newer 2026-12-19T00:00:00Z --no-header --annotate
```

`requirements.in` lists the 52 direct core Python names, with the two extras above. The presidio constraint from the combined resolve was not applied. The cutoff keeps the earlier versions because regex 2026.12.19 and XlsxWriter 3.3.7 were released later on 19 December.

<details>
<summary>Core lockfile (131 pins, 19 December 2026)</summary>

```
aiohappyeyeballs==2.7.1
    # via aiohttp
aiohttp==3.14.5
    # via
    #   pyhanko
    #   pyhanko-certvalidator
aiosignal==1.4.0
    # via aiohttp
annotated-doc==0.0.7
    # via typer
annotated-types==0.8.0
    # via pydantic
anyio==4.16.0
    # via httpx2
asn1crypto==1.5.1
    # via
    #   oscrypto
    #   pyhanko
    #   pyhanko-certvalidator
attrs==26.1.0
    # via
    #   aiohttp
    #   jsonschema
    #   referencing
babel==2.19.0
    # via -r requirements.in
blis==1.3.4
    # via thinc
catalogue==2.0.10
    # via
    #   spacy
    #   srsly
    #   thinc
certifi==2026.11.20
    # via
    #   pyhanko-certvalidator
    #   requests
cffi==2.1.1
    # via cryptography
charset-normalizer==3.5.3
    # via
    #   -r requirements.in
    #   pdfminer-six
    #   reportlab
    #   requests
click==8.5.1
    # via
    #   click-default-group
    #   nltk
    #   redlines
    #   rich-click
    #   spacy
    #   weasel
click-default-group==1.2.4
    # via redlines
cloudpathlib==0.26.0
    # via weasel
cloudpickle==3.1.3
    # via joblib
confection==1.3.4
    # via
    #   spacy
    #   thinc
    #   weasel
contourpy==1.4.0
    # via matplotlib
cryptography==51.0.1
    # via
    #   -r requirements.in
    #   pdfminer-six
    #   pyhanko
    #   pyhanko-certvalidator
    #   pypdf
cycler==0.12.1
    # via matplotlib
cymem==2.0.16
    # via
    #   preshed
    #   spacy
    #   thinc
dateparser==1.5.1
    # via -r requirements.in
defusedxml==0.7.1
    # via
    #   -r requirements.in
    #   nltk
diff-match-patch==20241021
    # via -r requirements.in
docopt==0.6.2
    # via num2words
docx2python==3.7.2
    # via -r requirements.in
docxtpl==0.20.2
    # via -r requirements.in
elementpath==5.1.4
    # via
    #   -r requirements.in
    #   xmlschema
et-xmlfile==2.0.0
    # via openpyxl
fonttools==4.69.1
    # via
    #   fpdf2
    #   matplotlib
    #   pikepdf
fpdf2==2.9.0
    # via
    #   -r requirements.in
    #   ocrmypdf
frozenlist==1.8.0
    # via
    #   aiohttp
    #   aiosignal
ftfy==6.3.1
    # via -r requirements.in
h11==0.16.0
    # via httpcore2
holidays==0.111
    # via -r requirements.in
httpcore2==2.18.1
    # via httpx2
httpx2==2.18.1
    # via weasel
idna==3.22
    # via
    #   anyio
    #   httpx2
    #   requests
    #   yarl
img2pdf==0.6.3
    # via
    #   -r requirements.in
    #   ocrmypdf
jinja2==3.1.6
    # via
    #   -r requirements.in
    #   docxtpl
    #   spacy
joblib==1.6.0
    # via
    #   nltk
    #   scikit-learn
jsonschema==4.26.0
    # via
    #   -r requirements.in
    #   pikepdf
jsonschema-specifications==2025.9.1
    # via jsonschema
kiwisolver==1.5.1
    # via matplotlib
lxml==6.2.1
    # via
    #   -r requirements.in
    #   docx2python
    #   docxtpl
    #   pikepdf
    #   pyhanko
    #   python-docx
    #   python-pptx
markdown-it-py==4.4.0
    # via rich
markupsafe==3.0.4
    # via jinja2
matplotlib==3.11.2
    # via -r requirements.in
mdurl==0.1.2
    # via markdown-it-py
mistune==3.4.0
    # via -r requirements.in
multidict==7.3.0
    # via
    #   aiohttp
    #   yarl
murmurhash==1.0.16
    # via
    #   preshed
    #   spacy
    #   thinc
narwhals==2.31.0
    # via scikit-learn
nltk==3.10.4
    # via -r requirements.in
num2words==0.5.14
    # via -r requirements.in
numpy==2.5.5
    # via
    #   -r requirements.in
    #   blis
    #   contourpy
    #   matplotlib
    #   pandas
    #   py3langid
    #   scikit-learn
    #   scipy
    #   spacy
    #   thinc
nupunkt==0.8.0
    # via -r requirements.in
ocrmypdf==17.15.1
    # via -r requirements.in
openpyxl==3.1.5
    # via -r requirements.in
oscrypto==1.3.0
    # via pyhanko-certvalidator
packaging==26.4
    # via
    #   matplotlib
    #   ocrmypdf
    #   pikepdf
    #   pytesseract
    #   spacy
    #   thinc
    #   weasel
pandas==3.1.2
    # via -r requirements.in
paragraphs==1.1.0
    # via docx2python
pdfminer-six==20260107
    # via
    #   -r requirements.in
    #   ocrmypdf
    #   pdfplumber
pdfplumber==0.11.11
    # via -r requirements.in
pikepdf==10.18.5
    # via
    #   -r requirements.in
    #   img2pdf
    #   ocrmypdf
pillow==13.0.0
    # via
    #   -r requirements.in
    #   fpdf2
    #   img2pdf
    #   matplotlib
    #   ocrmypdf
    #   pdfplumber
    #   pikepdf
    #   pytesseract
    #   python-pptx
    #   reportlab
pluggy==1.7.0
    # via ocrmypdf
preshed==3.0.16
    # via
    #   spacy
    #   thinc
propcache==0.5.4
    # via
    #   aiohttp
    #   yarl
py3langid==0.4.0
    # via -r requirements.in
pycparser==3.12
    # via cffi
pydantic==2.14.4
    # via
    #   ocrmypdf
    #   spacy
    #   thinc
    #   typer
    #   weasel
pydantic-core==2.50.5
    # via pydantic
pygments==2.21.0
    # via rich
pyhanko==0.38.2
    # via -r requirements.in
pyhanko-certvalidator==0.33.1
    # via pyhanko
pyparsing==3.3.4
    # via matplotlib
pypdf==7.4.1
    # via -r requirements.in
pypdfium2==5.15.2
    # via
    #   -r requirements.in
    #   ocrmypdf
    #   pdfplumber
pystemmer==3.2.1
    # via -r requirements.in
pytesseract==0.3.13
    # via -r requirements.in
python-dateutil==4.0.0
    # via
    #   -r requirements.in
    #   dateparser
    #   holidays
    #   matplotlib
    #   pandas
python-docx==1.2.0
    # via
    #   -r requirements.in
    #   docxtpl
python-magic==0.4.27
    # via -r requirements.in
python-pptx==1.0.2
    # via -r requirements.in
python-stdnum==2.2
    # via -r requirements.in
pytz==2026.6
    # via dateparser
pyyaml==6.0.5
    # via -r requirements.in
rapidfuzz==4.0.1
    # via -r requirements.in
redlines==0.6.2
    # via -r requirements.in
referencing==0.37.0
    # via
    #   jsonschema
    #   jsonschema-specifications
    #   pikepdf
regex==2026.12.10
    # via
    #   -r requirements.in
    #   dateparser
    #   nltk
reportlab==5.1.3
    # via -r requirements.in
requests==2.34.2
    # via
    #   smart-open
    #   spacy
rich==15.0.0
    # via
    #   ocrmypdf
    #   redlines
    #   rich-click
    #   typer
rich-click==1.9.9
    # via redlines
rpds-py==2026.9.1
    # via
    #   jsonschema
    #   referencing
scikit-learn==1.10.0
    # via -r requirements.in
scipy==1.18.1
    # via scikit-learn
setuptools==84.2.1
    # via
    #   spacy
    #   thinc
shellingham==1.5.4
    # via typer
simplemma==2.0.0
    # via -r requirements.in
smart-open==10.0.5
    # via weasel
spacy==3.8.21
    # via -r requirements.in
spacy-legacy==3.0.12
    # via spacy
spacy-loggers==1.0.5
    # via spacy
srsly==2.5.6
    # via
    #   spacy
    #   thinc
    #   weasel
tabulate==0.10.0
    # via -r requirements.in
thinc==10.0.0
    # via spacy
threadpoolctl==3.8.0
    # via scikit-learn
tqdm==4.70.2
    # via
    #   nltk
    #   spacy
truststore==0.10.5
    # via
    #   httpcore2
    #   httpx2
typer==0.29.5
    # via
    #   spacy
    #   weasel
typing-extensions==4.16.0
    # via
    #   anyio
    #   docx2python
    #   pydantic
    #   pydantic-core
    #   python-docx
    #   python-pptx
    #   typing-inspection
typing-inspection==0.4.5
    # via pydantic
tzdata==2026.6
    # via python-dateutil
tzlocal==5.4.5
    # via
    #   dateparser
    #   pyhanko
uharfbuzz==0.57.0
    # via ocrmypdf
uritools==7.0.3
    # via pyhanko-certvalidator
urllib3==2.8.1
    # via requests
wasabi==1.1.3
    # via
    #   spacy
    #   thinc
    #   weasel
wcwidth==0.9.6
    # via ftfy
weasel==1.1.0
    # via spacy
wrapt==2.5.2
    # via smart-open
xlsxwriter==3.3.6
    # via
    #   -r requirements.in
    #   python-pptx
xmlschema==4.3.2
    # via -r requirements.in
xmltodict==1.1.1
    # via -r requirements.in
yarl==1.25.1
    # via aiohttp
```

</details>

Optional packages' extra pins, from the 19 December 2026 combined resolve (not re-resolved here). Direct optional names use the versions in the optional table. Transitive pins that the core lock does not already contain:

```
anyascii==0.3.3
appdirs==1.4.4
beautifulsoup4==4.15.0
bluebell-akn==5.1.1
bm25s==0.3.17
brotli==1.2.1
camelot-py==2.2.0
chardet==7.7.0
clevercsv==0.8.5
cobalt==9.0.1
cobble==0.1.4
colorclass==2.2.2
colorlog==6.12.0
compressed-rtf==1.0.7
cssselect2==0.10.1
datasketch==2.0.0
docx-mailmerge2==1.0.4
docx-plus==0.6.2
docx-revisions==0.1.5
docxcompose==2.2.0
duckdb==2.0.1
easygui==0.98.3
ebcdic==2.0.1
extract-msg==0.58.3
filelock==4.6.2
flatbuffers==26.12.11
flexcache==0.3
flexparser==0.4
formulas==1.3.4
fsspec==2026.9.0
hf-xet==1.8.2
huggingface-hub==2.8.0
inflate64==1.0.4
inflect==7.6.0
iso8601==2.1.0
jaraco-functools==4.6.0
lark==1.3.1
lingua-language-detector==2.2.0
mammoth==1.13.1
markdown==3.11.4
markdownify==1.2.4
model2vec==0.13.0
model2vec-rs==0.6.1
more-itertools==11.2.1
msoffcrypto-tool==6.1.2
multivolumefile==0.2.3
mypy-extensions==1.2.0
numpy-financial==1.1.0
olefile==0.47
oletools==0.60.2
omegaconf==2.4.0
onnxruntime==1.32.0
opencv-python-headless==5.1.0.95
pcodedmp==1.2.6
pdf2image==1.17.1
phonenumbers==9.0.45
pint==0.26.2
platformdirs==4.16.0
playa-pdf==1.1.0
polars==2.2.0
polars-runtime-32==2.2.0
presidio-analyzer==2.2.366
price-parser==0.5.1
protobuf==7.37.1
psutil==7.2.2
puremagic==2.3.0
py7zr==1.1.4
pyahocorasick==2.3.1
pyarrow==26.0.1
pybcj==1.0.8
pyclipper==1.4.0
pycountry==26.2.16
pycryptodomex==3.24.2
pydantic-xml==2.22.0
pydyf==0.13.0
pyhanko-cli==0.6.0
pyicu==2.17
pyphen==0.19.0
pyppmd==1.3.3
python-calamine==0.11.0
python-redlines==3.1.1
python-redlines-docxodus==3.1.1
quantulum3==0.12.0
rapidocr==3.10.1
red-black-tree-mod==1.22
requests-file==3.0.1
rnc2rng==2.9.0
rply==0.7.8
rstr==4.0.1
rtfde==0.1.2.2
ruamel-yaml==0.19.1
safetensors==0.8.0
saxonche==13.1.1
schedula==1.6.15
schwifty==2026.11.4
seaborn==0.13.2
shapely==2.2.0
signxml==5.4.1
six==1.17.0
snowballstemmer==3.2.1
soupsieve==4.1.5
striprtf==0.0.35
tantivy==0.27.0
tesserocr==2.13.0
text2num==3.1.0
textstat==0.7.13
texttable==1.7.5
tinycss2==1.5.1
tinyhtml5==2.1.0
tldextract==5.4.0
tokenizers==0.23.3
typeguard==4.7.0
weasyprint==70.0
webencodings==0.6.1
xmldiff==3.0
xsdata==26.12
zopfli==0.4.3
```

That combined resolve pinned numpy 2.4.6 and preshed 3.0.13 because presidio-analyzer was included. A later optional approval needs its own resolve against the then-current core lock. Prefer apt `python3-icu` over building `pyicu==2.17`.

## The image as built

Built and measured on 24 December 2026, with synthetic data. The files are in `apps/web/sandbox-image/`. From `apps/web`, `bun run sandbox:image <steps>` runs `lock`, `check` (are the locks still byte-identical?), `build`, `test`, `push` and `verify`. `manifest.json` describes the image and is baked into it. Its `manifestSha256` covers every input file, the locks, the installed packages and the attestation constants, but not the image's own digest. `release.json` binds the two. Changing any file of the image fails `manifest.test.ts` until the image is built, tested and pushed again.

| | |
| --- | --- |
| Image | `signloop-python`, pinned by digest in `release.json`; 535 MB compressed, 1.55 GB unpacked |
| Python | 3.14.4, 132 distributions: the 131 locked ones and `en_core_web_sm` 3.8.0 |
| System packages | 138 on top of the base, from the Ubuntu snapshot of 19 December 2026 (`apt.lock`) |
| Layers | One for the system, with everything deleted really gone, and one of about 0.3 MB for the guest's own scripts |

### What differs from the plan

- **LibreOffice cannot run under the memory filter.** It makes its call tables executable while it runs, and aborts when that is refused. A seccomp filter cannot be lifted for a child process. So `soffice` in the workspace is a small client, and a converter (`jail/office.py`) does the work in the same jail. It starts before any cell, runs as its own user (65533) with a filter that lacks only the `mprotect` rule, and takes an open file and a filter name, never a path, option or setting. All code of the model, and every program it starts, keeps the full filter. An exploited LibreOffice could run machine code as that user, still without network, privileges or a way into the Python process.
- **More is refused than the plan lists.** The filter also refuses files that exist only in memory (`memfd_create`), new namespaces, `ptrace` and `io_uring`. `/proc` is read-only, because a process could otherwise write machine code into itself through `/proc/self/mem`. Attestation probes these too.
- **The jail sees only approved programs.** `/usr` is shared, but `/usr/bin` in the jail is a folder of its own with only the programs of `allowed-executables.txt`. There is no shell. `sudo`, `mount` and the like exist only outside.
- **Attestation hashes the folders that hold programs, not all of `/usr`.** Reading 44,000 entries took 2 seconds on a cold disk. The image test and the build read all of them.
- **A machine that shuts down ends its jail first.** Frozen processes cannot answer the signal to end, and Vercel waited 20 seconds for them. `sl-init` leaves a small helper outside the jail that ends it. Deleting a machine now takes about 2 seconds.
- **`en_core_web_sm`, NLTK data and docopt** come by hash from `data.lock`. docopt is built offline in the image build and must match `wheels.lock`.

### Findings

- Carlito, Caladea and Liberation have every Turkish letter but not `₺`. DejaVu and Noto have it, and fontconfig falls back to them. A PDF that embeds one of the first three needs another font for that sign.
- LibreOffice never runs macros while converting, whatever its settings. The image test therefore also *opens* the macro fixture: with the policy file removed its macro runs, and with the policy it does not, even if the profile asks for macros.
- The platform adds a certificate file to `/usr/local/share` and does not keep folder times. The jail hides that folder, and `sl-init` sets the font folders' times again, or the font cache would be rebuilt in every session.
- Docker cannot start two of these jails at once on one computer: they compete for loop devices.

### Measured limits

`limits.json` holds them all. Every conversion of the image test runs under these.

| Limit | Value | Most ever used |
| --- | --- | --- |
| Processes and threads | `nproc` 256 per user, `pids.max` 256 | 14 (11 on the machine) |
| Open files | `nofile` 1,024 | 17 |
| Processor time of one conversion | 120 s | 6 s for a 3,000-paragraph DOCX, an 80-slide PPTX and a 20,000-row XLSX together |
| Memory | The machine's less 512 MiB (3,771 MiB) | 1,231 MiB for the same three, files in `/tmp` included |
| File size, `/tmp`, `/work` | 256 MiB, 1 GiB, 4 GiB with 20,480 inodes | |

Python itself has no processor limit: the cell's wall time and `cpu.max` bound it.

### Times on Vercel

From a computer in Turkey to `fra1`, 2 vCPU and 4 GB. A round trip through the SDK takes about 0.5 s from there, so the numbers inside the machine say more.

| | Samples | p50 | p95 | Target |
| --- | --- | --- | --- | --- |
| Cold: `Sandbox.create` to the first cell's result | 8 | 2.4 s | 7.4 s (the maximum) | p50 4 s or less: met |
| Warm: `sl-cell` alone, with an empty cell | 60 | 532 ms | 602 ms | p95 600 ms or less: **missed by 2 ms** |
| The same cell, timed inside the machine | 60 | 34 ms | 36 ms | |

- The cold samples are of the first build. The other rows are of the image now in `release.json`. Earlier runs of the warm row gave a p95 of 605 and 606 ms, 568 ms in the spike, and 756 ms on a busy computer. Nearly all of it is the way there and back, so measure again from a `fra1` Function before changing either the target or the code.
- The slowest cold start, 7.4 s, was the first after a push: creating the machine took 6.0 s. The other seven took 2.0 to 3.8 s, but they followed each other closely, so a machine after a long pause may be nearer the first.
- `sl-init` takes about 0.2 s in the machine (0.8 s with the round trip): mounts, cgroup, attestation and Python.
- Output reaches the server while the cell runs: the first line after 0.5 s, 3 s before the end.
- The cold samples upload the cell's code while `sl-init` runs. Code waits outside the jail, and no owner file goes in before the attestation is accepted.

### The server and the image together

`lib/python-workspace/cell.ts` ran real cells on 24 December 2026, with a disposable PostgreSQL and the private R2 bucket (synthetic data under a random prefix, deleted afterwards). 24 machines were used over all runs, never more than two at once, and each one's removal was confirmed by a lookup.

| Check | Result |
| --- | --- |
| A variable over 3 cells; an uploaded CSV read by pandas; a chart with its values and a table | The files saved had the digests they had in the machine, and both CSVs equalled the upload byte for byte |
| Time limit, Stop cell, Stop cell before the code had arrived | Variables kept each time; the result was there 1.3 s and 2.3 s after the press |
| Code that ignores Stop | Python ended and the cell was saved, 4.3 s after the press |
| A child out of memory, then Python itself | The first kept all variables. The second started a new Python, and saved files stayed |
| A reply stopped during a cell | The cell's file was saved, and the next reply went on with the same machine |
| DOCX, XLSX and PPTX to PDF | The Turkish line was in all three |
| Machine removed behind the server's back; machine near 40 minutes old | A new one with the same files, one of them from R2. The age was set in the database |
| Host lost after the cell, and during it | The first was saved from its receipt without a second run. The second answered `unknown`, and a new machine had the files from before |
| A cell of 197 s with a limit of 200 s | 201 s in all |
| Idle | The machine ended by itself after 5 min 45 s, and the next cell had its files |

The limit, Stop, restore, recycle and idle checks ran on the image in `release.json`. The upload, Office, lost-host and 200 s checks ran on the build before it, which differs only in the shutdown helper.

| Whole call of `runCell`, from Turkey | Samples | p50 | p95 |
| --- | --- | --- | --- |
| First cell of a chat, machine included | 5 | 3.5 s | 5.0 s (the maximum) |
| Later cell | 40 | 1.86 s | 1.96 s |

A later cell makes four calls one after the other: find the machine (0.2 s), send the code (0.6 s), run it (0.5 s) and read the receipt (0.5 s). If a `fra1` Function is not much faster, sending the code and reading the receipt with the run itself would save two of them.

### Run the live checks

Both start real machines, so ask the owner first. Run them from `apps/web`, in a checkout linked to the Vercel project. They delete every machine and confirm each by a lookup.

- `SIGNLOOP_LIVE_SANDBOX_TRIAL=manifest bun --no-env-file run test:task-sandbox --reporter=verbose` uses two machines: one for the policy, the attestation and the protocol, and one that runs the whole image test on the real kernel. `SANDBOX_IMAGE_COLD_STARTS=8` adds eight more to measure starts. It needs no database.
- `SIGNLOOP_LIVE_SANDBOX_TRIAL=workspace` runs the server's own cells and uses up to 16 machines in all; `-t` picks one test. It needs `SIGNLOOP_TEST_DATABASE_URL` (a disposable `localhost/signloop_test`). With the four `R2_*` variables it uses the real bucket under a random prefix that it empties.

## Image smoke test

Run this offline, inside the same deny-all sandbox the jobs use, after bytecode compile and installer removal. Fail the image if any step fails.

1. Assert `python3 -VV` matches the recorded 3.14 patch. Assert `pip`, `pip3`, `python3 -m pip`, `python3 -m ensurepip`, `uv` and `uvx` are absent. Assert `python3 -m ensurepip` fails.
2. Assert a TCP connect to a public address fails, and DNS lookup fails.
3. Assert `python3 -m pip install` cannot run, and that writing a new package into site-packages fails.
4. Import every direct core Python package and every transitive pin in the core lock. Load spaCy `en_core_web_sm`. Load NLTK `punkt_tab` English and Turkish from `/usr/share/nltk_data` with downloads disabled.
5. `fc-match Carlito`, `fc-match Caladea`, `fc-match "DejaVu Sans"`. Confirm the Turkish letters İıŞşĞğÇçÖöÜü exist in the chosen faces, and ₺ in DejaVu and Noto.
6. Render a one-line English PNG and a one-line Turkish PNG (`Sözleşme ücreti 1.250,50 TL`). Run `tesseract` with `-l eng` and `-l tur`. Assert the English line and the Turkish letters are read. Run the same pair through pytesseract.
7. Build a one-page PDF form with pypdf or reportlab, fill a text field, flatten or overlay, and read the value back.
8. Write a tiny XML file and a tiny XSD. Validate with xmlschema (`defuse='always'`) and with lxml `XMLSchema`. Confirm a DTD entity payload is rejected by defusedxml and by the hardened lxml parser.
9. Set `MPLBACKEND=Agg`, draw a two-point chart, save PNG, assert the file starts with the PNG signature.
10. Run `qpdf --check`, `pdftotext`, `pdfinfo`, `pdftoppm` and `sqlite3` on tiny fixtures. Run `ocrmypdf --jobs 1` on a one-page image PDF.
11. Convert a one-paragraph DOCX to PDF with the locked profile and `soffice --convert-to pdf:writer_pdf_Export`. Assert `pdftotext` returns the paragraph.
12. Build a two-slide PPTX with python-pptx. Put `Sözleşme ücreti 1.250,50 TL` on slide 1 in Carlito. Convert with `soffice --convert-to pdf:impress_pdf_Export`. Check for two pages, render page 1 with `pdftoppm -f 1 -l 1 -png`, assert the PNG signature and recover the exact line with `pdftotext`.
13. Convert a fixture whose auto-run macro would write a marker file in writable `/tmp`. Require a valid PDF and verify that the marker was never created.
14. Convert the DOCX to `.doc` and back to DOCX with explicit Writer filters. Write each result to a fresh directory under `/tmp`. Reopen the final DOCX and check the paragraph.

Use 2 vCPU, 4 GB of memory and the first image's 1 GiB jail `/tmp` and 256 MiB `fsize` throughout. Run every conversion under the [conversion rules](#security-notes-for-the-toolset). Measure peak memory, thread count, open files and CPU time. Record the resulting `nproc`, `nofile` and CPU limits and rerun the conversions under those limits.

In phase 8.2, also verify DOCX, XLSX and PPTX conversions under the proposed memory filter. The local text-to-PDF result covers only that conversion ([plan §16, item 11](unified-agent-chat-plan.md#16-open-decisions-for-the-owner)).

The owner approved LibreOffice and python-pptx for the first workspace image on 19 December 2026. The decision on the separate preview image remains open ([plan §16, item 7](unified-agent-chat-plan.md#16-open-decisions-for-the-owner)).

Owner decisions still open: AGPL commercial licences; explicit acceptance of LGPL and optional GPL imports; whether to bake e-imza trust anchors; whether to pin RapidFuzz 3.14.7 instead of 4.0.1; whether to approve PyICU via apt; whether to approve formulas (EUPL) and python-redlines-docxodus.
