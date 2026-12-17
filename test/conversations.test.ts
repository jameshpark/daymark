import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weekDates } from '../src/domain/dates';
import { coverageOn } from '../src/scheduler/coverage';
import { scheduleView } from '../src/server/views';
import { conversation } from './conversation';
import { MON } from './fixtures';

// Whole conversations, held to the state after every step: what is waiting, what is written.

test('"cancel" sets aside the waiting preview even after a question in between', async () => {
  const c = await conversation();
  const before = c.world();
  const swap = await c.say('Swap Jordan and Priya on Tuesday');
  assert.equal(swap.text, 'Swaps Jordan and Priya on Tue Dec 15');
  assert.equal(c.pending()?.id, swap.id);

  const read = await c.say("Who's working Friday evening?");
  assert.match(read.text, /^Fri Dec 18 evening\n/);
  assert.equal(c.pending()?.id, swap.id);

  const cancelled = await c.say('cancel');
  assert.equal(cancelled.text, 'Cancelled: Swapped Jordan and Priya on Tue Dec 15. Nothing changed.');
  assert.equal(cancelled.details.cancels, swap.id);
  assert.equal(c.pending(), null);
  assert.equal(c.head(), 0);
  assert.deepEqual(c.world(), before);
});

test('"never mind" with nothing waiting says so and leaves the applied change for Undo', async () => {
  const c = await conversation();
  await c.say('Swap Jordan and Priya on Tuesday');
  c.apply();
  const after = c.world();
  assert.equal(c.head(), 1);

  await c.say("Who's working Tuesday?");
  const reply = await c.say('never mind');
  assert.equal(
    reply.text,
    'No preview is waiting, so there\'s nothing to cancel. Applied changes stay until you undo them: Undo takes back "Swapped Jordan and Priya on Tue Dec 15".',
  );
  assert.equal(reply.change, null);
  assert.equal(c.head(), 1);
  assert.equal(c.undo(), 'Swapped Jordan and Priya on Tue Dec 15');
  assert.deepEqual(c.world(), after);

  assert.equal((await c.say('cancel that')).change, null);
  assert.equal(c.head(), 1);
});

const THURSDAY = new Date(2026, 11, 17, 9);

test('a rule changed on Thursday leaves Monday to Wednesday as they were', async () => {
  const c = await conversation(null, THURSDAY);
  const dayCna = (date: string) =>
    coverageOn(c.world(), date).find((x) => x.shift === 'day' && x.role === 'CNA')?.rule.total;
  const preview = await c.say('Every day needs 3 CNAs on day shift');
  assert.equal(
    preview.text,
    'Day CNA 2 → 3 every day, from Thu Dec 17 on · this week: adds 4 CNA posts, 4 open',
  );
  assert.deepEqual(preview.details.notes, [
    'Takes effect Thu Dec 17; days before it keep what they needed.',
    'Dec 14 – 20: adds 4 CNA posts, 4 open.',
    'Dec 21 – 27: adds 7 CNA posts, 7 open.',
    'Every week after changes the same way.',
  ]);
  c.apply();
  assert.deepEqual(weekDates(MON).map(dayCna), [2, 2, 2, 3, 3, 3, 3]);
  assert.deepEqual(weekDates('2026-12-21').map(dayCna), [3, 3, 3, 3, 3, 3, 3]);
  // Days already past show what was worked, and nothing on them is a fill target.
  const view = scheduleView(c.store, null, '2026-12-17');
  assert.equal(
    view.cells.filter((x) => x.date < '2026-12-17').reduce((n, x) => n + x.openSkilled + x.openGeneral, 0),
    0,
  );
  const fill = await c.say('Fill all open shifts');
  assert.ok(fill.details.proposal?.diff.added.every((a) => a.date >= '2026-12-17'));

  // Undo takes the rule back whole.
  await c.say('Undo');
  assert.deepEqual(weekDates('2026-12-21').map(dayCna), [2, 2, 2, 2, 2, 2, 2]);
  assert.equal(c.world().rules.length, 49);
});

test('a rule that drops a post says it removes a requirement, and the week never counts it as filled', async () => {
  const c = await conversation(null, THURSDAY);
  const preview = await c.say('Sunday day needs 0 RNs');
  assert.equal(
    preview.text,
    'Day RN 1 → 0 every Sunday, from Thu Dec 17 on · this week: removes 1 required RN post (1 open)',
  );
  c.apply();
  const view = scheduleView(c.store, null, '2026-12-17');
  const future = view.cells.filter((x) => x.date >= '2026-12-17');
  assert.deepEqual(
    {
      booked: future.reduce((n, x) => n + x.assigned.length - x.over, 0),
      open: future.reduce((n, x) => n + x.openSkilled + x.openGeneral, 0),
      removed: view.removed,
    },
    { booked: 33, open: 2, removed: 1 },
  );
  // Next week was never asked for it, so nothing reads as removed there.
  assert.equal(scheduleView(c.store, '2026-12-21', '2026-12-17').removed, 0);
});
