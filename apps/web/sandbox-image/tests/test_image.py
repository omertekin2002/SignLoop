#!/usr/bin/python3 -IB
"""The image test. Runs as root inside the built image, in a disposable machine or container:

    test_image.py [name ...]      without names, everything

It starts the workspace with the image's own sl-init and drives it with sl-cell, sl-stage and
sl-interrupt exactly as the server does, so what passes here passes under the real jail. The machine
is spent afterwards. Prints one JSON line per test, then a summary; exits 1 if any failed.
`bun run sandbox:image test` runs it in a container without a network.
"""
import ast
import hashlib
import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import traceback
import zipfile

HERE = os.path.dirname(os.path.realpath(__file__))
CG, WORK = "/sys/fs/cgroup/sl", "/sl/jail/work"
LIMITS = json.load(open("/opt/sl/limits.json"))
counter = [0]
measured = {}
facts = {}


def macro_fixture():
    """A text document whose macro writes a file as soon as it is opened."""
    head = '<?xml version="1.0" encoding="UTF-8"?>\n'
    oasis, ooo = "urn:oasis:names:tc:opendocument:xmlns", "http://openoffice.org/2000"
    event = ('<script:event-listener script:language="ooo:script" script:event-name="{}" xlink:type="simple" '
             'xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document"/>')
    parts = {
        "content.xml": f'<office:document-content xmlns:office="{oasis}:office:1.0" xmlns:text="{oasis}:text:1.0" xmlns:script="{oasis}:script:1.0" '
                       'xmlns:ooo="http://openoffice.org/2004/office" xmlns:xlink="http://www.w3.org/1999/xlink" '
                       'xmlns:dom="http://www.w3.org/2001/xml-events" office:version="1.3"><office:scripts><office:event-listeners>'
                       + event.format("dom:load") + event.format("office:load-finished")
                       + '</office:event-listeners></office:scripts><office:body><office:text><text:p>Macro fixture</text:p></office:text></office:body>'
                       '</office:document-content>',
        "Basic/script-lc.xml": '<!DOCTYPE library:libraries PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "libraries.dtd">'
                               f'<library:libraries xmlns:library="{ooo}/library" xmlns:xlink="http://www.w3.org/1999/xlink">'
                               '<library:library library:name="Standard" library:link="false"/></library:libraries>',
        "Basic/Standard/script-lb.xml": '<!DOCTYPE library:library PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "library.dtd">'
                                        f'<library:library xmlns:library="{ooo}/library" library:name="Standard" library:readonly="false" '
                                        'library:passwordprotected="false"><library:element library:name="Module1"/></library:library>',
        "Basic/Standard/Module1.xml": '<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">'
                                      f'<script:module xmlns:script="{ooo}/script" script:name="Module1" script:language="StarBasic">'
                                      'Sub Main\n  Dim f As Integer\n  f = FreeFile\n  Open "/tmp/macro-ran" For Output As #f\n  Close #f\nEnd Sub\n</script:module>',
    }
    listed = "".join(f'<manifest:file-entry manifest:full-path="{name}" manifest:media-type="text/xml"/>' for name in parts)
    kind = "application/vnd.oasis.opendocument.text"
    parts["META-INF/manifest.xml"] = (f'<manifest:manifest xmlns:manifest="{oasis}:manifest:1.0" manifest:version="1.3">'
                                      f'<manifest:file-entry manifest:full-path="/" manifest:version="1.3" manifest:media-type="{kind}"/>{listed}</manifest:manifest>')
    raw = io.BytesIO()
    with zipfile.ZipFile(raw, "w") as archive:
        archive.writestr("mimetype", kind)
        for name, body in parts.items():
            archive.writestr(name, head + body)
    return raw.getvalue()


# --- What the server does -------------------------------------------------------------------------


def upload(path, data):
    with open(path, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode())
    os.chown(path, 1000, 1000)


def command(name, *args, timeout=240):
    return subprocess.run([f"/opt/sl/bin/{name}", *map(str, args)], capture_output=True, env={}, cwd="/", timeout=timeout)


def receipt_of(cell_id, output):
    """The receipt, checked against the digest that must be the last line."""
    match = re.fullmatch(rb"SL-RECEIPT ([0-9a-f]{64})", output.rstrip(b"\n").split(b"\n")[-1])
    assert match, output[-300:]
    data = open(f"/sl/ctl/receipts/{cell_id}.json", "rb").read()
    assert hashlib.sha256(data).hexdigest().encode() == match[1]
    return json.loads(data)


def start_cell(code, wall=60000):
    counter[0] += 1
    cell_id = f"c{counter[0]}"
    upload(f"/sl/inbox/{cell_id}.py", code)
    return cell_id, subprocess.Popen(["/opt/sl/bin/sl-cell", cell_id, str(wall)], stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, env={}, cwd="/")


def cell(code, wall=60000):
    cell_id, child = start_cell(code, wall)
    out, err = child.communicate(timeout=wall / 1000 + 60)
    assert child.returncode == 0, (child.returncode, err[-800:])
    receipt = receipt_of(cell_id, out)
    receipt["relayed"] = out[: out.rindex(b"SL-RECEIPT")]
    return receipt


