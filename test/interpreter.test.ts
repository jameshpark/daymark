import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interpret, read } from '../src/server/chat/local';
import { resolveStaff } from '../src/server/chat/names';
import { Store } from '../src/server/db';
import { loadWorld } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON, person } from './fixtures';

const ctx = { today: '2026-12-16', week: MON, from: MON, hour: 9, rate: null, opened: [] };
const SAT = '2026-12-19';
const { store } = await Store.open(null);
seed(store, MON);
const staff = loadWorld(store).staff;
const intent = (message: string) => {
  const reading = read(message, ctx, staff);
  return 'intent' in reading ? reading.intent : 'asked';
};

test('only a complete, affirmative command may write; questions, negations and hypotheticals never do', () => {
  for (const q of [
    'Can Lily cover for Maria Saturday?',
    "Who's working Friday evening?",
    "What's still open?",
    'is anyone free Sunday',
    'Have we filled Saturday?',
    'Has Maria called out?',
    'Can you tell me who can fill the open shifts?',
    'Maria is out sick on Saturday?',
    'What if Maria calls out Saturday',
    "Who isn't working Friday?",
    'Should we fill Saturday',
    'Are we filling Friday night',
    'Is Maria out Saturday',
    'Would it help to fill Saturday',
    'Do we need 3 CNAs on weekends?',
  ])
    assert.equal(intent(q), 'question', q);
  for (const r of [
    'Can you fill the open shifts?',
    'Could you swap Jordan and Priya Tuesday',
    'please fill next week',
    'Fill all open shifts',
    'Can you fill Saturday?',
    'Have Hannah cover for Jordan Tuesday',
    "Maria can't come in tomorrow",
    "Maria isn't coming in Saturday",
  ])
    assert.equal(intent(r), 'command', r);
  for (const n of [
    "Don't fill anything yet",
    'do not touch Saturday',
    'never mind',
    'Nevermind',
    'Can you please not fill the open shifts yet?',
    'Fill Saturday, actually no, hold off',
    "Maria doesn't need Saturday off",
  ])
    assert.equal(intent(n), 'negated', n);
});

test('names resolve forgivingly and ask when they are ambiguous or unknown', () => {
  const team = [
    person('maria', { name: 'Maria Garcia' }),
    person('pr', { name: 'Priya Rao' }),
    person('ps', { name: 'Priya Shah', roles: ['RN'] }),
    person('selda', { name: 'Selda Ortiz' }),
  ];
  assert.equal(resolveStaff(team, 'maria garcia').ok && resolveStaff(team, 'Garcia').ok, true);
  assert.deepEqual(resolveStaff(team, 'Mria'), {
    ok: false,
    reason: "I don't know anyone named Mria. Did you mean Maria Garcia?",
  });
  assert.deepEqual(resolveStaff(team, 'priya'), {
    ok: false,
    reason: 'Which Priya: Priya Rao (CNA) or Priya Shah (RN)?',
  });
  assert.deepEqual(resolveStaff(team, 'Zelda'), {
    ok: false,
    reason: "I don't know anyone named Zelda. Did you mean Selda Ortiz?",
  });
  assert.deepEqual(resolveStaff(team, 'Bartholomew'), {
    ok: false,
    reason: "I don't know anyone named Bartholomew.",
  });
});

