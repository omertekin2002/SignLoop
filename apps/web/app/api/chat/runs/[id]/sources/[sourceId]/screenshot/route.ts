import { ownedTask, privateHeaders, taskJson } from "@/lib/chat-runs/http";
import {
  getChatRunScreenshotForUser,
  isVerifiedChatRunScreenshot,
} from "@/lib/server-db";
import { isUuid } from "@/lib/utils";

type ScreenshotParams = {
  params: Promise<{ id: string; sourceId: string }>;
};

const missingScreenshot = () =>
  taskJson({ error: "Screenshot not found." }, 404);

/** Serve a browser capture's screenshot to the task owner as a private, non-cacheable download. */
export async function GET(_request: Request, context: ScreenshotParams) {
  return ownedTask(context, async (userId, id) => {
    const { sourceId } = await context.params;
    if (!isUuid(sourceId)) return missingScreenshot();
    const source = sourceId.toLowerCase();
    const shot = await getChatRunScreenshotForUser(userId, id, source);
    // Recheck the bytes against their stored digest and bounds on every read.
    if (!shot || !isVerifiedChatRunScreenshot(shot.data, shot.digest))
      return missingScreenshot();
    return new Response(new Uint8Array(shot.data), {
      headers: {
        ...privateHeaders,
        "Content-Type": "image/png",
        "Content-Disposition": `attachment; filename="screenshot-${source}.png"`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
