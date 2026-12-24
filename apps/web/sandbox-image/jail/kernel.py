"""The workspace's Python: one process that keeps its variables from cell to cell.

Runs inside the jail as an unprivileged user, beside the model's own code, so nothing it says is
trusted: the supervisor outside measures, limits and records. It takes one cell at a time from a
socket it was handed open. There is no shell syntax, no magic and no HTML.
"""
import ast
import builtins
import csv
import io
import itertools
import json
import linecache
import numbers
import os
import re
import shutil
import signal
import socket
import sys
import traceback
import types
import warnings

IMAGES, TABLES, ROWS, COLUMNS, CELL, VALUE, FILE = 8, 4, 50, 30, 200, 4096, 64 * 1024 * 1024
DPI, LONGEST = 144, 2000
# The cells' own __main__, so pickle and dataclasses find what a cell defined. This file's is kept
# alive by the second name.
cells, kernel_module = types.ModuleType("__main__"), sys.modules["__main__"]
sys.modules["__main__"] = cells
namespace = cells.__dict__


def short(value, limit):
    value = value.encode("utf-8", "replace").decode()
    return value if len(value.encode()) <= limit else value.encode()[: limit - 3].decode("utf-8", "ignore") + "…"


class Displays:
    """What one cell shows: charts, pictures and tables, numbered together in the order they were made.
    The files of display n are n.png and n.csv."""

    def __init__(self, cell):
        self.folder, self.items, self.dropped = f".display/{cell}", [], 0

    def base(self, kind, limit):
        if sum(item["kind"] == kind for item in self.items) >= limit:
            self.dropped += 1
            return None
        os.makedirs(f"/work/{self.folder}", exist_ok=True)
        return f"{self.folder}/{len(self.items) + 1}"

    def figure(self, figure, data=None):
        base = self.base("image", IMAGES)
        if base:
            dpi = min(DPI, LONGEST / max(*figure.get_size_inches(), 0.01))
            figure.savefig(f"/work/{base}.png", dpi=dpi, format="png")
            if data is not None:
                save_table(as_frame(data), f"/work/{base}.csv")
            self.items.append({"kind": "image", "path": f"{base}.png"})

    def picture(self, image):
        base = self.base("image", IMAGES)
        if base:
            image = image.copy() if image.mode in ("RGB", "RGBA", "L", "1", "P") else image.convert("RGB")
            image.thumbnail((LONGEST, LONGEST))
            image.save(f"/work/{base}.png", format="PNG")
            self.items.append({"kind": "image", "path": f"{base}.png"})

    def table(self, value):
        base = self.base("table", TABLES)
        if not base:
            return
        frame = as_frame(value)
        whole = save_table(frame, f"/work/{base}.csv")
        plain = default_index(frame)
        part = frame.iloc[:ROWS, :COLUMNS if plain else COLUMNS - 1]  # the labels take a column
        rows = [[short(cell_text(v), CELL) for v in ([*row] if plain else [label, *row])]
                for label, row in zip(labels(part), part.itertuples(index=False, name=None), strict=True)]
        columns = [short(str(c), CELL) for c in (list(part.columns) if plain else [index_name(frame), *part.columns])]
        self.items.append({"kind": "table", "path": f"{base}.csv", "columns": columns, "rows": rows,
                           "totalRows": len(frame), "truncated": part.shape != frame.shape or not whole})

    def show(self, value, data=None):
        """True if the value has a display of its own, so its text is not needed as well."""
        for module, names, act in (("matplotlib.figure", ("Figure",), lambda v: self.open_figure(v, data)),
                                   ("pandas", ("DataFrame", "Series"), self.table), ("PIL.Image", ("Image",), self.picture)):
            loaded = sys.modules.get(module)
            if loaded and isinstance(value, tuple(getattr(loaded, name) for name in names)):
                act(value)
                return True
        return False

    def open_figure(self, figure, data=None):
        self.figure(figure, data)
        if plot := sys.modules.get("matplotlib.pyplot"):
            plot.close(figure)

    def open_figures(self):
        if plot := sys.modules.get("matplotlib.pyplot"):
            try:
                for number in plot.get_fignums():
                    self.figure(plot.figure(number))
            finally:
                plot.close("all")


