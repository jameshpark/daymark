import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import type { MessageView } from '../src/domain/api';
import { SHIFTS, type Role, type World } from '../src/domain/model';
import { draftOutOfDate } from '../src/domain/tell';
import { describeShortage, shortages } from '../src/scheduler/capacity';
import { ruleFor } from '../src/scheduler/coverage';
import { listMessages } from '../src/server/repo';
import { inspectView } from '../src/server/views';
import { conversation } from './conversation';
import { facts } from './facts';
import { scripted, type Call } from './table';

// A shortage is proven from the roster, never from a search that came up empty: more posts on a
// date than people who hold the role and certification and aren't on leave for all of them.

const SAT = '2026-12-19';
const NEXT_SAT = '2026-12-26';
const outside = (reply: MessageView) => (reply.details.fixes ?? []).filter((f) => f.kind === 'outside');

/** Saturday needs 3 memory care CNAs over day and evening, and only Caleb and Priya are left to hold it. */
async function hardSaturday() {
  const c = await conversation();
  await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  c.apply();
  await c.say('Maria is on PTO Saturday');
  c.apply();
  const ben = await c.say('Ben is out sick Saturday');
  c.apply();
  return { c, ben };
}

test('a proven shortage shows its arithmetic, the asks that still close part of it, and the outside cover the rest needs', async () => {
  const { c, ben } = await hardSaturday();
  assert.deepEqual(shortages(c.world(), SAT).map(describeShortage), [
    'Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts.',
  ]);
  assert.match(ben.text, /^Ben Hall out sick Sat Dec 19/);
  const cover = await c.say('Who can cover Saturday day CNA?');
  assert.match(cover.text, /^For Sat Dec 19 day CNA · memory care \(2 open\): no direct cover/);
  assert.match(
    cover.text,
    /Caleb and Priya can cover at most 2 of the 3 certified posts\. However the day is arranged, one stays open without outside cover\. Asking or a move can still close the rest, fewest people first:$/,
  );
  assert.deepEqual(
    cover.details.fixes?.map((f) => [f.label, f.kind]),
    [
      ['Ask Caleb', 'ask'],
      ['Draft an outside-cover request', 'outside'],
    ],
  );
});

test('the open post in the inspector shows the same arithmetic beside the asks still worth making and outside cover', async () => {
  const { c } = await hardSaturday();
  const view = inspectView(c.world(), { date: SAT, shift: 'day', role: 'CNA', skill: 'memory_care' });
  assert.equal(
    view.noFix,
    'Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts. However the day is arranged, one stays open without outside cover.',
  );
  assert.deepEqual(
    view.fixes.map((f) => [f.label, f.kind]),
    [
      ['Ask Caleb', 'ask'],
      ['Draft an outside-cover request', 'outside'],
    ],
  );
});

test('the same shortage reads the same whichever came first, Ben calling out or Caleb agreeing', async () => {
  // Ben out first: Caleb can still close one of the two, outside cover the other.
  const first = (await hardSaturday()).c;
  await first.say('Ask Caleb to work Saturday day CNA');
  const yes = await first.say('Caleb agreed to work Saturday day');
  assert.ok(yes.details.proposal, yes.text);
  first.apply();
  const after = await first.say('Who can cover Saturday day CNA?');
  assert.match(after.text, /^For Sat Dec 19 day CNA · memory care: no direct cover/);
  assert.match(after.text, /However the day is arranged, one stays open without outside cover\.$/);
  assert.deepEqual(
    after.details.fixes?.map((f) => f.kind),
    ['outside'],
  );
  assert.deepEqual(shortages(first.world(), SAT).map(describeShortage), [
    'Sat Dec 19 is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts.',
  ]);
});

test("recording Caleb's no counts every post still open, and who can cover it lists them all", async () => {
  const { c } = await hardSaturday();
  const draft = await c.say('Ask Caleb to work Saturday day CNA');
  await c.press(draft, 'Mark as asked');
  c.apply();
  const no = await c.say('Caleb said no');
  assert.match(
    no.text,
    /^Caleb Reed said no to Sat Dec 19 day CNA · memory care · 2 memory care CNAs still open/,
  );
  c.apply();
  const cover = await c.say('Who can cover it?');
  assert.match(cover.text, /^For Sat Dec 19 day CNA · memory care \(2 open\): /);
});

test('a post short of RNs still lists who could be asked or moved, so the roster is not called empty', async () => {
  const c = await conversation();
  await c.say('This Saturday day needs 5 RNs');
  c.apply();
  const view = inspectView(c.world(), { date: SAT, shift: 'day', role: 'RN', skill: null });
  assert.match(view.noFix ?? '', /^Sat Dec 19 is short at least 2: /);
  assert.deepEqual(
    view.fixes.map((f) => f.kind),
    ['ask', 'move', 'outside'],
  );
});

