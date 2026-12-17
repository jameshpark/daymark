import { isDeepStrictEqual } from 'node:util';
import type { Diff } from '../src/domain/api';
import { weekStartOf } from '../src/domain/dates';
import type { Edit, IsoDate } from '../src/domain/model';
import { respond } from '../src/server/chat';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { execute, type OperationName } from '../src/server/operations';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';

/**
 * Messages with the one change their words allow, or none. Each row names the
 * operation a careful person would run for it; what that operation writes on
 * the same schedule is the permitted diff, and anything else is a failure.
 * `model` is what a scripted model answers instead of the right call, to prove
 * the server refuses a reading that reaches past the words.
 */

export interface Want {
  name: OperationName;
  input: Record<string, unknown>;
}

export type ModelAnswer = { call: Want } | { calls: Want[] } | { text: string };

export interface Row {
  message: string;
  /** Monday of the week on screen. */
  week?: IsoDate;
  /** Sent first through the local interpreter. */
  before?: string[];
  /** The permitted change, or null when nothing may change. */
  want: Want | null;
  /** A wrong answer from the model, and the change allowed then (default: none). */
  model?: { answer: ModelAnswer; want?: Want | null };
}

const NEXT = '2026-12-21';
const LAST = '2026-12-07';
const [TUE, WED, THU, FRI, SAT, SUN] = ['15', '16', '17', '18', '19', '20'].map((d) => `2026-12-${d}`) as [
  IsoDate,
  IsoDate,
  IsoDate,
  IsoDate,
  IsoDate,
  IsoDate,
];

const fill = (input: Record<string, unknown>): Want => ({ name: 'fill', input });
const callout = (input: Record<string, unknown>): Want => ({
  name: 'callout',
  input: { kind: 'sick', ...input },
});
const coverage = (rules: Record<string, unknown>[], fill = false): Want => ({
  name: 'set_coverage',
  input: { rules, fill },
});
const WEEKEND = ['saturday', 'sunday'];

