import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/api-auth";
import { parseBoundedJsonRequest } from "@/lib/chat-policy";
import { RunError } from "@/lib/chat-runs/store";
import { FILES } from "@/lib/python-workspace/limits";
import { beginUpload, finishUpload, putPart, UploadError } from "@/lib/python-workspace/uploads";
import { isRecord, isUuid } from "@/lib/utils";

export const maxDuration = 120;
const noStore = { "Cache-Control": "private, no-store" };

type Context = { params: Promise<{ id: string }> };

async function answer(req: Request, { params }: Context, work: (owner: { userId: string; threadId: string }) => Promise<object>) {
  const authed = await requireUserId();
  if (authed instanceof NextResponse) return authed;
  const { id } = await params;
  if (!isUuid(id)) return NextResponse.json({ error: "Chat thread not found." }, { status: 404, headers: noStore });
  try {
    return NextResponse.json(await work({ userId: authed.userId, threadId: id }), { headers: noStore });
  } catch (error) {
    if (error instanceof UploadError)
      return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    if (error instanceof RunError)
      return NextResponse.json({ error: "Chat thread not found." }, { status: 404, headers: noStore });
    console.error("Workspace upload failed", { name: error instanceof Error ? error.name : "unknown" });
    return NextResponse.json({ error: "File upload failed. Please try again." }, { status: 503, headers: noStore });
  }
}

/** Opens an upload, or with `uploadId` finishes one. */
export const POST = (req: Request, context: Context) =>
  answer(req, context, async (owner) => {
    const body = await parseBoundedJsonRequest<unknown>(req, 4_096);
    const value = body.ok && isRecord(body.value) ? body.value : {};
    const { name, size, uploadId } = value;
    if (typeof name !== "string" || !name || name.length > 1_000 || typeof size !== "number")
      throw new UploadError("Invalid upload.");
    if (uploadId === undefined) return beginUpload(owner, name, size);
    if (typeof uploadId !== "string" || !isUuid(uploadId)) throw new UploadError("Invalid upload.");
    return { file: await finishUpload(owner, uploadId, { name, size }, req.signal) };
  });

/** One part: `?upload=<id>&part=<n>`, with its bytes as the body. */
export const PUT = (req: Request, context: Context) =>
  answer(req, context, async (owner) => {
    const query = new URL(req.url).searchParams;
    const upload = query.get("upload") ?? "";
    const part = query.get("part") ?? "";
    if (!isUuid(upload) || !/^\d{1,3}$/.test(part)) throw new UploadError("Invalid upload.");
    const pieces: Buffer[] = [];
    let size = 0;
    for await (const piece of (req.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
      size += piece.length;
      if (size > FILES.uploadPartBytes) throw new UploadError("This part of the file is too large.", 413);
      pieces.push(Buffer.from(piece));
    }
    await putPart(owner, upload, Number(part), Buffer.concat(pieces), req.signal);
    return { ok: true };
  });
