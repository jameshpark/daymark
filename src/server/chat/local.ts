import { addDays, formatDates, formatDay, weekdayOf } from '../../domain/dates';
import type { IsoDate, Role, Shift } from '../../domain/model';
import { listOf } from '../../domain/text';
import type { Context, OperationName } from '../operations';
import { isInquiry } from './inquiry';

/**
 * The interpreter that runs with no API key: deterministic patterns that map a
 * message to the same operation call a model would make. When a message could
 * honestly mean two things, it asks instead of guessing.
 */

export type Interpretation =
  { kind: 'call'; name: OperationName; input: unknown } | { kind: 'reply'; text: string };

export const HINT =
  'I didn\'t catch that. Try "Fill all open shifts", "Maria called out sick Saturday" or "Weekends need 3 CNAs on day shift".';

/** A question back to the manager instead of a guess. */
class Ask extends Error {}

const call = (name: OperationName, input: unknown): Interpretation => ({ kind: 'call', name, input });

// Vocabulary

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
const DAY = [
  'mon(?:day)?',
  'tue(?:s|sday)?',
  'wed(?:s|nesday)?',
  'thu(?:r|rs|rsday)?',
  'fri(?:day)?',
  'sat(?:urday)?',
  'sun(?:day)?',
];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NUMBERS = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
];

const ROLE_WORDS: [Role, RegExp][] = [
  ['MED_TECH', /\b(med(ication)? ?techs?|med aides?)\b/],
  ['RN', /\b(rns?|registered nurses?)\b/],
  ['LPN', /\b(lpns?|lvns?|practical nurses?)\b/],
  ['CNA', /\b(cnas?|aides?|nursing assistants?|caregivers?)\b/],
];
const SHIFT_WORDS: [Shift, RegExp][] = [
  ['day', /\b(days?|day ?shifts?|mornings?|am)\b/],
  ['evening', /\b(evenings?|evening shifts?|afternoons?|pm|swing)\b/],
  ['night', /\b(nights?|night shifts?|overnights?|tonight|noc)\b/],
];

/** Words that end a name: "Swap Jordan and Priya on Tuesday" has two one-word names. */
const NOT_A_NAME = new RegExp(
  `^(${[
    ...DAY,
    ...MONTHS.map((m) => `${m}[a-z]*`),
    'and|with|on|for|to|off|from|at|in|this|next|last|the|a|his|her|their|its|it|shifts?|today|tomorrow|tonight',
    'called|calls|call|is|was|will|has|had|out|sick|can|could|covers?|takes?|works?|picks?|days?|evenings?|nights?',
  ].join('|')})$`,
);
const NAME = "([a-z][a-z'-]*(?: [a-z][a-z'-]*)?)";

function cleanName(raw: string | undefined): string {
  const [first = '', second] = (raw ?? '').replace(/'s\b/g, '').split(' ');
  const name = second && !NOT_A_NAME.test(second) ? `${first} ${second}` : first;
  return name.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

const has = (t: string, re: RegExp) => re.test(t);

function rolesIn(t: string): Role[] {
  return ROLE_WORDS.filter(([, re]) => re.test(t)).map(([role]) => role);
}

/** "Saturday", "every day" and "weekday" all contain "day"; drop them before looking for the day shift. */
function shiftsIn(t: string): Shift[] {
  const cleaned = t.replace(
    /\b(every|each|per|a|that|the) day\b|\b(week)?days?\b(?= (through|thru|to|-) )|\bweekdays?\b|\bdaily\b/g,
    ' ',
  );
  return SHIFT_WORDS.filter(([, re]) => re.test(cleaned)).map(([shift]) => shift);
}

// Dates

interface DateHit {
  date: IsoDate;
  index: number;
}

/** A month and day with no year: the one nearest the week on screen. */
function monthDay(month: number, day: number, near: IsoDate): IsoDate {
  const year = Number(near.slice(0, 4));
  const pad = (n: number) => String(n).padStart(2, '0');
  const options = [year - 1, year, year + 1].map((y) => `${y}-${pad(month)}-${pad(day)}`);
  const distance = (d: IsoDate) => Math.abs(new Date(d).getTime() - new Date(near).getTime());
  return options.sort((a, b) => distance(a) - distance(b))[0] ?? near;
}

/** Every date mentioned, in order. A bare weekday means that day in the week on screen. */
function datesIn(t: string, ctx: Context): DateHit[] {
  const hits: DateHit[] = [];
  for (const m of t.matchAll(/\bnext (mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/g)) {
    const index = DAY.findIndex((d) => new RegExp(`^${d}$`).test(m[0].slice(5)));
    const thisOne = addDays(ctx.week, index);
    throw new Ask(`Do you mean ${formatDay(thisOne)} or ${formatDay(addDays(thisOne, 7))}?`);
  }
  for (const m of t.matchAll(/\b(today|tonight|tomorrow|yesterday)\b/g)) {
    const offset = { today: 0, tonight: 0, tomorrow: 1, yesterday: -1 }[m[1] as 'today'];
    hits.push({ date: addDays(ctx.today, offset), index: m.index });
  }
  // "Mon Dec 21" and "Mon 12/21" are one date: the weekday names the date after it.
  const dated = `(?!,? (?:${MONTHS.join('|')})[a-z]* \\d|,? \\d{1,2}/\\d)`;
  DAY.forEach((pattern, i) => {
    for (const m of t.matchAll(new RegExp(`\\b(?:this )?${pattern}s?\\b${dated}`, 'g'))) {
      hits.push({ date: addDays(ctx.week, i), index: m.index });
    }
  });
  for (const m of t.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) hits.push({ date: m[0], index: m.index });
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})\b/g)) {
    hits.push({ date: monthDay(Number(m[1]), Number(m[2]), ctx.week), index: m.index });
  }
  for (const m of t.matchAll(
    /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* (\d{1,2})(?:st|nd|rd|th)?\b/g,
  )) {
    hits.push({ date: monthDay(MONTHS.indexOf(m[1] ?? '') + 1, Number(m[2]), ctx.week), index: m.index });
  }
  return hits.sort((a, b) => a.index - b.index);
}