def value(code, wall=60000):
    receipt = cell(code, wall)
    assert receipt["reported"]["status"] == "ok", receipt["reported"]
    return receipt["reported"]["value"]


def stage(files=(), remove=(), resend=()):
    request = []
    for i, (path, data, *more) in enumerate(files):
        upload(f"/sl/inbox/s{i}", data)
        data = data if isinstance(data, bytes) else data.encode()
        request.append({"path": path, "staged": f"/sl/inbox/s{i}", "sha256": hashlib.sha256(data).hexdigest(),
                        "readOnly": True, **(more[0] if more else {})})
    upload("/sl/inbox/stage.json", json.dumps({"files": request, "remove": list(remove), "resend": list(resend)}))
    run = command("sl-stage")
    assert run.returncode == 0, run.stderr
    return json.loads(run.stdout)


def cgroup(name):
    return open(f"{CG}/{name}").read()


def frozen():
    return "frozen 1" in cgroup("cgroup.events")


def changes(receipt):
    seen = receipt["observed"]
    return {f["path"]: f["change"] for f in seen["files"]}, set(seen["removed"]), {u["path"]: u["reason"] for u in seen["unsynced"]}


# --- Tests ----------------------------------------------------------------------------------------


def test_attestation():
    """Attested before Python started, with every forbidden act refused by the system itself."""
    a = facts["init"]["attestation"]
    assert a["probes"] == {"dns": "EAI", "tcp": "ENETUNREACH", "exec": "EACCES", "sitePackages": "EROFS",
                           "executableMemory": "EPERM", "madeExecutable": "EPERM", "memoryFile": "EPERM", "ownCode": "EROFS"}, a["probes"]
    assert (a["uid"], a["gid"], a["groups"], a["capabilities"], a["noNewPrivs"], a["seccomp"]) == (65534, 65534, 0, False, True, 2)
    assert a["interfaces"] == ["lo"]
    assert (a["limits"]["pidsMax"], a["limits"]["swapMax"], a["limits"]["memoryReserveBytes"]) == (256, "0", LIMITS["memoryReserveBytes"])
    manifest = json.load(open("/usr/share/signloop/manifest.json"))
    if "manifestSha256" in manifest:
        assert {k: a[k] for k in manifest["attestation"]} == manifest["attestation"]
        assert a["manifestSha256"] == manifest["manifestSha256"]
    assert command("sl-init").stdout.decode().strip() == json.dumps(facts["init"]), "a second start must change nothing"


def test_inventory_is_the_allowlist():
    """The jail shows exactly the approved programs, and the image keeps no installer or compiler."""
    allowed = {line.strip() for line in open("/usr/share/signloop/allowed-executables.txt") if line.startswith("/")}
    shown = set(jail_programs())
    assert shown == allowed, (sorted(shown - allowed), sorted(allowed - shown))
    for name in ("apt", "apt-get", "dpkg", "curl", "wget", "git", "ssh", "scp", "pip", "pip3", "uv", "gcc", "cc", "ld", "as", "perl", "node", "bun", "claude"):
        for folder in ("/usr/bin", "/usr/sbin", "/usr/local/bin"):
            assert not os.path.lexists(f"{folder}/{name}"), (folder, name)
    raised = subprocess.run(["find", "/", "-xdev", "-perm", "/6000", "-type", "f", "-not", "-path", "/proc/*"], capture_output=True, text=True).stdout.split()
    assert raised in (["/usr/bin/sudo.ws"], []), raised


def jail_programs():
    receipt = cell("import sys\nsys.path.insert(0, '/usr/lib/signloop')\nimport inventory\n"
                   "print('\\n'.join(line.split(' ')[0] for line in inventory.executables('/usr', deep=True)))")
    assert receipt["reported"]["status"] == "ok", receipt["reported"]
    return receipt["reported"]["stdout"].split()


def test_state_survives_cells():
    assert value("import itertools\ndef add(n): return total + n\ntotal = 40") is None
    assert value("total += 1\nadd(1)") == "42"
    receipt = cell("raise ValueError('kept')")
    assert receipt["reported"]["status"] == "error"
    error = receipt["reported"]["error"]
    assert (error["name"], error["message"]) == ("ValueError", "kept") and "raise ValueError('kept')" in error["traceback"] and "kernel.py" not in error["traceback"]
    assert value("add(2)") == "43" and frozen()
    assert cell("def f(:\n pass")["reported"]["error"]["name"] == "SyntaxError"


def test_output_arrives_before_the_end():
    cell_id, child = start_cell("import time, sys, subprocess\nprint('first')\ntime.sleep(2)\nprint('second')\n"
                                "subprocess.run(['/usr/bin/file', '--version'])\nprint('to stderr', file=sys.stderr)")
    started = time.monotonic()
    assert child.stdout.readline() == b"first\n"
    early = time.monotonic() - started
    out, err = child.communicate(timeout=30)
    late = time.monotonic() - started
    assert early < 1.8 and late - early > 1, (early, late)
    receipt = receipt_of(cell_id, b"first\n" + out)
    assert receipt["reported"]["stdout"].startswith("first\nsecond\nfile-5") and receipt["reported"]["stderr"] == err.decode() == "to stderr\n"


