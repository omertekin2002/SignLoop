import { attestationProblems, SANDBOX_IMAGE, type ExpectedAttestation } from "./manifest";
import type { Attestation } from "./guest-protocol";
import { fakeEnabled } from "./switches";

// Which machine image the workspace runs, and how the host knows that a machine is one.

export type WorkspaceImage = {
  /** `<repository>@sha256:<digest>`. */
  ref: string;
  /** Digests a live machine may still run: this one, and the last until its machines are gone. */
  known: readonly string[];
  manifestSha256: string;
  /** What the machine must say about itself, field by field. */
  attestation: ExpectedAttestation;
  python: string;
  /** What the model is told is installed. */
  packages: readonly string[];
};

const FAKE_REF = "registry.invalid/signloop-python@sha256:" + "f".repeat(64);
export const FAKE_IMAGE: WorkspaceImage = {
  ref: FAKE_REF,
  known: [FAKE_REF],
  manifestSha256: "a".repeat(64),
  attestation: { ...SANDBOX_IMAGE.attestation, manifestSha256: "a".repeat(64) },
  python: "3.14",
  packages: ["pandas", "numpy", "matplotlib", "openpyxl", "python-docx", "python-pptx", "pypdf", "Pillow"],
};

export const workspaceImage = (): WorkspaceImage =>
  fakeEnabled() ? FAKE_IMAGE : SANDBOX_IMAGE;

/** The fields in which this machine is not one of the image. Only their names may be logged. */
export const imageProblems = (image: WorkspaceImage, given: Attestation) =>
  attestationProblems(image.attestation, given);
