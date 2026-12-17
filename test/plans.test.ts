import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { World } from '../src/domain/model';
import {
  type RuleTarget,
  afterEdit,
  planAssign,
  planCallout,
  planCoverage,
  planFill,
  planReplace,
  planSwap,
} from '../src/scheduler/plans';
import { MON, SINCE, booking, person, world } from './fixtures';

const TUE = '2026-12-15';
const ana = person('ana', { skills: ['memory_care'] });
const bo = person('bo');
const cy = person('cy', { maxHours: 24 });
const ed = person('ed', { roles: ['RN'] });
const fay = person('fay', { roles: ['RN'] });

function base(): World {
  return world({
    staff: [ana, bo, cy, ed, fay],
    rules: [1, 2].flatMap((weekday) => [
      {
        weekday,
        from: SINCE,
        shift: 'day' as const,
        role: 'CNA' as const,
        total: 1,
        skill: 'memory_care' as const,
        skilled: 1,
      },
      {
        weekday,
        from: SINCE,
        shift: 'evening' as const,
        role: 'CNA' as const,
        total: 1,
        skill: null,
        skilled: 0,
      },
      { weekday, from: SINCE, shift: 'day' as const, role: 'RN' as const, total: 1, skill: null, skilled: 0 },
      {
        weekday,
        from: SINCE,
        shift: 'night' as const,
        role: 'RN' as const,
        total: 1,
        skill: null,
        skilled: 0,
      },
    ]),
    assignments: [
      booking('ana', TUE, 'day', 'CNA', 'memory_care'),
      booking('bo', TUE, 'evening'),
      booking('ed', TUE, 'night', 'RN'),
    ],
  });
}

test('a call-out with no shift still records the absence', () => {
  const plan = planCallout(base(), cy, TUE, TUE, 'sick');
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.absences, [{ staffId: 'cy', start: TUE, end: TUE, kind: 'sick', shift: null }]);
  assert.deepEqual(plan.edit.remove, []);
  assert.deepEqual(plan.edit.add, []);
});

test('a call-out backfills only the shift the person held, and repeats are refused', () => {
  const w = base();
  const plan = planCallout(w, bo, TUE, TUE, 'sick');
  assert.ok(plan.ok);
  assert.deepEqual(
    plan.edit.remove.map((a) => a.staffId),
    ['bo'],
  );
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.shift]),
    [['cy', 'evening']],
  );
  const absences = plan.edit.absences.map((a) => ({ ...a, id: 1 }));
  const again = planCallout({ ...w, absences }, bo, TUE, TUE, 'sick');
  assert.equal(again.ok, false);
});

test('a swap checks both destinations and leaves the input untouched when it fails', () => {
  const w = base();
  const before = structuredClone(w);
  const refused = planSwap(w, ana, bo, TUE);
  assert.deepEqual(refused, { ok: false, reason: "Can't swap: Bo isn't certified for memory care." });
  assert.deepEqual(w, before);

  const certified = person('bo', { skills: ['memory_care'] });
  const plan = planSwap({ ...w, staff: [ana, certified] }, ana, certified, TUE);
  assert.ok(plan.ok);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.shift]),
    [
      ['ana', 'evening'],
      ['bo', 'day'],
    ],
  );
});

test('a swap with someone who is off that day offers the handoff instead', () => {
  const plan = planSwap(base(), bo, cy, TUE);
  assert.equal(plan.ok, false);
  assert.match(plan.ok ? '' : plan.reason, /Give Bo's Tue Dec 15 to Cy/);
});

test('a replacement hands the shift over without recording an absence', () => {
  const plan = planReplace(base(), bo, TUE, cy);
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.absences, []);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.reason]),
    [['cy', 'Took over from Bo by request']],
  );
  assert.equal(planReplace(base(), bo, MON, cy).ok, false);
});

