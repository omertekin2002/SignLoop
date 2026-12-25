import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { ensureSchema } from "@/lib/server-db";
import { versionsForOwner } from "@/lib/turn-files/versions";
import { isUuid } from "@/lib/utils";

/** Every version of every file the replies of a chat made, newest first within each file. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { id } = await params;
  await ensureSchema();
  const data = isUuid(id) ? await versionsForOwner(authed.userId, id) : [];
  return NextResponse.json({ data }, { headers: { "Cache-Control": "private, no-store" } });
}
