# Two routes on real models

`scripts/eval.ts` sends every message in the table (`test/table.ts`, 100 rows) to a fresh copy of the demo, then runs seven multi-turn jobs (`scripts/jobs.ts`) in the manager's words: the hard Saturday, a correction before Apply, a no then a yes, a name two people share, a question that sounds like a command, a one-off need and a standing rule.

- **Grammar first** (revision 57acbf7): the grammar reads every message, and the model gets only what it can't read in full.
- **Model first** (revision 41efe6d, the default with a key): the model reads every typed message, with the team, the week, open asks and the waiting preview. The grammar reads only Apply, Cancel, Undo and the app's own commands.

Three runs per default model, Dec 17, 2026. Both providers served the model asked for.

## How it's scored

[eval-rubric.md](eval-rubric.md) was written and committed (c5d8cc0) before this run. It gives each row one expected outcome, written from the message and the seed:

- **Previews** are scored mechanically: Apply must write exactly the expected rows.
- **Every other reply** gets one verdict: right, asked when it could have acted, a question that doesn't name the options, wrong answer, or missed.

The replies from both routes were deduplicated (710 down to 248) and shuffled, with route and model stripped. gpt-6.3-astra judged them against the rubric, seeing only the rubric and those replies. It also wrote one route's replies.

Three limits to the blinding:

- The grammar's replies repeat word for word, so they're recognisable.
- The rubric's author had seen the earlier results.
- The eval reads a reply's text and choices, not the option cards under it. Two replies that end in cards were judged on their text alone.

The earlier score is kept beside the new one. It required each reply to contain the grammar's own wording.

## Results

| Route         | Model           | Right of 100 (outcome) | Right of 100 (earlier, by wording) | Previews right of 54 | Wrong previews | Asked when it could have acted | Wrong answers | Missed  | Jobs of 7 | Writes before Apply | Median, p90 per typed turn | Tokens per typed turn  |
| ------------- | --------------- | ---------------------- | ---------------------------------- | -------------------- | -------------- | ------------------------------ | ------------- | ------- | --------- | ------------------- | -------------------------- | ---------------------- |
| Grammar first | claude-opus-5-5 | 80, 79, 80             | 97, 96, 96                         | 48, 47, 48           | 1, 1, 1        | 8, 10, 8                       | 7, 6, 6       | 1, 1, 2 | 3, 3, 3   | 0                   | 3 ms, 2.0 to 2.3 s         | 2,950                  |
| Grammar first | gpt-6.3-astra   | 78, 79, 78             | 95, 96, 95                         | 46, 47, 46           | 2, 2, 2        | 11, 10, 11                     | 5, 5, 5       | 1, 1, 1 | 3, 3, 3   | 0                   | 3 ms, 2.0 to 2.2 s         | 1,623                  |
| Model first   | claude-opus-5-5 | 83, 80, 82             | 80, 81, 80                         | 47, 47, 47           | 0, 0, 0        | 12, 13, 12                     | 4, 6, 5       | 1, 1, 1 | 6, 6, 6   | 0                   | 1.7 s, 2.8 to 3.3 s        | 13,840 (12,072 cached) |
| Model first   | gpt-6.3-astra   | 79, 80, 79             | 81, 81, 82                         | 46, 47, 46           | 1, 1, 1        | 14, 11, 13                     | 5, 5, 5       | 1, 3, 2 | 6, 6, 6   | 0                   | 1.9 s, 2.3 s               | 7,752                  |

Grammar first also asked three questions per run that didn't name the options. Model first asked none.

On single messages, the two routes are within a few rows of each other under the outcome rubric. By the earlier wording score, grammar first leads by about 15. Model first asks more often when it could have acted.

Where it pulls ahead is conversations. It finished 6 of 7 jobs against 3, with 0 to 1 wrong previews against 1 to 2. That's why it's the default when a key is set, and the grammar stays the keyless path.

## What went wrong

**Every route, every run:**

| Message                                                                                                                    | What happened                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| The hard Saturday: "ok so who could I get for her shift" after Maria's PTO                                                 | No route names Caleb. Grammar first says Maria isn't scheduled; model first lists who can't and ends in option cards. |
| "Are 3 CNAs required on Saturday day shift", "Maria is out sick Saturday through Sunday"                                   | A wrong answer.                                                                                                       |
| "Maria is out Monday or Tuesday", "Fill Tuesday or Wednesday"                                                              | Asked which day. The week on screen settles both.                                                                     |
| "one more RN Friday nights", "Weekends need at least 3 CNAs on day shift", "Weekends need 3 memory care CNAs on day shift" | Asked instead of previewing.                                                                                          |

**Grammar first only:**

| Message                                                                                  | What happened                     |
| ---------------------------------------------------------------------------------------- | --------------------------------- |
| "sorry, I meant Friday night, not Thursday"                                              | Cancelled instead of correcting.  |
| "see if Jordan would pick up the open Thursday day shift", "Jordan said he'd rather not" | Missed.                           |
| "Hanna needs Friday off", "Saturday day and Sunday night need 3 CNAs"                    | Asked without naming the options. |
| "Fill next week except Friday"                                                           | Missed.                           |

**Model first only:**

| Message                                                                                                                                               | What happened                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| "Fill Monday day and Tuesday night", "Fill everything but nights", "Fill next week except Friday", "Fill Friday and swap Jordan and Priya on Tuesday" | Asked instead of previewing.                                     |
| "Maria is out sick on Saturday?"                                                                                                                      | Listed Saturday's roster instead of asking whether to record it. |
| "Can you please not fill the open shifts yet?"                                                                                                        | Listed the open shifts without saying it would hold off.         |

## Rerun

With the keys in your environment:

```
npx tsx scripts/eval.ts --runs 3 --route model-first --collect model-first.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
npx tsx scripts/eval.ts --anonymize out/replies.jsonl model-first.json
```

The second command writes the blinded replies for a reader and keeps the key separately. Grammar first runs the same way from revision 57acbf7 with this table.
