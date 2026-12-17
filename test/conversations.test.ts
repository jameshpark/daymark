import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weekDates } from '../src/domain/dates';
import { outOfDate, whoToTell } from '../src/domain/tell';
import { coverageOn, openPosts } from '../src/scheduler/coverage';
import { insertAbsence, listMessages } from '../src/server/repo';
import { inspectView, scheduleView } from '../src/server/views';
import { datesLine, weekToShow } from '../src/web/ui';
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

test('a dated need is an override: other weeks keep the rule, a weekly edit leaves it alone, and undo takes it back', async () => {
  const c = await conversation();
  const dayCna = (date: string) =>
    coverageOn(c.world(), date).find((x) => x.shift === 'day' && x.role === 'CNA')?.rule.total;
  const rules = c.world().rules;
  const asked = await c.say('Saturday Dec 19 needs 4 CNAs');
  assert.equal(asked.text, 'Which shift is that for: day, evening or night?');
  const preview = await c.say('Saturday Dec 19 needs 4 CNAs on day shift');
  assert.equal(preview.text, 'Day CNA 2 → 4 on Sat Dec 19 only · this week: adds 2 CNA posts, 2 open');
  assert.deepEqual(preview.details.notes, [
    'For Sat Dec 19 only; every other week keeps its rule.',
    'Dec 14 – 20: adds 2 CNA posts, 2 open.',
  ]);
  c.apply();
  assert.deepEqual(c.world().overrides, [
    { date: '2026-12-19', shift: 'day', role: 'CNA', total: 4, skill: 'memory_care', skilled: 1 },
  ]);
  assert.deepEqual(c.world().rules, rules);
  assert.deepEqual(
    ['2026-12-12', '2026-12-19', '2026-12-20', '2026-12-26', '2027-01-02'].map(dayCna),
    [2, 4, 2, 2, 2],
  );

  // A standing rule changes every Saturday but the one with its own requirement.
  await c.say('Saturdays need 3 CNAs on day shift');
  c.apply();
  assert.deepEqual(['2026-12-19', '2026-12-26', '2027-01-02'].map(dayCna), [4, 3, 3]);
  await c.say('Undo');
  await c.say('Undo');
  assert.deepEqual(c.world().rules, rules);
  assert.deepEqual(c.world().overrides, []);
});

test('a one-off says which date when none is named, and one date per weekday', async () => {
  const c = await conversation();
  assert.equal((await c.say('Just this once day shift needs 4 CNAs')).text, 'Which date is that for?');
  assert.equal(
    (await c.say('Sat Dec 19 and Sat Dec 26 need 4 CNAs on day shift')).text,
    'A one-off holds one date per weekday. Send Sat Dec 19 and Sat Dec 26 one at a time, or make it a weekly rule.',
  );
  assert.equal(c.head(), 0);
});

// Asking someone is recorded as an ask about one dated post; their answer acts on that post.

test('a booked worker who "can\'t work" a day is a call-out preview', async () => {
  const c = await conversation();
  const reply = await c.say("Kevin can't work Friday");
  assert.equal(reply.text, 'Kevin Tran out sick Fri Dec 18');
  assert.equal(c.pending()?.id, reply.id);
  c.apply();
  assert.deepEqual(
    c.shifts('kevin-tran').filter((s) => s.startsWith('2026-12-18')),
    [],
  );
  assert.deepEqual(c.holders('2026-12-18', 'night', 'CNA').includes('kevin-tran'), false);
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'kevin-tran' && a.start === '2026-12-18')
      .map((a) => a.kind),
    ['sick'],
  );
});

