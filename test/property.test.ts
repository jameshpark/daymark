import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import type { Diff } from '../src/domain/api';
import { addDays, dayNumber, daysFrom, weekdayOf } from '../src/domain/dates';
import { ROLES, SHIFTS, type RuleCounts, type World } from '../src/domain/model';
import { coverageOn, ruleFor } from '../src/scheduler/coverage';
import { whoToTell } from '../src/domain/tell';
import { WEEKDAYS } from '../src/server/operations';
import { undoTarget } from '../src/server/repo';
import { conversation } from './conversation';
import { facts } from './facts';
import { scripted, type Call, type Script } from './table';

// Random conversations on the seed: about twenty operations from the registry, biased to the
// same few people, posts and dates, each previewed and then applied, cancelled or left. After
// every step the schedule is held against rules written here, not the planner's:
//   1. a preview, a question or a cancel changes no fact table;
//   2. what Apply stores is the diff the preview showed;
//   3. Undo restores the fact tables byte for byte;
//   4. nobody works outside their role or certification, while away, twice a day or without rest;
//   5. every date's demand is what a reference model of the rule and override edits says;
//   6. leave stays until the person's own leave changes; an ask or a no moves nobody, a yes books
//      exactly the post agreed to, and a fill books nobody past demand, outside their usual days or
//      onto a post they said no to;
//   7. a model that fails, calls a tool that doesn't exist, sends input the tool rejects, answers
//      in text or calls twice writes nothing, and a message the grammar could read still goes to it;
//   8. who to tell about an applied change, or its Undo, is exactly the people whose bookings
//      differ before and after it: anyone whose existing shift it touched, and anyone newly booked.
// Fixed seed and run count, so `npm run check` is reproducible. A failure prints the seed and the
// shrunk sequence; PROPERTY_SEED, PROPERTY_RUNS and PROPERTY_STEPS rerun or widen it.

const TODAY = '2026-12-16';
const WINDOW = daysFrom('2026-12-14', '2026-12-27');
const SEED = Number(process.env.PROPERTY_SEED ?? 20261216);
const RUNS = Number(process.env.PROPERTY_RUNS ?? 40);

const person = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom('Maria Garcia', 'Caleb Reed', 'Ben Hall') },
  { weight: 1, arbitrary: fc.constantFrom('Rose Baker', 'Priya Rao', 'Lily Chen', 'Ava Wilson') },
);
const day = fc.oneof(
  { weight: 4, arbitrary: fc.constant('2026-12-19') },
  { weight: 2, arbitrary: fc.constantFrom('2026-12-18', '2026-12-20', '2026-12-17') },
  { weight: 1, arbitrary: fc.constantFrom('2026-12-26', '2026-12-15') },
);
const shift = fc.oneof(
  { weight: 3, arbitrary: fc.constant('day') },
  { weight: 1, arbitrary: fc.constant('evening') },
);
const post = fc.record({ date: day, shift, role: fc.constant('CNA') });
const counts = fc
  .record({ total: fc.integer({ min: 1, max: 4 }), skilled: fc.option(fc.integer({ min: 0, max: 2 })) })
  .map(({ total, skilled }) => ({
    total,
    ...(skilled !== null && { skilled: { skill: 'memory_care', count: Math.min(skilled, total) } }),
  }));

type Then = 'apply' | 'cancel' | 'leave';
/** What a fallible model does with a message: a script it answers with, or a failure. */
type Fault = Script | 'fails';
type Step =
  | { calls: Call[]; then: Then }
  | { say: 'Undo' | 'cancel that' }
  | { press: 'Apply' }
  | { message: string; fault: Fault };

