import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Diff } from '../src/domain/api';
import { whoToTell } from '../src/domain/tell';
import { Store } from '../src/server/db';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { sendAndApply } from './session';

// Who has to hear about a change, read off the rows the change really wrote.

const NOW = new Date(2026, 11, 16, 9);
const TODAY = '2026-12-16';

async function demo() {
  const { store } = await Store.open(null);
  seed(store, MON);
  const staff = loadWorld(store).staff;
  return async (message: string, week = MON) => {
    const response = await sendAndApply(store, null, { message, head: headChange(store), week }, NOW);
    const diff = response.messages.at(-1)?.change?.diff;
    assert.ok(diff, message);
    return whoToTell(diff as Diff, staff, TODAY);
  };
}

const lines = (t: ReturnType<typeof whoToTell>) => t.notices.map((n) => n.line);

test('a move and its backfill: the mover hears what changed, the backfill hears about the new shift', async () => {
  const send = await demo();
  await send('Fill all open shifts');
  await send("Give Owen's Saturday night to Nina");
  const move = await send('Move Owen Brooks to Sun Dec 20 day and have Nina Shah cover the night');
  assert.deepEqual(lines(move), [
    'Owen B.: Sun Dec 20 now day 7a-3p, was night',
    'Nina S.: new shift Sun Dec 20 night 11p-7a',
  ]);
  assert.equal(
    move.notices[0]?.message,
    'Hi Owen, a change to your schedule: Sun Dec 20 now day 7a-3p, was night.',
  );
  assert.equal(move.summary, null);

  const undo = await send('Undo');
  assert.deepEqual(lines(undo), [
    'Owen B.: Sun Dec 20 now night 11p-7a, was day',
    'Nina S.: off Sun Dec 20, covered',
  ]);
});

test("a call-out tells the person they're covered and the cover about the shift, and nobody why", async () => {
  const send = await demo();
  const callout = await send('Priya called out sick Friday');
  assert.deepEqual(lines(callout), [
    'Priya R.: off Fri Dec 18, covered',
    'Ben H.: new shift Fri Dec 18 evening 3p-11p',
  ]);
  for (const n of callout.notices) assert.doesNotMatch(n.message, /sick|out sick|covering/i);
  const ben = callout.notices.find((n) => n.staffId === 'ben-hall');
  assert.doesNotMatch(ben?.message ?? '', /Priya/);
  const priya = callout.notices.find((n) => n.staffId === 'priya-rao');
  assert.doesNotMatch(priya?.message ?? '', /Ben/);
});

test('a swap tells both people their new shift', async () => {
  const send = await demo();
  const swap = await send('Swap Ava and Jordan on Friday');
  assert.deepEqual(lines(swap), [
    'Ava W.: Fri Dec 18 now evening 3p-11p, was day',
    'Jordan P.: Fri Dec 18 now day 7a-3p, was evening',
  ]);
});

test('a fill of the empty draft week reads as one line, with a message for everyone it booked', async () => {
  const send = await demo();
  const small = await send('Fill all open shifts');
  assert.deepEqual(lines(small), [
    'Anika P.: new shift Fri Dec 18 evening 3p-11p',
    'Lily C.: new shift Thu Dec 17 day 7a-3p',
  ]);
  assert.equal(small.summary, null);

  const next = await send('Fill all open shifts', '2026-12-21');
  const people = new Set(next.notices.map((n) => n.staffId));
  assert.ok(people.size > 6);
  assert.equal(next.summary, `${people.size} people have new shifts next week`);
  const one = next.notices[0]?.message ?? '';
  assert.match(
    one,
    /^Hi \w+, a change to your schedule: new shift Mon Dec 21 \w+ \S+(; new shift \w{3} Dec \d+ \w+ \S+)*\.$/,
  );
});

test('a rule change or leave with no shift on it has nobody to tell', async () => {
  const send = await demo();
  assert.deepEqual((await send('Weekends need 3 CNAs on day shift')).notices, []);
  assert.deepEqual((await send('Lily needs Thursday off')).notices, []);
});