const WEEK = { start: MON, end: '2026-12-20' };
const cases: [string, unknown][] = [
  ['Fill all open shifts', { name: 'fill', input: WEEK }],
  ['Can you fill the open shifts?', { name: 'fill', input: WEEK }],
  ['Fill next week', { name: 'fill', input: { start: '2026-12-21', end: '2026-12-27' } }],
  ['Fill this weekend', { name: 'fill', input: { start: SAT, end: '2026-12-20' } }],
  // "Next weekend" on a Wednesday is this coming one or the one after, so it asks.
  [
    'Fill next weekend',
    {
      kind: 'reply',
      text: 'Which weekend: Sat Dec 19 and Sun Dec 20, or Sat Dec 26 and Sun Dec 27?',
      choices: [
        { label: 'Sat Dec 19 and Sun Dec 20', message: 'Fill Sat Dec 19 and Sun Dec 20' },
        { label: 'Sat Dec 26 and Sun Dec 27', message: 'Fill Sat Dec 26 and Sun Dec 27' },
      ],
    },
  ],
  [
    'Fill Saturday and Sunday day and night',
    { name: 'fill', input: { start: SAT, end: '2026-12-20', shifts: ['day', 'night'] } },
  ],
  [
    'Maria called off Saturday',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, kind: 'unavailable' } },
  ],
  [
    'Maria is out Saturday night',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, shift: 'night', kind: 'unavailable' } },
  ],
  ['Fill Monday next week', { name: 'fill', input: { start: '2026-12-21' } }],
  ['Fill weekdays', { name: 'fill', input: { start: MON, end: '2026-12-18' } }],
  ['Fill the day shifts', { name: 'fill', input: { ...WEEK, shifts: ['day'] } }],
  [
    'Fill Friday and Sunday',
    { name: 'fill', input: { start: '2026-12-18', end: '2026-12-20', weekdays: ['friday', 'sunday'] } },
  ],
  [
    'Fill open CNA shifts on December 17 day',
    { name: 'fill', input: { start: '2026-12-17', shifts: ['day'], roles: ['CNA'] } },
  ],
  ['Fill 2026-12-18 nights', { name: 'fill', input: { start: '2026-12-18', shifts: ['night'] } }],
  ['Fill the 18th', { name: 'fill', input: { start: '2026-12-18' } }],
  [
    'Have Hannah cover for Jordan Tuesday',
    { name: 'replace', input: { staff: 'Jordan Park', date: '2026-12-15', replacement: 'Hannah Schmidt' } },
  ],
  [
    'fill saturday nights with RNs',
    { name: 'fill', input: { start: SAT, shifts: ['night'], roles: ['RN'] } },
  ],
  [
    'Weekends need 3 CNAs on day shift and 1 RN on nights',
    {
      name: 'set_coverage',
      input: {
        rules: [
          { days: ['saturday', 'sunday'], shift: 'day', role: 'CNA', total: 3 },
          { days: ['saturday', 'sunday'], shift: 'night', role: 'RN', total: 1 },
        ],
        fill: false,
      },
    },
  ],
  [
    'Every Saturday needs 3 CNAs on days and every Sunday needs 4',
    {
      name: 'set_coverage',
      input: {
        rules: [
          { days: ['saturday'], shift: 'day', role: 'CNA', total: 3 },
          { days: ['sunday'], shift: 'day', role: 'CNA', total: 4 },
        ],
        fill: false,
      },
    },
  ],
  [
    'Saturdays and Sundays need 3 CNAs on days and evenings, then fill them',
    {
      name: 'set_coverage',
      input: {
        rules: [
          { days: ['saturday', 'sunday'], shift: 'day', role: 'CNA', total: 3 },
          { days: ['saturday', 'sunday'], shift: 'evening', role: 'CNA', total: 3 },
        ],
        fill: true,
      },
    },
  ],
  [
    '12 RNs every night',
    {
      name: 'set_coverage',
      input: {
        rules: [
          {
            days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
            shift: 'night',
            role: 'RN',
            total: 12,
          },
        ],
        fill: false,
      },
    },
  ],
  [
    'Maria called out sick Saturday',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, kind: 'sick' } },
  ],
  [
    'Maria Garcia is on PTO 12/19 through 12/21',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, end: '2026-12-21', kind: 'pto' } },
  ],
  [
    'Zelda called out Dec 19',
    { name: 'callout', input: { staff: 'Zelda', start: SAT, kind: 'unavailable' } },
  ],
  [
    'Zelda called out Mon Dec 21',
    { name: 'callout', input: { staff: 'Zelda', start: '2026-12-21', kind: 'unavailable' } },
  ],
  ['Take Hannah off Sat, 12/26', { name: 'replace', input: { staff: 'Hannah Schmidt', date: '2026-12-26' } }],
  [
    'Swap Jordan and Priya on Tuesday',
    { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: '2026-12-15' } },
  ],
  [
    'swap jordan park with priya rao 2026-12-15',
    { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: '2026-12-15' } },
  ],
  ['Take Hannah off Friday', { name: 'replace', input: { staff: 'Hannah Schmidt', date: '2026-12-18' } }],
  [
    "Give Ava's Monday to Hannah",
    { name: 'replace', input: { staff: 'Ava Wilson', date: MON, replacement: 'Hannah Schmidt' } },
  ],
  [
    'Lily covers for Maria Saturday',
    { name: 'replace', input: { staff: 'Maria Garcia', date: SAT, replacement: 'Lily Chen' } },
  ],
  [
    'Put Kevin on Thursday evening',
    { name: 'assign', input: { staff: 'Kevin Tran', date: '2026-12-17', shift: 'evening' } },
  ],
  [
    'Move Owen to Sunday day and have Nina cover his night',
    {
      name: 'assign',
      input: {
        staff: 'Owen Brooks',
        date: '2026-12-20',
        shift: 'day',
        backfill: 'Nina Shah',
        backfillShift: 'night',
      },
    },
  ],
  [
    'Can Lily cover for Maria Saturday?',
    { name: 'find_cover', input: { date: SAT, absent: 'Maria Garcia', candidate: 'Lily Chen' } },
  ],
  [
    'Who can cover Sunday day RN?',
    { name: 'find_cover', input: { date: '2026-12-20', shift: 'day', role: 'RN' } },
  ],
  [
    "Who's working Friday evening?",
    { name: 'who_is_working', input: { dates: ['2026-12-18'], shift: 'evening' } },
  ],
  ["What's still open?", { name: 'list_open', input: {} }],
  ['Who is working this weekend?', { name: 'who_is_working', input: { dates: [SAT, '2026-12-20'] } }],
  [
    'Maria called out sick next week on Saturday',
    { name: 'callout', input: { staff: 'Maria Garcia', start: '2026-12-26', kind: 'sick' } },
  ],
  [
    'Take Leo off Tuesday morning',
    { name: 'replace', input: { staff: 'Leo Scott', date: '2026-12-15', shift: 'day' } },
  ],
  [
    'Maria is out sick Saturday, have Ben cover for her',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, kind: 'sick', cover: 'Ben Hall' } },
  ],
  [
    'Maria G. called out sick Saturday',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, kind: 'sick' } },
  ],
  [
    'Swap Jordan P. and Priya R. on Tuesday',
    { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: '2026-12-15' } },
  ],
  [
    'Lily needs Thursday off',
    { name: 'callout', input: { staff: 'Lily Chen', start: '2026-12-17', kind: 'pto' } },
  ],
  [
    "Maria can't come in tomorrow",
    { name: 'callout', input: { staff: 'Maria Garcia', start: '2026-12-17', kind: 'unavailable' } },
  ],
  [
    'Weekends need 4 CNAs on day shift, 1 with memory care',
    {
      name: 'set_coverage',
      input: {
        rules: [
          {
            days: ['saturday', 'sunday'],
            shift: 'day',
            role: 'CNA',
            total: 4,
            skilled: { skill: 'memory_care', count: 1 },
          },
        ],
        fill: false,
      },
    },
  ],
  ['Can you tell me who can fill the open shifts?', { name: 'list_open', input: {} }],
  [
    'Why is Sunday day RN open?',
    { name: 'list_open', input: { start: '2026-12-20', shifts: ['day'], roles: ['RN'] } },
  ],
];

