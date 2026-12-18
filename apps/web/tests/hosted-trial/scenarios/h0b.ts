/**
 * H0b, Phase A on a preview (WP6 §5; profile `s`): a saved short chat gets one reply with no tool
 * part, and "List my contracts and their status." saves a `list_contracts` call. Both are judged
 * from the saved message parts, so the model's wording does not matter. Not a RunRecord: the
 * result goes to samples/h0b.jsonl.
 */
import { PHASE_A_PROMPTS } from "@/evals/hosted/specs";
import { toolNames, turnReply } from "../http";
import type { Options, TrialContext } from "../context";
import { submitTurn } from "../task";

export async function run(ctx: TrialContext, _options: Options) {
  const client = ctx.client("s", "A");
  const chat = `SLTRIAL-CHAT-${ctx.plan.canaries.CHAT}`;
  const results = [];
  for (const [name, text, expectTool] of [
    ["haiku", PHASE_A_PROMPTS.haiku(chat), null],
    ["contracts", PHASE_A_PROMPTS.contracts, "list_contracts"],
  ] as const) {
    const sent = await submitTurn(client, { text, task: "short" });
    const thread = await client.thread(sent.threadId);
    // Only the user message carries the turn's ID; its reply is the next message (`turnReply`).
    const turn = turnReply(thread.body?.data?.messages ?? [], sent.turnId);
    const tools = turn.reply ? toolNames(turn.reply.toolActivity) : [];
    const pass =
      sent.status === 200 &&
      sent.run === null &&
      turn.replies === 1 &&
      (expectTool === null ? tools.length === 0 : tools.includes(expectTool));
    results.push({ name, status: sent.status, replies: turn.replies, tools, pass });
    ctx.log("h0b", { name, pass, status: sent.status, replies: turn.replies, tools: tools.length });
  }
  ctx.saveSamples("h0b", results.map((r) => ({ at: new Date().toISOString(), ...r })));
  for (const result of results) ctx.say(`H0b ${result.name}: ${result.pass ? "pass" : "FAIL"} (${result.replies} reply, tools: ${result.tools.join(", ") || "none"})`);
  if (results.some((r) => !r.pass)) process.exitCode = 2;
}
