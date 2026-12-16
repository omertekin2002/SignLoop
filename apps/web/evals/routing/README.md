# Routing evaluation

`suggestedBudget` in [`lib/chat-runs/routing-rule.ts`](../../lib/chat-runs/routing-rule.ts) is the local rule that turns a saved-chat message sent with `task: "auto"` into a 30- or 60-minute background task, or leaves it a quick reply. It picks that route only while `CHAT_TASK_AUTO=1`. Whatever `CHAT_TASK_AUTO` is set to, it already decides, for every owner with task access, when a temporary chat's draft shows the "Copy to saved chat" offer (`TemporaryTaskOffer` in `components/chat-task-choice.tsx`), so its misses and false tasks below affect that offer today. The implementation plan (step 6) allows automatic selection only "after measuring missed tasks and short-chat latency". This folder holds the missed-task measurement; the latency measurement is [below](#short-chat-latency).

`CHAT_TASK_AUTO` stays `0` (`.env.local.example`, checked by `held-out.test.ts`). Turning it on in production is an owner action, and only after the gate below passes and the owner approves the result.

## Files

| Path | Contents |
| --- | --- |
| `tuning.ts` | The prompts the rule was tuned against. `lib/chat-runs/client.test.ts` checks the rule on each. They are not a measurement. |
| `held-out-v1.json` | Held-out set v1: the rubric, who wrote and labelled it, what was dropped, and 327 prompts (`id`, `text`, `label`, `budget`, `category`). |
| `held-out.test.ts` | Checks the set and the rule against pinned SHA-256s (of their text with LF line endings, so a CRLF checkout still matches), that `lib/chat-runs/choice.ts` re-exports the hashed function itself rather than a wrapper, the set's size and composition, that no prompt is a near duplicate of a tuning prompt, and pins the result. |
| `result-v1.json` | The pinned result: missed tasks, false tasks, budget mismatches and per-category errors, each with a Wilson 95 % interval and the prompt ids, and the gate. |

## Rubric

From plan step 6 ("automatically select the durable path for requests with multiple outputs, explicit background work or operations that may outlive a request. Let the user override the choice.") and the rule's doc comment, never its expressions. The full text is the set's `rubric` field.

