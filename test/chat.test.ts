import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localIsoDate, weekDates, weekStartOf } from '../src/domain/dates';
import { WEEKDAY_NAMES } from '../src/domain/model';
import { clockFor } from '../src/server/clock';
import { coverageOn, openPosts } from '../src/scheduler/coverage';
import { apply, cancel, respond } from '../src/server/chat';
import { Store } from '../src/server/db';
import { inspectView, scheduleView } from '../src/server/views';
import { headChange, listMessages, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { sendAndApply } from './session';

// The README tour, end to end through the local interpreter, checked against the schedule rather than the reply.

const NOW = new Date(2026, 11, 16, 9);
/** For rules that have to reach Monday and Tuesday: a rule starts today. */
const MONDAY = new Date(2026, 11, 14, 9);

/** The demo as the server starts it: `startedOn` is the wall clock, and the app's now comes from the seeded clock. */
async function startedOn(wall: Date) {
  const { store } = await Store.open(null);
  seed(store, weekStartOf(localIsoDate(wall)));
  return demo(clockFor(store, {})(), store);
}

async function demo(now = NOW, opened?: Store) {
  const store = opened ?? (await Store.open(null)).store;
  if (!opened) seed(store, MON);
  const send = async (message: string, week = MON) => {
    const response = await sendAndApply(store, null, { message, head: headChange(store), week }, now);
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

/** The README tour: fill, ask who agreed, call-out, swap, undo and a rule change. */
async function tour(wall: Date) {
  const { send, world, holder } = await startedOn(wall);

  const fill = await send('Fill all open shifts');
  assert.equal(fill.ok, true);
  assert.equal(
    fill.reply,
    'Filled 2 of 3 open shifts, Wed Dec 16 – Sun Dec 20. Nobody can take Sun Dec 20 day RN as things stand. Ways to close it, fewest people first:',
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

  const fixes = fill.messages.at(-1)?.details.fixes ?? [];
  assert.deepEqual(
    fixes.map((f) => [f.text, f.cost, f.label]),
    [
      [
        'Ask Nina Shah: usually off Sunday days, 8/24h',
        "Needs Nina's OK; changes no existing shift",
        'Nina agreed',
      ],
      [
        'Ask James Wu: usually off Sunday days, 24/32h',
        "Needs James's OK; changes no existing shift",
        'James agreed',
      ],
      [
        'Ask Grace Lee: usually off Sunday days, 32/40h',
        "Needs Grace's OK; changes no existing shift",
        'Grace agreed',
      ],
      [
        'Move Owen from Sun Dec 20 night to day, and Nina covers the night (8/24h, prefers nights)',
        "Changes Owen's Sun shift and adds Nina's: needs both OKs",
        'Draft the move',
      ],
    ],
  );
  assert.equal(fixes[0]?.message, 'Nina Shah agreed to work Sun Dec 20 day RN');
  const agreed = await send(fixes[0]?.message ?? '');
  assert.equal(
    agreed.reply,
    "Nina agreed to work Sun Dec 20 day RN. Nina's Sun Dec 20 day would have no backup. One trade gives it one: Owen Brooks takes Elena's Sat Dec 19 night (Owen 16 → 24h of 40h), so Elena could cover Nina. It changes Elena's and Owen's shifts.",
  );
  assert.equal(
    agreed.messages.at(-1)?.details.suggestion?.message,
    "Give Elena Cruz's Sat Dec 19 to Owen Brooks",
  );
  assert.equal(
    world().assignments.find((a) => a.staffId === 'nina-shah' && a.date === '2026-12-20')?.reason,
    'Agreed to pick up (usually off Sunday days)',
  );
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
  assert.equal(
    rule.reply,
    'Day CNA 2 → 3 every Saturday and Sunday, from Wed Dec 16 on. Night RN is already 1 every Saturday and Sunday. Takes effect Wed Dec 16; days before it keep what they needed. Dec 14 – 20: adds 2 CNA posts, 2 open. Dec 21 – 27: adds 2 CNA posts, 2 open. Every week after changes the same way.',
  );
  assert.equal(openPosts(world(), ['2026-12-19', '2026-12-20']).filter((p) => p.role === 'CNA').length, 2);
}

for (const [i, day] of WEEKDAY_NAMES.entries()) {
  test(`the tour reads the same when the server starts on a ${day}`, () =>
    tour(new Date(2026, 11, 14 + i, 18)));
}

test('questions, negations and refusals change nothing', async () => {
  const { send, store, world } = await demo();
  const before = world();
  const replies: [string, RegExp][] = [
    [
      'Can Lily cover for Maria Saturday?',
      /^No: Lily isn't certified for memory care\. Instead: Caleb Reed \(/,
    ],
    [
      "Who's working Friday evening?",
      /^Fri Dec 18 evening\nEvening: Priya Rao \(CNA · memory care\), Dani Lewis \(CNA\), 1 LPN open\.$/,
    ],
    ["Don't fill anything yet", /^OK, I won't change anything\.$/],
    ['never mind', /^No preview is waiting, so there's nothing to cancel\.$/],
    ['Fill last week', /^Dec 7 – 13 is closed; I can change this week and later\.$/],
    [
      '12 RNs every night',
      /^No change made\. 12 RNs is more than the 6 people on the team who work as RN, so at least 6 would stay open every time\. Set it anyway\?$/,
    ],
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
  const { send, world } = await demo(MONDAY);
  const over = () => coverageOn(world(), MON).find((c) => c.shift === 'day' && c.role === 'CNA')?.over;
  const lowered = await send('Weekdays need 1 CNA on day shift');
  assert.equal(over(), 1);
  const advice = /Say "(take .+? off Mon Dec 14)"/.exec(lowered.reply)?.[1];
  assert.ok(advice, lowered.reply);
  const release = await send(advice);
  assert.match(release.reply, /^Took \w+ off Mon Dec 14 day\. Mon Dec 14 day was over its CNA rule/);
  assert.equal(over(), 0);
});

test('"cancel that" never undoes: with no preview waiting it points at Undo and changes nothing', async () => {
  const { send, world } = await demo();
  await send('Weekends need 3 CNAs on day shift');
  const after = world();
  assert.equal(
    (await send('Cancel that')).reply,
    'No preview is waiting, so there\'s nothing to cancel. Applied changes stay until you undo them: Undo takes back "Day CNA 2 → 3 every Saturday and Sunday, from Wed Dec 16 on".',
  );
  assert.deepEqual(world(), after);
});

test('"have Hannah cover for Jordan" is a request, and "this weekend" is Saturday and Sunday', async () => {
  const { send, holder } = await demo();
  const cover = await send('Have Hannah cover for Jordan Tuesday');
  assert.equal(cover.ok, true, cover.reply);
  assert.equal(holder('2026-12-15', 'day', 'CNA').includes('jordan-park'), false);
  const fill = await send('Fill this weekend');
  assert.match(fill.reply, /^Can't fill the 1 open shift, Sat Dec 19 – Sun Dec 20, so nothing changed\./);
});

test('"can you…" is a request and runs', async () => {
  const { send, world } = await demo();
  assert.equal((await send('Can you fill the open shifts?')).ok, true);
  assert.equal(openPosts(world(), weekDates(MON)).length, 1);
});

test('a cover answer and the change it recommends come from the same search', async () => {
  const { send, world } = await demo();
  await send('Fill Friday');
  const hana = await send('Can Hana cover Friday evening LPN?');
  assert.match(hana.reply, /^No: Fri Dec 18 evening is full, and Hana isn't certified for med pass\.$/);
  assert.equal((await send("Give Anika's Friday to Hana")).ok, false);

  const next = '2026-12-21';
  const can = await send('Can Hannah work Monday day as CNA?', next);
  assert.equal(can.reply, 'Yes, Hannah Schmidt could take the open Mon Dec 21 day CNA.');
  const draft = can.messages.at(-1)?.details.suggestion?.message ?? '';
  assert.equal(draft, 'Put Hannah Schmidt on Mon Dec 21 day as CNA');
  const put = await send(draft, next);
  assert.equal(put.reply, 'Hannah on Mon Dec 21 day CNA.');
  assert.ok(world().assignments.some((a) => a.staffId === 'hannah-schmidt' && a.date === next));
});

test('a cover answer plans the whole move, backfill included, and its draft does the same', async () => {
  const { send, world } = await demo();
  const yes = await send('Can Owen cover Sunday day?');
  assert.equal(
    yes.reply,
    "Not directly: Owen Brooks works Sun Dec 20 night RN. Moving Owen to the open Sun Dec 20 day RN works if Nina Shah covers the night. That changes Owen's shift and adds Nina's, so ask both first.",
  );
  for (const who of ['Nina', 'Elena', 'James Wu']) await send(`${who} called out sick Sunday`);
  const no = await send('Can Owen cover Sunday day?');
  assert.match(no.reply, /^No: Nobody can cover Owen's Sun Dec 20 night RN, so Owen stays on night\. /);
  assert.equal(no.messages.at(-1)?.details.suggestion, undefined);
  const before = world().assignments;
  assert.equal((await send('Put Owen Brooks on Sun Dec 20 day as RN')).ok, false);
  assert.deepEqual(world().assignments, before);
});

test('what is open honors the shifts and roles asked about, the way fill picks them', async () => {
  const { send } = await demo();
  assert.equal(
    (await send('Which RN shifts are open?')).reply,
    '1 open RN shift Dec 14 – 20:\n• Sun Dec 20 day RN: 3 not available then, 1 needs rest between shifts, 1 already working that day, 1 out sick',
  );
  assert.equal((await send('Any open night shifts?')).reply, 'No open night shifts Dec 14 – 20.');
});

test('the move leaves out the backfill when it frees a post nobody needs, and still comes after asking', async () => {
  const { send, world } = await demo();
  await send('Sunday night needs 0 RNs');
  const fill = await send('Fill Sunday');
  const fixes = fill.messages.at(-1)?.details.fixes ?? [];
  const move = fixes.at(-1);
  assert.deepEqual(
    [fixes.length, move?.message, move?.cost],
    [4, 'Move Owen Brooks to Sun Dec 20 day', "Changes Owen's Sun shift: needs Owen's OK"],
  );
  const before = world().assignments.length;
  const fix = await send(move?.message ?? '');
  assert.equal(fix.messages.at(-1)?.change?.diff.added.length, 1);
  assert.equal(world().assignments.length, before);
  assert.deepEqual(openPosts(world(), ['2026-12-20']), []);
});

test('"Fill Monday and Wednesday next week" names exactly the days it filled', async () => {
  const { send, world } = await demo();
  const fill = await send('Fill Monday and Wednesday next week');
  assert.match(fill.reply, /^Filled \d+ of \d+ open shifts, Mon Dec 21 and Wed Dec 23\.$/);
  const dates = new Set(fill.messages.at(-1)?.change?.diff.added.map((a) => a.date));
  assert.deepEqual([...dates].sort(), ['2026-12-21', '2026-12-23']);
  assert.equal(
    world().assignments.some((a) => a.date === '2026-12-22'),
    false,
  );
});

test('asking to fill a rule that already matches still fills its openings', async () => {
  const { send, world } = await demo();
  await send('Weekends need 3 CNAs on day shift');
  const again = await send('Weekends need 3 CNAs on day shift and fill them');
  assert.equal(again.ok, true, again.reply);
  assert.deepEqual(again.messages.at(-1)?.change?.diff.rules, []);
  const weekend = ['2026-12-19', '2026-12-20'];
  assert.deepEqual(
    openPosts(world(), weekend).filter((p) => p.role === 'CNA'),
    [],
  );
});

test('a certified minimum counts who holds the certification, not how their post was tagged', async () => {
  const { send, world } = await demo(MONDAY);
  const tue = '2026-12-15';
  const cell = () => coverageOn(world(), tue).find((c) => c.shift === 'evening' && c.role === 'CNA');

  // Priya and Leo both hold memory care; only Leo's post was tagged for it.
  const raised = await send('Tuesdays need 2 CNAs on evening shift, 2 with memory care');
  assert.ok(raised.messages.at(-1)?.change);
  assert.deepEqual(
    { open: cell()?.openSkilled, general: cell()?.openGeneral, over: cell()?.over },
    { open: 0, general: 0, over: 0 },
  );
  const fill = await send('Fill Tuesday evening');
  assert.equal(fill.messages.at(-1)?.change, null);
  await send('Undo');

  // With no certified posts, nobody's tag keeps an uncertified cover out.
  await send('Tuesdays need 2 CNAs on evening shift, 0 with memory care');
  const leo = world().assignments.find((a) => a.staffId === 'leo-scott' && a.date === tue);
  assert.ok(leo);
  const inspect = inspectView(world(), { date: tue, shift: 'evening', role: 'CNA', skill: null });
  assert.ok(inspect.options.some((o) => o.name === 'Noah Davis'));
  const handoff = await send("Give Leo's Tuesday to Noah");
  assert.deepEqual(
    handoff.messages.at(-1)?.change?.diff.added.map((a) => [a.staffId, a.skill]),
    [['noah-davis', null]],
  );
  await send('Undo');
  await send('Undo');

  // A higher total opens one general post, and a fill takes it.
  await send('Tuesdays need 3 CNAs on evening shift, 2 with memory care');
  assert.deepEqual({ open: cell()?.openSkilled, general: cell()?.openGeneral }, { open: 0, general: 1 });
  const filled = await send('Fill Tuesday evening');
  assert.deepEqual(
    filled.messages.at(-1)?.change?.diff.added.map((a) => [a.date, a.shift, a.role, a.skill]),
    [[tue, 'evening', 'CNA', null]],
  );
  await send('Undo');
  assert.equal(cell()?.openGeneral, 1);
});

test('zero of one certification keeps the other, and a second certification asks which', async () => {
  const { send, world } = await demo();
  const saturday = () => world().rules.find((r) => r.weekday === 6 && r.shift === 'day' && r.role === 'CNA');
  const before = saturday();
  assert.equal(before?.skill, 'memory_care');

  await send('Saturday day needs 2 CNAs, 0 with med pass');
  assert.deepEqual(
    { skill: saturday()?.skill, skilled: saturday()?.skilled, total: saturday()?.total },
    { skill: 'memory_care', skilled: before?.skilled, total: 2 },
  );
  const lily = await send("Give Maria's Saturday to Lily");
  assert.equal(lily.messages.at(-1)?.change, null);
  assert.equal(lily.reply, "Lily isn't certified for memory care, so Maria stays on.");

  const head = world();
  const second = await send('Saturday day needs 2 CNAs, 1 with med pass');
  assert.equal(second.messages.at(-1)?.change, null);
  assert.deepEqual(world().rules, head.rules);
  assert.equal(
    second.reply,
    'Saturday day CNA already needs 1 with memory care, and a rule holds one certification. Keep memory care, or drop it first and then send 1 with med pass?',
  );
  const choices = second.messages.at(-1)?.details.choices ?? [];
  assert.deepEqual(
    choices.map((c) => c.message),
    ['Saturday day needs 2 CNAs', 'Saturday day needs 2 CNAs, 0 with memory care'],
  );
  // Both drafts read back as the rule change they name.
  const dropped = await send(choices[1]?.message ?? '');
  assert.deepEqual(
    dropped.messages.at(-1)?.change?.diff.rules.map((r) => [r.weekday, r.after]),
    [[6, { total: 2, skill: null, skilled: 0 }]],
  );
});

test('a day whose shifts need more people than hold the role says so', async () => {
  const { send } = await demo();
  const rn = await send('Weekends need 6 RNs on day shift');
  assert.match(
    rn.reply,
    /Saturday's shifts together need 7 RNs, but the roster has 6: at least 1 will stay open every Saturday\./,
  );
});

test('named dates are exactly the dates filled or listed, or it asks which stretch', async () => {
  const { send, world } = await demo();
  const before = world().assignments.length;
  const split = await send('Fill Dec 21 and Dec 30');
  assert.equal(world().assignments.length, before);
  assert.equal(split.reply, 'I can only do those one stretch at a time: Mon Dec 21 or Wed Dec 30?');
  const drafts = split.messages.at(-1)?.details.choices ?? [];
  assert.deepEqual(
    drafts.map((c) => c.message),
    ['Fill Mon Dec 21', 'Fill Wed Dec 30'],
  );
  const filled = await send(drafts[0]?.message ?? '');
  const dates = new Set(filled.messages.at(-1)?.change?.diff.added.map((a) => a.date));
  assert.deepEqual([...dates], ['2026-12-21']);

  const across = await send('Fill RNs Dec 21 and Jan 4');
  assert.deepEqual(
    across.messages.at(-1)?.details.choices?.map((c) => c.message),
    ['Fill RNs Mon Dec 21', 'Fill RNs Mon Jan 4'],
  );

  const runs = await send('Fill Dec 22, Dec 23 and Dec 30');
  const [run] = runs.messages.at(-1)?.details.choices ?? [];
  assert.equal(run?.message, 'Fill Tue Dec 22 through Wed Dec 23');
  const both = await send(run?.message ?? '');
  assert.deepEqual([...new Set(both.messages.at(-1)?.change?.diff.added.map((a) => a.date))].sort(), [
    '2026-12-22',
    '2026-12-23',
  ]);

  const open = await send('What is open Monday and Friday next week?');
  const listed = open.reply.split('\n').slice(1);
  assert.ok(listed.length > 0);
  assert.ok(
    listed.every((line) => /^• (Mon Dec 21|Fri Dec 25) /.test(line)),
    open.reply,
  );
});

test('a refused cover still offers to log the absence, and leave logged by mistake can be taken back', async () => {
  const { send, world } = await demo();
  const out = () =>
    world()
      .absences.filter((a) => a.staffId === 'maria-garcia')
      .map((a) => [a.start, a.end]);

  const shift = await send('Maria is out Saturday day');
  assert.deepEqual(
    shift.messages.at(-1)?.details.choices?.map((c) => c.label),
    ['Out Sat Dec 19', 'Only the day shift, Maria stays bookable'],
  );

  const lily = await send('Maria is out Saturday, Lily will cover');
  assert.deepEqual(out(), []);
  const [draft] = lily.messages.at(-1)?.details.choices ?? [];
  assert.equal(draft?.message, 'Maria Garcia called out sick Sat Dec 19');
  const logged = await send(draft?.message ?? '');
  assert.deepEqual(out(), [['2026-12-19', '2026-12-19']]);
  const cover = logged.messages.at(-1)?.change?.diff.added[0];
  assert.ok(cover && cover.staffId !== 'lily-chen');

  await send('Swap Jordan and Priya Tuesday');
  const back = await send("Maria isn't out Saturday after all");
  assert.deepEqual(out(), []);
  assert.deepEqual(back.messages.at(-1)?.change?.diff.removed, []);
  assert.ok(
    world().assignments.some((a) => a.id === cover.id),
    'the cover keeps the shift',
  );
  await send('Undo');
  assert.deepEqual(out(), [['2026-12-19', '2026-12-19']]);

  // Part of a longer stretch: the days around it stay logged.
  await send('Undo');
  await send('Undo');
  await send('Maria is off Dec 21 through Dec 23');
  await send("Cancel Maria's leave on Dec 22");
  assert.deepEqual(out(), [
    ['2026-12-21', '2026-12-21'],
    ['2026-12-23', '2026-12-23'],
  ]);
  const none = await send("Maria isn't out Dec 24 after all");
  assert.equal(none.reply, "Maria Garcia isn't logged out Thu Dec 24.");
});

test('leave comes off however the manager puts it', async () => {
  const { send, world } = await demo();
  const out = () =>
    world()
      .absences.filter((a) => a.staffId === 'maria-garcia')
      .map((a) => [a.start, a.end]);
  await send('Maria is on PTO Saturday');
  for (const message of [
    'Cancel Maria PTO Saturday',
    "Cancel Maria's PTO Saturday",
    'Maria is available Saturday after all',
    "Maria isn't off Saturday anymore",
  ]) {
    await send(message);
    assert.deepEqual(out(), [], message);
    await send('Undo');
    assert.deepEqual(out(), [['2026-12-19', '2026-12-19']], message);
  }
});

test('a fill starts today, a day already past is never filled, and a rule says when it starts', async () => {
  const { send } = await demo();
  const rule = await send('Weekdays need 3 CNAs on day shift');
  assert.match(
    rule.reply,
    /from Wed Dec 16 on\. Takes effect Wed Dec 16; days before it keep what they needed\. Dec 14 – 20: adds 3 CNA posts, 3 open\. Dec 21 – 27: adds 5 CNA posts, 5 open\. Every week after changes the same way\.$/,
  );
  const rest = await send('Fill the rest of the week');
  const dates = rest.messages.at(-1)?.change?.diff.added.map((a) => a.date) ?? [];
  assert.ok(dates.length > 0);
  assert.ok(
    dates.every((d) => d >= '2026-12-16'),
    dates.join(),
  );
  // A day already past is a record: it isn't filled, even when named.
  const monday = await send('Fill Monday');
  assert.equal(
    monday.reply,
    'Mon Dec 14 has passed, so it stays as worked. To record who worked, name them: "Put Ben on Mon Dec 14 day".',
  );
  assert.equal(monday.messages.at(-1)?.change, null);
  // A fill that finds nobody says so, with the ways to close the gap.
  const sunday = await send('Fill Sunday');
  assert.equal(
    sunday.reply,
    "Can't fill the 1 open shift, Sun Dec 20, so nothing changed. Nobody can take Sun Dec 20 day RN as things stand. Ways to close it, fewest people first:",
  );
  assert.equal(sunday.messages.at(-1)?.change, null);
});

test('a change waits for Apply: Cancel or "cancel that" sets it aside and nothing moves', async () => {
  const { store, world } = await demo();
  const before = world();
  const ask = (message: string) => respond(store, null, { message, head: headChange(store), week: MON }, NOW);

  const first = (await ask('Fill all open shifts')).messages.at(-1);
  assert.equal(first?.text, 'Fills 2 shifts · 1 RN still open · 3 people to ask · 1 possible move');
  assert.equal(first?.change, null);
  // Before anything is written, the preview already carries what the written reply would.
  assert.deepEqual(
    [first?.details.gaps?.map((g) => g.reason), first?.details.fixes?.map((f) => f.kind)],
    [
      ['3 not available then, 1 needs rest between shifts, 1 already working that day, 1 out sick'],
      ['ask', 'ask', 'ask', 'move'],
    ],
  );
  assert.deepEqual(first?.details.notes, [
    'Nobody can take Sun Dec 20 day RN as things stand. Ways to close it, fewest people first:',
  ]);
  assert.deepEqual(world(), before);
  const dismissed = await ask('cancel that');
  assert.equal(
    dismissed.messages.at(-1)?.text,
    'Cancelled: Filled 2 of 3 open shifts, Wed Dec 16 – Sun Dec 20. Nothing changed.',
  );
  assert.equal(listMessages(store).find((m) => m.id === first?.id)?.details.proposal?.cancelled, true);
  const late = apply(store, { proposal: first?.id ?? 0, head: headChange(store), week: MON }, NOW);
  assert.match(late.messages.at(-1)?.text ?? '', /^That change was cancelled\./);

  const second = (await ask('Swap Jordan and Priya on Tuesday')).messages.at(-1);
  assert.equal(second?.text, 'Swaps Jordan and Priya on Tue Dec 15');
  cancel(store, { proposal: second?.id ?? 0 });
  assert.deepEqual(world(), before);
  assert.equal(headChange(store), 0);
  // With nothing waiting, "cancel that" changes nothing either.
  assert.equal(
    (await ask('cancel that')).messages.at(-1)?.text,
    "No preview is waiting, so there's nothing to cancel.",
  );
});

test('asking someone drafts a message and books nothing; a request off is an approval; "we have" changes no rule', async () => {
  const { store, world } = await demo();
  const before = world();
  const say = async (message: string) =>
    (await respond(store, null, { message, head: headChange(store), week: MON }, NOW)).messages.at(-1);

  const lily = await say('Ask Lily to cover for Maria Saturday');
  assert.match(
    lily?.text ?? '',
    /^No: Lily isn't certified for memory care\. Instead: Caleb Reed .* and Ben Hall .* could\.$/,
  );
  const nina = await say('Check with Nina about Sunday day RN');
  assert.deepEqual(nina?.details.outreach, {
    to: 'Nina Shah',
    text: 'Hi Nina, could you work Sun Dec 20 day (7am-3pm) as RN? Let me know either way.',
  });
  assert.deepEqual(nina?.details.suggestion, {
    label: 'Nina agreed',
    message: 'Nina Shah agreed to work Sun Dec 20 day RN',
  });
  const caleb = await say("See if Caleb can cover Maria's Saturday");
  assert.equal(caleb?.details.suggestion?.message, 'Caleb Reed agreed to work Sat Dec 19 day CNA');
  // The message to the person asked never says why the shift is open.
  assert.doesNotMatch(caleb?.details.outreach?.text ?? '', /Maria|sick/);
  assert.match(
    (await say('Caleb said no'))?.text ?? '',
    /^OK, Caleb said no to Sat Dec 19 day CNA · memory care for Maria\. Nothing is booked\. Who could instead: Ben Hall \([^)]*\) could\.$/,
  );
  for (const reply of [lily, nina, caleb]) assert.equal(reply?.details.proposal, undefined);

  const request = await say('Sam requested Friday off');
  assert.equal(request?.text, "Approves Sam Torres's request: on PTO Fri Dec 18");
  assert.equal(request?.details.proposal?.summary, "Approved Sam Torres's request: on PTO Fri Dec 18");

  const have = await say('We have 3 CNAs on Saturday day');
  assert.equal(have?.details.proposal, undefined);
  assert.deepEqual(have?.details.choices, [
    { label: 'Make it the rule', message: 'Saturdays need 3 CNAs on day shift' },
  ]);
  // Asks and answers are recorded; the schedule itself is untouched.
  assert.deepEqual({ ...world(), offers: [] }, { ...before, offers: [] });
  assert.equal(headChange(store), 0);
});

test('a manager decision: a refused cover, an ask, a no, a yes after another change, then apply, refill and undo', async () => {
  const { store, world, holder } = await demo();
  const sat = '2026-12-19';
  const say = async (message: string) => {
    const reply = (
      await respond(store, null, { message, head: headChange(store), week: MON }, NOW)
    ).messages.at(-1);
    assert.ok(reply);
    return reply;
  };
  const decide = (message: { id: number }) =>
    apply(store, { proposal: message.id, head: headChange(store), week: MON }, NOW).messages.at(-1);
  // The grid, the open-shifts answer, the inspector and the rows themselves tell the same story.
  const agree = async (step: string) => {
    const view = scheduleView(store, MON, '2026-12-16');
    const open = view.cells.reduce((n, c) => n + c.openSkilled + c.openGeneral, 0);
    const listed = (await say("What's open this week?")).text;
    assert.equal(Number(/^(\d+) open/.exec(listed)?.[1] ?? 0), open, `${step}: ${listed}`);
    const shown = view.cells
      .filter((c) => c.date === sat && c.shift === 'day' && c.role === 'CNA')
      .flatMap((c) => c.assigned.map((a) => a.staffId))
      .sort();
    assert.deepEqual(shown, holder(sat, 'day', 'CNA'), step);
    // The no-backup mark and the inspector come from one answer to who could take the post.
    const thin = new Set(view.cells.flatMap((c) => c.noBackup));
    for (const a of world().assignments.filter((x) => x.date === sat && x.shift === 'day')) {
      assert.equal(inspectView(world(), a).options.length === 0, thin.has(a.id), `${step}: ${a.staffId}`);
    }
    assert.equal(view.head, headChange(store), step);
  };
  await agree('start');

  const refused = await say('Maria called out sick Saturday, Lily covers');
  assert.match(
    refused.text,
    /^Lily isn't certified for memory care, so nothing changed and Maria isn't logged out\. Caleb Reed or Ben Hall could take/,
  );
  assert.equal(headChange(store), 0);
  await agree('refused cover');

  const askCaleb = await say('Ask Caleb to cover for Maria Saturday');
  assert.equal(askCaleb.details.outreach?.to, 'Caleb Reed');
  await say('Caleb said no');
  assert.equal(headChange(store), 0);
  await agree('declined');

  const askBen = await say('Ask Ben to cover for Maria Saturday');
  const yes = askBen.details.suggestion?.message ?? '';
  assert.equal(yes, 'Ben Hall agreed to work Sat Dec 19 day CNA');

  // Something unrelated lands before Ben answers: his yes is planned against the schedule as it is then.
  const swap = await say('Swap Jordan and Priya on Tuesday');
  assert.ok(decide(swap)?.change);
  const plan = await say(yes);
  assert.equal(plan.details.proposal?.head, headChange(store));
  assert.deepEqual(
    plan.details.proposal?.diff.added.map((a) => [a.staffId, a.date, a.shift]),
    [['ben-hall', sat, 'day']],
  );
  assert.deepEqual(
    plan.details.proposal?.diff.removed.map((a) => a.staffId),
    ['maria-garcia'],
  );
  assert.ok(holder(sat, 'day', 'CNA').includes('maria-garcia'), 'nothing moves before Apply');
  await agree('previewed');

  const done = decide(plan);
  assert.ok(done?.change);
  assert.ok(holder(sat, 'day', 'CNA').includes('ben-hall'));
  assert.ok(!holder(sat, 'day', 'CNA').includes('maria-garcia'));
  assert.equal(
    listMessages(store).find((m) => m.id === plan.id)?.details.proposal?.applied,
    done?.change?.id,
  );
  await agree('applied');

  const refill = await say('Fill all open shifts');
  assert.ok(decide(refill)?.change);
  await agree('refilled');

  assert.match((await say('Undo')).text, /^Undid: Filled/);
  await agree('undid the fill');
  assert.match((await say('Undo')).text, /^Undid: Ben took Maria's Sat Dec 19 day/);
  assert.ok(holder(sat, 'day', 'CNA').includes('maria-garcia'));
  assert.deepEqual(
    world().absences.filter((a) => a.staffId === 'maria-garcia'),
    [],
  );
  await agree('undid the cover');
});
