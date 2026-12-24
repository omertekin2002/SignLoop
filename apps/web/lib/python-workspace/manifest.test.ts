import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalJson, manifestDigest } from "@/sandbox-image/canonical";
import limits from "@/sandbox-image/limits.json";
import manifest from "@/sandbox-image/manifest.json";
import release from "@/sandbox-image/release.json";
import {
  attestationSchema,
  GUEST_LIMITS,
  initLineSchema,
  receiptDigest,
  receiptSchema,
  stageRequestSchema,
  type Attestation,
} from "./guest-protocol";
import { attestationProblems, isImage, SANDBOX_IMAGE } from "./manifest";
import { FILES, WORKSPACE, CELLS } from "./limits";
import { PROGRAMS, pythonNote } from "./note";
import { isWorkspacePath } from "./paths";

const FOLDER = fileURLToPath(new URL("../../sandbox-image", import.meta.url));
const read = (name: string) => readFileSync(path.join(FOLDER, name));
const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
const lines = (name: string) =>
  read(name)
    .toString()
    .split("\n")
    .filter((line) => line && !line.startsWith("#"));

describe("the workspace image's manifest", () => {
  it("hashes to its own digest, which does not cover the image's", () => {
    expect(manifestDigest(manifest)).toBe(manifest.manifestSha256);
    expect(manifestDigest({ ...manifest, manifestSha256: "x" })).toBe(
      manifest.manifestSha256,
    );
    expect(manifestDigest({ ...manifest, python: "3.14.5" })).not.toBe(
      manifest.manifestSha256,
    );
    expect(JSON.stringify(manifest)).not.toContain(release.image.split("@")[1]);
  });

  it("writes the canonical form Python writes", () => {
    // json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    expect(canonicalJson({ b: [1, { d: null, c: "ğ\n" }], a: true })).toBe(
      '{"a":true,"b":[1,{"c":"ğ\\n","d":null}]}',
    );
  });

  it("belongs to the release the server starts", () => {
    expect(release.image).toMatch(/^signloop-python@sha256:[0-9a-f]{64}$/);
    expect(release.manifestSha256).toBe(manifest.manifestSha256);
    expect(SANDBOX_IMAGE.ref).toBe(release.image);
    expect(SANDBOX_IMAGE.known).toContain(release.image);
    expect(new Set(SANDBOX_IMAGE.known).size).toBe(SANDBOX_IMAGE.known.length);
  });

  it("describes the files here: change one, and the image must be built again", () => {
    const present = [
      "Dockerfile",
      ...readdirSync(FOLDER).filter((name) =>
        /\.(in|lock|txt|conf|xcd)$|^limits\.json$|^matplotlibrc$/.test(name),
      ),
      ...readdirSync(path.join(FOLDER, "jail"))
        .filter((name) => name !== "__pycache__")
        .map((name) => `jail/${name}`),
    ].sort();
    expect(Object.keys(manifest.inputs)).toEqual(present);
    for (const [name, digest] of Object.entries(manifest.inputs))
      expect(sha256(read(name)), name).toBe(digest);
    expect(manifest.limits).toEqual(limits);
  });

  it("lists exactly the locked packages, the direct ones among them", () => {
    const locked = lines("requirements.lock").flatMap(
      (line) => /^([a-z0-9.-]+==[^ ]+) \\$/.exec(line)?.[1] ?? [],
    );
    expect(locked).toHaveLength(131);
    expect(manifest.distributions).toEqual(
      [...locked, "en-core-web-sm==3.8.0"].sort(),
    );
    expect(manifest.direct).toHaveLength(52);
    for (const name of manifest.direct)
      expect(manifest.distributions).toContain(name);
    expect(Object.values(manifest.programs)).not.toContain("missing");
  });

  it("pins every download", () => {
    const requirements = read("requirements.lock").toString();
    for (const block of requirements.split(/\n(?=[a-z])/))
      expect(block, block.slice(0, 60)).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    for (const line of lines("apt.lock"))
      expect(line).toMatch(/^[a-z0-9.+-]+=\S+$/);
    for (const line of lines("data.lock"))
      expect(line).toMatch(/^[0-9a-f]{64} \S+ https:\/\/\S+$/);
    const dockerfile = read("Dockerfile").toString();
    const stages = [...dockerfile.matchAll(/^FROM (?:\S+ AS )(\S+)$/gm)].map(
      ([, name]) => name,
    );
    for (const [, from] of dockerfile.matchAll(/^FROM (\S+)/gm))
      expect(
        from === "scratch" ||
          stages.includes(from) ||
          /@sha256:[0-9a-f]{64}$/.test(from!),
        from,
      ).toBe(true);
  });

  it("tells the model what is installed, and names no program the jail does not have", () => {
    const note = pythonNote(SANDBOX_IMAGE, true);
    expect(SANDBOX_IMAGE.python).toBe("3.14");
    expect(SANDBOX_IMAGE.packages).toHaveLength(52);
    for (const name of [...SANDBOX_IMAGE.packages, ...PROGRAMS])
      expect(note).toContain(name);
    const allowed = lines("allowed-executables.txt");
    for (const name of PROGRAMS) expect(allowed).toContain(`/usr/bin/${name}`);
    // They come with later phases.
    expect(note).not.toMatch(/share_files|download_to_workspace/);
  });
});

