import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, weekDates } from '../src/domain/dates';
import type { Staff, World } from '../src/domain/model';
import { Bookings, findBlocker } from '../src/scheduler/constraints';
import { openPosts } from '../src/scheduler/coverage';
import { fill } from '../src/scheduler/fill';
import { afterEdit, planAssign, planCallout, planSwap } from '../src/scheduler/plans';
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

  test(`${monday}: the first fill covers two and leaves Sunday day RN, which one move closes`, async () => {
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
    const repair = findRepair(after, gap);
    assert.deepEqual(
      [repair?.mover.name, repair?.move.shift, repair?.backfill?.staff.name],
      ['Owen Brooks', 'night', 'Nina Shah'],
    );
    const owen = who(after, 'Owen');
    const fix = planAssign(after, owen, { date: sun, shift: 'day', role: null }, who(after, 'Nina'));
    assert.ok(fix.ok);
    assert.deepEqual(openPosts(afterEdit(after, fix.edit), weekDates(monday)), []);
    assert.deepEqual(
      gaps.map((g) => [describe(g.post), g.reason]),
      [
        [
          `${sun} day RN`,
          '3 not available then, 1 needs rest between shifts, 1 already working that day, 1 out sick',
        ],
      ],
    );
  });

  test(`${monday}: Maria's Saturday call-out is covered by someone certified for memory care`, async () => {
    const world = await seeded(monday);
    const plan = planCallout(world, who(world, 'Maria'), sat, sat, 'sick');
    assert.ok(plan.ok);
    assert.deepEqual(plan.gaps, []);
    const [cover] = plan.edit.add;
    assert.equal(cover?.skill, 'memory_care');
    assert.equal(cover?.staffId, who(world, 'Caleb').id);
  });

  test(`${monday}: Jordan and Priya can swap Tuesday`, async () => {
    const world = await seeded(monday);
    const plan = planSwap(world, who(world, 'Jordan'), who(world, 'Priya'), addDays(monday, 1));
    assert.ok(plan.ok, plan.ok ? '' : plan.reason);
  });
}
