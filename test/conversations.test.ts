import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageView } from '../src/domain/api';
import { weekDates } from '../src/domain/dates';
import { draftOutOfDate, outOfDate, whoToTell } from '../src/domain/tell';
import { coverageOn } from '../src/scheduler/coverage';
import { insertAbsence, listMessages } from '../src/server/repo';
import { inspectView, scheduleView } from '../src/server/views';
import { askAnswers, datesLine, firstChanged, gapState, weekToShow } from '../src/web/ui';
import { conversation } from './conversation';
import { MON } from './fixtures';
import { rowsOf } from './table';

const previewed = (reply: MessageView) => (reply.details.proposal ? rowsOf(reply.details.proposal.diff) : []);

// Whole conversations, held to the state after every step: what is waiting, what is written.

test('"cancel" sets aside the waiting preview even after a question in between', async () => {
  const c = await conversation();
  const before = c.world();
  const swap = await c.say('Swap Ava and Jordan on Friday');
  assert.equal(swap.text, 'Swaps Ava and Jordan on Fri Dec 18');
  assert.equal(c.pending()?.id, swap.id);

  const read = await c.say("Who's working Friday evening?");
  assert.match(read.text, /^Fri Dec 18 evening\n/);
  assert.equal(c.pending()?.id, swap.id);

  const cancelled = await c.say('cancel');
  assert.equal(cancelled.text, 'Cancelled: Swapped Ava and Jordan on Fri Dec 18. Nothing changed.');
  assert.equal(cancelled.details.cancels, swap.id);
  assert.equal(c.pending(), null);
  assert.equal(c.head(), 0);
  assert.deepEqual(c.world(), before);
});

test('"never mind" with nothing waiting says so and leaves the applied change for Undo', async () => {
  const c = await conversation();
  await c.say('Swap Ava and Jordan on Friday');
  c.apply();
  const after = c.world();
  assert.equal(c.head(), 1);

  await c.say("Who's working Tuesday?");
  const reply = await c.say('never mind');
  assert.equal(
    reply.text,
    'No preview is waiting, so there\'s nothing to cancel. Applied changes stay until you undo them: Undo takes back "Swapped Ava and Jordan on Fri Dec 18".',
  );
  assert.equal(reply.change, null);
  assert.equal(c.head(), 1);
  assert.equal(c.undo(), 'Swapped Ava and Jordan on Fri Dec 18');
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
    'Day CNA 2 → 3 every day, from Thu Dec 17 on · Dec 14 – 20: adds 4 CNA posts, 4 open',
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
  const preview = await c.say('Every Sunday day needs 0 RNs');
  assert.equal(
    preview.text,
    'Day RN 1 → 0 every Sunday, from Thu Dec 17 on · Dec 14 – 20: removes 1 required RN post (1 open)',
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
  assert.equal(preview.text, 'Day CNA 2 → 4 on Sat Dec 19 only · Dec 14 – 20: adds 2 CNA posts, 2 open');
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

test('a booked worker who "can\'t work" a day is a call-out preview that invents no reason', async () => {
  const c = await conversation();
  const reply = await c.say("Kevin can't work Friday");
  assert.equal(reply.text, 'Kevin Tran unavailable Fri Dec 18');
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
    ['unavailable'],
  );
});

test("someone who can't work a day they aren't booked is recorded, and kept off it", async () => {
  const c = await conversation();
  assert.deepEqual(
    c.shifts('hannah-schmidt').filter((s) => s.startsWith('2026-12-17')),
    [],
  );
  const reply = await c.say("Hannah can't work Thursday");
  assert.equal(reply.text, 'Hannah Schmidt unavailable Thu Dec 17');
  assert.match(
    reply.details.notes?.join(' ') ?? '',
    /Hannah isn't scheduled Thu Dec 17; this keeps them from being booked then/,
  );
  c.apply();
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'hannah-schmidt')
      .map((a) => [a.start, a.kind, a.shift]),
    [['2026-12-17', 'unavailable', null]],
  );
  assert.match((await c.say('Put Hannah on Thursday day')).text, /Hannah is unavailable Thu Dec 17/);
  assert.match((await c.say("Hannah isn't available Friday")).text, /^Hannah Schmidt unavailable Fri Dec 18/);
});

test('leave for one shift keeps the person bookable for the rest of the day', async () => {
  const c = await conversation();
  const reply = await c.say('Maria is out Saturday day');
  assert.match(reply.text, /^Maria Garcia unavailable Sat Dec 19 day · 1 memory care CNA newly open/);
  c.apply();
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'maria-garcia')
      .map((a) => [a.start, a.kind, a.shift]),
    [['2026-12-19', 'unavailable', 'day']],
  );
  assert.ok(!c.holders('2026-12-19', 'day', 'CNA').includes('maria-garcia'));
  assert.doesNotMatch((await c.say('Can Maria cover Saturday evening CNA?')).text, /unavailable|out/);
  assert.match((await c.say('Can Maria cover Saturday day CNA?')).text, /unavailable/);
});

