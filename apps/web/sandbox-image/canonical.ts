import { createHash } from "node:crypto";

/** JSON with sorted keys and no spaces, the form jail/attest.py hashes too. Keys are ASCII and
 * numbers are integers, so the two languages write the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** The manifest's own hash, over everything but itself. It cannot cover the image's digest: the
 * image contains the manifest. release.json binds the two. */
export function manifestDigest(manifest: Record<string, unknown>): string {
  const { manifestSha256: _self, ...rest } = manifest;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}