def as_frame(value):
    import pandas

    if isinstance(value, pandas.Series):
        return value.to_frame("" if value.name is None else value.name)
    return value if isinstance(value, pandas.DataFrame) else pandas.DataFrame(value)


def default_index(frame):
    import pandas

    index = frame.index
    return isinstance(index, pandas.RangeIndex) and index.name is None and (index.start, index.step) == (0, 1)


def index_name(frame):
    return " / ".join("" if name is None else str(name) for name in frame.index.names)


def labels(frame):
    return (" / ".join(map(str, label)) if isinstance(label, tuple) else label for label in frame.index)


def cell_text(value):
    return "" if missing(value) else str(value)


NUMBER = re.compile(r"[+-]?[0-9][0-9., ]*%?|[+-]?[0-9]*[.]?[0-9]+(?:[eE][+-]?[0-9]+)?")


def csv_cell(value):
    """The owner may open the file in a spreadsheet, which would run text such as =HYPERLINK(...).
    Such text gets an apostrophe in front. Numbers never do, also not those written as text."""
    text = cell_text(value).encode("utf-8", "replace").decode()
    text = "".join("\ufffd" if (c < " " and c not in "\t\n\r") or c == "\x7f" else c for c in text) if not text.isprintable() else text
    if text[:1] in ("=", "+", "-", "@") and not isinstance(value, numbers.Number) and not NUMBER.fullmatch(text):
        return "'" + text
    return text


def save_table(frame, path):
    """The whole table as CSV with a header row; its labels too, unless they only count the rows.
    False if it was cut, after a whole row, at the size of the largest file that is kept."""
    plain, size, line = default_index(frame), 0, io.StringIO()
    writer = csv.writer(line, lineterminator="\n")
    header = list(frame.columns) if plain else [index_name(frame), *frame.columns]
    values = frame.itertuples(index=False, name=None)
    rows = values if plain else ((label, *row) for label, row in zip(labels(frame), values, strict=True))
    with open(path, "wb") as f:
        for row in itertools.chain([[str(c) for c in header]], rows):
            writer.writerow([csv_cell(v) for v in row])
            data = line.getvalue().encode()
            line.seek(0)
            line.truncate()
            size += len(data)
            if size > FILE:
                return False
            f.write(data)
    return True


def missing(value):
    return value is None or (isinstance(value, numbers.Real) and value != value) or type(value).__name__ in ("NaTType", "NAType")


def describe(value):
    shape = getattr(value, "shape", None)
    if type(value).__name__ == "DataFrame" and shape:
        return f"DataFrame, {shape[0]} rows × {shape[1]} columns"
    if type(value).__name__ == "Series" and shape:
        return f"Series, {shape[0]} rows"
    return type(value).__name__


def failure(error, name):
    """The error as Python prints it, without this file's own frames."""
    trace = error.__traceback__
    while trace and trace.tb_frame.f_code.co_filename != name:
        trace = trace.tb_next
    lines = "".join(traceback.format_exception(type(error), error, trace, limit=-12))
    if len(lines) > 8000:
        lines = "…" + lines[-8000:]
    try:
        message = str(error)
    except Exception:  # noqa: BLE001 -- a broken __str__ is the cell's problem, not the kernel's
        message = ""
    return {"name": type(error).__name__, "message": short(message, 2000), "traceback": short(lines, 8192)}


