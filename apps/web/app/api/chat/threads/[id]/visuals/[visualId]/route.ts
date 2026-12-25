import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { isUuid } from "@/lib/utils";
import { getVisualForUser } from "@/lib/visuals/store";

/**
 * A visual's page, as JSON: text for the app to put into its sealed frame (lib/visuals/frame.ts). It is
 * never served as a page, because at this address a script in it would be SignLoop's own.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; visualId: string }> },
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { id, visualId } = await params;
  const visual = isUuid(id) && isUuid(visualId) ? await getVisualForUser(authed.userId, id, visualId) : null;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  return visual
    ? NextResponse.json({ data: visual }, { headers })
    : NextResponse.json({ error: "This visual is no longer available." }, { status: 404, headers });
}