- **task**: multiple outputs (several files, or one content in several formats); explicit background work, or working while the owner is away; an operation that may outlive a request (research across six or more sources, sites or products; long-running work). Budget 60 when the message asks for about an hour, otherwise 30.
- **short**: everything else, including one deliverable; definitions that use "background", "task" or "PDF"; an explicit quick reply or declined background work (the owner's choice wins); questions about the owner's own contract; image requests; lookups of up to three sources; and near misses that mention files without asking for any.

Categories (at least 15 prompts each): task `formats`, `background`, `research`, `long-running`, `paraphrase`; short `one-deliverable`, `definition`, `quick-reply`, `contract`, `image`, `lookup`, `near-miss`.

## How v1 was made

1. **Written** by Gemini 4 Neon, a model family other than the one that tuned the rule, from the rubric alone. It was told not to open the repository, so it never saw the rule or the tuning prompts. It wrote 328 synthetic English prompts (32 per task category, 24 per short category) with its intended label and budget. Fictional names only; web addresses only on `example.com`, `example.org` or `example.net`.
2. **Filtered**: exact duplicates, near duplicates of a tuning prompt (token Jaccard ≥ 0.7) and near duplicates within the set were removed. One prompt was dropped ("Write a winter haiku.", 0.75 against "Write a haiku."). The rest were shuffled with a fixed seed and numbered `h001`-`h327`.
3. **Labelled** blind by two labelers who saw only the ids and texts: GPT-6.3 Astra, and Gemini 4 Neon in a session separate from the generator's. Neither saw the generator's labels, the categories or the other labeler's work.
4. **Adjudicated**: a prompt is kept only when the generator and both labelers agree on the label and the budget. No owner adjudication was available, so a disagreement would have been dropped and counted under `dropped`. All 327 agreed.

The set is single-use. `held-out.test.ts` fails when the text of `routing-rule.ts` or `held-out-v1.json` changes, line endings aside, or when `choice.ts` exports anything but that rule ("Held-out set v1 was measured against an earlier rule set. Write held-out set v2 before measuring again."). Never edit v1, never re-pin its digests, and never tune the rule on its prompts. To measure a changed rule, write `held-out-v2.json` the same way with new prompts (a fresh generator session, two fresh labelers, near duplicates of v1 and of the tuning prompts removed), add its test and `result-v2.json`, and record both results.

## Result (v1, 16 December 2026)

Measured against the rule at SHA-256 `7e3ed2c2…306c84d4`:

| Measure | Count | Rate | Wilson 95 % | Gate |
| --- | --- | --- | --- | --- |
| False tasks (short prompts routed to a task) | 2 of 167 | 1.2 % | 0.3-4.3 % | upper ≤ 5 %: **passes** |
| Missed tasks (task prompts left as quick replies) | 118 of 160 | 73.8 % | 66.4-80.0 % | upper ≤ 20 %: **fails** |
| Budget mismatches (routed tasks, wrong 30/60) | 3 of 42 | 7.1 % | 2.5-19.0 % | none |

Missed tasks by category: `long-running` 32/32, `paraphrase` 27/32, `formats` 23/32, `research` 22/32, `background` 14/32. Both false tasks are `quick-reply` prompts whose decline the rule does not read ("Reply directly in chat instead of running a background task", "please dont run in the background"). The budget mismatches ask for "a one-hour", "about an hour" or "a full hour" task. `result-v1.json` lists every prompt id.

**The rule fails the missed-task gate, so `CHAT_TASK_AUTO` stays `0`.** The rule recognises explicit wording well and rarely starts a task the owner did not ask for, but it misses most tasks phrased any other way. Improving it needs a changed rule and a new held-out set (v2); v1 must not be used to tune it. The third gate, the live median time-to-first-output difference (auto-short − short) of at most 50 ms, is measured in WP6's hosted trial.

## Short-chat latency

**Local.** `lib/chat-route.test.ts` ("uses the same single streaming call for quick and automatic short turns") sends 2 warm-up pairs and then 100 interleaved pairs of the same short turn through the route with mocked providers, one without a `task` field and one with `task: "auto"`. It asserts that the median of the paired differences (auto − legacy, time to the first delta) is at most 2 ms, and logs both medians.

**Live.** For owners with task access, the chat route adds `selection` to its one `Generation timings` record (`lib/generation-timings.ts`): `short` (the composer's quick reply), `auto-short` and `auto-task` (`task: "auto"` that the rule ran on, routed each way) or `task` (a chosen 30- or 60-minute task). A `task: "auto"` turn the rule did not run on (automatic selection off, or a contract chat) carries no selection, so a deployment without `CHAT_TASK_AUTO=1` adds nothing to the auto-short sample. The record stays content-free and there is no second log line. `lib/latency-report.ts` reads the records by field from `vercel logs` output, plain or `--json` (the CLI's `{"type":"log","data":{…}}` lines), one-line or wrapped across lines, and `scripts/short-latency-report.ts` prints, per selection, the records, n, median and p90 of `milestonesMs.first_output`, and a seeded bootstrap 95 % interval of the median difference auto-short − short. `--json` lines carry each record's request id (`data.requestId`): the report drops a request id it has already seen (the CLI's paging can repeat a record at a page boundary, and overlapping dumps repeat many) and says how many, and `--json` output lists every record it kept, with its request id, under `entries`, so WP6's driver can pair server times with its own samples. Plain-text output has no request ids, so use `--json` dumps. The interval resamples the two selections independently. From `apps/web`, during the trial (Hobby keeps runtime logs for about an hour):

```sh
vercel logs --deployment <deployment> --since <start> --json -n 10000 > /tmp/routing-logs.json
bun scripts/short-latency-report.ts < /tmp/routing-logs.json
bun scripts/short-latency-report.ts --json --seed=1 --iterations=10000 < /tmp/routing-logs.json
rm /tmp/routing-logs.json
```

It exits 1 when no record carries a selection, and 2, before reading its input, on any argument other than `--json`, `--seed=<0 to 4294967295>` and `--iterations=<100 to 1000000>`, each given once (space-separated values such as `--seed 5` are refused). Keep log dumps out of the repository and delete them after the report. Other log lines can hold request paths.
