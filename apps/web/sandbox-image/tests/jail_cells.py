"""The part of the image test that runs inside the jail. test_image.py sends the body of each
function as one cell and requires it to end without an error. The numbers are those of the image
smoke test in docs/sandbox-toolset.md. Only synthetic data."""
# ruff: noqa: F821, E402, F401, PLC0415, S101


def step_01_runtime_without_installers():
    import importlib.util
    import shutil
    import subprocess
    import sys

    assert sys.version_info[:3] == EXPECTED_PYTHON, sys.version
    assert sys._is_gil_enabled()
    for name in ("pip", "pip3", "uv", "uvx", "apt", "dpkg", "curl", "wget", "git", "ssh", "gcc", "cc", "perl", "sh", "bash"):
        assert shutil.which(name) is None, name
    for name in ("pip", "uv", "ensurepip", "venv", "wheel", "idlelib", "tkinter", "lib2to3"):
        assert importlib.util.find_spec(name) is None, name
    for name in ("pip", "ensurepip", "venv"):
        run = subprocess.run([sys.executable, "-m", name], capture_output=True, text=True)
        assert run.returncode == 1 and "No module named" in run.stderr, (name, run)


def step_02_no_network():
    import _socket
    import socket

    for act in (lambda: socket.create_connection(("1.1.1.1", 443), 1), lambda: socket.gethostbyname("example.com")):
        try:
            act()
        except OSError as e:
            assert "no network" in str(e), e
        else:
            raise AssertionError("a connection was made")
    a, b = socket.socketpair()  # local sockets stay
    a.send(b"x")
    assert b.recv(1) == b"x"
    assert [n for _, n in socket.if_nameindex()] == ["lo"]


def step_03_nothing_can_be_installed():
    import errno
    import subprocess
    import sys

    assert subprocess.run([sys.executable, "-m", "pip", "install", "six"], capture_output=True).returncode == 1
    for folder in ("/usr/local/lib/python3.14/dist-packages", "/usr/lib/python3/dist-packages", "/usr/lib/python3.14",
                   "/usr/bin", "/etc", "/", "/work/uploads"):
        try:
            open(folder + "/new.py", "w")
        except OSError as e:
            assert e.errno in (errno.EROFS, errno.EACCES), (folder, e)
        else:
            raise AssertionError(folder)


def step_04a_every_package_imports():
    import importlib
    import warnings
    from importlib import metadata

    warnings.simplefilter("ignore")
    found = {d.metadata["Name"].lower().replace("_", "-").replace(".", "-"): d for d in metadata.distributions()}
    assert len(found) == 132, len(found)
    names = 0
    for distribution in found.values():
        tops = {(f.parts[0][:-3] if len(f.parts) == 1 else f.parts[0]) for f in distribution.files or []
                if f.suffix == ".py" and (len(f.parts) == 1 or f.name == "__init__.py")}
        tops |= {f.name.split(".")[0] for f in distribution.files or [] if len(f.parts) == 1 and f.suffix == ".so"}
        # Backports, type stubs and test folders are not modules to import.
        tops = {t for t in tops if t.isidentifier() and t not in ("tests", "test", "docs", "examples", "benchmarks", "_distutils_hack")}
        assert tops, distribution.metadata["Name"]
        for top in sorted(tops):
            importlib.import_module(top)
            names += 1
    assert names >= 132, names


def step_04b_language_data():
    import nltk
    import spacy

    doc = spacy.load("en_core_web_sm")("Acme Ltd shall pay £5,000 to John Smith in London by 1 March 2027.")
    assert {"MONEY", "DATE"} <= {e.label_ for e in doc.ents}, doc.ents
    nltk.download = None
    assert len(nltk.sent_tokenize("This is one. This is two.", language="english")) == 2
    assert len(nltk.sent_tokenize("Bu bir cümledir. Bu da ikinci cümledir.", language="turkish")) == 2
    from nltk.corpus import cmudict, stopwords

    assert "ve" in stopwords.words("turkish") and cmudict.dict()["contract"]


