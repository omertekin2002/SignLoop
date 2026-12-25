"""sl-cell: runs one cell in the jailed Python and writes what happened as a receipt.

The receipt keeps two kinds of statement apart. "observed" is what root saw from outside the jail:
times, how the cell ended, the cgroup's processor time and peak memory, and copies of the files it
changed. "reported" is what came out of the jail, which model code can forge; it is only cut to size
and shape here.

A cell runs at most once. Asked again for a cell with a receipt, this prints the same digest. Asked
again for one whose supervisor died, it ends Python and records the cell as killed.
"""
import hashlib
import json
import os
import selectors
import socket
import sys
import time

import common as sl

UTC = "%Y-%m-%dT%H:%M:%S"


def stamp():
    now = time.time()
    return time.strftime(UTC, time.gmtime(now)) + f".{int(now * 1000) % 1000:03d}Z"


def existing(cell_id):
    try:
        with open(f"{sl.RECEIPTS}/{cell_id}.json", "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except FileNotFoundError:
        return None


def host_group():
    """The SDK's own user reads receipts and copies. Only root writes them."""
    return os.stat(sl.OUTBOX).st_gid


def store(cell_id, receipt):
    data = json.dumps(receipt, separators=(",", ":")).encode()
    sl.save(f"{sl.RECEIPTS}/{cell_id}.json", data, 0o440, host_group())
    return hashlib.sha256(data).hexdigest()


class Stream:
    """One of the cell's two outputs: relayed live up to a limit, kept as its start and its end."""

    def __init__(self, limit, relay, spool):
        self.head_limit, self.tail_limit = limit * 3 // 4, limit // 4
        self.head, self.tail, self.total, self.relayed = b"", b"", 0, 0
        self.limit, self.relay, self.spool = limit, relay, spool
        self.open_line = False

    def feed(self, data):
        self.total += len(data)
        if self.spool.tell() < sl.LIMITS["logBytes"]:
            self.spool.write(data[:sl.LIMITS["logBytes"] - self.spool.tell()])
        shown = data[:self.limit - self.relayed]
        if shown:
            self.relayed += len(shown)
            self.open_line = not shown.endswith(b"\n")
            try:
                self.relay.write(shown)
                self.relay.flush()
            except OSError:
                self.relayed = self.limit  # nobody listens; the cell goes on
        room = self.head_limit - len(self.head)
        self.head += data[:room]
        self.tail = (self.tail + data[max(room, 0):])[-self.tail_limit:]

    def cut(self):
        return self.total > len(self.head) + len(self.tail)

    def text(self):
        if not self.cut():
            return text((self.head + self.tail).decode("utf-8", "replace"), self.limit)
        left = self.total - len(self.head) - len(self.tail)
        # Half a character at either cut is dropped, and bytes that are no text may grow threefold.
        return (text(self.head.decode("utf-8", "ignore"), self.head_limit) + f"\n[{left} bytes left out]\n"
                + text(self.tail.decode("utf-8", "ignore"), self.tail_limit))


def text(value, limit):
    if not isinstance(value, str):
        return ""
    data = value.encode("utf-8", "replace")
    return data.decode() if len(data) <= limit else data[:limit - 3].decode("utf-8", "ignore") + "…"


def number(value):
    return min(value, 10**9) if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def displays(value, cell_id):
    out, images, tables, room = [], 0, 0, 262144
    for item in value if isinstance(value, list) else []:
        if not isinstance(item, dict):
            continue
        kind, path = item.get("kind"), item.get("path")
        folder = f".display/{cell_id}/"
        if not isinstance(path, str) or not path.startswith(folder) or not path[len(folder):].split(".")[0].isdecimal():
            continue
        if kind == "image" and path.endswith(".png") and sl.path_ok(path) and images < 8:
            images += 1
            out.append({"kind": "image", "path": path})
        elif kind == "table" and path.endswith(".csv") and sl.path_ok(path) and tables < 4:
            columns, rows = item.get("columns"), item.get("rows")
            if not isinstance(columns, list) or not isinstance(rows, list):
                continue
            tables += 1
            columns = [text(c, 200) for c in columns[:30]]
            kept = []
            for row in rows[:50]:
                if not isinstance(row, list):
                    continue
                row = [text(c, 200) for c in row[:len(columns)]]
                room -= sum(len(c.encode()) for c in row)
                if room < 0:
                    break
                kept.append(row + [""] * (len(columns) - len(row)))
            out.append({"kind": "table", "path": path, "columns": columns, "rows": kept,
                        "totalRows": number(item.get("totalRows")),
                        "truncated": bool(item.get("truncated")) or len(kept) < len(rows)})
    return out


def shape(raw, cell_id, stdout, stderr, ended):
    """The report of the jail, in the receipt's shape whatever was sent."""
    try:
        report = json.loads(raw)
    except (ValueError, RecursionError):
        report = None
    if not isinstance(report, dict):
        report = {"status": "error", "error": {"name": "PythonStopped", "message": ended, "traceback": ""}}
    error = report.get("error")
    if isinstance(error, dict):
        error = {"name": text(error.get("name"), 200), "message": text(error.get("message"), 2048),
                 "traceback": text(error.get("traceback"), 8192)}
    else:
        error = None
    value = report.get("value")
    return {"status": "ok" if report.get("status") == "ok" and error is None else "error",
            "stdout": stdout, "stderr": stderr,
            "value": text(value, 4096) if isinstance(value, str) else None,
            "error": error, "displays": displays(report.get("displays"), cell_id)}


def cpu_us():
    return int(sl.events("cpu.stat")["usage_usec"])


def settle_lost():
    """A cell whose supervisor died may have run in part and may still be running. It is never run
    again: Python ends and the cell is recorded as killed. Call with the lock held."""
    running = sl.load_json("running.json")
    if not running:
        return
    if not existing(running["cellId"]):
        sl.retire_kernel()
        files = sl.Snapshot(host_group()).take()
        now = stamp()
        store(running["cellId"], {
            "v": 1, "cellId": running["cellId"], "epoch": running["epoch"],
            "observed": {"startedAt": running["startedAt"], "finishedAt": now,
                         "wallMs": max(0, int((time.time() - running["started"]) * 1000)),
                         "cpuMs": 0, "peakMemoryBytes": 0, "outcome": "killed", "kernelReplaced": True, **files},
            "reported": shape("", running["cellId"], "", "", "The cell was cut off.")})
    os.unlink(f"{sl.CTL}/running.json")


def clear_outbox(cell_id):
    """Copies of the cell before this one stay, for a host that is still fetching them."""
    kept = set()
    previous = sl.load_json("previous.json", None)
    if previous:
        try:
            with open(f"{sl.RECEIPTS}/{previous}.json", "rb") as f:
                kept = {item["outbox"] for item in json.load(f)["observed"]["files"]}
        except FileNotFoundError:
            pass
    for name in os.listdir(sl.OUTBOX):
        if f"{sl.OUTBOX}/{name}" not in kept:
            os.unlink(f"{sl.OUTBOX}/{name}")
    sl.save_json("previous.json", cell_id)


def run(cell_id, wall_ms, code):
    epoch = sl.ensure_kernel()
    clear_outbox(cell_id)
    out_read, out_write = os.pipe()
    err_read, err_write = os.pipe()
    spool = open(f"{sl.CTL}/spool", "w+b")
    streams = {out_read: Stream(sl.LIMITS["stdoutBytes"], sys.stdout.buffer, spool),
               err_read: Stream(sl.LIMITS["stderrBytes"], sys.stderr.buffer, spool)}
    for fd in streams:
        os.set_blocking(fd, False)
    peak = open(f"{sl.CGROUP}/memory.peak", "r+")
    try:
        peak.write("reset\n")
        peak.flush()
    except OSError:
        pass  # an older kernel reports the peak since the start
    oom, cpu = int(sl.events("memory.events")["oom_kill"]), cpu_us()

    started, clock = time.time(), time.monotonic()
    at = stamp()
    sl.save_json("running.json", {"cellId": cell_id, "epoch": epoch, "startedAt": at, "started": started})
    sl.thaw()
    chosen, report, died, killed = selectors.DefaultSelector(), b"", False, False
    try:
        kernel = sl.connect(10)
        header = json.dumps({"op": "run", "cell": cell_id, "bytes": len(code)}).encode() + b"\n"
        socket.send_fds(kernel, [header], [out_write, err_write])
        kernel.sendall(code)
        kernel.setblocking(False)
        chosen.register(kernel, selectors.EVENT_READ)
    except OSError:
        died = True  # an earlier cell closed or took over Python's end of the socket
    os.close(out_write)
    os.close(err_write)
    for fd in streams:
        chosen.register(fd, selectors.EVENT_READ)
    deadline, stop, kill_at = clock + wall_ms / 1000, None, None
    while not died:
        now = time.monotonic()
        if stop is None:
            asked = sl.load_json("interrupt.json")
            if asked and asked == {"cellId": cell_id, "epoch": epoch}:
                stop = "interrupted"
            elif now >= deadline:
                stop = "timeout"
            if stop:
                sl.interrupt_kernel()
                kill_at = now + sl.LIMITS["interruptGraceMs"] / 1000
        elif now >= kill_at:
            killed = True
            break
        for key, _ in chosen.select(min(0.05, max(0.0, (kill_at or deadline) - now))):
            if key.fileobj is kernel:
                try:
                    data = kernel.recv(65536)
                except ConnectionResetError:
                    data = b""
                report += data
                if not data or len(report) > sl.LIMITS["reportBytes"]:
                    died = True
            else:
                data = os.read(key.fd, 65536)
                if data:
                    streams[key.fd].feed(data)
                else:
                    chosen.unregister(key.fileobj)
        # The first line is the report. Code that writes one of its own beside it cannot make the
        # result depend on which part arrives when.
        if b"\n" in report:
            report, died = report[:report.index(b"\n")], False
            break
        if died:
            break

    replaced = False
    if killed or died:
        sl.retire_kernel()
        replaced = True
    # What was written before the report is already in the pipes. A thread left behind may go on
    # writing, so this stops after one pipe's worth.
    for fd, stream in streams.items():
        for _ in range(16):
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                break
            if not data:
                break
            stream.feed(data)
    finished, wall = stamp(), int((time.monotonic() - clock) * 1000)
    if not replaced and not sl.freeze():
        sl.retire_kernel()
        replaced = True
    stdout, stderr = streams[out_read], streams[err_read]
    if stdout.cut() or stderr.cut():
        keep_log(cell_id, spool)
    files = sl.Snapshot(host_group()).take()
    out_of_memory = int(sl.events("memory.events")["oom_kill"]) > oom
    outcome = "oom" if out_of_memory else stop or ("killed" if replaced else "exited")
    try:
        peak.seek(0)
        used = int(peak.read())
    except (OSError, ValueError):
        used = 0
    ended = {"oom": "Python ran out of memory and was restarted.",
             "timeout": "The cell reached its time limit and Python was restarted.",
             "interrupted": "The cell was stopped and Python was restarted."}.get(outcome, "Python ended during the cell.")
    digest = store(cell_id, {
        "v": 1, "cellId": cell_id, "epoch": epoch,
        "observed": {"startedAt": at, "finishedAt": finished, "wallMs": wall, "cpuMs": (cpu_us() - cpu) // 1000,
                     "peakMemoryBytes": used, "outcome": outcome, "kernelReplaced": replaced, **files},
        "reported": shape(report if not replaced else "", cell_id, stdout.text(), stderr.text(), ended)})
    os.unlink(f"{sl.CTL}/running.json")
    return digest, stdout


def keep_log(cell_id, spool):
    """The whole output, when the receipt holds only part of it. .logs belongs to root, so nothing
    in the jail could have put a link in its place."""
    try:
        folder, name = sl.open_parent(f".logs/{cell_id}.txt", create=False)
        try:
            target = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=folder)
            try:
                spool.seek(0)
                sl.digest_of(spool.fileno(), sl.LIMITS["logBytes"], target)
            finally:
                os.close(target)
        finally:
            os.close(folder)
    except OSError:
        pass  # /work is full: the receipt still has the start and the end