/** One date, or a question when the message names several. */
function oneDate(t: string, ctx: Context): IsoDate | null {
  const dates = [...new Set(datesIn(t, ctx).map((h) => h.date))];
  if (dates.length > 1) throw new Ask(`Which day: ${listOf(dates.map(formatDay), 'or')}?`);
  return dates[0] ?? null;
}

/** "Friday", "Friday through Sunday" or "12/18 - 12/20". */
function dateRange(t: string, ctx: Context): { start: IsoDate; end?: IsoDate } | null {
  const [first, second] = datesIn(t, ctx);
  if (!first) return null;
  if (second && second.date !== first.date) {
    const between = t.slice(first.index, second.index);
    if (!/\b(through|thru|to|until|till)\b|-|–/.test(between)) {
      throw new Ask(`Which day: ${formatDay(first.date)} or ${formatDay(second.date)}?`);
    }
    return { start: first.date, end: second.date };
  }
  return { start: first.date };
}

/** A week or weekend named outright ("next week", "this weekend") or the dates mentioned. */
function scope(t: string, ctx: Context): { start?: IsoDate; end?: IsoDate } {
  if (has(t, /\bnext weekend\b/)) {
    const [sat, sun] = [addDays(ctx.week, 5), addDays(ctx.week, 6)];
    throw new Ask(
      `Do you mean ${formatDates([sat, sun])} or ${formatDates([addDays(sat, 7), addDays(sun, 7)])}?`,
    );
  }
  if (has(t, /\bweekend\b/)) return { start: addDays(ctx.week, 5), end: addDays(ctx.week, 6) };
  const week = has(t, /\bnext week\b/)
    ? 7
    : has(t, /\blast week\b/)
      ? -7
      : has(t, /\bthis week\b/)
        ? 0
        : null;
  if (week !== null) return { start: addDays(ctx.week, week), end: addDays(ctx.week, week + 6) };
  return dateRange(t, ctx) ?? {};
}

/** Which weekdays a coverage rule covers: "weekends", "Saturday and Sunday", "every night". */
function weekdaysIn(t: string, ctx: Context): (typeof WEEKDAYS)[number][] {
  if (has(t, /\bweekends?\b/)) return ['saturday', 'sunday'];
  if (has(t, /\bweekdays?\b|\bweeknights?\b/)) return WEEKDAYS.slice(0, 5);
  if (has(t, /\b(every|each|all) (day|night|evening|shift)s?\b|\bdaily\b|\bnightly\b|\ball week\b/))
    return [...WEEKDAYS];
  const days = datesIn(t, ctx).map((h) => weekdayOf(h.date));
  const [from, to] = days;
  if (from && to && /\b(through|thru|to)\b|-/.test(t) && days.length === 2) {
    return WEEKDAYS.filter((_, i) => i + 1 >= from && i + 1 <= to);
  }
  return WEEKDAYS.filter((_, i) => days.includes(i + 1));
}

