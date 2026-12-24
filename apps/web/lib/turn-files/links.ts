import type { ChatFileInfo } from "@/lib/chat-files-constants";
import { modelPath } from "@/lib/python-workspace/paths";

// Models write links to files as other products do: sandbox:/mnt/data/x.xlsx, or a path of the
// workspace. No browser can open one. A link to a file this reply shared leads to it; any other becomes
// its words.

/** Links outside code, whose address is one of the workspace or of a chat's files. */
const LINK =
  /(!?)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*<?((?:sandbox:|\/mnt\/data\/|\/work\/|(?:\.\/)?outputs\/|\/api\/chat\/threads\/[\da-f-]{36}\/files\/)[^)\n>]*?)>?(?:\s+"[^"\n]*")?\s*\)/gi;
const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g;

const FILE_ROUTE = /^\/api\/chat\/threads\/[\da-f-]{36}\/files\/([\da-f-]{36})$/i;

/** The path below /work that an address means, or null. */
function workspacePath(address: string): string | null {
  let path = address.replace(/^sandbox:/i, "").replace(/[?#].*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // It is taken as it is written.
  }
  return modelPath(path.replace(/^\/+(?:mnt\/data|work)\//, "").replace(/^\/+/, ""));
}

function eachLink(text: string, replace: (link: { image: boolean; label: string; address: string; whole: string }) => string) {
  return text
    .split(CODE)
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(LINK, (whole: string, bang: string, label: string, address: string) =>
            replace({ image: Boolean(bang), label, address: address.trim(), whole }),
          ),
    )
    .join("");
}

/** The workspace paths an answer links to. */
export function linkedPaths(text: string): string[] {
  const paths = new Set<string>();
  eachLink(text, ({ address, whole }) => {
    const path = FILE_ROUTE.test(address) ? null : workspacePath(address);
    if (path) paths.add(path);
    return whole;
  });
  return [...paths];
}

const base = (path: string) => path.split("/").at(-1)!.toLowerCase();

export function rewriteLinks(
  text: string,
  /** The reply's files with the workspace path of each, newest last. */
  shared: readonly { file: ChatFileInfo; path: string | null }[],
  /** Every file of the chat that may be linked. */
  known: ReadonlySet<string>,
): string {
  return eachLink(text, ({ label, address, whole }) => {
    const id = FILE_ROUTE.exec(address)?.[1]?.toLowerCase();
    if (id) return known.has(id) ? whole : `${label || "File"} (not shared)`;
    const path = workspacePath(address);
    const alike = path
      ? shared.filter((item) => (item.path !== null && base(item.path) === base(path)) || item.file.name.toLowerCase() === base(path))
      : [];
    const found = alike.filter((item) => item.path === path).at(-1) ?? alike.at(-1);
    const words = label.trim() || (path ? path.split("/").at(-1)! : "File");
    return found ? `[${words}](${found.file.url})` : `${words} (not shared)`;
  });
}
