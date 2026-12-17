import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, weekDates } from '../src/domain/dates';
import type { Staff, World } from '../src/domain/model';
import { Bookings, findBlocker } from '../src/scheduler/constraints';
import { openPosts } from '../src/scheduler/coverage';
import { fill } from '../src/scheduler/fill';
import { afterEdit, planCallout, planSwap } from '../src/scheduler/plans';
import { findRepair } from '../src/scheduler/repair';
import { Store } from '../src/server/db';
import { loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';

// The README tour runs on this seed. A week that spans New Year checks that nothing depends on
// the calendar month.

async function seeded(monday: string): Promise<World> {
  const { store } = await Store.open(null);
  seed(store, monday);
  return loadWorld(store);
}

const who = (world: World, name: string): Staff => {
  const staff = world.staff.find((s) => s.name.startsWith(name));
  assert.ok(staff, name);
  return staff;
};
const describe = (p: { date: string; shift: string; role: string; skill: string | null }) =>
  [p.date, p.shift, p.role, p.skill].filter(Boolean).join(' ');

for (const monday of [MON, '2026-12-28']) {
  const sat = addDays(monday, 5);
  const sun = addDays(monday, 6);

  test(`${monday}: every seeded shift is legal against all the others`, async () => {
    const world = await seeded(monday);
    for (const a of world.assignments) {
      const others = new Bookings({ ...world, assignments: world.assignments.filter((b) => b !== a) });
      const staff = world.staff.find((s) => s.id === a.staffId);
      assert.ok(staff);
      assert.equal(findBlocker(others, staff, a), null, `${staff.name} ${describe(a)}`);
    }
  });

  test(`${monday}: last week was fully worked, this week has three open shifts, next week is a blank draft`, async () => {
    const world = await seeded(monday);
    assert.deepEqual(openPosts(world, weekDates(addDays(monday, -7))), []);
    assert.deepEqual(openPosts(world, weekDates(monday)).map(describe), [
      `${addDays(monday, 3)} day CNA`,
      `${addDays(monday, 4)} evening LPN med_pass`,
      `${sun} day RN`,
    ]);
    const next = weekDates(addDays(monday, 7));
    assert.equal(world.assignments.filter((a) => next.includes(a.date)).length, 0);
    assert.deepEqual(fill(world, openPosts(world, next)).gaps, [], 'next week fills completely');
  });

  test(`${monday}: the first fill covers two and leaves Sunday day RN, which only someone's yes closes`, async () => {
    const world = await seeded(monday);
    const { added, gaps } = fill(world, openPosts(world, weekDates(monday)));
    assert.equal(added.length, 2);
    const after = afterEdit(world, {
      add: added,
      remove: [],
      absences: [],
      absencesRemoved: [],
      rules: [],
      overrides: [],
      availability: [],
      offers: [],
    });
    const gap = gaps[0]?.post;
    assert.ok(gap);
    assert.equal(findRepair(after, gap), null);
    assert.deepEqual(
      gaps.map((g) => [describe(g.post), g.reason]),
      [[`${sun} day RN`, '3 not available then, 1 already working that day, 1 out sick']],
    );
  });

  test(`${monday}: memory care is scarce on Saturday: Maria's day has no direct cover, only people to ask`, async () => {
    const world = await seeded(monday);
    const plan = planCallout(world, who(world, 'Maria'), sat, sat, 'pto');
    assert.ok(plan.ok);
    assert.deepEqual(plan.edit.add, []);
    assert.deepEqual(
      plan.gaps.map((g) => describe(g.post)),
      [`${sat} day CNA memory_care`],
    );
  });

  test(`${monday}: Ava and Jordan can swap Friday`, async () => {
    const world = await seeded(monday);
    const plan = planSwap(world, who(world, 'Ava'), who(world, 'Jordan'), addDays(monday, 4));
    assert.ok(plan.ok, plan.ok ? '' : plan.reason);
  });

  test(`${monday}: contracts carry about 1.27x the week's posts, and full-timers end near their hours`, async () => {
    const world = await seeded(monday);
    const contracted = world.staff.reduce((n, s) => n + s.maxHours, 0);
    assert.equal(contracted, 640);
    assert.equal(
      openPosts(world, weekDates(monday)).length +
        world.assignments.filter((a) => weekDates(monday).includes(a.date)).length,
      63,
    );
    const week = weekDates(monday);
    for (const s of world.staff.filter((x) => x.employment === 'full_time')) {
      const hours = world.assignments.filter((a) => a.staffId === s.id && week.includes(a.date)).length * 8;
      assert.ok(hours >= s.maxHours - 8, `${s.name} ${hours}h`);
    }
  });
}
