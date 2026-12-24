import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { previewOf, previewPage } from "@/lib/turn-files/previews";
import { inPieces } from "@/lib/turn-files/stream";
import { isUuid } from "@/lib/utils";

/** Drawing a PDF starts a machine first. */
export const maxDuration = 150;

const PRIVATE = { "Cache-Control": "private, no-store" };

/**
 * What the owner of a chat sees of one file without downloading it: its tables, words or pages as JSON,
 * or with `?page=` one picture. The server made all of it, so nothing of the file itself runs or loads.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; fileId: string }> }) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { id, fileId } = await params;
  const page = new URL(req.url).searchParams.get("page");
  const gone = () => NextResponse.json({ error: "This file is no longer available." }, { status: 404, headers: PRIVATE });
  if (!isUuid(id) || !isUuid(fileId) || (page !== null && !/^\d{1,3}$/.test(page))) return gone();
  const owner = { userId: authed.userId, threadId: id.toLowerCase() };
  if (page === null) {
    const preview = await previewOf(owner, fileId, req.signal);
    return preview ? NextResponse.json({ data: preview }, { headers: PRIVATE }) : gone();
  }
  const picture = await previewPage(owner, fileId, Number(page), req.signal);
  if (!picture) return gone();
  return new Response(inPieces(picture.data), {
    headers: {
      ...PRIVATE,
      "Content-Type": picture.mediaType,
      "Content-Disposition": "inline",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
