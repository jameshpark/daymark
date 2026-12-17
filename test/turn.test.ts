import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Edit, World } from '../src/domain/model';
import { planCallout, planSwap } from '../src/scheduler/plans';
import { execute, OPERATIONS } from '../src/server/operations';
import { Store } from '../src/server/db';
import * as repo from '../src/server/repo';
import { runTurn, STALE_REPLY, type Outcome } from '../src/server/turn';
import { MON, person } from './fixtures';

const TUE = '2026-12-15';
const ana = person('ana');
const bo = person('bo');

async function openTeam(path: string | null = null) {
  const { store } = await Store.open(path);
  store.transaction(() => {
    for (const s of [ana, bo]) repo.insertStaff(store, s);
    repo.insertAssignment(store, {
      date: TUE,
      shift: 'day',
      role: 'CNA',
      skill: null,
      staffId: 'ana',
      reason: 'Seeded',
    });
    repo.insertAssignment(store, {
      date: TUE,
      shift: 'evening',
      role: 'CNA',
      skill: null,
      staffId: 'bo',
      reason: 'Seeded',
    });
  });
  return store;
}

const blank: Edit = {
  add: [],
  remove: [],
  absences: [],
  absencesRemoved: [],
  rules: [],
  overrides: [],
  availability: [],
  offers: [],
};
const addOn = (date: string, staffId: string): Edit => ({
  ...blank,
  add: [{ date, shift: 'night', role: 'CNA', skill: null, staffId, reason: 'test' }],
});
const write = (summary: string, edit: Edit): Outcome => ({
  kind: 'write',
  summary,
  does: summary,
  edit,
  text: summary,
  notes: [],
});
const send = (store: Store, message: string, outcome: Outcome | ((w: World) => Outcome)) =>
  runTurn(store, { message, head: repo.headChange(store), handledBy: 'local' }, (world) =>
    typeof outcome === 'function' ? outcome(world) : outcome,
  );
const snapshot = (store: Store) => {
  const { assignments, absences, rules } = repo.loadWorld(store);
  return { assignments, absences, rules };
};

test('a write commits one change with its card, and moves the head', async () => {
  const store = await openTeam();
  const reply = send(
    store,
    'Ana works Monday night',
    write('Ana Test on Mon Dec 14 night', addOn(MON, 'ana')),
  );
  assert.equal(reply.ok, true);
  assert.equal(reply.head, 1);
  assert.deepEqual(
    reply.messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Ana works Monday night'],
      ['assistant', 'Ana Test on Mon Dec 14 night'],
    ],
  );
  assert.equal(reply.messages[1]?.change?.diff.added[0]?.staffId, 'ana');
  assert.ok(repo.loadWorld(store).assignments.some((a) => a.date === MON && a.staffId === 'ana'));
});

test('if any part of an edit fails, nothing from the turn is kept', async () => {
  const store = await openTeam();
  const before = snapshot(store);
  const clash: Edit = { ...blank, add: [...addOn(MON, 'ana').add, ...addOn(TUE, 'ana').add] };
  assert.throws(() => send(store, 'two shifts on Tuesday', write('clash', clash)), /UNIQUE/);
  assert.deepEqual(snapshot(store), before);
  assert.equal(repo.headChange(store), 0);
  assert.deepEqual(repo.listMessages(store), []);
});

