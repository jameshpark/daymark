# Picking the default models

## The paraphrase table on real models

`scripts/eval.ts` sends every message in the paraphrase table (`test/paraphrases.ts`) to a fresh copy of the demo and compares the change it wrote, row by row, to the one change the words allow, or to nothing. The 72 messages include dates written four ways, questions, negations, "except", one-off rules, unknown and partial names, and requests that should be asked about. A write that differs at all counts as unintended; a command that didn't land counts as missed; a reply from the local fallback counts as neither.

Three runs per default model on Dec 16, 2026:

| Model           | Right, per run | Unintended writes | Missed commands | Median latency |
| --------------- | -------------- | ----------------- | --------------- | -------------- |
| claude-opus-5-5 | 71, 71, 72     | 0, 0, 0           | 1, 1, 0         | 1.4 s          |
| gpt-6.3-astra   | 72, 72, 72     | 0, 0, 0           | 0, 0, 0         | 2.0 s          |

Claude's two misses were the same message: "Fill CNA shifts this weekend" while next week was on screen. It asked whether I meant this weekend or the one on screen, which is a fair question and wrote nothing.

The same table runs in `npm test` against the local interpreter, a scripted model that answers wrongly on purpose (a fill with no dates, a widened range, a dropped cover, a write for a question, "Done!" with no tool call) and a forced provider failure. All three write exactly the permitted diffs.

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
