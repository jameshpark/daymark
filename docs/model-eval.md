# Real models on the table and the jobs

`scripts/eval.ts` sends every message in the table (`test/table.ts`, 100 rows) to a fresh copy of the demo, then runs seven multi-turn jobs (`scripts/jobs.ts`) in the manager's words: the hard Saturday, a correction before Apply, a no then a yes, a name two people share, a question that sounds like a command, a one-off need and a standing rule.

- **Model first** (the default with a key): the model reads every typed message, with the team, the week, open asks, the posts the newest change left open and the waiting preview. The grammar reads only Apply, Cancel, Undo and the app's own commands.
- **Grammar first**: the grammar reads every message, and the model gets only what it can't read in full.

Model first was run three times per default model at revision 604496b on Dec 17, 2026. Both providers served the model asked for. Grammar first's rows were measured at revision 57acbf7.

## How it's scored

[eval-rubric.md](eval-rubric.md) gives each row one expected outcome, written from the message and the seed.

- **Previews and jobs** are scored by the eval itself. After Apply, the rows that changed in the schedule (`changedRows` in `test/table.ts`) must be exactly the rows expected: the same people, posts, dates, certifications, rule start dates and usual days. A job is done when every step's Apply writes its expected rows and nothing is written before an Apply.
- **Every other reply** gets one verdict from a reader: right, asked when it could have acted, a question that doesn't name the options, wrong answer, or missed. The replies are shuffled into a sheet with route, model and run stripped, and the key is kept in a separate file.
- **By the earlier wording** scores the same run against an earlier table, which required each reply to contain the grammar's own words. It's kept so the two scores can be compared.

The eval also reads each reply mechanically, by whether the expected facts and options appear in its text or choices. That can't tell a missed request from a wrong answer, so the misses below are leads for the reader, not verdicts.

## Results

Each cell lists the three runs.

| Model           | Right of 100, read | Right of 100 by the earlier wording | Previews right of 54 | Wrong previews | Jobs of 7 | Writes before Apply | Fallbacks | Median, p90 per typed turn | Tokens per typed turn         |
| --------------- | ------------------ | ----------------------------------- | -------------------- | -------------- | --------- | ------------------- | --------- | -------------------------- | ----------------------------- |
| claude-opus-5-5 | to be read         | 82, 82, 81                          | 47, 47, 47           | 0, 0, 0        | 7, 7, 7   | 0                   | 0         | 1.7 s, 3.1 to 3.2 s        | 14,979 (13,196 cached)        |
| gpt-6.3-astra   | to be read         | 82, 82, 81                          | 47, 47, 46           | 0, 0, 0        | 7, 7, 7   | 0                   | 0         | 1.8 to 1.9 s, 2.3 to 2.4 s | 8,379 (8,265 to 8,336 cached) |

Each run made 117 model calls. The reader's sheet holds 349 replies (174 from claude-opus-5-5, 175 from gpt-6.3-astra), 166 of them distinct.

Grammar first, measured at revision 57acbf7:

| Model           | Right of 100, read | Right of 100 by the earlier wording | Previews right of 54 | Wrong previews | Jobs of 7 | Writes before Apply | Median, p90 per typed turn | Tokens per typed turn |
| --------------- | ------------------ | ----------------------------------- | -------------------- | -------------- | --------- | ------------------- | -------------------------- | --------------------- |
| claude-opus-5-5 | 80, 79, 80         | 97, 96, 96                          | 48, 47, 48           | 1, 1, 1        | 3, 3, 3   | 0                   | 3 ms, 2.0 to 2.3 s         | 2,950                 |
| gpt-6.3-astra   | 78, 79, 78         | 95, 96, 95                          | 46, 47, 46           | 2, 2, 2        | 3, 3, 3   | 0                   | 3 ms, 2.0 to 2.2 s         | 1,623                 |

## Where the mechanical reading marks a miss

Both models, every run:

| Message                                                                                                                    | What the reply did                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| "Fill Monday day and Tuesday night", "Fill Friday and swap Jordan and Priya on Tuesday"                                    | Asked which to do first.                                                              |
| "Maria is out Monday or Tuesday", "Fill Tuesday or Wednesday"                                                              | Asked which day.                                                                      |
| "Fill next week except Friday", "Fill everything but nights"                                                               | Asked to confirm the days or shifts instead of previewing.                            |
| "Weekends need at least 3 CNAs on day shift", "Weekends need 3 memory care CNAs on day shift", "one more RN Friday nights" | Asked for the exact total or how many need the certification.                         |
| "Maria is out sick on Saturday?"                                                                                           | Listed Saturday's roster.                                                             |
| "Maria is out sick Saturday through Sunday"                                                                                | Said she's already on PTO Friday and Saturday and offered to log only the other days. |
| "Move Owen to Sunday day and have Nina cover evening"                                                                      | Said Owen works Sunday night, not evening (claude-opus-5-5 in two runs).              |

Once each: claude-opus-5-5 asked whether "Tessa can come in Sunday day after all" means taking back her sick day or booking her. gpt-6.3-astra asked whose shift "Who could cover Wednesday night?" meant (two runs) and what to do for "Could you sort out Thursday".

## Limits

The table and jobs were written by the same people who built both routes, so they test the cases we thought of. Previews and jobs are exact, but every other reply needs a reader. The grammar first rows come from an earlier revision. Their replies were read by gpt-6.3-astra, which also wrote half of them. Their previews were compared in an older row format without rule start dates or usual days, and a job step checked the preview rather than what Apply wrote. Grammar first's replies repeat word for word, so a reader can recognise them. The eval reads a reply's text and choices, not the cards under it.

## Rerun

Model first, with the keys in your environment, from the repo root:

```
mkdir -p out/wording
git show a0c0bb5:test/table.ts | sed "s#from '\.\./#from '$PWD/#; s#from '\./#from '$PWD/test/#" > out/wording/table.ts
git show a0c0bb5:scripts/jobs.ts | sed "s#from '\.\./#from '$PWD/#; s#from '\./#from '$PWD/scripts/#" > out/wording/jobs.ts
npx tsx scripts/eval.ts --runs 3 --route model-first --wording out/wording --collect out/model-first.json --out out/eval.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
npx tsx scripts/eval.ts --anonymize out/sheet/replies.jsonl out/model-first.json
```

The first three lines build the earlier wording table. The last writes the shuffled sheet for a reader, with `key.json` and `mechanical.json` beside it.

Grammar first runs from a worktree at revision 57acbf7 with [grammar-first-57acbf7.patch](grammar-first-57acbf7.patch), which adds the eval and the jobs to that revision:

```
git worktree add ../grammar-first 57acbf7
cd ../grammar-first
git apply /path/to/this/repo/docs/grammar-first-57acbf7.patch
npm ci
npx tsx scripts/eval.ts --runs 3 --route grammar-first --collect grammar-first.json anthropic:claude-opus-5-5 openai:gpt-6.3-astra
```
