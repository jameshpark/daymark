import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/server/db';
import { headChange, loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { inspectView, scheduleView } from '../src/server/views';
import { MON } from './fixtures';
import { sendAndApply } from './session';

const TODAY = '2026-12-16';
const NOW = new Date(2026, 11, 16, 9);

async function seeded() {
  const { store } = await Store.open(null);
  seed(store, MON);
  return store;
}

const open = (view: ReturnType<typeof scheduleView>) =>
  view.cells.reduce((n, c) => n + c.openSkilled + c.openGeneral, 0);
const booked = (view: ReturnType<typeof scheduleView>) =>
  view.cells.reduce((n, c) => n + c.assigned.length, 0);

test('the schedule opens on this week and moves across the seeded weeks', async () => {
  const store = await seeded();

  const now = scheduleView(store, null, TODAY);
  assert.equal(now.week, MON);
  assert.equal(now.closed, false);
  assert.deepEqual([now.prevWeek, now.nextWeek], ['2026-12-07', '2026-12-21']);
  assert.deepEqual([booked(now), open(now)], [60, 3]);
  assert.equal(now.staff.find((s) => s.id === 'maria-garcia')?.hours, 40);
  assert.deepEqual(
    now.absences.map((a) => a.staffId),
    ['tessa-martin'],
  );

  const last = scheduleView(store, '2026-12-09', TODAY);
  assert.deepEqual([last.week, last.closed, last.prevWeek], ['2026-12-07', true, null]);
  assert.deepEqual([booked(last), open(last)], [63, 0]);

  const next = scheduleView(store, '2026-12-21', TODAY);
  assert.deepEqual([next.nextWeek, booked(next), open(next)], [null, 0, 63]);
  assert.equal(scheduleView(store, '2030-01-07', TODAY).week, '2026-12-21');
});

test('a closed week stays as worked after a rule change, and the undo target is named', async () => {
  const store = await seeded();
  await sendAndApply(
    store,
    null,
    { message: 'Weekends need 3 CNAs on day shift', head: headChange(store), week: MON },
    NOW,
  );

  assert.equal(open(scheduleView(store, '2026-12-07', TODAY)), 0);
  const now = scheduleView(store, null, TODAY);
  assert.equal(open(now), 5);
  assert.deepEqual(now.undo, {
    id: 1,
    summary: 'Day CNA 2 → 3 every Saturday and Sunday, from Wed Dec 16 on',
  });
  assert.equal(now.head, 1);
});

test('once a day is past, chat reads match the grid and undo leaves its edits alone', async () => {
  const store = await seeded();
  const send = async (message: string, week: string, now: Date) =>
    (await sendAndApply(store, null, { message, head: headChange(store), week }, now)).messages.at(-1)?.text;
  await send('Weekends need 3 CNAs on day shift', MON, NOW);
  await send('Maria called out sick Sunday', MON, NOW);

  const nextMonday = new Date(2026, 11, 21, 9);
  assert.equal(
    await send("What's open last week?", '2026-12-21', nextMonday),
    'Dec 14 – 20 are past, so nothing on them is open: they show what was worked.',
  );
  assert.doesNotMatch((await send("Who's working Saturday?", MON, nextMonday)) ?? '', /open/);
  assert.match(
    (await send('Who could cover Saturday day?', MON, nextMonday)) ?? '',
    /^Sat Dec 19 is past, so nothing on it is open/,
  );

  assert.equal(scheduleView(store, null, '2026-12-21', 9).undo, null);
  const world = loadWorld(store);
  assert.equal(
    await send('undo', '2026-12-21', nextMonday),
    '"Maria Garcia out sick Sun Dec 20" changed Sun Dec 20, which is past, so it stays.',
  );
  assert.deepEqual(loadWorld(store), world);
});

test('the inspector ranks who could take a post and says why everyone else in the role cannot', async () => {
  const store = await seeded();
  const world = loadWorld(store);

  const thursday = inspectView(world, { date: '2026-12-17', shift: 'day', role: 'CNA', skill: null });
  assert.equal(thursday.options[0]?.name, 'Lily Chen');
  assert.ok(thursday.blocked.every((b) => b.why.length > 0));

  const sunday = inspectView(world, { date: '2026-12-20', shift: 'day', role: 'RN', skill: null });
  assert.deepEqual(sunday.options, []);
  assert.ok(sunday.blocked.some((b) => b.why === 'Tessa is out sick Sun Dec 20'));

  const held = world.assignments.find((a) => a.staffId === 'maria-garcia' && a.date === '2026-12-19');
  assert.ok(held);
  const saturday = inspectView(world, held);
  assert.ok(!saturday.blocked.some((b) => b.name === 'Maria Garcia'));
  assert.ok(!saturday.options.some((o) => o.name === 'Maria Garcia'));
});

test('weeks with only leave in them can be reached', async () => {
  const store = await seeded();
  await sendAndApply(store, null, { message: 'Maria is out Jan 5', head: headChange(store), week: MON }, NOW);
  const view = scheduleView(store, '2027-01-04', TODAY);
  assert.equal(view.week, '2027-01-04');
  assert.deepEqual(
    view.absences.map((a) => [a.staffId, a.start]),
    [['maria-garcia', '2027-01-05']],
  );
  assert.equal(scheduleView(store, '2026-12-28', TODAY).nextWeek, '2027-01-04');
});

test('after the fill, the posts nobody else could take without asking are the ones with no backup', async () => {
  const store = await seeded();
  const send = (message: string) =>
    sendAndApply(store, null, { message, head: headChange(store), week: MON }, NOW);
  const thin = () =>
    scheduleView(store, MON, TODAY)
      .cells.flatMap((c) => c.noBackup)
      .sort((a, b) => a - b);
  const unbacked = () => {
    const world = loadWorld(store);
    return world.assignments
      .filter((a) => a.date >= TODAY && a.date <= '2026-12-20')
      .filter((a) => {
        const inspect = inspectView(world, a);
        return inspect.needed && inspect.options.length === 0;
      })
      .map((a) => a.id)
      .sort((a, b) => a - b);
  };

  await send('Fill all open shifts');
  const before = thin();
  assert.ok(before.length > 0, 'memory care and the RN posts are thin on this roster');
  assert.deepEqual(before, unbacked());
  await send('Nina Shah agreed to work Sun Dec 20 day RN');
  const nina = loadWorld(store).assignments.find((a) => a.staffId === 'nina-shah' && a.date === '2026-12-20');
  assert.ok(nina);
  assert.deepEqual(thin(), unbacked());
  assert.ok(thin().includes(nina.id));
  const inspect = inspectView(loadWorld(store), nina);
  assert.deepEqual([inspect.options, inspect.fixes.length > 0], [[], true]);

  // A shift already worked needs no backup, and a closed week shows none.
  assert.deepEqual(
    scheduleView(store, MON, '2026-12-21').cells.flatMap((c) => c.noBackup),
    [],
  );
});

test("a past day's demand comes from its rules, not from who was booked, and nothing on it reads as open", async () => {
  const store = await seeded();
  const monday = (view: ReturnType<typeof scheduleView>) => view.cells.filter((c) => c.date === MON);
  const before = monday(scheduleView(store, MON, TODAY));
  store.run("DELETE FROM assignment WHERE date = ? AND staff_id = 'maria-garcia'", [MON]);
  const after = monday(scheduleView(store, MON, TODAY));
  const sum = (cells: typeof before, f: (c: (typeof before)[number]) => number) =>
    cells.reduce((n, c) => n + f(c), 0);
  // Monday's rules: day 1 RN, 2 CNAs, 1 med tech; evening 1 LPN, 2 CNAs; night 1 RN, 1 CNA.
  assert.equal(
    sum(before, (c) => c.required),
    9,
  );
  assert.equal(
    sum(after, (c) => c.required),
    9,
  );
  assert.equal(
    sum(after, (c) => c.assigned.length),
    8,
  );
  assert.equal(
    sum(after, (c) => c.openSkilled + c.openGeneral),
    0,
  );
});
