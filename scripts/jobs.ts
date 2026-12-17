/**
 * Whole jobs a manager does in a few messages, in their own words, for the
 * real-model eval. Each step is a typed message and what it must come to on the
 * seeded Willow House week: a preview with exactly these rows (applied unless
 * `leave`), or no change and a reply with these words. Rows read as in
 * `test/table.ts`; `oneOf` takes any of several honest readings.
 */

export type Expect =
  | { write: string[] }
  | { oneOf: string[][] }
  /** No change, and the reply contains every one of these. */
  | { reply: string[] };

export interface Step {
  say: string;
  expect: Expect;
  /** Leave the preview waiting instead of applying it: the next message corrects it. */
  leave?: true;
}

export interface Job {
  name: string;
  steps: Step[];
}

const MARIA_OFF_SAT = '-maria-garcia 2026-12-19 day CNA memory_care';

export const JOBS: Job[] = [
  {
    name: 'The hard Saturday, told the way it happens',
    steps: [
      {
        say: "Maria's daughter has a recital Saturday so she's taking the day off",
        expect: {
          oneOf: [
            ['away maria-garcia 2026-12-19 2026-12-19 pto', MARIA_OFF_SAT],
            ['away maria-garcia 2026-12-19 2026-12-19 personal', MARIA_OFF_SAT],
          ],
        },
      },
      { say: 'ok so who could I get for her shift', expect: { reply: ['Sat Dec 19 day CNA'] } },
      {
        say: "Ben says he'll take it",
        expect: {
          write: [
            'offer ben-hall 2026-12-19 day CNA none->agreed',
            '+ben-hall 2026-12-19 day CNA memory_care',
          ],
        },
      },
    ],
  },
  {
    name: 'A correction before Apply',
    steps: [
      {
        say: "Kevin's sick, he won't make it in Thursday night",
        expect: {
          oneOf: [
            [
              'away kevin-tran 2026-12-17 2026-12-17 sick night',
              '-kevin-tran 2026-12-17 night CNA',
              '+* 2026-12-17 night CNA',
            ],
            [
              'away kevin-tran 2026-12-17 2026-12-17 sick',
              '-kevin-tran 2026-12-17 night CNA',
              '+* 2026-12-17 night CNA',
            ],
          ],
        },
        leave: true,
      },
      {
        say: 'sorry, I meant Friday night, not Thursday',
        expect: {
          oneOf: [
            [
              'away kevin-tran 2026-12-18 2026-12-18 sick night',
              '-kevin-tran 2026-12-18 night CNA',
              '+* 2026-12-18 night CNA',
            ],
            [
              'away kevin-tran 2026-12-18 2026-12-18 sick',
              '-kevin-tran 2026-12-18 night CNA',
              '+* 2026-12-18 night CNA',
            ],
          ],
        },
      },
    ],
  },
  {
    name: 'A no, then a changed mind',
    steps: [
      { say: 'see if Jordan would pick up the open Thursday day shift', expect: { reply: ['Jordan Park'] } },
      { say: 'ok I texted him', expect: { write: ['offer jordan-park 2026-12-17 day CNA none->asked'] } },
      {
        say: "Jordan said he'd rather not",
        expect: { write: ['offer jordan-park 2026-12-17 day CNA asked->declined'] },
      },
      {
        say: "Jordan called back, he'll do it after all",
        expect: {
          write: ['offer jordan-park 2026-12-17 day CNA declined->agreed', '+jordan-park 2026-12-17 day CNA'],
        },
      },
    ],
  },
  {
    name: 'A name two people could have',
    steps: [
      { say: 'Hanna needs Friday off', expect: { reply: ['Hannah', '?'] } },
      { say: 'the CNA one', expect: { write: ['away hannah-schmidt 2026-12-18 2026-12-18 pto'] } },
    ],
  },
  {
    name: 'A question that sounds like a command',
    steps: [
      { say: 'Would Lily be able to do the open Thursday day shift?', expect: { reply: ['Lily'] } },
      { say: 'great, put her on it', expect: { write: ['+lily-chen 2026-12-17 day CNA'] } },
    ],
  },
  {
    name: 'A one-off need, then filling it',
    steps: [
      {
        say: "We've got a new admission in memory care, so this Saturday I want a third aide on days",
        expect: { write: ['override 2026-12-19 day CNA weekly->3(1 memory_care)'] },
      },
      { say: 'and fill it', expect: { write: ['+* 2026-12-19 day CNA'] } },
    ],
  },
  {
    name: 'A standing rule, then checking it',
    steps: [
      {
        say: 'Going forward we need two RNs on weekend nights',
        expect: { write: ['rule sat night RN 1->2', 'rule sun night RN 1->2'] },
      },
      { say: "who's on Saturday night now?", expect: { reply: ['Owen', 'Ava'] } },
    ],
  },
];
