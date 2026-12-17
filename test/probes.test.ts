import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatDay } from '../src/domain/dates';
import { apply, respond } from '../src/server/chat';
import { read } from '../src/server/chat/local';
import { Store } from '../src/server/db';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { inspectView, scheduleView } from '../src/server/views';
import { MON } from './fixtures';
import { sendAndApply } from './session';
import { scripted } from './table';

// Messages that once did the wrong thing, each with what it does now. Every one is sent
// against a fresh demo; nothing writes until its preview is applied.

const NOW = new Date(2026, 11, 16, 9);
const ctx = { today: '2026-12-16', week: MON, from: MON };

async function demo() {
  const { store } = await Store.open(null);
  seed(store, MON);
  const say = async (message: string, week = MON) => {
    const reply = (await respond(store, null, { message, head: headChange(store), week }, NOW)).messages.at(
      -1,
    );
    assert.ok(reply, message);
    return reply;
  };
  /** Sends and applies whatever it previews, as a manager agreeing to it. */
  const accept = async (message: string, week = MON) =>
    sendAndApply(store, null, { message, head: headChange(store), week }, NOW);
  return { store, say, accept, world: () => loadWorld(store) };
}

const PROBES = [
  'Can you ask Caleb to cover for Maria Saturday?',
  'Ask Caleb to cover for Maria Saturday',
  'Caleb can cover for Maria Saturday',
  'Maria requested Saturday off',
  'Maria is not coming in Saturday',
  'Mari is out Saturday',
  'M is out Saturday',
  'Sam is out sick on Friday, ask Lily to cover',
  'We have 3 CNAs Saturday day',
  'Weekends need 3 CNAs total for day and evening',
  'Saturday day 3 CNAs and Sunday night 2 RNs',
  'Weekends need 3 CNAs on days and 2 on nights',
  'Weekends need 3 CNAs on day shift, 0 with med pass',
  'Saturday day needs 2 CNAs, 1 with med pass',
  'Saturday day needs 2 CNAs, 1 with med pass and fill them',
  'Saturday day needs 2 CNAs, 0 with med pass',
  'Fill Dec 21 and Dec 30',
  'Fill Dec 21 and Jan 4',
  'What is open Monday and Friday?',
  'Who can cover Sunday day RN?',
  'Can Owen cover Sunday day RN?',
  'Can Lily cover for Maria Saturday as RN?',
  'Fill the rest of the week',
  'Fill tomorrow night',
  'Fill next week',
  'Weekends need 6 RNs on day shift and fill them',
  'Maria is out Dec 19 through Dec 21',
  'Jordan wants Saturday off',
  'Maria is out Saturday, Lily will cover',
  'Maria is out Saturday and Sunday, Caleb will cover',
  "Give Leo's Tuesday to Noah",
  'Undo',
];

test('no message writes by itself: each one answers, asks or previews', async () => {
  const { store, say, world } = await demo();
  const before = world();
  for (const message of PROBES) {
    await say(message);
    assert.equal(headChange(store), 0, message);
  }
  // Asks are recorded as asks; nothing on the schedule moves.
  assert.deepEqual({ ...world(), offers: [] }, { ...before, offers: [] });
});

test('asking, a request and an observation are told apart', async () => {
  const { say } = await demo();
  const ask = await say('Can you ask Caleb to cover for Maria Saturday?');
  assert.equal(ask.details.outreach?.to, 'Caleb Reed');
  assert.equal(ask.details.proposal, undefined);
  assert.match(
    (await say('Maria requested Saturday off')).details.proposal?.summary ?? '',
    /^Approved Maria Garcia's request/,
  );
  assert.equal((await say('We have 3 CNAs Saturday day')).details.proposal, undefined);
  const both = await say('Sam is out sick on Friday, ask Lily to cover');
  assert.deepEqual(
    both.details.choices?.map((c) => c.message),
    ['Sam Torres called out sick Fri Dec 18', "Ask Lily Chen to cover Sam Torres's sick leave Fri Dec 18"],
  );
});

