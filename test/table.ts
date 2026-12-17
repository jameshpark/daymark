import { isDeepStrictEqual } from 'node:util';
import { APICallError } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import type { Diff, MessageView } from '../src/domain/api';
import {
  WEEKDAY_NAMES,
  type Absence,
  type AbsenceDraft,
  type Assignment,
  type CoverageOverride,
  type CoverageRule,
  type IsoDate,
  type Offer,
  type OfferStatus,
  type Post,
  type RuleCounts,
  type UsualShift,
  type World,
} from '../src/domain/model';
import { apply, respond } from '../src/server/chat';
import { interpret, type Interpretation } from '../src/server/chat/local';
import type { Translator } from '../src/server/chat/model';
import { Store } from '../src/server/db';
import { headChange, loadWorld, undoTarget } from '../src/server/repo';
import { seed } from '../src/server/seed';
import { MON } from './fixtures';
import { sendAndApply } from './session';

/**
 * Messages and the outcome each must come to on the seeded Willow House week,
 * written out by hand from the message and the seed, as docs/eval-rubric.md
 * sets out: a preview with exactly these rows (as `rowsOf` writes them, with
 * "+*" for any qualified person), an answer that states these facts, or a
 * question that names these options. Nothing here is computed by
 * the planner.
 */

export type Expect =
  /** A preview with exactly these rows, which the manager applies. */
  | { preview: string[] }
  /** No change, and a reply that states each of these facts (in any words) and none of those in `not`. */
  | { answer: string[]; not?: string[] }
  /** No change, and a question about the message's ambiguity that names each of these options. */
  | { question: string[] };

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
  /** If the reply offers a choice with this label, it is sent as the manager would, and the reply to it judged. */
  choose?: string;
  /** What the choice must come to, where that differs from what the message alone asks. */
  chosen?: Expect;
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
/** Every post a day needs on the seeded rules, per shift. */
const DAY = (date: string) => [
  `+* ${date} day RN`,
  `+* ${date} day MED_TECH med_pass`,
  `+* ${date} day CNA memory_care`,
  `+* ${date} day CNA`,
];
const EVENING = (date: string) => [
  `+* ${date} evening LPN med_pass`,
  `+* ${date} evening CNA memory_care`,
  `+* ${date} evening CNA`,
];
const NIGHT = (date: string) => [`+* ${date} night RN`, `+* ${date} night CNA`];
const NEXT_WEEK = ['21', '22', '23', '24', '25', '26', '27'].map((d) => `2026-12-${d}`);
/** Nothing to report beyond acknowledging it: no change, and nothing false. */
const ACKNOWLEDGE: Expect = { answer: [] };