def test_output_limits():
    receipt = cell("import sys\nsys.stdout.write('ğ' * 300000)\nsys.stderr.write('e' * 100000)")
    said = receipt["reported"]
    assert len(receipt["relayed"]) <= LIMITS["stdoutBytes"] + 1
    assert len(said["stdout"].encode()) <= LIMITS["stdoutBytes"] + 100 and "bytes left out]" in said["stdout"]
    assert len(said["stderr"].encode()) <= LIMITS["stderrBytes"] + 100
    name = f".logs/{receipt['cellId']}.txt"
    assert changes(receipt)[0][name] == "added"
    log = next(f for f in receipt["observed"]["files"] if f["path"] == name)
    assert log["size"] == 700000 and hashlib.sha256(open(log["outbox"], "rb").read()).hexdigest() == log["sha256"]
    assert cell("import os\nos.write(1, b'\\xff' * 60000)")["reported"]["stdout"].encode().__len__() <= LIMITS["stdoutBytes"] + 100
    # The cell cannot pass off a receipt of its own.
    forged = cell("print('SL-RECEIPT ' + '0' * 64, end='')")
    assert forged["reported"]["stdout"] == "SL-RECEIPT " + "0" * 64
    assert len(value("'x' * 100000").encode()) <= 4096


def test_displays():
    receipt = cell("""
import pandas as pd, matplotlib.pyplot as plt
from PIL import Image
plt.figure(figsize=(30, 4)); plt.plot([1, 2]); plt.show()
display(pd.DataFrame({'Ücret': range(80), 'b': [None] + ['x' * 500] * 79}))
display(Image.new('RGB', (4000, 100)))
pd.DataFrame({'n': [1, 2]}, index=pd.Index(['ü', 'v'], name='Taraf'))
""")
    said = receipt["reported"]
    assert said["status"] == "ok" and said["stderr"] == "", said
    kinds = [(d["kind"], d["path"].rsplit("/", 1)[1]) for d in said["displays"]]
    assert kinds == [("table", "1.csv"), ("image", "2.png"), ("table", "3.csv"), ("image", "4.png")], kinds
    first, last = said["displays"][0], said["displays"][2]
    assert first["columns"] == ["Ücret", "b"] and len(first["rows"]) == 50 and first["truncated"] and first["rows"][0] == ["0", ""]
    assert len(first["rows"][1][1].encode()) <= 200
    assert last == {"kind": "table", "path": last["path"], "columns": ["Taraf", "n"], "rows": [["ü", "1"], ["v", "2"]],
                    "totalRows": 2, "truncated": False}
    assert first["totalRows"] == 80
    assert said["value"] == "DataFrame, 2 rows × 1 columns"
    changed, _, _ = changes(receipt)
    assert {d["path"] for d in said["displays"]} == set(changed)
    from struct import unpack

    for d in (said["displays"][1], said["displays"][3]):
        data = open(f"{WORK}/{d['path']}", "rb").read()
        assert max(unpack(">II", data[16:24])) == 2000, unpack(">II", data[16:24])
    many = cell("import matplotlib.pyplot as plt\nfor i in range(12): plt.figure()")["reported"]
    assert len(many["displays"]) == 8 and "4 more displays" in many["stderr"]


def test_whole_tables_and_plotted_values_are_kept():
    """Every row of a shown table, and the values behind a chart, as a CSV beside the display."""
    import csv

    receipt = cell("""
import numpy as np, pandas as pd, matplotlib.pyplot as plt
long = pd.DataFrame({'Ay': [f'Ocak {i}\\n"x", y' for i in range(1200)], 'n': np.arange(1200) / 4})
display(long)
plt.bar(['a', 'b'], [-1, 2]); display(plt.gcf(), data={'k': ['a', 'b'], 'v': [-1, 2.5]})
odd = pd.DataFrame({'t': ['=1+1', '+cmd', '-x', '@a', '-5', '+90 532', 'plain', None, '\\x00z'], '=h': [-1, -2.5, 3, 4, 5, 6, 7, 8, float('nan')]})
odd.groupby('=h', dropna=False).sum()
""")
    said = receipt["reported"]
    assert said["status"] == "ok", said["error"]
    assert [(d["kind"], d["path"].rsplit("/", 1)[1]) for d in said["displays"]] == [("table", "1.csv"), ("image", "2.png"), ("table", "3.csv")]
    copies = {f["path"].rsplit("/", 1)[1]: open(f["outbox"], "rb").read().decode() for f in receipt["observed"]["files"] if f["path"].endswith(".csv")}
    assert set(copies) == {"1.csv", "2.csv", "3.csv"}
    whole = list(csv.reader(copies["1.csv"].splitlines(keepends=True)))
    assert len(whole) == 1201 and whole[0] == ["Ay", "n"] and whole[-1] == ['Ocak 1199\n"x", y', "299.75"]
    assert said["displays"][0]["totalRows"] == 1200 and len(said["displays"][0]["rows"]) == 50 and said["displays"][0]["truncated"]
    assert copies["2.csv"] == "k,v\na,-1.0\nb,2.5\n", copies["2.csv"]
    by_label = dict(csv.reader(copies["3.csv"].splitlines()))
    assert by_label == {"'=h": "t", "-2.5": "'+cmd", "-1.0": "'=1+1", "3.0": "'-x", "4.0": "'@a", "5.0": "-5", "6.0": "+90 532", "7.0": "plain",
                        "8.0": "", "": "\ufffdz"}, by_label
    # More than a file may hold: cut after a whole row, and said so.
    cut = cell("display(pd.DataFrame({'a': ['x' * 1000] * 70000}))\nplt.close('all')", 120000)
    [table] = cut["reported"]["displays"]
    [copy] = cut["observed"]["files"]
    assert table["truncated"] and table["totalRows"] == 70000 and LIMITS["fileBytes"] - 1002 < copy["size"] <= LIMITS["fileBytes"]
    assert open(copy["outbox"], "rb").read()[-3:] == b"xx\n"
    small = cell("display(pd.DataFrame({'a': range(3)}))")["reported"]["displays"][0]
    assert (small["truncated"], small["totalRows"]) == (False, 3)