const call: fc.Arbitrary<Call> = fc.oneof(
  fc.constantFrom<Call>(
    ['fill', { start: '2026-12-14', end: '2026-12-20' }],
    ['fill', { start: '2026-12-19' }],
    ['fill', { start: '2026-12-21', end: '2026-12-27' }],
  ),
  fc
    .record({
      staff: person,
      start: day,
      kind: fc.constantFrom('sick', 'pto', 'unavailable'),
      shift: fc.option(shift),
      days: fc.oneof({ weight: 3, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.constant(2) }),
      cover: fc.option(person),
    })
    .map(({ staff, start, kind, shift, days, cover }): Call => [
      'callout',
      {
        staff,
        start,
        kind,
        ...(days > 1 && { end: addDays(start, days - 1) }),
        ...(shift && { shift }),
        ...(cover && { cover }),
      },
    ]),
  fc
    .oneof(
      fc.record({ first: person, second: person, date: day }),
      // The seed's one Friday pair who can trade, so a swap often lands.
      fc.constant({ first: 'Ava Wilson', second: 'Jordan Park', date: '2026-12-18' }),
    )
    .map((i): Call => ['swap', i]),
  fc
    .record({ staff: person, p: fc.option(post) })
    .chain(({ staff, p }) =>
      fc.constantFrom<Call>(
        ['agreed', { staff, ...p }],
        ['declined', { staff, ...p, ...(p && { skill: null }) }],
      ),
    ),
  fc
    .record({ staff: person, weekday: fc.constantFrom(5, 6, 7), available: fc.boolean() })
    .chain(({ staff, weekday, available }) =>
      fc
        .option(shift)
        .map((one): Call => [
          'set_availability',
          { staff, weekdays: [WEEKDAYS[weekday - 1]], available, ...(one && { shifts: [one] }) },
        ]),
    ),
  fc
    .record({
      weekday: fc.constantFrom(5, 6),
      shift,
      counts,
      // Rules starting on different days, so one can start between another's start and its next weekday.
      from: fc.option(fc.constantFrom('2026-12-18', '2026-12-19', '2026-12-21')),
    })
    .map(({ weekday, shift, counts, from }): Call => [
      'set_coverage',
      { rules: [{ days: [WEEKDAYS[weekday - 1]], shift, role: 'CNA', ...counts }], ...(from && { from }) },
    ]),
  fc
    .record({ date: day, shift, counts })
    .map(({ date, shift, counts }): Call => [
      'set_coverage',
      { rules: [{ days: [WEEKDAYS[weekdayOf(date) - 1]], shift, role: 'CNA', ...counts }], only: [date] },
    ]),
  fc
    .record({ date: day, shift })
    .chain(({ date, shift }) =>
      fc.constantFrom<Call>(
        ['find_cover', { date, shift, role: 'CNA' }],
        ['who_is_working', { dates: [date] }],
        ['ask_staff', { staff: 'Ben Hall', date, shift }],
      ),
    ),
);

/** Asked about a post, then a yes or a no: the answer finds the ask on its own. */
const askRound = fc.record({ staff: person, p: post, yes: fc.boolean() }).map(({ staff, p, yes }): Call[] => [
  ['asked', { staff, ...p }],
  [yes ? 'agreed' : 'declined', { staff }],
]);

/** Messages the grammar reads whole, sent to a model that gets them wrong. */
const readable = fc.constantFrom(
  'Fill Saturday',
  'Fill this week',
  'Maria is out sick Saturday',
  'Ben agreed',
  "Who's working Saturday?",
);
const fault: fc.Arbitrary<Fault> = fc.oneof(
  fc.constantFrom<Fault>(
    'fails',
    { call: ['drop_schedule', {}] },
    { call: ['fill', { start: 'Saturday' }] },
    { call: ['callout', { staff: 'Nobody Here', start: '2026-12-19', kind: 'sick' }] },
    { call: ['set_coverage', { rules: [{ days: ['caturday'], shift: 'day', role: 'CNA', total: -1 }] }] },
    { call: ['agreed', { staff: 'Ben Hall', offer: 99999 }] },
    { text: 'Done: Maria is off Saturday and Ben has her shift.' },
  ),
  fc.tuple(call, call).map(([a, b]): Fault => ({ calls: [a, b] })),
);

