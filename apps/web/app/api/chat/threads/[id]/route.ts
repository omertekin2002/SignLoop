import { toPublicChatMessage } from "@/lib/chat-public-message";
import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import {
  deleteChatThreadForUser,
  getChatThreadByIdForUser,
  getChatThreadFocusForUser,
} from "@/lib/server-db";
import { taskAccess } from "@/lib/chat-runs/policy";
import { isUuid } from "@/lib/utils";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  try {
    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Thread not found" }, { status: 404 });
    }
    const before = Number(new URL(_req.url).searchParams.get("before") ?? 2147483647);
    if (!Number.isSafeInteger(before) || before < 1 || before > 2147483647) return NextResponse.json({ error: "Invalid history cursor" }, { status: 400 });
    const [thread, focus] = await Promise.all([
      getChatThreadByIdForUser(userId, id, before),
      getChatThreadFocusForUser(userId, id),
    ]);
    if (!thread) {
      return NextResponse.json({ error: "Thread not found" }, { status: 404 });
    }

    let savedFiles;
    if (!focus && taskAccess(userId)?.files) {
      const { savedVersions } = await import("@/lib/chat-runs/artifacts");
      savedFiles = (await savedVersions(userId, id))
        .filter((f) => f.latest)
        .map(({ id, name, revision, mediaType }) => ({ id, name, revision, mediaType }));
    }
    return NextResponse.json({
      data: {
        ...thread,
        ...(savedFiles ? { savedFiles } : {}),
        messages: thread.messages.map(toPublicChatMessage),
        // The contract the chat is about, by id; its title is null once the contract is deleted.
        focus: focus
          ? { contractId: focus.contractId, title: focus.contract?.title ?? null }
          : null,
      },
    }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("Failed to fetch chat thread:", error);
    return NextResponse.json({ error: "Failed to fetch chat thread" }, { status: 500 });
  }
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { userId } = authed;

  try {
    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json({ error: "Thread not found" }, { status: 404 });
    }
    const onlyIfEmpty = new URL(_req.url).searchParams.get("onlyIfEmpty") === "1";
    const deleted = await deleteChatThreadForUser({
      userId,
      threadId: id,
      ...(onlyIfEmpty ? { onlyIfEmpty: true } : {}),
    });
    if (!deleted) {
      return NextResponse.json({ error: "Thread not found" }, { status: 404 });
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Failed to delete chat thread:", error);
    return NextResponse.json({ error: "Failed to delete chat thread" }, { status: 500 });
  }
}
