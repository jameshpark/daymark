import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { World } from '../src/domain/model';
import { planAssign, planCallout, planReplace, planSwap } from '../src/scheduler/plans';
import { MON, booking, person, world } from './fixtures';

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
        shift: 'day' as const,
        role: 'CNA' as const,
        total: 1,
        skill: 'memory_care' as const,
        skilled: 1,
      },
      { weekday, shift: 'evening' as const, role: 'CNA' as const, total: 1, skill: null, skilled: 0 },
      { weekday, shift: 'day' as const, role: 'RN' as const, total: 1, skill: null, skilled: 0 },
      { weekday, shift: 'night' as const, role: 'RN' as const, total: 1, skill: null, skilled: 0 },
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
  assert.deepEqual(plan.edit.absences, [{ staffId: 'cy', start: TUE, end: TUE, kind: 'sick' }]);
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
    absences: [{ id: 1, staffId: 'fay', start: TUE, end: TUE, kind: 'pto' as const }],
  };
  const refused = planAssign(fayBusy, ed, { date: TUE, shift: 'day', role: 'RN' }, null);
  assert.deepEqual(refused, {
    ok: false,
    reason: "Nobody can cover Ed's Tue Dec 15 night RN, so I left them there.",
  });
});

test('assigning needs an open post the person can take', () => {
  const plan = planAssign(base(), cy, { date: TUE, shift: 'evening', role: null }, null);
  assert.equal(plan.ok, false);
  assert.match(plan.ok ? '' : plan.reason, /no open post/);
});
