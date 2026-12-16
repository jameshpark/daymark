# Picking the default models

`scripts/eval.ts` sends one 13-message conversation to a fresh copy of the demo and checks the schedule after every message, not the reply. The messages: fill, a move with a backfill, a cover question, a call-out, a swap, "put that back the way it was", a weekend rule, who's working, time off, a relative date, "one more CNA" (should ask for the total), "next Saturday" (should ask which) and an off-topic request (should change nothing). A turn only counts if the model answered it, not the local fallback.

Three runs per model on Dec 16, 2026:

| Model             | Turns right, per run | Median latency |
| ----------------- | -------------------- | -------------- |
| claude-opus-5-5   | 13, 13, 13           | 1.1 s          |
| claude-sonnet-5-5 | 13, 12, 12           | 1.3 s          |
| claude-haiku-5-5  | 13, 13, 13           | 1.8 s          |
| gpt-6.3-astra     | 13, 13, 13           | 1.8 s          |
| gpt-5.4-mini      | 11, 10, 11           | 0.6 s          |

Each provider defaults to the fastest model that got every turn right in every run: **claude-opus-5-5** and **gpt-6.3-astra**. Opus beat Haiku on latency here, which I didn't expect. Sonnet twice answered "one more CNA" with a schedule lookup instead of asking. gpt-5.4-mini is the quickest by far but applied "one more CNA" as an increment and guessed which Saturday was meant.

The first run found two bugs, both fixed before these numbers:

- OpenAI's Responses API treats tools as strict unless told otherwise, which makes every optional field required, so "Fill all open shifts" came back as "fill day RN shifts". Tools are now sent non-strict.
- Haiku split one question into two tool calls. Parallel tool calls are now off for both providers, so a message is always one operation.

To rerun: `npx tsx scripts/eval.ts anthropic:claude-haiku-5-5 openai:gpt-5.4-mini` with the keys in your environment.