test('a no keeps that person off the post: the reply names who is next and the fill skips them', async () => {
  const c = await conversation();
  const ask = await c.say('Ask Hannah to work Thursday day');
  assert.equal(ask.details.outreach?.to, 'Hannah Schmidt');
  assert.deepEqual(
    c.world().offers.map((o) => [o.staffId, o.post.date, o.post.shift, o.post.role, o.status]),
    [['hannah-schmidt', '2026-12-17', 'day', 'CNA', 'asked']],
  );

  const no = await c.say('Hannah said no');
  assert.match(
    no.text,
    /^OK, Hannah said no to Thu Dec 17 day CNA\. Nothing is booked\. Who could instead: Jordan Park/,
  );
  assert.doesNotMatch(no.text, /Hannah Schmidt \(/);
  assert.equal(no.details.suggestion?.message, 'Ask Jordan Park to work Thu Dec 17 day CNA');
  assert.deepEqual(
    c.world().offers.map((o) => o.status),
    ['declined'],
  );
  assert.equal(c.head(), 0);

  assert.doesNotMatch((await c.say('Who can cover Thursday day CNA?')).text, /Hannah/);
  assert.match(
    (await c.say('Ask Hannah to work Thursday day')).text,
    /^No: Hannah already said no to Thu Dec 17 day/,
  );
  await c.say('Fill Thursday');
  c.apply();
  assert.deepEqual(c.holders('2026-12-17', 'day', 'CNA').includes('hannah-schmidt'), false);
  assert.ok(c.holders('2026-12-17', 'day', 'CNA').includes('jordan-park'));
});

test('a yes books exactly the post asked about, and covering PTO logs PTO', async () => {
  const c = await conversation();
  const ask = await c.say("Ask Ben to cover Maria's PTO Saturday");
  assert.equal(ask.details.suggestion?.message, 'Ben Hall agreed to work Sat Dec 19 day CNA');
  const [offer] = c.world().offers;
  assert.deepEqual(offer && [offer.staffId, offer.holderId, offer.kind, offer.post.shift, offer.post.skill], [
    'ben-hall',
    'maria-garcia',
    'pto',
    'day',
    'memory_care',
  ]);

  const yes = await c.say('Ben agreed');
  assert.equal(yes.text, 'Maria Garcia on PTO Sat Dec 19; Ben covers');
  assert.equal(c.world().offers[0]?.status, 'asked', 'a preview records nothing');
  c.apply();
  assert.ok(c.holders('2026-12-19', 'day', 'CNA').includes('ben-hall'));
  assert.ok(!c.holders('2026-12-19', 'day', 'CNA').includes('maria-garcia'));
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'maria-garcia')
      .map((a) => [a.start, a.end, a.kind]),
    [['2026-12-19', '2026-12-19', 'pto']],
  );
  assert.equal(c.world().offers[0]?.status, 'agreed');
});

test('asking with no reason given hands the shift over and invents no absence', async () => {
  const c = await conversation();
  await c.say('Ask Ben to cover for Maria Saturday');
  assert.equal((await c.say('Ben said yes')).text, "Ben takes Maria's Sat Dec 19 day");
  c.apply();
  assert.ok(c.holders('2026-12-19', 'day', 'CNA').includes('ben-hall'));
  assert.deepEqual(
    c.world().absences.filter((a) => a.staffId === 'maria-garcia'),
    [],
  );
});

test('a yes after the post was filled another way books nothing and asks again', async () => {
  const c = await conversation();
  await c.say('Ask Rose to work Thursday day');
  await c.say('Put Hannah on Thursday day');
  c.apply();
  const head = c.head();
  const stale = await c.say('Rose agreed');
  assert.equal(
    stale.text,
    "Nothing changed. Rose was asked about Thu Dec 17 day CNA, and it's changed since: Thu Dec 17 day has no open CNA post. Ask Rose again about what's open now?",
  );
  assert.equal(stale.details.proposal, undefined);
  assert.equal(c.pending(), null);
  assert.equal(c.head(), head);
  assert.deepEqual(
    c.shifts('rose-baker').filter((s) => s.startsWith('2026-12-17')),
    [],
  );
});

