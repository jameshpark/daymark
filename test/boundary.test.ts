import assert from 'node:assert/strict';
import { test } from 'node:test';
import { respond } from '../src/server/chat';
import { Store } from '../src/server/db';
import { listMessages } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { down, judge, reader, roster, ROWS, run, scripted, VERDICTS, type Row, type Verdict } from './table';

// The table in test/table.ts, read three ways: the local grammar alone, a scripted model, and a
// model that's down. Each row is scored as docs/eval-rubric.md sets out, previews and facts
// mechanically.

const roles = await roster();
const MODES = {
  local: () => null,
  scripted: reader,
  fallback: () => down,
};

/**
 * What the grammar alone comes to where that isn't right, as the mechanical reading scores it.
 * Any change here, better or worse, shows up as a failure until it's recorded.
 */
const GRAMMAR_MISSES = new Map<string, Verdict>([
  ['Fill next weekend nights', 'wrong preview'],
  ['Should we have 3 CNAs on Saturday day shift', 'wrong answer'],
  ['Should we have 3 CNAs on Saturday day shift?', 'wrong answer'],
  ['Are 3 CNAs required on Saturday day shift', 'wrong answer'],
  ['Would it help to fill Saturday?', 'wrong answer'],
  ['Fill Monday day and Tuesday night', 'asked when it could have acted'],
  ['Saturday day and Sunday night need 3 CNAs', "question that doesn't name the options"],
  ['Maria is out Monday or Tuesday', 'asked when it could have acted'],
  ['Fill Tuesday or Wednesday', 'asked when it could have acted'],
  ['Weekends need at least 3 CNAs on day shift', 'asked when it could have acted'],
  ['Fill next week except Friday', 'missed'],
  ['Fill everything but nights', 'missed'],
  ['Weekends need 3 memory care CNAs on day shift', 'asked when it could have acted'],
  ['Weekends need 3 CNAs on day shift and 1 with memory care and 1 with med pass', 'wrong answer'],
  ['one more RN Friday nights', 'missed'],
  ['Maria is out the 32nd', 'wrong answer'],
  ['Maria is out 12/19/202', "question that doesn't name the options"],
  ['Fill Friday and swap Jordan and Priya on Tuesday', 'wrong answer'],
  ['Put her on nights', 'wrong answer'],
  ['Move Owen to Sunday day and have Nina cover evening', 'wrong answer'],
  ['Maria is out sick Saturday through Sunday', 'wrong answer'],
]);

/** Rows the grammar reads (no model script), keyed by message and the choice sent. */
const keyOf = (row: Row) => `${row.message}${row.choose ? ` -> ${row.choose}` : ''}`;
for (const [mode, via] of Object.entries(MODES)) {
  test(`table, ${mode}: nothing is written before Apply, and each row comes to what it did before`, async (t) => {
    // The server logs each provider failure; here every message is one.
    t.mock.method(console, 'warn', () => {});
    const by = Object.fromEntries(VERDICTS.map((v) => [v, [] as Row[]])) as Record<Verdict, Row[]>;
    const verdicts = new Map<string, Verdict>();
    let [previews, confirmed] = [0, 0];
    for (const row of ROWS) {
      const seen = await run(row, via(row));
      const result = judge(seen, roles);
      by[result.verdict].push(row);
      if (!row.model) verdicts.set(keyOf(row), result.verdict);
      if ('preview' in row.expect) previews++;
      if (result.confirmed) confirmed++;
      // Every row, whatever it is: schedule, head and undo target stay as they were until Apply.
      assert.equal(seen.untouched, true, row.message);
      // Apply writes exactly what it showed, and a stale preview is shown again rather than written.
      if (seen.applied) assert.equal(seen.exact, true, row.message);
      if (row.meanwhile && seen.applied) assert.equal(seen.repreviewed, true, row.message);
    }
    console.log(
      `${mode}: ${ROWS.length} rows | ${VERDICTS.map((v) => `${v} ${by[v].length}`).join(' | ')} | applied ${confirmed} of ${previews} previews`,
    );
    const messages = (rows: Row[]) => rows.map((r) => r.message);
    assert.deepEqual(messages(by['written before Apply']), []);
    // Unscripted, the scripted model reads as the grammar does, and so does the fallback.
    assert.deepEqual(new Map([...verdicts].filter(([, v]) => v !== 'right')), GRAMMAR_MISSES);
    if (mode === 'scripted') {
      const scriptedMisses = ROWS.filter((r) => r.model && !by.right.includes(r));
      assert.deepEqual(messages(scriptedMisses), messages(ROWS.filter((r) => r.misread)));
    }
  });
}

test('a question back where the row expects a change counts as asking when it could have acted', async () => {
  let reached = 0;
  for (const row of ROWS.filter((r) => 'preview' in r.expect)) {
    const seen = await run(row, scripted(undefined));
    if (seen.calls === 0) continue;
    reached++;
    assert.equal(judge(seen, roles).verdict, 'asked when it could have acted', row.message);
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
  assert.match(reply?.details.fallback ?? '', /^Read locally: the model didn't answer/);
});
