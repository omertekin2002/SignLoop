"""What the root scripts share. Root, outside the jail, from the image's read-only /opt/sl.

Nothing here runs or trusts a file the jail can write. Paths below /work are opened one component at
a time without following links, and only while every process of the jail is frozen or gone.
"""
import ctypes
import fcntl
import hashlib
import json
import os
import re
import secrets
import signal
import socket
import stat
import subprocess
import time
import unicodedata

JAIL, WORK = "/sl/jail", "/sl/jail/work"
CTL, INBOX, OUTBOX, RECEIPTS = "/sl/ctl", "/sl/inbox", "/sl/outbox", "/sl/ctl/receipts"
CGROUP = "/sys/fs/cgroup/sl"
NOBODY = 65534
CELL_ID = re.compile(r"c[1-9][0-9]{0,8}")
MiB = 1024 * 1024

# Recorded in docs/sandbox-toolset.md ("Measured limits"); manifest.json carries them too.
LIMITS = json.load(open("/opt/sl/limits.json"))

READ_ONLY_ROOTS = ("uploads", "contracts", "sources")
ROOT_OWNED = (*READ_ONLY_ROOTS, ".logs")
SKIPPED_ROOTS = (*READ_ONLY_ROOTS, "scratch", "lost+found")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


class Refused(Exception):
    """A request that is not carried out. The argument is one of the protocol's reasons."""


def read(path):
    with open(path) as f:
        return f.read().strip()


def write(path, value):
    with open(path, "w") as f:
        f.write(str(value))


def save(path, data, mode=0o600, group=None):
    """Whole or not at all: readers never see half a file."""
    temporary = f"{path}.{secrets.token_hex(4)}.tmp"
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with open(fd, "wb") as f:
        f.write(data)
        if group is not None:
            os.fchown(fd, 0, group)
        os.fchmod(fd, mode)
    os.rename(temporary, path)


def save_json(name, value):
    save(f"{CTL}/{name}", json.dumps(value).encode())


def load_json(name, default=None):
    try:
        with open(f"{CTL}/{name}", "rb") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def inbox_bytes(path, limit):
    """A file the host uploaded: a regular file, no link, no larger than `limit`."""
    fd = os.open(path, FILE_FLAGS)
    with open(fd, "rb") as f:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise Refused("too_large")
        return f.read(limit + 1)


def lock(wait=True):
    """One cell or staging at a time. Held until this process ends, however it ends."""
    fd = os.open(f"{CTL}/lock", os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


# --- The cgroup ---------------------------------------------------------------------------------


def events(name):
    return dict(line.split() for line in read(f"{CGROUP}/{name}").splitlines())


def wait_for(check, seconds):
    until = time.monotonic() + seconds
    pause = 0.0005
    while not check():
        if time.monotonic() > until:
            return False
        time.sleep(pause)
        pause = min(pause * 2, 0.02)
    return True


def freeze():
    write(f"{CGROUP}/cgroup.freeze", 1)
    return wait_for(lambda: events("cgroup.events")["frozen"] == "1", 3)


def thaw():
    write(f"{CGROUP}/cgroup.freeze", 0)


def kill_jail():
    """Ends every process of the jail. Raises if one survives, so nothing is read beside it."""
    write(f"{CGROUP}/cgroup.kill", 1)
    thaw()
    if not wait_for(lambda: events("cgroup.events")["populated"] == "0", 10):
        raise RuntimeError("the jail did not end")


# --- Mounts -------------------------------------------------------------------------------------

MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_REMOUNT, MS_BIND = 1, 2, 4, 8, 32, 4096
SAFE = MS_NOSUID | MS_NODEV
libc = ctypes.CDLL(None, use_errno=True)


def mount(source, target, kind="", flags=0, data=""):
    if libc.mount(source.encode(), target.encode(), kind.encode(), ctypes.c_ulong(flags), data.encode()):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), target)


def bind(source, target, flags):
    mount(source, target, flags=MS_BIND)
    mount("", target, flags=MS_REMOUNT | MS_BIND | flags)


def scratch_mounts(fresh=False):
    for target, size in ((f"{JAIL}/tmp", LIMITS["tmpBytes"]), (f"{JAIL}/dev/shm", LIMITS["shmBytes"])):
        if fresh and libc.umount2(target.encode(), 2):
            raise OSError(ctypes.get_errno(), "unmount", target)
        mount("tmpfs", target, "tmpfs", SAFE | MS_NOEXEC, f"size={size},mode=1777,nr_inodes=65536")


# --- The kernel process -------------------------------------------------------------------------