test('"can\'t work" is a no to the ask when free that day, and asks which when also booked', async () => {
  const c = await conversation();
  await c.say('Ask Rose to work Thursday day');
  const evening = coverageOn(c.world(), '2026-12-17').find((x) => x.shift === 'evening' && x.role === 'CNA');
  await c.say(`Thursdays need ${(evening?.rule.total ?? 0) + 1} CNAs on evening shift`);
  c.apply();
  await c.say('Rose agreed to work Thursday evening CNA');
  c.apply();
  assert.deepEqual(
    c.shifts('rose-baker').filter((s) => s.startsWith('2026-12-17')),
    ['2026-12-17 evening CNA'],
  );
  assert.deepEqual(
    c.world().offers.map((o) => o.status),
    ['asked'],
  );

  const head = c.head();
  const which = await c.say("Rose can't work Thursday");
  assert.equal(
    which.text,
    'No change made. Rose works Thu Dec 17 evening CNA and was also asked about Thu Dec 17 day CNA. Is Rose out, or saying no to the ask?',
  );
  assert.deepEqual(
    which.details.choices?.map((x) => x.message),
    ['Rose Baker called out sick Thu Dec 17', 'Rose Baker said no to Thu Dec 17 day'],
  );
  assert.equal(c.head(), head);
  assert.equal(c.pending(), null);

  assert.match(
    (await c.say('Rose Baker said no to Thu Dec 17 day')).text,
    /^OK, Rose said no to Thu Dec 17 day CNA/,
  );
  assert.deepEqual(
    c.world().offers.map((o) => o.status),
    ['declined'],
  );
  assert.deepEqual(
    c.shifts('rose-baker').filter((s) => s.startsWith('2026-12-17')),
    ['2026-12-17 evening CNA'],
  );
});

test('a no-backup post offers asks that work today: ask, then a yes takes the holder off', async () => {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  await c.say('Nina Shah agreed to work Sun Dec 20 day RN');
  c.apply();
  const world = c.world();
  const view = scheduleView(c.store, MON, '2026-12-16');
  const thin = view.cells.filter((x) => x.date >= '2026-12-16').flatMap((x) => x.noBackup);
  const held = world.assignments.find((a) => thin.includes(a.id));
  assert.ok(held, 'the seed has a post with no direct backup');
  const holder = world.staff.find((s) => s.id === held.staffId);
  const v = inspectView(world, held);
  const [ask] = v.fixes;
  assert.equal(ask?.kind, 'ask');
  assert.match(ask?.message ?? '', new RegExp(`^Ask .* to cover for ${holder?.name} `));
  assert.match(ask?.cost ?? '', new RegExp(`takes ${holder?.name.split(' ')[0]} off it$`));

  const drafted = await c.say(ask?.message ?? '');
  const to = drafted.details.outreach?.to ?? '';
  assert.ok(to);
  await c.say(`${to.split(' ')[0]} agreed`);
  c.apply();
  const after = c.world().assignments.filter((a) => a.date === held.date && a.shift === held.shift);
  const id = (name: string) => c.world().staff.find((s) => s.name === name)?.id;
  assert.ok(after.some((a) => a.staffId === id(to)));
  assert.ok(!after.some((a) => a.staffId === held.staffId));
  assert.deepEqual(
    c.world().absences.filter((a) => a.staffId === held.staffId && a.start === held.date),
    [],
  );
});

test('a preview that leaves a post with no backup offers one trade that gives it one, drafted once applied', async () => {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  const preview = await c.say('Nina Shah agreed to work Sun Dec 20 day RN');
  assert.match(
    preview.details.notes?.at(-1) ?? '',
    /^Nina's Sun Dec 20 day would have no backup\. One trade gives it one:/,
  );
  assert.equal(preview.details.suggestion, undefined, 'the preview only offers Apply');
  const applied = c.apply();
  const trade = applied.details.suggestion?.message ?? '';
  assert.equal(trade, "Give Elena Cruz's Sat Dec 19 to Owen Brooks");
  const thin = () => scheduleView(c.store, MON, '2026-12-16').cells.flatMap((x) => x.noBackup).length;
  assert.equal(thin(), 1);

  await c.say(trade);
  c.apply();
  assert.equal(thin(), 0);
  assert.deepEqual(openPosts(c.world(), weekDates(MON)), []);
  assert.deepEqual(c.holders('2026-12-19', 'night', 'RN'), ['owen-brooks']);
});

