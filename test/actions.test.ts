import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessageView } from '../src/domain/api';
import { addDays, formatDay } from '../src/domain/dates';
import { postOf } from '../src/domain/model';
import { openPosts } from '../src/scheduler/coverage';
import { inspectView, scheduleView } from '../src/server/views';
import { conversation } from './conversation';
import { MON } from './fixtures';

/** Every command a reply or the inspector offers to draft, with where it came from. */
function offered(m: MessageView, from: string): [string, string][] {
  const { suggestion, choices = [], fixes = [] } = m.details;
  return [
    ...(suggestion ? [suggestion.message] : []),
    ...choices.map((c) => c.message),
    ...fixes.flatMap((f) => (f.message === null ? [] : [f.message])),
  ].map((message) => [message, from]);
}

async function everyActionWorks(c: Awaited<ReturnType<typeof conversation>>) {
  const head = c.head();
  const today = '2026-12-16';
  const actions: [string, string][] = [];
  for (const week of [MON, addDays(MON, 7)]) {
    const view = scheduleView(c.store, week, today);
    if (view.closed) continue;
    const world = c.world();
    // A day already past shows what was worked: the inspector offers nothing on it.
    for (const cell of view.cells.filter((x) => x.date >= today)) {
      for (const a of cell.assigned) {
        const v = inspectView(world, a);
        const from = `inspector ${a.staffId} ${a.date}`;
        actions.push(...v.options.map((o): [string, string] => [o.message, from]));
        actions.push(...offered({ details: { fixes: v.fixes } } as MessageView, from));
      }
    }
    for (const post of openPosts(
      world,
      view.cells.map((x) => x.date),
    ).filter((p) => p.date >= today)) {
      const v = inspectView(world, postOf(post));
      const from = `inspector open ${post.date} ${post.shift} ${post.role}`;
      actions.push(...v.options.map((o): [string, string] => [o.message, from]));
      actions.push(...offered({ details: { fixes: v.fixes } } as MessageView, from));
    }
    // Every post with no direct backup, asked about in chat.
    for (const cell of view.cells.filter((x) => x.date >= today)) {
      for (const id of cell.noBackup) {
        const a = world.assignments.find((x) => x.id === id);
        const name = world.staff.find((s) => s.id === a?.staffId)?.name ?? '';
        const q = `Who can cover for ${name} ${formatDay(cell.date)}?`;
        actions.push(...offered(await c.say(q), q));
      }
    }
  }
  for (const q of [
    'Fill all open shifts',
    'Who can cover Sunday day RN?',
    'Ask Ben to cover for Maria Saturday',
    "Ask Ben to cover Maria's PTO Saturday",
    'Can Lily cover for Maria Saturday?',
    'Maria is out Saturday, Lily will cover',
    'Sam is out sick on Friday, ask Lily to cover',
    'Can Hana cover Friday evening LPN?',
  ]) {
    actions.push(...offered(await c.say(q), q));
  }
  assert.ok(actions.length > 100, `only ${actions.length} actions`);
  assert.equal(c.head(), head);

  const failed: string[] = [];
  for (const [message, from] of new Map(actions)) {
    const reply = await c.say(message);
    const works = reply.details.proposal !== undefined || reply.details.outreach !== undefined;
    if (!works) failed.push(`${from} -> "${message}": ${reply.text}`);
    assert.equal(c.head(), head, message);
  }
  assert.deepEqual(failed, []);
}

test('every action the seed offers previews or drafts against the schedule as it is', async () => {
  await everyActionWorks(await conversation());
});

test('every action offered once a post has no backup previews or drafts against the schedule as it is', async () => {
  const c = await conversation();
  await c.say('Fill all open shifts');
  c.apply();
  await c.say('Nina Shah agreed to work Sun Dec 20 day RN');
  c.apply();
  assert.ok(
    scheduleView(c.store, MON, '2026-12-16').cells.some((x) => x.noBackup.length),
    'a post with no backup',
  );
  await everyActionWorks(c);
});