def test_a_file_the_server_could_not_keep_is_named_again():
    cell("open('/work/outputs/again.txt', 'w').write('x')")
    assert changes(cell("pass"))[0] == {}
    assert stage(resend=["outputs/again.txt", "never"]) == {"ok": True}
    assert changes(cell("pass"))[0] == {"outputs/again.txt": "added"}


def test_forged_reports_keep_their_shape():
    """Model code owns the kernel, so it can send anything. The receipt stays well formed, and what
    root observed is untouched."""
    receipt = cell("""
import gc, json, os, socket
for s in [o for o in gc.get_objects() if isinstance(o, socket.socket)]:
    try:
        s.setblocking(True)
        s.sendall(json.dumps({'status': 'ok', 'value': 'v' * 9000, 'stdout': 'forged', 'observed': {'outcome': 'exited'}, 'files': ['/etc/shadow'],
          'error': {'name': 5}, 'displays': [{'kind': 'image', 'path': '../../etc/shadow'}, {'kind': 'image', 'path': '.display/c1/../../x.png'},
          {'kind': 'table', 'path': 7}, 3] + [{'kind': 'table', 'path': '.display/%s/1.csv' % 'x', 'columns': 1, 'rows': 2}] * 500}).encode() + b'\\n')
    except OSError:
        pass
""")
    said, seen = receipt["reported"], receipt["observed"]
    assert len(said["value"].encode()) <= 4096 and said["stdout"] == "" and said["displays"] == [] and seen["files"] == [], receipt
    assert set(said) == {"status", "stdout", "stderr", "value", "error", "displays"}


def test_python_cannot_withhold_a_receipt():
    """A cell may close the socket Python takes cells from, or leave a thread that takes them first."""
    find = "import gc, socket, threading\nservers = [o for o in gc.get_objects() if isinstance(o, socket.socket) and o.fileno() > 0 and o.getsockopt(1, 30)]\n"
    for code in ("import time\nsocket.socket.accept = lambda s: time.sleep(9999)\nservers[0].shutdown(socket.SHUT_RDWR)", "for s in servers: s.close()", "def take():\n  while True: held.append(servers[0].accept())\nheld = []\nthreading.Thread(target=take, daemon=True).start()"):
        assert cell(find + code)["reported"]["status"] == "ok"
        # cell() itself requires a receipt. Whether Python or the thread takes a cell is left to chance,
        # so only the socket that was shut down has to cost one.
        results = [cell("1 + 1", 1500) for _ in range(2)]
        lost = [r for r in results if r["observed"]["kernelReplaced"]]
        assert all(r["observed"]["outcome"] in ("killed", "timeout") for r in lost), results
        assert lost or "shutdown" not in code, results
        while not cell("import os\nos.kill(os.getpid(), 9)", 1500)["observed"]["kernelReplaced"]:
            pass
        assert value("1 + 1") == "2"


def test_stop_keeps_state():
    value("kept = 41")
    for how in ("timeout", "interrupted"):
        cell_id, child = start_cell("import time\nwhile True: time.sleep(0.01)", 1000 if how == "timeout" else 60000)
        if how == "interrupted":
            time.sleep(0.7)
            epoch = json.load(open("/sl/ctl/kernel.json"))["epoch"]
            assert json.loads(command("sl-interrupt", cell_id, epoch + 1).stdout) == {"ok": False, "reason": "not_running"}
            answer = json.loads(command("sl-interrupt", cell_id, epoch).stdout)
            assert answer["ok"], answer
        out, _ = child.communicate(timeout=30)
        receipt = receipt_of(cell_id, out)
        assert (receipt["observed"]["outcome"], receipt["observed"]["kernelReplaced"]) == (how, False), receipt["observed"]
        assert receipt["reported"]["error"]["name"] == "KeyboardInterrupt"
        assert receipt["observed"]["wallMs"] < 2500
        assert value("kept + 1") == "42"
    # A caller that has not heard of a new Python yet still reaches the cell. One that names a later
    # Python than the cell's does not.
    retire()
    cell_id, child = start_cell("import time\nwhile True: time.sleep(0.01)")
    time.sleep(0.8)
    assert json.loads(command("sl-interrupt", cell_id, epoch).stdout)["ok"]
    out, _ = child.communicate(timeout=30)
    assert receipt_of(cell_id, out)["observed"]["outcome"] == "interrupted"
    # The digest of a finished cell, and a cell nobody knows.
    assert json.loads(command("sl-interrupt", cell_id, 1).stdout)["ok"]
    assert json.loads(command("sl-interrupt", "c999", 1).stdout) == {"ok": False, "reason": "not_running"}


