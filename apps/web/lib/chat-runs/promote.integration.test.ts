import { database, db, setupTaskDatabase, taskOwner } from "./test-database";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  deleteChatThreadForUser,
  getAccountExportForUser,
  getChatThreadByIdForUser,
  getInferenceQuota,
  getRecentChatMessagesForThreadForUser,
} from "@/lib/server-db";
import {
  promoteTemporaryThreadForUser as save,
  validatePromotedTranscript,
} from "./promote";
import { REPLAYED_READ_NOTICE } from "./escalation";
import { task } from "./test-worker";
import { getActions, readSources } from "./artifacts";

const question = "Where is the meeting?";
const answer = "In the blue room [7].";
const marker = "The room seats a dozen guests.";
function conversation(userId: string) {
  const checked = validatePromotedTranscript({
    promotionId: randomUUID(),
    messages: [
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: question },
      {
        role: "assistant",
        content: answer,
        agentMessages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolName: "read_url",
                toolCallId: "public-read",
                input: { url: "https://example.org/rooms" },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolName: "read_url",
                toolCallId: "public-read",
                output: { type: "json", value: { number: 7, content: marker } },
              },
            ],
          },
        ],
      },
    ],
  });
  if (!checked.ok) throw Error(checked.error);
  return { ...checked, userId };
}

database("Temporary chat promotion", () => {
  setupTaskDatabase();

  it("saves an ordered owner-only transcript once across concurrent requests, without a charge or task", async () => {
    const { userId } = await taskOwner();
    const other = await taskOwner();
    const input = conversation(userId);
    const threadId = input.promotionId;
    const saved = await Promise.all([save(input), save(input)]);
    for (const thread of saved)
      expect(thread).toMatchObject({
        id: threadId,
        title: "First question",
        userId,
        messageCount: 4,
      });
    await expect(
      save({ ...input, userId: other.userId }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      save({ ...input, messages: input.messages.slice(2) }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      save({ ...input, promotionId: other.threadId, userId: other.userId }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await getChatThreadByIdForUser(other.userId, threadId)).toBeNull();
    const detail = await getChatThreadByIdForUser(userId, threadId);
    expect(
      detail?.messages.map(({ position, role, content }) => [
        position,
        role,
        content,
      ]),
    ).toEqual([
      [1, "user", "First question"],
      [2, "assistant", "First answer"],
      [3, "user", question],
      [4, "assistant", answer],
    ]);
    expect(JSON.stringify(detail)).not.toMatch(
      /temporaryReads|promotionDigest|public-read|a dozen guests/,
    );
    expect(
      (
        await db().query("SELECT id FROM chat_runs WHERE thread_id=$1", [
          threadId,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await getInferenceQuota(userId)).account.used).toBe(0);
    const archive = await getAccountExportForUser(userId);
    expect(archive.chatMessages.map((m) => m.content)).toContain(answer);
    expect(JSON.stringify(archive)).not.toMatch(
      /temporaryReads|promotionDigest|public-read|a dozen guests/,
    );
    expect(
      await deleteChatThreadForUser({ userId: other.userId, threadId }),
    ).toBe(false);
    expect(await deleteChatThreadForUser({ userId, threadId })).toBe(true);
    expect(
      (
        await db().query("SELECT id FROM chat_messages WHERE thread_id=$1", [
          threadId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("rolls back the new thread when message storage fails or the owner cancels", async () => {
    const { userId } = await taskOwner();
    const input = conversation(userId);
    await expect(
      save({ ...input, signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    input.messages[1]!.content = "invalid\0jsonb";
    await expect(save(input)).rejects.toThrow();
    expect(
      await getChatThreadByIdForUser(userId, input.promotionId),
    ).toBeNull();
  });

  it("supplies previous reads as untrusted context only when the owner submits the follow-up", async () => {
    const { userId } = await taskOwner();
    const { id: threadId } = await save(conversation(userId));
    const previous = await getRecentChatMessagesForThreadForUser(
      userId,
      threadId,
      12,
    );
    expect(previous?.at(-1)?.content).not.toContain("[7]");
    expect(previous?.at(-1)?.agentMessages).toBeUndefined();
    expect(previous?.at(-1)?.webSources?.length ?? 0).toBe(0);
    const t = await task(
      "Repeat the meeting room name from our conversation.",
      () => "The blue room.",
      { owner: { userId, threadId } },
    );
    await t.drain();
    expect(t.prompts[0]).toContain(REPLAYED_READ_NOTICE);
    expect(t.prompts[0]).toContain(marker);
    expect(t.prompts[0]).not.toMatch(/\[7\]|public-read/);
    expect(await getActions(t)).toEqual([]);
    expect(await readSources(t)).toEqual([]);
    expect((await t.snapshot())?.status).toBe("completed");
    expect((await getInferenceQuota(userId)).account.used).toBe(1);
    expect(
      (await getChatThreadByIdForUser(userId, threadId))?.messages,
    ).toHaveLength(6);
    const next = await getRecentChatMessagesForThreadForUser(
      userId,
      threadId,
      12,
    );
    expect(next?.[2]?.content).toBe(question);
    expect(JSON.stringify(next)).not.toContain(marker);
    expect(next?.some((m) => m.temporaryReads)).toBe(false);
  });
});
