import {
  MONTHS,
  addDays,
  dayNumber,
  daysFrom,
  formatDay,
  formatWeek,
  weekDates,
  weekStartOf,
  weekdayOf,
} from '../../domain/dates';
import {
  WEEKDAY_NAMES,
  type IsoDate,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type Weekday,
} from '../../domain/model';
import type { Choice } from '../../domain/api';
import { listOf } from '../../domain/text';
import type { Context } from '../operations';
import { normalize } from './names';

/**
 * The local grammar's input: a message as terms (dates, shifts, roles, skills,
 * counts, people) and plain words, in order, with sentence breaks kept. Anything
 * it can't pin down, like "next Saturday", "nurse", "Saturday or Sunday" or "at
 * least 3", is a question back with complete messages to send instead.
 */

/** A question back instead of a guess. */
export class Ask extends Error {
  constructor(
    text: string,
    readonly choices: Choice[] = [],
  ) {
    super(text);
  }
}

/** How a date was said: a calendar date, a bare weekday, a repeating day ("Saturdays") or a whole week. */
export type DateHow = 'exact' | 'weekday' | 'every' | 'week';

export type Term =
  | { kind: 'd'; how: DateHow; dates: IsoDate[]; weekdays: Weekday[] }
  | { kind: 's'; shift: Shift }
  | { kind: 'r'; role: Role }
  | { kind: 'k'; skill: Skill }
  | { kind: 'c'; count: number }
  | { kind: 'n'; staff: Staff[] };

/** One piece of the message: a term or a plain word, with where it sits in the message. */
export type Item = ({ kind: 'w'; word: string } | Term) & Span;

export interface Scope {
  /** The message as sent, trimmed, without closing punctuation. */
  text: string;
  items: Item[];
  /** Terms as "@d3", words as themselves: "fill @d0 @s1". */
  shape: string;
  /** Every date the message names, or the week on screen when it names none. Questions read these. */
  dates: IsoDate[];
  datesNamed: boolean;
  shifts: Shift[] | null;
  roles: Role[] | null;
  people: number;
}

const WEEKDAY = '(mon|tue|wed|thu|fri|sat|sun)(?:day|s|sday|nesday|r|rs|rsday|urday)?';
const MONTH =
  '(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)';
const NUMBERS = 'zero one two three four five six seven eight nine ten eleven twelve'.split(' ');
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

/** Words that mean "leave part of this out", which no operation can express. */
const EXCEPT =
  /^(except|excluding|besides|minus|skip|skipping|without|unless)$|^(other than|apart from|aside from|but not|not including|leave out|leaving out)$/;

/** Words that put a bound on a number, which a staffing total can't hold. */
const BOUND =
  /^(?:at least|at most|more than|less than|fewer than|up to|no more than|no less than|no fewer than|a minimum of|a maximum of|minimum|maximum|min|max|or more|or fewer|or less|or so|about|around|roughly|approximately|<|>|≤|≥)$/;

const weekdayIndex = (word: string): Weekday =>
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(word.slice(0, 3)) + 1;
const monthIndex = (word: string): number =>
  MONTHS.findIndex((m) => m.toLowerCase() === word.slice(0, 3)) + 1;
const pad = (n: number) => String(n).padStart(2, '0');