// Requests

const SWAP = new RegExp(`\\b(?:swap|switch|trade)\\s+${NAME}\\s+(?:and|with|&)\\s+${NAME}`);
const CALLOUT = new RegExp(
  `^(?:mark |log )?${NAME} (?:has )?(called out|called in|calls? out|called off|is out|was out|will be out|out sick|is sick|was sick|is off|is on pto|on pto|has pto|took pto|needs off|requested off|can'?t come in|can'?t make it|won'?t be in|is on vacation|has a personal day|took a personal day|is away)`,
);
const TAKE_OFF = new RegExp(`\\b(?:take|pull|remove|drop) ${NAME} off\\b`);
const GIVE = new RegExp(`\\bgive ${NAME}'s (.+?) to ${NAME}`);
const REPLACE = new RegExp(`\\breplace ${NAME}\\b`);
const COVERS_FOR = new RegExp(
  `^(?:have |let )?${NAME} (?:covers?|takes?|picks? up|works?) (?:for ${NAME}|${NAME}'s)`,
);
const ASSIGN = new RegExp(`\\b(?:put|assign|schedule|book|move|place) ${NAME} (?:on|to|for|onto|into|in)\\b`);
const BACKFILL = new RegExp(
  `(?:,|\\band\\b|\\bthen\\b)\\s*(?:have |let |get )?${NAME} (?:covers?|takes?|works?|picks? up)\\b`,
);
const TAKER = new RegExp(`(?:(?:give|hand) (?:it|the shift|that shift) to|with) ${NAME}|${BACKFILL.source}`);
const FILL = /\b(fill|auto-?fill|refill|staff up|cover (?:the |all )?(?:open|gaps|holes))\b/;
const COUNT = new RegExp(`(?<![\\d/:-])\\b(\\d{1,2}|${NUMBERS.join('|')})\\b(?![\\d/:-])`);
const RELATIVE = /\b(more|extra|another|additional|fewer|less|add|increase|decrease|reduce|bump|drop)\b/;

function absenceKind(t: string): 'sick' | 'pto' | 'personal' {
  if (has(t, /\bpersonal\b/)) return 'personal';
  if (has(t, /\b(pto|vacation|time off|is off|was off|needs off|requested off|away)\b/)) return 'pto';
  return 'sick';
}

function needDate(date: IsoDate | null, question: string): IsoDate {
  if (!date) throw new Ask(question);
  return date;
}

function coverage(t: string, ctx: Context): Interpretation {
  const segments: string[] = [];
  let pending = '';
  for (const part of t.split(/\s*(?:,|;|\band\b|\bplus\b|\bthen\b)\s*/)) {
    if (COUNT.test(part)) {
      segments.push(`${pending} ${part}`.trim());
      pending = '';
    } else if (segments.length) {
      segments[segments.length - 1] += ` ${part}`;
    } else {
      pending += ` ${part}`;
    }
  }
  let previous: { days: (typeof WEEKDAYS)[number][]; shifts: Shift[]; role: Role | null } = {
    days: [],
    shifts: [],
    role: null,
  };
  const rules = segments.flatMap((segment) => {
    const [role, ...others] = rolesIn(segment);
    if (others.length) throw new Ask('Give one role per total, like "3 CNAs and 1 RN on nights".');
    const days = weekdaysIn(segment, ctx);
    const shifts = shiftsIn(segment);
    previous = {
      days: days.length ? days : previous.days,
      shifts: shifts.length ? shifts : previous.shifts,
      role: role ?? previous.role,
    };
    const count = COUNT.exec(segment)?.[1] ?? '';
    const total = NUMBERS.includes(count) ? NUMBERS.indexOf(count) : Number(count);
    const { role: r, shifts: s, days: d } = previous;
    if (!r) throw new Ask('Which role is that for: RN, LPN, CNA or Med Tech?');
    if (!s.length) throw new Ask(`Which shift is that for: day, evening or night?`);
    return s.map((shift) => ({ days: d.length ? d : [...WEEKDAYS], shift, role: r, total }));
  });
  return call('set_coverage', { rules, fill: has(t, FILL) });
}