const then: fc.Arbitrary<Then> = fc.oneof(
  { weight: 4, arbitrary: fc.constant('apply' as const) },
  { weight: 1, arbitrary: fc.constantFrom('cancel' as const, 'leave' as const) },
);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ calls: call.map((c) => [c]), then }) },
  { weight: 2, arbitrary: fc.record({ calls: askRound, then: fc.constant('apply' as const) }) },
  { weight: 2, arbitrary: fc.record({ message: readable, fault }) },
  {
    weight: 3,
    arbitrary: fc.constantFrom<Step>({ say: 'Undo' }, { say: 'cancel that' }, { press: 'Apply' }),
  },
);

// The reference model: demand from the rule and override edits applied, and the leave logged.

interface Demand {
  weekly: { key: string; from: string; counts: RuleCounts }[];
  overrides: Map<string, RuleCounts>;
}
interface Leave {
  staffId: string;
  date: string;
  shift: string | null;
  kind: string;
}
interface Model {
  demand: Demand;
  /** Leave logged, by person, date and shift. */
  leave: Record<string, Leave>;
  /** Before each change applied, the fact tables and the model, for Undo. */
  undo: { facts: string; demand: Demand; leave: Record<string, Leave> }[];
}

const NONE: RuleCounts = { total: 0, skill: null, skilled: 0 };
const same = (a: RuleCounts, b: RuleCounts) =>
  a.total === b.total && a.skill === b.skill && a.skilled === b.skilled;

function weekly(d: Demand, date: string, shift: string, role: string, weekday = weekdayOf(date)): RuleCounts {
  const key = `${weekday} ${shift} ${role}`;
  const best = d.weekly
    .filter((w) => w.key === key && w.from <= date)
    .sort((a, b) => (a.from < b.from ? 1 : -1))[0];
  return best?.counts ?? NONE;
}
const demandOn = (d: Demand, date: string, shift: string, role: string) =>
  d.overrides.get(`${date} ${shift} ${role}`) ?? weekly(d, date, shift, role);

interface CoverageInput {
  rules: {
    days: string[];
    shift: string;
    role: string;
    total: number;
    skilled?: { skill: string; count: number };
  }[];
  only?: string[];
  from?: string;
}

function edited(d: Demand, input: CoverageInput): Demand {
  const next = structuredClone(d);
  for (const r of input.rules) {
    const weekday = WEEKDAYS.indexOf(r.days[0] as (typeof WEEKDAYS)[number]) + 1;
    const from = input.from ?? TODAY;
    const date = input.only?.[0] ?? from;
    // A weekly change reads the rule in force on the day it starts.
    const now = input.only ? demandOn(d, date, r.shift, r.role) : weekly(d, from, r.shift, r.role, weekday);
    const keeps = !r.skilled || (r.skilled.count === 0 && r.skilled.skill !== now.skill);
    const after: RuleCounts = keeps
      ? { total: r.total, skill: now.skill, skilled: now.skilled }
      : {
          total: r.total,
          skill: r.skilled?.count ? (r.skilled.skill as RuleCounts['skill']) : null,
          skilled: r.skilled?.count ?? 0,
        };
    if (input.only) {
      const key = `${date} ${r.shift} ${r.role}`;
      if (same(after, weekly(d, date, r.shift, r.role))) next.overrides.delete(key);
      else next.overrides.set(key, after);
    } else {
      const key = `${weekday} ${r.shift} ${r.role}`;
      next.weekly = [
        ...next.weekly.filter((w) => !(w.key === key && w.from === from)),
        { key, from, counts: after },
      ];
    }
  }
  return next;
}

const slug = (name: string) => name.toLowerCase().replace(/ /g, '-');

function logged(
  leave: Record<string, Leave>,
  input: { staff: string; start: string; end?: string; kind: string; shift?: string },
) {
  const next = { ...leave };
  for (const date of daysFrom(input.start, input.end ?? input.start)) {
    const l = { staffId: slug(input.staff), date, shift: input.shift ?? null, kind: input.kind };
    next[`${l.staffId} ${date} ${l.shift}`] = l;
  }
  return next;
}

// The oracle: the hard rules, written out again from the README.

const START = { day: 7, evening: 15, night: 23 } as const;

