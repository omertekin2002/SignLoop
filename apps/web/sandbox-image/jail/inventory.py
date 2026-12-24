"""What is installed, as hashes. Runs in the jail at session start and in the image at build time."""
import hashlib
import os
import re
import stat

PACKAGES = ("/usr/local/lib/python3.14/dist-packages", "/usr/lib/python3/dist-packages")


def digest(lines):
    return hashlib.sha256("".join(line + "\n" for line in sorted(lines)).encode()).hexdigest()


def file_digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def distributions():
    """The installed Python packages, one `name==version` each, as their folders are named."""
    found = []
    for folder in PACKAGES:
        try:
            names = os.listdir(folder)
        except FileNotFoundError:
            continue
        for name in names:
            match = re.fullmatch(r"(.+?)-([^-]+)\.(?:dist|egg)-info", name)
            if match:
                found.append(f"{re.sub('[-_.]+', '-', match[1]).lower()}=={match[2]}")
    return sorted(found)


def executables(root, deep=False):
    """Every program below `root`: `path sha256`, or `path -> target` for a link that leads to one.
    A program is a plain file with any execute permission.

    Attestation looks at every file of the folders that hold an approved program. Looking at the
    other 40,000 files takes seconds on a new machine, and the image is read-only and pinned by its
    digest, so that is left to the image test and the build (`deep`)."""
    if not deep:
        with open("/usr/share/signloop/allowed-executables.txt") as f:
            folders = {os.path.dirname(line.strip()) for line in f if line.startswith("/")}
        return sorted(line for folder in folders for line in search([folder], False))
    return sorted(search([root], True))


def search(pending, deep):
    found = []
    while pending:
        folder = pending.pop()
        try:
            listing = os.scandir(folder)
        except (NotADirectoryError, PermissionError, FileNotFoundError):
            continue
        with listing:
            for entry in listing:
                if entry.is_symlink():
                    try:
                        info = os.stat(entry.path)
                    except OSError:
                        continue
                    if stat.S_ISREG(info.st_mode) and info.st_mode & 0o111:
                        found.append(f"{entry.path} -> {os.readlink(entry.path)}")
                elif entry.is_dir(follow_symlinks=False):
                    if deep:
                        pending.append(entry.path)
                elif entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mode & 0o111:
                    found.append(f"{entry.path} {file_digest(entry.path)}")
    return found
