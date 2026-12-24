"""sl-attest: proves from inside the jail, as its unprivileged user, what the jail is.

Runs before Python starts and before any owner file exists here. Started with -S, so the audit hook
is absent and the probes test the kernel's refusals, not Python's. Prints one JSON object.
"""
import ctypes
import errno
import hashlib
import json
import mmap
import os
import socket
import sys

sys.path.insert(0, "/usr/lib/signloop")
import inventory  # noqa: E402


def manifest_digest():
    """Of the manifest's canonical form without its own hash, as scripts/sandbox-image.ts makes it."""
    with open("/usr/share/signloop/manifest.json", "rb") as f:
        manifest = json.load(f)
    manifest.pop("manifestSha256", None)
    text = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


def refused(act):
    """The kernel's reason for refusing, or ALLOWED."""
    try:
        act()
    except socket.gaierror:
        return "EAI"
    except OSError as e:
        return errno.errorcode.get(e.errno, "OSError")
    return "ALLOWED"


def connect():
    with socket.create_connection(("1.1.1.1", 443), timeout=1):
        pass


def resolve():
    socket.setdefaulttimeout(1)
    socket.getaddrinfo("example.com", 443)


def run_written():
    path = "/work/scratch/.probe"
    with open("/usr/bin/true", "rb") as source, open(path, "wb") as target:
        target.write(source.read())
    os.chmod(path, 0o755)
    try:
        pid = os.fork()
        if pid == 0:
            try:
                os.execv(path, [path])
            except OSError as e:
                os._exit(e.errno)
        code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        if code:
            raise OSError(code, "refused")
    finally:
        os.unlink(path)


def write_package():
    with open("/usr/local/lib/python3.14/dist-packages/probe.py", "w"):
        pass


def executable_memory():
    mmap.mmap(-1, 4096, prot=mmap.PROT_READ | mmap.PROT_WRITE | mmap.PROT_EXEC).close()


def made_executable():
    libc = ctypes.CDLL(None, use_errno=True)
    libc.mmap.restype = ctypes.c_void_p
    page = libc.mmap(None, ctypes.c_size_t(4096), 3, 0x22, -1, ctypes.c_long(0))
    if libc.mprotect(ctypes.c_void_p(page), ctypes.c_size_t(4096), 5):
        raise OSError(ctypes.get_errno(), "refused")


def file_in_memory():
    os.close(os.memfd_create("probe"))


def write_own_code():
    with open("/proc/self/mem", "r+b"):
        pass


def main():
    status = dict(line.split(":\t", 1) for line in open("/proc/self/status").read().splitlines() if ":\t" in line)
    print(json.dumps({
        "v": 1,
        "manifestSha256": manifest_digest(),
        "distributionsSha256": inventory.digest(inventory.distributions()),
        "executablesSha256": inventory.digest(inventory.executables("/usr")),
        "python": sys.version.split()[0],
        "uid": os.getuid(), "gid": os.getgid(), "groups": len(os.getgroups()),
        "capabilities": any(int(status[name], 16) for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")),
        "noNewPrivs": status["NoNewPrivs"] == "1",
        "seccomp": int(status["Seccomp"]),
        "interfaces": sorted(name for _, name in socket.if_nameindex()),
        "root": sorted(os.listdir("/")),
        "probes": {
            "dns": refused(resolve), "tcp": refused(connect), "exec": refused(run_written),
            "sitePackages": refused(write_package), "executableMemory": refused(executable_memory),
            "madeExecutable": refused(made_executable), "memoryFile": refused(file_in_memory),
            "ownCode": refused(write_own_code),
        },
    }))


if __name__ == "__main__":
    main()