test("a who-to-tell draft goes out of date once a later change rewrites the same person's day, or undoes it", async () => {
  const c = await conversation();
  const changes = () => listMessages(c.store).flatMap((m) => (m.change ? [m.change] : []));
  await c.say('Maria called out sick Saturday');
  const callout = c.apply().change;
  assert.ok(callout);
  const [cover] = callout.diff.added;
  assert.equal(cover?.staffId, 'caleb-reed');

  await c.say('Swap Jordan and Priya on Tuesday');
  c.apply();
  assert.deepEqual([...outOfDate(changes())], [], 'a change to other people leaves it standing');

  await c.say("Give Caleb's Saturday to Ben");
  const handoff = c.apply().change;
  assert.deepEqual([...outOfDate(changes())], [callout.id]);

  assert.equal(c.undo(), handoff?.summary);
  await c.say('Undo');
  assert.deepEqual([...outOfDate(changes())].sort(), [callout.id, handoff?.id].sort());
});

test('"cancel her PTO" refuses sick leave and names it, while "isn\'t out after all" takes it back', async () => {
  const c = await conversation();
  const pto = await c.say("Cancel Tessa's PTO Sunday");
  assert.equal(
    pto.text,
    'Tessa Martin is logged out sick Sat Dec 19 – Sun Dec 20, not on PTO, so nothing changed. If Tessa isn\'t out at all, say "Tessa Martin isn\'t out Sun Dec 20 after all".',
  );
  assert.equal(c.pending(), null);
  const back = await c.say("Tessa isn't out Sunday after all");
  assert.equal(back.text, 'Tessa Martin is no longer out Sun Dec 20');
  c.apply();
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'tessa-martin')
      .map((a) => [a.start, a.end, a.kind]),
    [['2026-12-19', '2026-12-19', 'sick']],
  );
});

test('a day out after a night shift says the night stays booked and asks whether it needs cover', async () => {
  const c = await conversation();
  const out = await c.say('Kevin is out Saturday');
  assert.equal(
    out.details.notes?.at(-1),
    "Kevin's Fri Dec 18 night ends at 7am Sat Dec 19 and stays booked: leave covers shifts that start on its days. Does that overnight need cover too?",
  );
  assert.deepEqual(
    out.details.choices?.map((x) => x.message),
    ['Kevin Tran called out sick Fri Dec 18 through Sat Dec 19'],
  );
  // Instead of applying, the manager says the night needs cover too.
  const both = await c.say(out.details.choices?.[0]?.message ?? '');
  assert.equal(c.pending()?.id, both.id);
  assert.deepEqual(
    both.details.proposal?.diff.removed.map((a) => [a.staffId, a.date, a.shift]),
    [['kevin-tran', '2026-12-18', 'night']],
  );
  c.apply();
  assert.equal(c.holders('2026-12-18', 'night', 'CNA').includes('kevin-tran'), false);
  assert.ok(c.holders('2026-12-18', 'night', 'CNA').includes('caleb-reed'));
});

test('a day already past is a record: taking someone off picks nobody for it, and the manager names who worked', async () => {
  const c = await conversation();
  const off = await c.say('Remove Lily from Monday');
  assert.equal(off.text, 'Takes Lily off Mon Dec 14 day');
  assert.deepEqual(off.details.proposal?.diff.added, []);
  assert.deepEqual(off.details.notes, [
    'Mon Dec 14 has passed, so nobody is picked to cover it. To record who worked, name them: "Put Hannah Schmidt on Mon Dec 14 day".',
  ]);
  c.apply();
  assert.deepEqual(c.holders('2026-12-14', 'day', 'CNA'), ['maria-garcia']);
  // The day short a CNA is what was worked, not something to fill.
  assert.match((await c.say('What is open?')).text, /^3 open shifts Dec 14 – 20:/);
  assert.equal((await c.say('Put Hannah Schmidt on Mon Dec 14 day')).text, 'Hannah on Mon Dec 14 day CNA');
  c.apply();
  assert.deepEqual(c.holders('2026-12-14', 'day', 'CNA').sort(), ['hannah-schmidt', 'maria-garcia']);

  // Leave that starts in the past covers only the days still ahead.
  const out = await c.say('Maria called out sick Monday through Wednesday');
  assert.equal(out.text, 'Maria Garcia out sick Mon Dec 14 – Wed Dec 16');
  assert.deepEqual(
    out.details.proposal?.diff.added.map((a) => [a.staffId, a.date, a.shift]),
    [['ava-wilson', '2026-12-16', 'day']],
  );
  assert.deepEqual(out.details.notes, [
    'Mon Dec 14 has passed, so nobody is picked to cover it. To record who worked, name them: "Put Ava Wilson on Mon Dec 14 day".',
  ]);
});

