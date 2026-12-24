"""Writes the jail's seccomp filter, raw BPF for `setpriv --seccomp-filter`. Runs at image build.

Its purpose is that no process in the jail can run machine code that is not a file of the image.
Mounts already refuse to execute or map written files. This closes the other ways: anonymous
executable memory, memory made executable later, files that live only in memory, writing into
another process, and a user namespace with mounts of its own. (/proc is mounted read-only for the
same reason.) Refused calls get EPERM; clone3 gets ENOSYS, so libc falls back to clone, whose flags
a filter can read.

The second file is the converter's (office.py). It leaves out one rule, because LibreOffice makes
its own call tables executable while it runs. No code of the owner's or the model's runs under it.
"""
import struct
import sys

EPERM, ENOSYS = 1, 38
ALLOW, ERRNO, KILL = 0x7FFF0000, 0x00050000, 0x80000000
LD, JEQ, JSET, JGE, RET, AND = 0x20, 0x15, 0x45, 0x35, 0x06, 0x54
NR, ARCH = 0, 4
X86_64 = 0xC000003E
PROT_WRITE, PROT_EXEC, MAP_ANONYMOUS = 2, 4, 0x20
NAMESPACES = 0x7E020000  # CLONE_NEW{NS,CGROUP,UTS,IPC,USER,PID,NET}

DENIED = {
    "memfd_create": 319, "memfd_secret": 447, "ptrace": 101,
    "process_vm_readv": 310, "process_vm_writev": 311,
    "io_uring_setup": 425, "io_uring_enter": 426, "io_uring_register": 427,
    "userfaultfd": 323, "bpf": 321, "perf_event_open": 298,
    "add_key": 248, "request_key": 249, "keyctl": 250,
    "setns": 308, "mount": 165, "umount2": 166, "pivot_root": 155, "chroot": 161,
    "fsopen": 430, "fsconfig": 431, "fsmount": 432, "fspick": 433, "open_tree": 428,
    "move_mount": 429, "mount_setattr": 442, "kexec_load": 246, "kexec_file_load": 320,
    "init_module": 175, "finit_module": 313, "delete_module": 176, "uselib": 134,
    "open_by_handle_at": 304, "personality": 135, "unshare": 272,
}


def arg(i):
    return 16 + 8 * i  # the low half of a 64-bit argument


def op(code, k, jt=0, jf=0):
    return (code, jt, jf, k)


def refuse(number, *tests):
    """If the call is `number` and every test passes, refuse it. Then the number is loaded again."""
    body = [t for test in tests for t in test] + [op(RET, ERRNO | EPERM)]
    # A failed test jumps past the RET, to the reload.
    fixed = []
    for i, (code, jt, jf, k) in enumerate(body):
        if code in (JSET, JEQ) and jf == 255:
            jf = len(body) - i - 1
        fixed.append((code, jt, jf, k))
    return [op(JEQ, number, 0, len(fixed) + 1), *fixed, op(LD, NR)]


def has(i, bits):
    return [op(LD, arg(i)), op(JSET, bits, 0, 255)]


def has_all(i, bits):
    return [op(LD, arg(i)), op(AND, bits), op(JEQ, bits, 0, 255)]


def program(office=False):
    out = [op(LD, ARCH), op(JEQ, X86_64, 1, 0), op(RET, KILL), op(LD, NR),
           op(JGE, 0x40000000, 0, 1), op(RET, KILL)]  # the x32 calls
    out += refuse(9, has(2, PROT_EXEC), has(3, MAP_ANONYMOUS))
    out += refuse(9, has_all(2, PROT_EXEC | PROT_WRITE))
    if not office:
        out += refuse(10, has(2, PROT_EXEC))  # mprotect
    out += refuse(329, has(2, PROT_EXEC))  # pkey_mprotect
    out += refuse(30, has(2, 0o100000))  # shmat with SHM_EXEC
    out += refuse(56, has(0, NAMESPACES))  # clone
    out += [op(JEQ, 435, 0, 1), op(RET, ERRNO | ENOSYS)]  # clone3
    for number in DENIED.values():
        out += [op(JEQ, number, 0, 1), op(RET, ERRNO | EPERM)]
    return out + [op(RET, ALLOW)]


if __name__ == "__main__":
    for path, office in zip(sys.argv[1:], (False, True), strict=True):
        with open(path, "wb") as f:
            for code, jt, jf, k in program(office):
                f.write(struct.pack("=HBBI", code, jt, jf, k))
