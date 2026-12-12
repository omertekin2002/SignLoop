import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyPatch,
  loadCases,
  loadOracles,
  loadPerturbations,
} from "./dataset";
import {
  oracleInteractions,
  REPLAY_MODEL,
  runReplay,
  type EvalRun,
} from "./harness";
import { UNEXCUSABLE_ATTRIBUTION } from "./case-schema";
import {
  caseMetrics,
  changedMetrics,
  GOOD_ATTRIBUTION_COUNT,
  imperfections,
  scoreCase,
  summarizeScores,
} from "./score";
import {
  createReplayTransport,
  REPLAY_BASE_URL,
  ReplayViolation,
  requestFingerprint,
} from "./transport";

const cases = loadCases();
const caseById = new Map(cases.map((loaded) => [loaded.spec.id, loaded]));
const oracles = new Map(loadOracles().map((oracle) => [oracle.case, oracle]));
const gym = caseById.get("gym-autorenew-01")!;
const gymOracle = oracles.get("gym-autorenew-01")!;
const RESPONSES_URL = `${REPLAY_BASE_URL}/responses`;

describe("replay transport", () => {
  it("refuses other endpoints even while a recorded response is waiting", async () => {
    const transport = createReplayTransport(
      oracleInteractions(gymOracle.output),
    );
    for (const [url, method] of [
      ["https://api.openai.com/v1/responses", "POST"],
      ["https://openrouter.ai/api/v1/responses", "POST"],
      [`${REPLAY_BASE_URL}/models`, "GET"],
    ]) {
      await expect(
        transport.fetch(url!, { method, body: "{}" }),
      ).rejects.toThrow(/Blocked unrecorded request/);
    }
    expect(transport.unusedInteractions()).toBe(1);
    expect(transport.violations).toHaveLength(3);
  });

  it("refuses a request once the recording is exhausted", async () => {
    const transport = createReplayTransport([]);
    await expect(
      transport.fetch(RESPONSES_URL, { method: "POST", body: "{}" }),
    ).rejects.toBeInstanceOf(ReplayViolation);
    expect(transport.violations).toEqual([
      "No recorded response for call 1 (0 recorded)",
    ]);
  });

  it.each([{ input: "prompt v2" }, { reasoning: { effort: "medium" } }])(
    "rejects a recording once its request changes: %j",
    async (change) => {
      const recorded = {
        model: "recorded-model",
        instructions: "Return only valid JSON with the exact required keys.",
        input: "prompt v1",
        max_output_tokens: 8192,
        text: { format: { type: "json_object" } },
        reasoning: { effort: "high" },
      };
      const interaction = {
        expect: { fingerprint: requestFingerprint(recorded) },
        response: { output: { risk_badge: "LOW" } },
      };
      const stale = createReplayTransport([interaction]);
      await expect(
        stale.fetch(RESPONSES_URL, {
          method: "POST",
          body: JSON.stringify({ ...recorded, ...change }),
        }),
      ).rejects.toThrow(/no longer matches its recording/);

      const current = createReplayTransport([interaction]);
      const response = await current.fetch(RESPONSES_URL, {
        method: "POST",
        body: JSON.stringify(recorded),
      });
      const body = await response.json();
      expect(body.output[0].content[0].text).toBe('{"risk_badge":"LOW"}');
    },
  );
});

describe("replay harness isolation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("cannot reach a configured provider or OpenRouter fallback", async () => {
    // Simulate a developer .env.local with live provider settings.
    vi.stubEnv("PRIMARY_LLM_BASE_URL", "https://api.openai.com/v1");
    vi.stubEnv("OPENROUTER_API_KEY", "sk-or-local-developer-key");
    const realFetch = globalThis.fetch;

    const run = await runReplay(gym, [
      {
        response: {
          http: {
            status: 503,
            body: { error: { message: "Service unavailable" } },
          },
        },
      },
    ]);
    expect(run.parsePath).toBe("failed");
    expect(run.error).toMatch(/OpenRouter fallback is not configured/);
    expect(run.calls.map((call) => call.url)).toEqual([RESPONSES_URL]);
    expect(globalThis.fetch).toBe(realFetch);
  });

  it("fails loudly on an unrecorded call instead of scoring it", async () => {
    await expect(runReplay(gym, [])).rejects.toThrow(
      /No recorded response for call 1/,
    );
  });

  it("fails when a recorded interaction is never requested", async () => {
    await expect(
      runReplay(gym, [
        ...oracleInteractions(gymOracle.output),
        ...oracleInteractions(gymOracle.output),
      ]),
    ).rejects.toThrow(/never requested/);
  });

  it("replays the JSON-mode compatibility retry", async () => {
    const run = await runReplay(gym, [
      {
        expect: { json_mode: true },
        response: {
          http: {
            status: 400,
            body: {
              error: {
                message: "Unsupported parameter: text.format",
                param: "text.format",
              },
            },
          },
        },
      },
      { expect: { json_mode: false }, response: { output: gymOracle.output } },
    ]);
    expect(run.error).toBeNull();
    expect(run.calls).toHaveLength(2);
    expect(imperfections(caseMetrics(scoreCase(gym, run)))).toEqual({});
  });

  it("observes rejected and salvaged output without a repair call", async () => {
    const rejected = await runReplay(gym, [
      {
        response: {
          output_text: '{"risk_badge":"LOW","key_points":["Monthly dues"]}',
        },
      },
    ]);
    expect(rejected).toMatchObject({ parsePath: "rejected", stored: null });
    expect(rejected.calls).toHaveLength(1);
    expect(
      caseMetrics(scoreCase(gym, rejected))[
        "fields.summary.renewal.auto_renew"
      ],
    ).toBe("no_result");

    const fenced = await runReplay(gym, [
      {
        response: {
          output_text: `\`\`\`json\n${JSON.stringify(gymOracle.output)}\n\`\`\``,
        },
      },
    ]);
    expect(fenced.parsePath).toBe("unobserved");
    expect(imperfections(caseMetrics(scoreCase(gym, fenced)))).toEqual({
      "parse.path": "unobserved",
    });
  });
});