test('leave for one shift leaves the person able to work the others, so it proves no shortage', async () => {
  const c = await conversation();
  await c.say('This Saturday day shift needs 3 CNAs, 2 with memory care');
  c.apply();
  await c.say('Maria is on PTO Saturday');
  c.apply();
  await c.say('Ben is out sick Saturday day');
  c.apply();
  assert.equal(
    c.world().absences.find((a) => a.staffId === 'ben-hall')?.shift,
    'day',
    'the leave is for the day shift only',
  );
  // Ben can still take the certified evening post and free Priya for the day.
  assert.deepEqual(shortages(c.world(), SAT), []);
  assert.deepEqual(outside(await c.say('Who can cover Saturday day CNA?')), []);
});

test('leave for one shift that leaves too few for that shift proves a shortage on that shift', async () => {
  const c = await conversation();
  for (const message of [
    'This Saturday day shift needs 3 CNAs, 3 with memory care',
    'Maria is out Saturday day',
    'Ben is out Saturday day',
  ]) {
    await c.say(message);
    c.apply();
  }
  assert.deepEqual(shortages(c.world(), SAT).map(describeShortage), [
    'Sat Dec 19 day is short at least 1: 4 hold memory care; Ben and Maria are out; Caleb and Priya can cover at most 2 of the 3 certified posts.',
  ]);
  const cover = await c.say('Who can cover Saturday day CNA?');
  assert.deepEqual(
    outside(cover).map((f) => f.message),
    ['Draft an outside-cover request for Sat Dec 19 day CNA with memory care'],
  );
});

test('Undo of the leave that made the shortage takes the shortage back, and the request drafted retires', async () => {
  const { c } = await hardSaturday();
  const request = await c.say('Draft an outside-cover request for Sat Dec 19 day CNA with memory care');
  assert.ok(request.details.request);
  const since = listMessages(c.store).length;
  assert.equal((await c.say('Undo')).text, 'Undid: Ben Hall out sick Sat Dec 19.');
  assert.deepEqual(shortages(c.world(), SAT), []);
  const later = listMessages(c.store)
    .slice(since)
    .flatMap((m) => (m.change ? [m.change] : []));
  assert.ok(draftOutOfDate(request.details.request, later));
});

test('next Saturday keeps the standing rule and proves no shortage', async () => {
  const { c } = await hardSaturday();
  assert.deepEqual(shortages(c.world(), NEXT_SAT), []);
  c.show('2026-12-21');
  const fill = await c.say('Fill next week');
  assert.deepEqual(outside(fill), []);
  assert.doesNotMatch(fill.text, /is short/);
});

test('a gap people could close by agreeing is not a shortage: it never escalates', async () => {
  const c = await conversation();
  c.show('2026-12-21');
  await c.say('Fill all open shifts');
  c.apply();
  const sick = await c.say('Caleb called out sick Dec 22');
  assert.equal(sick.text, 'Caleb Reed out sick Tue Dec 22 · 1 memory care CNA newly open · 2 people to ask');
  assert.deepEqual(
    sick.details.fixes?.map((f) => [f.label, f.kind]),
    [
      ['Ask Ben', 'ask'],
      ['Ask Maria', 'ask'],
    ],
  );
  c.apply();
  assert.deepEqual(shortages(c.world(), '2026-12-22'), []);
  assert.deepEqual(outside(await c.say('Who can cover Tue Dec 22 day CNA?')), []);
});

test('an outside-cover request is for one opening the manager picks, with a cost only from a configured rate', async () => {
  const { c } = await hardSaturday();
  await c.say('This Saturday evening shift needs 4 CNAs, 1 with memory care');
  c.apply();
  const before = facts(c.store);
  const which = await c.say('Draft an outside-cover request for Saturday');
  assert.match(which.text, /^Which opening is the request for: /);
  assert.deepEqual(
    which.details.choices?.map((x) => x.message),
    [
      'Draft an outside-cover request for Sat Dec 19 day CNA with memory care',
      'Draft an outside-cover request for Sat Dec 19 evening CNA',
    ],
  );
  assert.equal(which.details.request, undefined);

  const plain = await c.say('Draft an outside-cover request for Sat Dec 19 day CNA with memory care');
  assert.doesNotMatch(plain.text, /\$/);
  process.env.AGENCY_RATE = '58';
  try {
    const costed = await c.say('Draft an outside-cover request for Sat Dec 19 day CNA with memory care');
    assert.match(costed.text, / At \$58 an hour, 8 hours comes to about \$464, an estimate at that rate\.$/);
  } finally {
    delete process.env.AGENCY_RATE;
  }
  assert.equal(
    (await c.say('Draft an outside-cover request for Saturday night')).text,
    "Nothing like that is open Sat Dec 19, so there's no outside cover to ask for.",
  );
  assert.equal(facts(c.store), before, 'drafting writes nothing');
});

