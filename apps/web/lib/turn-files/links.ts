import { modelPath } from "@/lib/python-workspace/paths";

// Models write links to files as other products do: sandbox:/mnt/data/x.xlsx, or a path of the
// workspace. No browser can open one. A link names exactly one version: what stands at that path now, if
// its owner may have it. Any other becomes its words.

/** Links outside code, whose address is one of the workspace or of a chat's files. What stands between
 * the brackets is taken whole and read by `addressIn`: an expression that also looked for a title would
 * try every space anew. The limit keeps many unfinished links from each reading to the end. */
const LINK =
  /(!?)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*<?((?:sandbox:|\/mnt\/data\/|\/work\/|(?:\.\/)?outputs\/|\/api\/chat\/threads\/[\da-f-]{36}\/files\/)(?:[^)\n"]|"[^"\n]{0,300}"){0,4000})\)/gi;

/** The address without the bracket that may close it, and without a title. */
function addressIn(inside: string): string {
  let address = inside.trimEnd();
  if (address.endsWith('"')) {
    const start = address.lastIndexOf('"', address.length - 2);
    if (start > 0 && /\s/.test(address[start - 1]!)) address = address.slice(0, start).trimEnd();
  }
  return address.endsWith(">") ? address.slice(0, -1).trimEnd() : address;
}
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;

const FILE_ROUTE = /^\/api\/chat\/threads\/([\da-f-]{36})\/files\/([\da-f-]{36})$/i;

/** What a link names: a path of the workspace, or only a file's name, which says nothing of its folder. */
export type FileLink = { path: string; bare: boolean };

function linkOf(address: string): FileLink | null {
  let at = address.replace(/^sandbox:/i, "").replace(/[?#].*$/, "");
  try {
    at = decodeURIComponent(at);
  } catch {
    // It is taken as it is written.
  }
  // /work is the workspace itself. /mnt/data is another product's folder for every file.
  const own = /^\/work\//.test(at);
  const path = modelPath(at.replace(/^\/+(?:mnt\/data|work)\//, "").replace(/^\/+/, ""));
  return path ? { path, bare: !own && !path.includes("/") } : null;
}

function eachLink(text: string, replace: (link: { label: string; address: string; whole: string }) => string) {
  return text
    .split(CODE)
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(LINK, (whole: string, _bang: string, label: string, address: string) =>
            replace({ label, address: addressIn(address), whole }),
          ),
    )
    .join("");
}

/** The files an answer links to, each once. */
export function fileLinks(text: string): FileLink[] {
  const links = new Map<string, FileLink>();
  eachLink(text, ({ address, whole }) => {
    const link = FILE_ROUTE.test(address) ? null : linkOf(address);
    if (link) links.set(`${link.bare}:${link.path}`, link);
    return whole;
  });
  return [...links.values()];
}

const lower = (text: string) => text.normalize("NFKC").toLowerCase();
const nameOf = (path: string) => path.split("/").at(-1)!;

/**
 * The one version a link names, or null. `current` is what stands at each path of the
 * workspace now: a file that code has deleted, perhaps because it should not be seen, is not among them. `shared` is what this reply gave its owner, oldest
 * first; one the server wrote has no path.
 */
export function versionFor(
  { path, bare }: FileLink,
  current: readonly { id: string; path: string }[],
  shared: readonly { id: string; path: string | null; name: string; family: string }[],
): { id: string; path: string | null } | null {
  const at = (exact: string) => current.find((item) => item.path === exact) ?? null;
  if (!bare) return at(path);
  const name = lower(path);
  const paths = new Set([
    ...current.filter((item) => item.path.startsWith("outputs/") && lower(nameOf(item.path)) === name).map((item) => item.path),
    ...shared.flatMap((item) => (item.path !== null && (lower(nameOf(item.path)) === name || lower(item.name) === name) ? [item.path] : [])),
  ]);
  const written = shared.filter((item) => item.path === null && lower(item.name) === name);
  if (paths.size + new Set(written.map(({ family }) => family)).size !== 1) return null;
  return paths.size ? at([...paths][0]!) : written.at(-1)!;
}

/** Text that is not the answer's own, so that it stays text wherever it is put. */
export const plainWords = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    // An address becomes a link without any brackets.
    .replace(/\b[a-z][a-z\d+.-]*:\/\//gi, "")
    .replace(/\bwww\./gi, "")
    .replace(/@/g, " at ")
    .replace(/[\\`*_{}[\]()<>#+\-.!|~&$:]/g, "\\$&");

export function rewriteLinks(
  text: string,
  /** The address of the version a link names, or null. */
  addressOf: (link: FileLink) => string | null,
  threadId: string,
  /** Every file of the chat that may be linked. */
  known: ReadonlySet<string>,
): string {
  return eachLink(text, ({ label, address, whole }) => {
    const [, thread, id] = FILE_ROUTE.exec(address)?.map((part) => part.toLowerCase()) ?? [];
    if (id) return thread === threadId && known.has(id) ? whole : `${label.trim() || "File"} (not shared)`;
    const link = linkOf(address);
    const words = label.trim() || (link ? plainWords(nameOf(link.path)) : "File");
    const target = link && addressOf(link);
    return target ? `[${words}](${target})` : `${words} (not shared)`;
  });
}
