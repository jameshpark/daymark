import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weekDates } from '../src/domain/dates';
import type { CoverageRule, Post, World } from '../src/domain/model';
import { Bookings, findBlocker } from '../src/scheduler/constraints';
import { coverageOn, openPosts } from '../src/scheduler/coverage';
import { fill } from '../src/scheduler/fill';
import { deciding, pickReason, rank } from '../src/scheduler/rank';
import { MON, SINCE, booking, person, world } from './fixtures';

const dayCna: Post = { date: MON, shift: 'day', role: 'CNA', skill: null };
const rule = (r: Partial<CoverageRule>): CoverageRule => ({
  weekday: 1,
  from: SINCE,
  shift: 'day',
  role: 'CNA',
  total: 1,
  skill: null,
  skilled: 0,
  ...r,
});

function ranked(w: World, post = dayCna) {
  return rank(new Bookings(w), w.staff, post).eligible.map((c) => c.staff.id);
}

test('rank: full-time first, then part-time, then PRN', () => {
  const w = world({
    staff: [
      person('pia', { employment: 'prn', maxHours: 16 }),
      person('pat', { employment: 'part_time', maxHours: 24 }),
      person('zed'),
    ],
    assignments: [booking('zed', '2026-12-15', 'day'), booking('zed', '2026-12-16', 'day')],
  });
  assert.deepEqual(ranked(w), ['zed', 'pat', 'pia']);
  const eligible = rank(new Bookings(w), w.staff, dayCna).eligible;
  assert.equal(pickReason(eligible), 'Best of 3 eligible: full-time hours before part-time (Pat)');
});

test('rank: then the lowest share of contract hours', () => {
  const w = world({
    staff: [person('ana'), person('bo', { maxHours: 24 })],
    assignments: [booking('ana', '2026-12-15', 'day'), booking('ana', '2026-12-16', 'day')],
  });
  // Ana has 16 of 40h (40%), Bo 0 of 24h.
  assert.deepEqual(ranked(w), ['bo', 'ana']);
  const eligible = rank(new Bookings(w), w.staff, dayCna).eligible;
  assert.equal(pickReason(eligible), 'Best of 2 eligible: 0% of weekly hours vs Ana 40%');
});

test('rank: then whoever prefers the shift, then fewer spare certifications, then name', () => {
  const prefers = world({ staff: [person('ana'), person('bo', { preferredShift: 'day' })] });
  assert.deepEqual(ranked(prefers), ['bo', 'ana']);

  const spare = world({ staff: [person('ana', { skills: ['memory_care'] }), person('bo')] });
  assert.deepEqual(ranked(spare), ['bo', 'ana']);
  const [best, next] = rank(new Bookings(spare), spare.staff, dayCna).eligible;
  assert.ok(best && next);
  assert.equal(deciding(best, next), "keeps Ana's memory care free");

  assert.deepEqual(ranked(world({ staff: [person('bo'), person('ana')] })), ['ana', 'bo']);
});

test('coverage: the total includes the skilled subset', () => {
  const w = world({
    rules: [rule({ total: 3, skill: 'memory_care', skilled: 1 })],
    assignments: [booking('ana', MON, 'day')],
  });
  const [c] = coverageOn(w, MON);
  assert.equal(c?.openSkilled, 1);
  assert.equal(c?.openGeneral, 1);
  assert.deepEqual(
    openPosts(w, [MON]).map((p) => p.skill),
    ['memory_care', null],
  );
});

test('coverage: people beyond a lowered total show as over, never dropped', () => {
  const w = world({
    rules: [rule({ total: 1 })],
    assignments: [booking('ana', MON, 'day'), booking('bo', MON, 'day')],
  });
  assert.equal(coverageOn(w, MON)[0]?.over, 1);
  assert.deepEqual(openPosts(w, [MON]), []);
});

test('fill takes the most constrained post first', () => {
  // Only Mia can do memory care. A date-order fill would spend her on the general post.
  const w = world({
    staff: [person('mia', { skills: ['memory_care'] }), person('zed', { maxHours: 8 })],
    rules: [rule({ total: 2, skill: 'memory_care', skilled: 1 })],
  });
  const { added, gaps } = fill(w, openPosts(w, [MON]));
  assert.deepEqual(gaps, []);
  assert.deepEqual(
    added.map((a) => [a.staffId, a.skill]),
    [
      ['mia', 'memory_care'],
      ['zed', null],
    ],
  );
});

