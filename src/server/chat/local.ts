import { addDays, dayNumber, formatDates, formatDay } from '../../domain/dates';
import {
  ROLE_LABEL,
  ROLES,
  SHIFTS,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  type IsoDate,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type Weekday,
} from '../../domain/model';
import { listOf } from '../../domain/text';
import { WEEKDAYS, type Context, type OperationName } from '../operations';
import type { Choice } from '../../domain/api';
import { Ask, readScope, termsIn, type Item, type Scope } from './scope';

/**
 * The interpreter that runs with no API key: a small grammar over the terms
 * `readScope` found. A command has to account for every scheduling word in the
 * message, so "Fill next week except Friday" or a stray number is a question
 * back, never a bigger change. The same reading decides whether a message is a
 * command at all, for both interpreters.
 */

export type Interpretation =
  { kind: 'call'; name: OperationName; input: unknown } | { kind: 'reply'; text: string; choices?: Choice[] };

export type Intent = 'command' | 'question' | 'negated';

export interface Reading {
  intent: Intent;
  scope: Scope;
  /** What the local interpreter makes of the message. */
  local: Interpretation;
}

export const HINT =
  'I didn\'t catch that. Try "Fill all open shifts", "Maria called out sick Saturday" or "Weekends need 3 CNAs on day shift".';
const READ_HINT =
  'I can answer who\'s working, who can cover and what\'s open, like "Who\'s working Friday evening?" or "Can Lily cover for Maria Saturday?"';

const call = (name: OperationName, input: unknown): Interpretation => ({ kind: 'call', name, input });

// Grammar pieces, over the shape: terms as "@d3", words as typed.

const RESERVED = [
  'and|or|with|on|for|to|off|from|at|in|this|next|last|a|an|his|her|their|its|it|them|him|she|he|they|we|you|i|me|my|our',
  'is|was|will|has|had|be|out|sick|can|could|would|should|cover|covers|take|takes|work|works|swap|switch|trade',
  'give|put|move|fill|who|what|replace|have|let|get|as|shift|shifts|nobody|someone|anyone|everyone|somebody|anybody',
].join('|');
const N = `(@n\\d+|(?!(?:${RESERVED})(?: |$))[a-z][a-z'-]*)`;
const D = '@d\\d+(?: (?:(?:and|or|&|on|in|of|for) )?@d\\d+)*';
const S = '@s\\d+';
const R = '@r\\d+';
const ON = '(?:(?:on|for|from|in|at|starting) )?';
const WHEN = `${ON}(?:${D}(?: ${ON}${S})?|${S} ${ON}${D})(?: shift)?`;
const DOING =
  '(?:cover|covers|covering|take|takes|taking|pick up|picks up|picking up|work|works|working|fill in|fills in|step in|steps in)';
const FOR_THEM = `(?: (?:for (?:her|him|them|it|${N})|(?:her|his|their) shifts?|it|them|in|instead))?`;
const ASKS = '(?:and |then |with |so |but )?(?:have |let |get |ask |make |put )?';
const COVER = ` ${ASKS}(?<cover>${N})(?: (?:to|can|will|should|is going to))? ${DOING}${FOR_THEM}`;
const OUT = [
  "(?:(?:has|had|is|was|'s|will be|just) )?(?:called|calls|call) (?:out|in|off)(?: sick)?",
  "(?:is|was|'s|will be|is going to be) (?:out|off|away|sick|unavailable|ill)(?: sick| on (?:pto|vacation|leave)| pto| personal)?",
  'out sick|(?:is )?(?:sick|ill)',
  "(?:can't|cannot|can not|won't|will not) (?:come in|make it|work|be in|be there|be coming in)",
  "(?:isn't|is not|not|won't be|will not be) coming in",
  "(?:is|'s) on (?:pto|vacation|leave|personal)",
  '(?:has|took|is taking|needs|wants|requested|asked for|gets|is using|will take) (?:a )?(?:pto|vacation|leave|personal|sick|off)',
].join('|');

type Groups = Partial<Record<string, string>>;
type Build = (g: Groups, scope: Scope, ctx: Context) => Interpretation;

