# Sandbox spike (phase 0.4)

Evidence for [phase 0.4](unified-agent-chat-plan.md#phase-0-groundwork) of the unified chat plan. Run on 23 December 2026 on one real Vercel Sandbox with synthetic data, after a rehearsal in local Docker with no network. Every mechanism the plan relies on worked, so phase 8 may start on it. The machine's removal was confirmed by a lookup (404), and the temporary image repository was deleted.

## Setup

- VM: 2 vCPU, 4,283 MiB visible, no swap, Linux 6.18.67, `fra1`, `deny-all`, not persistent, no ports, empty environment. It lived for 36 s.
- Image: the pinned `vercel/sandbox/universal` digest plus the 131-pin core lock, LibreOffice Writer, Calc and Impress (nogui), Tesseract, Poppler, qpdf and the fonts. 1.1 GB compressed, 4.7 GB on disk. It left out the spaCy model, the NLTK data and the installer removal.
- Calls came from a computer in Turkey, not from a Vercel Function, so every SDK time below includes that round trip.

## Results

| Question                  | Result on Vercel                                                                                                                                                    | If it ever fails                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Loop-mounted ext4 `/work` | Works. A sparse 4 GiB image was formatted and mounted in 31 ms with `noexec,nosuid,nodev`                                                                           | A size-capped `noexec` tmpfs, which counts against memory. Coded in the bootstrap, not exercised |
| cgroup v2 limits          | cgroup2 with cpu, memory and pids. All limits applied                                                                                                               | `prlimit` and the VM's own size                                                                  |
| Enabling controllers      | The first write to the root `cgroup.subtree_control` fails with `EBUSY`, because processes sit in the root group. **Moving them to a sibling group first fixes it** | As above                                                                                         |
| Freeze                    | Frozen in 2.2 ms. A busy thread used 0 µs over the next 700 ms. After the thaw a cell answered in 6 ms                                                              | Stop the kernel's processes with SIGSTOP, or retire the VM after an uncertain cell               |
| Process limit             | `pids.max` 256 refused the 254th child. The kernel survived                                                                                                         | `--nproc`                                                                                        |
| Out of memory             | With the limit lowered to 400 MiB, one kill ended the kernel. The VM and supervisor lived on                                                                        | A new VM                                                                                         |
| Namespaces                | `unshare --mount --net --pid --ipc --uts --fork --kill-child --mount-proc` works. The kernel is PID 1 and sees one process                                          | Today's shorter `LAUNCH` chain                                                                   |
| Attestation as uid 65534  | No capabilities, `NoNewPrivs` 1, only `lo`. TCP and DNS fail, `/usr` is read-only, and `sudo` fails                                                                 | Refuse the session                                                                               |
| Written code              | `execve` from `/work`, `/tmp` and `/dev/shm` gets `EACCES`. `dlopen` of a copied `.so` in `/work` fails                                                             | Refuse the session                                                                               |
| Network outside the jail  | Root in the VM cannot connect to a public address or resolve a name                                                                                                 | Refuse the session                                                                               |
| Kernel between commands   | A variable set by one `runCommand` was read by the next, over a Unix socket. SIGINT stopped a loop and kept state                                                   | Replay is not an option. Restart with a new epoch                                                |
| Jailed `soffice`          | DOCX, PPTX and XLSX to PDF, twice each, in 0.23 to 0.68 s. `pdftotext` recovered the Turkish line each time. Peak 37 processes and threads in the cgroup, 453 MiB   | Outline previews only                                                                            |
| Session timeout           | `extendTimeout` moved 600 s to 660 s                                                                                                                                | Recycle earlier                                                                                  |

## Timings

| Step                                                       | Time                               |
| ---------------------------------------------------------- | ---------------------------------- |
| `Sandbox.create`                                           | 3.7 s                              |
| First command                                              | 0.5 s                              |
| Upload the guest scripts (baked into the real image)       | 1.7 s                              |
| Bootstrap until the kernel accepts a cell                  | 0.7 s                              |
| First cell                                                 | 0.5 s                              |
| Create to first result                                     | 7.1 s                              |
| Warm cell, 20 samples                                      | p50 525 ms, p95 568 ms, max 784 ms |
| Import numpy, pandas, matplotlib, openpyxl and python-docx | 0.7 s                              |

This is one cold sample. Without the upload it is about 5.4 s, above the 4 s cold target in phase 8.2. The kernel answers in about 6 ms, so nearly all of a warm cell is the SDK round trip. Measure both again from a `fra1` Function before changing the target. Combining bootstrap and first cell in one command saves a round trip.

## For phase 8

- **Python install.** Debian's `packaging` has no `RECORD`, so plain `pip install` of the lock fails. Use `--ignore-installed`. Do not pass `--prefix /usr/local`: Debian adds its own `local`, and the packages land outside `sys.path`.
- **Curated `/etc`.** The spike copied `ld.so.cache`, `fonts`, `libreoffice` and `alternatives` into the jail, plus a `passwd` and `group` with nobody only.
- **Limits that sufficed** for these small conversions: `nofile` 1,024, `nproc` 256, `fsize` 256 MiB. Larger documents still need the image smoke test.
- **First push** of the image took 11.7 minutes from a home connection. Preparation then took under a minute.

## Not covered

- The memory filter against `PROT_EXEC` (plan §16, item 11): `Seccomp` was 0. It stays a gate in phase 8.2.
- A 200 s cell, idle expiry, recycling at 40 minutes, file sync, the supervisor's receipts, and CPU billing. The SDK reported no active CPU time for the stopped session.
- The hardened LibreOffice profile and the macro fixture.