function request(t: string, ctx: Context): Interpretation {
  const swap = SWAP.exec(t);
  if (swap) {
    const date = needDate(
      oneDate(t, ctx),
      `Which day should ${cleanName(swap[1])} and ${cleanName(swap[2])} swap?`,
    );
    return call('swap', { first: cleanName(swap[1]), second: cleanName(swap[2]), date });
  }

  const callout = CALLOUT.exec(t);
  if (callout) {
    const who = cleanName(callout[1]);
    const range = dateRange(t, ctx);
    if (!range) throw new Ask(`Which day is ${who} out? Today is ${formatDay(ctx.today)}.`);
    return call('callout', { staff: who, ...range, kind: absenceKind(t) });
  }

  const give = GIVE.exec(t);
  const off = TAKE_OFF.exec(t) ?? REPLACE.exec(t);
  const coversFor = COVERS_FOR.exec(t);
  if (give || off || coversFor) {
    const staff = cleanName(give?.[1] ?? off?.[1] ?? coversFor?.[2] ?? coversFor?.[3]);
    const taker = give?.[3] ?? coversFor?.[1] ?? TAKER.exec(t)?.slice(1).find(Boolean);
    const date = needDate(oneDate(t, ctx), `Which day is that for ${staff}?`);
    return call('replace', { staff, date, ...(taker ? { replacement: cleanName(taker) } : {}) });
  }

  const assign = ASSIGN.exec(t);
  if (assign) {
    const backfill = BACKFILL.exec(t);
    const main = backfill ? t.slice(0, backfill.index) : t;
    const staff = cleanName(assign[1]);
    const date = needDate(oneDate(main, ctx), `Which day should ${staff} work?`);
    const [shift, ...more] = shiftsIn(main.slice(assign.index + assign[0].length));
    if (!shift || more.length) throw new Ask(`Which shift should ${staff} work: day, evening or night?`);
    const [role] = rolesIn(main);
    return call('assign', {
      staff,
      date,
      shift,
      ...(role ? { role } : {}),
      ...(backfill ? { backfill: cleanName(backfill[1]) } : {}),
    });
  }

  if (rolesIn(t).length) {
    if (has(t, RELATIVE)) throw new Ask('Give the total per shift, like "Friday nights need 2 RNs".');
    if (COUNT.test(t)) return coverage(t, ctx);
  }

  if (has(t, FILL)) {
    const [shift] = shiftsIn(t.replace(/\bshifts?\b/g, ''));
    const [role] = rolesIn(t);
    return call('fill', { ...scope(t, ctx), ...(shift ? { shift } : {}), ...(role ? { role } : {}) });
  }
  return { kind: 'reply', text: HINT };
}

// Questions: only read operations

const CAN_COVER = new RegExp(`^(?:can|could) ${NAME} (?:cover|take|work|pick up)(?: for ${NAME})?`);
const WHO_CAN = new RegExp(
  `^who (?:can|could|else can|is free to|is available to) (?:cover|take|work|pick up)(?: for ${NAME})?`,
);
const WHO_WORKS = /^(?:who'?s|who is|who are|who) (?:working|on|scheduled|in)\b|^who works\b/;
const OPEN = /\b(open|gaps?|unfilled|uncovered|holes|short)\b/;

function question(t: string, ctx: Context): Interpretation {
  const canCover = CAN_COVER.exec(t);
  const whoCan = WHO_CAN.exec(t);
  if (canCover || whoCan) {
    const absent = canCover?.[2] ?? whoCan?.[1];
    const date = needDate(oneDate(t, ctx), 'Which day?');
    const [shift] = shiftsIn(t);
    const [role] = rolesIn(t);
    return call('find_cover', {
      date,
      ...(shift ? { shift } : {}),
      ...(role ? { role } : {}),
      ...(absent ? { absent: cleanName(absent) } : {}),
      ...(canCover ? { candidate: cleanName(canCover[1]) } : {}),
    });
  }
  if (has(t, WHO_WORKS)) {
    const [shift] = shiftsIn(t);
    return call('who_is_working', { date: oneDate(t, ctx) ?? ctx.today, ...(shift ? { shift } : {}) });
  }
  if (has(t, OPEN)) return call('list_open', scope(t, ctx));
  return {
    kind: 'reply',
    text: 'I can answer who\'s working, who can cover and what\'s open, like "Who\'s working Friday evening?" or "Can Lily cover for Maria Saturday?"',
  };
}

/** Maps a message to one operation call, a question back, or a hint. Pure and deterministic. */
export function interpret(message: string, ctx: Context): Interpretation {
  const t = message
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[.!?]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  try {
    return isInquiry(message) ? question(t, ctx) : request(t, ctx);
  } catch (error) {
    if (error instanceof Ask) return { kind: 'reply', text: error.message };
    throw error;
  }
}
