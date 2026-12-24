"""The converter: LibreOffice for the workspace, one file at a time.

LibreOffice cannot start without memory that becomes executable while it runs, which the workspace's
seccomp filter refuses to every process that runs the owner's or the model's code. A filter cannot
be lifted for a child, so LibreOffice does not run as a child of that code. This process starts
beside Python in the same jail, before any cell, as a user of its own and with a filter that leaves
out that one rule. It has no network, no privileges and no more of the file system than they have.

It takes one request over a local socket: an open file and a filter name. It never opens a path it
was given, and no option, setting or environment can be passed through it. Input, profile and output
stay in a folder only this user can enter; results go back as open files.
"""
import json
import os
import re
import resource
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile

PROGRAM = "/usr/lib/libreoffice/program/soffice.bin"
ADDRESS = "\0signloop-office"
FORMAT = re.compile(r"[A-Za-z0-9]{1,10}(?::[^\x00-\x1f]{1,300})?")
FILTER = re.compile(r"[^\x00-\x1f]{1,300}")
with open("/usr/share/signloop/limits.json") as _limits:
    LIMITS = json.load(_limits)


def limit():
    cpu = LIMITS["conversionCpuSeconds"]
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))


def copy_in(fd, path):
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        raise ValueError("not a file")
    with open(path, "xb") as target:
        offset = 0
        while chunk := os.pread(fd, 1 << 20, offset):
            offset += len(chunk)
            target.write(chunk)


def convert(connection, request, fds, folder):
    name, wanted, reader = request["name"], request["to"], request.get("infilter")
    if (not isinstance(name, str) or name != os.path.basename(name) or name in ("", ".", "..") or name.startswith("-")
            or not isinstance(wanted, str) or not FORMAT.fullmatch(wanted)
            or not (reader is None or isinstance(reader, str) and FILTER.fullmatch(reader)) or len(fds) != 1):
        return 2, "the request is not a conversion", []
    for part in ("in", "out"):
        os.mkdir(f"{folder}/{part}")
    copy_in(fds[0], f"{folder}/in/{name}")
    shutil.copytree("/usr/share/signloop/libreoffice", f"{folder}/profile")
    command = [PROGRAM, f"-env:UserInstallation=file://{folder}/profile", "--headless", "--norestore", "--nolockcheck",
               "--nodefault", "--nologo", "--nofirststartwizard", *([f"--infilter={reader}"] if reader else []),
               "--convert-to", wanted, "--outdir", f"{folder}/out", f"{folder}/in/{name}"]
    with open(f"{folder}/log", "w+b") as log:
        child = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=log, stderr=log, cwd=folder,
                                 env={**os.environ, "HOME": folder, "TMPDIR": folder}, start_new_session=True,
                                 preexec_fn=limit)  # noqa: PLW1509 -- this process has one thread
        try:
            while child.poll() is None:
                # The client only listens now. If it speaks or goes away, the conversion is over.
                if select.select([connection], [], [], 0.02)[0]:
                    raise ConnectionAbortedError
        finally:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
        log.seek(0)
        said = log.read(4096).decode("utf-8", "replace").replace(folder, "")
    return child.returncode, said, sorted(os.listdir(f"{folder}/out"))[:32]


def serve(connection):
    connection.settimeout(10)
    data, fds, _, _ = socket.recv_fds(connection, 16384, 2)
    folder, opened = tempfile.mkdtemp(prefix="office-", dir="/tmp"), []
    try:
        try:
            code, said, names = convert(connection, json.loads(data), fds, folder)
        except (ValueError, KeyError, TypeError) as e:
            code, said, names = 2, f"the request is not a conversion: {type(e).__name__}", []
        opened = [os.open(f"{folder}/out/{name}", os.O_RDONLY | os.O_NOFOLLOW) for name in names]
        socket.send_fds(connection, [json.dumps({"code": code, "said": said, "names": names}).encode()], opened)
    finally:
        for fd in (*fds, *opened):
            os.close(fd)
        shutil.rmtree(folder, ignore_errors=True)


def main():
    os.closerange(3, 1024)
    os.umask(0o077)
    server = socket.socket(socket.AF_UNIX)
    server.bind(ADDRESS)
    server.listen(16)
    while True:
        connection, _ = server.accept()
        with connection:
            try:
                serve(connection)
            except OSError as e:
                print(f"{type(e).__name__}: {e}", file=sys.stderr)


if __name__ == "__main__":
    main()