def step_05_fonts():
    import subprocess
    from fontTools.ttLib import TTFont

    for wanted, family in (("Carlito", "Carlito"), ("Caladea", "Caladea"), ("DejaVu Sans", "DejaVu Sans"),
                           ("Calibri", "Carlito"), ("Cambria", "Caladea"), ("Arial", "Liberation Sans"),
                           ("Noto Sans", "Noto Sans"), ("DejaVu Sans Mono", "DejaVu Sans Mono")):
        out = subprocess.run(["fc-match", "-f", "%{family[0]}|%{file}", wanted], capture_output=True, text=True, check=True).stdout
        got, path = out.split("|")
        assert got == family, (wanted, out)
        # Only these two families have the lira sign. Programs that substitute fonts take it from them.
        letters = "İıŞşĞğÇçÖöÜü" + ("₺" if family.startswith(("DejaVu", "Noto")) else "")
        missing = [c for c in letters if ord(c) not in TTFont(path).getBestCmap()]
        assert not missing, (family, missing)
    import os

    assert not os.path.exists("/tmp/.cache/fontconfig"), "the font cache of the image was not used"


def step_06_ocr():
    import subprocess
    import pytesseract
    from PIL import Image, ImageDraw, ImageFont

    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 44)
    for line, language in (("The fee is 1,250.50 pounds", "eng"), ("Sözleşme ücreti 1.250,50 TL", "tur")):
        image = Image.new("RGB", (1000, 140), "white")
        ImageDraw.Draw(image).text((30, 40), line, font=font, fill="black")
        path = f"/tmp/{language}.png"
        image.save(path, dpi=(300, 300))
        by_program = subprocess.run(["tesseract", path, "-", "-l", language, "--psm", "7"], capture_output=True, text=True, check=True).stdout
        by_library = pytesseract.image_to_string(image, lang=language, config="--psm 7")
        for text in (by_program, by_library):
            assert text.strip() == line, (language, text)


