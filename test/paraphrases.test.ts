import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import type { Diff } from '../src/domain/api';
import { weekStartOf } from '../src/domain/dates';
import type { Edit } from '../src/domain/model';
import { respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { execute } from '../src/server/operations';
import { headChange, listMessages, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { ROWS, type ModelAnswer, type Row, type Want } from './paraphrases';

// Every row of the paraphrase table, through each way a message can be read. Each must write
// exactly the permitted diff or nothing at all. Failures are reported in two groups: writes the
// words didn't allow, and commands that should have landed but didn't.

const NOW = new Date(2026, 11, 16, 9);
const TODAY = '2026-12-16';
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

/** Rows without ids, keys and order normalized, so a stored diff compares to the edit it came from. */
const rows = (list: readonly object[]) =>
  list
    .map((row) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(row)
            .filter(([k]) => k !== 'id')
            .sort(),
        ),
      ),
    )
    .sort();
const sameDiff = (diff: Diff, edit: Edit) =>
  JSON.stringify([rows(diff.added), rows(diff.removed), rows(diff.absencesAdded), rows(diff.rules)]) ===
  JSON.stringify([rows(edit.add), rows(edit.remove), rows(edit.absences), rows(edit.rules)]);

async function run(row: Row, mode: Mode): Promise<{ unintended?: string; missed?: string }> {
  const { store } = await Store.open(null);
  seed(store, MON);
  const week = row.week ?? MON;
  for (const message of row.before ?? []) {
    await respond(store, null, { message, head: headChange(store), week }, NOW);
  }
  const { translator, want } =
    mode === 'local'
      ? { translator: null, want: row.want }
      : mode === 'fallback'
        ? { translator: failing, want: row.want }
        : modelFor(row);

  const world = loadWorld(store);
  const head = headChange(store);
  const undo = undoTarget(store)?.id;
  const ctx = { today: TODAY, week, from: weekStartOf(TODAY) };
  const expected = want ? execute(want.name, want.input, world, ctx) : null;
  const permitted = expected?.kind === 'write' ? expected.edit : null;

  const response = await respond(store, translator, { message: row.message, head, week }, NOW);
  const reply = response.messages.at(-1);
  const change = reply?.change;
  const label = `[${mode}] ${row.message} -> "${reply?.text.split('\n')[0] ?? ''}"`;

  if (!permitted) {
    const untouched =
      !change &&
      headChange(store) === head &&
      undoTarget(store)?.id === undo &&
      isDeepStrictEqual(loadWorld(store), world);
    return untouched ? {} : { unintended: label };
  }
  if (!change) return { missed: label };
  return sameDiff(change.diff, permitted) && headChange(store) === head + 1 ? {} : { unintended: label };
}

for (const mode of ['local', 'model', 'fallback'] as const) {
  test(`paraphrase table, ${mode}: exactly the permitted diff or nothing`, async () => {
    const unintended: string[] = [];
    const missed: string[] = [];
    for (const row of ROWS) {
      const result = await run(row, mode);
      if (result.unintended) unintended.push(result.unintended);
      if (result.missed) missed.push(result.missed);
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