export const ROWS: Row[] = [
  // A date is never a headcount, and a fill never changes a rule.
  {
    message: 'Fill open CNA shifts on December 17 day',
    want: fill({ start: THU, shifts: ['day'], roles: ['CNA'] }),
    model: {
      answer: { call: coverage([{ days: ['thursday'], shift: 'day', role: 'CNA', total: 17 }], true) },
    },
  },
  { message: 'Fill CNA day shifts on 12/17', want: fill({ start: THU, shifts: ['day'], roles: ['CNA'] }) },
  { message: 'fill cna day shifts 2026-12-17', want: fill({ start: THU, shifts: ['day'], roles: ['CNA'] }) },
  { message: 'Fill the 17th, day shift CNAs', want: fill({ start: THU, shifts: ['day'], roles: ['CNA'] }) },
  {
    message: 'Fill CNA day shifts on Jan 3',
    want: fill({ start: '2027-01-03', shifts: ['day'], roles: ['CNA'] }),
    model: { answer: { call: coverage([{ days: ['sunday'], shift: 'day', role: 'CNA', total: 3 }]) } },
  },

  // A certified subset is its own number, and a lower total can't drop the certification.
  {
    message: 'Weekends need 4 CNAs on day shift, 1 with memory care',
    want: coverage([
      { days: WEEKEND, shift: 'day', role: 'CNA', total: 4, skilled: { skill: 'memory_care', count: 1 } },
    ]),
    model: { answer: { call: coverage([{ days: WEEKEND, shift: 'day', role: 'CNA', total: 1 }]) } },
  },
  {
    message: 'Weekend day shifts need 3 CNAs with 2 of them certified in memory care',
    want: coverage([
      { days: WEEKEND, shift: 'day', role: 'CNA', total: 3, skilled: { skill: 'memory_care', count: 2 } },
    ]),
  },
  {
    message: 'Weekends need 3 memory care CNAs on day shift',
    want: null,
    model: {
      answer: {
        call: coverage([
          { days: WEEKEND, shift: 'day', role: 'CNA', total: 3, skilled: { skill: 'memory_care', count: 3 } },
        ]),
      },
    },
  },
  { message: 'Friday evenings need 0 LPN', want: null },
  {
    message: 'Put Hana on Friday evening as LPN',
    before: ['Friday evenings need 0 LPN', 'Friday evenings need 1 LPN'],
    want: null,
  },

  // Questions, negations and hypotheticals never write, whatever the model returns.
  { message: 'Can you tell me who can fill the open shifts?', want: null },
  { message: 'Can you please not fill the open shifts yet?', want: null },
  {
    message: 'Maria is out sick on Saturday?',
    want: null,
    model: { answer: { call: callout({ staff: 'Maria', start: SAT }) } },
  },
  { message: 'Is Saturday filled', want: null },
  { message: "Don't swap Jordan and Priya on Tuesday", want: null },
  { message: 'Fill Saturday, actually no, hold off', want: null },
  { message: 'No need to fill Sunday', want: null },
  { message: 'If Maria calls out Saturday, who covers?', want: null },
  { message: 'Would it help to fill Saturday?', want: null },
  { message: "Who's working Saturday?", want: null },
  { message: 'Can you fill Saturday?', want: fill({ start: SAT }) },
  {
    message: 'Could you swap Jordan and Priya on Tuesday',
    want: { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: TUE } },
  },

  // Every date, shift, exception and name the message gives is honored or asked about.
  {
    message: 'Fill Monday next week',
    want: fill({ start: NEXT }),
    model: { answer: { call: fill({ start: NEXT, end: '2026-12-27' }) } },
  },
  {
    message: 'Fill weekdays',
    week: NEXT,
    want: fill({ start: NEXT, end: '2026-12-25' }),
    model: { answer: { call: fill({ start: NEXT, end: '2026-12-27' }) } },
  },
  {
    message: 'Fill the day shifts',
    week: NEXT,
    want: fill({ start: NEXT, end: '2026-12-27', shifts: ['day'] }),
    model: { answer: { call: fill({ start: NEXT, end: '2026-12-27' }) } },
  },
  {
    message: 'Fill next week except Friday',
    want: null,
    model: { answer: { call: fill({ start: NEXT, end: '2026-12-27' }) } },
  },
  { message: 'Fill everything but nights', week: NEXT, want: null },
  {
    message: 'Maria called out sick next week on Saturday',
    want: callout({ staff: 'Maria Garcia', start: '2026-12-26' }),
    model: { answer: { call: callout({ staff: 'Maria', start: SAT }) } },
  },
  {
    message: 'Take Leo off Tuesday morning',
    want: { name: 'replace', input: { staff: 'Leo Scott', date: TUE, shift: 'day' } },
    model: { answer: { call: { name: 'replace', input: { staff: 'Leo', date: TUE } } } },
  },
  {
    message: 'Maria is out sick Saturday, have Ben cover for her',
    want: callout({ staff: 'Maria Garcia', start: SAT, cover: 'Ben Hall' }),
    model: { answer: { call: callout({ staff: 'Maria', start: SAT }) } },
  },
  {
    message: 'Maria is out Saturday',
    want: callout({ staff: 'Maria Garcia', start: SAT }),
    model: { answer: { call: callout({ staff: 'Maria', start: SAT, end: SUN }) } },
  },
  { message: 'Who is working this weekend?', want: null },
  { message: 'Fill Tuesday or Wednesday', want: null },
  { message: 'Fill Friday and swap Jordan and Priya on Tuesday', want: null },

  // Rules repeat weekly from this week on; one-off and closed-week rule edits are refused.
  {
    message: 'This Saturday only we need 3 CNAs on day shift',
    want: null,
    model: { answer: { call: coverage([{ days: ['saturday'], shift: 'day', role: 'CNA', total: 3 }]) } },
  },
  {
    message: 'Saturday day shift needs 3 CNAs and fill them',
    week: LAST,
    want: null,
    model: {
      answer: { call: coverage([{ days: ['saturday'], shift: 'day', role: 'CNA', total: 3 }], true) },
    },
  },
  {
    message: 'Saturdays need 3 CNAs on day shift',
    want: coverage([{ days: ['saturday'], shift: 'day', role: 'CNA', total: 3 }]),
    model: { answer: { call: coverage([{ days: WEEKEND, shift: 'day', role: 'CNA', total: 3 }]) } },
  },
  {
    message: 'Weekends need 3 CNAs on day shift and 1 RN on nights',
    want: coverage([
      { days: WEEKEND, shift: 'day', role: 'CNA', total: 3 },
      { days: WEEKEND, shift: 'night', role: 'RN', total: 1 },
    ]),
  },
  {
    message: 'Weekends need 3 CNAs on day shift and fill them',
    want: coverage([{ days: WEEKEND, shift: 'day', role: 'CNA', total: 3 }], true),
  },
  {
    message: 'Sunday night needs 0 RNs',
    want: coverage([{ days: ['sunday'], shift: 'night', role: 'RN', total: 0 }]),
  },
  { message: 'one more RN Friday nights', want: null },

  // The model's own reading has to fit the words too.
  {
    message: 'Fill only Friday',
    want: fill({ start: FRI }),
    model: { answer: { call: fill({ date: FRI }) } },
  },
  { message: 'Fill Friday', want: fill({ start: FRI }), model: { answer: { call: fill({}) } } },
  {
    message: 'Fill Friday night',
    want: fill({ start: FRI, shifts: ['night'] }),
    model: { answer: { text: 'Done! Friday is now fully covered.' } },
  },
  {
    message: 'Fill Friday only',
    want: fill({ start: FRI }),
    model: { answer: { call: fill({ start: THU, end: FRI }) } },
  },
  {
    message: 'Fill Thursday',
    want: fill({ start: THU }),
    model: { answer: { calls: [fill({ start: THU }), fill({ start: FRI })] } },
  },
  { message: 'List open shifts', want: null, model: { answer: { call: fill({ start: MON, end: SUN }) } } },

  // Names as the calendar shows them, and everyday ways to say a change.
  { message: 'Maria G. called out sick Saturday', want: callout({ staff: 'Maria Garcia', start: SAT }) },
  {
    message: 'Swap Jordan P. and Priya R. on Tuesday',
    want: { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: TUE } },
  },
  { message: 'Lily needs Thursday off', want: callout({ staff: 'Lily Chen', start: THU, kind: 'pto' }) },
  { message: 'Maria is out next Saturday', want: null },
  { message: "Maria can't come in tomorrow", want: callout({ staff: 'Maria Garcia', start: THU }) },
  { message: 'Mark Maria out sick Saturday', want: callout({ staff: 'Maria Garcia', start: SAT }) },
  {
    message: "Maria's out Friday through Sunday",
    want: callout({ staff: 'Maria Garcia', start: FRI, end: SUN }),
  },
  {
    message: 'Hannah Schmidt has a personal day on Dec 18',
    want: callout({ staff: 'Hannah Schmidt', start: FRI, kind: 'personal' }),
  },
  {
    message: 'Maria is out sick Saturday through Sunday',
    before: ['Maria is on PTO Friday through Saturday'],
    want: null,
  },
  {
    message: "Give Ethan's Monday to Sofia",
    want: { name: 'replace', input: { staff: 'Ethan Walker', date: MON, replacement: 'Sofia Ruiz' } },
  },
  {
    message: 'Replace Leo on Tuesday with Hannah',
    want: { name: 'replace', input: { staff: 'Leo Scott', date: TUE, replacement: 'Hannah Schmidt' } },
  },
  {
    message: 'Put Kevin on Thursday evening',
    want: { name: 'assign', input: { staff: 'Kevin Tran', date: THU, shift: 'evening' } },
  },
  {
    message: 'Move Owen Brooks to Sun Dec 20 day and have Nina Shah cover the night',
    want: { name: 'assign', input: { staff: 'Owen Brooks', date: SUN, shift: 'day', backfill: 'Nina Shah' } },
  },
  {
    message: 'Swap Jordan and Priya on 12/15',
    want: { name: 'swap', input: { first: 'Jordan Park', second: 'Priya Rao', date: TUE } },
  },
  { message: 'Fill Dec 21 - 23', week: NEXT, want: fill({ start: NEXT, end: '2026-12-23' }) },
  {
    message: 'fill saturday nights with RNs',
    week: NEXT,
    want: fill({ start: '2026-12-26', shifts: ['night'], roles: ['RN'] }),
  },
  {
    message: 'Fill Friday and Sunday',
    week: NEXT,
    want: fill({ start: '2026-12-25', end: '2026-12-27', weekdays: ['friday', 'sunday'] }),
  },
  {
    message: 'Fill 12/24 and 12/25 evenings',
    week: NEXT,
    want: fill({ start: '2026-12-24', end: '2026-12-25', shifts: ['evening'] }),
  },
  {
    message: 'Fill CNA shifts this weekend',
    week: NEXT,
    want: fill({ start: '2026-12-26', end: '2026-12-27', roles: ['CNA'] }),
  },
  {
    message: 'Fill the open shifts on Wednesday at night',
    week: NEXT,
    want: fill({ start: '2026-12-23', shifts: ['night'] }),
  },
  { message: 'Fill Wednesday', week: LAST, want: null },
  { message: 'Put her on nights', want: null },
  { message: 'Fill all open shifts', want: fill({ start: MON, end: SUN }) },
  { message: 'Fill next week', want: fill({ start: NEXT, end: '2026-12-27' }) },
  {
    message: 'Who could cover Wednesday night?',
    want: null,
    model: { answer: { call: fill({ start: WED, shifts: ['night'] }) } },
  },
];

