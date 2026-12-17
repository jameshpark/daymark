import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Post } from '../src/domain/model';
import { describeRepair, findRepair, noRepair, repairCommand } from '../src/scheduler/repair';
import { MON, SINCE, booking, person, world } from './fixtures';

const TUE = '2026-12-15';
const gap: Post = { date: TUE, shift: 'day', role: 'RN', skill: null };
const rn = (id: string, overrides = {}) => person(id, { roles: ['RN'], ...overrides });
const evenings = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, shift: 'evening' as const }));
const rule = (shift: 'day' | 'evening', total: number) => ({
  weekday: 2,
  from: SINCE,
  shift,
  role: 'RN' as const,
  total,
  skill: null,
  skilled: 0,
});

test('a gap nobody can take directly closes with one same-day move and the best-ranked backfill', () => {
  const w = world({
    staff: [
      rn('ana'),
      rn('bo', { availability: evenings }),
      rn('cy', { availability: evenings, maxHours: 24 }),
    ],
    rules: [rule('day', 1), rule('evening', 1)],
    assignments: [booking('ana', TUE, 'evening', 'RN'), booking('bo', MON, 'evening', 'RN')],
  });
  const repair = findRepair(w, gap);
  assert.ok(repair);
  assert.equal(
    describeRepair(repair),
    'move Ana from Tue Dec 15 evening to day, and Cy covers the evening (0/24h)',
  );
  assert.equal(repairCommand(repair), 'Move Ana Test to Tue Dec 15 day and have Cy Test cover the evening');
});

test('a backfill is never someone still to answer an ask that day', () => {
  const w = world({
    staff: [
      rn('ana'),
      rn('bo', { availability: evenings }),
      rn('cy', { availability: evenings, maxHours: 24 }),
    ],
    rules: [rule('day', 1), rule('evening', 1)],
    assignments: [booking('ana', TUE, 'evening', 'RN'), booking('bo', MON, 'evening', 'RN')],
    offers: [{ id: 1, staffId: 'cy', post: { ...gap, shift: 'evening' }, status: 'asked' }],
  });
  const repair = findRepair(w, gap);
  assert.ok(repair);
  assert.notEqual(repair.backfill?.staff.id, 'cy');
});

test('a move off a shift that is over its rule needs no backfill, and the command says so', () => {
  const w = world({
    staff: [rn('ana'), rn('bo', { availability: evenings })],
    rules: [rule('day', 1), rule('evening', 0)],
    assignments: [booking('ana', TUE, 'evening', 'RN')],
  });
  const repair = findRepair(w, gap);
  assert.ok(repair);
  assert.equal(repair.backfill, null);
  assert.equal(
    describeRepair(repair),
    'move Ana from Tue Dec 15 evening to day; the evening is over its RN rule, so nobody needs to cover it',
  );
  assert.equal(repairCommand(repair), 'Move Ana Test to Tue Dec 15 day');
});

test('with no move that keeps every shift covered, it says what it searched', () => {
  const alone = world({
    staff: [rn('ana')],
    rules: [rule('day', 1), rule('evening', 1)],
    assignments: [booking('ana', TUE, 'evening', 'RN')],
  });
  assert.equal(findRepair(alone, gap), null);
  assert.equal(
    noRepair(alone, gap),
    "No single move works: 1 person working as RN on Tue Dec 15 can't switch to day with their own shift covered.",
  );
  assert.equal(
    noRepair(world({ staff: [rn('ana')] }), gap),
    'No single move works: nobody else who works as RN is on Tue Dec 15.',
  );
});
