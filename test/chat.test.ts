import assert from 'node:assert/strict';
import type { MessageView } from '../src/domain/api';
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
  const send = async (message: string, week = MON, drafted = false) => {
    const request = { message, head: headChange(store), week, ...(drafted && { drafted }) };
    const response = await sendAndApply(store, null, request, now);
    return { ...response, reply: response.messages.at(-1)?.text ?? '' };
  };
  /** Presses a button on a reply and sends what it drafts, unchanged. */
  const click = (sent: { messages: MessageView[] }, label: string) => {
    const choice = sent.messages.at(-1)?.details.choices?.find((c) => c.label === label);
    if (!choice) throw new Error(`No "${label}" button`);
    return send(choice.message, MON, true);
  };
  const world = () => loadWorld(store);
  const holder = (date: string, shift: string, role: string) =>
    world()
      .assignments.filter((a) => a.date === date && a.shift === shift && a.role === role)
      .map((a) => a.staffId)
      .sort();
  return { store, send, click, world, holder };
}

/** The README tour: fill, then the hard Saturday: a dated need, PTO, a no, a yes, a call-out and an undo. */
async function tour(wall: Date) {
  const { send, click, world, holder } = await startedOn(wall);
  const sat = '2026-12-19';
  const satOpen = () => openPosts(world(), [sat]).map((p) => `${p.shift} ${p.role} ${p.skill ?? ''}`.trim());

  const fill = await send('Fill all open shifts');
  assert.equal(
    fill.reply,
    'Filled 2 of 3 open shifts, Wed Dec 16 – Sun Dec 20. Nobody can take Sun Dec 20 day RN as things stand. Ways to close it, fewest people first:',
  );
  assert.deepEqual(
    (fill.messages.at(-1)?.details.fixes ?? []).map((f) => f.text),
    [
      'Ask Nina Shah: usually off Sunday days, 0/24h',
      'Ask James Wu: usually off Sunday days, past contract, 24 → 32h',
      'Ask Grace Lee: usually off Sunday days, overtime, 40 → 48h',
    ],
  );
  assert.deepEqual(
    openPosts(world(), weekDates(MON)).map((p) => `${p.date} ${p.shift} ${p.role}`),
    ['2026-12-20 day RN'],
  );

  const need = await send('This Saturday day shift needs 3 CNAs, 2 with memory care');
  assert.equal(
    need.reply,
    'Day CNA 2 (1 memory care) → 3 (2 memory care) on Sat Dec 19 only. For Sat Dec 19 only; every other week keeps its rule. Dec 14 – 20: adds 1 CNA post, 1 open.',
  );
  assert.deepEqual(satOpen(), ['day CNA memory_care']);

  const pto = await send('Maria is on PTO Saturday');
  assert.equal(pto.reply.split('.')[0], 'Maria Garcia on PTO Sat Dec 19');
  assert.deepEqual(
    (pto.messages.at(-1)?.details.fixes ?? []).map((f) => f.label),
    ['Ask Ben', 'Ask Caleb'],
  );
  assert.deepEqual(satOpen(), ['day CNA memory_care', 'day CNA memory_care']);

  await click(await send('Ask Caleb Reed to work Sat Dec 19 day CNA'), 'Caleb said no');
  const ben = await click(await send('Ask Ben Hall to work Sat Dec 19 day CNA'), 'Ben agreed');
  assert.equal(
    ben.reply,
    'Ben agreed to work Sat Dec 19 day CNA · memory care. Sat Dec 19 still has 1 memory care CNA open.',
  );
  const caleb = await send('Caleb agreed');
  assert.equal(caleb.reply, 'Caleb agreed to work Sat Dec 19 day CNA · memory care.');
  assert.deepEqual(holder(sat, 'day', 'CNA'), ['ben-hall', 'caleb-reed', 'rose-baker']);
  assert.deepEqual(satOpen(), []);

  const out = await send('Ben called out sick Saturday');
  assert.match(
    out.reply,
    /^Ben Hall out sick Sat Dec 19\. Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out/,
  );
  assert.deepEqual(satOpen(), ['day CNA memory_care']);
  assert.ok(
    world().absences.some((a) => a.staffId === 'maria-garcia' && a.start === sat && a.kind === 'pto'),
  );

  const next = await send("Who's working Saturday Dec 26 day?");
  assert.match(next.reply, /^Sat Dec 26 day\nDay: 1 RN open, 1 CNA · memory care open, 1 CNA open/);

  const before = world();
  await send('Rose called out sick Saturday');
  const undo = await send('undo that');
  assert.equal(undo.reply, 'Undid: Rose Baker out sick Sat Dec 19.');
  assert.deepEqual(world(), before);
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
      /^No: Lily isn't certified for memory care\. Instead: no direct cover \(.+\)\. It would take one of these, fewest people first: Ask Ben Hall: usually off Saturday days, 8\/16h; Ask Caleb Reed: overtime, 40 → 48h\.$/,
    ],
    [
      "Who's working Friday evening?",
      /^Fri Dec 18 evening\nEvening: Priya Rao \(CNA · memory care\), Jordan Park \(CNA\), 1 LPN · med pass open\.$/,
    ],
    ["Don't fill anything yet", /^OK, I won't change anything\.$/],
    ['never mind', /^No preview is waiting, so there's nothing to cancel\.$/],
    ['Fill last week', /^Dec 7 – 13 are past, so they stay as worked\. I can change today and later\.$/],
    [
      '12 RNs every night',
      /^No change made\. 12 RNs is more than the 5 people on the team who work as RN, so at least 7 would stay open every time\. Set it anyway\?$/,
    ],
    ['Zelda called out Saturday', /^I don't know anyone named Zelda\./],
    ['Swap Ava and Lily on Friday', /^Lily isn't working Fri Dec 18/],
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

test('"have Hannah cover for Sam" is a request, and "this weekend" is Saturday and Sunday', async () => {
  const { send, holder } = await demo();
  const cover = await send('Have Hannah cover for Ava Friday');
  assert.equal(cover.ok, true, cover.reply);
  assert.equal(holder('2026-12-18', 'day', 'CNA').includes('ava-wilson'), false);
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
  assert.equal(put.reply, 'Hannah on Mon Dec 21 day CNA. Mon Dec 21 still has 8 posts open.');
  assert.ok(world().assignments.some((a) => a.staffId === 'hannah-schmidt' && a.date === next));
});

test('a cover answer plans the whole move, backfill included, and its draft does the same', async () => {
  const { send, world } = await demo();
  await send("Give Owen's Saturday night to Nina");
  const yes = await send('Can Owen cover Sunday day?');
  assert.equal(
    yes.reply,
    "Not directly: Owen Brooks works Sun Dec 20 night RN. Moving Owen to the open Sun Dec 20 day RN works if Nina Shah covers the night. That changes Owen's shift and adds Nina's, so ask both first.",
  );
  for (const who of ['Nina', 'James Wu']) await send(`${who} called out sick Sunday`);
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
    '1 open RN shift Dec 14 – 20:\n• Sun Dec 20 day RN: 3 not available then, 1 already working that day, 1 out sick',
  );
  assert.equal((await send('Any open night shifts?')).reply, 'No open night shifts Dec 14 – 20.');
});

test('the move leaves out the backfill when it frees a post nobody needs, and still comes after asking', async () => {
  const { send, world } = await demo();
  await send("Give Owen's Saturday night to Nina");
  await send('Every Sunday night needs 0 RNs');
  const fill = await send('Fill Sunday');
  const fixes = fill.messages.at(-1)?.details.fixes ?? [];
  const move = fixes.at(-1);
  assert.deepEqual(
    [fixes.length, move?.message, move?.cost],
    [3, 'Move Owen Brooks to Sun Dec 20 day', "Changes Owen's Sun shift: needs Owen's OK"],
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
  const cell = () => coverageOn(world(), MON).find((c) => c.shift === 'day' && c.role === 'CNA');

  // Maria and Caleb both hold memory care; only Maria's post was tagged for it.
  const raised = await send('Mondays need 2 CNAs on day shift, 2 with memory care');
  assert.ok(raised.messages.at(-1)?.change);
  assert.deepEqual(
    { open: cell()?.openSkilled, general: cell()?.openGeneral, over: cell()?.over },
    { open: 0, general: 0, over: 0 },
  );
  const fill = await send('Fill Monday day');
  assert.equal(fill.messages.at(-1)?.change, null);
  await send('Undo');

  // With no certified posts, nobody's tag keeps an uncertified cover out.
  await send('Mondays need 2 CNAs on day shift, 0 with memory care');
  const inspect = inspectView(world(), { date: MON, shift: 'day', role: 'CNA', skill: null });
  assert.ok(inspect.options.some((o) => o.name === 'Hannah Schmidt'));
  const handoff = await send("Give Maria's Monday to Hannah");
  assert.deepEqual(
    handoff.messages.at(-1)?.change?.diff.added.map((a) => [a.staffId, a.skill]),
    [['hannah-schmidt', null]],
  );
  await send('Undo');
  await send('Undo');

  // A higher total opens one general post, and a fill takes it.
  await send('Mondays need 3 CNAs on day shift, 2 with memory care');
  assert.deepEqual({ open: cell()?.openSkilled, general: cell()?.openGeneral }, { open: 0, general: 1 });
  const filled = await send('Fill Monday day');
  assert.deepEqual(
    filled.messages.at(-1)?.change?.diff.added.map((a) => [a.date, a.shift, a.role, a.skill]),
    [[MON, 'day', 'CNA', null]],
  );
  await send('Undo');
  assert.equal(cell()?.openGeneral, 1);
});

test('zero of one certification keeps the other, and a second certification asks which', async () => {
  const { send, world } = await demo();
  const saturday = () => world().rules.find((r) => r.weekday === 6 && r.shift === 'day' && r.role === 'CNA');
  const before = saturday();
  assert.equal(before?.skill, 'memory_care');

  await send('Every Saturday day needs 2 CNAs, 0 with med pass');
  assert.deepEqual(
    { skill: saturday()?.skill, skilled: saturday()?.skilled, total: saturday()?.total },
    { skill: 'memory_care', skilled: before?.skilled, total: 2 },
  );
  const lily = await send("Give Maria's Saturday to Lily");
  assert.equal(lily.messages.at(-1)?.change, null);
  assert.equal(lily.reply, "Lily isn't certified for memory care, so Maria stays on.");

  const head = world();
  const second = await send('Every Saturday day needs 2 CNAs, 1 with med pass');
  assert.equal(second.messages.at(-1)?.change, null);
  assert.deepEqual(world().rules, head.rules);
  assert.equal(
    second.reply,
    'Saturday day CNA already needs 1 with memory care, and a rule holds one certification. Keep memory care, or drop it first and then send 1 with med pass?',
  );
  const choices = second.messages.at(-1)?.details.choices ?? [];
  assert.deepEqual(
    choices.map((c) => c.message),
    ['Every Saturday day needs 2 CNAs', 'Every Saturday day needs 2 CNAs, 0 with memory care'],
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
  const rn = await send('Weekends need 5 RNs on day shift');
  assert.match(rn.reply, /Every Saturday is short at least 1: 5 RNs on the roster, for 6 RN posts\./);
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
  const out = (who = 'priya-rao') =>
    world()
      .absences.filter((a) => a.staffId === who)
      .map((a) => [a.start, a.end]);

  const lily = await send('Priya is out Friday, Lily will cover');
  assert.deepEqual(out(), []);
  const [draft] = lily.messages.at(-1)?.details.choices ?? [];
  assert.equal(draft?.message, "Priya Rao can't work Fri Dec 18");
  const logged = await send(draft?.message ?? '');
  assert.deepEqual(out(), [['2026-12-18', '2026-12-18']]);
  const cover = logged.messages.at(-1)?.change?.diff.added[0];
  assert.ok(cover && cover.staffId !== 'lily-chen');

  await send('Swap Ava and Jordan on Friday');
  const back = await send("Priya isn't out Friday after all");
  assert.deepEqual(out(), []);
  assert.deepEqual(back.messages.at(-1)?.change?.diff.removed, []);
  assert.ok(
    world().assignments.some((a) => a.id === cover.id),
    'the cover keeps the shift',
  );
  await send('Undo');
  assert.deepEqual(out(), [['2026-12-18', '2026-12-18']]);

  // Part of a longer stretch: the days around it stay logged.
  await send('Undo');
  await send('Undo');
  await send('Maria is off Dec 21 through Dec 23');
  await send("Cancel Maria's leave on Dec 22");
  assert.deepEqual(out('maria-garcia'), [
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
  assert.equal(monday.reply, 'Mon Dec 14 is past, so it stays as worked. I can change today and later.');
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
  assert.equal(first?.text, 'Fills 2 shifts · 1 RN still open · 3 people to ask');
  assert.equal(first?.change, null);
  // Before anything is written, the preview already carries what the written reply would.
  assert.deepEqual(
    [first?.details.gaps?.map((g) => g.reason), first?.details.fixes?.map((f) => f.kind)],
    [['3 not available then, 1 already working that day, 1 out sick'], ['ask', 'ask', 'ask']],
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

  const second = (await ask('Swap Ava and Jordan on Friday')).messages.at(-1);
  assert.equal(second?.text, 'Swaps Ava and Jordan on Fri Dec 18');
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

  const lily = await say('Ask Tessa to work Sunday day');
  assert.match(lily?.text ?? '', /^No: Tessa is out sick Sun Dec 20\. .*Instead: /);
  const nina = await say('Check with Nina about Sunday day RN');
  assert.deepEqual(nina?.details.outreach, {
    to: 'Nina Shah',
    staffId: 'nina-shah',
    post: { date: '2026-12-20', shift: 'day', role: 'RN', skill: null },
    text: 'Hi Nina, could you work Sun Dec 20 day (7am-3pm) as RN? Let me know either way.',
  });
  assert.deepEqual(
    nina?.details.choices?.map((c) => c.label),
    ['Mark as asked', 'Nina agreed', 'Nina said no'],
  );
  const caleb = await say("See if Caleb can cover Maria's Saturday");
  assert.match(caleb?.text ?? '', /^No change made\. Maria Garcia is still on Sat Dec 19 day CNA/);
  for (const reply of [lily, nina, caleb]) assert.equal(reply?.details.proposal, undefined);

  const request = await say('Ava requested Friday off');
  assert.match(request?.text ?? '', /^Approves Ava Wilson's request: on PTO Fri Dec 18/);
  assert.equal(request?.details.proposal?.summary, "Approved Ava Wilson's request: on PTO Fri Dec 18");

  const have = await say('We have 3 CNAs on Saturday day');
  assert.equal(have?.details.proposal, undefined);
  assert.deepEqual(have?.details.choices, [
    { label: 'Make it the rule', message: 'Saturdays need 3 CNAs on day shift' },
  ]);
  // Drafting asks records nothing.
  assert.deepEqual(world(), before);
  assert.equal(headChange(store), 0);
});

test('a manager decision: a refused cover, a held post, a handoff after another change, then apply, refill and undo', async () => {
  const { store, world, holder } = await demo();
  const fri = '2026-12-18';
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
      .filter((c) => c.date === fri && c.shift === 'evening' && c.role === 'CNA')
      .flatMap((c) => c.assigned.map((a) => a.staffId))
      .sort();
    assert.deepEqual(shown, holder(fri, 'evening', 'CNA'), step);
    // The no-backup mark and the inspector come from one answer to who could take the post.
    const thin = new Set(view.cells.flatMap((c) => c.noBackup));
    for (const a of world().assignments.filter((x) => x.date === fri && x.shift === 'evening')) {
      assert.equal(inspectView(world(), a).options.length === 0, thin.has(a.id), `${step}: ${a.staffId}`);
    }
    assert.equal(view.head, headChange(store), step);
  };
  await agree('start');

  const refused = await say('Priya called out sick Friday, Lily covers');
  assert.match(
    refused.text,
    /^Lily isn't certified for memory care, so nothing changed and Priya isn't logged out\. Ben Hall could take/,
  );
  assert.equal(headChange(store), 0);
  await agree('refused cover');

  const askCaleb = await say('Ask Ben to cover for Priya Friday');
  assert.match(askCaleb.text, /^No change made\. Priya Rao is still on Fri Dec 18 evening CNA/);
  assert.equal(headChange(store), 0);
  await agree('held post');

  const yes = "Give Priya's Friday to Ben";
  // Something unrelated lands first: the handoff is planned against the schedule as it is then.
  const swap = await say('Swap Ava and Jordan on Friday');
  assert.ok(decide(swap)?.change);
  const plan = await say(yes);
  assert.equal(plan.details.proposal?.head, headChange(store));
  assert.deepEqual(
    plan.details.proposal?.diff.added.map((a) => [a.staffId, a.date, a.shift]),
    [['ben-hall', fri, 'evening']],
  );
  assert.deepEqual(
    plan.details.proposal?.diff.removed.map((a) => a.staffId),
    ['priya-rao'],
  );
  assert.ok(holder(fri, 'evening', 'CNA').includes('priya-rao'), 'nothing moves before Apply');
  await agree('previewed');

  const done = decide(plan);
  assert.ok(done?.change);
  assert.ok(holder(fri, 'evening', 'CNA').includes('ben-hall'));
  assert.ok(!holder(fri, 'evening', 'CNA').includes('priya-rao'));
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
  assert.match((await say('Undo')).text, /^Undid: Ben took Priya's Fri Dec 18 evening/);
  assert.ok(holder(fri, 'evening', 'CNA').includes('priya-rao'));
  assert.deepEqual(
    world().absences.filter((a) => a.staffId === 'priya-rao'),
    [],
  );
  await agree('undid the cover');
});