const problems = (given: Attestation) =>
  attestationProblems(SANDBOX_IMAGE.attestation, given);
const attested = (): Attestation =>
  attestationSchema.parse({
    ...SANDBOX_IMAGE.attestation,
    machine: { memoryMaxBytes: 3_955_064_832 },
  });

describe("attestation", () => {
  it("accepts a machine of this image", () => {
    expect(problems(attested())).toEqual([]);
    expect(initLineSchema.parse({ ok: true, attestation: attested() }).ok).toBe(
      true,
    );
  });

  it("names each field that differs", () => {
    const base = attested();
    expect(problems({ ...base, manifestSha256: "0".repeat(64) })).toEqual([
      "manifestSha256",
    ]);
    for (const probe of Object.keys(base.probes))
      expect(
        problems({
          ...base,
          probes: { ...base.probes, [probe]: "ALLOWED" },
        }),
        probe,
      ).toEqual(["probes"]);
    expect(
      problems({
        ...base,
        seccomp: 0,
        interfaces: ["eth0", "lo"],
        limits: { ...base.limits, pidsMax: 257 },
      }).sort(),
    ).toEqual(["interfaces", "limits", "seccomp"]);
  });

  it("expects every probe to have failed", () => {
    expect(Object.values(manifest.attestation.probes)).not.toContain("ALLOWED");
    expect(Object.keys(manifest.attestation.probes)).toHaveLength(8);
  });

  it("knows the image under the registry's full path, and no other", () => {
    const known = release.image;
    expect(isImage(known, known)).toBe(true);
    expect(isImage(`some-team/some-project/${known}`, known)).toBe(true);
    expect(isImage(`some-team/other-${known}`, known)).toBe(false);
    expect(isImage(known.replace(/.$/, "x"), known)).toBe(false);
    expect(isImage(undefined, known)).toBe(false);
  });
});

