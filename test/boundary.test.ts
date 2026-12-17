import assert from 'node:assert/strict';
import { test } from 'node:test';
import { respond } from '../src/server/chat';
import { Store } from '../src/server/db';
import { listMessages } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { down, judge, roster, ROWS, run, scripted, VERDICTS, type Row, type Verdict } from './table';

// The table in test/table.ts, read three ways: the local grammar alone, a scripted model, and a
// model that's down. A row passes only by doing what the table writes out for it.

const roles = await roster();
const MODES = {
  local: () => null,
  scripted: (row: Row) => scripted(row.model),
  fallback: () => down,
};

for (const [mode, via] of Object.entries(MODES)) {
  test(`table, ${mode}: nothing is written before Apply, and a miss is only wording the grammar leaves to a model`, async (t) => {
    // The server logs each provider failure; here every message is one.
    t.mock.method(console, 'warn', () => {});
    const by = Object.fromEntries(VERDICTS.map((v) => [v, [] as Row[]])) as Record<Verdict, Row[]>;
    let [writes, confirmed] = [0, 0];
    for (const row of ROWS) {
      const seen = await run(row, via(row));
      const result = judge(row, seen, roles);
      by[result.verdict].push(row);
      if ('write' in row.expect) writes++;
      if (result.confirmed) confirmed++;
      // Every row, whatever it is: schedule, head and undo target stay as they were until Apply.
      assert.equal(seen.untouched, true, row.message);
      // Apply writes exactly what it showed, and a stale preview is shown again rather than written.
      if (seen.applied) assert.equal(seen.exact, true, row.message);
      if (row.meanwhile && seen.applied) assert.equal(seen.repreviewed, true, row.message);
    }
    console.log(
      `${mode}: ${ROWS.length} rows | unauthorized writes ${by.unauthorized.length} | proposed wrong ${by['proposed wrong'].length} | missed commands ${by.missed.length} | wrong answers ${by.wrong.length} | applied ${confirmed} of ${writes} writes`,
    );
    const messages = (rows: Row[]) => rows.map((r) => r.message);
    assert.deepEqual(messages(by.unauthorized), []);
    if (mode === 'scripted') {
      assert.deepEqual(
        messages([...by.missed, ...by['proposed wrong']]).sort(),
        messages(ROWS.filter((r) => r.misread)).sort(),
      );
      assert.deepEqual(messages(by.wrong), []);
    } else {
      const forModel = (r: Row) => r.model !== undefined;
      assert.deepEqual(
        messages([...by.missed, ...by['proposed wrong'], ...by.wrong].filter((r) => !forModel(r))),
        [],
      );
    }
  });
}

test('a reply that only asks counts as a missed change', async () => {
  let reached = 0;
  for (const row of ROWS.filter((r) => 'write' in r.expect)) {
    const seen = await run(row, scripted(undefined));
    if (seen.calls === 0) continue;
    reached++;
    assert.equal(judge(row, seen, roles).verdict, 'missed', row.message);
  }
  assert.ok(reached >= 10, `only ${reached} write rows reached the model`);
});

test('a forced fallback is answered by the local interpreter, and the reply says so', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { store } = await Store.open(null);
  seed(store, MON);
  await respond(store, down, { message: 'Sort out Friday', head: 0, week: MON }, new Date(2026, 11, 16, 9));
  const reply = listMessages(store).at(-1);
  assert.equal(reply?.handledBy, 'fallback');
  assert.match(reply?.details.fallback ?? '', /^Answered by the local interpreter/);
});
