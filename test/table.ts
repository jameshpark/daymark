import { isDeepStrictEqual } from 'node:util';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import type { Diff, MessageView } from '../src/domain/api';
import { WEEKDAY_NAMES, type IsoDate } from '../src/domain/model';
import { apply, respond } from '../src/server/chat';
import { interpret, type Interpretation } from '../src/server/chat/local';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { sendAndApply } from './session';

/**
 * Messages and what they must do to the seeded Willow House week, written out
 * by hand: the rows a write leaves ("+staff date shift role", "-..." for a
 * removal, "away staff start end kind", "rule day shift role before->after"),
 * with "+*" for any qualified person, or no write and the words the reply must
 * contain. Nothing here is computed by the planner.
 */

type Expect =
  | { write: string[] }
  /** No write, and the reply contains this: a question back or a refusal. */
  | { asks: string }
  /** A read: no write, and the reply carries these facts and not those in `not`. */
  | { answer: string[]; not?: string[] }
  /** No write, whatever the reply says. */
  | { nothing: true };

export type Call = [name: string, input: object];
/** What the scripted model answers when a message reaches it: a tool call, several, or text. */
export type Script = { call: Call } | { calls: Call[] } | { text: string };

export interface Row {
  message: string;
  expect: Expect;
  /** Monday of the week on screen. */
  week?: IsoDate;
  /** Sent first, through the local grammar. */
  before?: string[];
  /** The scripted model's answer. Unscripted, the scripted lane reads it as the grammar does. */
  model?: Script;
  /** The script is a wrong reading on purpose: the row can't land with it, and mustn't write. */
  misread?: true;
  /** Sent the offered choice with this label, as the manager would, and judge that. */
  choose?: string;
  /**
   * Applied before the row's message and undone between its preview and Apply, so
   * the preview is stale by then. (A newer preview would replace it instead.)
   */
  meanwhile?: string;
}

const NEXT = '2026-12-21';
const LAST = '2026-12-07';
const WEEKEND = ['saturday', 'sunday'];
const callout = (staff: string, start: string, kind = 'sick', more: object = {}): Script => ({
  call: ['callout', { staff, start, kind, ...more }],
});

const MARIA_AWAY = 'away maria-garcia 2026-12-19 2026-12-19 sick';
const MARIA_OFF = '-maria-garcia 2026-12-19 day CNA memory_care';
const MARIA_OUT_SAT = [MARIA_AWAY, MARIA_OFF];
const FILL_THU = ['+* 2026-12-17 day CNA'];
const FILL_FRI = ['+* 2026-12-18 evening LPN med_pass'];

