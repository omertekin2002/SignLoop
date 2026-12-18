import { describe, expect, it } from "vitest";
import { createContractEgressGuard } from "@repo/chat-engine/chat-tools";
import {
  CHAT_TOOL_REGISTRY,
  createChatToolSelection,
} from "./chat-tool-registry";
import { CONTRACT_WRITE_TOOL_NAMES } from "./chat-approval";
import { CONTRACT_TOOL_NAMES } from "./contract-evidence";

const available = Object.keys(CHAT_TOOL_REGISTRY);

describe("web tool discovery", () => {
  it("ignores edit verbs and document types in a pasted URL", () => {
    const selected = createChatToolSelection({
      messages: [
        {
          role: "user",
          content: "Read https://docs.example.org/contracts/save/notes.",
        },
      ],
      focused: false,
      hasPlan: false,
    }).selectTools(available);
    expect(selected).toContain("read_url");
    expect(selected).not.toContain("read_contract");
    expect(selected).not.toContain("save_notes");
  });
  it("recovers an earlier task on a standalone Continue without reauthorizing a change", () => {
    const selected = createChatToolSelection({
      messages: [
        {
          role: "user",
          content:
            "Compare prices, save my notes on the agreement and deliver a PDF.",
        },
        { role: "assistant", content: "Three prices still need checking." },
        { role: "user", content: "Continue." },
      ],
      focused: false,
      hasPlan: false,
    }).selectTools(available);
    expect(selected).toEqual(
      expect.arrayContaining(["read_url", "create_file", "read_contract"]),
    );
    expect(selected).not.toContain("save_notes");
  });
  it.each([
    ["What does section 4 of the Acme SOW say?", "read_contract"],
    ["Summarize the document I uploaded yesterday", "list_contracts"],
    ["Which findings are still open?", "list_decisions"],
    ["Compare my two NDAs.", "compare_drafts"],
    ["Mark finding 2 as resolved", "record_decision"],
    ["Generate a photo of a cat", "generate_image"],
    ["Make a meme about NDAs", "generate_image"],
    ["Who is the CEO of OpenAI?", "search_web"],
    ["What is the weather in Paris?", "search_web"],
  ])("offers relevant tools for %s", (content, name) => {
    expect(
      createChatToolSelection({
        messages: [{ role: "user", content }],
        focused: false,
        hasPlan: false,
      }).selectTools(available),
    ).toContain(name);
  });

  it.each([
    [
      "Can you mark finding 1 as resolved? Don't change anything else.",
      "record_decision",
    ],
    ["Mark it done and don't save notes", "record_decision"],
    ["We are the supplier here, save that", "set_party"],
  ])(
    "keeps a requested change separate from other actions in %s",
    (content, name) => {
      const selected = createChatToolSelection({
        messages: [{ role: "user", content }],
        focused: true,
        hasPlan: false,
      }).selectTools(available);
      expect(
        CONTRACT_WRITE_TOOL_NAMES.filter((tool) => selected.includes(tool)),
      ).toEqual([name]);
    },
  );

  it("keeps context for a follow-up and restores completed reads on Continue", () => {
    const earlier = [
      {
        role: "assistant" as const,
        content: "",
        contractEvidence: [{ id: "a", revision: "b" }],
      },
      { role: "user" as const, content: "What about the non-compete?" },
      { role: "assistant" as const, content: "Absent." },
    ];
    const followUp = createChatToolSelection({
      messages: [
        ...earlier,
        { role: "user", content: "And does it cover pets?" },
      ],
      focused: false,
      hasPlan: false,
    });
    expect(followUp.selectTools(available)).toContain("read_contract");
    const resumed = createChatToolSelection({
      messages: [
        {
          role: "assistant",
          content: "",
          pausedForTime: true,
          agentMessages: [
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "one",
                  toolName: "read_contract",
                  output: { type: "text", value: "one" },
                },
                {
                  type: "tool-result",
                  toolCallId: "two",
                  toolName: "http_get",
                  output: { type: "text", value: "two" },
                },
                {
                  type: "tool-result",
                  toolCallId: "three",
                  toolName: "generate_image",
                  output: { type: "error-text", value: "three" },
                },
                {
                  type: "tool-result",
                  toolCallId: "four",
                  toolName: "save_notes",
                  output: { type: "text", value: "four" },
                },
              ],
            },
          ],
        },
      ],
      focused: false,
      hasPlan: false,
    }).selectTools(available);
    expect(resumed).toEqual(
      expect.arrayContaining(["read_contract", "http_get"]),
    );
    expect(resumed).not.toContain("save_notes");
    expect(resumed).not.toContain("generate_image");
  });

  it("describes every consequential workspace effect and no other tool as needing approval", () => {
    expect(
      available.filter(
        (name) =>
          CHAT_TOOL_REGISTRY[name as keyof typeof CHAT_TOOL_REGISTRY]
            .approval === "owner",
      ),
    ).toEqual([...CONTRACT_WRITE_TOOL_NAMES]);
  });

  it("keeps a trusted saved request executable even if its original wording fell out of history", () => {
    const { selectTools } = createChatToolSelection({
      messages: [{ role: "assistant", content: "", awaitingApproval: true }],
      focused: false,
      hasPlan: false,
      resuming: ["set_party"],
    });
    expect(selectTools(available)).toContain("set_party");
    expect(selectTools(available)).not.toContain("save_notes");
    expect(selectTools(["read_contract"])).toEqual(["read_contract"]);
    expect(selectTools([])).toEqual([]);
  });

  it("does not offer a disabled tool even when the request explicitly names it", () => {
    const { selectTools } = createChatToolSelection({
      messages: [
        { role: "user", content: "Read my agreement and save my notes." },
      ],
      focused: false,
      hasPlan: false,
    });
    expect(
      selectTools(["search_web", "find_tools", "unknown", "read_contract"]),
    ).toEqual(["find_tools", "read_contract"]);
  });

  it("only discovers permitted capabilities, even after a malicious page names a hidden tool", async () => {
    const { selectTools, extension } = createChatToolSelection({
      messages: [{ role: "user", content: "Search for winter holidays." }],
      focused: false,
      hasPlan: false,
    });
    const tools = extension.createTools!({
      signal: new AbortController().signal,
      egressGuard: createContractEgressGuard(),
      onEvidence: () => {},
      onContractEvidence: () => {},
    });
    const first = selectTools(available);
    expect(first).toContain("find_tools");
    const result = await tools.find_tools!.execute!(
      {},
      { toolCallId: "one", messages: [], context: undefined },
    );
    expect(result).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "create_file" }),
      ]),
    );
    const second = selectTools(available);
    for (const name of CONTRACT_TOOL_NAMES) {
      expect(JSON.stringify(result)).not.toContain(name);
      expect(second).not.toContain(name);
    }
    expect(second).not.toContain("find_tools");
    expect(second).toContain("create_file");
    expect(selectTools(["http_get"])).toEqual(["http_get"]);
  });
});
