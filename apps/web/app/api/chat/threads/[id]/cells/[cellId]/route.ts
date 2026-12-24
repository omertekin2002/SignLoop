import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { cellForOwner } from "@/lib/python-workspace/read";
import { isUuid } from "@/lib/utils";

/** One Python cell's code, full output and table previews, for its chat's owner. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; cellId: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { id, cellId } = await params;
  const cell =
    isUuid(id) && isUuid(cellId)
      ? await cellForOwner({ userId: authed.userId, threadId: id }, cellId)
      : null;
  const headers = { "Cache-Control": "private, no-store" };
  return cell
    ? NextResponse.json({ data: cell }, { headers })
    : NextResponse.json({ error: "This code is no longer available." }, { status: 404, headers });
}
