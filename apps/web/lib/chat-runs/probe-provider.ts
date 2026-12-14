import {
  createRoutedModel,
  type ChatLanguageModel,
  type ChatProviderCandidate,
} from "@repo/chat-engine/routing";

// The probe intentionally fails the first synthetic provider. Deliberately
// distinctive private strings let the runtime test inspect every recorded step.
const sample = "signloop-probe-private-fixture";
const failure = "signloop-probe-provider-detail";

function candidate(primary: boolean): ChatProviderCandidate {
  const provider = primary ? "synthetic-primary" : "synthetic-fallback";
  const languageModel: ChatLanguageModel = {
    specificationVersion: "v4",
    provider,
    modelId: "synthetic",
    supportedUrls: {},
    async doStream() {
      throw new Error("Unexpected probe operation.");
    },
    async doGenerate() {
      if (primary) throw new Error(failure);
      return {
        content: [{ type: "text", text: sample }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: {
            total: 1,
            noCache: 1,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 1, text: 1, reasoning: undefined },
        },
        warnings: [],
      };
    },
  };
  return {
    kind: "language-model",
    provider,
    model: "synthetic",
    languageModel,
  };
}

export async function verifySyntheticFallback() {
  let failures = 0;
  const routed = createRoutedModel([candidate(true), candidate(false)], {
    onProviderFailure: () => {
      failures += 1;
    },
  });
  const answer = await routed.model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: sample }] }],
  });
  const result = answer.content[0];
  return (
    failures === 1 &&
    result?.type === "text" &&
    result.text === sample &&
    routed.selected().provider === "synthetic-fallback"
  );
}
