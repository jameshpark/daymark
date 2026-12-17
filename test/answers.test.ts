import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageView } from '../src/domain/api';
import { execute } from '../src/server/operations';
import { conversation } from './conversation';
import { MON } from './fixtures';

// A yes, a no or a change of mind lands on the one post it's about, however it arrives.

const ctx = { today: '2026-12-16', week: MON, from: MON, hour: 9, rate: null, opened: [] };
const SUN = '2026-12-20';

const rows = (reply: MessageView) => {
  const diff = reply.details.proposal?.diff;
  if (!diff) return [];
  return [
    ...diff.removed.map((a) => `-${a.staffId} ${a.date} ${a.shift} ${a.role}`),
    ...diff.added.map((a) => `+${a.staffId} ${a.date} ${a.shift} ${a.role}`),
    ...diff.offers.map((o) => `offer ${o.staffId} ${o.post.date} ${o.post.shift} ${o.before}->${o.after}`),
  ];
};

async function ninaBookedSunday() {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  await c.say('Nina agreed to work Sunday day');
  c.apply();
  assert.ok(c.shifts('nina-shah').includes(`${SUN} day RN`));
  return c;
}

const offersOf = (c: Awaited<ReturnType<typeof conversation>>, staffId: string) =>
  c
    .world()
    .offers.filter((o) => o.staffId === staffId)
    .map((o) => `${o.post.date} ${o.post.shift} ${o.status}`);

test('a no after agreeing and being booked takes them off the post, as a call-out, with the no recorded', async () => {
  const c = await ninaBookedSunday();
  const late = await c.say('Nina said no to Sunday day');
  assert.deepEqual(rows(late), [`-nina-shah ${SUN} day RN`, `offer nina-shah ${SUN} day agreed->declined`]);
  assert.match(
    late.details.notes?.[0] ?? '',
    /Nina Shah said no to Sun Dec 20 day RN after being booked on it/,
  );
  const applied = c.apply();
  // The people to ask are listed after the reply, so it ends on the line that introduces them.
  assert.match(
    applied.text,
    /^Nina Shah said no to Sun Dec 20 day RN after being booked on it.*fewest people first:$/,
  );
  assert.ok(!c.shifts('nina-shah').includes(`${SUN} day RN`));
  assert.deepEqual(offersOf(c, 'nina-shah'), [`${SUN} day declined`]);
});

test('a no by the ask id while they hold the post is the same late no as the typed one', async () => {
  const c = await conversation();
  await c.say('I asked Lily about Thursday day');
  c.apply();
  await c.say('Put Lily on Thursday day');
  c.apply();
  const [offer] = c.world().offers.filter((o) => o.staffId === 'lily-chen');
  assert.ok(offer);
  const byId = execute('declined', { staff: 'Lily Chen', offer: offer.id }, c.world(), ctx);
  const typed = execute('declined', { staff: 'Lily Chen', date: '2026-12-17', shift: 'day' }, c.world(), ctx);
  assert.equal(byId.kind, 'write');
  assert.deepEqual(byId, typed);
  assert.deepEqual(
    byId.kind === 'write' ? byId.edit.remove.map((a) => `${a.staffId} ${a.date} ${a.shift}`) : [],
    ['lily-chen 2026-12-17 day'],
  );
  assert.deepEqual(byId.kind === 'write' ? byId.edit.offers.map((o) => `${o.before}->${o.after}`) : [], [
    'asked->declined',
  ]);
});

test('a change of mind turns the last answer around, and with no answer yet it asks which way', async () => {
  const c = await conversation();
  await c.say('I asked Nina about Sunday day');
  c.apply();
  const unsure = await c.say('Nina changed her mind');
  assert.equal(unsure.details.proposal, undefined);
  assert.equal(
    unsure.text,
    "No change made. Nina hasn't answered about Sun Dec 20 day RN yet. Did Nina say yes or no?",
  );
  assert.deepEqual(
    unsure.details.choices?.map((x) => x.label),
    ['Nina agreed', 'Nina said no'],
  );
  const yes = await c.press(unsure, 'Nina agreed');
  assert.deepEqual(rows(yes), [`+nina-shah ${SUN} day RN`, `offer nina-shah ${SUN} day asked->agreed`]);
  c.apply();

  const flipped = await c.say('Nina changed her mind');
  assert.deepEqual(rows(flipped), [
    `-nina-shah ${SUN} day RN`,
    `offer nina-shah ${SUN} day agreed->declined`,
  ]);
  c.apply();
  assert.ok(!c.shifts('nina-shah').includes(`${SUN} day RN`));
  assert.deepEqual(offersOf(c, 'nina-shah'), [`${SUN} day declined`]);

  const none = await c.say('Kevin changed his mind');
  assert.match(none.text, /Kevin \w+ has no answer on record to change/);
});

test("a typed answer to an ask just drafted answers that ask's post", async () => {
  const c = await conversation();
  const draft = await c.say('Ask Nina to work Sunday day');
  assert.equal(draft.details.outreach?.post.date, SUN);
  const yes = await c.say('Nina agreed');
  assert.deepEqual(rows(yes), [`+nina-shah ${SUN} day RN`, `offer nina-shah ${SUN} day null->agreed`]);
  c.cancel();

  await c.say('Ask Nina to work Sunday day');
  const no = await c.say('Nina said no');
  assert.deepEqual(rows(no), [`offer nina-shah ${SUN} day null->declined`]);
  c.apply();
  assert.deepEqual(offersOf(c, 'nina-shah'), [`${SUN} day declined`]);
  assert.ok(!c.shifts('nina-shah').includes(`${SUN} day RN`));
});
