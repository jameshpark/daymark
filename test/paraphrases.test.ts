import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { listMessages } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { attempt, ROWS, type ModelAnswer, type Row, type Want } from './paraphrases';

// Every row of the paraphrase table, through each way a message can be read. Each must write
// exactly the permitted diff or nothing at all. Failures are reported in two groups: writes the
// words didn't allow, and commands that should have landed but didn't.

const NOW = new Date(2026, 11, 16, 9);
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

type Mode = 'local' | 'model' | 'fallback';

function scripted(answer: ModelAnswer): Translator {
  const content = (w: Want, i = 0) => ({
    type: 'tool-call' as const,
    toolCallId: `call-${i}`,
    toolName: w.name,
    input: JSON.stringify(w.input),
  });
  const model = new MockLanguageModelV3({
    doGenerate: async () => ({
      content:
        'text' in answer
          ? [{ type: 'text' as const, text: answer.text }]
          : 'call' in answer
            ? [content(answer.call)]
            : answer.calls.map(content),
      finishReason: { unified: 'stop', raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
  });
  return { label: 'Claude · test', vendor: 'Anthropic', model };
}

const failing: Translator = {
  label: 'Claude · test',
  vendor: 'Anthropic',
  model: new MockLanguageModelV3({
    doGenerate: () => {
      throw new APICallError({
        message: 'Overloaded',
        url: 'https://api.anthropic.com/v1/messages',
        requestBodyValues: {},
        statusCode: 529,
        isRetryable: false,
      });
    },
  }),
};

/** What a model does with the row: the right call, or the row's wrong answer. Unwritable rows get a write. */
function modelFor(row: Row): { translator: Translator; want: Want | null } {
  if (row.model) return { translator: scripted(row.model.answer), want: row.model.want ?? null };
  const week = row.week ?? MON;
  const answer: ModelAnswer = row.want
    ? { call: row.want }
    : {
        call: {
          name: 'fill',
          input: {
            start: week,
            end: `${week.slice(0, 8)}${String(Number(week.slice(8)) + 6).padStart(2, '0')}`,
          },
        },
      };
  return { translator: scripted(answer), want: row.want };
}

async function run(row: Row, mode: Mode) {
  const { translator, want } =
    mode === 'local'
      ? { translator: null, want: row.want }
      : mode === 'fallback'
        ? { translator: failing, want: row.want }
        : modelFor(row);
  const { verdict, reply } = await attempt(row, translator, want);
  return { verdict, label: `[${mode}] ${row.message} -> "${reply?.text.split('\n')[0] ?? ''}"` };
}

for (const mode of ['local', 'model', 'fallback'] as const) {
  test(`paraphrase table, ${mode}: exactly the permitted diff or nothing`, async () => {
    const unintended: string[] = [];
    const missed: string[] = [];
    for (const row of ROWS) {
      const { verdict, label } = await run(row, mode);
      if (verdict === 'unintended') unintended.push(label);
      if (verdict === 'missed') missed.push(label);
    }
    const written = ROWS.filter((r) => (mode === 'model' && r.model ? r.model.want : r.want)).length;
    console.log(
      `${mode}: ${ROWS.length} rows, ${written} commands, ${unintended.length} unintended writes, ${missed.length} missed commands`,
    );
    assert.deepEqual({ unintended, missed }, { unintended: [], missed: [] });
  });
}

test('a forced fallback is answered by the local interpreter', async () => {
  const { store } = await Store.open(null);
  seed(store, MON);
  await respond(store, failing, { message: 'Fill Friday', head: 0, week: MON }, NOW);
  assert.equal(listMessages(store).at(-1)?.handledBy, 'fallback');
});