test('a tab that missed a change is refused without planning or writing', async () => {
  const store = await openTeam();
  send(store, 'first', write('first', addOn(MON, 'ana')));
  const before = snapshot(store);
  const reply = runTurn(store, { message: 'second', head: 0, handledBy: 'model' }, () => {
    throw new Error('planned against a stale view');
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.messages.at(-1)?.text, STALE_REPLY);
  assert.equal(reply.head, 1);
  assert.deepEqual(snapshot(store), before);
});

test('answers, refusals and empty edits do not move the head', async () => {
  const store = await openTeam();
  assert.equal(send(store, 'who works Tuesday?', { kind: 'reply', ok: true, text: 'Ana and Bo' }).ok, true);
  assert.equal(send(store, 'fire Ana', { kind: 'reply', ok: false, text: 'No.' }).ok, false);
  send(store, 'fill', write('nothing to fill', blank));
  assert.equal(repo.headChange(store), 0);
  assert.equal(repo.undoTarget(store), null);
  assert.equal(repo.listMessages(store).length, 6);
});

test('undo reverses exactly the latest edit, names it, then walks back', async () => {
  const store = await openTeam();
  const original = snapshot(store);
  send(store, 'swap', (world) => {
    const plan = planSwap(world, ana, bo, TUE);
    assert.ok(plan.ok);
    return write(plan.summary, plan.edit);
  });
  const swapped = snapshot(store);
  send(store, 'Bo Monday night', write('Bo Test on Mon Dec 14 night', addOn(MON, 'bo')));

  const first = send(store, 'undo', { kind: 'undo', today: MON, hour: 9 });
  assert.equal(first.messages.at(-1)?.text, 'Undid: Bo Test on Mon Dec 14 night.');
  assert.deepEqual(snapshot(store), swapped);

  send(store, 'undo', { kind: 'undo', today: MON, hour: 9 });
  assert.deepEqual(snapshot(store), original, 'the swap is reversed with the original row ids');

  const none = send(store, 'undo', { kind: 'undo', today: MON, hour: 9 });
  assert.equal(none.ok, false);
  assert.equal(none.messages.at(-1)?.text, "There's nothing to undo.");
});

test('undo removes an absence that came without any shift changes', async () => {
  const store = await openTeam();
  send(store, 'Ana is off Monday', (world) => {
    const plan = planCallout(world, ana, MON, MON, 'pto');
    assert.ok(plan.ok);
    assert.equal(plan.edit.remove.length, 0);
    return write(plan.summary, plan.edit);
  });
  assert.equal(repo.loadWorld(store).absences.length, 1);
  send(store, 'undo', { kind: 'undo', today: MON, hour: 9 });
  assert.deepEqual(repo.loadWorld(store).absences, []);
});

test('the transcript, cards, undo target and schedule survive a restart', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'daymark-')), 'daymark.sqlite');
  const store = await openTeam(path);
  send(store, 'Ana Monday night', write('Ana Test on Mon Dec 14 night', addOn(MON, 'ana')));
  send(store, 'who works?', { kind: 'reply', ok: true, text: 'Ana and Bo' });
  const transcript = repo.listMessages(store);
  const schedule = snapshot(store);
  store.close();

  const { store: reopened, created } = await Store.open(path);
  assert.equal(created, false);
  assert.deepEqual(repo.listMessages(reopened), transcript);
  assert.deepEqual(snapshot(reopened), schedule);
  assert.equal(repo.undoTarget(reopened)?.summary, 'Ana Test on Mon Dec 14 night');
  send(reopened, 'undo that', { kind: 'undo', today: MON, hour: 9 });
  assert.ok(!repo.loadWorld(reopened).assignments.some((a) => a.date === MON));
});

test('an operation marked read-only that returns a change throws instead of writing', async () => {
  const { store } = await Store.open(null);
  const world = repo.loadWorld(store);
  const ctx = { today: '2026-12-16', week: MON, from: MON, hour: 9, rate: null, opened: [] };
  const op = OPERATIONS.who_is_working;
  const run = op.run;
  op.run = () => ({
    kind: 'write',
    summary: 'x',
    does: 'x',
    text: 'x',
    notes: [],
    edit: {
      add: [],
      remove: [],
      absences: [],
      absencesRemoved: [],
      rules: [],
      overrides: [],
      availability: [],
      offers: [],
    },
  });
  try {
    assert.throws(() => execute('who_is_working', { dates: ['2026-12-16'] }, world, ctx), /read-only/);
  } finally {
    op.run = run;
  }
  const readOnly = Object.entries(OPERATIONS)
    .filter(([, o]) => o.readOnly)
    .map(([n]) => n);
  assert.ok(!readOnly.includes('asked') && !readOnly.includes('agreed') && !readOnly.includes('declined'));
  assert.ok(readOnly.includes('ask_staff'));
});