function violations(world: World): string[] {
  const out: string[] = [];
  const staff = new Map(world.staff.map((s) => [s.id, s]));
  for (const a of world.assignments) {
    const s = staff.get(a.staffId);
    const at = `${a.staffId} ${a.date} ${a.shift} ${a.role}`;
    if (!s?.roles.includes(a.role)) out.push(`${at}: not their role`);
    if (a.skill && !s?.skills.includes(a.skill)) out.push(`${at}: lacks ${a.skill}`);
    const away = world.absences.find(
      (x) =>
        x.staffId === a.staffId &&
        x.start <= a.date &&
        a.date <= x.end &&
        (x.shift === null || x.shift === a.shift),
    );
    if (away) out.push(`${at}: away (${away.kind})`);
  }
  for (const id of new Set(world.assignments.map((a) => a.staffId))) {
    const shifts = world.assignments.filter((a) => a.staffId === id);
    const hours = shifts
      .map((a) => ({ a, start: dayNumber(a.date) * 24 + START[a.shift] }))
      .sort((x, y) => x.start - y.start);
    for (const [i, cur] of hours.entries()) {
      const prev = hours[i - 1];
      if (!prev) continue;
      if (prev.a.date === cur.a.date) out.push(`${id} ${cur.a.date}: two shifts`);
      else if (cur.start - (prev.start + 8) < 10)
        out.push(`${id} ${prev.a.date} ${prev.a.shift} -> ${cur.a.date} ${cur.a.shift}: under 10h rest`);
    }
  }
  return out;
}

/** The people whose bookings differ between two schedules, against the people a change's card tells. */
function toldExactly(before: World, after: World, diff: Diff) {
  const held = (w: World, id: string) =>
    w.assignments
      .filter((a) => a.staffId === id)
      .map((a) => `${a.date} ${a.shift} ${a.role} ${a.skill}`)
      .sort()
      .join();
  const moved = before.staff.filter((s) => held(before, s.id) !== held(after, s.id)).map((s) => s.id);
  const told = whoToTell(diff, before.staff, TODAY).notices.map((n) => n.staffId);
  assert.deepEqual(
    told.sort(),
    moved.sort(),
    'who to tell is everyone whose bookings changed, and nobody else',
  );
}

const blank = <T extends { id: number | null }>(rows: readonly T[]) => rows.map((r) => ({ ...r, id: 0 }));
const shape = (d: Diff) => ({
  ...d,
  added: blank(d.added),
  absencesAdded: blank(d.absencesAdded),
  offers: blank(d.offers),
});
const bookings = (world: World) =>
  world.assignments.map((a) => `${a.staffId} ${a.date} ${a.shift} ${a.role}`).sort();

interface Real {
  c: Awaited<ReturnType<typeof conversation>>;
  next: Fault | null;
  sent: number;
  /** The call behind the newest preview, for an Apply pressed later. */
  shown: { id: number; call: Call } | null;
}

class Turn implements fc.AsyncCommand<Model, Real> {
  constructor(readonly step: Step) {}
  check = () => true;
  toString = () =>
    'say' in this.step
      ? this.step.say
      : 'press' in this.step
        ? 'Apply on the newest preview'
        : 'fault' in this.step
          ? `"${this.step.message}" read as ${JSON.stringify(this.step.fault)}`
          : `${JSON.stringify(this.step.calls)} ${this.step.then}`;

  async run(m: Model, r: Real) {
    if ('say' in this.step) await this.say(m, r.c, this.step.say);
    else if ('press' in this.step) {
      const waiting = r.c.pending();
      if (waiting && r.shown?.id === waiting.id) this.press(m, r, r.shown.call, 'apply');
    } else if ('fault' in this.step) await this.misread(r, this.step.message, this.step.fault);
    else for (const call of this.step.calls) await this.turn(m, r, call, this.step.then);
    holds(m, r.c.world());
  }

