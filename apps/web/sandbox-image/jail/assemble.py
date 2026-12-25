"""The last build step, as root: "system" takes the installers out and builds the caches;
"guest" puts the guest's own files in place.

Everything the jail sees is below /usr. /opt/sl holds what only root uses, and the folders that
sl-init mounts over the jail's own.
"""
import compileall
import glob
import json
import os
import py_compile
import shutil
import stat
import subprocess
import sys
import zipfile

IMAGE, SHARE, LIB, OPT = "/image", "/usr/share/signloop", "/usr/lib/signloop", "/opt/sl"
DIST = "/usr/local/lib/python3.14/dist-packages"
JAIL_BIN = f"{OPT}/jail/bin"

# What root and the SDK need outside the jail. Every other program goes.
ROOT_BIN = """sudo sudo.ws mount umount unshare prlimit sh dash bash tar gzip gunzip grep sed find ps kill
 coreutils mawk awk""".split()
ROOT_SBIN = "mkfs.ext4 mke2fs losetup ldconfig ldconfig.real unix_chkpwd nologin".split()


def run(*command, **options):
    return subprocess.run(command, check=True, **options)


def drop(*patterns):
    for pattern in patterns:
        for path in glob.glob(pattern, include_hidden=True):
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path)
            else:
                os.unlink(path)


def put(source, target, mode=0o644):
    os.makedirs(os.path.dirname(target), exist_ok=True)
    shutil.copyfile(source, target)
    os.chmod(target, mode)


def lines(path):
    return [line.strip() for line in open(path) if line.strip() and not line.startswith("#")]


def data():
    for kind, name in (("tokenizers", "punkt_tab"), ("corpora", "stopwords"), ("corpora", "cmudict")):
        with zipfile.ZipFile(f"/data/{name}.zip") as archive:
            archive.extractall(f"/usr/share/nltk_data/{kind}")
    run("pip", "install", "-q", "--break-system-packages", "--ignore-installed", "--no-deps", "--no-index",
        "--no-compile", "/data/en_core_web_sm-3.8.0-py3-none-any.whl")


def guest():
    """The guest's own files, as a layer of their own: a change to them does not move the gigabyte below."""
    root = "/guest"
    for name in ("sl-init", "sl-cell", "sl-interrupt", "sl-stage"):
        put(f"{IMAGE}/{name}", f"{root}{OPT}/bin/{name}", 0o755)
    for name in ("common.py", "cell.py"):
        put(f"{IMAGE}/{name}", f"{root}{OPT}/lib/{name}")
    put(f"{IMAGE}/launch.sh", f"{root}{OPT}/lib/launch.sh", 0o755)
    put(f"{IMAGE}/limits.json", f"{root}{OPT}/limits.json")
    put(f"{IMAGE}/soffice", f"{root}{JAIL_BIN}/soffice", 0o755)
    for name in ("kernel.py", "attest.py", "inventory.py", "office.py"):
        put(f"{IMAGE}/{name}", f"{root}{LIB}/{name}")
    run("python3", "-I", "-B", f"{IMAGE}/seccomp.py", f"{root}{LIB}/seccomp.bpf", f"{root}{LIB}/office.bpf")
    put(f"{IMAGE}/sitecustomize.py", f"{root}/usr/lib/python3.14/sitecustomize.py")
    for name in ("allowed-executables.txt", "limits.json"):
        put(f"{IMAGE}/{name}", f"{root}{SHARE}/{name}")
    # What the host writes and reads through the SDK's own user, which is outside the jail.
    for path, mode, group in (("/sl", 0o755, 0), ("/sl/jail", 0o755, 0), ("/sl/ctl", 0o750, 1000),
                              ("/sl/ctl/receipts", 0o750, 1000), ("/sl/outbox", 0o750, 1000)):
        os.makedirs(root + path, exist_ok=True)
        os.chown(root + path, 0, group)
        os.chmod(root + path, mode)
    os.makedirs(f"{root}/sl/inbox")
    os.chown(f"{root}/sl/inbox", 1000, 1000)
    os.chmod(f"{root}/sl/inbox", 0o700)
    compile_in(root, root)