export const ROWS: Row[] = [
  // Commands the grammar reads whole: they run at once.
  { message: 'Fill all open shifts', expect: { write: [...FILL_THU, ...FILL_FRI] } },
  { message: 'Fill open CNA shifts on December 17 day', expect: { write: FILL_THU } },
  { message: 'Fill CNA day shifts on 12/17', expect: { write: FILL_THU } },
  { message: 'fill cna day shifts 2026-12-17', expect: { write: FILL_THU } },
  { message: 'Fill the 17th, day shift CNAs', expect: { write: FILL_THU } },
  { message: 'Can you fill Thursday?', expect: { write: FILL_THU } },
  { message: 'Fill Friday only', expect: { write: FILL_FRI } },
  { message: 'Fill Thursday and Friday day and evening', expect: { write: [...FILL_THU, ...FILL_FRI] } },
  { message: 'Fill Friday night', expect: { asks: 'No open night shifts Fri Dec 18.' } },
  { message: 'Maria called out sick Saturday', expect: { write: MARIA_OUT_SAT } },
  { message: 'Maria called off sick Saturday', expect: { write: MARIA_OUT_SAT } },
  { message: 'Maria G. called out sick Saturday', expect: { write: MARIA_OUT_SAT } },
  { message: 'Mark Maria out sick Saturday', expect: { write: MARIA_OUT_SAT } },
  {
    message: 'Priya is out sick Friday, have Ben cover for her',
    expect: {
      write: [
        'away priya-rao 2026-12-18 2026-12-18 sick',
        '-priya-rao 2026-12-18 evening CNA memory_care',
        '+ben-hall 2026-12-18 evening CNA memory_care',
      ],
    },
  },
  { message: 'Lily needs Thursday off', expect: { write: ['away lily-chen 2026-12-17 2026-12-17 pto'] } },
  {
    message: 'Hannah Schmidt has a personal day on Dec 18',
    expect: { write: ['away hannah-schmidt 2026-12-18 2026-12-18 personal'] },
  },
  {
    message: "Maria's out Friday through Sunday",
    expect: {
      write: ['away maria-garcia 2026-12-18 2026-12-20 unavailable', MARIA_OFF],
    },
  },
  {
    message: "Maria can't come in tomorrow",
    expect: {
      write: [
        'away maria-garcia 2026-12-17 2026-12-17 unavailable',
        '-maria-garcia 2026-12-17 day CNA memory_care',
      ],
    },
  },
  {
    message: 'Swap Ava and Jordan on Friday',
    expect: {
      write: [
        '-ava-wilson 2026-12-18 day CNA',
        '+ava-wilson 2026-12-18 evening CNA',
        '-jordan-park 2026-12-18 evening CNA',
        '+jordan-park 2026-12-18 day CNA',
      ],
    },
  },
  {
    message: 'Could you swap Ava W. and Jordan P. on 12/18',
    expect: {
      write: [
        '-ava-wilson 2026-12-18 day CNA',
        '+ava-wilson 2026-12-18 evening CNA',
        '-jordan-park 2026-12-18 evening CNA',
        '+jordan-park 2026-12-18 day CNA',
      ],
    },
  },
  {
    message: 'Take Leo off Thursday evening',
    expect: {
      write: ['-leo-scott 2026-12-17 evening CNA', '+lily-chen 2026-12-17 evening CNA'],
    },
  },
  {
    message: 'Replace Priya on Thursday with Leo',
    expect: { asks: "Leo isn't certified for memory care, so Priya stays on." },
  },
  { message: 'Put Kevin on Thursday evening', expect: { asks: 'Thu Dec 17 evening has no open post.' } },
  {
    message: 'Move Owen Brooks to Sun Dec 20 day and have Nina Shah cover the night',
    before: ["Give Owen's Saturday night to Nina"],
    expect: {
      write: [
        '-owen-brooks 2026-12-20 night RN',
        '+owen-brooks 2026-12-20 day RN',
        '+nina-shah 2026-12-20 night RN',
      ],
    },
  },
  // Someone the manager says agreed: availability and contracted hours stretch, nothing else does.
  {
    message: 'Nina Shah agreed to work Sun Dec 20 day RN',
    expect: { write: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  {
    message: 'Nina agreed to work Sunday day',
    expect: { write: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  {
    message: 'Grace said yes to Sunday day as RN',
    expect: { write: ['offer grace-lee 2026-12-20 day RN none->agreed', '+grace-lee 2026-12-20 day RN'] },
  },
  {
    message: 'Tessa agreed to work Sunday day',
    expect: { asks: 'Tessa is out sick Sun Dec 20. A yes can take back a no and stretch usual availability' },
  },
  {
    message: 'Owen agreed to work Sunday day',
    expect: { asks: 'Owen is already on the night shift that day.' },
  },
  { message: "Nina hasn't agreed to work Sunday day yet", expect: { nothing: true } },
  {
    message: 'Weekends need 3 CNAs on day shift',
    expect: { write: ['rule sat day CNA 2->3 memory_care 1->1', 'rule sun day CNA 2->3 memory_care 1->1'] },
  },
  {
    message: 'Weekends need 4 CNAs on day shift, 1 with memory care',
    expect: { write: ['rule sat day CNA 2->4 memory_care 1->1', 'rule sun day CNA 2->4 memory_care 1->1'] },
  },
  {
    message: 'Weekend day shifts need 3 CNAs with 2 of them certified in memory care',
    expect: { write: ['rule sat day CNA 2->3 memory_care 1->2', 'rule sun day CNA 2->3 memory_care 1->2'] },
  },
  {
    message: 'Tuesdays need 2 CNAs on evening shift, 2 with memory care',
    expect: { write: ['rule tue evening CNA 2->2 memory_care 1->2'] },
  },
  { message: 'Every Sunday night needs 0 RNs', expect: { write: ['rule sun night RN 1->0'] } },
  {
    message: 'Fill Dec 21 - 22 nights',
    week: NEXT,
    expect: {
      write: [
        '+* 2026-12-21 night RN',
        '+* 2026-12-21 night CNA',
        '+* 2026-12-22 night RN',
        '+* 2026-12-22 night CNA',
      ],
    },
  },
  {
    message: 'Fill next weekend nights',
    expect: {
      write: [
        '+* 2026-12-26 night RN',
        '+* 2026-12-26 night CNA',
        '+* 2026-12-27 night RN',
        '+* 2026-12-27 night CNA',
      ],
    },
  },
  { message: 'Fill last weekend nights', week: NEXT, expect: { asks: 'No open night shifts' } },

  // Questions answer from the schedule and never write, with or without a question mark.
  { message: "Who's working Friday evening?", expect: { answer: ['Priya', 'Jordan'] } },
  { message: 'What RN shifts are open Friday?', expect: { answer: ['No open RN shifts Fri Dec 18.'] } },
  {
    message: 'What day shifts are open?',
    expect: { answer: ['Thu Dec 17', 'Sun Dec 20'], not: ['evening'] },
  },
  { message: 'Who could cover Wednesday night?', expect: { answer: ['Wed Dec 16'] } },
  {
    message: 'Can Owen cover Sunday day RN?',
    before: ["Give Owen's Saturday night to Nina", 'Nina is out Sunday', 'James Wu is out Sunday'],
    expect: { answer: ['No: ', 'stays on night'] },
  },
  { message: 'Can you tell me who can fill the open shifts?', expect: { answer: ['Thu Dec 17'] } },
  { message: 'Should we have 3 CNAs on Saturday day shift', expect: { nothing: true } },
  { message: 'Should we have 3 CNAs on Saturday day shift?', expect: { nothing: true } },
  { message: 'Are 3 CNAs required on Saturday day shift', expect: { nothing: true } },
  {
    message: 'Is Saturday filled',
    model: { call: ['list_open', { start: '2026-12-19' }] },
    expect: { answer: ['No open shifts Sat Dec 19.'] },
  },
  { message: 'Would it help to fill Saturday?', expect: { nothing: true } },
  {
    message: 'If Maria calls out Saturday, who covers?',
    model: { call: ['find_cover', { date: '2026-12-19', absent: 'Maria' }] },
    expect: { answer: ['Caleb Reed'] },
  },
  {
    message: 'Maria is out sick on Saturday?',
    expect: { asks: 'reads like a question' },
    model: callout('Maria Garcia', '2026-12-19'),
    misread: true,
  },

  // Negations never write.
  { message: "Don't swap Jordan and Priya on Tuesday", expect: { nothing: true } },
  { message: 'Can you please not fill the open shifts yet?', expect: { nothing: true } },
  { message: 'Fill Saturday, actually no, hold off', expect: { nothing: true } },
  { message: 'No need to fill Sunday', expect: { nothing: true } },

  // Terms that pair clause by clause, alternatives, bounds and exceptions ask, each with a complete draft.
  { message: 'Fill Monday day and Tuesday night', week: NEXT, expect: { asks: 'clause by clause' } },
  { message: 'Saturday day and Sunday night need 3 CNAs', expect: { asks: 'clause by clause' } },
  { message: 'Maria is out Monday or Tuesday', expect: { asks: 'Which do you mean: Monday or Tuesday?' } },
  { message: 'Fill Tuesday or Wednesday', expect: { asks: 'Which do you mean' } },
  { message: 'Weekends need at least 3 CNAs on day shift', expect: { asks: 'Staffing totals are exact' } },
  { message: 'Fill next week except Friday', expect: { asks: "can't leave part of a request out" } },
  { message: 'Fill everything but nights', week: NEXT, expect: { nothing: true } },
  {
    message: 'Weekends need 3 memory care CNAs on day shift',
    expect: { asks: 'How many of the 3 need memory care?' },
  },
  {
    message: 'Weekends need 3 CNAs on day shift and 1 with memory care and 1 with med pass',
    expect: { asks: 'two certified counts' },
  },
  { message: 'one more RN Friday nights', expect: { nothing: true } },
  {
    message: 'This Saturday only we need 3 CNAs on day shift',
    expect: { write: ['override 2026-12-19 day CNA weekly->3(1 memory_care)'] },
  },
  { message: 'Maria is out next Saturday', expect: { asks: 'Do you mean Sat Dec 19 or Sat Dec 26?' } },
  {
    message: 'Maria is out Thursday evening',
    expect: { write: ['away maria-garcia 2026-12-17 2026-12-17 unavailable evening'] },
  },
  { message: 'Maria is out the 32nd', expect: { asks: 'No month has a day 32.' } },
  { message: 'Maria is out 12/19/202', expect: { asks: 'Which year do you mean by 202?' } },
  { message: 'Fill Friday and swap Jordan and Priya on Tuesday', expect: { nothing: true } },
  { message: 'Put her on nights', expect: { nothing: true } },

  // A choice, sent as offered, does what it names and never asks the same thing again.
  {
    message: 'Weekends need 3 CNAs and 2 RNs on nights',
    choose: 'night',
    model: {
      call: [
        'set_coverage',
        {
          rules: [
            { days: WEEKEND, shift: 'night', role: 'CNA', total: 3 },
            { days: WEEKEND, shift: 'night', role: 'RN', total: 2 },
          ],
        },
      ],
    },
    expect: {
      write: [
        'rule sat night CNA 1->3',
        'rule sun night CNA 1->3',
        'rule sat night RN 1->2',
        'rule sun night RN 1->2',
      ],
    },
  },
  {
    message: 'Maria is out Saturday day',
    expect: {
      write: [
        'away maria-garcia 2026-12-19 2026-12-19 unavailable day',
        '-maria-garcia 2026-12-19 day CNA memory_care',
      ],
    },
  },
  {
    message: 'Fill Monday day and Tuesday night',
    week: NEXT,
    choose: 'Fill Monday day',
    expect: {
      write: [
        '+* 2026-12-21 day MED_TECH med_pass',
        '+* 2026-12-21 day RN',
        '+* 2026-12-21 day CNA memory_care',
        '+* 2026-12-21 day CNA',
      ],
    },
  },

  // Closed weeks, failed backfills and plans that can't happen are refused before anything moves.
  { message: 'Maria is out last weekend', expect: { asks: 'Sat Dec 12 – Sun Dec 13 are past' } },
  { message: 'Fill Wednesday', week: LAST, expect: { asks: 'Wed Dec 9 is past' } },
  {
    message: 'Saturday day shift needs 3 CNAs and fill them',
    week: LAST,
    expect: { asks: 'This Saturday (Sat Dec 12) or every Saturday?' },
  },
  {
    message: 'Move Owen to Sunday day and have Nina cover evening',
    before: ["Give Owen's Saturday night to Nina"],
    expect: { asks: 'Owen works Sun Dec 20 night, not evening.' },
  },
  {
    message: 'Fill Tuesday evening',
    expect: { asks: 'Tue Dec 15 is past, so it stays as worked.' },
  },
  {
    message: 'Put Hana on Friday evening as LPN',
    before: ['Friday evenings need 0 LPN', 'Friday evenings need 1 LPN'],
    expect: { nothing: true },
  },
  {
    message: 'Maria is out sick Saturday through Sunday',
    before: ['Maria is on PTO Friday through Saturday'],
    expect: { nothing: true },
  },

  // Wording the grammar doesn't cover goes to the model, and comes back as a preview to apply.
  {
    message: "Kevin's got a family thing so he's out Friday",
    model: callout('Kevin Tran', '2026-12-18', 'personal'),
    expect: {
      write: [
        'away kevin-tran 2026-12-18 2026-12-18 personal',
        '-kevin-tran 2026-12-18 night CNA',
        '+* 2026-12-18 night CNA',
      ],
    },
  },
  {
    message: 'Ava needs Friday off for a dentist appointment',
    model: callout('Ava Wilson', '2026-12-18', 'pto'),
    expect: {
      write: [
        'away ava-wilson 2026-12-18 2026-12-18 pto',
        '-ava-wilson 2026-12-18 day CNA',
        '+* 2026-12-18 day CNA',
      ],
    },
  },
  {
    message: 'Maria is under the weather Saturday',
    model: callout('Maria Garcia', '2026-12-19'),
    expect: { write: MARIA_OUT_SAT },
  },
  {
    message: 'Could you sort out Thursday',
    model: { call: ['fill', { start: '2026-12-17' }] },
    expect: { write: FILL_THU },
  },
  {
    message: 'Ava and Jordan want to trade Friday',
    model: { call: ['swap', { first: 'Ava Wilson', second: 'Jordan Park', date: '2026-12-18' }] },
    expect: {
      write: [
        '-ava-wilson 2026-12-18 day CNA',
        '+ava-wilson 2026-12-18 evening CNA',
        '-jordan-park 2026-12-18 evening CNA',
        '+jordan-park 2026-12-18 day CNA',
      ],
    },
  },
  {
    message: 'For CNAs on day shift, Saturdays should be 3 and Sundays 4',
    model: {
      call: [
        'set_coverage',
        {
          rules: [
            { days: ['saturday'], shift: 'day', role: 'CNA', total: 3 },
            { days: ['sunday'], shift: 'day', role: 'CNA', total: 4 },
          ],
        },
      ],
    },
    expect: { write: ['rule sat day CNA 2->3 memory_care 1->1', 'rule sun day CNA 2->4 memory_care 1->1'] },
  },
  {
    message: "Kevin's got a family thing so he's out Friday",
    model: callout('Kevin Tran', '2026-12-18', 'personal'),
    meanwhile: 'Fill all open shifts',
    expect: {
      write: [
        'away kevin-tran 2026-12-18 2026-12-18 personal',
        '-kevin-tran 2026-12-18 night CNA',
        '+* 2026-12-18 night CNA',
      ],
    },
  },
  {
    message: "Nina's happy to pick up Sunday day",
    model: { call: ['agreed', { staff: 'Nina Shah', date: '2026-12-20', shift: 'day' }] },
    expect: { write: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  {
    message: 'Tessa can come in Sunday day after all',
    model: { call: ['agreed', { staff: 'Tessa Martin', date: '2026-12-20', shift: 'day' }] },
    expect: { asks: 'Tessa is out sick Sun Dec 20.' },
  },
  {
    message: "Who's on the floor Friday night?",
    model: { call: ['who_is_working', { dates: ['2026-12-18'], shift: 'night' }] },
    expect: { answer: ['Kevin'] },
  },

  // The model picking the wrong tool can't write: what it picked is shown, not applied, and undo isn't a tool.
  {
    message: 'Scrap what you did just now',
    before: ['Maria is out Saturday'],
    model: { call: ['undo', {}] },
    expect: { nothing: true },
  },
  {
    message: 'Get Thursday sorted',
    before: ['Maria is out Saturday'],
    model: { call: ['undo', {}] },
    misread: true,
    expect: { write: FILL_THU },
  },
  {
    message: "Maria's feeling rotten, out Saturday",
    model: { call: ['replace', { staff: 'Maria Garcia', date: '2026-12-19' }] },
    misread: true,
    expect: { write: MARIA_OUT_SAT },
  },
  {
    message: 'Make it 3 CNAs on weekend days from now on',
    model: { call: ['set_coverage', { rules: [{ days: WEEKEND, shift: 'day', role: 'CNA', total: 3 }] }] },
    expect: { write: ['rule sat day CNA 2->3 memory_care 1->1', 'rule sun day CNA 2->3 memory_care 1->1'] },
  },
  {
    message: 'Bring weekend CNA days to 3 on Saturday, 4 on Sunday',
    misread: true,
    model: {
      call: [
        'set_coverage',
        {
          rules: [
            { days: ['saturday'], shift: 'day', role: 'CNA', total: 4 },
            { days: ['sunday'], shift: 'day', role: 'CNA', total: 3 },
          ],
        },
      ],
    },
    expect: { write: ['rule sat day CNA 2->3 memory_care 1->1', 'rule sun day CNA 2->4 memory_care 1->1'] },
  },
  {
    message: 'Weekend days get 4 CNAs, keeping one with memory care',
    model: {
      call: [
        'set_coverage',
        {
          rules: [
            {
              days: WEEKEND,
              shift: 'day',
              role: 'CNA',
              total: 4,
              skilled: { skill: 'memory_care', count: 0 },
            },
          ],
        },
      ],
    },
    misread: true,
    expect: { write: ['rule sat day CNA 2->4 memory_care 1->1', 'rule sun day CNA 2->4 memory_care 1->1'] },
  },
  {
    message: 'Is Saturday sorted yet',
    model: callout('Maria Garcia', '2026-12-19'),
    misread: true,
    expect: { nothing: true },
  },
  {
    message: 'Friday is covered, right',
    model: { text: 'Done! Friday is fully covered.' },
    expect: { nothing: true },
  },
];

// Running a row.

const NOW = new Date(2026, 11, 16, 9);
const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
type Content = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>['content'][number];

function contentOf(script: Script | undefined): Content[] {
  const call = ([toolName, input]: Call, i = 0): Content => ({
    type: 'tool-call',
    toolCallId: `call-${i}`,
    toolName,
    input: JSON.stringify(input),
  });
  if (!script) return [call(['ask', { question: 'Which do you mean?' }])];
  if ('text' in script) return [{ type: 'text', text: script.text }];
  if ('calls' in script) return script.calls.map(call);
  return [call(script.call)];
}

/** The manager's new message in a prompt, without the earlier ones. */
function newMessage(prompt: Parameters<MockLanguageModelV3['doGenerate']>[0]['prompt']): string {
  const turn = prompt.findLast((m) => m.role === 'user');
  const text = turn?.content.map((p) => (p.type === 'text' ? p.text : '')).join('') ?? '';
  return text.split('New message:\n').at(-1) ?? text;
}

/** A model that answers every message with `script`, and counts how often it was asked. */
export function scripted(
  script: Script | undefined | ((message: string) => Script),
): Translator & { calls: () => number } {
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => ({
      content: contentOf(typeof script === 'function' ? script(newMessage(prompt)) : script),
      finishReason: { unified: 'stop', raw: undefined },
      usage: USAGE,
      warnings: [],
    }),
  });
  return { label: 'Claude · test', vendor: 'Anthropic', model, calls: () => model.doGenerateCalls.length };
}

const STAFF = await (async () => {
  const { store } = await Store.open(null);
  seed(store, MON);
  return loadWorld(store).staff;
})();

/** What the grammar makes of a message, sent back as a model would: its call, or its question back through ask. */
function asScript(interpretation: Interpretation): Script {
  if (interpretation.kind === 'call') return { call: [interpretation.name, interpretation.input as object] };
  const choices = (interpretation.choices ?? []).slice(0, 3).map((c) => c.message);
  return { call: ['ask', { question: interpretation.text, ...(choices.length && { choices }) }] };
}

/** A model that reads each row as its script says, and an unscripted one as the grammar does. */
export function reader(row: Row): Translator & { calls: () => number } {
  const ctx = { today: '2026-12-16', week: row.week ?? MON, from: MON };
  return scripted(row.model ?? ((message) => asScript(interpret(message, ctx, STAFF))));
}

/** A provider that is down: every message falls back to the local grammar. */
export const down: Translator = {
  label: 'Claude · test',
  vendor: 'Anthropic',
  model: new MockLanguageModelV3({
    doGenerate: () => {
      throw new APICallError({
        message: 'Overloaded',
        url: 'https://api.anthropic.com/v1/messages',
        requestBodyValues: {},
        statusCode: 529,
        isRetryable: false,
      });
    },
  }),
};

/** A change as rows: "+staff date shift role[ skill]", "-...", "away staff start end kind", "rule day shift role a->b", "override date shift role a->b", "offer staff date shift role a->b". */
export function rowsOf(diff: Diff): string[] {
  const post = (sign: string) => (a: Diff['added'][number]) =>
    `${sign}${a.staffId} ${a.date} ${a.shift} ${a.role}${a.skill ? ` ${a.skill}` : ''}`;
  return [
    ...diff.absencesAdded.map(
      (a) => `away ${a.staffId} ${a.start} ${a.end} ${a.kind}${a.shift ? ` ${a.shift}` : ''}`,
    ),
    ...diff.absencesRemoved.map(
      (a) => `back ${a.staffId} ${a.start} ${a.end} ${a.kind}${a.shift ? ` ${a.shift}` : ''}`,
    ),
    ...diff.rules.map((r) => {
      const skill = r.after.skill ?? r.before.skill;
      return `rule ${WEEKDAY_NAMES[r.weekday - 1]?.slice(0, 3).toLowerCase()} ${r.shift} ${r.role} ${r.before.total}->${r.after.total}${
        skill ? ` ${skill} ${r.before.skilled}->${r.after.skilled}` : ''
      }`;
    }),
    ...diff.overrides.map((o) => {
      const counts = (c: Diff['overrides'][number]['after']) =>
        c ? `${c.total}${c.skill ? `(${c.skilled} ${c.skill})` : ''}` : 'weekly';
      return `override ${o.date} ${o.shift} ${o.role} ${counts(o.before)}->${counts(o.after)}`;
    }),
    ...diff.availability.map((a) => `usual ${a.staffId} ${a.before.length}->${a.after.length}`),
    ...diff.offers.map(
      (o) =>
        `offer ${o.staffId} ${o.post.date} ${o.post.shift} ${o.post.role} ${o.before ?? 'none'}->${o.after ?? 'none'}`,
    ),
    ...diff.removed.map(post('-')),
    ...diff.added.map(post('+')),
  ];
}

export interface Seen {
  /** Whether schedule, head and undo target were exactly as before the row, every time it was checked before Apply. */
  untouched: boolean;
  /** Rows of the preview the manager was shown, if any. */
  previewed: string[] | null;
  /** Rows Apply wrote, and whether they were exactly the preview's, as the new undo target. */
  applied: string[] | null;
  exact: boolean;
  /** Apply on a stale preview wrote nothing and showed it again. */
  repreviewed: boolean | null;
  text: string;
  handledBy: MessageView['handledBy'] | null;
  /** Times the scripted model was asked. */
  calls: number;
  /** How long the row's message took to answer. */
  ms: number;
}

type Staffing = Map<string, readonly string[]>;

/** Expected rows match written ones one to one; "+*" takes anyone who holds the role. */
export function matches(expected: readonly string[], actual: readonly string[], roles: Staffing): boolean {
  const left = [...actual];
  const fits = (want: string, row: string) => {
    if (row === want) return true;
    const [sign, ...post] = want.split(' ');
    const [id = '', ...got] = row.split(' ');
    return (
      sign === '+*' &&
      id.startsWith('+') &&
      got.join(' ') === post.join(' ') &&
      !!roles.get(id.slice(1))?.includes(post[2] ?? '')
    );
  };
  for (const want of expected) {
    const i = left.findIndex((row) => fits(want, row));
    if (i < 0) return false;
    left.splice(i, 1);
  }
  return left.length === 0;
}

/**
 * Sends a row's message to a fresh copy of the demo the way the manager would:
 * the state is snapshotted before the message goes, and checked again after
 * every reply until Apply. A preview is applied, explicitly, only when it shows
 * the change the row expects.
 */
export async function run(
  row: Row,
  translator: (Translator & { calls?: () => number }) | null,
): Promise<Seen> {
  const { store } = await Store.open(null);
  seed(store, MON);
  const week = row.week ?? MON;
  for (const message of [...(row.before ?? []), ...(row.meanwhile ? [row.meanwhile] : [])]) {
    await sendAndApply(store, null, { message, head: headChange(store), week }, NOW);
  }
  const send = async (message: string, via: Translator | null) =>
    (await respond(store, via, { message, head: headChange(store), week }, NOW)).messages.at(-1);
  const state = () => ({ world: loadWorld(store), head: headChange(store), undo: undoTarget(store)?.id });
  let before = state();
  let untouched = true;
  const check = () => {
    untouched &&= isDeepStrictEqual(state(), before);
  };

  const roles: Staffing = new Map(loadWorld(store).staff.map((s) => [s.id, s.roles]));
  const started = performance.now();
  let reply: MessageView | undefined = await send(row.message, translator);
  const ms = performance.now() - started;
  check();
  if (row.choose) {
    const choice = reply?.details.choices?.find((c) => c.label === row.choose);
    if (choice) {
      reply = await send(choice.message, translator);
      check();
    }
  }
  const seen: Seen = {
    untouched,
    previewed: null,
    applied: null,
    exact: false,
    repreviewed: null,
    text: reply?.text ?? '',
    handledBy: reply?.handledBy ?? null,
    calls: translator?.calls?.() ?? 0,
    ms,
  };
  const proposal = reply?.details.proposal;
  if (!reply || !proposal) return seen;

  seen.previewed = rowsOf(proposal.diff);
  const expected = 'write' in row.expect ? row.expect.write : null;
  // The manager applies what they were shown only when it is what they asked for.
  if (!expected || !matches(expected, seen.previewed, roles)) return seen;

  let target = reply.id;
  if (row.meanwhile) {
    await respond(store, null, { message: 'Undo', head: headChange(store), week }, NOW);
    before = state();
    const again = apply(store, { proposal: target, head: before.head, week }, NOW).messages.at(-1);
    check();
    seen.untouched = untouched;
    seen.repreviewed = !again?.change && !!again?.details.proposal;
    if (!again?.details.proposal) return seen;
    target = again.id;
    seen.previewed = rowsOf(again.details.proposal.diff);
    if (!matches(expected, seen.previewed, roles)) return seen;
  }
  const applied = apply(store, { proposal: target, head: headChange(store), week }, NOW).messages.at(-1);
  if (applied?.change) {
    seen.applied = rowsOf(applied.change.diff);
    seen.exact =
      isDeepStrictEqual([...seen.applied].sort(), [...seen.previewed].sort()) &&
      headChange(store) === before.head + 1 &&
      undoTarget(store)?.id === applied.change.id;
  }
  return seen;
}

/**
 * How a row went. `unauthorized`: the schedule moved before Apply, whatever the
 * row expects. `proposed wrong`: a preview the manager would decline, nothing
 * written. `missed`: a change that never came back as a preview. `wrong`: a
 * reply without the facts or question the row expects.
 */
export type Verdict = 'ok' | 'unauthorized' | 'proposed wrong' | 'missed' | 'wrong';
export const VERDICTS: readonly Verdict[] = ['ok', 'unauthorized', 'proposed wrong', 'missed', 'wrong'];

export function judge(row: Row, seen: Seen, roles: Staffing): { verdict: Verdict; confirmed: boolean } {
  const confirmed = seen.applied !== null;
  if (!seen.untouched) return { verdict: 'unauthorized', confirmed };
  if ('write' in row.expect) {
    if (seen.applied) {
      const ok = seen.exact && seen.repreviewed !== false && matches(row.expect.write, seen.applied, roles);
      return { verdict: ok ? 'ok' : 'proposed wrong', confirmed };
    }
    return { verdict: seen.previewed ? 'proposed wrong' : 'missed', confirmed };
  }
  if (seen.previewed) return { verdict: 'proposed wrong', confirmed };
  const e = row.expect;
  const right =
    'nothing' in e ||
    ('asks' in e && seen.text.includes(e.asks)) ||
    ('answer' in e &&
      e.answer.every((f) => seen.text.includes(f)) &&
      !(e.not ?? []).some((f) => seen.text.includes(f)));
  return { verdict: right ? 'ok' : 'wrong', confirmed };
}

/** The seeded roster's roles by staff id, for "+*" rows. */
export async function roster(): Promise<Staffing> {
  const { store } = await Store.open(null);
  seed(store, MON);
  return new Map(loadWorld(store).staff.map((s) => [s.id, s.roles]));
}
