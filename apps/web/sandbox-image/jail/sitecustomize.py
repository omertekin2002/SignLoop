"""Guides code in the workspace: which programs it may start, and that there is no network.

This is a policy, not a boundary: ctypes gets around an audit hook. What holds is outside Python:
the machine has no network, written files cannot run, and /usr is read-only. The hook turns those
silent failures into plain messages, and keeps spawned programs to the approved list.
"""
import os
import sys


def install():
    import errno
    import shutil

    with open("/usr/share/signloop/allowed-executables.txt") as f:
        allowed = {line.strip() for line in f if line.startswith("/")}
    allowed |= {os.path.realpath(path) for path in allowed}
    active = [False]

    def program(name):
        path = os.fsdecode(name)
        found = path if "/" in path else shutil.which(path)
        # A name that leads nowhere fails by itself, with the error callers expect.
        if found and os.path.realpath(found) not in allowed and found not in allowed:
            raise PermissionError(errno.EACCES, "This program is not part of the workspace", path)

    def hook(event, args):
        if active[0] or event not in watched:
            return
        active[0] = True
        try:
            watched[event](*args)
        finally:
            active[0] = False

    def popen(executable, args, *_):
        first = executable if executable is not None else args if isinstance(args, (str, bytes)) else args[0]
        program(first)

    def shell(*_):
        raise PermissionError(errno.EACCES, "There is no shell in the workspace")

    def new_socket(_self, family, *_):
        if family not in (-1, 1):
            offline()

    def offline(*_):
        raise PermissionError(errno.EACCES, "The workspace has no network")

    def library(name):
        if name and "/" in os.fsdecode(name) and not os.path.realpath(os.fsdecode(name)).startswith("/usr/"):
            raise PermissionError(errno.EACCES, "Only the workspace's own libraries can be loaded", name)

    watched = {
        "subprocess.Popen": popen, "os.exec": lambda path, *_: program(path),
        "os.posix_spawn": lambda path, *_: program(path), "os.system": shell,
        "socket.__new__": new_socket, "socket.getaddrinfo": offline, "socket.gethostbyname": offline,
        "socket.gethostbyaddr": offline, "ctypes.dlopen": library,
    }
    sys.addaudithook(hook)


if os.getuid() == 65534:
    install()