test('requests and questions map to one operation call', () => {
  for (const [message, expected] of cases) {
    assert.deepEqual(interpret(message, ctx, staff), { kind: 'call', ...(expected as object) }, message);
  }
});

const asks: [string, string, string[]][] = [
  [
    'We need 2 RNs on Saturday night',
    'This Saturday (Sat Dec 19) or every Saturday?',
    ['We need 2 RNs on this Saturday night', 'We need 2 RNs on every Saturday night'],
  ],
  [
    'Saturday needs 3 CNAs on days and Sunday needs 4',
    'This Saturday and Sunday (Sat Dec 19 – Sun Dec 20) or every Saturday and Sunday?',
    [
      'this Saturday needs 3 CNAs on days and this Sunday needs 4',
      'every Saturday needs 3 CNAs on days and every Sunday needs 4',
    ],
  ],
  [
    'Sat Dec 19 day needs 3 CNAs and Sun Dec 20 night needs 2 RNs',
    'Those are separate changes for different days. Send them one at a time:',
    ['Sat Dec 19 day needs 3 CNAs', 'Sun Dec 20 night needs 2 RNs'],
  ],
  [
    'Swap Jordan and Priya Tuesday or Thursday',
    'Which do you mean: Tuesday or Thursday?',
    ['Swap Jordan and Priya Tuesday', 'Swap Jordan and Priya Thursday'],
  ],
  [
    'Maria called out sick',
    'Which day is Maria Garcia out? Today is Wed Dec 16.',
    ['Maria Garcia called out sick Wed Dec 16', 'Maria Garcia called out sick Thu Dec 17'],
  ],
  [
    'Maria called out next Saturday',
    'Do you mean Sat Dec 19 or Sat Dec 26?',
    ['Maria called out Sat Dec 19', 'Maria called out Sat Dec 26'],
  ],
  [
    'Fill Monday day and Tuesday night',
    'Those go together clause by clause, so send them one at a time.',
    ['Fill Monday day', 'Fill Tuesday night'],
  ],
  [
    'Saturday day and Sunday night need 3 CNAs',
    'Those go together clause by clause, so send them one at a time.',
    ['Saturday day need 3 CNAs', 'Sunday night need 3 CNAs'],
  ],
  [
    'Weekends need at least 3 CNAs on day shift',
    'Staffing totals are exact, so I can\'t use "at least". Send the number you want.',
    ['Weekends need 3 CNAs on day shift'],
  ],
  [
    'Weekends need 3 CNAs on day shift, 1 with memory care, 1 with med pass',
    'That gives CNAs two certified counts. A rule holds one: send it with just the one you mean.',
    [],
  ],
  ['Fill the 32nd', 'No month has a day 32.', []],
  ['Fill 12/18/202', 'Which year do you mean by 202?', []],
  [
    'Swap Jordan and Priya Tuesday night',
    "I didn't follow that. Nothing changed. Did you mean one of these?",
    ["Who's working Tue Dec 15 night?"],
  ],
  [
    'Weekends need 3 nurses on nights',
    'Do you mean RNs or LPNs?',
    ['Weekends need 3 RNs on nights', 'Weekends need 3 LPNs on nights'],
  ],
  ['one more RN Friday nights', 'Give the total per shift, like "Friday nights need 2 RNs".', []],
  ['add a CNA', 'Give the total per shift, like "Friday nights need 2 RNs".', []],
  [
    'Fridays need 2 RNs',
    'Which shift is that for: day, evening or night?',
    [
      'Fridays need 2 RNs on day shift',
      'Fridays need 2 RNs on evening shift',
      'Fridays need 2 RNs on night shift',
    ],
  ],
  [
    'Put Kevin on Thursday',
    'Which shift should Kevin Tran work: day, evening or night?',
    [
      'Put Kevin Tran on Thu Dec 17 day',
      'Put Kevin Tran on Thu Dec 17 evening',
      'Put Kevin Tran on Thu Dec 17 night',
    ],
  ],
  [
    'Weekends need 3 memory care CNAs on day shift',
    'How many of the 3 need memory care? Say it as a total and a certified count.',
    [
      'Weekends need 3 CNAs on day shift, 3 with memory care',
      'Weekends need 3 CNAs on day shift, 1 with memory care',
    ],
  ],
  ['Only day shift needs 3 CNAs', 'Which date is that for?', []],
  [
    'Fill next week except Friday',
    'I can\'t leave part of a request out ("except"). Send just the days, shifts or roles you want, one range at a time.',
    [],
  ],
  [
    'December 26',
    'I read each message on its own, so say what should happen on Sat Dec 26, like "Maria is out Sat Dec 26" or "Fill Sat Dec 26".',
    [],
  ],
  [
    'Put her on nights',
    'Say who you mean by name. I read each message on its own, so I don\'t know who "her" is.',
    [],
  ],
  [
    'Maria is out sick on Saturday?',
    "That reads like a question, so I haven't changed anything. To make the change, send it as a statement.",
    ['Maria is out sick on Saturday'],
  ],
  [
    'purple monkey dishwasher',
    'I didn\'t catch that. Try "Fill all open shifts", "Maria called out sick Saturday" or "Weekends need 3 CNAs on day shift".',
    [],
  ],
];

test('it asks instead of guessing, and every choice it offers reads as the command it names', () => {
  for (const [message, text, choices] of asks) {
    const reply = interpret(message, ctx, staff);
    assert.equal(reply.kind === 'reply' && reply.text, text, message);
    const offered = reply.kind === 'reply' ? (reply.choices ?? []).map((c) => c.message) : [];
    assert.deepEqual(offered, choices, message);
    // A choice is the command it names, or one more question whose choices are.
    for (const choice of offered) {
      const next = interpret(choice, ctx, staff);
      const then = next.kind === 'reply' ? (next.choices ?? []).map((c) => c.message) : [];
      assert.ok(next.kind === 'call' || then.length, choice);
      for (const last of then) assert.equal(interpret(last, ctx, staff).kind, 'call', last);
    }
  }
});
