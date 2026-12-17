import {
  MONTHS,
  addDays,
  dayNumber,
  formatDates,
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
 * What a message names, read once and shared by both interpreters and the write
 * guard: the dates (a week intersected with weekdays), shifts, roles, skills,
 * counts and people. Anything it can't pin down, like "next Saturday" or
 * "nurse", is a question back with complete messages to send instead.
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
export type Item = ({ kind: 'w'; word: string } | Term) & { start: number; end: number };

export interface Scope {
  /** The message as sent, trimmed, without closing punctuation. */
  text: string;
  items: Item[];
  /** Terms as "@d3", words as themselves: "fill @d0 @s1". */
  shape: string;
  /** Every date the message names, or the week on screen when it names none. */
  dates: IsoDate[];
  datesNamed: boolean;
  /** Weekdays named in any form; null when none are. */
  weekdays: Weekday[] | null;
  /** A calendar date, a week or "only": something a weekly rule can't express. */
  specific: boolean;
  shifts: Shift[] | null;
  roles: Role[] | null;
  skills: Skill[];
  /** Headcounts: "3" in "3 CNAs". */
  counts: number[];
  /** Certified counts: "1" in "1 with memory care". */
  certified: number[];
  people: { text: string; ids: string[] }[];
}

const WEEKDAY = '(mon|tue|wed|thu|fri|sat|sun)(?:day|s|sday|nesday|r|rs|rsday|urday)?';
const MONTH =
  '(jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december)';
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
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

/** Words that mean "leave part of this out", which no operation can express. */
const EXCEPT =
  /^(except|excluding|besides|minus|skip|skipping|without|unless)$|^(other than|apart from|aside from|but not|not including|leave out|leaving out)$/;

const weekdayIndex = (word: string): Weekday =>
  ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(word.slice(0, 3)) + 1;
const monthIndex = (word: string): number =>
  MONTHS.findIndex((m) => m.toLowerCase() === word.slice(0, 3)) + 1;
const pad = (n: number) => String(n).padStart(2, '0');

/** A month and day with no year: the one nearest the week on screen. */
function monthDay(month: number, day: number, near: IsoDate, year?: number): IsoDate {
  if (month < 1 || month > 12 || day < 1 || day > 31) throw new Ask(`${month}/${day} isn't a date.`);
  const base = Number(near.slice(0, 4));
  const options = (year ? [year] : [base - 1, base, base + 1]).map((y) => `${y}-${pad(month)}-${pad(day)}`);
  const real = options.filter((d) => new Date(`${d}T00:00:00Z`).toISOString().startsWith(d));
  if (!real.length) throw new Ask(`${MONTHS[month - 1]} ${day} isn't a date.`);
  const distance = (d: IsoDate) => Math.abs(dayNumber(d) - dayNumber(near));
  return real.sort((a, b) => distance(a) - distance(b))[0] ?? near;
}

/** "the 19th": the 19th nearest the week on screen. */
function dayOfMonth(day: number, near: IsoDate): IsoDate {
  const [y, m] = near.split('-').map(Number) as [number, number];
  const options = [-1, 0, 1].map((offset) => {
    const month = ((m - 1 + offset + 12) % 12) + 1;
    const year = y + Math.floor((m - 1 + offset) / 12);
    return `${year}-${pad(month)}-${pad(day)}`;
  });
  const real = options.filter((d) => new Date(`${d}T00:00:00Z`).toISOString().startsWith(d));
  const distance = (d: IsoDate) => Math.abs(dayNumber(d) - dayNumber(near));
  const best = real.sort((a, b) => distance(a) - distance(b))[0];
  if (!best) throw new Ask(`The ${day}th isn't a date.`);
  return best;
}

const exact = (dates: IsoDate[]): Extract<Term, { kind: 'd' }> => ({
  kind: 'd',
  how: 'exact',
  dates,
  weekdays: [...new Set(dates.map(weekdayOf))],
});
const every = (weekdays: Weekday[]): Term => ({ kind: 'd', how: 'every', dates: [], weekdays });

interface Token {
  word: string;
  start: number;
  end: number;
}

/** Anything one matcher found at a position: terms and plain words in order, and how many tokens it used. */
type Found = (Term | { kind: 'w'; word: string })[];

type Matcher = [RegExp, (m: RegExpExecArray, ctx: Context, span: () => Span) => Found];
interface Span {
  start: number;
  end: number;
}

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

function checkWeekday(said: string | undefined, date: IsoDate): void {
  if (!said) return;
  const named = weekdayIndex(said);
  if (named !== weekdayOf(date)) {
    throw new Ask(
      `${formatDay(date).slice(4)} is a ${WEEKDAY_NAMES[weekdayOf(date) - 1]}, not a ${WEEKDAY_NAMES[named - 1]}.`,
    );
  }
}

const MATCHERS: Matcher[] = [
  // Phrases that read as one word.
  [/^(?:a |the )?personal days?/, () => [{ kind: 'w', word: 'personal' }]],
  [/^(?:the |a )?(?:days? off|time off)/, () => [{ kind: 'w', word: 'off' }]],
  [/^sick days?/, () => [{ kind: 'w', word: 'sick' }]],
  [/^(?:a |per |each )day(?! shift)/, () => [every(ALL_DAYS)]],

  // Dates
  [/^(\d{4})-(\d{2})-(\d{2})/, (m) => [exact([m[0]])]],
  [
    new RegExp(`^(?:${WEEKDAY} (?:, )?)?${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?: (?:, )?(\\d{4}))?`),
    (m, ctx) => {
      const date = monthDay(monthIndex(m[2] ?? ''), Number(m[3]), ctx.week, m[4] ? Number(m[4]) : undefined);
      checkWeekday(m[1], date);
      return [exact([date])];
    },
  ],
  [
    new RegExp(`^(?:${WEEKDAY} (?:, )?)?(\\d{1,2})/(\\d{1,2})(?:/(\\d{2,4}))?`),
    (m, ctx) => {
      const year = m[4] ? Number(m[4].length === 2 ? `20${m[4]}` : m[4]) : undefined;
      const date = monthDay(Number(m[2]), Number(m[3]), ctx.week, year);
      checkWeekday(m[1], date);
      return [exact([date])];
    },
  ],
  [
    new RegExp(`^(?:${WEEKDAY} )?(?:the )?(\\d{1,2})(?:st|nd|rd|th)`),
    (m, ctx) => {
      const date = dayOfMonth(Number(m[2]), ctx.week);
      checkWeekday(m[1], date);
      return [exact([date])];
    },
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
        const sat = addDays(ctx.week, 5);
        if (which === 'next') {
          const options = [sat, addDays(sat, 7)].map((d) => formatDates([d, addDays(d, 1)]));
          throw new Ambiguous({ text: `Do you mean ${listOf(options, 'or')}?`, span: span(), options });
        }
        if (which === 'this') return [exact([sat, addDays(sat, 1)])];
        return [{ kind: 'd', how: 'weekday', dates: [], weekdays: [6, 7] }];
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

function tokenize(t: string): Token[] {
  const tokens: Token[] = [];
  for (const m of t.matchAll(/\d{4}-\d{2}-\d{2}|[\p{L}\p{N}'./]+(?:-[\p{L}][\p{L}'.]*)*|[-&,;+]/gu)) {
    let word = m[0].replace(/\.+$/, '');
    let end = m.index + m[0].length;
    if (/[^']'s$/.test(word)) {
      tokens.push({ word: word.slice(0, -2), start: m.index, end: end - 2 });
      word = "'s";
      tokens.push({ word, start: end - 2, end });
      continue;
    }
    if (word === '+') word = 'plus';
    end = m.index + m[0].length;
    if (word) tokens.push({ word, start: m.index, end });
  }
  return tokens;
}

/** Splits a message into terms and words. Throws Ask or Ambiguous for what it can't pin down. */
function lex(text: string, ctx: Context, staff: readonly Staff[]): Item[] {
  const t = text.toLowerCase().replace(/[’‘]/g, "'").replace(/[–—]/g, '-');
  const tokens = tokenize(t);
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
      const m = new RegExp(`${pattern.source}(?= |$)`).exec(rest);
      if (!m) continue;
      used = m[0].split(' ').length;
      const span = at(used);
      for (const f of found(m as RegExpExecArray, ctx, () => span)) items.push({ ...f, ...span });
      break;
    }
    if (!used) {
      for (const n of [2, 1]) {
        const key = normalize(
          tokens
            .slice(i, i + n)
            .map((tk) => tk.word)
            .join(' '),
        );
        const found = tokens.length >= i + n ? names.get(key) : undefined;
        if (!found) continue;
        const span = at(n);
        if (found.length > 1) {
          throw new Ambiguous({
            text: `Which ${key.replace(/\b\w/g, (c) => c.toUpperCase())}: ${listOf(
              found.map((s) => s.name),
              'or',
            )}?`,
            span,
            options: found.map((s) => s.name),
          });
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
        const days = dayNumber(to) - dayNumber(from);
        if (days < 0) throw new Ask(`${formatDay(to)} comes before ${formatDay(from)}.`);
        const dates = Array.from({ length: days + 1 }, (_, d) => addDays(from, d));
        out.push({
          ...exact(dates),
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

/** Turns an Ambiguous into an Ask whose choices are the message with the span replaced. */
function withChoices(text: string, error: Ambiguous): Ask {
  const { span, options } = error.alternatives;
  const choices = options.map((option) => ({
    label: option,
    message: `${text.slice(0, span.start)}${option}${text.slice(span.end)}`,
  }));
  return new Ask(error.alternatives.text, choices);
}

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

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
    if (error instanceof Ambiguous) throw withChoices(text, error);
    throw error;
  }
  const words = items.flatMap((i) => (i.kind === 'w' ? [i.word] : []));
  const joined = words.join(' ');
  for (const phrase of [...words, ...words.slice(1).map((w, i) => `${words[i]} ${w}`)]) {
    if (EXCEPT.test(phrase)) {
      throw new Ask(
        `I can't leave part of a request out ("${phrase}"). Send just the days, shifts or roles you want, one range at a time.`,
      );
    }
  }

  const terms = items.flatMap((item, index) => (item.kind === 'w' ? [] : [{ ...item, index }]));
  const dateTerms = terms.flatMap((x) => (x.kind === 'd' ? [x] : []));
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
  const named = <K extends 's' | 'r' | 'k'>(kind: K) =>
    terms.flatMap((x) => (x.kind === kind ? [x] : [])) as Extract<Term, { kind: K }>[];
  const shifts = uniq(named('s').map((s) => s.shift));
  const roles = uniq(named('r').map((r) => r.role));

  return {
    text,
    items,
    shape: items.map(placeholder).join(' ').replace(FILLER, '').replace(/\s+/g, ' ').trim(),
    dates: days.length ? dates : weekDates(base),
    datesNamed: dateTerms.length > 0,
    weekdays: days.length ? uniq(days.flatMap((d) => d.weekdays)).sort() : week ? ALL_DAYS : null,
    specific:
      dateTerms.some((d) => d.how === 'exact' || d.how === 'week') ||
      /\b(only|just|once|this time|one time|one-off)\b/.test(joined),
    shifts: shifts.length ? shifts : null,
    roles: roles.length ? roles : null,
    skills: uniq(named('k').map((k) => k.skill)),
    ...counted(terms),
    people: terms.flatMap((x) =>
      x.kind === 'n' ? [{ text: text.slice(x.start, x.end), ids: x.staff.map((s) => s.id) }] : [],
    ),
  };
}

/** A count followed by a certification before any role ("1 with memory care") is a certified count. */
function counted(terms: readonly Item[]): Pick<Scope, 'counts' | 'certified'> {
  const counts: number[] = [];
  const certified: number[] = [];
  terms.forEach((term, i) => {
    if (term.kind !== 'c') return;
    const after = terms.slice(i + 1);
    const next = after.findIndex((t) => t.kind === 'c');
    const clause = next < 0 ? after : after.slice(0, next);
    const skill = clause.findIndex((t) => t.kind === 'k');
    const role = clause.findIndex((t) => t.kind === 'r');
    (skill >= 0 && (role < 0 || skill < role) ? certified : counts).push(term.count);
  });
  return { counts, certified };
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
