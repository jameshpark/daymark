# Picking the default models

## The table on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`) to a fresh copy of the demo. Each row's result is written out by hand: the exact rows a change should preview, or no change and the words the reply must contain. The planner computes none of it. A message the grammar reads is settled with no model call, so 27 of the 100 rows reach the model. Every change comes back as a preview; it's applied only when it shows exactly the expected rows, then checked again. Writes before Apply are counted apart from previews a manager would cancel.

Three runs per default model at revision 453e540, Dec 17, 2026:

| Model           | Right, of 100 | Writes before Apply | Previews you'd cancel | Missed commands | Wrong answers | Previews, of 27 model rows | Median per model row |
| --------------- | ------------- | ------------------- | --------------------- | --------------- | ------------- | -------------------------- | -------------------- |
| claude-opus-5-5 | 96, 95, 94    | 0, 0, 0             | 1, 2, 3               | 2, 2, 2         | 1, 1, 1       | 11, 11, 11                 | 1.9 s                |
| gpt-6.3-astra   | 94, 94, 95    | 0, 0, 0             | 3, 3, 3               | 2, 2, 1         | 1, 1, 1       | 11, 11, 12                 | 2.0 s                |

Both models read "Fill everything but nights" on next week's empty draft as a fill of its 49 day and evening posts, in every run. The table scores that as wrong because "except" and "but" aren't supported, though the preview showed exactly those posts. "Kevin's got a family thing so he's out Friday" is in the table twice, once with another change landing before Apply; Claude previewed it as sick leave rather than a personal day in 3 of its 6 tries and gpt-6.3-astra in all 6, and the preview said "out sick" each time. Claude asked which shift two weekend rule rewordings meant, and gpt-6.3-astra asked what "Could you sort out Thursday" (every run) and "Get Thursday sorted" (two runs) should do. Asked "Tessa can come in Sunday day after all", both asked whether to take back her leave or book her without saying she's out sick that day, which the table requires, in every run. Nothing was written before Apply in any run.

`npm test` runs the same table three ways:

| Mode            | Writes before Apply | Previews you'd cancel | Missed commands | Wrong answers | Applied, of 47 changes |
| --------------- | ------------------- | --------------------- | --------------- | ------------- | ---------------------- |
| Local grammar   | 0                   | 0                     | 12              | 4             | 35                     |
| Scripted model  | 0                   | 4                     | 1               | 0             | 42                     |
| Forced fallback | 0                   | 0                     | 12              | 4             | 35                     |

The local and fallback misses and wrong answers are the rewordings and questions only a model reads. The scripted model gets five rows wrong on purpose: undo for "Get Thursday sorted", a replace for a call-out, `fill: true` on a rule edit, swapped Saturday and Sunday totals, and a dropped certified minimum. Four came back as previews a manager would cancel and one was refused; none wrote. A model that only ever asks gets no credit for a write it was sent.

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