test('undoing a split of leave that began in a closed week takes back only the day it freed', async () => {
  const c = await conversation();
  insertAbsence(c.store, { staffId: 'ben-hall', start: '2026-12-10', end: '2026-12-16', kind: 'pto' });
  const ben = () =>
    c
      .world()
      .absences.filter((a) => a.staffId === 'ben-hall')
      .map((a) => [a.start, a.end, a.kind]);
  await c.say("Ben isn't out Tuesday after all");
  c.apply();
  assert.deepEqual(ben(), [
    ['2026-12-10', '2026-12-14', 'pto'],
    ['2026-12-16', '2026-12-16', 'pto'],
  ]);
  const undo = await c.say('Undo');
  assert.equal(undo.text, 'Undid: Ben Hall is no longer out Tue Dec 15.');
  assert.deepEqual(ben(), [['2026-12-10', '2026-12-16', 'pto']]);
});

// Plain questions and answers the grammar reads with no model.

test('an answer that is exactly one of the last choices sends that choice, and only right after it', async () => {
  const c = await conversation();
  const asked = await c.say('Maria called out');
  assert.equal(asked.text, 'Which day is Maria Garcia out? Today is Wed Dec 16.');
  const preview = await c.say('Thu Dec 17');
  assert.equal(preview.text, 'Maria Garcia out sick Thu Dec 17');
  assert.equal(c.pending()?.id, preview.id);
  c.cancel();

  await c.say('Maria called out');
  await c.say("Who's working Friday?");
  const late = await c.say('Thu Dec 17');
  assert.match(late.text, /^I read each message on its own/);
  assert.equal(c.pending(), null);
});