def test_a_cell_that_will_not_stop():
    before = cell("kept = 1\nopen('/work/outputs/before.txt', 'w').write('saved')")
    receipt = cell("while True:\n  try:\n    while True: pass\n  except BaseException: pass", 1000)
    seen = receipt["observed"]
    assert (seen["outcome"], seen["kernelReplaced"]) == ("timeout", True) and 3900 < seen["wallMs"] < 7000, seen
    after = cell("open('/work/outputs/before.txt').read() + str('kept' in globals())")
    assert after["reported"]["value"] == "'savedFalse'" and after["epoch"] == before["epoch"] + 1


def test_out_of_memory():
    full = cgroup("memory.max")
    machine = int(re.search(r"MemTotal:\s+(\d+)", open("/proc/meminfo").read())[1]) * 1024
    if machine > 5 * 2**30:  # a developer's computer: the same limit, at a size that spares it
        open(f"{CG}/memory.max", "w").write(str(700 * 2**20))
    try:
        epoch = cell("kept = 1")["epoch"]
        # Only the largest process is ended: a program the cell started, not Python with its variables.
        child = cell("import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'b = []\\nwhile True: b.append(b\"x\" * 2**24)']).returncode")
        assert (child["observed"]["outcome"], child["observed"]["kernelReplaced"], child["reported"]["value"]) == ("oom", False, "-9"), child
        assert value("kept") == "1"
        receipt = cell("blocks = []\nwhile True: blocks.append(bytearray(b'x' * 2**24))")
        seen = receipt["observed"]
        assert (seen["outcome"], seen["kernelReplaced"]) == ("oom", True), receipt
        assert receipt["reported"]["status"] == "error" and seen["peakMemoryBytes"] > 0.8 * int(cgroup("memory.max"))
        after = cell("'kept' in globals()")
        assert after["reported"]["value"] == "False" and after["epoch"] >= epoch + 1
        measured["oomPeakMiB"] = seen["peakMemoryBytes"] >> 20
    finally:
        open(f"{CG}/memory.max", "w").write(full)


def test_process_limit():
    threads = int(cgroup("pids.current"))
    text = value("""
import subprocess
held, stopped = [], None
try:
    for _ in range(400): held.append(subprocess.Popen(['/usr/bin/sqlite3'], stdin=subprocess.PIPE))
except BlockingIOError as e: stopped = type(e).__name__
n = len(held)
for p in held: p.kill()
for p in held: p.wait()
(n, stopped)""")
    count, stopped = ast.literal_eval(text)
    assert 0 <= 256 - threads - count <= 3 and stopped == "BlockingIOError", (threads, text)
    assert int(cgroup("pids.max")) == 256 and value("1 + 1") == "2"
    # Orphans are collected, so they cannot use up the limit.
    before = int(cgroup("pids.current"))
    value("import subprocess, sys\nfor _ in range(20): subprocess.run([sys.executable, '-c', 'import os; os.fork() or os._exit(0)'])")
    time.sleep(0.2)
    cell("import time; time.sleep(0.2)")
    assert int(cgroup("pids.current")) <= before, (before, cgroup("pids.current"))


def test_frozen_between_cells():
    value("import threading\nticks = 0\ndef spin():\n  global ticks\n  while True: ticks += 1\nthreading.Thread(target=spin, daemon=True).start()")
    assert frozen()
    usage = lambda: int(re.search(r"usage_usec (\d+)", cgroup("cpu.stat"))[1])  # noqa: E731
    before = usage()
    time.sleep(0.5)
    assert usage() == before, "code ran between cells"
    retire()


def retire():
    """A new Python, for the tests after one that leaves threads behind."""
    receipt = cell("import os\nos.kill(os.getpid(), 9)")
    assert (receipt["observed"]["outcome"], receipt["observed"]["kernelReplaced"]) == ("killed", True), receipt