def execute(cell, code):
    name, shown = f"<cell {cell}>", Displays(cell)
    result = {"status": "ok", "value": None, "error": None}

    def display(*values, data=None):
        """Shows charts, pictures and tables. display(figure, data=table) also keeps the plotted values."""
        for value in values:
            if not shown.show(value, data):
                print(value if isinstance(value, str) else repr(value))

    builtins.display = display
    try:
        try:
            source = code.decode("utf-8")
            linecache.cache[name] = (len(source), None, source.splitlines(keepends=True), name)
            tree = ast.parse(source, name)
            last = None
            if tree.body and isinstance(tree.body[-1], ast.Expr) and not source.rstrip().endswith(";"):
                last = ast.Expression(tree.body.pop().value)
            body = compile(tree, name, "exec", dont_inherit=True)
            last = last and compile(last, name, "eval", dont_inherit=True)
            signal.signal(signal.SIGINT, signal.default_int_handler)
            exec(body, namespace)
            if last:
                value = eval(last, namespace)
                if value is not None:
                    namespace["_"] = value
                    result["value"] = describe(value) if shown.show(value) else short(repr(value), VALUE)
        finally:
            signal.signal(signal.SIGINT, signal.SIG_IGN)
        shown.open_figures()
    except BaseException as error:  # noqa: BLE001 -- SystemExit and KeyboardInterrupt end the cell, not Python
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        result.update(status="error", error=failure(error, name))
        try:
            shown.open_figures()
        except Exception:  # noqa: BLE001, S110
            pass
    if shown.dropped:
        print(f"[{shown.dropped} more displays were not kept]", file=sys.stderr)
    return {**result, "displays": shown.items}


def serve(connection, control):
    header, fds, _, _ = socket.recv_fds(connection, 4096, 2)
    line, _, code = header.partition(b"\n")
    request = json.loads(line)
    if request["op"] == "ping":
        connection.sendall(b"ready %d\n" % os.getpid())
        return
    while len(code) < request["bytes"]:
        code += connection.recv(65536)
    # The cell writes straight into the supervisor's pipes, and so does any program it starts.
    for target, fd in zip((1, 2), fds, strict=True):
        os.dup2(fd, target)
        os.close(fd)
    sys.stdin = open(os.devnull)
    sys.stdout = io.TextIOWrapper(io.FileIO(1, "w", closefd=False), encoding="utf-8", errors="replace", write_through=True)
    sys.stderr = io.TextIOWrapper(io.FileIO(2, "w", closefd=False), encoding="utf-8", errors="replace", write_through=True)
    parent = os.getpid()
    report = execute(request["cell"], code)
    if os.getpid() != parent:
        os._exit(0)  # a cell that forked and let the copy run on
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.flush()
        except (OSError, ValueError):
            pass
    for target in (1, 2):
        os.dup2(control, target)
    connection.sendall(json.dumps(report).encode() + b"\n")


def reap():
    """Process 1 of the jail: starts the kernel and collects orphans, so they cannot use up the
    process limit. When the kernel ends, so does everything else in the jail."""
    kernel = os.fork()
    if kernel == 0:
        return
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    while True:
        try:
            pid, _ = os.waitpid(-1, 0)
        except InterruptedError:
            continue
        if pid == kernel:
            os._exit(0)


def main():
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    reap()
    server = socket.socket(fileno=int(sys.argv[1]))
    server.set_inheritable(False)
    quiet = os.open(os.devnull, os.O_RDWR | os.O_CLOEXEC)
    for target in (0, 1, 2):
        os.dup2(quiet, target)
    shutil.copytree("/usr/share/signloop/matplotlib", "/tmp/.mpl", dirs_exist_ok=True)
    # Agg draws to files. plt.show() has nothing to do here: open charts are kept after each cell.
    warnings.filterwarnings("ignore", message=".*is non-interactive, and thus cannot be shown")
    while True:
        connection, _ = server.accept()
        with connection:
            try:
                serve(connection, quiet)
            except (OSError, ValueError):
                pass  # the supervisor went away


if __name__ == "__main__":
    main()