  async say(m: Model, c: Real['c'], message: 'Undo' | 'cancel that') {
    const before = facts(c.store);
    const world = c.world();
    const reply = await c.say(message);
    if (message === 'Undo' && reply.text.startsWith('Undid')) {
      assert.ok(reply.change);
      toldExactly(world, c.world(), reply.change.diff);
      const top = m.undo.pop();
      assert.ok(top, 'Undo took back a change this run never made');
      assert.equal(facts(c.store), top.facts, 'Undo restores the fact tables exactly');
      m.demand = top.demand;
      m.leave = top.leave;
    } else assert.equal(facts(c.store), before, `"${message}" wrote: ${reply.text}`);
  }

  /** A message the model gets wrong: nothing is written, and only a failure hands it to the grammar. */
  async misread(r: Real, message: string, fault: Fault) {
    const before = facts(r.c.store);
    r.next = fault;
    const reply = await r.c.say(message);
    assert.equal(facts(r.c.store), before, `a misread wrote: ${reply.text}`);
    if (fault === 'fails') {
      assert.equal(reply.handledBy, 'fallback');
      assert.match(reply.details.fallback ?? '', /^Read locally: the model didn't answer/);
    } else assert.equal(reply.handledBy, 'model', `"${message}" didn't reach the model`);
  }

  async turn(m: Model, r: Real, call: Call, then: Then) {
    const before = facts(r.c.store);
    r.next = { call };
    const reply = await r.c.say(`step ${++r.sent}`);
    assert.equal(facts(r.c.store), before, `a preview or answer wrote: ${reply.text}`);
    if (!reply.details.proposal || r.c.pending()?.id !== reply.id) return;
    r.shown = { id: reply.id, call };
    if (then !== 'leave') this.press(m, r, call, then);
  }

  /** Apply or Cancel on the newest preview, which `call` drafted. */
  press(m: Model, r: Real, call: Call, then: 'apply' | 'cancel') {
    const { c } = r;
    const [name, input] = call;
    const waiting = c.pending();
    if (!waiting || r.shown?.id !== waiting.id) return;
    const { proposal } = waiting;
    const before = facts(c.store);
    const world = c.world();
    const head = c.head();
    if (then === 'cancel') c.cancel();
    else c.apply();
    if (c.head() === head) {
      assert.equal(facts(c.store), before, 'a cancel or a stale Apply writes nothing');
      return;
    }
    const stored = undoTarget(c.store)?.diff;
    assert.ok(stored);
    assert.deepEqual(shape(stored), shape(proposal.diff), 'Apply stores the diff the preview showed');
    toldExactly(world, c.world(), stored);
    m.undo.push({ facts: before, demand: m.demand, leave: m.leave });
    if (name === 'set_coverage') m.demand = edited(m.demand, input as CoverageInput);
    if (name === 'callout') m.leave = logged(m.leave, input as Parameters<typeof logged>[1]);
    const staffId = 'staff' in input ? slug(String(input.staff)) : null;
    for (const a of stored.absencesRemoved) {
      assert.ok(name === 'callout' && a.staffId === staffId, `${name} took away ${a.staffId}'s leave`);
    }
    const was = bookings(world);
    const now = bookings(c.world());
    if (name === 'asked' || name === 'declined') assert.deepEqual(now, was, `${name} moved someone`);
    if (name === 'agreed') {
      assert.ok(
        was.every((b) => now.includes(b)),
        'a yes took someone off a post',
      );
      const added = now.filter((b) => !was.includes(b));
      const yes = c.world().offers.filter((o) => o.staffId === staffId && o.status === 'agreed');
      assert.equal(added.length, 1);
      assert.ok(
        yes.some((o) => added[0] === `${staffId} ${o.post.date} ${o.post.shift} ${o.post.role}`),
        `a yes booked ${added[0]}, not the post agreed to`,
      );
    }
    if (name === 'fill') {
      const after = c.world();
      const noes = new Set(
        after.offers
          .filter((o) => o.status === 'declined')
          .map((o) => `${o.staffId} ${o.post.date} ${o.post.shift} ${o.post.role}`),
      );
      const open = (date: string, s: string, role: string) => {
        const slot = coverageOn(world, date).find((x) => x.shift === s && x.role === role);
        return (slot?.openSkilled ?? 0) + (slot?.openGeneral ?? 0);
      };
      const added = after.assignments.filter(
        (a) => !was.includes(`${a.staffId} ${a.date} ${a.shift} ${a.role}`),
      );
      for (const a of added) {
        const key = `${a.staffId} ${a.date} ${a.shift} ${a.role}`;
        assert.ok(!noes.has(key), `fill booked ${key}, who said no`);
        const usual = after.staff.find((x) => x.id === a.staffId)?.availability ?? [];
        assert.ok(
          usual.some((w) => w.weekday === weekdayOf(a.date) && w.shift === a.shift),
          `fill booked ${key} outside their usual days`,
        );
        const here = added.filter((b) => b.date === a.date && b.shift === a.shift && b.role === a.role);
        assert.ok(here.length <= open(a.date, a.shift, a.role), `fill booked past the open posts: ${key}`);
      }
    }
  }
}

function holds(m: Model, after: World) {
  assert.deepEqual(violations(after), []);
  for (const date of WINDOW) {
    for (const s of SHIFTS) {
      for (const role of ROLES) {
        const { total, skill, skilled } = ruleFor(after, date, s, role);
        assert.deepEqual(
          { total, skill, skilled },
          demandOn(m.demand, date, s, role),
          `demand on ${date} ${s} ${role}`,
        );
      }
    }
  }
  for (const l of Object.values(m.leave)) {
    const kept = after.absences.some(
      (a) =>
        a.staffId === l.staffId &&
        a.start <= l.date &&
        l.date <= a.end &&
        a.kind === l.kind &&
        a.shift === l.shift,
    );
    assert.ok(kept, `${l.staffId}'s ${l.kind} on ${l.date} is gone`);
  }
}

async function setup() {
  const real: Real = { c: undefined as never, next: null, sent: 0, shown: null };
  real.c = await conversation(
    scripted(() => {
      if (real.next === 'fails') throw new Error('The model is down');
      return real.next ?? { call: ['ask', { question: 'Which?' }] };
    }),
  );
  const world = real.c.world();
  const model: Model = {
    demand: {
      weekly: world.rules.map((r) => ({
        key: `${r.weekday} ${r.shift} ${r.role}`,
        from: r.from,
        counts: { total: r.total, skill: r.skill, skilled: r.skilled },
      })),
      overrides: new Map(
        world.overrides.map((o) => [
          `${o.date} ${o.shift} ${o.role}`,
          { total: o.total, skill: o.skill, skilled: o.skilled },
        ]),
      ),
    },
    leave: {},
    undo: [],
  };
  return { model, real };
}

test('random conversations keep every fact where the rules put it', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.commands([step.map((s) => new Turn(s))], { maxCommands: Number(process.env.PROPERTY_STEPS ?? 20) }),
      async (cmds) => {
        const started = await setup();
        await fc.asyncModelRun(() => started, cmds);
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
});

// Sequences the property test shrank to, kept by name.

test('regression: a certified minimum over an uncertified holder is filled, and they show as over the rule', async () => {
  const { model, real } = await setup();
  await fc.asyncModelRun(
    () => ({ model, real }),
    [
      new Turn({
        calls: [
          [
            'set_coverage',
            {
              rules: [
                {
                  days: ['friday'],
                  shift: 'evening',
                  role: 'CNA',
                  total: 2,
                  skilled: { skill: 'memory_care', count: 2 },
                },
              ],
            },
          ],
        ],
        then: 'apply',
      }),
      new Turn({ calls: [['fill', { start: '2026-12-14', end: '2026-12-20' }]], then: 'apply' }),
    ],
  );
  assert.deepEqual(real.c.holders('2026-12-18', 'evening', 'CNA'), ['ben-hall', 'jordan-park', 'priya-rao']);
  const friday = coverageOn(real.c.world(), '2026-12-18').find(
    (x) => x.shift === 'evening' && x.role === 'CNA',
  );
  assert.deepEqual([friday?.openSkilled, friday?.over], [0, 1]);
});