const COMMANDS: [string, Build][] = [];
const command = (pattern: string, build: Build) => COMMANDS.push([pattern, build]);

function swap(g: Groups, scope: Scope): Interpretation {
  const [first, second] = [nameIn(scope, g.a), nameIn(scope, g.b)];
  const date = oneDate(scope, `Which day should ${first} and ${second} swap?`);
  return call('swap', { first, second, date });
}
command(
  `^(?:swap|switch|trade)(?: shifts)? (?<a>${N}) (?:and|with|&) (?<b>${N})(?: shifts)?(?: ${WHEN})?$`,
  swap,
);
command(`^(?<a>${N}) (?:and|&) (?<b>${N}) (?:swap|switch|trade)(?: shifts)?(?: ${WHEN})?$`, swap);

function callout(g: Groups, scope: Scope, ctx: Context): Interpretation {
  const staff = nameIn(scope, g.who);
  const words = scope.items.flatMap((i) => (i.kind === 'w' ? [i.word] : []));
  const kind = words.includes('personal')
    ? 'personal'
    : words.some((w) => /^(pto|vacation|leave|off|away)$/.test(w))
      ? 'pto'
      : 'sick';
  if (!scope.datesNamed) {
    const options = [ctx.today, addDays(ctx.today, 1)].map(formatDay);
    throw new Ask(
      `Which day is ${staff} out? Today is ${formatDay(ctx.today)}.`,
      options.map((o) => ({ label: o, message: `${scope.text} ${o}` })),
    );
  }
  const runs = runsOf(scope.dates);
  if (runs.length > 1) {
    throw new Ask(
      'Send one run of days at a time.',
      dateChoices(
        scope,
        runs.map((r) => formatDates(r)),
      ),
    );
  }
  const [start = '', end] = [scope.dates[0], scope.dates.at(-1)];
  const cover = g.cover ? { cover: nameIn(scope, g.cover) } : {};
  return call('callout', { staff, start, ...(end !== start ? { end } : {}), kind, ...cover });
}
command(
  `^(?:mark |log )?(?<who>${N}) (?:${OUT})(?:(?: (?:on|for|from|starting))? ${WHEN})?(?:${COVER})?$`,
  callout,
);
command(
  `^(?<who>${N}) (?:needs|wants|requested|asked for|has|is taking|took|gets|will take) ${WHEN} off(?:${COVER})?$`,
  callout,
);
command(`^give (?<who>${N}) ${WHEN} off$`, callout);
command(
  `^(?:mark|log) (?<who>${N}) (?:as )?(?:out|off|sick)(?: sick| on pto| pto| personal)?(?: ${WHEN})?(?:${COVER})?$`,
  callout,
);

function replace(g: Groups, scope: Scope): Interpretation {
  const staff = nameIn(scope, g.who ?? g.whose);
  const date = oneDate(scope, `Which day is that for ${staff}?`);
  const [shift] = shiftsIn(scope, g.when);
  const replacement = g.to ? { replacement: nameIn(scope, g.to) } : {};
  return call('replace', { staff, date, ...(shift ? { shift } : {}), ...replacement });
}
const TAKER = ` ${ASKS}(?<to>${N})(?: (?:to|can|will|should))?(?: (?:${DOING}|on it|instead|in))?${FOR_THEM}`;
command(`^give (?<who>${N}) 's (?:shift )?(?<when>${WHEN}) to (?<to>${N})$`, replace);
command(
  `^(?:take|pull|remove|drop|bump) (?<who>${N}) off(?: of)?(?: (?:her|his|their))?(?: shift)? (?<when>${WHEN})(?:${TAKER})?$`,
  replace,
);
command(`^replace (?<who>${N}) (?<when>${WHEN})(?: with (?<to>${N}))?$`, replace);
command(`^replace (?<who>${N}) with (?<to>${N}) (?<when>${WHEN})$`, replace);
command(
  `^${ASKS}(?<to>${N})(?: (?:will|can|should|is going to|to))? ${DOING} (?:for (?<who>${N})|(?<whose>${N}) 's(?: shift)?) (?<when>${WHEN})$`,
  replace,
);
command(
  `^${ASKS}(?<to>${N})(?: (?:will|can|should|is going to|to))? ${DOING} (?<when>${WHEN}) for (?<who>${N})$`,
  replace,
);