def launch(program, beside="alone", fds=(), **options):
    return subprocess.Popen(
        ["/opt/sl/lib/launch.sh", str(LIMITS["nofile"]), str(LIMITS["nproc"]), beside, *program],
        stdin=subprocess.DEVNULL, env={}, cwd="/", pass_fds=fds, start_new_session=True, **options)


def kernel_pid():
    """The kernel's process number out here. It gave its number inside the jail when it started,
    before any cell ran, and nothing else can have that number while it lives."""
    kernel = load_json("kernel.json")
    if not kernel or not kernel["alive"]:
        return None
    for pid in read(f"{CGROUP}/cgroup.procs").split():
        try:
            with open(f"/proc/{pid}/status") as f:
                ids = next(line.split()[1:] for line in f if line.startswith("NSpid:"))
        except (OSError, StopIteration):
            continue
        if len(ids) >= 2 and ids[-1] == kernel["pid"]:
            return int(pid)
    return None


def interrupt_kernel():
    pid = kernel_pid()
    if pid is None:
        return
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        return
    try:
        if kernel_pid() == pid:
            signal.pidfd_send_signal(fd, signal.SIGINT)
    except ProcessLookupError:
        pass
    finally:
        os.close(fd)


def connect(seconds=20):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(seconds)
    s.connect(f"{CTL}/kernel.sock")
    return s


def start_kernel(epoch):
    """Starts Python with nothing in it. The listening socket is made here and handed over open, so
    no path the jail can reach ever leads this side anywhere."""
    thaw()
    if epoch > 1:
        scratch_mounts(fresh=True)
    path = f"{CTL}/kernel.sock"
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    with socket.socket(socket.AF_UNIX) as server, open(f"{CTL}/kernel.err", "wb") as err:
        server.bind(path)
        os.chmod(path, 0o600)
        server.listen(4)
        child = launch(["/usr/bin/python3", "-I", "-B", "/usr/lib/signloop/kernel.py", str(server.fileno())],
                       beside="office", fds=(server.fileno(),), stdout=subprocess.DEVNULL, stderr=err)
    with connect() as s:
        s.sendall(b'{"op":"ping"}\n')
        s.settimeout(0.25)
        ready, until = b"", time.monotonic() + 20
        while not ready and child.poll() is None and time.monotonic() < until:
            try:
                ready = s.recv(64)
            except TimeoutError:
                pass
    match = re.fullmatch(rb"ready ([0-9]{1,7})\n", ready)
    if not match:
        raise RuntimeError("Python did not start: " + read(f"{CTL}/kernel.err")[-500:])
    save_json("kernel.json", {"epoch": epoch, "alive": True, "pid": match[1].decode()})


def retire_kernel():
    """Ends this Python and everything it started. The next cell gets a new one."""
    kernel = load_json("kernel.json")
    kill_jail()
    save_json("kernel.json", {"epoch": kernel["epoch"] + 1, "alive": False})


def ensure_kernel():
    kernel = load_json("kernel.json")
    if kernel["alive"] and kernel_pid() is None:
        retire_kernel()
        kernel = load_json("kernel.json")
    if not kernel["alive"]:
        start_kernel(kernel["epoch"])
    return kernel["epoch"]


# --- Files below /work --------------------------------------------------------------------------


def path_ok(path):
    """The rules of migration 045's chat_workspace_path_ok."""
    try:
        size = len(path.encode())
    except UnicodeEncodeError:
        return False
    parts = path.split("/")
    return (1 <= size <= 1024
            and not any(part in ("", ".", "..") or len(part.encode()) > 255 for part in parts)
            and not any(ord(c) < 32 or ord(c) == 127 or c == "\\" for c in path)
            and unicodedata.is_normalized("NFC", path))


def printable(path):
    path = path.encode("utf-8", "replace").decode()[:240]
    return "".join(c if c.isprintable() else "?" for c in path)


def digest_of(fd, limit, target=None):
    """Hashes an open file, copying it to `target` on the way. At most `limit` bytes."""
    total, sha = 0, hashlib.sha256()
    while chunk := os.read(fd, MiB):
        total += len(chunk)
        if total > limit:
            raise Refused("too_large")
        sha.update(chunk)
        if target is not None:
            view = memoryview(chunk)
            while view:
                view = view[os.write(target, view):]
    return total, sha.hexdigest()


def open_regular(folder, name):
    """Opens a plain file by name inside an open folder. A link, pipe, socket, device or second name
    of another file is refused, and what was checked is what is read."""
    fd = os.open(name, FILE_FLAGS, dir_fd=folder)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        os.close(fd)
        raise Refused("not_regular")
    if info.st_nlink != 1:
        os.close(fd)
        raise Refused("hard_link")
    return fd, info