def caches():
    shutil.copytree("/etc/fonts/conf.d", f"{SHARE}/fonts.conf.d")  # follows the links
    put(f"{IMAGE}/fonts.conf", f"{SHARE}/fonts.conf")
    env = {**os.environ, "FONTCONFIG_FILE": f"{SHARE}/fonts.conf", "HOME": "/tmp"}
    # The cache is valid for a folder's exact time, which does not survive the way to a machine. So
    # sl-init sets the times written here again.
    folders, moment = [folder for folder, _, _ in os.walk("/usr/share/fonts")], int(os.environ["SOURCE_DATE_EPOCH"])
    for folder in folders:
        os.utime(folder, (moment, moment))
    os.makedirs(OPT, exist_ok=True)
    with open(f"{OPT}/fonts.json", "w") as f:
        json.dump({"time": moment, "folders": sorted(folders)}, f)
    run("fc-cache", "-s", env=env)
    put(f"{IMAGE}/matplotlibrc", f"{SHARE}/matplotlib/matplotlibrc")
    run("python3", "-B", "-c", "import matplotlib.font_manager", env={**env, "MPLCONFIGDIR": f"{SHARE}/matplotlib"})
    registry = os.path.realpath("/usr/lib/libreoffice/share/registry")
    put(f"{IMAGE}/libreoffice.xcd", f"{registry}/signloop.xcd")
    # A first start, so that each conversion can begin from a ready profile.
    profile = f"{SHARE}/libreoffice"
    os.makedirs(profile)
    with open("/tmp/first.txt", "w") as f:
        f.write("first\n")
    start = ("/usr/lib/libreoffice/program/soffice.bin", f"-env:UserInstallation=file://{profile}", "--headless",
             "--norestore", "--convert-to", "pdf:writer_pdf_Export", "--outdir", "/tmp", "/tmp/first.txt")
    # On a new profile it sets itself up and asks to be started again, with exit code 81.
    if subprocess.run(start, env=env).returncode not in (0, 81):
        raise SystemExit("LibreOffice did not start")
    run(*start, env=env)
    assert os.path.getsize("/tmp/first.pdf") > 0
    with open(f"{profile}/user/config/javasettings_Linux_X86_64.xml", "w") as f:
        f.write('<?xml version="1.0" encoding="UTF-8"?>\n<java xmlns="http://openoffice.org/2004/java/framework/1.0" '
                'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
                '<enabled xsi:nil="false">false</enabled></java>\n')
    drop(f"{profile}/.lock", f"{profile}/user/.lock")
    run("chmod", "-R", "a+rX", profile)


def packages():
    listed = run("dpkg-query", "-W", "-f", "${Package}=${Version}\n", capture_output=True, text=True).stdout
    with open(f"{SHARE}/packages.txt", "w") as f:
        f.write("\n".join(sorted(listed.split())) + "\n")


def jail():
    allowed = lines(f"{IMAGE}/allowed-executables.txt")
    os.makedirs(f"{OPT}/jail/empty")
    os.makedirs(JAIL_BIN)
    for path in allowed:
        folder, name = os.path.split(path)
        if folder != "/usr/bin":
            continue
        if name == "soffice":
            continue  # this one is the guest's own
        source = path if os.path.exists(path) else f"/usr/local/bin/{name}"
        if name == "python3":
            os.symlink("python3.14", f"{JAIL_BIN}/python3")
        else:
            put(os.path.realpath(source), f"{JAIL_BIN}/{name}", 0o755)
    etc = f"{OPT}/jail/etc"
    os.makedirs(etc)
    with open(f"{etc}/passwd", "w") as f:
        f.write("nobody:x:65534:65534:nobody:/work:/usr/sbin/nologin\n")
    with open(f"{etc}/group", "w") as f:
        f.write("nogroup:x:65534:\n")
    shutil.copytree("/etc/libreoffice", f"{etc}/libreoffice")
    shutil.copytree("/etc/fonts", f"{etc}/fonts")
    shutil.copytree("/etc/alternatives", f"{etc}/alternatives", symlinks=True)
    shutil.copyfile("/usr/share/zoneinfo/UTC", f"{etc}/localtime")
    return allowed