test('moving someone to another shift backfills their old one, or changes nothing', () => {
  const open = {
    ...base(),
    assignments: base().assignments.filter((a) => a.shift !== 'day' || a.role !== 'RN'),
  };
  const plan = planAssign(open, ed, { date: TUE, shift: 'day', role: 'RN' }, fay);
  assert.ok(plan.ok);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.shift]),
    [
      ['ed', 'day'],
      ['fay', 'night'],
    ],
  );

  const fayBusy = {
    ...open,
    absences: [{ id: 1, staffId: 'fay', start: TUE, end: TUE, kind: 'pto' as const, shift: null }],
  };
  const refused = planAssign(fayBusy, ed, { date: TUE, shift: 'day', role: 'RN' }, null);
  assert.deepEqual(refused, {
    ok: false,
    reason: "Nobody can cover Ed's Tue Dec 15 night RN, so Ed stays on night.",
  });
});

test('assigning needs an open post the person can take', () => {
  const plan = planAssign(base(), cy, { date: TUE, shift: 'evening', role: null }, null);
  assert.equal(plan.ok, false);
  assert.match(plan.ok ? '' : plan.reason, /no open post/);
});

test('a fill can be narrowed to one shift or role, and says when nothing is open', () => {
  const w = { ...base(), assignments: [] };
  const plan = planFill(w, [MON, TUE], { shifts: ['night'], roles: ['RN'] });
  assert.ok(plan.ok);
  assert.equal(plan.summary, 'Filled 2 of 2 open night RN shifts, Mon Dec 14 – Tue Dec 15');
  assert.ok(plan.edit.add.every((a) => a.shift === 'night' && a.role === 'RN'));
  assert.deepEqual(planFill(base(), [TUE], { shifts: ['night'], roles: null }), {
    ok: false,
    reason: 'No open night shifts Tue Dec 15.',
  });
});

test("demand the team can't meet is set, with the shortage stated", () => {
  const plan = planCoverage(base(), [{ weekday: 1, shift: 'night', role: 'RN', total: 3 }], {
    from: MON,
    fillDates: null,
  });
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.rules[0]?.after, { total: 3, skill: null, skilled: 0 });
  assert.ok(
    plan.notes.includes('Every Monday is short at least 2: 2 RNs on the roster, for 4 RN posts.'),
    plan.notes.join('\n'),
  );
});

test('raising a total keeps the skilled subset and fills only when asked', () => {
  const targets = [1, 2].flatMap((weekday) => [
    { weekday, shift: 'day' as const, role: 'CNA' as const, total: 2 },
    { weekday, shift: 'night' as const, role: 'RN' as const, total: 1 },
  ]);
  const plan = planCoverage(base(), targets, { from: MON, fillDates: null });
  assert.ok(plan.ok);
  assert.equal(plan.summary, 'Day CNA 1 → 2 every Monday and Tuesday, from Mon Dec 14 on');
  assert.deepEqual(
    plan.edit.rules.map((r) => r.after),
    [1, 2].map(() => ({ total: 2, skill: 'memory_care', skilled: 1 })),
  );
  assert.deepEqual(plan.notes, [
    'Night RN is already 1 every Monday and Tuesday.',
    'Takes effect Mon Dec 14; days before it keep what they needed.',
    'Dec 14 – 20: adds 2 CNA posts, 2 open.',
    'Dec 21 – 27: adds 2 CNA posts, 2 open.',
    'Every week after changes the same way.',
  ]);
  assert.deepEqual(plan.edit.add, []);

  const filled = planCoverage(base(), targets, { from: MON, fillDates: [TUE] });
  assert.ok(filled.ok);
  assert.deepEqual(
    filled.edit.add.map((a) => [a.date, a.shift, a.role, a.skill]),
    [[TUE, 'day', 'CNA', null]],
  );
});