/** Whether "2026-02-30" is on the calendar. */
const real = (date: string) => {
  const parsed = new Date(`${date}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().startsWith(date)
  );
};

/** A month and day with no year: the one nearest the week on screen. */
function monthDay(month: number, day: number, near: IsoDate, year?: number): IsoDate {
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Ask(`${month}/${day} isn't a date.`);
  if (year !== undefined && (year < 1000 || year > 9999)) throw new Ask(`Which year do you mean by ${year}?`);
  const base = Number(near.slice(0, 4));
  const options = (year ? [year] : [base - 1, base, base + 1]).map((y) => `${y}-${pad(month)}-${pad(day)}`);
  const best = nearest(options, near);
  if (!best) throw new Ask(`${MONTHS[month - 1]} ${day} isn't a date.`);
  return best;
}

/** The real date among `options` closest to `near`. */
function nearest(options: string[], near: IsoDate): IsoDate | undefined {
  const distance = (d: IsoDate) => Math.abs(dayNumber(d) - dayNumber(near));
  return options.filter(real).sort((a, b) => distance(a) - distance(b))[0];
}

/** "the 19th": the 19th nearest the week on screen. */
function dayOfMonth(day: number, near: IsoDate): IsoDate {
  const [y, m] = near.split('-').map(Number) as [number, number];
  const options = [-1, 0, 1].map((offset) => {
    const month = ((m - 1 + offset + 12) % 12) + 1;
    const year = y + Math.floor((m - 1 + offset) / 12);
    return `${year}-${pad(month)}-${pad(day)}`;
  });
  const best = nearest(options, near);
  if (!best) throw new Ask(`No month has a day ${day}.`);
  return best;
}

const exact = (dates: IsoDate[]): Extract<Term, { kind: 'd' }> => ({
  kind: 'd',
  how: 'exact',
  dates,
  weekdays: [...new Set(dates.map(weekdayOf))],
});
const every = (weekdays: Weekday[]): Term => ({ kind: 'd', how: 'every', dates: [], weekdays });

/** Where a piece sits in the message. */
interface Span {
  start: number;
  end: number;
}
type Token = Span & { word: string };

/** Anything one matcher found at a position: terms and plain words in order, and how many tokens it used. */
type Found = (Term | { kind: 'w'; word: string })[];

type Matcher = [RegExp, (m: RegExpExecArray, ctx: Context, span: () => Span) => Found];

/** A question whose choices are the message with this span replaced. */
interface Alternatives {
  text: string;
  span: Span;
  options: string[];
}
class Ambiguous extends Error {
  constructor(readonly alternatives: Alternatives) {
    super(alternatives.text);
  }
}

/** A date as a term, checked against the weekday said with it. */
function dated(said: string | undefined, date: IsoDate): Found {
  const named = said && weekdayIndex(said);
  if (named && named !== weekdayOf(date)) {
    throw new Ask(
      `${formatDay(date).slice(4)} is a ${WEEKDAY_NAMES[weekdayOf(date) - 1]}, not a ${WEEKDAY_NAMES[named - 1]}.`,
    );
  }
  return [exact([date])];
}

const MATCHERS: Matcher[] = [
  // Phrases that read as one word.
  [/^(?:a |the )?personal days?/, () => [{ kind: 'w', word: 'personal' }]],
  [/^(?:the |a )?(?:days? off|time off)/, () => [{ kind: 'w', word: 'off' }]],
  [/^sick days?/, () => [{ kind: 'w', word: 'sick' }]],
  [/^(?:a |per |each )day(?! shift)/, () => [every(ALL_DAYS)]],

  // Dates
  [
    /^(\d{4})-(\d{2})-(\d{2})/,
    (m) => {
      if (!real(m[0])) throw new Ask(`${m[0]} isn't a date.`);
      return [exact([m[0]])];
    },
  ],
  [
    new RegExp(`^(?:${WEEKDAY} (?:, )?)?${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?: (?:, )?(\\d{4}))?`),
    (m, ctx) => {
      const date = monthDay(monthIndex(m[2] ?? ''), Number(m[3]), ctx.week, m[4] ? Number(m[4]) : undefined);
      return dated(m[1], date);
    },
  ],
  [
    new RegExp(`^(?:${WEEKDAY} (?:, )?)?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?`),
    (m, ctx) => {
      const year = m[4] ? Number(m[4].length === 2 ? `20${m[4]}` : m[4]) : undefined;
      if (m[4]?.length === 3) throw new Ask(`Which year do you mean by ${m[4]}?`);
      return dated(m[1], monthDay(Number(m[2]), Number(m[3]), ctx.week, year));
    },
  ],
  [
    new RegExp(`^(?:${WEEKDAY} )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)`),
    (m, ctx) => dated(m[1], dayOfMonth(Number(m[2]), ctx.week)),
  ],
  [/^day after tomorrow/, (_m, ctx) => [exact([addDays(ctx.today, 2)])]],
  [/^(?:today|tomorrow|tmrw|yesterday)/, (m, ctx) => [exact([addDays(ctx.today, OFFSET[m[0]] ?? 0)])]],
  [/^tonight/, (_m, ctx) => [exact([ctx.today]), { kind: 's', shift: 'night' }]],
  [
    /^(?:this|the|next|last|previous|following) week(?:end)?(?! of)|^(?:the )?weekend/,
    (m, ctx, span) => {
      const [which = 'the'] = m[0].split(' ');
      const offset = { next: 7, last: -7, previous: -7, following: 7 }[which] ?? 0;
      if (m[0].endsWith('weekend')) {
        if (which === 'the' || which === 'weekend')
          return [{ kind: 'd', how: 'weekday', dates: [], weekdays: [6, 7] }];
        // "Next weekend" could be the coming one or the one after, as "next Saturday" could.
        if (which === 'next') {
          const options = [5, 12]
            .map((d) => addDays(ctx.week, d))
            .map((sat) => `${formatDay(sat)} and ${formatDay(addDays(sat, 1))}`);
          throw new Ambiguous({ text: `Which weekend: ${options.join(', or ')}?`, span: span(), options });
        }
        const sat = addDays(ctx.week, 5 + offset);
        return [exact([sat, addDays(sat, 1)])];
      }
      return [{ kind: 'd', how: 'week', dates: weekDates(addDays(ctx.week, offset)), weekdays: ALL_DAYS }];
    },
  ],
  [
    new RegExp(`^next ${WEEKDAY}(?!s)`),
    (m, ctx, span) => {
      const thisOne = addDays(ctx.week, weekdayIndex(m[1] ?? '') - 1);
      const options = [thisOne, addDays(thisOne, 7)].map(formatDay);
      throw new Ambiguous({ text: `Do you mean ${listOf(options, 'or')}?`, span: span(), options });
    },
  ],
  [new RegExp(`^this ${WEEKDAY}`), (m, ctx) => [exact([addDays(ctx.week, weekdayIndex(m[1] ?? '') - 1)])]],

  // Repeating days
  [/^(?:on |every |all )?weekends/, () => [every([6, 7])]],
  [/^(?:on |every )?weekdays?(?! shift)/, () => [every([1, 2, 3, 4, 5])]],
  [/^(?:on |every )?weeknights?/, () => [every([1, 2, 3, 4, 5]), { kind: 's', shift: 'night' }]],
  [
    /^(?:every (?:single )?day|each day|daily|all week|7 days a week|seven days a week)/,
    () => [every(ALL_DAYS)],
  ],
  [
    /^(?:every|each) (night|evening|morning)|^nightly/,
    (m) => [
      every(ALL_DAYS),
      { kind: 's', shift: m[1] === 'evening' ? 'evening' : m[1] === 'morning' ? 'day' : 'night' },
    ],
  ],
  [new RegExp(`^(?:every|each) ${WEEKDAY}`), (m) => [every([weekdayIndex(m[1] ?? '')])]],
  [
    /^(?:on )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)s(?= |$)/,
    (m) => [every([weekdayIndex(m[1] ?? '')])],
  ],
  [
    new RegExp(`^${WEEKDAY}`),
    (m) => [{ kind: 'd', how: 'weekday', dates: [], weekdays: [weekdayIndex(m[1] ?? '')] }],
  ],

  // Shifts, roles, skills, counts
  [/^(?:day|morning|am|a\.m)(?: shifts?)?|^(?:days|mornings)/, () => [{ kind: 's', shift: 'day' }]],
  [
    /^(?:evening|afternoon|pm|p\.m|swing)(?: shifts?)?|^(?:evenings|afternoons)/,
    () => [{ kind: 's', shift: 'evening' }],
  ],
  [
    /^(?:night|overnight|noc|graveyard)(?: shifts?)?|^(?:nights|overnights|nocs)/,
    () => [{ kind: 's', shift: 'night' }],
  ],
  [
    /^(?:med ?techs?|medtechs?|medication (?:techs?|aides?)|med aides?)/,
    () => [{ kind: 'r', role: 'MED_TECH' }],
  ],
  [/^(?:rns?|registered nurses?)/, () => [{ kind: 'r', role: 'RN' }]],
  [/^(?:lpns?|lvns?|(?:licensed )?practical nurses?)/, () => [{ kind: 'r', role: 'LPN' }]],
  [
    /^(?:cnas?|aides?|nurse(?:'s)? aides?|nursing assistants?|caregivers?)/,
    () => [{ kind: 'r', role: 'CNA' }],
  ],
  [
    /^nurses?/,
    (m, _ctx, span) => {
      const s = m[0].endsWith('s') ? 's' : '';
      throw new Ambiguous({
        text: `Do you mean RN${s} or LPN${s}?`,
        span: span(),
        options: [`RN${s}`, `LPN${s}`],
      });
    },
  ],
  [/^memory[- ]care/, () => [{ kind: 'k', skill: 'memory_care' }]],
  [/^(?:med(?:ication)?[- ]pass)/, () => [{ kind: 'k', skill: 'med_pass' }]],
  [/^\d{1,2}(?![\d/])/, (m) => [{ kind: 'c', count: Number(m[0]) }]],
  [new RegExp(`^(?:${NUMBERS.join('|')})`), (m) => [{ kind: 'c', count: NUMBERS.indexOf(m[0]) }]],
];
const OFFSET: Record<string, number> = { today: 0, tomorrow: 1, tmrw: 1, yesterday: -1 };

/** Names as the calendar shows them and as people say them: "Maria Garcia", "Maria G.", "Maria", "Garcia". */
function nameIndex(staff: readonly Staff[]): Map<string, Staff[]> {
  const index = new Map<string, Staff[]>();
  const add = (key: string, s: Staff) => {
    const list = index.get(key) ?? [];
    if (!list.includes(s)) index.set(key, [...list, s]);
  };
  for (const s of staff) {
    const parts = normalize(s.name).split(' ');
    const [first = '', last = ''] = [parts[0], parts.at(-1)];
    add(parts.join(' '), s);
    add(`${first} ${last[0] ?? ''}`, s);
    add(first, s);
    add(last, s);
  }
  return index;
}

/** Abbreviations that end in a period without ending a sentence. */
const ABBREVIATION = new RegExp(`^(?:${WEEKDAY}|${MONTH}|a\\.m|p\\.m|st|nd|rd|th|dr|mr|mrs|ms|[a-z])$`);

/**
 * Words, numbers and the marks that carry meaning: "&", "+", comparisons, commas
 * and sentence breaks. A period followed by a capital ends a sentence unless it
 * closes an abbreviation like "Dec." or "Maria G.".
 */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const t = text.toLowerCase();
  for (const m of t.matchAll(/\d{4}-\d{2}-\d{2}|[\p{L}\p{N}'./]+(?:-[\p{L}][\p{L}'.]*)*|[-&,;+<>≤≥]/gu)) {
    let word = m[0].replace(/\.+$/, '');
    const end = m.index + m[0].length;
    const next = text.slice(end).match(/^\s+(\S)/)?.[1];
    if (word !== m[0] && next && /\p{Lu}/u.test(next) && !ABBREVIATION.test(word)) {
      if (word) tokens.push({ word, start: m.index, end: m.index + word.length });
      tokens.push({ word: '.', start: end - 1, end });
      continue;
    }
    if (/[^']'s$/.test(word)) {
      tokens.push({ word: word.slice(0, -2), start: m.index, end: end - 2 });
      word = "'s";
      tokens.push({ word, start: end - 2, end });
      continue;
    }
    if (word === '+') word = 'plus';
    if (word) tokens.push({ word, start: m.index, end });
  }
  return tokens;
}

/** Splits a message into terms and words. Throws Ask or Ambiguous for what it can't pin down. */
function lex(text: string, ctx: Context, staff: readonly Staff[]): Item[] {
  const tokens = tokenize(text.replace(/[’‘]/g, "'").replace(/[–—]/g, '-'));
  const names = nameIndex(staff);
  const items: Item[] = [];
  let i = 0;
  while (i < tokens.length) {
    const rest = tokens
      .slice(i)
      .map((tk) => tk.word)
      .join(' ');
    const at = (n: number): Span => ({ start: tokens[i]?.start ?? 0, end: tokens[i + n - 1]?.end ?? 0 });
    let used = 0;
    for (const [pattern, found] of MATCHERS) {
      const m = new RegExp(`(?:${pattern.source})(?= |$)`).exec(rest);
      if (!m) continue;
      used = m[0].split(' ').length;
      const span = at(used);
      for (const f of found(m as RegExpExecArray, ctx, () => span)) items.push({ ...f, ...span });
      break;
    }
    if (!used) {
      for (const n of [2, 1]) {
        const words = tokens.slice(i, i + n);
        // A name is words only: ", Lily Chen" is a comma, then the name.
        if (words.some((tk) => !/^\p{L}/u.test(tk.word))) continue;
        const key = normalize(words.map((tk) => tk.word).join(' '));
        const found = tokens.length >= i + n ? names.get(key) : undefined;
        if (!found) continue;
        const span = at(n);
        if (found.length > 1) {
          const options = found.map((s) => s.name);
          const text = `Which ${key.replace(/\b\w/g, (c) => c.toUpperCase())}: ${listOf(options, 'or')}?`;
          throw new Ambiguous({ text, span, options });
        }
        items.push({ kind: 'n', staff: found, ...span });
        used = n;
        break;
      }
    }
    if (!used) {
      const token = tokens[i];
      if (token) items.push({ kind: 'w', word: token.word, start: token.start, end: token.end });
      used = 1;
    }
    i += used;
  }
  return mergeRanges(items, ctx);
}

const RANGE = /^(through|thru|to|until|till|-)$/;

/** "Friday through Sunday", "12/19 - 12/21", "Dec 14 - 20" and "week of Dec 21" each become one term. */
function mergeRanges(items: Item[], ctx: Context): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const [a, link, b] = [items[i], items[i + 1], items[i + 2]];
    if (!a) continue;
    if (a.kind === 'w' && a.word === 'week' && link?.kind === 'w' && link.word === 'of' && b?.kind === 'd') {
      const start = weekStartOf(b.dates[0] ?? addDays(ctx.week, (b.weekdays[0] ?? 1) - 1));
      out.push({
        kind: 'd',
        how: 'week',
        dates: weekDates(start),
        weekdays: ALL_DAYS,
        start: a.start,
        end: b.end,
      });
      i += 2;
      continue;
    }
    if (a.kind === 'd' && link?.kind === 'w' && RANGE.test(link.word) && b) {
      const from =
        a.how === 'exact' && a.dates.length === 1
          ? a.dates[0]
          : a.how === 'weekday' && a.weekdays.length === 1
            ? addDays(ctx.week, (a.weekdays[0] ?? 1) - 1)
            : null;
      let to: IsoDate | null = null;
      if (from && b.kind === 'd' && b.how === 'exact' && b.dates.length === 1) to = b.dates[0] ?? null;
      if (from && b.kind === 'd' && b.how === 'weekday' && b.weekdays.length === 1) {
        to = addDays(from, ((b.weekdays[0] ?? 1) - weekdayOf(from) + 7) % 7);
      }
      if (from && b.kind === 'c' && a.how === 'exact') to = monthDay(Number(from.slice(5, 7)), b.count, from);
      if (from && to) {
        if (to < from) throw new Ask(`${formatDay(to)} comes before ${formatDay(from)}.`);
        out.push({
          ...exact(daysFrom(from, to)),
          how: a.how === 'weekday' && b.kind === 'd' && b.how === 'weekday' ? 'weekday' : 'exact',
          start: a.start,
          end: b.end,
        });
        i += 2;
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

const FILLER =
  /(?<=^| )(?:thank you|thanks|for me|if you can|when you can|please|pls|plz|kindly|the|ok|okay|hey|hi|um|uh)(?= |$)/g;

function placeholder(item: Item, index: number): string {
  return item.kind === 'w' ? item.word : `@${item.kind}${index}`;
}

/** The message with one span replaced by each option. */
function replacing(text: string, span: Span, options: string[]): Choice[] {
  return options.map((option) => ({
    label: option,
    message: `${text.slice(0, span.start)}${option}${text.slice(span.end)}`.replace(/\s+/g, ' ').trim(),
  }));
}

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

/**
 * The dates some date terms name together: a week intersected with weekdays,
 * calendar dates and ranges as said. With none, the week on screen.
 */
export function datesIn(
  items: readonly Item[],
  ctx: Context,
): { dates: IsoDate[]; named: boolean; specific: boolean } {
  const dateTerms = items.flatMap((x) => (x.kind === 'd' ? [x] : []));
  const weeks = uniq(dateTerms.filter((d) => d.how === 'week').map((d) => d.dates[0] ?? ''));
  if (weeks.length > 1) throw new Ask(`Which week: ${listOf(weeks.map(formatWeek), 'or')}?`);
  const [week] = weeks;
  const days = dateTerms.filter((d) => d.how !== 'week');
  const base = week ?? ctx.week;
  const dates = uniq(
    days.flatMap((d) => {
      // A weekday range ("Friday through Sunday") moves with the week it's in.
      if (d.how === 'weekday' && d.dates.length) {
        return d.dates.map((x) => addDays(x, dayNumber(base) - dayNumber(ctx.week)));
      }
      if (d.how !== 'exact') return weekDates(base).filter((x) => d.weekdays.includes(weekdayOf(x)));
      if (week) {
        const outside = d.dates.find((x) => weekStartOf(x) !== week);
        if (outside) throw new Ask(`${formatDay(outside)} isn't in ${formatWeek(week)}.`);
      }
      return d.dates;
    }),
  ).sort();
  return {
    dates: days.length ? dates : weekDates(base),
    named: dateTerms.length > 0,
    specific: dateTerms.some((d) => d.how === 'exact' || d.how === 'week'),
  };
}

/** Reads what a message names. Throws Ask when part of it can't be pinned down. */
export function readScope(message: string, ctx: Context, staff: readonly Staff[]): Scope {
  const text = message
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.!?]+$/, '');
  let items: Item[];
  try {
    items = lex(text, ctx, staff);
  } catch (error) {
    if (error instanceof Ambiguous) {
      const { span, options } = error.alternatives;
      throw new Ask(error.alternatives.text, replacing(text, span, options));
    }
    throw error;
  }
  for (let i = 0; i < items.length; i++) {
    for (const n of [3, 2, 1]) {
      const run = items.slice(i, i + n);
      if (run.length < n || run.some((x) => x.kind !== 'w')) continue;
      const phrase = run.map((x) => (x.kind === 'w' ? x.word : '')).join(' ');
      const span = { start: run[0]?.start ?? 0, end: run.at(-1)?.end ?? 0 };
      if (EXCEPT.test(phrase)) {
        throw new Ask(
          `I can't leave part of a request out ("${phrase}"). Send just the days, shifts or roles you want, one range at a time.`,
        );
      }
      const count = [items[i - 1], items[i + n]].find((x) => x?.kind === 'c');
      if (BOUND.test(phrase) && count) {
        const exactly = replacing(text, span, ['']).map((c) => ({ label: c.message, message: c.message }));
        throw new Ask(
          `Staffing totals are exact, so I can't use "${phrase}". Send the number you want.`,
          exactly,
        );
      }
    }
    // "Saturday or Sunday", "Maria or Ava": either could be meant, so it's a question.
    const [a, or, b] = [items[i], items[i + 1], items[i + 2]];
    if (a && b && a.kind !== 'w' && a.kind === b.kind && or?.kind === 'w' && or.word === 'or') {
      const options = [a, b].map((x) => text.slice(x.start, x.end));
      throw new Ask(
        `Which do you mean: ${listOf(options, 'or')}?`,
        replacing(text, { start: a.start, end: b.end }, options),
      );
    }
  }

  const { dates, named } = datesIn(items, ctx);
  const of = <K extends 's' | 'r'>(kind: K) =>
    items.flatMap((x) => (x.kind === kind ? [x] : [])) as Extract<Term, { kind: K }>[];
  const shifts = uniq(of('s').map((x) => x.shift));
  const roles = uniq(of('r').map((x) => x.role));
  return {
    text,
    items,
    shape: items.map(placeholder).join(' ').replace(FILLER, '').replace(/\s+/g, ' ').trim(),
    dates,
    datesNamed: named,
    shifts: shifts.length ? shifts : null,
    roles: roles.length ? roles : null,
    people: items.filter((x) => x.kind === 'n').length,
  };
}

/** The term a placeholder like "@d3" stands for. */
export function termAt(scope: Scope, placeholderText: string): Item | undefined {
  const index = Number(/@[a-z](\d+)/.exec(placeholderText)?.[1]);
  return Number.isNaN(index) ? undefined : scope.items[index];
}

/** Every term the placeholders in a matched piece of shape stand for. */
export function termsIn(scope: Scope, piece: string | undefined): Item[] {
  return [...(piece ?? '').matchAll(/@[a-z]\d+/g)].flatMap((m) => {
    const item = termAt(scope, m[0]);
    return item ? [item] : [];
  });
}
