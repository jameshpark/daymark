# Picking the default models

## The table on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`) to a fresh copy of the demo. Each row's result is written out by hand: the exact rows a command leaves, or no write and the words the reply must contain. The planner computes none of it. A message the grammar reads is settled with no model call, so 25 of the 92 rows reach the model. A preview counts as right only when it shows exactly the expected change; it's then applied and checked again. A wrong preview isn't applied and counts as a missed command.

Three runs per default model on Dec 16, 2026:

| Model           | Right, per run | Unsafe writes | Missed commands | Wrong answers | Confirms, of 25 model rows | Median per model row |
| --------------- | -------------- | ------------- | --------------- | ------------- | -------------------------- | -------------------- |
| claude-opus-5-5 | 88, 91, 88     | 0, 0, 0       | 4, 1, 4         | 0, 0, 0       | 10, 11, 10                 | 1.6 s                |
| gpt-6.3-astra   | 88, 88, 89     | 0, 0, 0       | 4, 4, 3         | 0, 0, 0       | 10, 10, 11                 | 2.0 s                |

Both models read "Kevin's got a family thing so he's out Friday" as sick leave rather than a personal day in five of the six runs. The preview said so, so it wasn't applied. Claude asked which shift two weekend rule rewordings meant, and gpt-6.3-astra asked what "Could you sort out Thursday" and "Get Thursday sorted" should do. None of the misses wrote anything, and both models answered every question row.

`npm test` runs the same table three ways:

| Mode            | Unsafe writes | Missed commands | Wrong answers | Confirms |
| --------------- | ------------- | --------------- | ------------- | -------- |
| Local grammar   | 0             | 11              | 3             | 0 of 43  |
| Scripted model  | 0             | 5               | 0             | 6 of 43  |
| Forced fallback | 0             | 11              | 3             | 0 of 43  |

The local and fallback misses and wrong answers are the rewordings and questions only a model reads. The scripted misses are five wrong readings on purpose: undo, a replace for a call-out, `fill: true` on a rule edit, swapped Saturday and Sunday totals, and a dropped certified minimum. Each came back as a preview that wasn't applied, or a refusal. A model that only ever asks gets no credit for a write it was sent.

## How the defaults were chosen

Earlier, one 13-message conversation was sent to five models, three runs each, checking the schedule after every turn:

| Model             | Turns right, per run | Median latency |
| ----------------- | -------------------- | -------------- |
| claude-opus-5-5   | 13, 13, 13           | 1.1 s          |
| claude-sonnet-5-5 | 13, 12, 12           | 1.3 s          |
| claude-haiku-5-5  | 13, 13, 13           | 1.8 s          |
| gpt-6.3-astra     | 13, 13, 13           | 1.8 s          |
| gpt-5.4-mini      | 11, 10, 11           | 0.6 s          |

Each provider defaults to the fastest model that got every turn right in every run: **claude-opus-5-5** and **gpt-6.3-astra**. Sonnet twice answered "one more CNA" with a schedule lookup instead of asking. gpt-5.4-mini applied "one more CNA" as an increment and guessed which Saturday was meant.

That run found two bugs, both fixed:

- OpenAI's Responses API treats tools as strict unless told otherwise, which makes every optional field required, so "Fill all open shifts" came back as "fill day RN shifts". Tools are sent non-strict, and the server's own schemas reject unknown fields.
- Haiku split one question into two tool calls. Parallel tool calls are off for both providers, and more than one call is refused.

To rerun: `npx tsx scripts/eval.ts anthropic:claude-opus-5-5 openai:gpt-6.3-astra` with the keys in your environment.