test('lowering a total never takes anyone off; it says who is over and how to release them', () => {
  const plan = planCoverage(base(), [{ weekday: 2, shift: 'evening', role: 'CNA', total: 0 }], {
    from: MON,
    fillDates: [TUE],
  });
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.remove, []);
  assert.deepEqual(plan.notes, [
    'Tue Dec 15 evening: 1 CNA booked, 1 over the rule. Say "take Bo Test off Tue Dec 15" to release them.',
    'Takes effect Mon Dec 14; days before it keep what they needed.',
    'Dec 14 – 20: removes 1 required CNA post (1 booked, now over the rule).',
    'Dec 21 – 27: removes 1 required CNA post (1 open).',
    'Every week after changes the same way.',
  ]);

  test('someone over the rule comes off with no backfill, and the note never names the skilled post', () => {
    const start = world({
      staff: [ana, bo, cy],
      rules: [
        { weekday: 2, from: SINCE, shift: 'day', role: 'CNA', total: 2, skill: 'memory_care', skilled: 1 },
        { weekday: 2, from: SINCE, shift: 'evening', role: 'CNA', total: 1, skill: null, skilled: 0 },
      ],
      assignments: [booking('cy', TUE, 'day'), booking('ana', TUE, 'day', 'CNA', 'memory_care')],
    });
    const lowered = planCoverage(start, [{ weekday: 2, shift: 'day', role: 'CNA', total: 1 }], {
      from: MON,
      fillDates: null,
    });
    assert.ok(lowered.ok);
    assert.deepEqual(lowered.notes, [
      'Tue Dec 15 day: 2 CNAs booked, 1 over the rule. Say "take Cy Test off Tue Dec 15" to release them.',
      'Takes effect Mon Dec 14; days before it keep what they needed.',
      'Dec 14 – 20: removes 1 required CNA post (1 booked, now over the rule).',
      'Dec 21 – 27: removes 1 required CNA post (1 open).',
      'Every week after changes the same way.',
    ]);
    const over = afterEdit(start, lowered.edit);
    const overNote = 'Tue Dec 15 day was over its CNA rule, so nobody needs to cover it.';

    const off = planReplace(over, cy, TUE, null);
    assert.ok(off.ok);
    assert.deepEqual([off.edit.remove.map((a) => a.staffId), off.edit.add], [['cy'], []]);
    assert.deepEqual([off.summary, off.notes], ['Took Cy off Tue Dec 15 day', [overNote]]);

    const sick = planCallout(over, cy, TUE, TUE, 'sick');
    assert.ok(sick.ok);
    assert.deepEqual([sick.edit.remove.length, sick.edit.add, sick.gaps], [1, [], []]);

    const moved = planAssign(over, cy, { date: TUE, shift: 'evening', role: null }, null);
    assert.ok(moved.ok);
    assert.deepEqual(
      moved.edit.add.map((a) => [a.staffId, a.shift]),
      [['cy', 'evening']],
    );
    assert.deepEqual(moved.notes, [overNote]);

    // Ana holds the memory care post: taking her off opens it, and nobody else is certified.
    assert.deepEqual(planReplace(over, ana, TUE, null), {
      ok: false,
      reason: "Nobody else can take Ana's Tue Dec 15 day CNA · memory care, so they stay on.",
    });
  });
});

test('a total below the certified posts keeps the certification unless the message says how many need it', () => {
  const below = planCoverage(base(), [{ weekday: 2, shift: 'day', role: 'CNA', total: 0 }], {
    from: MON,
    fillDates: null,
  });
  assert.deepEqual(below, {
    ok: false,
    reason:
      'Tuesday day CNA has 1 post that needs memory care. To go below that, also say how many still need it, like "…0 CNAs, 0 with memory care".',
  });
  const dropped = planCoverage(
    base(),
    [{ weekday: 2, shift: 'day', role: 'CNA', total: 0, skilled: { skill: 'memory_care', count: 0 } }],
    { from: MON, fillDates: null },
  );
  assert.ok(dropped.ok);
  assert.deepEqual(dropped.edit.rules[0]?.after, { total: 0, skill: null, skilled: 0 });
});

