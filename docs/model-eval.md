# The table on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`) to a fresh copy of the demo and checks it against the row's expected result: the exact rows a change should preview, or no change and the words the reply must contain. 26 of the 100 rows reach a model; the local grammar reads the rest.

Three runs per default model at revision 2f3673b, Dec 17, 2026. Both providers served the model asked for. Writes before Apply: 0 in every run. Fallbacks to the local interpreter: 0.

| Model           | Right, of 100 | Right, of the 26 model rows | Previews you'd cancel | Missed commands | Wrong answers | Previews, of 26 model rows | Median per model row |
| --------------- | ------------- | --------------------------- | --------------------- | --------------- | ------------- | -------------------------- | -------------------- |
| claude-opus-5-5 | 96, 96, 96    | 22, 22, 22                  | 1, 1, 1               | 2, 2, 2         | 1, 1, 1       | 10, 10, 10                 | 1.7 to 1.9 s         |
| gpt-6.3-astra   | 95, 96, 96    | 21, 22, 22                  | 2, 2, 2               | 3, 2, 2         | 0, 0, 0       | 10, 11, 11                 | 1.7 to 1.9 s         |

The rows each model got wrong, across its three runs:

| Message                                               | claude-opus-5-5                                                      | gpt-6.3-astra                           |
| ----------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| Fill everything but nights                            | 3 of 3: a fill of next week's 49 day and evening posts               | 3 of 3: the same                        |
| Bring weekend CNA days to 3 on Saturday, 4 on Sunday  | 3 of 3: asked which day first and whether it's every weekend         | 3 of 3: the same                        |
| Weekend days get 4 CNAs, keeping one with memory care | 3 of 3: asked whether it's this weekend or every weekend             | 1 of 3: the same                        |
| Tessa can come in Sunday day after all                | 3 of 3: asked what was meant, without saying she's out sick that day | 3 of 3: previewed taking back her leave |
| Could you sort out Thursday                           | 0 of 3                                                               | 3 of 3: asked what to do                |

`npm test` runs the same table three ways:

| Mode            | Previews you'd cancel | Missed commands | Wrong answers | Applied, of 49 changes |
| --------------- | --------------------- | --------------- | ------------- | ---------------------- |
| Local grammar   | 0                     | 11              | 4             | 38                     |
| Scripted model  | 2                     | 2               | 0             | 45                     |
| Forced fallback | 0                     | 11              | 4             | 38                     |

The scripted model reads three rows wrong on purpose: undo for "Get Thursday sorted", a replace for "Maria's feeling rotten, out Saturday", and swapped Saturday and Sunday totals.

To rerun: `npx tsx scripts/eval.ts anthropic:claude-opus-5-5 openai:gpt-6.3-astra` with the keys in your environment.
