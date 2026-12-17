import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isInquiry, isNegated } from '../src/server/chat/inquiry';
import { interpret } from '../src/server/chat/local';
import { resolveStaff } from '../src/server/chat/names';
import { MON, person } from './fixtures';

const ctx = { today: '2026-12-16', week: MON, from: MON };
const SAT = '2026-12-19';

test('questions are told apart from polite requests and negations', () => {
  for (const q of [
    'Can Lily cover for Maria Saturday?',
    "Who's working Friday evening?",
    "What's still open?",
    'is anyone free Sunday',
    'Have we filled Saturday?',
    'Has Maria called out?',
  ])
    assert.equal(isInquiry(q), true, q);
  for (const r of [
    'Can you fill the open shifts?',
    'Could you swap Jordan and Priya Tuesday',
    'please fill next week',
    'Fill all open shifts',
    'Have Hannah cover for Jordan Tuesday',
  ])
    assert.equal(isInquiry(r), false, r);
  for (const n of ["Don't fill anything yet", 'do not touch Saturday', 'never mind', 'Nevermind'])
    assert.equal(isNegated(n), true, n);
  assert.equal(isNegated('Undo that'), false);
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

const cases: [string, unknown][] = [
  ['Fill all open shifts', { name: 'fill', input: {} }],
  ['Can you fill the open shifts?', { name: 'fill', input: {} }],
  ['Fill next week', { name: 'fill', input: { start: '2026-12-21', end: '2026-12-27' } }],
  ['Fill this weekend', { name: 'fill', input: { start: SAT, end: '2026-12-20' } }],
  [
    'Have Hannah cover for Jordan Tuesday',
    { name: 'replace', input: { staff: 'Jordan', date: '2026-12-15', replacement: 'Hannah' } },
  ],
  ['fill saturday nights with RNs', { name: 'fill', input: { start: SAT, shift: 'night', role: 'RN' } }],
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
    'Saturday needs 3 CNAs on days and Sunday needs 4',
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
    'Saturday and Sunday need 3 CNAs on days and evenings, then fill them',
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
    { name: 'callout', input: { staff: 'Maria', start: SAT, kind: 'sick' } },
  ],
  [
    'Maria Garcia is on PTO 12/19 through 12/21',
    { name: 'callout', input: { staff: 'Maria Garcia', start: SAT, end: '2026-12-21', kind: 'pto' } },
  ],
  ['Zelda called out Dec 19', { name: 'callout', input: { staff: 'Zelda', start: SAT, kind: 'sick' } }],
  [
    'Zelda called out Mon Dec 21',
    { name: 'callout', input: { staff: 'Zelda', start: '2026-12-21', kind: 'sick' } },
  ],
  ['Take Hannah off Sat, 12/26', { name: 'replace', input: { staff: 'Hannah', date: '2026-12-26' } }],
  [
    'Swap Jordan and Priya on Tuesday',
    { name: 'swap', input: { first: 'Jordan', second: 'Priya', date: '2026-12-15' } },
  ],
  [
    'swap jordan park with priya rao 2026-12-15',
    { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: '2026-12-15' } },
  ],
  ['Take Hannah off Friday', { name: 'replace', input: { staff: 'Hannah', date: '2026-12-18' } }],
  [
    "Give Ethan's Monday to Sofia",
    { name: 'replace', input: { staff: 'Ethan', date: MON, replacement: 'Sofia' } },
  ],
  [
    'Lily covers for Maria Saturday',
    { name: 'replace', input: { staff: 'Maria', date: SAT, replacement: 'Lily' } },
  ],
  [
    'Put Kevin on Thursday evening',
    { name: 'assign', input: { staff: 'Kevin', date: '2026-12-17', shift: 'evening' } },
  ],
  [
    'Move Owen to Sunday day and have Nina cover his night',
    { name: 'assign', input: { staff: 'Owen', date: '2026-12-20', shift: 'day', backfill: 'Nina' } },
  ],
  [
    'Can Lily cover for Maria Saturday?',
    { name: 'find_cover', input: { date: SAT, absent: 'Maria', candidate: 'Lily' } },
  ],
  [
    'Who can cover Sunday day RN?',
    { name: 'find_cover', input: { date: '2026-12-20', shift: 'day', role: 'RN' } },
  ],
  [
    "Who's working Friday evening?",
    { name: 'who_is_working', input: { date: '2026-12-18', shift: 'evening' } },
  ],
  ["What's still open?", { name: 'list_open', input: {} }],
  ['Why is Sunday day RN open?', { name: 'list_open', input: { start: '2026-12-20' } }],
];

test('requests and questions map to one operation call', () => {
  for (const [message, expected] of cases) {
    assert.deepEqual(interpret(message, ctx), { kind: 'call', ...(expected as object) }, message);
  }
});

const asks: [string, string][] = [
  ['Swap Jordan and Priya Tuesday or Thursday', 'Which day: Tue Dec 15 or Thu Dec 17?'],
  ['Maria called out sick', 'Which day is Maria out? Today is Wed Dec 16.'],
  ['Maria called out next Saturday', 'Do you mean Sat Dec 19 or Sat Dec 26?'],
  ['Fill next weekend', 'Do you mean Sat Dec 19 – Sun Dec 20 or Sat Dec 26 – Sun Dec 27?'],
  ['one more RN Friday nights', 'Give the total per shift, like "Friday nights need 2 RNs".'],
  ['add a CNA', 'Give the total per shift, like "Friday nights need 2 RNs".'],
  ['Fridays need 2 RNs', 'Which shift is that for: day, evening or night?'],
  ['Put Kevin on Thursday', 'Which shift should Kevin work: day, evening or night?'],
  [
    'purple monkey dishwasher',
    'I didn\'t catch that. Try "Fill all open shifts", "Maria called out sick Saturday" or "Weekends need 3 CNAs on day shift".',
  ],
];

test('it asks instead of guessing', () => {
  for (const [message, text] of asks)
    assert.deepEqual(interpret(message, ctx), { kind: 'reply', text }, message);
});
