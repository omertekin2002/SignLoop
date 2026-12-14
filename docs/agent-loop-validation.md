# Persistent chat implementation and validation

This record follows the [implementation plan](agent-loop-implementation-plan.md). The baseline is `00cbf1a`. Tests use synthetic material. Counts record the runs at the end of each phase.

## Phase A

1. The [agent evaluation suite](../apps/web/evals/agent/README.md) now reopens the actual TXT and PDF downloads as their owner, rejects a second owner, recomputes 12-seat prices and checks every cited source. Eight scripts cover agreement changes, injection, quote repair, two price comparisons, a mixed read and write, ambiguity and short prose. The comparison took two user turns and five model calls on the short path. Three of the eight first reads hit the per-turn limit. The case that forbids unknowns had exactly one unmet requirement and reported it.
2. The web app selects tool definitions, instructions and implementations from the same menu. The [three-turn demonstration](../apps/web/lib/chat-tool-selection.test.ts) asks for a haiku, switches to agreements, then returns to a haiku. Each poem used one generation, one discovery schema instead of 15 tools and less than a quarter of the earlier tool-definition characters. All eight scripts retained their outcomes and model-call counts with selection enabled. A fabricated change after a search result produced no approval request or write. The gateway's opt-in hook stays unset.

These are deterministic SDK and HTTP replays. They establish which capabilities were offered and how the application evaluated the outputs. They do not measure live model quality or provider latency.

**Validation on 14 December 2026** passed with Bun 1.4.4 and Node 24.22.0. The root test run passed 3,711 web tests (including 64 agent evaluations), 281 engine tests and 183 gateway tests. The separate disposable PostgreSQL baseline passed all 139 database tests. There was no schema change in Phase A. The engine and gateway also passed directly, including all 16 unchanged gateway contract checks. Lint, type checks, the production build, OCR asset traces and all 38 public Chromium checks passed. The live provider smoke was disabled and the hosted signed-in suite lacked staging credentials.