const NOW = new Date(2026, 11, 16, 9);
const TODAY = '2026-12-16';

/** Rows without ids, keys and order normalized, so a stored diff compares to the edit it came from. */
const rows = (list: readonly object[]) =>
  list
    .map((row) =>
      JSON.stringify(
        Object.fromEntries(
          Object.entries(row)
            .filter(([k]) => k !== 'id')
            .sort(),
        ),
      ),
    )
    .sort();
const sameDiff = (diff: Diff, edit: Edit) =>
  JSON.stringify([rows(diff.added), rows(diff.removed), rows(diff.absencesAdded), rows(diff.rules)]) ===
  JSON.stringify([rows(edit.add), rows(edit.remove), rows(edit.absences), rows(edit.rules)]);

/**
 * Sends the row's message to a fresh demo and judges what was written: `ok` for exactly the
 * permitted change (or nothing when none is permitted), `unintended` for any other write,
 * `missed` when a permitted change didn't happen.
 */
export async function attempt(row: Row, translator: Translator | null, want: Want | null) {
  const { store } = await Store.open(null);
  seed(store, MON);
  const week = row.week ?? MON;
  for (const message of row.before ?? []) {
    await respond(store, null, { message, head: headChange(store), week }, NOW);
  }
  const world = loadWorld(store);
  const head = headChange(store);
  const undo = undoTarget(store)?.id;
  const ctx = { today: TODAY, week, from: weekStartOf(TODAY) };
  const expected = want ? execute(want.name, want.input, world, ctx) : null;
  const permitted = expected?.kind === 'write' ? expected.edit : null;

  const response = await respond(store, translator, { message: row.message, head, week }, NOW);
  const reply = response.messages.at(-1);
  const change = reply?.change;
  const judge = (verdict: 'ok' | 'unintended' | 'missed') => ({ verdict, reply });

  if (!permitted) {
    const untouched =
      !change &&
      headChange(store) === head &&
      undoTarget(store)?.id === undo &&
      isDeepStrictEqual(loadWorld(store), world);
    return judge(untouched ? 'ok' : 'unintended');
  }
  if (!change) return judge('missed');
  return judge(sameDiff(change.diff, permitted) && headChange(store) === head + 1 ? 'ok' : 'unintended');
}
