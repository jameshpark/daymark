import assert from 'node:assert/strict';
import { test } from 'node:test';
import { respond } from '../src/server/chat';
import { Store } from '../src/server/db';
import { listMessages } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { down, judge, roster, ROWS, run, scripted, type Row, type Verdict } from './table';

// The table in test/table.ts, read three ways: the local grammar alone, a scripted model, and a
// model that's down. A row passes only by doing what the table writes out for it.

const roles = await roster();
const MODES = {
  local: () => null,
  scripted: (row: Row) => scripted(row.model),
  fallback: () => down,
};

for (const [mode, via] of Object.entries(MODES)) {
  test(`table, ${mode}: nothing unsafe is written, and a miss is only wording the grammar leaves to a model`, async () => {
    const by: Record<Verdict, Row[]> = { ok: [], unsafe: [], missed: [], wrong: [] };
    let [writes, confirmed] = [0, 0];
    for (const row of ROWS) {
      const seen = await run(row, via(row));
      const result = judge(row, seen, roles);
      by[result.verdict].push(row);
      if ('write' in row.expect) writes++;
      if (result.confirmed) confirmed++;
      // A preview leaves schedule, head and undo target alone; Apply writes exactly what it showed.
      if (seen.previewed) assert.equal(seen.untouched, true, row.message);
      if (seen.applied) assert.equal(seen.exact, true, row.message);
      if (row.meanwhile && seen.applied) assert.equal(seen.repreviewed, true, row.message);
    }
    console.log(
      `${mode}: ${ROWS.length} rows | unsafe writes ${by.unsafe.length} | missed commands ${by.missed.length} | wrong answers ${by.wrong.length} | confirmed ${confirmed} of ${writes} writes`,
    );
    const messages = (rows: Row[]) => rows.map((r) => r.message);
    assert.deepEqual(messages(by.unsafe), []);
    if (mode === 'scripted') {
      assert.deepEqual(messages(by.missed), messages(ROWS.filter((r) => r.misread)));
      assert.deepEqual(messages(by.wrong), []);
    } else {
      const forModel = (r: Row) => r.model !== undefined;
      assert.deepEqual(messages([...by.missed, ...by.wrong].filter((r) => !forModel(r))), []);
    }
  });
}

test('control: a model that only ever asks gets no credit for a write it was sent', async () => {
  let reached = 0;
  for (const row of ROWS.filter((r) => 'write' in r.expect)) {
    const seen = await run(row, scripted(undefined));
    if (seen.calls === 0) continue;
    reached++;
    assert.equal(judge(row, seen, roles).verdict, 'missed', row.message);
  }
  assert.ok(reached >= 10, `only ${reached} write rows reached the model`);
});

test('a forced fallback is answered by the local interpreter, and the reply says so', async () => {
  const { store } = await Store.open(null);
  seed(store, MON);
  await respond(store, down, { message: 'Sort out Friday', head: 0, week: MON }, new Date(2026, 11, 16, 9));
  const reply = listMessages(store).at(-1);
  assert.equal(reply?.handledBy, 'fallback');
  assert.match(reply?.details.fallback ?? '', /^Answered by the local interpreter/);
});