const BACKFILL = ` ${ASKS}(?<backfill>${N})(?: to)? (?:${DOING}|on)(?: (?:his|her|their|old|it|for (?:him|her|them)))*(?: (?:${S}|shift|spot|post))*`;
command(
  `^(?:put|assign|schedule|book|move|place|add|slot|switch) (?<who>${N}) (?:on|to|for|onto|into|in|at)(?: (?<when>${WHEN}))?(?: as (?:an? )?(?<role>${R})| (?<role2>${R}))?(?:${BACKFILL})?$`,
  (g, scope) => {
    const staff = nameIn(scope, g.who);
    const date = oneDate(scope, `Which day should ${staff} work?`);
    const [shift, ...more] = shiftsIn(scope, g.when);
    if (!shift || more.length) {
      throw new Ask(
        `Which shift should ${staff} work: day, evening or night?`,
        SHIFTS.map((s) => ({ label: s, message: `${scope.text} ${s}` })),
      );
    }
    const [role] = termsIn(scope, g.role ?? g.role2).flatMap((t) => (t.kind === 'r' ? [t.role] : []));
    const backfill = g.backfill ? { backfill: nameIn(scope, g.backfill) } : {};
    return call('assign', { staff, date, shift, ...(role ? { role } : {}), ...backfill });
  },
);

const FILL_WORD =
  "(?:@d\\d+|@s\\d+|@r\\d+|open|all|any|every|shifts?|posts?|gaps?|holes?|openings?|spots?|slots?|positions?|unfilled|remaining|empty|uncovered|vacancies|vacant|on|for|in|of|at|and|&|with|up|out|schedule|draft|rest|everything|it|them|left|still|that|are|is|only|just|week's|whole|entire|people)";
command(
  `^(?:(?:auto )?fill|autofill|auto-fill|refill|staff|cover|backfill|schedule)(?: ${FILL_WORD})*$`,
  (_g, scope, ctx) => fill(scope, ctx),
);

function fill(scope: Scope, ctx: Context): Interpretation {
  const dates = scope.dates;
  const [start = ctx.week, end = start] = [dates[0], dates.at(-1)];
  const span = dayNumber(end) - dayNumber(start) + 1;
  const weekdays = [...new Set(dates.map((d) => WEEKDAYS[(dayNumber(d) + 3) % 7]))];
  return call('fill', {
    start,
    ...(end !== start ? { end } : {}),
    ...(dates.length < span ? { weekdays } : {}),
    ...(scope.shifts ? { shifts: scope.shifts } : {}),
    ...(scope.roles ? { roles: scope.roles } : {}),
  });
}

// Coverage rules: "Weekends need 3 CNAs on day shift, 1 with memory care, and 1 RN on nights".

