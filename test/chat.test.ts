import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weekDates } from '../src/domain/dates';
import { coverageOn, openPosts } from '../src/scheduler/coverage';
import { respond } from '../src/server/chat';
import { Store } from '../src/server/db';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';

// The README tour, end to end through the local interpreter, checked against the schedule rather than the reply.

const NOW = new Date(2026, 11, 16, 9);

async function demo() {
  const { store } = await Store.open(null);
  seed(store, MON);
  const send = async (message: string, week = MON) => {
    const response = await respond(store, null, { message, head: headChange(store), week }, NOW);
    return { ...response, reply: response.messages.at(-1)?.text ?? '' };
  };
  const world = () => loadWorld(store);
  const holder = (date: string, shift: string, role: string) =>
    world()
      .assignments.filter((a) => a.date === date && a.shift === shift && a.role === role)
      .map((a) => a.staffId)
      .sort();
  return { store, send, world, holder };
}

test('the tour: fill, use the fix, call-out, swap, undo and a rule change', async () => {
  const { send, world, holder } = await demo();

  const fill = await send('Fill all open shifts');
  assert.equal(fill.ok, true);
  assert.equal(
    fill.reply,
    'Filled 2 of 3 open shifts, Dec 14 – 20. One fix: move Owen from Sun Dec 20 night to day, and Nina covers the night (8/24h, prefers nights).',
  );
  assert.deepEqual(fill.messages.at(-1)?.details.gaps, [
    {
      date: '2026-12-20',
      shift: 'day',
      role: 'RN',
      skill: null,
      count: 1,
      reason: '3 not available then, 1 needs rest between shifts, 1 already working that day, 1 out sick',
    },
  ]);
  assert.deepEqual(
    openPosts(world(), weekDates(MON)).map((p) => `${p.date} ${p.shift} ${p.role}`),
    ['2026-12-20 day RN'],
  );

  const suggestion = fill.messages.at(-1)?.details.suggestion;
  assert.deepEqual(suggestion, {
    label: 'Use this fix',
    message: 'Move Owen Brooks to Sun Dec 20 day and have Nina Shah cover the night',
  });
  const fix = await send(suggestion.message);
  assert.equal(fix.reply, 'Moved Owen to Sun Dec 20 day; Nina covers night.');
  assert.deepEqual(openPosts(world(), weekDates(MON)), []);

  const callout = await send('Maria called out sick Saturday');
  assert.equal(callout.reply, 'Maria Garcia out sick Sat Dec 19.');
  assert.deepEqual(holder('2026-12-19', 'day', 'CNA'), ['caleb-reed', 'rose-baker']);
  assert.ok(world().absences.some((a) => a.staffId === 'maria-garcia' && a.start === '2026-12-19'));

  await send('Swap Jordan and Priya on Tuesday');
  assert.deepEqual(holder('2026-12-15', 'day', 'CNA'), ['caleb-reed', 'priya-rao']);
  assert.deepEqual(holder('2026-12-15', 'evening', 'CNA'), ['jordan-park', 'leo-scott']);

  const undo = await send('undo that');
  assert.equal(undo.reply, 'Undid: Swapped Jordan and Priya on Tue Dec 15.');
  assert.deepEqual(holder('2026-12-15', 'day', 'CNA'), ['caleb-reed', 'jordan-park']);

  const rule = await send('Weekends need 3 CNAs on day shift and 1 RN on nights');
  assert.equal(rule.reply, 'Weekends day CNA 2 → 3. Weekends night RN already 1.');
  assert.equal(openPosts(world(), ['2026-12-19', '2026-12-20']).filter((p) => p.role === 'CNA').length, 2);
});

test('questions, negations and refusals change nothing', async () => {
  const { send, store, world } = await demo();
  const before = world();
  const replies: [string, RegExp][] = [
    ['Can Lily cover for Maria Saturday?', /^No: Lily isn't certified for memory care\. Caleb Reed \(/],
    [
      "Who's working Friday evening?",
      /^Fri Dec 18 evening\nEvening: Priya Rao \(CNA · memory care\), Dani Lewis \(CNA\), 1 LPN open\.$/,
    ],
    ["Don't fill anything yet", /^OK, I won't change anything\.$/],
    ['never mind', /^OK, I won't change anything\.$/],
    ['Fill last week', /^Dec 7 – 13 is closed; I can change this week and later\.$/],
    ['12 RNs every night', /^Only 6 people work as RN, so 12 can never be met\. Pick up to 6\.$/],
    ['Zelda called out Saturday', /^I don't know anyone named Zelda\./],
    ['Swap Jordan and Lily on Tuesday', /^Lily isn't working Tue Dec 15/],
    ['x'.repeat(501), /^That's over 500 characters/],
  ];
  for (const [message, expected] of replies) {
    const response = await send(message);
    assert.match(response.reply, expected, message);
    assert.equal(response.messages.at(-1)?.change, null, message);
  }
  assert.equal(headChange(store), 0);
  assert.deepEqual(world(), before);
});

test('lowering a total says whom to release, and saying so releases them', async () => {
  const { send, world } = await demo();
  const over = () => coverageOn(world(), MON).find((c) => c.shift === 'day' && c.role === 'CNA')?.over;
  const lowered = await send('Weekdays need 1 CNA on day shift');
  assert.equal(over(), 1);
  const advice = /Say "(take .+? off Mon Dec 14)"/.exec(lowered.reply)?.[1];
  assert.ok(advice, lowered.reply);
  const release = await send(advice);
  assert.match(release.reply, /^Took \w+ off Mon Dec 14 day\. Mon Dec 14 day was over its CNA rule/);
  assert.equal(over(), 0);
});

test('"cancel that" undoes the change just made, and otherwise changes nothing', async () => {
  const { send, world } = await demo();
  const before = world();
  await send('Weekends need 3 CNAs on day shift');
  assert.equal((await send('Cancel that')).reply, 'Undid: Weekends day CNA 2 → 3.');
  assert.deepEqual(world(), before);

  await send('Weekends need 3 CNAs on day shift');
  await send('Maria called out sick');
  assert.equal((await send('cancel that')).reply, "OK, I won't change anything.");
  assert.equal((await send('undo')).reply, 'Undid: Weekends day CNA 2 → 3.');
  assert.equal((await send('cancel that')).reply, "OK, I won't change anything.");
  assert.deepEqual(world(), before);
});

test('"have Hannah cover for Jordan" is a request, and "this weekend" is Saturday and Sunday', async () => {
  const { send, holder } = await demo();
  const cover = await send('Have Hannah cover for Jordan Tuesday');
  assert.equal(cover.ok, true, cover.reply);
  assert.equal(holder('2026-12-15', 'day', 'CNA').includes('jordan-park'), false);
  const fill = await send('Fill this weekend');
  assert.match(fill.reply, /^Filled \d+ of \d+ open shifts?, Sat Dec 19 – Sun Dec 20\b/);
});

test('"can you…" is a request and runs', async () => {
  const { send, world } = await demo();
  assert.equal((await send('Can you fill the open shifts?')).ok, true);
  assert.equal(openPosts(world(), weekDates(MON)).length, 1);
});