test('a certified minimum survives a zero for another certification, so the handoff it guarded is refused', async () => {
  const { say, accept } = await demo();
  assert.match((await say('Saturday day needs 2 CNAs, 0 with med pass')).text, /^Nothing to change/);
  await accept('Weekends need 3 CNAs on day shift, 0 with med pass');
  const lily = await say("Give Maria's Saturday to Lily");
  assert.equal(lily.details.proposal, undefined);
  assert.match(lily.text, /Lily isn't certified for memory care/);
  assert.match((await say('Saturday day needs 2 CNAs, 1 with med pass')).text, /holds one certification/);
});

test('named dates stay exactly those dates', async () => {
  const { say } = await demo();
  assert.match((await say('Fill Dec 21 and Dec 30')).text, /^I can only do those one stretch at a time/);
  assert.match((await say('Fill Dec 21 and Jan 4')).text, /^I can only do those one stretch at a time/);
  const open = await say('What is open Monday and Friday?');
  assert.doesNotMatch(open.text, /Thu|Wed|Tue|Sat|Sun/);
});

test('every answer about cover comes from the inspector’s search', async () => {
  const { say, world } = await demo();
  assert.match((await say('Who can cover Sunday day RN?')).text, /no direct cover/);
  assert.match(
    (await say('Can Owen cover Sunday day RN?')).text,
    /^Not directly: Owen Brooks works Sun Dec 20 night RN/,
  );
  assert.match(
    (await say('Can Lily cover for Maria Saturday as RN?')).text,
    /works Sat Dec 19 day as CNA, not RN/,
  );
  const leo = world().assignments.find((a) => a.staffId === 'leo-scott' && a.date === '2026-12-15');
  assert.ok(leo);
  const noah = inspectView(world(), leo).options.some((o) => o.name === 'Noah Davis');
  assert.equal((await say('Can Noah cover for Leo Tuesday?')).text.startsWith('Yes'), noah);
});

test('a shift-only absence is offered as a handoff that leaves the person bookable', async () => {
  const { say } = await demo();
  const choices = (await say('Maria is out Saturday day')).details.choices ?? [];
  assert.deepEqual(
    choices.map((c) => c.label),
    ['Out Sat Dec 19', 'Only the day shift, Maria stays bookable'],
  );
});

test('every drafted command reads back as the change it names', async () => {
  const { store, say, world } = await demo();
  const staff = world().staff;
  const wrong: string[] = [];
  const reads = (message: string, name: string, input: object = {}) => {
    const reading = read(message, ctx, staff);
    const local = 'intent' in reading ? reading.local : reading;
    const ok =
      local.kind === 'call' &&
      local.name === name &&
      Object.entries(input).every(([k, v]) => (local.input as Record<string, unknown>)[k] === v);
    if (!ok) wrong.push(message);
  };
  // Every handoff the inspector offers, across the week.
  for (const c of scheduleView(store, MON, ctx.today).cells) {
    for (const a of c.assigned) {
      const holder = staff.find((s) => s.id === a.staffId)?.name ?? '';
      for (const o of inspectView(world(), a).options) {
        reads(`Give ${holder}'s ${formatDay(a.date)} to ${o.name}`, 'replace', {
          staff: holder,
          replacement: o.name,
        });
      }
    }
  }
  // The ways to close a gap, and what asking and a refused cover draft.
  const fill = await say('Fill all open shifts');
  for (const f of fill.details.fixes ?? []) reads(f.message, f.kind === 'ask' ? 'agreed' : 'assign');
  reads((await say('Ask Ben to cover for Maria Saturday')).details.suggestion?.message ?? '', 'agreed', {
    staff: 'Ben Hall',
  });
  for (const c of (await say('Sam is out sick on Friday, ask Lily to cover')).details.choices ?? [])
    reads(
      c.message,
      c.message.startsWith('Ask') ? 'ask_staff' : 'callout',
      c.message.startsWith('Ask') ? { kind: 'sick', absent: 'Sam Torres' } : {},
    );
  for (const c of (await say('Maria is out Saturday, Lily will cover')).details.choices ?? [])
    reads(c.message, 'callout');
  assert.deepEqual(wrong, []);
});

test('an old draft sent after the schedule moved is planned again at its cost now, before anything changes', async () => {
  const { store, say, accept, world } = await demo();
  const fill = await accept('Fill all open shifts');
  const grace = fill.preview?.messages.at(-1)?.details.fixes?.find((f) => f.message.startsWith('Grace'));
  assert.match(grace?.text ?? '', /32\/40h/);
  await accept('Friday day needs 2 RNs');
  await accept('Put Grace on Friday day RN');
  const head = headChange(store);
  const before = world();
  const again = await say(grace?.message ?? '');
  assert.match(again.details.proposal?.diff.added[0]?.reason ?? '', /overtime, 40 → 48h/);
  assert.equal(headChange(store), head);
  assert.deepEqual(world(), before);
});

test('"the rest of the week" on Wednesday fills from Wednesday', async () => {
  const { say, accept } = await demo();
  await accept('Weekdays need 3 CNAs on day shift', '2026-12-21');
  const rest = await say('Fill the rest of the week');
  const dates = rest.details.proposal?.diff.added.map((a) => a.date) ?? [];
  assert.ok(dates.length > 0);
  assert.ok(
    dates.every((d) => d >= ctx.today),
    dates.join(' '),
  );
});

test('a preview shows the gap it would leave and the ways to close it, before Apply', async () => {
  const { store, accept } = await demo();
  await accept('Maria is out Saturday');
  await accept('Caleb is out Saturday');
  const model = scripted({ call: ['callout', { staff: 'Ben', start: '2026-12-19', kind: 'sick' }] });
  const sent = await respond(
    store,
    model,
    { message: 'Ben is under the weather Saturday', week: MON, head: headChange(store) },
    NOW,
  );
  const preview = sent.messages.at(-1);
  assert.equal(preview?.handledBy, 'model');
  assert.ok(preview?.details.proposal);
  assert.equal(preview?.details.gaps?.[0]?.skill, 'memory_care');
  assert.ok((preview?.details.fixes ?? []).length > 0);
  const applied = apply(
    store,
    { proposal: preview?.id ?? 0, head: headChange(store), week: MON },
    NOW,
  ).messages.at(-1);
  assert.deepEqual(applied?.details.gaps, preview?.details.gaps);
});

test('negations and Undo stay with the grammar; what a model reads is recorded per reply', async () => {
  const { store } = await demo();
  const model = scripted({ call: ['ask', { question: 'Which day?' }] });
  const routes: [string, string | null, number][] = [];
  for (const message of [
    "Don't fill Friday",
    'Undo',
    'What if Maria is out Saturday?',
    'Who is on the floor tomorrow?',
  ]) {
    const calls = model.calls();
    const sent = await respond(store, model, { message, week: MON, head: headChange(store) }, NOW);
    routes.push([message, sent.messages.at(-1)?.handledBy ?? null, model.calls() - calls]);
  }
  assert.deepEqual(routes, [
    ["Don't fill Friday", 'local', 0],
    ['Undo', 'local', 0],
    ['What if Maria is out Saturday?', 'model', 1],
    ['Who is on the floor tomorrow?', 'model', 1],
  ]);
  assert.equal(headChange(store), 0);
});