def strip(allowed):
    keep = {os.path.basename(p) for p in allowed} | set(ROOT_BIN)
    keep |= {os.path.basename(os.path.realpath(f"/usr/bin/{name}")) for name in keep}
    for name in os.listdir("/usr/bin"):
        path = f"/usr/bin/{name}"
        target = os.path.realpath(path)
        coreutil = target.startswith("/usr/lib/cargo/bin/coreutils/") or os.path.basename(target).startswith("gnu")
        if name not in keep and not coreutil:
            os.unlink(path)
    # `true` and a few others lead to the GNU programs kept above.
    for name in ("true", "false"):
        assert os.path.exists(f"/usr/bin/{name}"), name
    for name in os.listdir("/usr/sbin"):
        if name not in ROOT_SBIN:
            os.unlink(f"/usr/sbin/{name}")
    drop("/usr/local/bin/*", "/usr/local/sbin/*", "/usr/local/include", "/usr/local/share/*", "/usr/local/lib/node_modules",
         "/usr/games", "/usr/local/games", "/usr/include", "/usr/src",
         "/usr/lib/git-core", "/usr/lib/gcc*", "/usr/lib/apt", "/usr/lib/dpkg", "/usr/lib/x86_64-linux-gnu/perl*",
         "/usr/share/perl*", "/usr/lib/x86_64-linux-gnu/libapt-*", "/usr/share/vim", "/usr/share/man", "/usr/share/info",
         "/usr/share/python-wheels", "/usr/share/git-core", "/usr/share/lintian", "/usr/share/bash-completion",
         "/usr/lib/python3.14/ensurepip", "/usr/lib/python3.14/venv", "/usr/lib/python3.14/idlelib",
         "/usr/lib/python3.14/tkinter", "/usr/lib/python3.14/turtledemo", "/usr/lib/python3.14/lib2to3",
         "/usr/lib/python3.14/pydoc_data", "/usr/lib/python3.14/sitecustomize.py", "/usr/lib/python3.14/EXTERNALLY-MANAGED", "/usr/lib/python3.14/test",
         "/usr/lib/python3/dist-packages/*", f"{DIST}/pip", f"{DIST}/pip-*", f"{DIST}/uv", f"{DIST}/uv-*",
         "/var/lib/apt", "/var/lib/dpkg", "/var/cache/*", "/var/log/*", "/etc/apt", "/etc/ssh", "/root/.cache",
         "/vercel/*", "/vercel/.*", "/home/*")
    # The licences stay; the rest of the documentation does not.
    for path in glob.glob("/usr/share/doc/**/*", recursive=True):
        if os.path.isfile(path) and os.path.basename(path) != "copyright":
            os.unlink(path)
    # One program, one name: an execute bit anywhere else below /usr would be a program too many.
    skipped = ("/usr/bin/", "/usr/sbin/", "/usr/libexec/", "/usr/lib/cargo/")
    for folder, _, names in os.walk("/usr"):
        for name in names:
            path = os.path.join(folder, name)
            if path in allowed or path.startswith(skipped) or os.path.islink(path):
                continue
            mode = os.stat(path).st_mode
            if mode & 0o111:
                os.chmod(path, stat.S_IMODE(mode) & ~0o7111)
    # Only the converter's own user may run LibreOffice: for anyone else it could not start anyway.
    os.chown("/usr/lib/libreoffice/program/soffice.bin", 0, 65533)
    os.chmod("/usr/lib/libreoffice/program/soffice.bin", 0o754)
    # sudo stays for the SDK's own user, outside the jail. No other program raises rights.
    for folder in ("/usr/bin", "/usr/sbin", "/usr/libexec", "/usr/lib"):
        for path in glob.glob(f"{folder}/**/*", recursive=True):
            if os.path.isfile(path) and not os.path.islink(path) and os.path.basename(path) != "sudo.ws":
                mode = os.stat(path).st_mode
                if mode & 0o6000:
                    os.chmod(path, stat.S_IMODE(mode) & ~0o6000)


def finish():
    run("ldconfig")
    shutil.copyfile("/etc/ld.so.cache", f"{OPT}/jail/etc/ld.so.cache")
    # Folders the jail must not see. Its programs are all in /usr/bin, and the platform puts a
    # certificate of its own into /usr/local/share when a machine starts.
    hidden = [n for n in ("sbin", "libexec", "local/bin", "local/sbin", "local/share", "lib/cargo", "lib/sudo")
              if os.path.isdir(f"/usr/{n}") and not os.path.islink(f"/usr/{n}")]
    with open(f"{OPT}/jail/hidden.txt", "w") as f:
        f.write("\n".join(hidden) + "\n")
    compile_in("/usr/lib/python3.14")
    compile_in(DIST)
    for path in ("/image", "/lock", "/wheels", "/data"):
        shutil.rmtree(path)
    drop("/tmp/*", "/tmp/.*", "/var/tmp/*")


def compile_in(folder, root=None):
    """Bytecode that is trusted without a look at the source's time, which an image does not keep."""
    compileall.compile_dir(folder, quiet=2, workers=4, force=True, stripdir=root,
                           invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)


def system():
    data()
    caches()
    packages()
    strip(jail())
    finish()


if __name__ == "__main__":
    {"system": system, "guest": guest}[sys.argv[1]]()