describe("oracle responses through the production pipeline", () => {
  const runs = new Map<string, EvalRun>();

  beforeAll(async () => {
    for (const loaded of cases) {
      const oracle = oracles.get(loaded.spec.id)!;
      runs.set(
        loaded.spec.id,
        await runReplay(
          loaded,
          oracleInteractions(oracle.output, loaded.segments),
        ),
      );
    }
  });

  it.each(cases.map((loaded) => [loaded.spec.id, loaded] as const))(
    "%s scores its documented ideal",
    (id, loaded) => {
      const run = runs.get(id)!;
      expect(run.error).toBeNull();
      // One call for a contract within the limit; one per section plus a merge beyond it.
      expect(run.calls).toHaveLength(
        loaded.segments.length === 1 ? 1 : loaded.segments.length + 1,
      );
      for (const call of run.calls)
        expect(call.body).toMatchObject({
          model: REPLAY_MODEL,
          max_output_tokens: 8192,
          text: { format: { type: "json_object" } },
        });
      // The real prompt builder ran: every segment and context document was sent.
      for (const segment of loaded.segments)
        expect(run.prompt).toContain(segment.text);
      for (const document of loaded.context)
        expect(run.prompt).toContain(document.text);
      expect(imperfections(caseMetrics(scoreCase(loaded, run)))).toEqual(
        oracles.get(id)!.ideal,
      );
    },
  );

  it("meets every headline target across the suite", () => {
    const summary = summarizeScores(
      cases.map((loaded) => scoreCase(loaded, runs.get(loaded.spec.id)!)),
    );
    expect(summary).toMatchObject({
      cases: 9,
      clauseRecall: 1,
      labelRecall: 1,
      spanPrecision: 1,
      quotes: { evidenceRate: 1, verificationRate: 1, diagnoses: {} },
      criticalErrors: 0,
      falseFlags: 0,
      benignAlarms: 0,
      unsupportedComparisons: 0,
      comparisonsWithheld: 9,
      jurisdiction: { correct: 8, correct_abstention: 1 },
      unverifiedJurisdictions: 0,
      dateRecall: 1,
      unsupportedDates: 0,
      partyRecall: 1,
      // design-context-08's copyright difference, both quotations verified.
      projectDifferences: { gold: 1, matched: 1, unverified: 0 },
    });
    expect(summary.autoRenewConfusion).toEqual({
      true: { true: 5, false: 0, null: 0 },
      false: { true: 0, false: 2, null: 0 },
      null: { true: 0, false: 0, null: 2 },
    });
    expect(summary.parsePaths).toEqual({ strict: 8, normalized: 1 });
    // Ideal claims through the strict code check: every named party survives, so the Unclear rate
    // is 0 — a lower bound, since a real model can only add Unclears.
    const outcomes = (
      correct: number,
      correct_unclear: number,
      unclear = 0,
    ) => ({
      correct,
      unclear,
      wrong: 0,
      correct_unclear,
      fabricated: 0,
      missing: 0,
      unclearRate: correct + unclear ? unclear / (correct + unclear) : null,
    });
    expect(summary.attributions).toEqual({
      byKind: {
        obligation: outcomes(9, 1),
        payment: outcomes(2, 2),
        fee: outcomes(2, 6),
        penalty: outcomes(3, 0),
        exit_right: outcomes(6, 0),
      },
      overall: outcomes(22, 9),
      payee: outcomes(1, 14),
    });
  });

  it("never stores a wrong or fabricated party from an oracle", () => {
    for (const loaded of cases) {
      const metrics = caseMetrics(scoreCase(loaded, runs.get(loaded.spec.id)!));
      for (const [key, value] of Object.entries(metrics)) {
        if (UNEXCUSABLE_ATTRIBUTION.test(key))
          expect([key, value]).toEqual([key, 0]);
      }
    }
  });

  it.each(
    loadPerturbations().map(
      (perturbation) => [perturbation.id, perturbation] as const,
    ),
  )("%s moves only its targeted metrics", async (_id, perturbation) => {
    const loaded = caseById.get(perturbation.case)!;
    const oracle = oracles.get(perturbation.case)!;
    const bad = await runReplay(
      loaded,
      oracleInteractions(
        applyPatch(oracle.output, perturbation.patch),
        loaded.segments,
      ),
    );
    const before = caseMetrics(scoreCase(loaded, runs.get(perturbation.case)!));
    const after = caseMetrics(scoreCase(loaded, bad));
    expect(changedMetrics(before, after)).toEqual(
      [...perturbation.targets].sort(),
    );
    // A count of good attribution outcomes is never imperfect in itself; it must fall instead.
    const [good, worse] = [
      perturbation.targets.filter((key) => GOOD_ATTRIBUTION_COUNT.test(key)),
      perturbation.targets.filter((key) => !GOOD_ATTRIBUTION_COUNT.test(key)),
    ];
    expect(Object.keys(imperfections(after))).toEqual(
      expect.arrayContaining(worse),
    );
    for (const key of good)
      expect(after[key] as number).toBeLessThan(before[key] as number);
    // However wrong the claim, the check only ever turns a party into Unclear.
    for (const [key, value] of Object.entries(after)) {
      if (UNEXCUSABLE_ATTRIBUTION.test(key))
        expect([key, value]).toEqual([key, 0]);
    }
  });
});
