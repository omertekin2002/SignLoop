import { isDeepStrictEqual } from "node:util";
import manifest from "@/sandbox-image/manifest.json";
import release from "@/sandbox-image/release.json";
import type { Attestation } from "./guest-protocol";
import type { WorkspaceImage } from "./image";

// The workspace's image as `bun run sandbox:image` built and pushed it. image.ts decides whether it is
// used. manifest.test.ts checks that both JSON files agree with each other and with what they describe.

/** What every machine of one image must say about itself. `machine` is not in it: it depends on the
 * machine's memory. */
export type ExpectedAttestation = Omit<Attestation, "machine">;

export const SANDBOX_IMAGE: WorkspaceImage = {
  ref: release.image,
  known: [release.image, ...release.retiring],
  manifestSha256: manifest.manifestSha256,
  attestation: {
    ...manifest.attestation,
    v: 1,
    manifestSha256: manifest.manifestSha256,
  },
  python: manifest.python.split(".").slice(0, 2).join("."),
  packages: manifest.direct.map((name) => name.split("==")[0]!),
};

/** The service answers with the registry's full path in front of the reference it was given. */
export const isImage = (given: string | undefined, known: string) =>
  given === known || Boolean(given?.endsWith(`/${known}`));

/** The fields in which a machine differs from what its image must say. Empty is a pass. */
export function attestationProblems(
  expected: ExpectedAttestation,
  given: Attestation,
): string[] {
  return [
    ...(Object.keys(expected) as (keyof ExpectedAttestation)[]).filter(
      (key) => !isDeepStrictEqual(given[key], expected[key]),
    ),
    ...(given.machine.memoryMaxBytes > 0 ? [] : ["machine"]),
  ];
}
