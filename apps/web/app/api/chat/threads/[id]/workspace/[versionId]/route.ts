import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { fileForOwner, readWorkspaceFile } from "@/lib/python-workspace/files";
import { sanitizeFile } from "@/lib/python-workspace/sanitize";
import { isUuid } from "@/lib/utils";

/**
 * A chart of a chat's workspace, or the table behind one, for the chat's owner. Nothing else of the
 * workspace leaves through here: files reach their owner only once they are shared. A chart is shown
 * inline, and only if it passed its check when it was saved. A table is a download, checked like any
 * file a program wrote. The whole object is read and compared with its digest before the first byte.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "private, no-store" } });
  const { id, versionId } = await params;
  if (!isUuid(id) || !isUuid(versionId)) return missing();
  const file = await fileForOwner({ userId: authed.userId, threadId: id }, versionId);
  if (!file || file.origin !== "display") return missing();
  const isTable = file.mediaType === "text/csv";
  if (!isTable && !file.displayOk) return missing();
  const data = await readWorkspaceFile(file.id);
  if (!data) return missing();
  if (isTable) {
    const checked = await sanitizeFile("table.csv", data);
    if (!checked.ok)
      return NextResponse.json(
        { error: "This table has cells that a spreadsheet would run as formulas, so it cannot be downloaded." },
        { status: 422, headers: { "Cache-Control": "private, no-store" } },
      );
  }
  return new Response(new Uint8Array(data), {
    headers: {
      "Content-Type": isTable ? "text/csv; charset=utf-8" : file.mediaType,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": isTable ? 'attachment; filename="table.csv"' : "inline",
      // A version never changes.
      "Cache-Control": isTable ? "private, no-store" : "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