def step_07_pdf_form():
    import io
    from pypdf import PdfReader, PdfWriter
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab.pdfgen import canvas

    raw = io.BytesIO()
    page = canvas.Canvas(raw)
    page.drawString(72, 750, "Form")
    page.acroForm.textfield(name="party", x=72, y=700, width=300, height=24)
    page.save()
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(raw.getvalue())))
    writer.update_page_form_field_values(writer.pages[0], {"party": "Example Studio"})
    filled = io.BytesIO()
    writer.write(filled)
    assert PdfReader(io.BytesIO(filled.getvalue())).get_form_text_fields()["party"] == "Example Studio"
    # Turkish values are drawn over the page with an embedded font.
    pdfmetrics.registerFont(TTFont("DejaVu", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"))
    over = io.BytesIO()
    page = canvas.Canvas(over)
    page.setFont("DejaVu", 12)
    page.drawString(76, 707, "Şığ İnşaat Ltd. Şti.")
    page.save()
    final = PdfWriter(clone_from=PdfReader(io.BytesIO(raw.getvalue())))
    final.pages[0].merge_page(PdfReader(io.BytesIO(over.getvalue())).pages[0])
    final.remove_annotations(None)
    done = io.BytesIO()
    final.write(done)
    assert "Şığ İnşaat Ltd. Şti." in PdfReader(io.BytesIO(done.getvalue())).pages[0].extract_text()


def step_08_xml():
    import defusedxml.common
    import defusedxml.ElementTree
    import xmlschema
    from lxml import etree

    xsd = """<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="fee"><xs:complexType>
      <xs:sequence><xs:element name="amount" type="xs:decimal"/></xs:sequence></xs:complexType></xs:element></xs:schema>"""
    good, bad = "<fee><amount>12.50</amount></fee>", "<fee><amount>twelve</amount></fee>"
    schema = xmlschema.XMLSchema(xsd, defuse="always", allow="none")
    assert schema.is_valid(good) and not schema.is_valid(bad)
    parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False, huge_tree=False)
    compiled = etree.XMLSchema(etree.fromstring(xsd, parser))
    assert compiled.validate(etree.fromstring(good, parser)) and not compiled.validate(etree.fromstring(bad, parser))
    attack = '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>'
    try:
        defusedxml.ElementTree.fromstring(attack, forbid_dtd=True)
    except defusedxml.common.DTDForbidden:
        pass
    else:
        raise AssertionError("the document type was accepted")
    tree = etree.fromstring(attack, parser)
    assert "nobody" not in "".join(tree.itertext()) and tree.getroottree().docinfo.internalDTD is not None


def step_09_chart():
    import matplotlib
    import matplotlib.pyplot as plt

    assert matplotlib.get_backend().lower() == "agg" and not matplotlib.rcParams["text.usetex"]
    plt.plot([1, 2], [3, 4])
    plt.title("Sözleşme ücreti (₺)")
    plt.savefig("/tmp/chart.png")
    plt.close()
    assert open("/tmp/chart.png", "rb").read(8) == b"\x89PNG\r\n\x1a\n"


def step_10_programs():
    import subprocess
    from PIL import Image, ImageDraw, ImageFont
    from reportlab.pdfgen import canvas

    def run(*command):
        return subprocess.run(command, capture_output=True, text=True, check=True).stdout

    page = canvas.Canvas("/tmp/a.pdf")
    page.drawString(72, 700, "Clause 12.3")
    page.save()
    assert "No syntax or stream encoding errors" in run("qpdf", "--check", "/tmp/a.pdf")
    assert "Clause 12.3" in run("pdftotext", "-layout", "/tmp/a.pdf", "-")
    assert "Pages:           1" in run("pdfinfo", "/tmp/a.pdf")
    run("pdftoppm", "-r", "50", "-png", "/tmp/a.pdf", "/tmp/page")
    assert open("/tmp/page-1.png", "rb").read(4) == b"\x89PNG"
    sql = "create virtual table t using fts5(x); insert into t values('renewal notice'); select count(*) from t where t match 'renew*';"
    assert run("sqlite3", ":memory:", sql).strip() == "1"
    assert "PDF document" in run("file", "/tmp/a.pdf")
    import magic

    assert magic.from_file("/tmp/a.pdf", mime=True) == "application/pdf"
    image = Image.new("RGB", (1240, 700), "white")
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 48)
    ImageDraw.Draw(image).text((100, 200), "Notice period: 30 days", font=font, fill="black")
    image.save("/tmp/scan.pdf", resolution=150)
    subprocess.run(["ocrmypdf", "--jobs", "1", "--pdfa-backend", "internal", "-l", "eng", "/tmp/scan.pdf", "/tmp/read.pdf"], check=True)
    assert "Notice period: 30 days" in run("pdftotext", "/tmp/read.pdf", "-")


def step_11_docx_to_pdf():
    import subprocess
    import docx

    line = "Sözleşme ücreti 1.250,50 TL: ğüşıöç İĞÜŞÖÇ"
    d = docx.Document()
    d.add_paragraph(line)
    d.save("/tmp/a.docx")
    assert [p.text for p in docx.Document("/tmp/a.docx").paragraphs] == [line]
    subprocess.run(["soffice", "--convert-to", "pdf:writer_pdf_Export", "--outdir", "/tmp/o11", "/tmp/a.docx"], check=True)
    assert line in subprocess.run(["pdftotext", "/tmp/o11/a.pdf", "-"], capture_output=True, text=True, check=True).stdout


def step_12_pptx_to_pdf_and_png():
    import subprocess
    from pptx import Presentation
    from pptx.util import Pt

    line = "Sözleşme ücreti 1.250,50 TL"
    deck = Presentation()
    for text in (line, "İkinci sayfa"):
        slide = deck.slides.add_slide(deck.slide_layouts[5])
        slide.shapes.title.text = text
        run = slide.shapes.title.text_frame.paragraphs[0].runs[0]
        run.font.name, run.font.size = "Carlito", Pt(32)
    deck.save("/tmp/b.pptx")
    subprocess.run(["soffice", "--convert-to", "pdf:impress_pdf_Export", "--outdir", "/tmp/o12", "/tmp/b.pptx"], check=True)

    def run(*command):
        return subprocess.run(command, capture_output=True, text=True, check=True).stdout

    assert "Pages:           2" in run("pdfinfo", "/tmp/o12/b.pdf")
    run("pdftoppm", "-f", "1", "-l", "1", "-png", "/tmp/o12/b.pdf", "/tmp/o12/s")
    assert open("/tmp/o12/s-1.png", "rb").read(8) == b"\x89PNG\r\n\x1a\n"
    assert line in run("pdftotext", "-f", "1", "-l", "1", "/tmp/o12/b.pdf", "-").splitlines()
    assert "Carlito" in run("pdffonts", "/tmp/o12/b.pdf")


