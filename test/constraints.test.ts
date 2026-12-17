import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Post } from '../src/domain/model';
import { Bookings, describeBlocker, findBlocker, summarizeBlockers } from '../src/scheduler/constraints';
import { MON, booking, person, world } from './fixtures';

const post = (
  date: string,
  shift: Post['shift'],
  role: Post['role'] = 'CNA',
  skill: Post['skill'] = null,
) => ({
  date,
  shift,
  role,
  skill,
});
const blockerFor = (w: Parameters<typeof world>[0], who = person('ana'), p: Post = post(MON, 'day')) =>
  findBlocker(new Bookings(world(w)), who, p);

test('someone free, qualified and available can take the post', () => {
  assert.equal(blockerFor({}), null);
});

test('role: a CNA cannot take an RN post', () => {
  assert.deepEqual(blockerFor({}, person('ana'), post(MON, 'day', 'RN')), { kind: 'role' });
});

test('skill: a memory care post needs the certification', () => {
  const p = post(MON, 'day', 'CNA', 'memory_care');
  assert.deepEqual(blockerFor({}, person('ana'), p), { kind: 'skill', skill: 'memory_care' });
  assert.equal(blockerFor({}, person('ana', { skills: ['memory_care'] }), p), null);
});

test('absence: leave covers every date from start to end', () => {
  const absences = [
    { id: 1, staffId: 'ana', start: '2026-12-15', end: '2026-12-17', kind: 'pto' as const, shift: null },
  ];
  assert.deepEqual(blockerFor({ absences }, person('ana'), post('2026-12-17', 'day')), {
    kind: 'absent',
    absence: 'pto',
  });
  assert.equal(blockerFor({ absences }, person('ana'), post('2026-12-18', 'day')), null);
});

test('availability is per weekday and shift', () => {
  const ana = person('ana', { availability: [{ weekday: 1, shift: 'evening' }] });
  assert.deepEqual(blockerFor({}, ana, post(MON, 'day')), { kind: 'unavailable' });
  assert.equal(blockerFor({}, ana, post(MON, 'evening')), null);
});

test('one shift per person per day', () => {
  const assignments = [booking('ana', MON, 'night')];
  assert.deepEqual(blockerFor({ assignments }), { kind: 'same_day', shift: 'night' });
});

test('rest: an evening shift blocks the next morning', () => {
  const assignments = [booking('ana', MON, 'evening')];
  assert.deepEqual(blockerFor({ assignments }, person('ana'), post('2026-12-15', 'day')), {
    kind: 'rest',
    date: MON,
    shift: 'evening',
    hours: 8,
  });
});

test('rest: a night runs past midnight into the next day shift', () => {
  const assignments = [booking('ana', MON, 'night')];
  assert.equal(blockerFor({ assignments }, person('ana'), post('2026-12-15', 'day'))?.kind, 'rest');
  assert.equal(blockerFor({ assignments }, person('ana'), post('2026-12-15', 'night')), null);
});

test('rest is checked in both directions and across the week boundary', () => {
  const sundayNight = [booking('ana', '2026-12-20', 'night')];
  assert.equal(
    blockerFor({ assignments: sundayNight }, person('ana'), post('2026-12-21', 'day'))?.kind,
    'rest',
  );
  const mondayDay = [booking('ana', '2026-12-21', 'day')];
  assert.equal(
    blockerFor({ assignments: mondayDay }, person('ana'), post('2026-12-20', 'night'))?.kind,
    'rest',
  );
});

test('weekly hours count the Monday-to-Sunday week the shift starts in', () => {
  const ana = person('ana', { maxHours: 16 });
  const assignments = [booking('ana', MON, 'day'), booking('ana', '2026-12-16', 'day')];
  assert.deepEqual(blockerFor({ assignments }, ana, post('2026-12-18', 'day')), {
    kind: 'hours',
    booked: 16,
    max: 16,
  });
  assert.equal(blockerFor({ assignments }, ana, post('2026-12-21', 'day')), null);
});

test('blockers read as sentences and roll up into a tally', () => {
  const ana = person('ana');
  const p = post('2026-12-19', 'day', 'CNA', 'memory_care');
  assert.equal(
    describeBlocker(ana, p, { kind: 'skill', skill: 'memory_care' }),
    "Ana isn't certified for memory care",
  );
  assert.equal(
    describeBlocker(ana, p, { kind: 'rest', date: '2026-12-18', shift: 'night', hours: -8 }),
    'Ana would get 0h rest around Fri Dec 18 night (needs 10h)',
  );
  assert.equal(
    summarizeBlockers([
      { kind: 'same_day', shift: 'night' },
      { kind: 'same_day', shift: 'day' },
      { kind: 'rest', date: MON, shift: 'night', hours: 0 },
      { kind: 'absent', absence: 'sick' },
      { kind: 'role' },
    ]),
    '2 already working that day, 1 needs rest between shifts, 1 out sick',
  );
});
