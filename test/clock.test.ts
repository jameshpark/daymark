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

test('a shift already worked shows no openings and never more than its rule', async () => {
  const c = await conversation(null, AFTER);
  // A weekly change whose first shift has ended starts with the next one, so the record keeps what it needed.
  assert.match(
    (await c.say('Fridays need 3 CNAs on day shift')).text,
    /^Day CNA 2 → 3 every Friday, from Fri Dec 25 on/,
  );
  c.apply();
  const view = scheduleView(c.store, FRI, FRI, 16);
  const day = view.cells.find((x) => x.date === FRI && x.shift === 'day' && x.role === 'CNA');
  assert.ok(day);
  assert.deepEqual(
    [day.settled, day.openSkilled + day.openGeneral, day.missed, day.required, day.assigned.length],
    [true, 0, 0, 2, 2],
  );
  const evening = view.cells.find((x) => x.date === FRI && x.shift === 'evening' && x.role === 'CNA');
  assert.equal(evening?.settled, false);
  for (const cell of view.cells) {
    assert.ok(cell.assigned.length - cell.over <= cell.required, `${cell.date} ${cell.shift} ${cell.role}`);
  }
});

test('a need for a shift that has ended is refused, and reads of today agree with the grid', async () => {
  const c = await conversation(null, AFTER);
  const before = facts(c.store);
  assert.equal((await c.say('This Friday day shift needs 4 CNAs')).text, ENDED);
  assert.equal(c.pending(), null);
  assert.equal(facts(c.store), before);
  const today = (await c.say('Who is working Friday?')).text;
  assert.match(today, /^Fri Dec 18\nDay: /);
  assert.doesNotMatch(today.split('\n')[1] ?? '', /open/);
});

test('changing a day whose shift has ended names that shift, whatever else would stop it', async () => {
  const c = await conversation(null, AFTER);
  for (const message of ['Take Ava off Friday and find cover', 'Swap Ava and Jordan on Friday']) {
    assert.equal((await c.say(message)).text, ENDED, message);
  }
  // Nobody free to take Maria's certified post, and Priya never works Thursday evenings: the ended shift is still the reason.
  const evening = await conversation(null, new Date(2026, 11, 17, 18, 34));
  for (const message of ['Take Maria off Thursday and find cover', 'Swap Maria and Priya on Thursday']) {
    assert.equal(
      (await evening.say(message)).text,
      'Thu Dec 17 day ended at 3pm, so it stays as worked. I can change shifts still to come.',
      message,
    );
  }
});

test("last night is underway before 7am: it isn't the record yet, and Undo can still reach it", async () => {
  const c = await conversation(null, new Date(2026, 11, 16, 2));
  assert.deepEqual(
    [
      (await c.say('Who is on shift right now?')).text.split('\n')[0],
      (await c.say('Take Kevin off Dec 15 night')).text,
    ],
    ['Tue Dec 15 night', "Noah takes Kevin's Tue Dec 15 night"],
  );
  c.apply();
  assert.equal((await c.say('Undo')).text, "Undid: Noah took Kevin's Tue Dec 15 night.");
  const later = await conversation(null, new Date(2026, 11, 16, 8), c.store);
  assert.equal(
    (await later.say('Take Kevin off Dec 15 night')).text,
    'Tue Dec 15 is past, so it stays as worked. I can change today and later.',
  );
});
