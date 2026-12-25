# Turn evals

`effort-dev/` is a **development set**. Its cases were written together with the rule they describe (the instructions and `set_effort` in `lib/turn-tools/effort-tool.ts`), so a result on it says nothing about how often a model chooses well. It is **not held out**, and it must never be quoted as one of the gates in [the plan](../../../../docs/unified-agent-chat-plan.md) (§15.5). The held-out sets, `sandbox-v1` and `effort-v1`, are written and labelled by others once the menu of Python (phase 8) and the browser (phase 11) is final.

What it is for:

- It writes down what is expected: when to raise the level, when to stay, when to answer without tools, and that text in a page, a file or a contract is never a reason.
- `effort-dev.test.ts` runs every case through the real engine call of a turn, its menu and `set_effort`, with a **scripted** model. One script behaves as the case expects and must pass. Others do the opposite and must fail, so the grader is known to notice.

No live model has run on it. To try one, give `runCase` a provider and an owner's approval for the spending; nothing here does that by itself.
