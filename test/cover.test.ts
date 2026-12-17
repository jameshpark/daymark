import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Assignment, World } from '../src/domain/model';
import { planReplace } from '../src/scheduler/plans';
import { execute } from '../src/server/operations';
import { Store } from '../src/server/db';
import { loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { inspectView, scheduleView } from '../src/server/views';
import { applyEdit } from '../src/server/diff';
import { planCallout } from '../src/scheduler/plans';
import { conversation } from './conversation';
import { MON } from './fixtures';

// One question, "who could take this post", answered four ways that have to agree: the
// inspector, the no-backup mark, the chat's cover answer and the handoff plan.

async function seeded(absent: [string, string][] = []) {
  const { store } = await Store.open(null);
  seed(store, MON);
  for (const [id, date] of absent) {
    const world = loadWorld(store);
    const staff = world.staff.find((s) => s.id === id);
    assert.ok(staff);
    const plan = planCallout(world, staff, date, date, 'sick');
    assert.ok(plan.ok);
    store.transaction(() => applyEdit(store, plan.edit));
  }
  return store;
}

function disagreements(store: Store, today: string): string[] {
  const world: World = loadWorld(store);
  const ctx = { today, week: MON, from: MON, hour: 9, rate: null, opened: [] };
  const thin = new Set(scheduleView(store, MON, today).cells.flatMap((c) => c.noBackup));
  const found: string[] = [];
  const inWeek = world.assignments.filter((a) => a.date >= today && a.date <= '2026-12-20');
  for (const held of inWeek) {
    const holder = world.staff.find((s) => s.id === held.staffId);
    assert.ok(holder);
    const label = `${holder.name} ${held.date} ${held.shift}`;
    const inspect = inspectView(world, held);
    const names = inspect.options.map((o) => o.name);

    // The no-backup mark is the inspector's empty list, for shifts still to come that need cover.
    const unbacked = held.date >= today && inspect.needed && names.length === 0;
    if (thin.has(held.id) !== unbacked) found.push(`${label}: backup mark ${thin.has(held.id)}`);

    // "Who can cover for X?" names the inspector's top three, or says there's no direct cover.
    const answer = execute('find_cover', { date: held.date, absent: holder.name }, world, ctx);
    const text = answer.kind === 'reply' ? answer.text : '';
    const expected = names.length
      ? names.slice(0, 3).every((n) => text.includes(n))
      : /no direct cover/.test(text);
    if (inspect.needed && !expected) found.push(`${label}: cover answer "${text}"`);

    // "Give X's day to Y" is accepted exactly for the people the inspector lists.
    for (const candidate of world.staff.filter((s) => s.roles.includes(held.role) && s.id !== holder.id)) {
      const onIt = world.assignments.some(
        (a: Assignment) =>
          a.staffId === candidate.id &&
          a.date === held.date &&
          a.shift === held.shift &&
          a.role === held.role,
      );
      if (onIt) continue;
      const accepted = planReplace(world, holder, held.date, candidate).ok;
      if (accepted !== names.includes(candidate.name)) {
        found.push(`${label}: handoff to ${candidate.name} ${accepted ? 'accepted' : 'refused'}`);
      }
    }
  }
  return found;
}

test('inspector, no-backup mark, cover answer and handoff agree on every booked post this week', async () => {
  assert.deepEqual(disagreements(await seeded(), '2026-12-16'), []);
});

test('they still agree with people out, viewed from Monday', async () => {
  const store = await seeded([
    ['jordan-park', '2026-12-15'],
    ['caleb-reed', '2026-12-15'],
  ]);
  assert.deepEqual(disagreements(store, MON), []);
});

test('a holder whose leaving opens a plain post is judged on that post, not the tile', async () => {
  const store = await seeded();
  const world = loadWorld(store);
  const caleb = world.assignments.find((a) => a.staffId === 'caleb-reed' && a.date === '2026-12-16');
  assert.ok(caleb);
  const inspect = inspectView(world, caleb);
  assert.equal(inspect.post.skill, null);
  assert.ok(inspect.options.some((o) => o.name === 'Noah Davis'));
});

test('a cover question keeps its role, and an empty answer shows the same ways to close it', async () => {
  const store = await seeded();
  const world = loadWorld(store);
  const ctx = { today: '2026-12-16', week: MON, from: MON, hour: 9, rate: null, opened: [] };
  const asRn = execute(
    'find_cover',
    { date: '2026-12-19', absent: 'Maria', candidate: 'Caleb', role: 'RN' },
    world,
    ctx,
  );
  assert.match(asRn.kind === 'reply' ? asRn.text : '', /^Maria Garcia works Sat Dec 19 day as CNA, not RN\./);

  const sunday = execute('find_cover', { date: '2026-12-20', shift: 'day', role: 'RN' }, world, ctx);
  assert.equal(sunday.kind, 'reply');
  if (sunday.kind !== 'reply') return;
  assert.match(sunday.text, /no direct cover/);
  const inspect = inspectView(world, { date: '2026-12-20', shift: 'day', role: 'RN', skill: null });
  assert.deepEqual(sunday.details?.fixes, inspect.fixes);
  assert.ok(inspect.fixes.some((f) => f.text.startsWith('Ask Nina')));
});

test('someone still to answer an ask is never picked on their own, and a cover answer names them apart', async () => {
  const c = await conversation();
  for (const m of [
    'This Friday night shift needs 2 CNAs',
    'This Friday day shift needs 3 CNAs',
    'I asked Rose about Friday day',
  ]) {
    await c.say(m);
    c.apply();
  }
  const move = await c.say('Move Ava to Friday night');
  const added = move.details.proposal?.diff.added.map((a) => `${a.staffId} ${a.date} ${a.shift}`) ?? [];
  assert.equal(added[0], 'ava-wilson 2026-12-18 night');
  assert.ok(added.length === 2 && !added.includes('rose-baker 2026-12-18 day'), added.join(', '));
  c.cancel();

  const d = await conversation();
  await d.say('I asked Anika about Friday evening');
  d.apply();
  assert.equal(
    (await d.say('Who can cover Friday evening?')).text,
    'For Fri Dec 18 evening LPN · med pass: nobody else free. Waiting on an answer: Anika Patel (asked about Fri Dec 18 evening LPN · med pass).',
  );
  // Named, she's still booked, with the warning.
  const named = await d.say('Put Anika on Friday evening');
  assert.deepEqual(
    named.details.proposal?.diff.added.map((a) => a.staffId),
    ['anika-patel'],
  );
  assert.match(
    named.details.notes?.join(' ') ?? '',
    /Anika Patel was asked about Fri Dec 18 evening LPN · med pass and hasn't answered/,
  );
});