test('a certified subset is carried as asked, and contradictions are refused', () => {
  const opts = { from: MON, fillDates: null };
  const day = (total: number, skilled: RuleTarget['skilled']) => ({
    weekday: 2,
    shift: 'day' as const,
    role: 'CNA' as const,
    total,
    skilled,
  });
  const three = { ...base(), staff: [...base().staff, person('dee')] };
  const plan = planCoverage(three, [day(3, { skill: 'memory_care', count: 1 })], opts);
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.rules[0]?.after, { total: 3, skill: 'memory_care', skilled: 1 });

  const short = planCoverage(three, [day(3, { skill: 'memory_care', count: 2 })], opts);
  assert.ok(short.ok);
  assert.deepEqual(short.edit.rules[0]?.after, { total: 3, skill: 'memory_care', skilled: 2 });
  assert.match(
    short.notes[0] ?? '',
    /^Every Tuesday is short at least 1: 1 holds memory care, for 2 certified posts\.$/,
  );
  assert.deepEqual(planCoverage(three, [day(1, { skill: 'memory_care', count: 2 })], opts), {
    ok: false,
    reason: '2 with memory care is more than the 1 CNAs in all.',
  });
  assert.deepEqual(planCoverage(three, [day(2, null), day(3, null)], opts), {
    ok: false,
    reason: 'That gives Tuesday day CNA two different totals. Send one.',
  });
});

test('asking to fill a rule fills its openings even when the total already matches', () => {
  const open = { ...base(), assignments: [] };
  const target = { weekday: 2, shift: 'evening' as const, role: 'CNA' as const, total: 1 };
  const plan = planCoverage(open, [target], { from: MON, fillDates: [TUE] });
  assert.ok(plan.ok);
  assert.deepEqual(plan.edit.rules, []);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.date, a.shift, a.role]),
    [[TUE, 'evening', 'CNA']],
  );
  assert.equal(plan.summary, 'Filled 1 of 1 opening, Tue Dec 15');
  assert.deepEqual(planCoverage(open, [target], { from: MON, fillDates: null }), {
    ok: false,
    reason: 'Nothing to change. Evening CNA is already 1 every Tuesday.',
  });
});

test('leave that overlaps leave already logged is refused with its dates', () => {
  const w = {
    ...base(),
    absences: [{ id: 1, staffId: 'bo', start: MON, end: TUE, kind: 'pto' as const, shift: null }],
  };
  assert.deepEqual(planCallout(w, bo, TUE, '2026-12-16', 'sick'), {
    ok: false,
    reason: 'Bo Test is already logged on PTO Mon Dec 14 – Tue Dec 15. Undo that or log only the other days.',
  });
  assert.ok(planCallout(w, bo, '2026-12-16', '2026-12-16', 'sick').ok);
});

test('a named cover takes exactly the posts the absence opens, or nothing changes', () => {
  const plan = planCallout(base(), bo, TUE, TUE, 'sick', cy);
  assert.ok(plan.ok);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.shift, a.reason]),
    [['cy', 'evening', 'Covering for Bo by request']],
  );
  assert.deepEqual(planCallout(base(), bo, TUE, TUE, 'sick', ed), {
    ok: false,
    reason:
      "Ed doesn't work as CNA, so nothing changed and Bo isn't logged out. Cy Test could take Tue Dec 15 evening CNA.",
    choices: [
      { label: 'Log Bo out, find cover', message: 'Bo Test called out sick Tue Dec 15' },
      { label: 'Cy Test covers', message: 'Bo Test called out sick Tue Dec 15, Cy Test covers' },
    ],
  });
});

test('a named source shift has to be the one the person works', () => {
  assert.deepEqual(planReplace(base(), bo, TUE, null, 'day'), {
    ok: false,
    reason: 'Bo works Tue Dec 15 evening, not day.',
  });
  assert.ok(planReplace(base(), bo, TUE, cy, 'evening').ok);
});
