import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import initSqlJs from 'sql.js';
import { clockFor } from '../src/server/clock';
import { Store } from '../src/server/db';
import { insertAssignment, insertStaff, loadWorld, saveOffer, saveRule } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON, person } from './fixtures';

async function withTeam(path: string | null = null) {
  const { store } = await Store.open(path);
  store.transaction(() => {
    insertStaff(store, person('ana', { skills: ['memory_care'] }));
    insertStaff(store, person('bo', { roles: ['CNA', 'MED_TECH'] }));
  });
  return store;
}

const post = { date: MON, shift: 'day' as const, role: 'CNA' as const, skill: null, reason: 'test' };

test('the database refuses a second shift for the same person on the same day', async () => {
  const store = await withTeam();
  insertAssignment(store, { ...post, staffId: 'ana' });
  assert.throws(() => insertAssignment(store, { ...post, shift: 'night', staffId: 'ana' }), /UNIQUE/);
});

test('the database keeps one ask per person and exact post, a post with no certification included', async () => {
  const store = await withTeam();
  const ask = { id: null, staffId: 'ana', post: { ...post }, before: null, after: 'asked' as const };
  saveOffer(store, ask);
  assert.throws(() => saveOffer(store, { ...ask, after: 'declined' }), /UNIQUE/);
  saveOffer(store, { ...ask, post: { ...post, skill: 'memory_care' } });
  saveOffer(store, { ...ask, staffId: 'bo' });
});

test('the database refuses a role or certification the person does not hold', async () => {
  const store = await withTeam();
  assert.throws(() => insertAssignment(store, { ...post, role: 'RN', staffId: 'ana' }), /FOREIGN KEY/);
  assert.throws(
    () => insertAssignment(store, { ...post, skill: 'memory_care', staffId: 'bo' }),
    /FOREIGN KEY/,
  );
  insertAssignment(store, { ...post, role: 'MED_TECH', staffId: 'bo' });
  insertAssignment(store, { ...post, skill: 'memory_care', staffId: 'ana' });
});

test('the database refuses a skilled subset larger than its total', async () => {
  const store = await withTeam();
  const rule = {
    weekday: 6,
    from: MON,
    shift: 'day' as const,
    role: 'CNA' as const,
    skill: 'memory_care' as const,
  };
  assert.throws(() => saveRule(store, { ...rule, total: 1, skilled: 2 }), /CHECK/);
  assert.throws(() => saveRule(store, { ...rule, total: 2, skilled: 0 }), /CHECK/);
  saveRule(store, { ...rule, total: 3, skilled: 1 });
});

test('an undo must name the change it reverts, and only once', async () => {
  const store = await withTeam();
  const change = (kind: string, reverts: number | null) =>
    store.run("INSERT INTO change (at, kind, summary, diff, reverts) VALUES ('now', ?, 's', '{}', ?)", [
      kind,
      reverts,
    ]);
  const edit = change('edit', null);
  assert.throws(() => change('undo', null), /CHECK/);
  assert.throws(() => change('edit', edit), /CHECK/);
  change('undo', edit);
  assert.throws(() => change('undo', edit), /UNIQUE/);
});

test('a failed transaction leaves nothing behind', async () => {
  const store = await withTeam();
  assert.throws(() =>
    store.transaction(() => {
      insertAssignment(store, { ...post, staffId: 'ana' });
      insertAssignment(store, { ...post, staffId: 'ana', shift: 'night' });
    }),
  );
  assert.deepEqual(loadWorld(store).assignments, []);
});

test('rows survive a reopen, and a failed disk write rolls memory back to the saved file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daymark-'));
  const path = join(dir, 'db.sqlite');
  const store = await withTeam(path);
  store.transaction(() => insertAssignment(store, { ...post, staffId: 'ana' }));

  chmodSync(dir, 0o500);
  try {
    assert.throws(() =>
      store.transaction(() => insertAssignment(store, { ...post, date: '2026-12-15', staffId: 'bo' })),
    );
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.equal(loadWorld(store).assignments.length, 1);

  const { store: reopened, created } = await Store.open(path);
  assert.equal(created, false);
  const world = loadWorld(reopened);
  assert.deepEqual(
    world.staff.map((s) => [s.id, s.roles, s.skills]),
    [
      ['ana', ['CNA'], ['memory_care']],
      ['bo', ['CNA', 'MED_TECH'], []],
    ],
  );
  assert.deepEqual(
    world.assignments.map((a) => a.staffId),
    ['ana'],
  );
});

test('a seeded demo keeps its Wednesday as today unless the real clock is asked for', async () => {
  const { store } = await Store.open(null);
  seed(store, MON);
  assert.deepEqual(clockFor(store, {})(), new Date(2026, 11, 16, 9));
  const before = Date.now();
  assert.ok(clockFor(store, { DAYMARK_CLOCK: 'real' })().getTime() >= before);
});

test('a database file from an older schema is refused with how to start over', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'daymark-')), 'db.sqlite');
  const SQL = await initSqlJs();
  writeFileSync(path, new SQL.Database().export());
  await assert.rejects(Store.open(path), /older version of Daymark\. npm run reset/);
});