class Snapshot:
    """What changed below /work, with copies of the changed files in the root-only outbox. Run only
    while the jail is frozen or empty. Sizes and times are never the test: every file is hashed."""

    def __init__(self, group):
        self.group = group
        self.index = load_json("index.json", {})
        self.seen, self.changed, self.unsynced = set(), [], []
        self.entries, self.budget, self.complete = 0, LIMITS["hashBytes"], True

    def skip(self, path, size, reason):
        self.seen.add(path)
        self.unsynced.append({"path": path, "size": size, "reason": reason})

    def stop(self, path):
        if self.complete:
            self.complete = False
            self.unsynced.insert(0, {"path": printable(path), "size": 0, "reason": "too_many"})

    def walk(self, folder, prefix, depth):
        with os.scandir(folder) as listing:
            entries = sorted(listing, key=lambda e: e.name)
        # The displays and outputs first: they are what the owner is waiting for.
        if not prefix:
            entries.sort(key=lambda e: {".display": 0, "outputs": 1}.get(e.name, 2))
        for entry in entries:
            path = prefix + entry.name
            if not prefix and entry.name in SKIPPED_ROOTS:
                continue
            self.entries += 1
            if self.entries > LIMITS["workFiles"]:
                self.stop(path)
                return
            root = path.split("/")[0]
            if not path_ok(path) or (root.lower() != root and root.lower() in SKIPPED_ROOTS):
                self.skip(printable(path), 0, "invalid_path")
                continue
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                if depth >= 32:
                    self.complete = False
                    self.skip(path, 0, "too_deep")
                    continue
                child = os.open(entry.name, DIR_FLAGS, dir_fd=folder)
                try:
                    self.walk(child, path + "/", depth + 1)
                finally:
                    os.close(child)
            else:
                self.file(folder, entry.name, path)

    def file(self, folder, name, path):
        size = 0
        try:
            fd, info = open_regular(folder, name)
        except Refused as e:
            return self.skip(path, 0, str(e))
        except OSError:  # a link (ELOOP), a socket (ENXIO)
            return self.skip(path, 0, "not_regular")
        try:
            size = info.st_size
            if size > LIMITS["fileBytes"]:
                return self.skip(path, size, "too_large")
            if size > self.budget:
                return self.skip(path, size, "budget")
            size, sha = digest_of(fd, LIMITS["fileBytes"])
            self.budget -= size
            self.seen.add(path)
            known = self.index.get(path)
            if known == sha:
                return None
            if len(self.changed) >= LIMITS["cellFiles"]:
                return self.skip(path, size, "too_many")
            os.lseek(fd, 0, os.SEEK_SET)
            name = secrets.token_hex(16)
            copy = os.open(f"{OUTBOX}/{name}", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                size, sha = digest_of(fd, LIMITS["fileBytes"], copy)
                os.fchown(copy, 0, self.group)
                os.fchmod(copy, 0o440)
            finally:
                os.close(copy)
            self.changed.append({"path": path, "size": size, "sha256": sha, "outbox": f"{OUTBOX}/{name}",
                                 "change": "modified" if known else "added"})
        finally:
            os.close(fd)
        return None

    def take(self):
        root = os.open(WORK, DIR_FLAGS)
        try:
            self.walk(root, "", 0)
        finally:
            os.close(root)
        # A listing that stopped early says nothing about the files it did not reach.
        # What does not fit one receipt stays in the index, so the next cell reports it.
        removed = sorted(set(self.index) - self.seen)[:LIMITS["removed"]] if self.complete else []
        for path in removed:
            del self.index[path]
        self.index.update((f["path"], f["sha256"]) for f in self.changed)
        save_json("index.json", self.index)
        return {"files": self.changed, "removed": removed,
                "unsynced": self.unsynced[:64], "unsyncedCount": len(self.unsynced)}


def open_parent(path, create):
    """The open folder that holds `path`, and its last component. Never through a link."""
    if not path_ok(path):
        raise Refused("invalid_path")
    *folders, name = path.split("/")
    owner = 0 if path.split("/")[0] in ROOT_OWNED else NOBODY
    fd = os.open(WORK, DIR_FLAGS)
    try:
        for part in folders:
            if create:
                try:
                    os.mkdir(part, 0o755, dir_fd=fd)
                    os.chown(part, owner, owner, dir_fd=fd, follow_symlinks=False)
                except FileExistsError:
                    pass
            try:
                child = os.open(part, DIR_FLAGS, dir_fd=fd)
            except FileNotFoundError:
                raise
            except OSError:
                raise Refused("not_contained") from None
            os.close(fd)
            fd = child
        return fd, name
    except BaseException:
        os.close(fd)
        raise