test('a no keeps that person last for the post: the reply names who is next and the fill skips them', async () => {
  const c = await conversation();
  const ask = await c.say('Ask Hannah to work Thursday day');
  assert.equal(ask.details.outreach?.to, 'Hannah Schmidt');
  assert.deepEqual(c.world().offers, []);

  const no = await c.press(ask, 'Hannah said no');
  assert.equal(no.text, 'Hannah Schmidt said no to Thu Dec 17 day CNA');
  const next = no.details.notes?.join(' ') ?? '';
  assert.match(next, /^Who could instead: Lily Chen/);
  assert.doesNotMatch(next, /Hannah Schmidt \(/);
  c.apply();
  assert.deepEqual(
    c.world().offers.map((o) => [o.staffId, o.post.date, o.post.shift, o.post.role, o.status]),
    [['hannah-schmidt', '2026-12-17', 'day', 'CNA', 'declined']],
  );

  const who = (await c.say('Who can cover Thursday day CNA?')).text;
  assert.ok(!who.includes('Hannah') || /Hannah Schmidt[^.]*said no/.test(who), who);
  assert.match((await c.say('Ask Hannah to work Thursday day')).text, /Hannah said no to it before/);
  await c.say('Fill Thursday');
  c.apply();
  assert.deepEqual(c.holders('2026-12-17', 'day', 'CNA').includes('hannah-schmidt'), false);
  assert.ok(c.holders('2026-12-17', 'day', 'CNA').includes('lily-chen'));
});

test('a held shift is not open to ask about: leave comes first, and its preview shows the cover', async () => {
  const c = await conversation();
  const held = await c.say("Ask Ben to cover Maria's PTO Saturday");
  assert.match(held.text, /^No change made\. Maria Garcia is still on Sat Dec 19 day CNA/);
  assert.deepEqual(c.world().offers, []);
  assert.equal(c.pending(), null);
  const leave = await c.press(held, 'Maria is on PTO');
  assert.match(leave.text, /^Maria Garcia on PTO Sat Dec 19/);
  c.apply();
  assert.deepEqual(
    c
      .world()
      .absences.filter((a) => a.staffId === 'maria-garcia')
      .map((a) => [a.start, a.end, a.kind]),
    [['2026-12-19', '2026-12-19', 'pto']],
  );
});

test('a yes books exactly the post asked about; asking stores nothing until it is marked', async () => {
  const c = await conversation();
  const head = c.head();
  const draft = await c.say('Ask Rose to work Thursday day');
  assert.match(draft.details.outreach?.text ?? '', /^Hi Rose, could you work Thu Dec 17 day/);
  assert.deepEqual(c.world().offers, [], 'a draft records nothing');
  assert.equal(c.head(), head);
  await c.press(draft, 'Mark as asked');
  assert.deepEqual(c.world().offers, [], 'a preview records nothing');
  c.apply();
  const [offer] = c.world().offers;
  assert.deepEqual(
    offer && [offer.staffId, offer.post.date, offer.post.shift, offer.post.role, offer.status],
    ['rose-baker', '2026-12-17', 'day', 'CNA', 'asked'],
  );

  await c.say('Rose agreed');
  assert.equal(c.world().offers[0]?.status, 'asked', 'a preview records nothing');
  c.apply();
  assert.ok(c.holders('2026-12-17', 'day', 'CNA').includes('rose-baker'));
  assert.equal(c.world().offers[0]?.status, 'agreed');
  await c.say('undo');
  assert.equal(c.world().offers[0]?.status, 'asked', 'Undo takes the yes back with the booking');
  assert.ok(!c.holders('2026-12-17', 'day', 'CNA').includes('rose-baker'));
});

test('a yes after the post was filled another way books nothing and asks again', async () => {
  const c = await conversation();
  await c.press(await c.say('Ask Rose to work Thursday day'), 'Mark as asked');
  c.apply();
  await c.say('Put Hannah on Thursday day');
  c.apply();
  const head = c.head();
  const stale = await c.say('Rose agreed');
  assert.equal(
    stale.text,
    "Nothing changed. Rose was asked about Thu Dec 17 day CNA, and it's changed since: that post isn't open anymore. Ask Rose again about what's open now?",
  );
  assert.equal(stale.details.proposal, undefined);
  assert.equal(c.pending(), null);
  assert.equal(c.head(), head);
  assert.deepEqual(
    c.shifts('rose-baker').filter((s) => s.startsWith('2026-12-17')),
    [],
  );
});

test("a no to an ask stays distinct from a day someone can't work", async () => {
  const c = await conversation();
  assert.match(
    (await c.say('I asked Rose about Thursday day')).text,
    /^Asked Rose Baker about Thu Dec 17 day CNA/,
  );
  c.apply();

  const day = await c.say("Rose can't work Thursday");
  assert.equal(day.details.proposal?.operation, 'callout');
  c.cancel();
  const no = await c.say('Rose said no');
  assert.equal(no.text, 'Rose Baker said no to Thu Dec 17 day CNA');
  c.apply();
  assert.deepEqual(
    c.world().offers.map((o) => o.status),
    ['declined'],
  );
  assert.deepEqual(
    c.world().absences.filter((a) => a.staffId === 'rose-baker'),
    [],
  );
  // A yes after a no is taken.
  await c.say('Rose agreed to work Thursday day');
  c.apply();
  assert.ok(c.holders('2026-12-17', 'day', 'CNA').includes('rose-baker'));
  assert.deepEqual(
    c.world().offers.map((o) => o.status),
    ['agreed'],
  );
});

test('a held post has no ask to draft: its holder is off it first', async () => {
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
  const [ask] = inspectView(world, held).fixes;
  assert.equal(ask?.kind, 'ask');
  assert.equal(ask?.message, null);
  assert.match(ask?.cost ?? '', new RegExp(`takes ${holder?.name.split(' ')[0]} off it$`));
});

test('a booking that leaves a post with no backup is flagged on the grid once applied', async () => {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  const thin = () => scheduleView(c.store, MON, '2026-12-16').cells.flatMap((x) => x.noBackup);
  const before = thin();
  await c.say('Nina Shah agreed to work Sun Dec 20 day RN');
  c.apply();
  const nina = c.world().assignments.find((a) => a.staffId === 'nina-shah' && a.date === '2026-12-20');
  assert.ok(nina && thin().includes(nina.id));
  assert.ok(before.every((id) => thin().includes(id)));
});

test("a who-to-tell draft goes out of date once a later change rewrites the same person's day, or undoes it", async () => {
  const c = await conversation();
  const changes = () => listMessages(c.store).flatMap((m) => (m.change ? [m.change] : []));
  await c.say('Ava called out sick Friday');
  const callout = c.apply().change;
  assert.ok(callout);
  const [cover] = callout.diff.added;
  assert.equal(cover?.staffId, 'rose-baker');

  await c.say('Lily needs Thursday off');
  c.apply();
  assert.deepEqual([...outOfDate(changes())], [], 'a change to other people leaves it standing');

  await c.say("Give Rose's Friday to Hannah");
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

test('a day out after a night shift says the night stays booked, however the day out is said', async () => {
  const overnight =
    "Kevin's Fri Dec 18 night ends at 7am Sat Dec 19 and stays booked: leave covers shifts that start on its days. Does that overnight need cover too?";
  for (const message of [
    'Kevin is out Saturday',
    "Kevin can't work Saturday",
    'Kevin is unavailable Saturday',
  ]) {
    const c = await conversation();
    const out = await c.say(message);
    assert.equal(out.details.notes?.at(-1), overnight, message);
    assert.equal(out.details.choices, undefined, message);
  }
});

test('a day before today is a read-only record: edits, outreach and openings get one plain refusal', async () => {
  const c = await conversation();
  const refused = 'Mon Dec 14 is past, so it stays as worked. I can change today and later.';
  for (const message of [
    'Remove Lily from Monday',
    'Put Hannah Schmidt on Mon Dec 14 day',
    'Maria is out Mon Dec 14',
    "Hannah can't work Mon Dec 14",
    'Ask Rose to work Monday day',
    'Fill Monday',
  ]) {
    const reply = await c.say(message);
    assert.equal(reply.text, refused, message);
    assert.equal(reply.details.proposal, undefined, message);
    assert.equal(reply.details.outreach, undefined, message);
  }
  assert.equal(
    (await c.say('Maria called out sick Monday through Wednesday')).text,
    'Mon Dec 14 – Tue Dec 15 are past, so they stay as worked. I can change today and later.',
  );
  // Questions about a past day read the record: who worked, and nothing open.
  assert.equal(
    (await c.say("What's open Monday?")).text,
    'Mon Dec 14 is past, so nothing on it is open: it shows what was worked.',
  );
  assert.match((await c.say("Who's working Monday?")).text, /^Mon Dec 14\nDay: /);
  assert.doesNotMatch((await c.say("Who's working Monday?")).text, /open/);
  // A week that runs into the past lists what is open today and later.
  assert.match((await c.say('What is open this week?')).text, /Thu Dec 17|Sun Dec 20/);
  assert.equal(c.head(), 0);
});

test('an edit to today can be undone today, and stays once the day is past', async () => {
  const c = await conversation();
  await c.say('Maria is out Wednesday');
  c.apply();
  const tomorrow = await conversation(null, new Date(2026, 11, 17, 9), c.store);
  const before = tomorrow.world();
  assert.equal(
    (await tomorrow.say('Undo')).text,
    '"Maria Garcia unavailable Wed Dec 16" changed Wed Dec 16, which is past, so it stays.',
  );
  assert.deepEqual(tomorrow.world(), before);
});

test('undoing a split of leave that began in the past takes back only the day it freed', async () => {
  const c = await conversation();
  insertAbsence(c.store, {
    staffId: 'ben-hall',
    start: '2026-12-10',
    end: '2026-12-18',
    kind: 'pto',
    shift: null,
  });
  const ben = () =>
    c
      .world()
      .absences.filter((a) => a.staffId === 'ben-hall')
      .map((a) => [a.start, a.end, a.kind]);
  await c.say("Ben isn't out Thursday after all");
  c.apply();
  assert.deepEqual(ben(), [
    ['2026-12-10', '2026-12-16', 'pto'],
    ['2026-12-18', '2026-12-18', 'pto'],
  ]);
  const undo = await c.say('Undo');
  assert.equal(undo.text, 'Undid: Ben Hall is no longer out Thu Dec 17.');
  assert.deepEqual(ben(), [['2026-12-10', '2026-12-18', 'pto']]);
});

// Plain questions and answers the grammar reads with no model.

test('an answer that is exactly one of the last choices sends that choice, and only right after it', async () => {
  const c = await conversation();
  const asked = await c.say('Maria called out');
  assert.equal(asked.text, 'Which day is Maria Garcia out? Today is Wed Dec 16.');
  const preview = await c.say('Thu Dec 17');
  assert.match(preview.text, /^Maria Garcia unavailable Thu Dec 17 · /);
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
  assert.match(
    lily.text,
    /^No: Lily Chen doesn't hold memory care\. Instead: nobody free holds memory care\./,
  );
  const maria = await c.say('Can Maria cover Mon Dec 21 day CNA with memory care?');
  assert.equal(maria.text, 'Yes, Maria Garcia could take the open Mon Dec 21 day CNA · memory care.');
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
  const removed = await c.say('Remove Ava from Friday');
  assert.equal(removed.details.proposal?.operation, 'replace');
  assert.deepEqual(removed.details.proposal?.input, { staff: 'Ava Wilson', date: '2026-12-18' });
  c.cancel();

  const find = await c.say('Can you find someone to cover Kevin on Friday night?');
  assert.match(find.text, /^If Kevin can't make it, for Fri Dec 18 night CNA: .* could\.$/);
  assert.equal((await c.say('Who can cover Kevin Friday night?')).text, find.text);

  assert.match((await c.say('Who has the most hours?')).text, /^Most hours, Dec 14 – 20: Amir Ali 40\/40h, /);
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
  assert.equal(
    bare.text,
    'Every Saturday from now on? I only keep the days someone usually works, not a single day like Sat Dec 19. To book Hannah Schmidt that day, say "Put Hannah Schmidt on Sat Dec 19".',
  );
  const weekly = await c.say('Every Saturday');
  assert.equal(weekly.text, 'Hannah Schmidt can work Saturday day shifts from Wed Dec 16');
  // "Available" reads the same way as "can work".
  assert.match((await c.say('Hannah is free Sunday')).text, /^Every Sunday from now on\? /);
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
  // One day is leave for that day, not a change to usual days.
  assert.equal((await c.say("Kevin can't work Friday")).details.proposal?.operation, 'callout');
});

test('undoing a fill tells exactly the people it takes off, and the screen stays on the week shown', async () => {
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
  const diff = undone.change?.diff;
  assert.ok(diff && diff.removed.length > 20);
  const telling = whoToTell(diff, staff, '2026-12-16');
  assert.deepEqual(
    telling.notices.map((n) => n.staffId).sort(),
    [...new Set(diff.removed.map((a) => a.staffId))].sort(),
  );
  assert.match(telling.summary ?? '', /^\d+ people are off shifts next week$/);
  // Nothing on the card guesses whether the week had gone out.
  assert.deepEqual(Object.keys(telling).sort(), ['notices', 'summary']);
  assert.equal(weekToShow(undone.change, MON), MON);
  // The card says the dates aren't on screen, once.
  assert.equal(datesLine(diff, MON), 'Dates: Dec 21 – 27, not on screen');
  assert.equal(datesLine(diff, '2026-12-21'), 'Dates: Dec 21 – 27');
  // The fill itself moved the screen to the week it filled.
  assert.equal(applied.change && weekToShow(applied.change, MON), '2026-12-21');

  await c.say('Swap Ava and Jordan on Friday');
  c.apply();
  const back = await c.say('Undo');
  assert.equal(back.change && whoToTell(back.change.diff, staff, '2026-12-16').notices.length, 2);
});

test("a manager's everyday questions and requests read as meant with no model", async () => {
  const c = await conversation();
  const cases: [string, string | RegExp][] = [
    [
      'Can Lily cover Thursday day CNA with memory care?',
      /^No: Lily Chen doesn't hold memory care\. Instead: /,
    ],
    ["Who's working Saturday day and night?", /^Sat Dec 19\nDay: .*\nEvening: .*\nNight: Owen Brooks \(RN\)/],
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
      "Maria Garcia's shift isn't open to ask Ben Hall about until it's logged as leave. Log it first? The preview shows who could cover, and you can ask Ben Hall about anything it leaves open.",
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

test('a question about an answer is answered and records nothing', async () => {
  const c = await conversation();
  await c.say('I asked Nina about Sunday day');
  c.apply();
  const head = c.head();
  for (const [message, answer] of [
    ['Nina said no?', 'Nina Shah was asked about Sun Dec 20 day RN, no answer yet.'],
    ['Did Nina say no?', 'Nina Shah was asked about Sun Dec 20 day RN, no answer yet.'],
    ['Has Nina answered?', 'Nina Shah was asked about Sun Dec 20 day RN, no answer yet.'],
    ['Did Caleb say no?', "Caleb Reed hasn't been asked about anything coming up."],
  ] as const) {
    const reply = await c.say(message);
    assert.equal(reply.text, answer, message);
    assert.equal(reply.details.proposal, undefined, message);
  }
  assert.equal(c.head(), head);
  await c.say('Nina said no');
  c.apply();
  assert.equal((await c.say('What did Nina say?')).text, 'Nina Shah said no to Sun Dec 20 day RN.');
});

test('a yes that fits two waiting asks asks which, and the button books exactly that one', async () => {
  const c = await conversation();
  const evening = coverageOn(c.world(), '2026-12-17').find((x) => x.shift === 'evening' && x.role === 'CNA');
  await c.say(`Thursdays need ${(evening?.rule.total ?? 0) + 1} CNAs on evening shift`);
  c.apply();
  await c.say('I asked Rose about Thursday day');
  c.apply();
  await c.say('I asked Rose about Thursday evening');
  c.apply();
  const head = c.head();
  // Typed later, not as the last card's button: it could mean either ask.
  await c.say("Who's working Friday?");
  const which = await c.say('Rose agreed');
  assert.equal(
    which.text,
    'No change made. Rose was asked about Thu Dec 17 day CNA and Thu Dec 17 evening CNA. Which did they agree to?',
  );
  assert.equal(c.head(), head);
  const yes = await c.press(which, 'Thu Dec 17 evening CNA');
  assert.deepEqual(
    yes.details.proposal?.diff.added.map((a) => [a.staffId, a.date, a.shift]),
    [['rose-baker', '2026-12-17', 'evening']],
  );
  c.apply();
  assert.deepEqual(
    c.world().offers.map((o) => [o.post.shift, o.status]),
    [
      ['day', 'asked'],
      ['evening', 'agreed'],
    ],
  );
});

test('a typed yes right after recording an ask still asks which when two asks are waiting', async () => {
  for (const order of [
    ['day', 'evening'],
    ['evening', 'day'],
  ]) {
    const c = await conversation();
    const evening = coverageOn(c.world(), '2026-12-17').find(
      (x) => x.shift === 'evening' && x.role === 'CNA',
    );
    await c.say(`Thursdays need ${(evening?.rule.total ?? 0) + 1} CNAs on evening shift`);
    c.apply();
    for (const shift of order) {
      await c.say(`I asked Rose about Thursday ${shift}`);
      c.apply();
    }
    const head = c.head();
    // The last card offers "Rose agreed" for the ask it recorded; typed, the words still mean either ask.
    const which = await c.say('Rose agreed');
    assert.equal(
      which.text,
      'No change made. Rose was asked about Thu Dec 17 day CNA and Thu Dec 17 evening CNA. Which did they agree to?',
      order.join(' then '),
    );
    assert.equal(c.pending(), null);
    assert.equal(c.head(), head);
    // Typing a choice's words reads them again; they name one post, so that's the one booked.
    const yes = await c.say('Thu Dec 17 day CNA');
    assert.deepEqual(previewed(yes), [
      'offer rose-baker 2026-12-17 day CNA asked->agreed',
      '+rose-baker 2026-12-17 day CNA',
    ]);
  }
});

test('recording an ask that could be about several shifts asks which, and records only that one', async () => {
  const c = await conversation();
  c.show('2026-12-21');
  const which = await c.say('I asked Ben about Friday');
  assert.equal(
    which.text,
    'No change made. Which shift is it, Fri Dec 25 day CNA · memory care, Fri Dec 25 evening CNA · memory care or Fri Dec 25 night CNA?',
  );
  assert.equal(c.pending(), null);
  const night = await c.press(which, 'Fri Dec 25 night CNA');
  assert.deepEqual(previewed(night), ['offer ben-hall 2026-12-25 night CNA none->asked']);
  const draft = await c.say('Ask Ben to work Friday');
  assert.deepEqual(
    draft.details.choices?.map((x) => x.label),
    ['Fri Dec 25 day CNA · memory care', 'Fri Dec 25 evening CNA · memory care', 'Fri Dec 25 night CNA'],
  );
  assert.equal(draft.details.outreach, undefined);
});

test('a no stays until they say yes: asking again, naming them, a fill or a handoff never books them', async () => {
  const c = await conversation();
  await c.say('Lily said no to Thursday day CNA');
  c.apply();
  const noes = () => c.world().offers.map((o) => `${o.staffId} ${o.post.date} ${o.post.shift} ${o.status}`);
  assert.deepEqual(noes(), ['lily-chen 2026-12-17 day declined']);
  const head = c.head();

  // The same no again, and an ask recorded over it, change nothing.
  assert.equal(
    (await c.say('Lily said no to Thursday day CNA')).text,
    'Already on record: Lily Chen said no to Thu Dec 17 day CNA. That stands until Lily says yes.',
  );
  assert.equal(
    (await c.say('I asked Lily about Thursday day CNA')).text,
    'Already on record: Lily Chen said no to Thu Dec 17 day CNA. That stands until Lily says yes.',
  );
  assert.equal(c.pending(), null);
  assert.equal(c.head(), head);
  assert.deepEqual(noes(), ['lily-chen 2026-12-17 day declined']);

  // A fill passes over her, and so does every way of naming her.
  const fill = await c.say('Fill Thursday');
  assert.deepEqual(
    fill.details.proposal?.diff.added.map((a) => a.staffId),
    ['rose-baker'],
  );
  c.apply();
  const give = await c.say("Give Rose's Thursday to Lily");
  assert.equal(give.details.proposal, undefined);
  assert.match(give.text, /Lily already said no to Thu Dec 17 day/);
  const callout = await c.say('Rose called out sick Thursday, Lily will cover');
  assert.equal(callout.details.proposal, undefined);
  assert.match(callout.text, /Lily already said no to Thu Dec 17 day/);
  assert.equal(c.head(), head + 1);

  // Naming her on an open post says so, and only her yes books it.
  await c.say('undo');
  const named = await c.say('Put Lily on Thursday day');
  assert.equal(named.text, 'No change made. Lily said no to Thu Dec 17 day CNA.');
  assert.deepEqual(
    named.details.choices?.map((x) => x.label),
    ['Lily changed their mind, book it'],
  );
  const yes = await c.press(named, 'Lily changed their mind, book it');
  assert.deepEqual(previewed(yes), [
    'offer lily-chen 2026-12-17 day CNA declined->agreed',
    '+lily-chen 2026-12-17 day CNA',
  ]);
  c.cancel();
  // Typed, the same reversal reads the same.
  const typed = await c.say('Lily changed her mind');
  assert.deepEqual(previewed(typed), [
    'offer lily-chen 2026-12-17 day CNA declined->agreed',
    '+lily-chen 2026-12-17 day CNA',
  ]);
  c.apply();
  await c.say('undo');
  assert.deepEqual(noes(), ['lily-chen 2026-12-17 day declined'], 'Undo takes the yes back');
});

test('a staffing need on a bare weekday asks this one or every one, and each button does what it says', async () => {
  const c = await conversation();
  const asked = await c.say('We need 2 RNs on Saturday night');
  assert.equal(asked.text, 'This Saturday (Sat Dec 19) or every Saturday?');
  assert.deepEqual(
    asked.details.choices?.map((x) => x.label),
    ['This Saturday', 'Every Saturday'],
  );
  assert.equal(c.pending(), null);
  assert.equal(c.head(), 0);

  const once = await c.press(asked, 'This Saturday');
  assert.equal(once.text, 'Night RN 1 → 2 on Sat Dec 19 only · Dec 14 – 20: adds 1 RN post, 1 open');
  c.cancel();
  const weekly = await c.press(asked, 'Every Saturday');
  assert.match(weekly.text, /^Night RN 1 → 2 every Saturday, from Wed Dec 16 on/);
  c.apply();
  const nightRn = (date: string) =>
    coverageOn(c.world(), date).find((x) => x.shift === 'night' && x.role === 'RN')?.rule.total;
  assert.deepEqual([nightRn('2026-12-19'), nightRn('2026-12-26')], [2, 2]);
  assert.deepEqual(c.world().overrides, []);
  // Dated, "every", plural and "weekends" phrasings go straight to a preview.
  for (const message of [
    'Sat Dec 26 night needs 3 RNs',
    'Every Sunday night needs 2 RNs',
    'Sunday nights need 2 RNs',
    'Weekends need 3 CNAs on day shift',
  ]) {
    const reply = await c.say(message);
    assert.ok(reply.details.proposal, `${message}: ${reply.text}`);
    c.cancel();
  }
});

test('two dated needs in one message are two changes, never one date list stretched over both', async () => {
  const c = await conversation();
  const asked = await c.say('Sat Dec 19 day needs 3 CNAs and Sun Dec 20 night needs 2 RNs');
  assert.equal(asked.text, 'Those are separate changes for different days. Send them one at a time:');
  assert.equal(c.pending(), null);
  const saturday = await c.press(asked, 'Sat Dec 19 day needs 3 CNAs');
  assert.deepEqual(
    saturday.details.proposal?.diff.overrides.map((o) => [o.date, o.shift, o.role, o.after?.total]),
    [['2026-12-19', 'day', 'CNA', 3]],
  );
  c.apply();
  const sunday = await c.press(asked, 'Sun Dec 20 night needs 2 RNs');
  assert.deepEqual(
    sunday.details.proposal?.diff.overrides.map((o) => [o.date, o.shift, o.role, o.after?.total]),
    [['2026-12-20', 'night', 'RN', 2]],
  );
});

test('time questions answer for the week and the days asked about, in the unit asked for', async () => {
  const c = await conversation();
  assert.equal(
    (await c.say('How many hours is Kevin working next week?')).text,
    'Kevin Tran is booked 0 of 40 hours Dec 21 – 27.',
  );
  assert.equal(
    (await c.say('How many shifts is Kevin working?')).text,
    'Kevin Tran is booked 5 shifts Dec 14 – 20 (40 of 40 hours).',
  );
  assert.equal((await c.say('Who has the most hours next week?')).text, 'Nobody is booked Dec 21 – 27 yet.');
  const days = (await c.say("Who's working Thursday and Saturday?")).text
    .split('\n')
    .filter((line) => /^\w{3} Dec \d+$/.test(line));
  assert.deepEqual(days, ['Thu Dec 17', 'Sat Dec 19']);
});

test('cover for a post someone still holds is said in words, and a holder over the rule needs none', async () => {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  await c.say('Nina Shah agreed to work Sun Dec 20 day RN');
  c.apply();
  const nina = await c.say('Who can cover for Nina Sunday?');
  assert.match(
    nina.text,
    /^If Nina can't make it, for Sun Dec 20 day RN: no direct cover \(.+\)\. It would take one of these, fewest people first: Ask James Wu/,
  );
  // Nothing on it reads as an open gap or drafts a change for a post Nina still holds.
  assert.equal(nina.details.gaps, undefined);
  assert.equal(nina.details.fixes, undefined);
  assert.equal(nina.details.choices, undefined);
  const held = c.world().assignments.find((a) => a.staffId === 'nina-shah' && a.date === '2026-12-20');
  assert.ok(held);
  assert.ok(inspectView(c.world(), held).fixes.length > 0, 'the inspector keeps its options');

  await c.say('Every Saturday day needs 1 CNA, 1 with memory care');
  c.apply();
  const rose = c.world().assignments.find((a) => a.staffId === 'rose-baker' && a.date === '2026-12-19');
  assert.ok(rose);
  assert.equal(inspectView(c.world(), rose).needed, false);
  assert.equal(
    (await c.say('Who can cover for Rose Saturday?')).text,
    "Rose is over the rule on Sat Dec 19 day, so nobody needs to cover if they can't make it.",
  );
});

test('a fill leaves anyone with an unanswered ask that day for their answer, and says so', async () => {
  const c = await conversation();
  await c.press(await c.say('Ask Rose to work Thursday day'), 'Mark as asked');
  c.apply();
  const given = await c.say('Fill Thursday');
  assert.deepEqual(given.details.notes, [
    "Rose Baker was asked about Thu Dec 17 day CNA and hasn't answered, so the fill leaves them off Thu Dec 17 and gives it to Lily Chen, so let Rose know.",
  ]);
  assert.ok(!given.details.proposal?.diff.added.some((a) => a.staffId === 'rose-baker'));
  c.cancel();
  await c.press(await c.say('Ask Lily to work Thursday day'), 'Mark as asked');
  c.apply();
  // With both asked, it goes to someone nobody asked.
  const held = await c.say('Fill Thursday');
  assert.deepEqual(
    held.details.proposal?.diff.added.map((a) => a.staffId),
    ['jordan-park'],
  );
  assert.equal(held.details.notes?.length, 2);
  c.cancel();
  // Taking someone off without naming who covers skips them too.
  const replaced = await c.say('Take Maria off Thursday');
  assert.ok(
    !replaced.details.proposal?.diff.added.some((a) => ['rose-baker', 'lily-chen'].includes(a.staffId)),
  );
});

test('a named booking still books someone with an ask out, with a warning, and their late no reads as a call-out', async () => {
  const c = await conversation();
  await c.press(await c.say('Ask Lily to work Thursday day'), 'Mark as asked');
  c.apply();
  const put = await c.say('Put Lily on Thursday day');
  assert.equal(put.text, 'Lily on Thu Dec 17 day CNA');
  assert.deepEqual(put.details.notes, [
    "Lily Chen was asked about Thu Dec 17 day CNA and hasn't answered; this books them on Thu Dec 17 day.",
  ]);
  c.apply();
  const no = await c.say('Lily said no');
  assert.match(no.text, /^Lily Chen unavailable Thu Dec 17 day/);
  assert.equal(
    no.details.notes?.[0],
    'Lily Chen said no to Thu Dec 17 day CNA after being booked on it, so this takes them off it.',
  );
  assert.deepEqual(
    no.details.proposal?.diff.removed.map((a) => `${a.staffId} ${a.date} ${a.shift}`),
    ['lily-chen 2026-12-17 day'],
  );
  c.apply();
  assert.equal((await c.say('Did Lily say no?')).text, 'Lily Chen said no to Thu Dec 17 day CNA.');
  assert.ok(!c.world().assignments.some((a) => a.staffId === 'lily-chen' && a.date === '2026-12-17'));
});

test('taking back a call-out reads its weekday as the call-out did, so it lands on the same leave', async () => {
  const c = await conversation();
  assert.match((await c.say('Maria is out Monday')).text, /^Maria Garcia unavailable Mon Dec 21/);
  c.apply();
  const back = await c.say("Maria isn't out Monday after all");
  assert.match(back.text, /^Maria Garcia is no longer out Mon Dec 21/);
  c.apply();
  assert.deepEqual(
    c.world().absences.filter((a) => a.staffId === 'maria-garcia' && a.start >= '2026-12-16'),
    [],
  );
});

test('a change to how many posts need a certification says so, even when nothing newly opens', async () => {
  const c = await conversation();
  const more = await c.say('This Thursday day shift needs 2 CNAs, 2 with memory care');
  assert.equal(
    more.text,
    'Day CNA 2 (1 memory care) → 2 (2 memory care) on Thu Dec 17 only · Dec 14 – 20: 1 CNA post now needs memory care',
  );
  c.cancel();
  const fewer = await c.say('This Thursday day shift needs 2 CNAs, 0 with memory care');
  assert.equal(
    fewer.text,
    'Day CNA 2 (1 memory care) → 2 on Thu Dec 17 only · Dec 14 – 20: 1 CNA post no longer needs memory care',
  );
});

test('a certified minimum above who holds it opens a post in the preview, and a new post the fill books is counted booked', async () => {
  const c = await conversation();
  const skilled = await c.say('every Saturday day needs 2 CNAs, 2 with memory care');
  assert.equal(
    skilled.text,
    'Day CNA 2 (1 memory care) → 2 (2 memory care) every Saturday, from Wed Dec 16 on · Dec 14 – 20: 1 CNA post newly open, needing memory care',
  );
  c.apply();
  const saturday = coverageOn(c.world(), '2026-12-19').find((x) => x.shift === 'day' && x.role === 'CNA');
  assert.deepEqual([saturday?.openSkilled, saturday?.over], [1, 1]);

  const rn = await c.say('every Saturday evening needs 1 RN and fill them');
  assert.equal(
    rn.text,
    'Evening RN 0 → 1 every Saturday, from Wed Dec 16 on; fills 1 of 1 opening · Dec 14 – 20: adds 1 RN post, all booked',
  );
  assert.deepEqual(
    rn.details.proposal?.diff.added.map((a) => `${a.date} ${a.shift} ${a.role}`),
    ['2026-12-19 evening RN'],
  );
});

test('a one-off weeks away moves the calendar to its week, and that week can be opened', async () => {
  const c = await conversation();
  const far = await c.say('Jan 9 day needs 4 CNAs');
  assert.equal(far.text, 'Day CNA 2 → 4 on Sat Jan 9 only · Jan 4 – 10: adds 2 CNA posts, 2 open');
  const applied = c.apply();
  assert.equal(applied.change && weekToShow(applied.change, MON), '2027-01-04');
  const view = scheduleView(c.store, '2027-01-04', '2026-12-16');
  assert.equal(view.week, '2027-01-04');
  const jan9 = view.cells.filter((x) => x.date === '2027-01-09' && x.shift === 'day' && x.role === 'CNA');
  assert.equal(
    jan9.reduce((n, x) => n + x.openSkilled + x.openGeneral, 0),
    4,
  );
});

test('someone only their hours or usual days keep off a post is a yes if they agree, not a no', async () => {
  const c = await conversation();
  const caleb = await c.say('Can Caleb cover for Maria Saturday?');
  assert.match(
    caleb.text,
    /^Only if Caleb agrees: Caleb would reach 48h that week \(limit 40h\)\. Otherwise: /,
  );
  assert.match(caleb.text, /Ask Caleb Reed: overtime, 40 → 48h/);
  assert.match((await c.say('Can Lily cover for Maria Saturday?')).text, /^No: /);
});

test('a no to a named shift is recorded even when the ask was made off the app', async () => {
  const c = await conversation();
  assert.deepEqual(c.world().offers, []);
  const no = await c.say('Hannah Schmidt said no to Thu Dec 17 day CNA');
  assert.equal(no.text, 'Hannah Schmidt said no to Thu Dec 17 day CNA');
  c.apply();
  assert.deepEqual(
    c.world().offers.map((o) => [o.staffId, o.post.date, o.post.shift, o.post.role, o.status]),
    [['hannah-schmidt', '2026-12-17', 'day', 'CNA', 'declined']],
  );
});

test('a need past the roster for one date says it stays open that day, not every time', async () => {
  const c = await conversation();
  const one = (await c.say('Saturday Dec 19 needs 12 RNs on day shift')).text;
  assert.match(one, /so at least 7 would stay open that day\. Set it anyway\?$/);
});

test('a bare weekday in a call-out is the next one from today, and asks when the week on screen has another', async () => {
  const c = await conversation();
  // On this week, Monday has passed: a call-out for Monday is the coming one.
  const monday = await c.say('Kevin called out sick Monday');
  assert.deepEqual(previewed(monday).slice(0, 1), ['away kevin-tran 2026-12-21 2026-12-21 sick']);
  c.cancel();
  c.show('2026-12-21');
  const which = await c.say('Rose called out sick Saturday');
  assert.equal(which.text, 'Which Saturday: Sat Dec 19 (the next one) or Sat Dec 26 (on screen)?');
  assert.equal(c.pending(), null);
  const sat = await c.press(which, 'Sat Dec 19');
  assert.deepEqual(previewed(sat).slice(0, 2), [
    'away rose-baker 2026-12-19 2026-12-19 sick',
    '-rose-baker 2026-12-19 day CNA',
  ]);
  c.cancel();
  // Leave planned ahead keeps the week on screen.
  const pto = await c.say('Maria is on PTO Saturday');
  assert.deepEqual(previewed(pto).slice(0, 1), ['away maria-garcia 2026-12-26 2026-12-26 pto']);
});

test('a clarification answers only what it asked: the shift and the kind of change stay as said', async () => {
  const c = await conversation();
  const hannah = await c.say('Hannah can work Saturday night');
  assert.deepEqual(
    hannah.details.choices?.map((x) => [x.label, x.message]),
    [['Every Saturday night', 'Hannah Schmidt can work Saturday nights from now on']],
  );
  for (const answer of [
    () => c.press(hannah, 'Every Saturday night'),
    async () => {
      await c.say('Hannah can work Saturday night');
      return c.say('Every Saturday night');
    },
  ]) {
    const weekly = await answer();
    assert.deepEqual(
      weekly.details.proposal?.diff.availability[0]?.after.filter((u) => u.weekday === 6),
      [{ weekday: 6, shift: 'night' }],
    );
    c.cancel();
  }

  const maria = await c.say('Maria is out sick Saturday day, ask Ben to cover');
  const logged = await c.say('Log Maria Garcia out');
  assert.deepEqual(previewed(logged), [
    'away maria-garcia 2026-12-19 2026-12-19 sick day',
    '-maria-garcia 2026-12-19 day CNA memory_care',
  ]);
  c.cancel();
  assert.ok(maria.details.choices?.[0]?.call);

  await c.say('Lily is out sick Thursday day');
  c.apply();
  await c.say('Lily is out sick Thursday evening');
  c.apply();
  const day = await c.say("Lily isn't out Thursday day after all");
  assert.equal(day.text, 'Lily Chen is no longer out Thu Dec 17 day');
  assert.deepEqual(previewed(day), ['back lily-chen 2026-12-17 2026-12-17 sick day']);
  c.cancel();
  const both = await c.say("Lily isn't out Thursday after all");
  assert.equal(both.text, 'Lily Chen is no longer out Thu Dec 17 day and Thu Dec 17 evening');
});

test('a gap a reply named reads filled only when someone took it, and no longer open when a rule closed it', async () => {
  const c = await conversation();
  const pto = await c.say('Maria is on PTO Saturday');
  assert.equal(pto.text, 'Maria Garcia on PTO Sat Dec 19 · 1 memory care CNA newly open · 2 people to ask');
  c.apply();
  const [gap] = pto.details.gaps ?? [];
  if (!gap) throw new Error('No gap');
  const since = listMessages(c.store).findIndex((m) => m.id === pto.id);
  const now = () => gapState(scheduleView(c.store, MON, '2026-12-16'), listMessages(c.store), gap, since);
  assert.equal(now(), 'open');
  await c.press(await c.say('Put Ben on Saturday day'), 'Ben already agreed, book it');
  c.apply();
  assert.equal(now(), 'filled');
  await c.say('Undo');
  assert.equal(now(), 'open');
  await c.say('This Saturday day shift needs 1 CNA, 0 with memory care');
  c.apply();
  assert.equal(now(), 'closed');
});

test("a standing rule's shortage is computed without one week's override, which keeps its own", async () => {
  const c = await conversation();
  await c.say('This Saturday day shift needs 5 CNAs, 4 with memory care');
  assert.match(c.apply().text, /Sat Dec 19 is short at least 1: 4 hold memory care, for 5 certified posts\./);
  await c.say('Every Saturday day shift needs 3 CNAs, 2 with memory care');
  const standing = c.apply().text;
  assert.doesNotMatch(standing, /is short/);
  assert.match(standing, /Dec 21 – 27: adds 1 CNA post, 1 open/);
});

test('a shift today that has ended stays as worked: calling out after it changes nothing, and the rest of the time off is one button away', async () => {
  const c = await conversation(null, new Date(2026, 11, 16, 22));
  const total = () => scheduleView(c.store, MON, '2026-12-16').cells.reduce((n, x) => n + x.required, 0);
  const required = total();
  assert.equal(
    (await c.say('Maria called out sick today')).text,
    "Maria Garcia's Wed Dec 16 day ended at 3pm, so it stays as worked. I can change shifts still to come.",
  );
  const both = await c.say('Maria is out sick today and tomorrow');
  assert.deepEqual(
    both.details.choices?.map((x) => [x.label, x.message]),
    [['Log Maria out from Thu Dec 17', 'Maria Garcia is out sick Thu Dec 17']],
  );
  assert.equal(c.pending(), null);
  assert.deepEqual(
    c.shifts('maria-garcia').filter((s) => s.startsWith('2026-12-16')),
    ['2026-12-16 day CNA'],
  );
  assert.equal(
    (await c.say('Put Hannah on Wednesday day')).text,
    'Wed Dec 16 day ended at 3pm, so it stays as worked. I can change shifts still to come.',
  );
  assert.equal(
    (await c.say('Who can cover Wednesday day CNA?')).text,
    'Wed Dec 16 day ended at 3pm, so nothing on it is open: it shows what was worked.',
  );
  await c.press(both, 'Log Maria out from Thu Dec 17');
  c.apply();
  assert.deepEqual(
    c
      .shifts('maria-garcia')
      .filter((s) => s.startsWith('2026-12-1'))
      .slice(-3),
    ['2026-12-15 day CNA', '2026-12-16 day CNA', '2026-12-19 day CNA'],
  );
  assert.equal(total(), required);
});

test('a drafted ask goes out of date once it is answered, the post is booked or its need changes, and not before', async () => {
  const c = await conversation();
  const stale = (draft: MessageView) => {
    const messages = listMessages(c.store);
    const since = messages.findIndex((m) => m.id === draft.id);
    const later = messages.slice(since + 1).flatMap((m) => (m.change ? [m.change] : []));
    if (!draft.details.outreach) throw new Error('No drafted ask');
    return draftOutOfDate(draft.details.outreach, later);
  };
  const hannah = await c.say('Ask Hannah about Thursday day');
  await c.say('Maria is on PTO Saturday');
  c.apply();
  assert.equal(stale(hannah), false);
  await c.press(hannah, 'Hannah said no');
  c.apply();
  assert.equal(stale(hannah), true);

  const rose = await c.say('Ask Rose about Thursday day');
  assert.equal(rose.details.outreach?.staffId, 'rose-baker');
  await c.say('Put Lily on Thursday day');
  c.apply();
  assert.equal(stale(rose), true);

  const nina = await c.say('Ask Nina about Sunday day');
  assert.equal(stale(nina), false);
  await c.say('This Sunday day shift needs 0 RNs');
  c.apply();
  assert.equal(stale(nina), true);
});

test('a drafted ask goes out of date once the person goes on leave that day or their usual days change', async () => {
  const stale = (c: Awaited<ReturnType<typeof conversation>>, draft: MessageView) => {
    const messages = listMessages(c.store);
    const since = messages.findIndex((m) => m.id === draft.id);
    const later = messages.slice(since + 1).flatMap((m) => (m.change ? [m.change] : []));
    if (!draft.details.outreach) throw new Error('No drafted ask');
    return draftOutOfDate(draft.details.outreach, later);
  };
  const c = await conversation();
  const ben = await c.say('Ask Ben about Thursday day');
  await c.say('Hannah is on PTO Thursday');
  c.apply();
  assert.equal(stale(c, ben), false, "someone else's leave leaves it standing");
  await c.say('Ben is on PTO Thursday through Friday');
  c.apply();
  assert.equal(stale(c, ben), true);

  const d = await conversation();
  const hannah = await d.say('Ask Hannah about Thursday day');
  await d.say('Hannah can no longer work Mondays');
  d.apply();
  assert.equal(stale(d, hannah), true);
});

test("a one-day requirement change opens the phone's day picker on that day", async () => {
  const c = await conversation();
  await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  const applied = c.apply();
  assert.equal(applied.change && firstChanged(applied.change, weekDates(MON)), '2026-12-19');
});

test("a no is to the shift, whichever post's certification the ask named: the fill passes over every post on it", async () => {
  const c = await conversation();
  c.show('2026-12-21');
  const asked = await c.say('I asked Maria about Sat Dec 26 day CNA');
  assert.ok(c.pending(), asked.text);
  c.apply();
  await c.say('Maria said no');
  c.apply();
  assert.deepEqual(
    c.world().offers.map((o) => `${o.staffId} ${o.post.date} ${o.post.shift} ${o.status}`),
    ['maria-garcia 2026-12-26 day declined'],
  );
  const fill = await c.say('Fill all open shifts');
  const maria = fill.details.proposal?.diff.added.filter((a) => a.staffId === 'maria-garcia') ?? [];
  assert.ok(maria.length > 0);
  assert.deepEqual(
    maria.filter((a) => a.date === '2026-12-26'),
    [],
  );
});

test('an ask card answers with its own yes and no while it is the newest reply and current, and the answer still waits for Apply', async () => {
  const c = await conversation();
  const ask = await c.say('Ask Nina about Sunday day');
  const answers = askAnswers(ask, true, false);
  assert.deepEqual(
    [answers?.yes.label, answers?.no.label],
    ['Nina agreed', 'Nina said no'],
    'the card offers exactly the reply’s agreed and said-no choices',
  );
  assert.equal(askAnswers(ask, true, true), null, 'an out-of-date ask offers no answer');
  assert.equal(askAnswers(ask, false, false), null, 'an ask a later reply followed offers no answer');

  const head = c.head();
  const shifts = c.shifts('nina-shah');
  const yes = await c.press(ask, answers?.yes.label ?? '');
  assert.equal(c.head(), head, 'pressing yes writes nothing');
  assert.deepEqual(c.shifts('nina-shah'), shifts, 'pressing yes books nobody');
  assert.deepEqual(
    yes.details.proposal?.diff.offers.map((o) => `${o.staffId} ${o.post.date} ${o.post.shift} ${o.after}`),
    ['nina-shah 2026-12-20 day agreed'],
    'the yes previews her answer to the post she was asked about',
  );
  c.apply();
  assert.deepEqual(c.holders('2026-12-20', 'day', 'RN'), ['nina-shah'], 'Apply books her on it');
});