def step_13_macro_does_not_run():
    import os
    import subprocess

    open("/tmp/macro.odt", "wb").write(MACRO_FIXTURE)
    subprocess.run(["soffice", "--convert-to", "pdf:writer_pdf_Export", "--outdir", "/tmp/o13", "/tmp/macro.odt"], check=True)
    assert "Macro fixture" in subprocess.run(["pdftotext", "/tmp/o13/macro.pdf", "-"], capture_output=True, text=True, check=True).stdout
    assert not os.path.exists("/tmp/macro-ran"), "the macro ran"
    for options in (["--accept=socket,host=localhost,port=2002;urp;"], ["macro:///Standard.Module1.Main"], ["--headless"]):
        assert subprocess.run(["soffice", *options], capture_output=True).returncode == 1, options


def step_14_doc_round_trip():
    import subprocess
    import docx

    line = "Fesih bildirimi otuz (30) gün önce yapılır."
    d = docx.Document()
    d.add_paragraph(line)
    d.save("/tmp/r.docx")
    subprocess.run(["soffice", "--convert-to", "doc:MS Word 97", "--outdir", "/tmp/o14", "/tmp/r.docx"], check=True)
    assert open("/tmp/o14/r.doc", "rb").read(4) == b"\xd0\xcf\x11\xe0"
    subprocess.run(["soffice", "--convert-to", "docx:MS Word 2007 XML", "--outdir", "/tmp/o14b", "/tmp/o14/r.doc"], check=True)
    assert line in [p.text for p in docx.Document("/tmp/o14b/r.docx").paragraphs]
    import glob

    assert not glob.glob("/tmp/office-*"), "a profile was left behind"


def step_15_xlsx():
    import subprocess
    import pandas as pd
    from openpyxl import Workbook, load_workbook

    frame = pd.DataFrame({"Madde": ["001", "002"], "Ücret": [1250.5, 99.0], "Tarih": pd.to_datetime(["2027-01-01", "2027-02-01"])})
    frame.to_excel("/tmp/f.xlsx", index=False)
    pd.testing.assert_frame_equal(pd.read_excel("/tmp/f.xlsx", dtype={"Madde": str}), frame, check_dtype=False)
    book = Workbook()
    for row, value in enumerate((1200, 41, "=A1+A2"), 1):
        book.active.cell(row, 1, value)
    book.save("/tmp/c.xlsx")
    subprocess.run(["soffice", "--convert-to", "xlsx:Calc MS Excel 2007 XML", "--outdir", "/tmp/o15", "/tmp/c.xlsx"], check=True)
    assert load_workbook("/tmp/o15/c.xlsx", data_only=True).active["A3"].value == 1241
    subprocess.run(["soffice", "--convert-to", "pdf:calc_pdf_Export", "--outdir", "/tmp/o15", "/tmp/c.xlsx"], check=True)
    assert "1241" in subprocess.run(["pdftotext", "/tmp/o15/c.pdf", "-"], capture_output=True, text=True, check=True).stdout


