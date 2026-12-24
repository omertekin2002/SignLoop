#!/bin/sh
# Root, outside the jail. Starts one program inside the jail as uid 65534, in the workspace's cgroup.
# Usage: launch.sh <nofile> <nproc> <office|alone> <program in the jail> [arguments].
# "office" starts the converter beside it (office.py), as uid 65533. Inherited descriptors stay open.
set -eu
echo $$ > /sys/fs/cgroup/sl/cgroup.procs
exec /usr/bin/unshare --mount --net --pid --ipc --uts --fork --kill-child --mount-proc /bin/sh -c '
set -eu
nofile="$1"; nproc="$2"; office="$3"; shift 3
# Read-only: otherwise a process could write machine code into itself through /proc/self/mem.
/usr/bin/mount -t proc -o ro,nosuid,nodev,noexec proc /sl/jail/proc
cd /sl/jail/work
enter() {
  id="$1"; filter="$2"; shift 2
  exec /usr/bin/prlimit --core=0 --nofile="$nofile" --nproc="$nproc" --fsize=268435456 \
    /usr/bin/chroot /sl/jail \
    /usr/bin/setpriv --reuid="$id" --regid="$id" --clear-groups --no-new-privs \
      --bounding-set=-all --inh-caps=-all --ambient-caps=-all --seccomp-filter="/usr/lib/signloop/$filter" \
    /usr/bin/env -i PATH=/usr/bin HOME=/work TMPDIR=/tmp LANG=C.UTF-8 TZ=UTC \
      XDG_CACHE_HOME=/tmp/.cache XDG_CONFIG_HOME=/tmp/.config XDG_DATA_HOME=/tmp/.data \
      MPLBACKEND=Agg MPLCONFIGDIR=/tmp/.mpl OPENBLAS_NUM_THREADS=1 OMP_THREAD_LIMIT=1 \
      FONTCONFIG_FILE=/usr/share/signloop/fonts.conf NLTK_DATA=/usr/share/nltk_data \
      HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 DO_NOT_TRACK=1 ORT_DISABLE_TELEMETRY=1 \
      PYTHONDONTWRITEBYTECODE=1 \
    "$@"
}
if [ "$office" = office ]; then
  enter 65533 office.bpf /usr/bin/python3 -I -B -S /usr/lib/signloop/office.py </dev/null >/dev/null 2>&1 &
fi
enter 65534 seccomp.bpf "$@"
' launch "$@"