const team = world({
  staff: [
    person('ana', { availability: [1, 2, 3].flatMap((weekday) => [{ weekday, shift: 'day' as const }]) }),
    person('bo', { maxHours: 24, preferredShift: 'night' }),
    person('cy', { skills: ['memory_care'] }),
    person('di', { employment: 'prn', maxHours: 16 }),
    person('ed', { roles: ['RN'] }),
  ],
  rules: [1, 2, 3, 4, 5, 6, 7].flatMap((weekday) => [
    rule({ weekday, total: 2, skill: 'memory_care', skilled: 1 }),
    rule({ weekday, shift: 'night' }),
    rule({ weekday, shift: 'day', role: 'RN', total: 2 }),
  ]),
  absences: [{ id: 1, staffId: 'cy', start: '2026-12-19', end: '2026-12-20', kind: 'pto', shift: null }],
});

test('fill never breaks a hard rule and explains every gap', () => {
  const dates = weekDates(MON);
  const { added, gaps } = fill(team, openPosts(team, dates));
  const after = { ...team, assignments: added.map((a, id) => ({ ...a, id })) };
  for (const a of after.assignments) {
    const others = new Bookings({ ...after, assignments: after.assignments.filter((b) => b.id !== a.id) });
    const staff = team.staff.find((s) => s.id === a.staffId);
    assert.ok(staff);
    assert.equal(findBlocker(others, staff, a), null, `${a.staffId} on ${a.date} ${a.shift}`);
  }
  assert.ok(gaps.length > 0);
  for (const gap of gaps) assert.match(gap.reason, /\d+ (already|not|out|on|needs?|at)/);
  assert.equal(gaps.find((g) => g.post.role === 'RN')?.count, 1);
});

test('fill is deterministic and idempotent', () => {
  const dates = weekDates(MON);
  const first = fill(team, openPosts(team, dates));
  assert.deepEqual(fill(team, openPosts(team, dates)), first);
  const after = { ...team, assignments: first.added.map((a, id) => ({ ...a, id })) };
  assert.deepEqual(fill(after, openPosts(after, dates)).added, []);
});

test("the empty next week's fill gives full-timers their contracted hours first, then part-time, and PRN only what's left", async () => {
  const { Store } = await import('../src/server/db');
  const { seed } = await import('../src/server/seed');
  const { loadWorld } = await import('../src/server/repo');
  const { store } = await Store.open(null);
  seed(store, MON);
  const world = loadWorld(store);
  const next = weekDates('2026-12-21');
  const { added, gaps } = fill(world, openPosts(world, next));
  assert.deepEqual(gaps, []);
  const hours = (tier: string) =>
    world.staff
      .filter((s) => s.employment === tier)
      .map((s) => `${s.name} ${added.filter((a) => a.staffId === s.id).length * 8}/${s.maxHours}`);
  assert.deepEqual(hours('full_time'), [
    'Amir Ali 40/40',
    'Caleb Reed 40/40',
    'Grace Lee 40/40',
    'Kevin Tran 40/40',
    'Maria Garcia 40/40',
    'Owen Brooks 40/40',
    'Priya Rao 40/40',
    'Victor Adams 40/40',
  ]);
  assert.deepEqual(hours('prn'), [
    'Ben Hall 0/16',
    'Hana Kim 0/16',
    'Hannah Schmidt 0/16',
    'Sam Torres 0/16',
    'Tessa Martin 0/16',
  ]);
});

test('between two people the same in every other way, the one who keeps their shift type on the days either side goes first', () => {
  const w = world({
    staff: [person('a'), person('b')],
    rules: [rule({ weekday: 2 })],
    assignments: [booking('a', '2026-12-16', 'night'), booking('b', '2026-12-16', 'day')],
  });
  const tue: Post = { ...dayCna, date: '2026-12-15' };
  const ranking = rank(new Bookings(w), w.staff, tue);
  assert.deepEqual(
    ranking.eligible.map((c) => c.staff.id),
    ['b', 'a'],
  );
  assert.equal(
    pickReason(ranking.eligible),
    'Best of 2 eligible: same shift type as the days either side, where A would switch',
  );
});

test('fill: someone with an unanswered ask that day is left for their answer, and the post says why it stays open', () => {
  const w = world({
    staff: [person('ann')],
    offers: [{ id: 1, staffId: 'ann', post: dayCna, status: 'asked' }],
  });
  const result = fill(w, [dayCna]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(
    result.gaps.map((g) => g.reason),
    ['1 asked and not answered yet'],
  );
  assert.equal(result.notes.length, 1);
});
