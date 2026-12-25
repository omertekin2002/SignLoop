import { extname } from "node:path";

// Paths inside /work. The same rules as chat_workspace_path_ok and chat_workspace_files_root in
// migration 045, applied before anything reaches the database or a machine.

const MAX_PATH_BYTES = 1_024;
const MAX_NAME_BYTES = 255;

export function isWorkspacePath(path: string): boolean {
  return (
    path.length > 0 &&
    Buffer.byteLength(path) <= MAX_PATH_BYTES &&
    !/\p{Surrogate}/u.test(path) &&
    path === path.normalize("NFC") &&
    // eslint-disable-next-line no-control-regex -- Control characters are what it refuses.
    !/[\u0000-\u001f\u007f\\]/.test(path) &&
    path
      .split("/")
      .every(
        (part) =>
          part !== "" &&
          part !== "." &&
          part !== ".." &&
          Buffer.byteLength(part) <= MAX_NAME_BYTES,
      )
  );
}

export type SandboxOrigin = "sandbox" | "display" | "log";
const RESERVED = new Set(["uploads", "contracts", "sources", "scratch", ".display", ".logs"]);

/** Where a file that code left in the workspace belongs, or null when it may not be kept. */
export function originOfWritten(path: string): SandboxOrigin | null {
  if (!isWorkspacePath(path)) return null;
  const root = path.split("/")[0]!;
  if (root === ".display" || root === ".logs")
    return path === root ? null : root === ".display" ? "display" : "log";
  return RESERVED.has(root.toLowerCase()) ? null : "sandbox";
}

/** Owner uploads stand under their id. The ending stays, because some readers go by it. */
export function uploadPath(id: string, name: string): string {
  const ending = extname(name).toLowerCase();
  return `uploads/${id}${/^\.[a-z0-9]{1,8}$/.test(ending) ? ending : ""}`;
}
export const contractPath = (id: string) => `contracts/${id}.txt`;

/** The path a model may have written, with the workspace's own prefix taken off. */
export function modelPath(value: string): string | null {
  const path = value.trim().replace(/^\/work\//, "").replace(/^\.\//, "").normalize("NFC");
  return isWorkspacePath(path) ? path : null;
}