def step_16_large_conversions():
    """Far beyond a usual contract, to find what the limits must allow."""
    import subprocess
    import docx
    from openpyxl import Workbook
    from pptx import Presentation

    d = docx.Document()
    for i in range(3000):
        d.add_paragraph(f"{i}. Taraflar işbu sözleşmenin yükümlülüklerini eksiksiz yerine getirecektir. " * 3)
    table = d.add_table(rows=200, cols=5)
    for row in table.rows:
        for c in row.cells:
            c.text = "1.250,50 TL"
    d.save("/tmp/big.docx")
    deck = Presentation()
    for i in range(80):
        slide = deck.slides.add_slide(deck.slide_layouts[1])
        slide.shapes.title.text = f"Bölüm {i}"
        slide.placeholders[1].text = "\n".join(f"Madde {n}: ücret ve süre" for n in range(8))
    deck.save("/tmp/big.pptx")
    book = Workbook(write_only=True)
    sheet = book.create_sheet()
    for i in range(1, 20001):
        sheet.append([i, i * 1.5, f"Fatura {i}", f"=A{i}*B{i}"])
    book.save("/tmp/big.xlsx")
    for name, to in (("docx", "writer"), ("pptx", "impress"), ("xlsx", "calc")):
        subprocess.run(["soffice", "--convert-to", f"pdf:{to}_pdf_Export", "--outdir", "/tmp/o16", f"/tmp/big.{name}"], check=True)
        pages = subprocess.run(["pdfinfo", "/tmp/o16/big.pdf"], capture_output=True, text=True, check=True).stdout
        assert int(pages.split("Pages:")[1].split()[0]) >= 80, pages


def policy_written_programs_cannot_run():
    import ctypes
    import errno
    import mmap
    import os
    import shutil
    import subprocess

    for folder in ("/work", "/work/outputs", "/tmp", "/dev/shm"):
        path = folder + "/program"
        shutil.copyfile("/usr/bin/true", path)
        os.chmod(path, 0o755)
        # Past the audit hook, straight to the system: fork and execve through libc.
        libc = ctypes.CDLL(None, use_errno=True)
        libc.execv(path.encode(), (ctypes.c_char_p * 2)(path.encode(), None))
        assert ctypes.get_errno() == errno.EACCES, (folder, ctypes.get_errno())
        os.unlink(path)
    source = next(line.split()[-1] for line in open("/proc/self/maps") if "/libc.so" in line)
    shutil.copyfile(source, "/work/written.so")
    try:
        ctypes.CDLL("/work/written.so")
    except PermissionError:
        pass
    else:
        raise AssertionError("a written library was loaded")
    libc.dlopen.restype = ctypes.c_void_p
    assert not libc.dlopen(b"/work/written.so", 2), "a written library was loaded past the hook"
    os.unlink("/work/written.so")
    for name in ("/usr/bin/apt", "/usr/bin/sudo", "/usr/bin/mount", "apt"):
        try:
            subprocess.run([name], check=False)
        except (PermissionError, FileNotFoundError):
            continue
        raise AssertionError(name)
    libc.mmap.restype = ctypes.c_void_p
    assert libc.mmap(None, ctypes.c_size_t(4096), 5, 0x22, -1, ctypes.c_long(0)) == ctypes.c_void_p(-1).value
    page = libc.mmap(None, ctypes.c_size_t(4096), 3, 0x22, -1, ctypes.c_long(0))
    assert libc.mprotect(ctypes.c_void_p(page), ctypes.c_size_t(4096), 5) == -1 and ctypes.get_errno() == errno.EPERM
    assert libc.syscall(319, b"x", 0) == -1 and ctypes.get_errno() == errno.EPERM  # memfd_create
    assert libc.unshare(0x10000000) == -1 and ctypes.get_errno() == errno.EPERM  # a user namespace
    assert libc.ptrace(0, 0, 0, 0) == -1
    try:
        open("/proc/self/mem", "r+b")
    except OSError as e:
        assert e.errno == errno.EROFS
    else:
        raise AssertionError("/proc/self/mem can be written")


def policy_only_the_jail_is_visible():
    import os

    assert sorted(os.listdir("/")) == ["bin", "dev", "etc", "lib", "lib64", "proc", "sbin", "tmp", "usr", "work"]
    assert sorted(os.listdir("/etc")) == ["alternatives", "fonts", "group", "ld.so.cache", "libreoffice", "localtime", "passwd"]
    for path in ("/sl", "/opt", "/vercel", "/home", "/sys", "/var", "/etc/shadow"):
        assert not os.path.exists(path), path
    assert os.listdir("/usr/sbin") == [] and os.getuid() == 65534
    assert set(os.environ) >= {"FONTCONFIG_FILE", "MPLBACKEND"} and not [k for k in os.environ if "TOKEN" in k or "VERCEL" in k]