describe("the guest protocol", () => {
  it("has the supervisor's own limits", () => {
    for (const [key, value] of Object.entries(GUEST_LIMITS))
      if (key in limits)
        expect(limits[key as keyof typeof limits], key).toBe(value);
    // The server counts on the same sizes, and leaves the supervisor time to end a cell.
    expect(GUEST_LIMITS).toMatchObject({
      codeBytes: CELLS.codeBytes,
      maxWallMs: CELLS.maxSeconds * 1000,
      fileBytes: FILES.fileBytes,
      cellFiles: FILES.savedPerCell,
      stagedFiles: FILES.stagedPerCell,
    });
    expect(limits.interruptGraceMs).toBeLessThan(WORKSPACE.finishMs / 2);
    expect(limits.nproc).toBe(manifest.attestation.limits.pidsMax);
  });

  it("names scripts that exist", () => {
    for (const name of ["sl-init", "sl-cell", "sl-interrupt", "sl-stage"])
      expect(existsSync(path.join(FOLDER, "jail", name)), name).toBe(true);
  });

  it("takes the digest from the last line only", () => {
    const real = "a".repeat(64);
    const forged = `SL-RECEIPT ${"b".repeat(64)}`;
    expect(receiptDigest(`${forged}\nSL-RECEIPT ${real}\n`)).toBe(real);
    expect(receiptDigest(`SL-RECEIPT ${real}\n${"x"}`)).toBeNull();
    expect(receiptDigest(`output SL-RECEIPT ${real}\n`)).toBeNull();
    expect(receiptDigest("")).toBeNull();
  });

  it("has migration 045's rules for paths", () => {
    for (const good of [
      "a",
      "outputs/Türkçe ğ.xlsx",
      ".display/c1/1.png",
      "a/b/c",
    ])
      expect(isWorkspacePath(good), good).toBe(true);
    for (const bad of [
      "",
      "/a",
      "a/",
      "a//b",
      ".",
      "a/../b",
      "a\\b",
      "a\nb",
      "e\u0301",
      "x".repeat(256),
      "a/".repeat(600) + "a",
      "\ud800",
    ])
      expect(isWorkspacePath(bad), JSON.stringify(bad.slice(0, 20))).toBe(
        false,
      );
  });

  const receipt = () => ({
    v: 1,
    cellId: "c3",
    epoch: 2,
    observed: {
      startedAt: "2026-12-24T10:00:00.000Z",
      finishedAt: "2026-12-24T10:00:01.250Z",
      wallMs: 1250,
      cpuMs: 900,
      peakMemoryBytes: 1,
      outcome: "exited",
      kernelReplaced: false,
      files: [
        {
          path: "outputs/a.csv",
          size: 3,
          sha256: "a".repeat(64),
          outbox: `/sl/outbox/${"b".repeat(32)}`,
          change: "added",
        },
      ],
      removed: [],
      unsynced: [{ path: "outputs/link", size: 0, reason: "not_regular" }],
      unsyncedCount: 1,
    },
    reported: {
      status: "ok",
      stdout: "",
      stderr: "",
      value: null,
      error: null,
      displays: [{ kind: "image", path: ".display/c3/1.png" }],
    },
  });

  it("reads a receipt, and refuses paths that lead elsewhere", () => {
    expect(receiptSchema.safeParse(receipt()).success).toBe(true);
    for (const outbox of [
      "/sl/outbox/../ctl/lock",
      "/etc/shadow",
      "/sl/outbox/x",
    ]) {
      const bad = receipt();
      bad.observed.files[0]!.outbox = outbox;
      expect(receiptSchema.safeParse(bad).success, outbox).toBe(false);
    }
    const display = receipt();
    display.reported.displays[0]!.path = ".display/c3/../../x.png";
    expect(receiptSchema.safeParse(display).success).toBe(false);
  });

  it("stages only from the inbox", () => {
    const file = {
      path: "uploads/u1",
      staged: "/sl/inbox/f0",
      sha256: "a".repeat(64),
      readOnly: true,
    };
    expect(
      stageRequestSchema.safeParse({ files: [file], remove: [], resend: [] })
        .success,
    ).toBe(true);
    for (const staged of ["/sl/inbox/../ctl/x", "/etc/passwd", "/sl/inbox/.x"])
      expect(
        stageRequestSchema.safeParse({
          files: [{ ...file, staged }],
          remove: [],
          resend: [],
        }).success,
        staged,
      ).toBe(false);
  });
});
