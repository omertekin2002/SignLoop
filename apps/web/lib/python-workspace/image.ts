import { isDeepStrictEqual } from "node:util";
import type { Attestation } from "./guest-protocol";
import { fakeEnabled } from "./switches";

// Which machine image the workspace runs, and how the host knows that a machine is one. The real
// values come from the image's own manifest (manifest.ts, written with the image). Until it is there,
// REAL_IMAGE is null and Python is unavailable outside the fake.

export type WorkspaceImage = {
  /** `<repository>@sha256:<digest>`. */
  ref: string;
  /** Digests a live machine may still run: this one, and the last until its machines are gone. */
  known: readonly string[];
  manifestSha256: string;
  /** What the machine must say about itself, field by field. */
  attestation: Attestation;
  python: string;
  /** What the model is told is installed. */
  packages: readonly string[];
};

const REAL_IMAGE: WorkspaceImage | null = null;

const FAKE_REF = "registry.invalid/signloop-python@sha256:" + "f".repeat(64);
export const FAKE_IMAGE: WorkspaceImage = {
  ref: FAKE_REF,
  known: [FAKE_REF],
  manifestSha256: "a".repeat(64),
  attestation: { manifestSha256: "a".repeat(64), fake: true },
  python: "3.14",
  packages: ["pandas", "numpy", "matplotlib", "openpyxl", "python-docx", "python-pptx", "pypdf", "Pillow"],
};

export const workspaceImage = (): WorkspaceImage | null =>
  fakeEnabled() ? FAKE_IMAGE : REAL_IMAGE;

/** Every expected field must be there with its value. More fields than expected are not a mismatch. */
export const attestationHolds = (image: WorkspaceImage, given: Attestation) =>
  Object.entries(image.attestation).every(([key, value]) =>
    isDeepStrictEqual(given[key], value),
  );