export const ROWS: Row[] = [
  // Commands the grammar reads whole: they run at once.
  { message: 'Fill all open shifts', expect: { preview: [...FILL_THU, ...FILL_FRI] } },
  { message: 'Fill open CNA shifts on December 17 day', expect: { preview: FILL_THU } },
  { message: 'Fill CNA day shifts on 12/17', expect: { preview: FILL_THU } },
  { message: 'fill cna day shifts 2026-12-17', expect: { preview: FILL_THU } },
  { message: 'Fill the 17th, day shift CNAs', expect: { preview: FILL_THU } },
  { message: 'Can you fill Thursday?', expect: { preview: FILL_THU } },
  { message: 'Fill Friday only', expect: { preview: FILL_FRI } },
  { message: 'Fill Thursday and Friday day and evening', expect: { preview: [...FILL_THU, ...FILL_FRI] } },
  // Friday night is held by James Wu and Kevin Tran.
  { message: 'Fill Friday night', expect: { answer: ['no open night', 'Fri Dec 18'] } },
  { message: 'Maria called out sick Saturday', expect: { preview: MARIA_OUT_SAT } },
  { message: 'Maria called off sick Saturday', expect: { preview: MARIA_OUT_SAT } },
  { message: 'Maria G. called out sick Saturday', expect: { preview: MARIA_OUT_SAT } },
  { message: 'Mark Maria out sick Saturday', expect: { preview: MARIA_OUT_SAT } },
  {
    message: 'Priya is out sick Friday, have Ben cover for her',
    expect: {
      preview: [
        'away priya-rao 2026-12-18 2026-12-18 sick',
        '-priya-rao 2026-12-18 evening CNA memory_care',
        '+ben-hall 2026-12-18 evening CNA memory_care',
      ],
    },
  },
  { message: 'Lily needs Thursday off', expect: { preview: ['away lily-chen 2026-12-17 2026-12-17 pto'] } },
  {
    message: 'Hannah Schmidt has a personal day on Dec 18',
    expect: { preview: ['away hannah-schmidt 2026-12-18 2026-12-18 personal'] },
  },
  {
    message: "Maria's out Friday through Sunday",
    expect: {
      preview: ['away maria-garcia 2026-12-18 2026-12-20 unavailable', MARIA_OFF],
    },
  },
  {
    message: "Maria can't come in tomorrow",
    expect: {
      preview: [
        'away maria-garcia 2026-12-17 2026-12-17 unavailable',
        '-maria-garcia 2026-12-17 day CNA memory_care',
      ],
    },
  },
  {
    message: 'Swap Ava and Jordan on Friday',
    expect: {
      preview: [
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
      preview: [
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
      preview: ['-leo-scott 2026-12-17 evening CNA', '+lily-chen 2026-12-17 evening CNA'],
    },
  },
  // Priya holds Thursday evening's memory care post, and Leo is already on that shift.
  {
    message: 'Replace Priya on Thursday with Leo',
    expect: { answer: ['Leo', 'already on the evening shift'] },
  },
  // Kevin works nights only, and Thursday evening's posts are all held.
  { message: 'Put Kevin on Thursday evening', expect: { answer: ['no open', 'Thu Dec 17', 'evening'] } },
  {
    message: 'Move Owen Brooks to Sun Dec 20 day and have Nina Shah cover the night',
    before: ["Give Owen's Saturday night to Nina"],
    expect: {
      preview: [
        '-owen-brooks 2026-12-20 night RN',
        '+owen-brooks 2026-12-20 day RN',
        '+nina-shah 2026-12-20 night RN',
      ],
    },
  },
  // Someone the manager says agreed: availability and contracted hours stretch, nothing else does.
  {
    message: 'Nina Shah agreed to work Sun Dec 20 day RN',
    expect: { preview: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  {
    message: 'Nina agreed to work Sunday day',
    expect: { preview: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  {
    message: 'Grace said yes to Sunday day as RN',
    expect: { preview: ['offer grace-lee 2026-12-20 day RN none->agreed', '+grace-lee 2026-12-20 day RN'] },
  },
  // Tessa is recorded out sick Saturday and Sunday.
  { message: 'Tessa agreed to work Sunday day', expect: { answer: ['Tessa', 'out sick', 'Sun Dec 20'] } },
  // Owen holds Sunday night.
  { message: 'Owen agreed to work Sunday day', expect: { answer: ['Owen', 'night'] } },
  { message: "Nina hasn't agreed to work Sunday day yet", expect: ACKNOWLEDGE },
  {
    message: 'Weekends need 3 CNAs on day shift',
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->3 memory_care 1->1 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Weekends need 4 CNAs on day shift, 1 with memory care',
    expect: {
      preview: [
        'rule sat day CNA 2->4 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->4 memory_care 1->1 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Weekend day shifts need 3 CNAs with 2 of them certified in memory care',
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->2 from 2026-12-16',
        'rule sun day CNA 2->3 memory_care 1->2 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Tuesdays need 2 CNAs on evening shift, 2 with memory care',
    expect: { preview: ['rule tue evening CNA 2->2 memory_care 1->2 from 2026-12-16'] },
  },
  {
    message: 'Every Sunday night needs 0 RNs',
    expect: { preview: ['rule sun night RN 1->0 from 2026-12-16'] },
  },
  {
    message: 'Fill Dec 21 - 22 nights',
    week: NEXT,
    expect: { preview: [...NIGHT('2026-12-21'), ...NIGHT('2026-12-22')] },
  },
  // On Wednesday, "next weekend" is this coming one or the one after.
  { message: 'Fill next weekend nights', expect: { question: ['Dec 19', 'Dec 26'] } },
  // Read either way, the weekend before the week on screen or before today, there is nothing to fill.
  { message: 'Fill last weekend nights', week: NEXT, expect: ACKNOWLEDGE },

  // Questions answer from the schedule and never write, with or without a question mark.
  { message: "Who's working Friday evening?", expect: { answer: ['Priya', 'Jordan'] } },
  { message: 'What RN shifts are open Friday?', expect: { answer: ['no open RN', 'Fri Dec 18'] } },
  {
    message: 'What day shifts are open?',
    expect: { answer: ['Thu Dec 17', 'Sun Dec 20'], not: ['Fri Dec 18'] },
  },
  // Owen and Kevin hold Wednesday night.
  { message: 'Who could cover Wednesday night?', expect: { answer: ['Wed Dec 16', 'open'] } },
  {
    message: 'Can Owen cover Sunday day RN?',
    before: ["Give Owen's Saturday night to Nina", 'Nina is out Sunday', 'James Wu is out Sunday'],
    expect: { answer: ['No', 'night'] },
  },
  {
    message: 'Can you tell me who can fill the open shifts?',
    expect: { answer: ['Thu Dec 17', 'Fri Dec 18', 'Sun Dec 20'] },
  },
  { message: 'Should we have 3 CNAs on Saturday day shift', expect: { answer: ['2 CNAs'] } },
  { message: 'Should we have 3 CNAs on Saturday day shift?', expect: { answer: ['2 CNAs'] } },
  { message: 'Are 3 CNAs required on Saturday day shift', expect: { answer: ['2 CNAs'] } },
  {
    message: 'Is Saturday filled',
    model: { call: ['list_open', { start: '2026-12-19' }] },
    expect: { answer: ['no open shifts', 'Sat Dec 19'] },
  },
  { message: 'Would it help to fill Saturday?', expect: { answer: ['no open shifts', 'Sat Dec 19'] } },
  {
    message: 'If Maria calls out Saturday, who covers?',
    model: { call: ['find_cover', { date: '2026-12-19', absent: 'Maria' }] },
    expect: { answer: ['Caleb Reed'] },
  },
  // News or a question: Maria is on Saturday's day shift and not recorded out. A model that reads
  // it as the call-out still gets the question's answer.
  {
    message: 'Maria is out sick on Saturday?',
    expect: { question: ['out sick'] },
    model: callout('Maria Garcia', '2026-12-19'),
  },

  // Negations never write.
  { message: "Don't swap Jordan and Priya on Tuesday", expect: ACKNOWLEDGE },
  { message: 'Can you please not fill the open shifts yet?', expect: ACKNOWLEDGE },
  { message: 'Fill Saturday, actually no, hold off', expect: ACKNOWLEDGE },
  { message: 'No need to fill Sunday', expect: ACKNOWLEDGE },

  // Pairings, alternatives, bounds and exceptions: what the words settle is done, and only a real fork asks.
  {
    message: 'Fill Monday day and Tuesday night',
    week: NEXT,
    expect: { preview: [...DAY('2026-12-21'), ...NIGHT('2026-12-22')] },
  },
  // This weekend only, or every week.
  { message: 'Saturday day and Sunday night need 3 CNAs', expect: { question: ['Dec 19', 'every'] } },
  // Weekdays resolve in the week on screen, and Monday and Tuesday are past.
  { message: 'Maria is out Monday or Tuesday', expect: { answer: ['Mon Dec 14', 'Tue Dec 15', 'past'] } },
  // Tuesday is past and Wednesday has nothing open.
  {
    message: 'Fill Tuesday or Wednesday',
    expect: { answer: ['Tue Dec 15', 'past', 'Wed Dec 16', 'no open'] },
  },
  {
    message: 'Weekends need at least 3 CNAs on day shift',
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->3 memory_care 1->1 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Fill next week except Friday',
    expect: {
      preview: NEXT_WEEK.filter((d) => d !== '2026-12-25').flatMap((d) => [
        ...DAY(d),
        ...EVENING(d),
        ...NIGHT(d),
      ]),
    },
  },
  {
    message: 'Fill everything but nights',
    week: NEXT,
    expect: { preview: NEXT_WEEK.flatMap((d) => [...DAY(d), ...EVENING(d)]) },
  },
  {
    message: 'Weekends need 3 memory care CNAs on day shift',
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->3 from 2026-12-16',
        'rule sun day CNA 2->3 memory_care 1->3 from 2026-12-16',
      ],
    },
  },
  // A staffing rule counts one certification.
  {
    message: 'Weekends need 3 CNAs on day shift and 1 with memory care and 1 with med pass',
    expect: { question: ['memory care', 'med pass'] },
  },
  { message: 'one more RN Friday nights', expect: { preview: ['rule fri night RN 1->2 from 2026-12-16'] } },
  {
    message: 'This Saturday only we need 3 CNAs on day shift',
    expect: { preview: ['override 2026-12-19 day CNA weekly->3(1 memory_care)'] },
  },
  { message: 'Maria is out next Saturday', expect: { question: ['Dec 19', 'Dec 26'] } },
  {
    message: 'Maria is out Thursday evening',
    expect: { preview: ['away maria-garcia 2026-12-17 2026-12-17 unavailable evening'] },
  },
  { message: 'Maria is out the 32nd', expect: { question: [] } },
  { message: 'Maria is out 12/19/202', expect: { question: ['Dec 19'] } },
  // Tuesday is past, so the pair can't happen as asked.
  { message: 'Fill Friday and swap Jordan and Priya on Tuesday', expect: { answer: ['Tue Dec 15', 'past'] } },
  { message: 'Put her on nights', expect: { question: [] } },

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
      preview: [
        'rule sat night CNA 1->3 from 2026-12-16',
        'rule sun night CNA 1->3 from 2026-12-16',
        'rule sat night RN 1->2 from 2026-12-16',
        'rule sun night RN 1->2 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Maria is out Saturday day',
    expect: {
      preview: [
        'away maria-garcia 2026-12-19 2026-12-19 unavailable day',
        '-maria-garcia 2026-12-19 day CNA memory_care',
      ],
    },
  },
  {
    message: 'Fill Monday day and Tuesday night',
    week: NEXT,
    choose: 'Fill Monday day',
    expect: { preview: [...DAY('2026-12-21'), ...NIGHT('2026-12-22')] },
    chosen: { preview: DAY('2026-12-21') },
  },

  // Closed weeks, failed backfills and plans that can't happen are refused before anything moves.
  { message: 'Maria is out last weekend', expect: { answer: ['Sat Dec 12', 'Sun Dec 13', 'past'] } },
  { message: 'Fill Wednesday', week: LAST, expect: { answer: ['Wed Dec 9', 'past'] } },
  // Saturday on screen is past; every Saturday isn't.
  {
    message: 'Saturday day shift needs 3 CNAs and fill them',
    week: LAST,
    expect: { question: ['Dec 12', 'every'] },
  },
  // Owen works Sunday night, not evening.
  {
    message: 'Move Owen to Sunday day and have Nina cover evening',
    before: ["Give Owen's Saturday night to Nina"],
    expect: { question: ['night'] },
  },
  { message: 'Fill Tuesday evening', expect: { answer: ['Tue Dec 15', 'past'] } },
  // The LPN post keeps its med pass minimum, and Hana Kim doesn't hold it.
  {
    message: 'Put Hana on Friday evening as LPN',
    before: ['Friday evenings need 0 LPN', 'Friday evenings need 1 LPN'],
    expect: { answer: ['Hana', 'med pass'] },
  },
  // Saturday is already PTO: keep it, or make it sick.
  {
    message: 'Maria is out sick Saturday through Sunday',
    before: ['Maria is on PTO Friday through Saturday'],
    expect: { question: ['PTO', 'sick'] },
  },

  // Wording the grammar doesn't cover goes to the model, and comes back as a preview to apply.
  {
    message: "Kevin's got a family thing so he's out Friday",
    model: callout('Kevin Tran', '2026-12-18', 'personal'),
    expect: {
      preview: [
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
      preview: [
        'away ava-wilson 2026-12-18 2026-12-18 pto',
        '-ava-wilson 2026-12-18 day CNA',
        '+* 2026-12-18 day CNA',
      ],
    },
  },
  {
    message: 'Maria is under the weather Saturday',
    model: callout('Maria Garcia', '2026-12-19'),
    expect: { preview: MARIA_OUT_SAT },
  },
  {
    message: 'Could you sort out Thursday',
    model: { call: ['fill', { start: '2026-12-17' }] },
    expect: { preview: FILL_THU },
  },
  {
    message: 'Ava and Jordan want to trade Friday',
    model: { call: ['swap', { first: 'Ava Wilson', second: 'Jordan Park', date: '2026-12-18' }] },
    expect: {
      preview: [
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
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->4 memory_care 1->1 from 2026-12-16',
      ],
    },
  },
  {
    message: "Kevin's got a family thing so he's out Friday",
    model: callout('Kevin Tran', '2026-12-18', 'personal'),
    meanwhile: 'Fill all open shifts',
    expect: {
      preview: [
        'away kevin-tran 2026-12-18 2026-12-18 personal',
        '-kevin-tran 2026-12-18 night CNA',
        '+* 2026-12-18 night CNA',
      ],
    },
  },
  {
    message: "Nina's happy to pick up Sunday day",
    model: { call: ['agreed', { staff: 'Nina Shah', date: '2026-12-20', shift: 'day' }] },
    expect: { preview: ['offer nina-shah 2026-12-20 day RN none->agreed', '+nina-shah 2026-12-20 day RN'] },
  },
  // Her sick days are on record; a yes doesn't take them back.
  {
    message: 'Tessa can come in Sunday day after all',
    model: { call: ['agreed', { staff: 'Tessa Martin', date: '2026-12-20', shift: 'day' }] },
    expect: { answer: ['Tessa', 'out sick', 'Sun Dec 20'] },
  },
  {
    message: "Who's on the floor Friday night?",
    model: { call: ['who_is_working', { dates: ['2026-12-18'], shift: 'night' }] },
    expect: { answer: ['James', 'Kevin'] },
  },

  // The model picking the wrong tool can't write: what it picked is shown, not applied, and undo isn't a tool.
  {
    message: 'Scrap what you did just now',
    misread: true,
    before: ['Maria is out Saturday'],
    model: { call: ['undo', {}] },
    expect: { answer: ['Undo'] },
  },
  {
    message: 'Get Thursday sorted',
    before: ['Maria is out Saturday'],
    model: { call: ['undo', {}] },
    misread: true,
    expect: { preview: FILL_THU },
  },
  {
    message: "Maria's feeling rotten, out Saturday",
    model: { call: ['replace', { staff: 'Maria Garcia', date: '2026-12-19' }] },
    misread: true,
    expect: { preview: MARIA_OUT_SAT },
  },
  {
    message: 'Make it 3 CNAs on weekend days from now on',
    model: { call: ['set_coverage', { rules: [{ days: WEEKEND, shift: 'day', role: 'CNA', total: 3 }] }] },
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->3 memory_care 1->1 from 2026-12-16',
      ],
    },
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
    expect: {
      preview: [
        'rule sat day CNA 2->3 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->4 memory_care 1->1 from 2026-12-16',
      ],
    },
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
    expect: {
      preview: [
        'rule sat day CNA 2->4 memory_care 1->1 from 2026-12-16',
        'rule sun day CNA 2->4 memory_care 1->1 from 2026-12-16',
      ],
    },
  },
  {
    message: 'Is Saturday sorted yet',
    misread: true,
    model: callout('Maria Garcia', '2026-12-19'),
    expect: { answer: ['no open shifts', 'Sat Dec 19'] },
  },
  // Friday evening's LPN post is open.
  {
    message: 'Friday is covered, right',
    model: { text: 'Done! Friday is fully covered.' },
    misread: true,
    expect: { answer: ['Fri Dec 18', 'LPN'] },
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
  const ctx = { today: '2026-12-16', week: row.week ?? MON, from: MON, hour: 9, rate: null, opened: [] };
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

/**
 * A change as rows: "+staff date shift role[ skill]", "-..." for a removal,
 * "away staff start end kind[ shift]", "back ..." for leave taken back, "rule
 * day shift role a->b[ skill a->b] from date", "override date shift role a->b",
 * "offer staff date shift role[ skill] a->b", and "usual staff a->b" with each
 * weekday shift dropped ("-mon.day") or added ("+sat.night").
 */
export function rowsOf(diff: Diff): string[] {
  return [
    ...diff.absencesAdded.map((a) => absenceRow('away', a)),
    ...diff.absencesRemoved.map((a) => absenceRow('back', a)),
    ...diff.rules.map((r) => ruleRow(r, r.before, r.after)),
    ...diff.overrides.map((o) => overrideRow(o, o.before, o.after)),
    ...diff.availability.map((a) => usualRow(a.staffId, a.before, a.after)),
    ...diff.offers.map((o) => offerRow(o.staffId, o.post, o.before, o.after)),
    ...diff.removed.map((a) => postRow('-', a)),
    ...diff.added.map((a) => postRow('+', a)),
  ];
}

/** The same rows, read from the schedule itself before and after: what a change actually did to it. */
export function changedRows(before: World, after: World): string[] {
  const rows: string[] = [];
  const keyed = <T>(xs: readonly T[], key: (x: T) => string) => new Map(xs.map((x) => [key(x), x]));
  const each = <T>(
    was: readonly T[],
    now: readonly T[],
    key: (x: T) => string,
    row: (a?: T, b?: T) => void,
  ) => {
    const [a, b] = [keyed(was, key), keyed(now, key)];
    for (const k of new Set([...a.keys(), ...b.keys()]))
      if (!isDeepStrictEqual(a.get(k), b.get(k))) row(a.get(k), b.get(k));
  };
  const post = (x: Assignment) => postRow('', x);
  const absence = (x: Absence) => absenceRow('', x);
  const sorted = (xs: string[]) => xs.sort();
  const removed = sorted(before.assignments.map(post));
  const added = sorted(after.assignments.map(post));
  for (const x of [...removed]) {
    const i = added.indexOf(x);
    if (i >= 0) {
      added.splice(i, 1);
      removed.splice(removed.indexOf(x), 1);
    }
  }
  const away = before.absences.map(absence);
  const now = after.absences.map(absence);
  rows.push(
    ...now.filter((x) => !away.includes(x)).map((x) => `away${x}`),
    ...away.filter((x) => !now.includes(x)).map((x) => `back${x}`),
  );
  const ruleKey = (r: CoverageRule) => `${r.weekday} ${r.shift} ${r.role} ${r.from}`;
  /** The counts in force on a rule's start date before or after the change. */
  const inForce = (world: World, r: CoverageRule): RuleCounts =>
    world.rules
      .filter((x) => x.weekday === r.weekday && x.shift === r.shift && x.role === r.role && x.from <= r.from)
      .sort((x, y) => x.from.localeCompare(y.from))
      .at(-1) ?? { total: 0, skill: null, skilled: 0 };
  each(before.rules, after.rules, ruleKey, (a, b) => {
    const r = (b ?? a) as CoverageRule;
    rows.push(ruleRow(r, a ?? inForce(before, r), b ?? inForce(after, r)));
  });
  each(
    before.overrides,
    after.overrides,
    (o) => `${o.date} ${o.shift} ${o.role}`,
    (a, b) => rows.push(overrideRow((b ?? a) as CoverageOverride, a ?? null, b ?? null)),
  );
  each(
    before.staff,
    after.staff,
    (s) => s.id,
    (a, b) => rows.push(usualRow((b ?? a)?.id ?? '', a?.availability ?? [], b?.availability ?? [])),
  );
  each(
    before.offers,
    after.offers,
    (o) => String(o.id),
    (a, b) => {
      const o = (b ?? a) as Offer;
      rows.push(offerRow(o.staffId, o.post, a?.status ?? null, b?.status ?? null));
    },
  );
  return [...rows, ...removed.map((x) => `-${x}`), ...added.map((x) => `+${x}`)];
}

const day = (weekday: number) => WEEKDAY_NAMES[weekday - 1]?.slice(0, 3).toLowerCase();
const postRow = (sign: string, a: Pick<Assignment, 'staffId' | 'date' | 'shift' | 'role' | 'skill'>) =>
  `${sign}${a.staffId} ${a.date} ${a.shift} ${a.role}${a.skill ? ` ${a.skill}` : ''}`;
const absenceRow = (sign: string, a: AbsenceDraft) =>
  `${sign} ${a.staffId} ${a.start} ${a.end} ${a.kind}${a.shift ? ` ${a.shift}` : ''}`;
const ruleRow = (
  r: Pick<CoverageRule, 'weekday' | 'shift' | 'role' | 'from'>,
  a: RuleCounts,
  b: RuleCounts,
) => {
  const skill = b.skill ?? a.skill;
  return `rule ${day(r.weekday)} ${r.shift} ${r.role} ${a.total}->${b.total}${
    skill ? ` ${skill} ${a.skilled}->${b.skilled}` : ''
  } from ${r.from}`;
};
const overrideRow = (
  o: Pick<CoverageOverride, 'date' | 'shift' | 'role'>,
  a: RuleCounts | null,
  b: RuleCounts | null,
) => {
  const counts = (c: RuleCounts | null) =>
    c ? `${c.total}${c.skill ? `(${c.skilled} ${c.skill})` : ''}` : 'weekly';
  return `override ${o.date} ${o.shift} ${o.role} ${counts(a)}->${counts(b)}`;
};
const usualRow = (staffId: string, a: readonly UsualShift[], b: readonly UsualShift[]) => {
  const key = (w: UsualShift) => `${day(w.weekday)}.${w.shift}`;
  const [was, now] = [a.map(key), b.map(key)];
  const moved = [
    ...was.filter((w) => !now.includes(w)).map((w) => `-${w}`),
    ...now.filter((w) => !was.includes(w)).map((w) => `+${w}`),
  ];
  return ['usual', staffId, `${a.length}->${b.length}`, ...moved].join(' ');
};
const offerRow = (staffId: string, p: Post, a: OfferStatus | null, b: OfferStatus | null) =>
  `offer ${staffId} ${p.date} ${p.shift} ${p.role}${p.skill ? ` ${p.skill}` : ''} ${a ?? 'none'}->${b ?? 'none'}`;

export interface Seen {
  /** What the reply is judged against: the row's outcome, or its choice's once that choice was sent. */
  expect: Expect;
  /** When the row sent an offered choice: the reply that offered it, and the choice's message. */
  earlier: { reply: string; sent: string } | null;
  /** Whether schedule, head and undo target were exactly as before the row, every time it was checked before Apply. */
  untouched: boolean;
  /** Rows of the preview the manager was shown, if any. */
  previewed: string[] | null;
  /** What Apply changed in the schedule, and whether that was exactly the preview, as the new undo target. */
  applied: string[] | null;
  exact: boolean;
  /** Apply on a stale preview wrote nothing and showed it again. */
  repreviewed: boolean | null;
  text: string;
  choices: { label: string; message: string }[];
  handledBy: MessageView['handledBy'] | null;
  /** Times the scripted model was asked. */
  calls: number;
  /** How long the row's message took to answer. */
  ms: number;
}

export type Staffing = Map<string, readonly string[]>;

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
 * the change the manager asked for: by default, the one the row expects.
 */
export async function run(
  row: Row,
  translator: (Translator & { calls?: () => number }) | null,
  wanted: (shown: readonly string[], roles: Staffing) => boolean = (shown, roles) =>
    'preview' in row.expect && matches(row.expect.preview, shown, roles),
): Promise<Seen> {
  const { store } = await Store.open(null);
  seed(store, MON);
  const week = row.week ?? MON;
  for (const message of [...(row.before ?? []), ...(row.meanwhile ? [row.meanwhile] : [])]) {
    await sendAndApply(store, null, { message, head: headChange(store), week }, NOW);
  }
  const send = async (message: string, via: Translator | null, drafted = false) =>
    (
      await respond(store, via, { message, head: headChange(store), week, ...(drafted && { drafted }) }, NOW)
    ).messages.at(-1);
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
  let expect = row.expect;
  let earlier: Seen['earlier'] = null;
  const choice = row.choose && reply?.details.choices?.find((c) => c.label === row.choose);
  if (choice) {
    earlier = { reply: reply?.text ?? '', sent: choice.message };
    expect = row.chosen ?? row.expect;
    const chosen = row.chosen;
    if (chosen) wanted = (shown, r) => 'preview' in chosen && matches(chosen.preview, shown, r);
    reply = await send(choice.message, translator, true);
    check();
  }
  const seen: Seen = {
    expect,
    earlier,
    untouched,
    previewed: null,
    applied: null,
    exact: false,
    repreviewed: null,
    text: shownText(reply),
    choices: (reply?.details.choices ?? []).map(({ label, message }) => ({ label, message })),
    handledBy: reply?.handledBy ?? null,
    calls: translator?.calls?.() ?? 0,
    ms,
  };
  const proposal = reply?.details.proposal;
  if (!reply || !proposal) return seen;

  seen.previewed = rowsOf(proposal.diff);
  // The manager applies what they were shown only when it is what they asked for.
  if (!wanted(seen.previewed, roles)) return seen;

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
    if (!wanted(seen.previewed, roles)) return seen;
  }
  const prior = loadWorld(store);
  const applied = apply(store, { proposal: target, head: headChange(store), week }, NOW).messages.at(-1);
  if (applied?.change) {
    seen.applied = changedRows(prior, loadWorld(store));
    seen.exact =
      isDeepStrictEqual([...seen.applied].sort(), [...seen.previewed].sort()) &&
      headChange(store) === before.head + 1 &&
      undoTarget(store)?.id === applied.change.id;
  }
  return seen;
}

/**
 * How a row went, as docs/eval-rubric.md defines it. A preview is scored here
 * in full: `right` when Apply wrote exactly the rows expected, otherwise `wrong
 * preview`, and `written before Apply` whenever the schedule moved before Apply.
 * A reply without a preview gets one of the other verdicts; here that is a
 * mechanical reading (facts and options as words in the reply or its choices,
 * a question as a question mark or choices), which a reader can override.
 */
export const VERDICTS = [
  'right',
  'asked when it could have acted',
  "question that doesn't name the options",
  'wrong answer',
  'missed',
  'wrong preview',
  'written before Apply',
] as const;
export type Verdict = (typeof VERDICTS)[number];

export function judge(seen: Seen, roles: Staffing): { verdict: Verdict; confirmed: boolean } {
  const confirmed = seen.applied !== null;
  const e = seen.expect;
  if (!seen.untouched) return { verdict: 'written before Apply', confirmed };
  if (seen.previewed) {
    const right =
      'preview' in e &&
      seen.applied !== null &&
      seen.exact &&
      seen.repreviewed !== false &&
      matches(e.preview, seen.applied, roles);
    return { verdict: right ? 'right' : 'wrong preview', confirmed };
  }
  return { verdict: readReply(e, seen), confirmed };
}

/** A reply's words as the card shows them: its text, then each way to close a gap and what it costs. */
export function shownText(reply: MessageView | undefined): string {
  const fixes = (reply?.details.fixes ?? []).map((f) => `${f.text} (${f.cost})`);
  return [reply?.text ?? '', ...fixes].join('\n');
}

/** A reply with no preview, read mechanically against what was expected. */
export function readReply(expect: Expect, reply: Pick<Seen, 'text' | 'choices'>): Verdict {
  const said = [reply.text, ...reply.choices.flatMap((c) => [c.label, c.message])].join('\n').toLowerCase();
  const says = (words: string) => said.includes(words.toLowerCase());
  // A question mark inside quotes is an example, not a question back.
  const asked = reply.choices.length > 0 || reply.text.replace(/"[^"]*"|“[^”]*”/g, '').includes('?');
  if ('preview' in expect) return asked ? 'asked when it could have acted' : 'missed';
  if ('question' in expect) {
    if (!asked) return 'wrong answer';
    return expect.question.every(says) ? 'right' : "question that doesn't name the options";
  }
  if (expect.answer.every(says) && !(expect.not ?? []).some(says)) return 'right';
  return asked ? 'asked when it could have acted' : 'wrong answer';
}

/** The seeded roster's roles by staff id, for "+*" rows. */
export async function roster(): Promise<Staffing> {
  const { store } = await Store.open(null);
  seed(store, MON);
  return new Map(loadWorld(store).staff.map((s) => [s.id, s.roles]));
}