test('a named certification is checked: someone without it gets a no and who holds it', async () => {
  const c = await conversation();
  const lily = await c.say('Can Lily cover Thursday day CNA with memory care?');
  assert.match(lily.text, /^No: Lily Chen doesn't hold memory care\. Instead: .* could, with memory care\.$/);
  const maria = await c.say('Can Maria cover Thursday day CNA with memory care?');
  assert.match(maria.text, /^Yes, Maria Garcia could take the open Thu Dec 17 day CNA/);
  assert.equal(
    (await c.say("What's open Thursday with memory care?")).text,
    'No open shifts needing memory care Thu Dec 17.',
  );
  // The reason given is what stops Lily from every post that shift, not the certification one of them needs.
  assert.match(
    (await c.say('Can Lily cover Mon Dec 21 evening CNA?')).text,
    /^No: Lily is on PTO Mon Dec 21\. /,
  );
  assert.equal(c.head(), 0);
});

test('remove, find cover, hours and enough-staff questions read with no model', async () => {
  const c = await conversation();
  const removed = await c.say('Remove Maria from Saturday');
  assert.equal(removed.details.proposal?.operation, 'replace');
  assert.deepEqual(removed.details.proposal?.input, { staff: 'Maria Garcia', date: '2026-12-19' });
  c.cancel();

  const find = await c.say('Can you find someone to cover Kevin on Friday night?');
  assert.match(find.text, /^If Kevin can't make it, for Fri Dec 18 night CNA: .* could\.$/);
  assert.equal((await c.say('Who can cover Kevin Friday night?')).text, find.text);

  assert.match(
    (await c.say('Who has the most hours?')).text,
    /^Most hours, Dec 14 – 20: Kevin Tran 40\/40h, /,
  );
  assert.match(
    (await c.say("Who's under their hours?")).text,
    /^\d+ core staff members under their weekly hours Dec 14 – 20, furthest under first: .* and \d+ more\.$/,
  );
  assert.equal(
    (await c.say("Who's over their hours?")).text,
    'Nobody is over their weekly hours Dec 14 – 20.',
  );
  assert.match(
    (await c.say('Do we have enough RNs this weekend?')).text,
    /^1 open RN shift Sat Dec 19 – Sun Dec 20:\n• Sun Dec 20 day RN: /,
  );
  assert.equal(c.head(), 0);
});

test('a change to usual days is a preview; once applied, fill and who-could leave that person off', async () => {
  const c = await conversation();
  const priya = () => c.world().staff.find((s) => s.id === 'priya-rao')?.availability ?? [];
  const before = priya();
  const filled = await c.say('Fill Mon Dec 21');
  assert.ok(filled.details.proposal?.diff.added.some((a) => a.staffId === 'priya-rao'));
  c.cancel();
  assert.match((await c.say('Who can cover Mon Dec 21 evening CNA?')).text, /: Priya Rao \(/);

  const preview = await c.say("Priya can't work Mondays anymore");
  assert.equal(preview.text, 'Priya Rao no longer works Monday day and evening shifts from Wed Dec 16');
  assert.deepEqual(priya(), before);
  c.apply();
  assert.equal(priya().filter((w) => w.weekday === 1).length, 0);
  assert.equal(priya().length, before.length - 2);

  assert.doesNotMatch((await c.say('Who can cover Mon Dec 21 evening CNA?')).text, /Priya/);
  const refill = await c.say('Fill Mon Dec 21');
  assert.ok(!refill.details.proposal?.diff.added.some((a) => a.staffId === 'priya-rao'));
  c.cancel();

  await c.say('Undo');
  assert.deepEqual(priya(), before);
});

test('usual days that already hold, or a bare day, say so; booked shifts stay with a note', async () => {
  const c = await conversation();
  assert.equal(
    (await c.say('Lily can work weekends now')).text,
    'Lily Chen already works Saturday and Sunday day and evening shifts, so nothing changed.',
  );
  const bare = await c.say('Hannah can work Saturday');
  assert.equal(bare.text, 'Every Saturday from now on, or just Sat Dec 19?');
  const weekly = await c.say('Every Saturday');
  assert.equal(weekly.text, 'Hannah Schmidt can work Saturday day shifts from Wed Dec 16');
  // "Available" reads the same way as "can work".
  assert.equal((await c.say('Hannah is free Sunday')).text, 'Every Sunday from now on, or just Sun Dec 20?');
  assert.match(
    (await c.say('Hannah is available weekends')).text,
    /^Hannah Schmidt can work Saturday and Sunday/,
  );

  const maria = await c.say("Maria can't work Saturdays anymore");
  assert.deepEqual(maria.details.notes, [
    'Usual days now: Days, weekdays. Fill and asks use them from Wed Dec 16.',
    'Maria stays booked Sat Dec 19 day: usual days decide new bookings, not ones already made. Say "Take Maria Garcia off Sat Dec 19" to release one.',
  ]);
  c.apply();
  assert.deepEqual(c.shifts('maria-garcia').at(-1), '2026-12-19 day CNA');
  // A one-day no is still a no to that day, not a change to usual days.
  assert.equal((await c.say("Kevin can't work Friday")).details.proposal?.operation, 'declined');
});

test("undoing a draft week's first fill tells nobody they're off, and the screen stays on the week shown", async () => {
  const c = await conversation();
  const staff = c.world().staff;
  c.show('2026-12-21');
  const fill = await c.say('Fill all open shifts');
  assert.ok((fill.details.proposal?.diff.added.length ?? 0) > 20);
  const applied = c.apply();
  assert.ok(applied.change);
  c.show(MON);
  const undone = await c.say('Undo');
  assert.equal(undone.change?.kind, 'undo');
  assert.deepEqual(undone.details.unannounced, ['2026-12-21']);
  const diff = undone.change?.diff;
  assert.ok(diff && diff.removed.length > 20);
  assert.deepEqual(whoToTell(diff, staff, '2026-12-16', undone.details.unannounced).notices, []);
  assert.equal(weekToShow(undone.change, MON), MON);
  // The card says the dates aren't on screen, once.
  assert.equal(datesLine(diff, MON), 'Dates: Dec 21 – 27, not on screen');
  assert.equal(datesLine(diff, '2026-12-21'), 'Dates: Dec 21 – 27');
  // The fill itself moved the screen to the week it filled.
  assert.equal(applied.change && weekToShow(applied.change, MON), '2026-12-21');

  // Undo inside a week people were already told about still tells them.
  await c.say('Swap Jordan and Priya on Tuesday');
  c.apply();
  const back = await c.say('Undo');
  assert.equal(back.details.unannounced, undefined);
  assert.equal(back.change && whoToTell(back.change.diff, staff, '2026-12-16').notices.length, 2);
});

test('a yes to an ask whose post has moved since books nothing and offers to ask again', async () => {
  const c = await conversation(null, new Date(2026, 11, 14, 9));
  const ask = await c.say('Ask Rose to cover for Jordan Tuesday');
  assert.deepEqual(ask.details.suggestion, {
    label: 'Rose agreed',
    message: 'Rose Baker agreed to work Tue Dec 15 day CNA',
  });
  await c.say('Swap Jordan and Priya Tuesday');
  c.apply();
  const head = c.head();
  const yes = await c.say('Rose Baker agreed to work Tue Dec 15 day CNA');
  assert.equal(
    yes.text,
    "Nothing changed. Rose was asked about Tue Dec 15 day CNA for Jordan, and it's changed since: Tue Dec 15 day has no open CNA post. Ask Rose again about what's open now?",
  );
  assert.equal(yes.details.proposal, undefined);
  assert.equal(c.head(), head);
  assert.deepEqual(
    c.shifts('rose-baker').filter((s) => s.startsWith('2026-12-15')),
    [],
  );
});

test("a manager's everyday questions and requests read as meant with no model", async () => {
  const c = await conversation();
  const cases: [string, string | RegExp][] = [
    [
      'Can Lily cover Thursday day CNA with memory care?',
      /^No: Lily Chen doesn't hold memory care\. Instead: /,
    ],
    ["Who's working Saturday day and night?", /^Sat Dec 19\nDay: .*\nEvening: .*\nNight: Elena Cruz \(RN\)/],
    ["Who's working Friday and Sunday?", /^Fri Dec 18\n[\s\S]*\n\nSun Dec 20\n/],
    ['How many hours is Kevin working?', 'Kevin Tran is booked 40 of 40 hours Dec 14 – 20.'],
    ['Who is working overtime?', 'Nobody is past 40 hours Dec 14 – 20, so nobody is on overtime.'],
    [
      'Can you find someone to cover Kevin on Friday night?',
      /^If Kevin can't make it, for Fri Dec 18 night CNA: /,
    ],
    [
      'Add a new CNA named Tom Jones',
      'I can\'t add people to the team; the roster is fixed in this demo. I can change who works when, and anyone\'s usual days, like "Hannah can work weekends now".',
    ],
    [
      'Maria needs Saturday off, ask Ben to cover',
      'Asking Ben Hall books nothing, so which first: log Maria Garcia out and fill it now, or ask Ben Hall before anything changes?',
    ],
    [
      'Make Hana available on weekends',
      'Hana Kim can work Saturday and Sunday day and evening shifts from Wed Dec 16',
    ],
  ];
  for (const [message, expected] of cases) {
    const head = c.head();
    const reply = await c.say(message);
    if (typeof expected === 'string') assert.equal(reply.text, expected, message);
    else assert.match(reply.text, expected, message);
    assert.equal(c.head(), head, message);
  }
  assert.equal(c.pending()?.proposal.operation, 'set_availability');
});
