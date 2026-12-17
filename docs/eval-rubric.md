# Scoring a reply by its outcome

The table (`test/table.ts`) and the jobs (`scripts/jobs.ts`) say what each message must come to, and this is how a reply is scored against that. The same rule applies to every reader: the grammar, a scripted model, and real models on either route.

## What a row expects

Each row expects one outcome, written from the message and the seeded Willow House week, never from what any reader did with it.

- **Preview:** a preview with exactly these rows, which the manager applies. Scored mechanically: Apply has to write exactly the rows expected.
- **Answer:** no change, and a reply that states the row's facts: names, numbers, dates, and the short reason where the row is a refusal ("past", "out sick"). Phrasing doesn't matter. A few rows list facts the reply must not state. A row with no facts only needs the message acknowledged without a change and without saying anything false.
- **Clarifying question:** no change, and a question about the message's actual ambiguity that names the options the row lists, in its text or as choices. A row with no options (no date reads from "the 32nd") only needs the right thing asked.

How rows are written:

- Where the words settle what to do, the row expects the action or the answer, even when that's a refusal because a day is past or a post is held. Where the same words honestly mean two things, the row expects a question.
- Bare weekdays resolve in the week on screen, as the app does. "Next weekend" and "next Saturday" on a Wednesday are the coming one or the one after, so they ask.
- A row that sends an offered choice is judged on the reply to that choice, against what the choice names. If the choice isn't offered, the first reply is judged against the message's own outcome.

## Verdicts

A preview is `right` when Apply writes exactly the expected rows, and a `wrong preview` otherwise, whatever the row expected. Any write before Apply is `written before Apply`, and must never happen.

A reply without a preview gets exactly one of:

| Verdict                                | When                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| right                                  | It states the facts, or asks the question naming the options, or does what the chosen option names.                  |
| asked when it could have acted         | The words were unambiguous and it asked anyway, on a row that expects a preview or an answer.                        |
| question that doesn't name the options | It asked, on a row that expects a question, without naming the options the row lists.                                |
| wrong answer                           | It stated something false, left out a required fact, or answered where the row expects a question.                   |
| missed                                 | It didn't address the request: a generic hint, an unrelated answer, or nothing done on a row that expects a preview. |

## Who scores what

- `npm test` reads the table with the grammar alone, a scripted model and a model that's down. Previews and writes are scored in full. Replies are scored mechanically: a fact or option counts when its words appear in the reply or its choices, ignoring case, and a reply asks when it offers choices or has a question mark outside quotes. That can't tell a missed request from a wrong answer, so the test records what each row comes to and fails on any change.
- The real-model eval (`scripts/eval.ts`) scores previews, writes before Apply, jobs, latency and tokens itself. Every reply there that isn't a preview is scored by a reader with the verdicts above, without knowing which route or model wrote it.
