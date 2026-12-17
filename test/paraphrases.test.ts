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
import { attempt, ROWS, type Row } from './paraphrases';

// Every row of the paraphrase table, through each way a message can be read. Each must write
// exactly the permitted diff or nothing at all. Failures are reported in two groups: writes the
// words didn't allow, and commands that should have landed but didn't.

const NOW = new Date(2026, 11, 16, 9);

type Mode = 'local' | 'fallback';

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

async function run(row: Row, mode: Mode) {
  const { verdict, reply } = await attempt(row, mode === 'local' ? null : failing, row.want);
  return { verdict, label: `[${mode}] ${row.message} -> "${reply?.text.split('\n')[0] ?? ''}"` };
}

for (const mode of ['local', 'fallback'] as const) {
  test(`paraphrase table, ${mode}: exactly the permitted diff or nothing`, async () => {
    const unintended: string[] = [];
    const missed: string[] = [];
    for (const row of ROWS) {
      const { verdict, label } = await run(row, mode);
      if (verdict === 'unintended') unintended.push(label);
      if (verdict === 'missed') missed.push(label);
    }
    const written = ROWS.filter((r) => r.want).length;
    console.log(
      `${mode}: ${ROWS.length} rows, ${written} commands, ${unintended.length} unintended writes, ${missed.length} missed commands`,
    );
    assert.deepEqual({ unintended, missed }, { unintended: [], missed: [] });
  });
}

test('a forced fallback is answered by the local interpreter', async () => {
  const { store } = await Store.open(null);
  seed(store, MON);
  await respond(store, failing, { message: 'Sort out Friday', head: 0, week: MON }, NOW);
  assert.equal(listMessages(store).at(-1)?.handledBy, 'fallback');
});