def test_file_changes():
    value("import os\nopen('/work/outputs/a.csv', 'w').write('1')\nopen('/work/notes.txt', 'w').write('n')\nopen('/work/scratch/s', 'w').write('s')")
    receipt = cell("s = os.stat('/work/outputs/a.csv')\nopen('/work/outputs/a.csv', 'w').write('2')\n"
                   "os.utime('/work/outputs/a.csv', ns=(s.st_atime_ns, s.st_mtime_ns))\nos.remove('/work/notes.txt')\n"
                   "os.makedirs('/work/outputs/Türkçe', exist_ok=True)\nopen('/work/outputs/Türkçe/ğ.txt', 'w').write('ğ')")
    changed, removed, unsynced = changes(receipt)
    assert changed == {"outputs/a.csv": "modified", "outputs/Türkçe/ğ.txt": "added"} and removed == {"notes.txt"} and not unsynced, receipt
    copy = next(f for f in receipt["observed"]["files"] if f["path"] == "outputs/a.csv")
    info = os.stat(copy["outbox"])
    assert open(copy["outbox"]).read() == "2" and (info.st_uid, info.st_mode & 0o777) == (0, 0o440)
    assert changes(cell("pass"))[0] == {}
    many = cell("for i in range(100): open(f'/work/f{i:03}', 'w').write(str(i))")
    assert len(many["observed"]["files"]) == 64 and many["observed"]["unsyncedCount"] == 36 and [u["reason"] for u in many["observed"]["unsynced"]] == ["too_many"] * 36
    assert len(cell("pass")["observed"]["files"]) == 36, "what did not fit must come with the next cell"
    cell("for i in range(100): os.remove(f'/work/f{i:03}')")


def test_nothing_outside_work_can_be_copied():
    """Links, pipes, sockets, second names and strange names are named, never followed or copied."""
    receipt = cell("""
import os, socket
o = '/work/outputs/'
os.symlink('/etc/passwd', o + 'link'); os.symlink('../../../../../../etc/shadow', o + 'up'); os.symlink('/', o + 'folder')
os.symlink('/work/uploads', '/work/alias')
open(o + 'one', 'w').write('x'); os.link(o + 'one', o + 'two')
os.mkfifo(o + 'pipe'); s = socket.socket(socket.AF_UNIX); s.bind(o + 'socket')
open(o + 'back\\\\slash', 'w'); open(o + 'line\\nbreak', 'w'); open(o + 'e\\u0301', 'w'); open(os.fsencode(o) + b'\\xff', 'w'); os.mkdir('/work/Uploads'); open('/work/Uploads/x', 'w')
with open(o + 'big', 'wb') as f: f.truncate(65 * 2**20)
refused = 0
for act in (lambda: os.rename('/work/uploads', '/work/u2'), lambda: os.rmdir('/work/contracts'), lambda: open('/work/.logs/x', 'w'),
            lambda: os.mknod('/work/dev', 0o20666, os.makedev(1, 1)), lambda: os.chroot('/work')):
    try: act()
    except PermissionError: refused += 1
refused""")
    assert receipt["reported"]["value"] == "5", receipt["reported"]
    changed, _, unsynced = changes(receipt)
    assert changed == {}, changed
    assert unsynced["outputs/big"] == "too_large" and unsynced["outputs/one"] == unsynced["outputs/two"] == "hard_link"
    assert all(unsynced[p] == "not_regular" for p in ("outputs/link", "outputs/up", "outputs/folder", "alias", "outputs/pipe", "outputs/socket")), unsynced
    assert sorted(unsynced.values()).count("invalid_path") == 5, unsynced
    cell("import shutil\nshutil.rmtree('/work/outputs'); os.mkdir('/work/outputs'); os.remove('/work/alias'); shutil.rmtree('/work/Uploads')")


def test_work_limits():
    receipt = cell("import os\nn = 0\nos.mkdir('/work/many')\ntry:\n  for n in range(30000): open(f'/work/many/{n}', 'w').close()\nexcept OSError as e: print(e.errno)\nn")
    assert receipt["reported"]["stdout"].strip() == "28" and int(receipt["reported"]["value"]) < LIMITS["workInodes"] * 1.05, receipt["reported"]
    assert receipt["observed"]["unsynced"][0]["reason"] == "too_many" and receipt["observed"]["removed"] == []
    cell("import shutil\nshutil.rmtree('/work/many')", 120000)
    size = os.statvfs(WORK)
    assert 3.8 * 2**30 < size.f_blocks * size.f_frsize <= LIMITS["workBytes"]
    assert value("import resource\nresource.getrlimit(resource.RLIMIT_FSIZE)[0], resource.getrlimit(resource.RLIMIT_NOFILE)[0], "
                 "resource.getrlimit(resource.RLIMIT_NPROC)[0]") == f"({LIMITS['fsizeBytes']}, {LIMITS['nofile']}, {LIMITS['nproc']})"
    options = {line.split()[1]: set(line.split()[3].split(",")) for line in open("/proc/mounts") if line.split()[1].startswith("/sl/jail")}
    for path in ("work", "tmp", "dev/shm"):
        assert {"noexec", "nosuid", "nodev"} <= options[f"/sl/jail/{path}"], path
    assert {"ro", "nosuid", "nodev"} <= options["/sl/jail/usr"]