def main(args):
    if len(args) != 2 or not sl.CELL_ID.fullmatch(args[0]) or not args[1].isdecimal():
        print("usage: sl-cell c<number> <wallMs>", file=sys.stderr)
        return 2
    cell_id, wall_ms = args[0], int(args[1])
    if not 1 <= wall_ms <= sl.LIMITS["maxWallMs"]:
        print("wallMs is out of range", file=sys.stderr)
        return 2
    held = sl.lock()  # noqa: F841 -- kept open until this process ends
    if sl.load_json("init.json") is None:
        print("sl-init has not run", file=sys.stderr)
        return 1
    settle_lost()
    digest, stdout = existing(cell_id), None
    if digest is None:
        path = f"{sl.INBOX}/{cell_id}.py"
        try:
            code = sl.inbox_bytes(path, sl.LIMITS["codeBytes"])
        except (OSError, sl.Refused) as e:
            print(f"the code could not be read: {e}", file=sys.stderr)
            return 1
        digest, stdout = run(cell_id, wall_ms, code)
        os.unlink(path)
    # Always on a line of its own, and always the last: nothing is relayed after it.
    lead = "\n" if stdout is not None and stdout.open_line else ""
    try:
        print(f"{lead}SL-RECEIPT {digest}", flush=True)
    except OSError:
        return 1
    return 0
