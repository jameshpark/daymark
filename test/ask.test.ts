import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CoverageRule, Post, Staff, World } from '../src/domain/model';
import { Bookings } from '../src/scheduler/constraints';
import { fill } from '../src/scheduler/fill';
import { afterEdit, planAgreed } from '../src/scheduler/plans';
import { describeAsk, whoToAsk } from '../src/scheduler/rank';
import { fixesFor } from '../src/scheduler/repair';
import { MON, SINCE, booking, person, world } from './fixtures';

// Usual availability and contracted hours are the person's to stretch; every other rule holds.

const TUE = '2026-12-15';
const gap: Post = { date: TUE, shift: 'day', role: 'RN', skill: null };
const rule = (shift: 'day' | 'evening', total: number): CoverageRule => ({
  weekday: 2,
  from: SINCE,
  shift,
  role: 'RN',
  total,
  skill: null,
  skilled: 0,
});
const rn = (id: string, overrides: Partial<Staff> = {}) => person(id, { roles: ['RN'], ...overrides });
/** Every shift but Tuesday day. */
const notTueDay = person('x').availability.filter((w) => !(w.weekday === 2 && w.shift === 'day'));

const asked = (w: World, post = gap) => whoToAsk(new Bookings(w), w.staff, post).map((a) => a.staff.id);

test('someone only usual availability or contracted hours stop is offered; a hard rule keeps anyone off the list', () => {
  const w = world({
    staff: [
      rn('ana', { availability: notTueDay }),
      rn('cap', { maxHours: 8 }),
      rn('leave', { availability: notTueDay }),
      rn('tired', { availability: notTueDay }),
      rn('booked', { availability: notTueDay }),
      rn('free'),
      person('aide', { availability: notTueDay }),
    ],
    rules: [rule('day', 1)],
    absences: [{ id: 1, staffId: 'leave', start: TUE, end: TUE, kind: 'sick', shift: null }],
    assignments: [
      booking('cap', MON, 'day', 'RN'),
      booking('tired', MON, 'night', 'RN'),
      booking('booked', TUE, 'night', 'RN'),
    ],
  });
  // "leave", "tired" and "booked" are also outside their availability; that part alone could be asked.
  assert.deepEqual(asked(w).sort(), ['ana', 'cap']);
  assert.equal(fill(w, [gap]).added[0]?.staffId, 'free', 'fill books only someone nothing stops');
  assert.deepEqual(fill({ ...w, staff: w.staff.filter((s) => s.id !== 'free') }, [gap]).added, []);
});

test("who to ask: the fill's order, full-time then part-time (past contract included) then PRN, overtime last", () => {
  const w = world({
    staff: [
      rn('core', { availability: notTueDay }),
      rn('quiet', { availability: notTueDay, employment: 'part_time', maxHours: 24 }),
      rn('prn', { availability: notTueDay, employment: 'prn', maxHours: 16 }),
      rn('full', { maxHours: 40 }),
      rn('extra', { employment: 'part_time', maxHours: 24 }),
    ],
    rules: [rule('day', 1)],
    assignments: [
      booking('core', MON, 'day', 'RN'),
      booking('prn', MON, 'day', 'RN'),
      ...['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'].map((d) =>
        booking('full', d, 'day', 'RN'),
      ),
      ...['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'].map((d) =>
        booking('full', d, 'day', 'RN'),
      ),
      ...['2026-12-17', '2026-12-18', '2026-12-19'].map((d) => booking('extra', d, 'day', 'RN')),
    ],
  });
  const asks = whoToAsk(new Bookings(w), w.staff, gap);
  assert.deepEqual(
    asks.map((a) => [a.staff.id, describeAsk(a, gap)]),
    [
      ['core', 'usually off Tuesday days, 8/40h'],
      ['quiet', 'usually off Tuesday days, 0/24h'],
      ['extra', 'past contract, 24 → 32h'],
      ['prn', 'usually off Tuesday days, 8/16h'],
      ['full', 'overtime, 40 → 48h'],
    ],
  );
});

test('"agreed" books past availability and hours, with the reason, and never past a hard rule', () => {
  const w = world({
    staff: [
      rn('ana', { availability: notTueDay, maxHours: 8 }),
      rn('sick', { availability: notTueDay }),
      rn('tired'),
      rn('booked'),
      person('aide'),
    ],
    rules: [rule('day', 1), rule('evening', 1)],
    absences: [{ id: 1, staffId: 'sick', start: TUE, end: TUE, kind: 'sick', shift: null }],
    assignments: [
      booking('ana', MON, 'day', 'RN'),
      booking('tired', MON, 'night', 'RN'),
      booking('booked', TUE, 'evening', 'RN'),
    ],
  });
  const staff = (id: string) => w.staff.find((s) => s.id === id) ?? person(id);
  const target = { date: TUE, shift: 'day' as const, role: null };

  const plan = planAgreed(w, staff('ana'), target);
  assert.ok(plan.ok);
  assert.deepEqual(
    plan.edit.add.map((a) => [a.staffId, a.date, a.shift, a.role, a.reason]),
    [['ana', TUE, 'day', 'RN', 'Agreed to pick up (usually off Tuesday days; past contract, 8 → 16h)']],
  );

  for (const [id, says] of [
    ['sick', 'Sick is out sick Tue Dec 15'],
    ['tired', 'Tired would get 0h rest around Mon Dec 14 night (needs 10h)'],
    ['booked', 'Booked is already on the evening shift that day'],
    ['aide', "Aide doesn't work as RN"],
  ] as const) {
    const refused = planAgreed(w, staff(id), target);
    assert.equal(refused.ok, false, id);
    assert.ok(!refused.ok && refused.reason.startsWith(`${says}. A yes can take back a no`), id);
  }
  const full = afterEdit(
    w,
    plan.ok
      ? plan.edit
      : {
          add: [],
          remove: [],
          absences: [],
          absencesRemoved: [],
          rules: [],
          overrides: [],
          availability: [],
          offers: [],
        },
  );
  assert.deepEqual(planAgreed(full, staff('tired'), target), {
    ok: false,
    reason: 'Tue Dec 15 day has no open post, so nothing changed.',
  });
});

test('fixes put the fewest people and changed shifts first, and say who has to agree', () => {
  // Bo is outside availability and short of rest after Monday evening: rest doesn't bend, so Bo isn't asked.
  const evenings = person('x').availability.filter((a) => a.shift === 'evening');
  const w = world({
    staff: [
      rn('ana'),
      rn('bo', { availability: evenings }),
      rn('cy', { availability: evenings, maxHours: 24 }),
    ],
    rules: [rule('day', 1), rule('evening', 1)],
    assignments: [booking('ana', TUE, 'evening', 'RN'), booking('bo', MON, 'evening', 'RN')],
  });
  assert.deepEqual(
    fixesFor(w, gap).map((f) => [f.text, f.cost, f.message]),
    [
      [
        'Ask Cy Test: usually off Tuesday days, 0/24h',
        "Needs Cy's OK; changes no existing shift",
        'Ask Cy Test to work Tue Dec 15 day RN',
      ],
      [
        'Move Ana from Tue Dec 15 evening to day, and Cy covers the evening (0/24h)',
        "Changes Ana's Tue shift and adds Cy's: needs both OKs",
        'Move Ana Test to Tue Dec 15 day and have Cy Test cover the evening',
      ],
    ],
  );
});