def test_staging():
    assert stage([("uploads/u1.csv", "a,b\n1,2"), ("outputs/old.txt", "old", {"readOnly": False}), ("deep/er/x", "x", {"readOnly": False})]) == {"ok": True}
    receipt = cell("""
import os
def no(act):
    try: act()
    except OSError: return True
all((open('/work/uploads/u1.csv').read() == 'a,b\\n1,2', no(lambda: open('/work/uploads/u1.csv', 'a')), no(lambda: os.remove('/work/uploads/u1.csv')),
     no(lambda: os.rename('/work/uploads', '/work/x')), open('/work/outputs/old.txt', 'a').write('er')))""")
    assert receipt["reported"]["value"] == "True"
    assert changes(receipt)[0] == {"outputs/old.txt": "modified"}, "a placed file is not a change"
    cell("import shutil\nshutil.rmtree('/work/deep')\nos.symlink('/tmp', '/work/deep')\nos.mkdir('/work/taken')")
    answer = stage([("deep/x", "x"), ("taken", "x"), ("../x", "x"), ("uploads/bad", "x", {"sha256": "0" * 64}), ("scratch/x", "x"),
                    ("uploads/gone", "x", {"staged": "/sl/inbox/none"}), ("uploads/odd", "x", {"staged": "/etc/passwd"}), ("uploads/fine", "x")],
                   remove=["outputs/old.txt", "deep/y", "never"])
    reasons = {f["path"]: f["reason"] for f in answer["failed"]}
    assert reasons == {"deep/x": "not_contained", "deep/y": "not_contained", "taken": "conflict", "../x": "invalid_path", "uploads/bad": "digest",
                       "scratch/x": "invalid_path", "uploads/gone": "missing", "uploads/odd": "invalid_path"}, reasons
    assert sorted(os.listdir(f"{WORK}/uploads")) == ["fine", "u1.csv"] and frozen()
    assert changes(cell("os.remove('/work/deep'); os.rmdir('/work/taken')"))[1] == set(), "a file the host removed is not a change"


def test_a_cell_runs_once():
    code = "from pathlib import Path\np = Path('/work/scratch/count')\np.write_text(str(int(p.read_text()) + 1 if p.exists() else 1))\nprint('ran')"
    cell_id, child = start_cell(code)
    out, _ = child.communicate(timeout=30)
    first = receipt_of(cell_id, out)
    upload(f"/sl/inbox/{cell_id}.py", code)
    again = command("sl-cell", cell_id, 60000)
    assert again.stdout == out[out.rindex(b"SL-RECEIPT"):] and receipt_of(cell_id, again.stdout) == first
    assert value("p.read_text()") == "'1'"
    # A supervisor that died leaves an uncertain cell. It is recorded, never run again.
    cell_id, child = start_cell("import time\np.write_text('uncertain')\ntime.sleep(60)")
    time.sleep(0.8)
    child.kill()
    child.communicate()
    upload(f"/sl/inbox/{cell_id}.py", "raise SystemExit")
    receipt = receipt_of(cell_id, command("sl-cell", cell_id, 60000).stdout)
    assert (receipt["observed"]["outcome"], receipt["observed"]["kernelReplaced"]) == ("killed", True)
    assert value("'p' in globals()") == "False"
    for bad in (("c0", 1000), ("../c1", 1000), ("c1", 0), ("c1", 999999), ("c1",)):
        assert command("sl-cell", *bad).returncode == 2, bad


def test_a_stopped_cell_stops_its_conversion():
    value("import docx, subprocess\nd = docx.Document()\nfor i in range(6000): d.add_paragraph('Madde ' * 60)\nd.save('/tmp/long.docx')")

    def running():
        names = []
        for pid in cgroup("cgroup.procs").split():
            try:
                names.append(open(f"/proc/{pid}/comm").read().strip())
            except OSError:
                pass
        return "soffice.bin" in names

    cell_id, child = start_cell("subprocess.run(['soffice', '--convert-to', 'pdf', '--outdir', '/tmp', '/tmp/long.docx'])", 1500)
    time.sleep(1.2)
    assert running(), "the conversion was over too soon to test this"
    out, _ = child.communicate(timeout=30)
    assert receipt_of(cell_id, out)["observed"]["outcome"] == "timeout"
    value("import time; time.sleep(0.3)")
    assert not running()
    small = value("d = docx.Document(); d.add_paragraph('x'); d.save('/tmp/s.docx')\nsubprocess.run(['soffice', '--convert-to', 'pdf', '--outdir', '/tmp', '/tmp/s.docx']).returncode")
    assert small == "0", "the converter must be ready for the next file"


def test_a_shutdown_does_not_wait_for_the_frozen_jail():
    value("kept = 1")
    assert frozen()
    [helper] = [pid for pid in os.listdir("/proc") if pid.isdecimal() and b"sl-end" in open(f"/proc/{pid}/cmdline", "rb").read()]
    os.kill(int(helper), signal.SIGTERM)
    until = time.monotonic() + 1
    while "populated 1" in cgroup("cgroup.events"):
        assert time.monotonic() < until, "the jail is still there"
        time.sleep(0.01)
    after = cell("'kept' in globals()")  # a machine that lives on gets a new Python
    assert (after["reported"]["value"], after["observed"]["outcome"]) == ("False", "exited")


