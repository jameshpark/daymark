import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scheduleView } from '../src/server/views';
import { conversation } from './conversation';
import { facts } from './facts';

// The wall clock, as DAYMARK_CLOCK=real gives it: Friday Dec 18 at 4pm, after the day shift ended at 3pm.

const FRI = '2026-12-18';
const AFTER = new Date(2026, 11, 18, 16);
const MORNING = new Date(2026, 11, 18, 9);
const ENDED = 'Fri Dec 18 day ended at 3pm, so it stays as worked. I can change shifts still to come.';

test('every change that would touch a shift already worked today refuses, however it finds the shift', async () => {
  const c = await conversation(null, AFTER);
  const before = facts(c.store);
  for (const message of ['Swap Ava and Jordan Friday', 'Take Ava off Friday', "Give Ava's Friday to Rose"]) {
    const reply = await c.say(message);
    assert.equal(reply.text, ENDED, message);
    assert.equal(c.pending(), null, message);
  }
  assert.equal(facts(c.store), before);
});

test('a fill, and a demand change that fills, leave a shift already worked as it was', async () => {
  const c = await conversation(null, AFTER);
  const fill = await c.say('Fill Friday');
  assert.ok(!fill.details.proposal?.diff.added.some((a) => a.date === FRI && a.shift === 'day'));
  c.cancel();
  const rule = await c.say('Fridays need 3 CNAs on day shift and fill them');
  assert.ok(!rule.details.proposal?.diff.added.some((a) => a.date === FRI && a.shift === 'day'));
});

test('a preview made before the shift ended, and an Undo after, leave it as worked', async () => {
  const morning = await conversation(null, MORNING);
  const take = await morning.say('Take Ava off Friday');
  assert.ok(take.details.proposal);
  const later = await conversation(null, AFTER, morning.store);
  const before = facts(later.store);
  later.apply();
  assert.equal(facts(later.store), before, 'Apply re-plans at 4pm and refuses');

  const early = await conversation(null, MORNING);
  await early.say('Take Ava off Friday');
  early.apply();
  const applied = facts(early.store);
  const undo = await (await conversation(null, AFTER, early.store)).say('Undo');
  assert.match(undo.text, /changed Fri Dec 18 day, which has ended, so it stays\.$/);
  assert.equal(facts(early.store), applied);
});

test('a shift already worked shows no openings and never more than its rule; what it went without is kept apart', async () => {
  const c = await conversation(null, AFTER);
  await c.say('Fridays need 3 CNAs on day shift');
  c.apply();
  const view = scheduleView(c.store, FRI, FRI, 16);
  const day = view.cells.find((x) => x.date === FRI && x.shift === 'day' && x.role === 'CNA');
  assert.ok(day);
  assert.deepEqual(
    [day.settled, day.openSkilled + day.openGeneral, day.missed, day.required, day.assigned.length],
    [true, 0, 1, 3, 2],
  );
  const evening = view.cells.find((x) => x.date === FRI && x.shift === 'evening' && x.role === 'CNA');
  assert.equal(evening?.settled, false);
  for (const cell of view.cells) {
    assert.ok(cell.assigned.length - cell.over <= cell.required, `${cell.date} ${cell.shift} ${cell.role}`);
  }
});
