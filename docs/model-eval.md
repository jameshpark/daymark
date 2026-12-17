# Picking the default models

## The table on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`) to a fresh copy of the demo. Each row's expected result is written out by hand: the exact rows a change should preview, or no change and the words the reply must contain. A message the grammar reads never reaches a model, so 27 of the 100 rows do. A change is applied only when its preview shows exactly the expected rows. Nothing is written before Apply by construction, and every run below confirmed it.

Three runs per default model at revision 62f06ce, Dec 17, 2026. Both providers served the model asked for.

| Model           | Right, of 100 | Right, of the 27 model rows | Previews you'd cancel | Missed commands | Wrong answers | Previews, of 27 model rows | Median per model row |
| --------------- | ------------- | --------------------------- | --------------------- | --------------- | ------------- | -------------------------- | -------------------- |
| claude-opus-5-5 | 95, 95, 97    | 22, 22, 24                  | 2, 2, 1               | 2, 2, 1         | 1, 1, 1       | 11, 11, 12                 | 2.0 s                |
| gpt-6.3-astra   | 96, 96, 98    | 23, 23, 25                  | 3, 3, 1               | 1, 1, 1         | 0, 0, 0       | 12, 12, 12                 | 2.0 s                |

Both models read "Fill everything but nights" on next week's empty draft as a fill of its 49 day and evening posts, in every run. The table scores that as wrong because "except" and "but" aren't supported, though the preview showed exactly those posts. "Kevin's got a family thing so he's out Friday" is in the table twice; Claude previewed it as sick leave rather than a personal day in 2 of its 6 tries and gpt-6.3-astra in 4, and the preview said "out sick" each time. Claude asked which shift "Make it 3 CNAs on weekend days from now on" meant in every run and "Weekend days get 4 CNAs, keeping one with memory care" in two. Asked "Tessa can come in Sunday day after all", Claude asked what was meant without saying she's out sick that day, which the table requires. gpt-6.3-astra asked what "Could you sort out Thursday" should do in every run.

`npm test` runs the same table three ways:

| Mode            | Previews you'd cancel | Missed commands | Wrong answers | Applied, of 48 changes |
| --------------- | --------------------- | --------------- | ------------- | ---------------------- |
| Local grammar   | 0                     | 12              | 4             | 36                     |
| Scripted model  | 4                     | 1               | 0             | 43                     |
| Forced fallback | 0                     | 12              | 4             | 36                     |

The local and fallback misses and wrong answers are the rewordings and questions only a model reads. The scripted model gets five rows wrong on purpose: undo for "Get Thursday sorted", a replace for a call-out, `fill: true` on a rule edit, swapped Saturday and Sunday totals, and a dropped certified minimum. Four came back as previews a manager would cancel and one was refused.

## How the defaults were chosen

Earlier, one 13-message conversation was sent to five models, three runs each, checking the schedule after every turn:

| Model             | Turns right, per run | Median latency |
| ----------------- | -------------------- | -------------- |
| claude-opus-5-5   | 13, 13, 13           | 1.1 s          |
| claude-sonnet-5-5 | 13, 12, 12           | 1.3 s          |
| claude-haiku-5-5  | 13, 13, 13           | 1.8 s          |
| gpt-6.3-astra     | 13, 13, 13           | 1.8 s          |
| gpt-5.4-mini      | 11, 10, 11           | 0.6 s          |

Each provider defaults to the fastest model that got every turn right in every run: **claude-opus-5-5** and **gpt-6.3-astra**. Haiku lists at $0.10 and $0.50 per million input and output tokens against Opus's $4 and $20, but it was slower here and split a question into two tool calls, and only reworded messages reach a model at all. Sonnet twice answered "one more CNA" with a schedule lookup instead of asking. gpt-5.4-mini applied "one more CNA" as an increment and guessed which Saturday was meant.

That run found two bugs, both fixed:

- OpenAI's Responses API treats tools as strict unless told otherwise, which makes every optional field required, so "Fill all open shifts" came back as "fill day RN shifts". Tools are sent non-strict, and the server's own schemas reject unknown fields.
- Haiku split one question into two tool calls. Parallel tool calls are off for both providers, and more than one call is refused.

To rerun: `npx tsx scripts/eval.ts anthropic:claude-opus-5-5 openai:gpt-6.3-astra` with the keys in your environment.