def test_macro_policy():
    """Converting never runs a macro, so step 13 alone would not notice a lost policy. Here the same
    document is opened. With the policy taken away its macro runs; with it, it does not, although
    the profile asks for macros."""
    policy = os.path.realpath("/usr/lib/libreoffice/share/registry") + "/signloop.xcd"
    with open("/tmp/macro.odt", "wb") as f:
        f.write(macro_fixture())

    def opened(seconds):
        shutil.rmtree("/tmp/weak", ignore_errors=True)
        shutil.copytree("/usr/share/signloop/libreoffice", "/tmp/weak")
        settings = "/tmp/weak/user/registrymodifications.xcu"
        text = open(settings).read()
        weak = ('<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="{}" oor:op="fuse"><value>{}</value></prop></item>')
        with open(settings, "w") as f:
            f.write(text.replace("</oor:items>", weak.format("MacroSecurityLevel", 0) + weak.format("DisableMacrosExecution", "false") + "</oor:items>"))
        child = subprocess.Popen(["/usr/lib/libreoffice/program/soffice.bin", "-env:UserInstallation=file:///tmp/weak", "--headless", "--norestore",
                                  "/tmp/macro.odt"], env={"HOME": "/tmp", "PATH": "/usr/bin"}, start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        started = time.monotonic()
        try:
            while time.monotonic() - started < seconds and not os.path.exists("/tmp/macro-ran"):
                assert child.poll() is None, "LibreOffice ended"
                time.sleep(0.05)
            return os.path.exists("/tmp/macro-ran"), time.monotonic() - started
        finally:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()

    data = open(policy, "rb").read()
    os.unlink(policy)
    try:
        ran, took = opened(30)
        assert ran, "the fixture's macro does not run even without the policy, so it proves nothing"
    finally:
        with open(policy, "wb") as f:
            f.write(data)
    os.unlink("/tmp/macro-ran")
    ran, _ = opened(2 * took + 2)
    assert not ran, "the macro ran in spite of the policy"


def test_only_known_files_are_served_to_the_sdk_user():
    """The server reads receipts and copies as the SDK's user, who cannot change them."""
    for path, mode in (("/sl/ctl", 0o750), ("/sl/ctl/receipts", 0o750), ("/sl/outbox", 0o750)):
        info = os.stat(path)
        assert (info.st_uid, info.st_gid, info.st_mode & 0o777) == (0, 1000, mode), path
    assert os.stat("/sl/inbox").st_uid == 1000


def sample_peaks(stop, peak):
    while not stop.is_set():
        try:
            peak["pids"] = max(peak.get("pids", 0), int(cgroup("pids.current")))
            files = 0
            for pid in cgroup("cgroup.procs").split():
                try:
                    files = max(files, len(os.listdir(f"/proc/{pid}/fd")))
                except OSError:
                    pass
            peak["files"] = max(peak.get("files", 0), files)
        except (OSError, ValueError):
            pass
        time.sleep(0.01)


def cells_of_the_jail():
    source = open(f"{HERE}/jail_cells.py").read()
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef):
            yield node.name, "\n".join(ast.unparse(statement) for statement in node.body)


def test_in_the_jail(name, body):
    """One function of jail_cells.py, as one cell."""
    head = f"EXPECTED_PYTHON = (3, 14, 4)\nMACRO_FIXTURE = {macro_fixture()!r}\n" if name.startswith(("step_01", "step_13")) else ""
    stop, peak = threading.Event(), {}
    watcher = threading.Thread(target=sample_peaks, args=(stop, peak))
    watcher.start()
    try:
        receipt = cell(f"{head}def test():\n" + "\n".join("    " + line for line in body.split("\n")) + "\ntest()", 200000)
    finally:
        stop.set()
        watcher.join()
    seen = receipt["observed"]
    measured[name] = {"wallMs": seen["wallMs"], "cpuMs": seen["cpuMs"], "peakMiB": seen["peakMemoryBytes"] >> 20, **peak}
    said = receipt["reported"]
    assert said["status"] == "ok" and seen["outcome"] == "exited", said["error"] or seen


def main(chosen):
    # What a real machine does to the image: folder times are lost, and commands of the SDK start and
    # end in the root cgroup while sl-init runs.
    for folder, _, _ in os.walk("/usr/share/fonts"):
        os.utime(folder)
    noise = subprocess.Popen(["/bin/sh", "-c", "while :; do /usr/bin/true; echo $$ > /sys/fs/cgroup/cgroup.procs; done"], stderr=subprocess.DEVNULL)
    started = time.monotonic()
    try:
        first = command("sl-init")
    finally:
        noise.kill()
        noise.wait()
    facts["init"] = json.loads(first.stdout)
    measured["initMs"] = int((time.monotonic() - started) * 1000)
    if not facts["init"]["ok"]:
        print(first.stdout.decode(), first.stderr.decode())
        return 1
    tests = [(n[5:], f) for n, f in globals().items() if n.startswith("test_") and n != "test_in_the_jail"]
    tests += [(n, lambda n=n, b=b: test_in_the_jail(n, b)) for n, b in cells_of_the_jail()]
    failed = 0
    for name, act in tests:
        if chosen and not any(word in name for word in chosen):
            continue
        at = time.monotonic()
        try:
            act()
            result = {"test": name, "ok": True}
        except Exception as e:  # noqa: BLE001
            failed += 1
            result = {"test": name, "ok": False, "error": (str(e) or traceback.format_exc())[-3000:]}
        print(json.dumps({**result, "ms": int((time.monotonic() - at) * 1000)}, ensure_ascii=False), flush=True)
    print(json.dumps({"failed": failed, "measured": measured}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