const COVERAGE_WORD =
  /^(?:need|needs|needed|should|have|has|get|gets|require|requires|required|want|wants|we|us|our|to|on|for|at|of|in|set|make|it|staff|staffing|staffed|shift|shifts|and|plus|then|&|,|total|each|per|with|them|who|certified|holding|hold|be|is|are|all|those|only|just|once|this|time|post|posts|people|a|an|least|let's|lets|can|you|i|in|cover|covered)$/;
const RELATIVE =
  /(?:^| )(?:more|extra|another|additional|fewer|less|add|increase|decrease|reduce|bump|drop|raise|lower|by)(?= |$)/;
const FILL_THEM =
  / (?:(?:and|then|&|,) )*fill(?: (?:them|those|it|in|up|gaps|openings|open|shifts|posts|that))*$/;

interface Target {
  weekdays: Weekday[];
  shifts: Shift[];
  role: Role | null;
  total: number;
  skilled: { skill: Skill; count: number } | null;
}

function coverage(scope: Scope): Interpretation | null {
  const fillToo = FILL_THEM.test(scope.shape);
  const shape = scope.shape.replace(FILL_THEM, '');
  const tokens = shape.split(' ');
  if (
    !tokens.some((t) => t.startsWith('@c')) ||
    !tokens.every((t) => /^@[dsrck]\d+$/.test(t) || COVERAGE_WORD.test(t))
  ) {
    return null;
  }
  // Clauses split at conjunctions, then before every count: each piece with a count is one target.
  const parts: Item[][] = [[]];
  for (const token of tokens) {
    if (/^(?:and|plus|then|&|,)$/.test(token)) parts.push([]);
    else if (token.startsWith('@')) parts.at(-1)?.push(...termsIn(scope, token));
  }
  const pieces: Item[][] = [];
  let pending: Item[] = [];
  for (const part of parts) {
    const first = part.findIndex((i) => i.kind === 'c');
    if (first < 0) {
      (pieces.at(-1) ?? pending).push(...part);
      continue;
    }
    let lead = [...pending, ...part.slice(0, first)];
    pending = [];
    for (const item of part.slice(first)) {
      if (item.kind === 'c') {
        pieces.push([...lead, item]);
        lead = [];
      } else pieces.at(-1)?.push(item);
    }
  }

  const targets: Target[] = [];
  for (const piece of pieces) {
    const of = <K extends Item['kind']>(kind: K) =>
      piece.filter((i) => i.kind === kind) as Extract<Item, { kind: K }>[];
    const [count] = of('c');
    const roles = of('r');
    const [skill, ...moreSkills] = of('k');
    const weekdays = [...new Set(of('d').flatMap((d) => d.weekdays))];
    const shifts = [...new Set(of('s').map((s) => s.shift))];
    const previous = targets.at(-1);
    if (roles.length > 1) throw new Ask('Give one role per total, like "3 CNAs and 1 RN on nights".');
    if (moreSkills.length) throw new Ask('Give one certification per total.');
    const role = roles[0]?.role ?? null;
    if (skill && previous && (!role || role === previous.role) && !weekdays.length && !shifts.length) {
      previous.skilled = { skill: skill.skill, count: count?.count ?? 0 };
      continue;
    }
    if (skill) {
      const n = count?.count ?? 0;
      const without = `${scope.text.slice(0, skill.start)}${scope.text.slice(skill.end)}`
        .replace(/\s+/g, ' ')
        .trim();
      const label = SKILL_LABEL[skill.skill];
      throw new Ask(
        `How many of the ${n} need ${label}? Say it as a total and a certified count.`,
        [n, 1]
          .filter((x, i, all) => all.indexOf(x) === i)
          .map((x) => ({ label: `${x} with ${label}`, message: `${without}, ${x} with ${label}` })),
      );
    }
    targets.push({
      weekdays: weekdays.length ? weekdays : (previous?.weekdays ?? []),
      shifts: shifts.length ? shifts : (previous?.shifts ?? []),
      role: role ?? previous?.role ?? null,
      total: count?.count ?? 0,
      skilled: null,
    });
  }
  if (RELATIVE.test(shape)) throw new Ask('Give the total per shift, like "Friday nights need 2 RNs".');
  if (scope.specific) throw oneOff(scope);
  for (const t of targets) {
    if (!t.role) {
      throw new Ask(
        'Which role is that for: RN, LPN, CNA or Med Tech?',
        ROLES.map((r) => ({ label: ROLE_LABEL[r], message: `${scope.text} ${ROLE_LABEL[r]}s` })),
      );
    }
    if (!t.shifts.length) {
      throw new Ask(
        'Which shift is that for: day, evening or night?',
        SHIFTS.map((s) => ({ label: s, message: `${scope.text} on ${s} shift` })),
      );
    }
    if (!t.weekdays.length) {
      throw new Ask('Which days? Staffing rules repeat every week.', [
        { label: 'Every day', message: `${scope.text} every day` },
        { label: 'Weekends', message: `${scope.text} on weekends` },
      ]);
    }
  }
  const rules = targets.flatMap((t) =>
    t.shifts.map((shift) => ({
      days: t.weekdays.map((d) => WEEKDAYS[d - 1]),
      shift,
      role: t.role,
      total: t.total,
      ...(t.skilled ? { skilled: t.skilled } : {}),
    })),
  );
  return call('set_coverage', { rules, fill: fillToo });
}

/** "Saturdays", "weekends", "every day". */
function repeating(weekdays: Weekday[]): string {
  const key = [...weekdays].sort().join('');
  if (key === '67') return 'weekends';
  if (key === '12345') return 'weekdays';
  if (key === '1234567') return 'every day';
  return listOf(weekdays.map((d) => `${WEEKDAY_NAMES[d - 1]}s`));
}

/** Rules repeat weekly, so a date-specific change is refused with the weekly version to send instead. */
function oneOff(scope: Scope): Ask {
  let text = scope.text;
  const dated = scope.items.filter((i) => i.kind === 'd' && (i.how === 'exact' || i.how === 'week'));
  for (const item of [...dated].reverse()) {
    if (item.kind !== 'd') continue;
    text = `${text.slice(0, item.start)}${repeating(item.weekdays)}${text.slice(item.end)}`;
  }
  text = text
    .replace(/\b(only|just|once|this time|one time)\b/gi, '')
    .replace(/\bneeds\b/gi, 'need')
    .replace(/\s+/g, ' ')
    .trim();
  const draft = text.charAt(0).toUpperCase() + text.slice(1);
  return new Ask(
    `Staffing rules repeat every week, so I can't change ${formatDates(scope.dates)} on its own. To change it from this week on, send it as a weekly rule.`,
    [{ label: 'Draft it', message: draft }],
  );
}

// Questions: only read operations.

const QW =
  '(?:@d\\d+|@s\\d+|@r\\d+|@k\\d+|on|for|in|at|as|an?|shift|shifts|post|open|this|that|it|to|be|now|still|then|else)';
const WHOSE = `(?: for (?<absent>${N})| (?<whose>${N}) 's(?: shift)?)?`;
const QUESTIONS: [RegExp, (g: Groups, scope: Scope, ctx: Context) => Interpretation][] = [
  [
    new RegExp(
      `^(?:can|could|would|will|is|does) (?<candidate>${N})(?: be able to)? (?:cover|take|work|pick up|do|fill in|fill|be on)${WHOSE}(?: ${QW})*$`,
    ),
    (g, scope) => findCover(scope, g),
  ],
  [
    new RegExp(
      `^(?:is|would|will) (?<candidate>${N}) (?:be )?(?:free|available|able to work|able to cover|eligible)(?: to (?:cover|work|take))?${WHOSE}(?: ${QW})*$`,
    ),
    (g, scope) => findCover(scope, g),
  ],
  [
    new RegExp(
      `^who (?:else )?(?:can|could|would|might|is free to|is available to|is able to|is eligible to|'s free to|'s available to) (?:cover|take|work|pick up|fill|fill in|do)${WHOSE}(?: ${QW})*$`,
    ),
    (g, scope) => (scope.datesNamed || g.absent || g.whose ? findCover(scope, g) : listOpen(scope)),
  ],
  [
    /^(?:who|who 's|who is|who are|whos|who all)(?: all)? (?:working|on|scheduled|in|on shift|on duty|booked|here|coming in|on schedule)(?: @[ds]\d+| on| for| in| at| this| that| shift| schedule)*$|^who works(?: @[ds]\d+| on| for| in| at)*$/,
    (_g, scope, ctx) => {
      const dates = scope.datesNamed ? scope.dates : [ctx.today];
      const [start = ctx.today, end = start] = [dates[0], dates.at(-1)];
      const [shift] = scope.shifts ?? [];
      return call('who_is_working', {
        start,
        ...(end !== start ? { end } : {}),
        ...(shift ? { shift } : {}),
      });
    },
  ],
  [
    /(?:^| )(?:open|gaps?|unfilled|uncovered|holes?|short|shortages?|vacant|vacancies|understaffed|openings?)(?: |$)/,
    (_g, scope) => (scope.people.length ? { kind: 'reply', text: READ_HINT } : listOpen(scope)),
  ],
];

function findCover(scope: Scope, g: Groups): Interpretation {
  const date = oneDate(scope, 'Which day?');
  const [shift] = scope.shifts ?? [];
  const [role] = scope.roles ?? [];
  const absent = g.absent ?? g.whose;
  return call('find_cover', {
    date,
    ...(shift ? { shift } : {}),
    ...(role ? { role } : {}),
    ...(absent ? { absent: nameIn(scope, absent) } : {}),
    ...(g.candidate ? { candidate: nameIn(scope, g.candidate) } : {}),
  });
}

function listOpen(scope: Scope): Interpretation {
  const only = {
    ...(scope.shifts ? { shifts: scope.shifts } : {}),
    ...(scope.roles ? { roles: scope.roles } : {}),
  };
  if (!scope.datesNamed) return call('list_open', only);
  const [start = '', end = start] = [scope.dates[0], scope.dates.at(-1)];
  return call('list_open', { start, ...(end !== start ? { end } : {}), ...only });
}

// Helpers

function nameIn(scope: Scope, piece: string | undefined): string {
  const [term] = termsIn(scope, piece);
  if (term?.kind === 'n') return term.staff[0]?.name ?? '';
  return (piece ?? '').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function shiftsIn(scope: Scope, piece: string | undefined): Shift[] {
  return termsIn(scope, piece).flatMap((t) => (t.kind === 's' ? [t.shift] : []));
}

/** Runs of consecutive dates. */
function runsOf(dates: readonly IsoDate[]): IsoDate[][] {
  const runs: IsoDate[][] = [];
  for (const date of dates) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && dayNumber(date) - dayNumber(last) === 1) run.push(date);
    else runs.push([date]);
  }
  return runs;
}

/** The message with its dates replaced by each option. */
function dateChoices(scope: Scope, options: string[]): Choice[] {
  const dated = scope.items.filter((i) => i.kind === 'd');
  const [first, last] = [dated[0], dated.at(-1)];
  if (!first || !last || options.length > 4) return [];
  return options.map((option) => ({
    label: option,
    message: `${scope.text.slice(0, first.start)}${option}${scope.text.slice(last.end)}`,
  }));
}

function oneDate(scope: Scope, question: string): IsoDate {
  if (!scope.datesNamed) throw new Ask(question);
  const [only, ...more] = scope.dates;
  if (!only) throw new Ask(question);
  if (more.length) {
    const options = scope.dates.map(formatDay);
    throw new Ask(`Which day: ${listOf(options, 'or')}?`, dateChoices(scope, options));
  }
  return only;
}

function commandIn(shape: string, scope: Scope, ctx: Context): Interpretation | null {
  const flat = shape.replace(/ ?, ?/g, ' ').trim();
  for (const [pattern, build] of COMMANDS) {
    const m = new RegExp(pattern).exec(flat);
    if (m) return build(m.groups ?? {}, scope, ctx);
  }
  return coverage({ ...scope, shape });
}

// Intent: only a complete, affirmative command may write.

const POLITE =
  /^(?:(?:can|could|would|will) (?:you|we|u)(?: please)?|please|kindly|go ahead and|let's|lets) (.+)$/;
const QUESTION_START =
  /^(?:who|who 's|whos|what|what 's|whats|which|when|where|why|how|is|are|was|were|does|do|did|has|have|any|anyone|anybody|can|could|would|will|should|shall|may|might|isn't|aren't|doesn't|am|list|show|tell|check|find|look|explain|give me)(?: |$)/;
const TELL_ME =
  /^(?:tell me|show me|let me know|do you know|i want to know|i'd like to know|i wonder|check) /;
const HYPOTHETICAL =
  /(?:^| )(?:if|what if|suppose|supposing|hypothetically|in case|whether|would it|what would|what happens)(?: |$)/;
const IDIOMS = new RegExp(
  "(?:can't|cannot|can not|won't|will not) (?:come in|make it|work|be in|be there|be coming in)|(?:isn't|is not|not|won't be|will not be) coming in",
  'g',
);
const NEGATION = /(?:^| )(?:not|never|don't|dont|nevermind|stop|cancel|hold|forget|no need|[a-z]+n't)(?: |$)/;

function attempt(build: () => Interpretation | null): Interpretation | null {
  try {
    return build();
  } catch (error) {
    if (error instanceof Ask) return { kind: 'reply', text: error.message, choices: error.choices };
    throw error;
  }
}

/** Reads a message once: what it names, whether it may write, and what the local grammar makes of it. */
export function read(
  message: string,
  ctx: Context,
  staff: readonly Staff[],
): Reading | Extract<Interpretation, { kind: 'reply' }> {
  let scope: Scope;
  try {
    scope = readScope(message, ctx, staff);
  } catch (error) {
    if (error instanceof Ask) return { kind: 'reply', text: error.message, choices: error.choices };
    throw error;
  }
  const shape = scope.shape;
  const asked = /\?\s*$/.test(message);
  const polite = POLITE.exec(shape)?.[1];
  const looksLikeQuestion = asked || QUESTION_START.test(shape);

  if (HYPOTHETICAL.test(shape)) return { intent: 'question', scope, local: question(shape, scope, ctx) };
  if (NEGATION.test(shape.replace(IDIOMS, ' '))) {
    if (looksLikeQuestion && !polite && !/^(?:do not|don't|dont)(?: |$)/.test(shape)) {
      return { intent: 'question', scope, local: question(shape, scope, ctx) };
    }
    return { intent: 'negated', scope, local: { kind: 'reply', text: "OK, I won't change anything." } };
  }
  const politeCommand = polite ? attempt(() => commandIn(polite, scope, ctx)) : null;
  if (politeCommand) return { intent: 'command', scope, local: politeCommand };
  const statement = attempt(() => commandIn(shape, scope, ctx));
  if (looksLikeQuestion && (asked || polite || statement?.kind !== 'call')) {
    return { intent: 'question', scope, local: question(polite ?? shape, scope, ctx, statement) };
  }
  return { intent: 'command', scope, local: statement ?? leftover(scope) };
}

function question(
  shape: string,
  scope: Scope,
  ctx: Context,
  statement?: Interpretation | null,
): Interpretation {
  const q = shape.replace(TELL_ME, '');
  for (const [pattern, build] of QUESTIONS) {
    const m = pattern.exec(q);
    if (m) return attempt(() => build(m.groups ?? {}, scope, ctx)) ?? { kind: 'reply', text: READ_HINT };
  }
  if (statement?.kind === 'call') {
    return {
      kind: 'reply',
      text: "That reads like a question, so I haven't changed anything. To make the change, send it as a statement.",
      choices: [{ label: 'Draft it', message: scope.text }],
    };
  }
  return { kind: 'reply', text: READ_HINT };
}

/** Nothing matched: say what got in the way. */
function leftover(scope: Scope): Interpretation {
  const words = new Set(scope.items.flatMap((i) => (i.kind === 'w' ? [i.word] : [])));
  const pronoun = ['her', 'him', 'them', 'she', 'he', 'they'].find((p) => words.has(p));
  if (pronoun) {
    return {
      kind: 'reply',
      text: `Say who you mean by name. I read each message on its own, so I don't know who "${pronoun}" is.`,
    };
  }
  if (/^(@d\d+ ?)+$/.test(scope.shape)) {
    const when = formatDates(scope.dates);
    return {
      kind: 'reply',
      text: `I read each message on its own, so say what should happen on ${when}, like "Maria is out ${when}" or "Fill ${when}".`,
    };
  }
  if (scope.roles && RELATIVE.test(scope.shape)) {
    return { kind: 'reply', text: 'Give the total per shift, like "Friday nights need 2 RNs".' };
  }
  if (scope.items.some((i) => i.kind !== 'w')) {
    return {
      kind: 'reply',
      text: `I couldn't read all of that as one change, so I haven't changed anything. Send one change at a time, like "Fill Saturday night", "Put Kevin on Thursday evening" or "Weekends need 3 CNAs on day shift".`,
    };
  }
  return { kind: 'reply', text: HINT };
}

/** The local interpreter on its own: a reading turned into one operation call or a reply. */
export function interpret(message: string, ctx: Context, staff: readonly Staff[]): Interpretation {
  const reading = read(message, ctx, staff);
  return 'intent' in reading ? reading.local : reading;
}