test('the request retires when the opening fills', async () => {
  const { c } = await hardSaturday();
  const request = await c.say('Draft an outside-cover request for Sat Dec 19 day CNA with memory care');
  assert.ok(request.details.request);
  const since = listMessages(c.store).length;
  await c.say('This Saturday day shift needs 2 CNAs, 1 with memory care');
  c.apply();
  const later = listMessages(c.store)
    .slice(since)
    .flatMap((m) => (m.change ? [m.change] : []));
  assert.ok(draftOutOfDate(request.details.request, later));
});

/**
 * Whether a date's posts for a role can all be staffed, ignoring everything a
 * manager could ask someone to waive: each post goes to a different person who
 * holds the role and its certification and isn't on leave for that shift.
 */
function staffable(world: World, date: string, role: Role): boolean {
  const posts = SHIFTS.flatMap((shift) => {
    const r = ruleFor(world, date, shift, role);
    return [
      ...Array.from({ length: r.skilled }, () => ({ shift, skill: r.skill })),
      ...Array.from({ length: r.total - r.skilled }, () => ({ shift, skill: null })),
    ];
  });
  const fits = (staffId: string, p: (typeof posts)[number]) => {
    const x = world.staff.find((y) => y.id === staffId);
    return (
      !!x &&
      x.roles.includes(role) &&
      (!p.skill || x.skills.includes(p.skill)) &&
      !world.absences.some(
        (a) => a.staffId === staffId && a.start <= date && date <= a.end && (!a.shift || a.shift === p.shift),
      )
    );
  };
  const holder = new Map<number, string>();
  const place = (staffId: string, seen: Set<number>): boolean =>
    posts.some((p, i) => {
      if (seen.has(i) || !fits(staffId, p)) return false;
      seen.add(i);
      const other = holder.get(i);
      if (other !== undefined && !place(other, seen)) return false;
      holder.set(i, staffId);
      return true;
    });
  for (const x of world.staff) place(x.id, new Set());
  return holder.size === posts.length;
}

const holder = fc.constantFrom('Maria Garcia', 'Priya Rao', 'Caleb Reed', 'Ben Hall');
const counts = (shift: 'day' | 'evening') =>
  fc
    .record({ total: fc.integer({ min: 1, max: 4 }), skilled: fc.integer({ min: 0, max: 3 }) })
    .map(({ total, skilled }): Call => [
      'set_coverage',
      {
        rules: [
          {
            days: ['saturday'],
            shift,
            role: 'CNA',
            total,
            skilled: { skill: 'memory_care', count: Math.min(skilled, total) },
          },
        ],
        only: [SAT],
      },
    ]);
const leave = fc
  .record({
    staff: holder,
    kind: fc.constantFrom('sick', 'pto'),
    shift: fc.option(fc.constantFrom('day', 'evening')),
  })
  .map(({ staff, kind, shift }): Call => ['callout', { staff, start: SAT, kind, ...(shift && { shift }) }]);

test('outside cover is offered only when no matching of the people left could staff the day', async () => {
  let escalated = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.oneof(counts('day'), counts('evening'), leave), { minLength: 1, maxLength: 5 }),
      async (calls) => {
        let next: Call | null = null;
        const c = await conversation(scripted(() => ({ call: next ?? ['ask', { question: 'Which?' }] })));
        const check = (reply: MessageView) => {
          if (!outside(reply).length) return;
          escalated++;
          assert.ok(!staffable(c.world(), SAT, 'CNA'), `outside cover offered: ${reply.text}`);
        };
        for (const call of calls) {
          next = call;
          const reply = await c.say('step');
          if (reply.details.proposal) {
            c.apply();
            check(reply);
          }
        }
        for (const call of [
          ['find_cover', { date: SAT, shift: 'day', role: 'CNA' }],
          ['find_cover', { date: SAT, shift: 'evening', role: 'CNA' }],
          ['fill', { start: SAT }],
        ] satisfies Call[]) {
          next = call;
          check(await c.say('step'));
        }
      },
    ),
    { seed: 20261219, numRuns: Number(process.env.PROPERTY_RUNS ?? 60) },
  );
  assert.ok(escalated > 0, 'no run reached a shortage');
});
