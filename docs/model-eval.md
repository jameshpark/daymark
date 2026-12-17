# Two routes on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`) to a fresh copy of the demo and checks it against the row's expected result: the exact rows a change should preview, or no change and the words the reply must contain. It then runs seven multi-turn jobs (`scripts/jobs.ts`) in the manager's words: the hard Saturday, a correction before Apply, a no then a yes, a name two people share, a question that sounds like a command, a one-off need and a standing rule. A job is complete when every step lands, and the schedule must be unchanged before each Apply.

Two routes, three runs per default model, Dec 17, 2026. Both providers served the model asked for. Fallbacks to the grammar: 0.

- **Grammar first** (revision 57acbf7): the grammar reads every message, and the model gets only what it can't read in full (26 of the 100 rows).
- **Model first** (revision e2d10d7): the model reads every typed message, with the team, the week, open asks and the waiting preview. The grammar reads only Apply, Cancel, Undo and the app's own commands.

Two changes came after the model-first run: a question the model reads is only answered, and a choice the model offers goes back to it. No row that expects a change is one the grammar reads as a question, and the two rows that send an offered choice got the same results in three more runs per model.

| Route         | Model           | Right, of 100 | Previews you'd cancel | Missed commands | Wrong answers | Jobs complete, of 7 | Writes before Apply | Median, p90 per typed turn | Tokens per typed turn |
| ------------- | --------------- | ------------- | --------------------- | --------------- | ------------- | ------------------- | ------------------- | -------------------------- | --------------------- |
| Grammar first | claude-opus-5-5 | 96, 96, 96    | 1, 1, 1               | 2, 2, 2         | 1, 1, 1       | 3, 3, 3             | 0                   | 3 ms, 2.0 to 2.1 s         | 2,835                 |
| Grammar first | gpt-6.3-astra   | 95, 96, 96    | 2, 2, 2               | 3, 2, 2         | 0, 0, 0       | 3, 3, 3             | 0                   | 3 ms, 1.8 to 1.9 s         | 1,553                 |
| Model first   | claude-opus-5-5 | 81, 80, 80    | 0, 0, 0               | 2, 2, 2         | 17, 18, 18    | 6, 7, 7             | 0                   | 1.6 to 1.7 s, 3.3 to 3.5 s | 13,844                |
| Model first   | gpt-6.3-astra   | 81, 81, 82    | 1, 1, 1               | 3, 3, 3         | 15, 15, 14    | 7, 7, 7             | 0                   | 1.9 to 2.0 s, 2.5 to 2.6 s | 7,753                 |

Previews you'd cancel count the table and the jobs; no job step previewed a wrong change on either route. Tokens are per typed turn, table and jobs together, so grammar first averages in the turns that never reached a model. Per model call: Claude 9,532 input (none cached) and about 176 output grammar first, 13,669 input (12,176 cached) and about 173 output model first; OpenAI 5,279 input (4,803 to 5,276 cached) and about 39 output grammar first, 7,712 input (7,043 to 7,510 cached) and 41 output model first.

Jobs grammar first didn't complete, on both models, at the same step each run:

| Job                          | Step                                                      | Reply                                         |
| ---------------------------- | --------------------------------------------------------- | --------------------------------------------- |
| The hard Saturday            | "ok so who could I get for her shift"                     | "Maria Garcia isn't scheduled Sat Dec 19."    |
| A correction before Apply    | "sorry, I meant Friday night, not Thursday"               | "OK, I won't change anything."                |
| A no, then a changed mind    | "see if Jordan would pick up the open Thursday day shift" | the grammar's hint, with no message to Jordan |
| A name two people could have | "the CNA one"                                             | asked which shift: day, evening or night      |

Model first missed one job in 42 job runs: Claude, in one run, asked "Which Hanna needs Friday (Fri Dec 18) off?" without naming the two Hannahs.

The rows model first got wrong, across three runs per model:

| Message                                                            | claude-opus-5-5                                                   | gpt-6.3-astra                               |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------- |
| Tessa can come in Sunday day after all                             | 3 of 3: said she's out sick then and asked which change           | 3 of 3: previewed taking back her leave     |
| Could you sort out Thursday                                        | 0 of 3                                                            | 3 of 3: asked whether to fill or find cover |
| Fill next weekend nights                                           | 3 of 3: asked which weekend                                       | 3 of 3: the same                            |
| Fill Monday day and Tuesday night (two rows)                       | 3 of 3: asked which first                                         | 3 of 3: the same                            |
| Can you tell me who can fill the open shifts?                      | 3 of 3: asked which of the three open shifts                      | 3 of 3: the same                            |
| Maria is out sick on Saturday?                                     | 3 of 3: answered with who's working Saturday                      | 3 of 3: the same                            |
| Fill last weekend nights                                           | 3 of 3: asked which weekend                                       | 3 of 3: said those days are past            |
| Maria is out last weekend                                          | 2 of 3: asked which weekend                                       | 0 of 3                                      |
| Put Kevin on Thursday evening                                      | 1 of 3: "no open CNA post", where the row wants "no open post"    | 0 of 3                                      |
| Saturday day and Sunday night need 3 CNAs                          | 3 of 3: asked this weekend or every weekend                       | 3 of 3: the same                            |
| Saturday day shift needs 3 CNAs and fill them                      | 3 of 3: asked Sat Dec 12 only or every Saturday, in its own words | 3 of 3: the same                            |
| Fill Tuesday or Wednesday, Maria is out Monday or Tuesday          | 3 of 3: asked which day, in its own words                         | 3 of 3: the same                            |
| Maria is out next Saturday                                         | 3 of 3: asked which Saturday without naming both                  | 1 of 3: the same                            |
| Maria is out the 32nd, Maria is out 12/19/202                      | 3 of 3: asked for the date, in its own words                      | 3 of 3: the same                            |
| Weekends need at least 3 CNAs on day shift                         | 3 of 3: asked for the exact total, in its own words               | 3 of 3: the same                            |
| Weekends need 3 memory care CNAs on day shift                      | 3 of 3: asked how many need memory care, in its own words         | 3 of 3: the same                            |
| Weekends need 3 CNAs on day shift and 1 with memory care and 1 ... | 3 of 3: said a rule takes one certification, in its own words     | 3 of 3: the same                            |
| Fill next week except Friday                                       | 3 of 3: asked to confirm skipping Friday                          | 3 of 3: asked which part of the week        |
| Move Owen to Sunday day and have Nina cover evening                | 2 of 3: said Owen works nights and asked, in its own words        | 1 of 3: the same                            |

`npm test` runs the same table three ways, with the model first route:

| Mode            | Previews you'd cancel | Missed commands | Wrong answers | Applied, of 49 changes |
| --------------- | --------------------- | --------------- | ------------- | ---------------------- |
| Local grammar   | 0                     | 11              | 4             | 38                     |
| Scripted model  | 2                     | 2               | 0             | 45                     |
| Forced fallback | 0                     | 11              | 4             | 38                     |

The scripted model reads every row the grammar's way except four it reads wrong on purpose: undo for "Get Thursday sorted", a replace for "Maria's feeling rotten, out Saturday", swapped Saturday and Sunday totals, and a dropped memory care minimum.

To rerun: `npx tsx scripts/eval.ts --runs 3 anthropic:claude-opus-5-5 openai:gpt-6.3-astra` with the keys in your environment.
