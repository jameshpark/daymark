import {
  addDays,
  daysFrom,
  formatDates,
  formatDay,
  formatShift,
  runsOf,
  weekdayOf,
} from '../../domain/dates';
import {
  ABSENCE_SENTENCE,
  ROLE_LABEL,
  ROLES,
  SHIFTS,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  postOf,
  type AbsenceKind,
  type IsoDate,
  type Post,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type Weekday,
} from '../../domain/model';
import { describePost, listOf, plural } from '../../domain/text';
import { WEEKDAYS, isOperation, onNow, weekdayName, type Context, type OperationName } from '../operations';
import type { Choice } from '../../domain/api';
import { Ask, datesIn, readScope, termsIn, type Item, type Scope } from './lexer';

/**
 * The interpreter that runs with no API key, reads the commands the app writes
 * itself, and stands in when the model fails: productions over the lexer's
 * terms that read a command whole or not at all. Every date, shift, role, skill,
 * count and name in the message has to land in the command, and terms named
 * clause by clause ("Monday day and Tuesday night") ask rather than combine. A
 * reading that leaves a term over is no reading: it asks.
 */

export type Interpretation =
  { kind: 'call'; name: OperationName; input: unknown } | { kind: 'reply'; text: string; choices?: Choice[] };

export type Intent = 'command' | 'question' | 'negated';

export interface Reading {
  intent: Intent;
  /** What the local interpreter makes of the message. */
  local: Interpretation;
}

export const HINT =
  'I didn\'t catch that. Try "Fill all open shifts", "Maria called out sick Saturday" or "Weekends need 3 CNAs on day shift".';
const READ_HINT =
  'I can answer who\'s working, who can cover and what\'s open, like "Who\'s working Friday evening?" or "Can Lily cover for Maria Saturday?"';

const call = (name: OperationName, input: unknown): Interpretation => ({ kind: 'call', name, input });

/**
 * A question back's button that answers only what was asked: the call keeps
 * everything else the message said, and `message` says all of it in words.
 */
function keeping(label: string, message: string, reading: Interpretation): Choice {
  return reading.kind === 'call'
    ? { label, message, call: { operation: reading.name, input: reading.input } }
    : { label, message };
}
type Reply = Extract<Interpretation, { kind: 'reply' }>;
const answer = (text: string, choices?: Choice[]): Reply => ({
  kind: 'reply',
  text,
  ...(choices && { choices }),
});
/** The optional parts a message named: an operation's input leaves out the ones it didn't. */
const given = (parts: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(parts).filter(([, value]) => Boolean(value)));

// Grammar pieces, over the shape: terms as "@d3", words as typed.

const RESERVED = [
  'and|or|with|on|for|to|off|from|at|in|this|next|last|a|an|his|her|their|its|it|them|him|she|he|they|we|you|i|me|my|our',
  'is|was|will|has|had|be|out|sick|can|could|would|should|cover|covers|take|takes|work|works|swap|switch|trade',
  'give|put|move|fill|find|who|what|replace|have|let|get|as|shift|shifts|nobody|someone|anyone|everyone|somebody|anybody',
].join('|');
const N = `(?:@n\\d+|(?!(?:${RESERVED})(?: |$))[a-z][a-z'-]*)`;
const D = '@d\\d+(?: (?:(?:and|&|on|in|of|for) )?@d\\d+)*';
const S = '@s\\d+';
const R = '@r\\d+';
const ON = '(?:(?:on|for|from|in|at|starting) )?';
const WHEN = `${ON}(?:${D}(?: ${ON}${S})?|${S} ${ON}${D})(?: shift)?`;
const DOING =
  '(?:cover|covers|covering|take|takes|taking|pick up|picks up|picking up|work|works|working|fill in|fills in|step in|steps in)';
const FOR_THEM = `(?: (?:for (?:her|him|them|it|(?<for>${N}))|(?:her|his|their) shifts?|it|them|in|instead))?`;
// "Ask" isn't here: asking someone is a message to send, not a booking (see OUTREACH).
const ASKS = '(?:and |then |with |so |but )?(?:have |let |get |make |put )?';
const COVER = ` ${ASKS}(?<cover>${N})(?: (?:to|can|will|should|is going to))? ${DOING}${FOR_THEM}`;
/** A post the message points back to: "her shift", "it", "that one". */
const REF =
  '(?:her|his|their|them|him|it|that|this)(?: (?:shift|post|spot|one|gap|opening))?|(?:the )?(?:shift|post|spot|gap|opening)';
// "Rose is out Saturday, find cover": the call-out's preview already proposes cover, so naming nobody adds nothing.
const SEEK = ` (?:(?:and|so|then|please) )*(?:(?:find|get)(?: me)? (?:someone|somebody|anyone|a cover|cover)(?: (?:to (?:cover|fill in)|in))?|(?:fill|cover) (?:${REF})|(?:auto(?:-| )?|back|re)?fill(?: (?:it|in|that|the rest))?|autofill)(?: for (?:${REF}))?`;
/** The same ask for cover in a question's words: "Lily's sick Thursday, who can cover?", "…can you find someone?". */
const SEEKING = new RegExp(
  ` (?:(?:so|and|then) )?(?:who(?: else)? (?:can|could|will|would)|(?:can|could|would) (?:you|u|someone|somebody|anyone|anybody)(?: please)?|any(?:one|body)(?: who can)?) (?:cover|fill in|take|pick up|work|find|get|help|free|available)(?: [a-z' ]+)?$`,
);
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

/** One production's match. Taking a group counts its terms as read. */
class Parts {
  private readonly read = new Set<Item>();
  constructor(
    readonly scope: Scope,
    private readonly groups: Groups,
    readonly ctx: Context,
  ) {}

  take(group: string): Item[] {
    const items = termsIn(this.scope, this.groups[group]);
    for (const item of items) this.read.add(item);
    return items;
  }

  /** The person a group names, as the roster has them, or as typed when nobody matches. */
  name(group: string): string | null {
    const piece = this.groups[group];
    if (piece === undefined) return null;
    this.take(group);
    return nameIn(this.scope, piece);
  }

  /** The roles the groups name. */
  roles(...groups: string[]): Role[] {
    return groups.flatMap((g) => this.take(g).flatMap((t) => (t.kind === 'r' ? [t.role] : [])));
  }

  /** The group took part in the match. */
  matched(group: string): boolean {
    return this.groups[group] !== undefined;
  }

  /** Every term in the message was read. */
  complete(): boolean {
    return this.scope.items.every((item) => item.kind === 'w' || this.read.has(item));
  }
}

type Build = (p: Parts) => Interpretation | null;
const COMMANDS: [RegExp, Build][] = [];
const command = (pattern: string, build: Build) => COMMANDS.push([new RegExp(pattern), build]);

/**
 * Groups terms by clause: a kind named again after another kind starts a new
 * one, so "Monday day and Tuesday night" is two and "Saturday and Sunday day and
 * night" is one.
 */
function clauses(items: readonly Item[]): Item[][] {
  const groups: Item[][] = [];
  items.forEach((item, i) => {
    const group = groups.at(-1);
    if (group && (item.kind === items[i - 1]?.kind || !group.some((x) => x.kind === item.kind)))
      group.push(item);
    else groups.push([item]);
  });
  return groups;
}

/** Terms named clause by clause pair up only one way, so each clause is offered as its own message. */
function oneClause(scope: Scope, items: readonly Item[]): void {
  const groups = clauses(items);
  const [first, last] = [items[0], items.at(-1)];
  if (groups.length < 2 || !first || !last) return;
  const kinds = (g: Item[]) => [...new Set(g.map((x) => x.kind))].sort().join();
  const alike = groups.every((g) => kinds(g) === kinds(groups[0] ?? []));
  throw new Ask(
    'Those go together clause by clause, so send them one at a time.',
    alike
      ? groups.map((g) => {
          const message = `${scope.text.slice(0, first.start)}${scope.text.slice(g[0]?.start, g.at(-1)?.end)}${scope.text.slice(last.end)}`;
          return { label: message, message };
        })
      : [],
  );
}

interface When {
  dates: IsoDate[];
  named: boolean;
  specific: boolean;
  shifts: Shift[];
  roles: Role[];
}

/** The dates, shifts and roles a group names, which must go together one way. */
function when(p: Parts, group: string): When {
  const items = p.take(group);
  oneClause(p.scope, items);
  return {
    ...datesIn(items, p.ctx),
    shifts: [...new Set(items.flatMap((i) => (i.kind === 's' ? [i.shift] : [])))],
    roles: [...new Set(items.flatMap((i) => (i.kind === 'r' ? [i.role] : [])))],
  };
}

/** The first and last of one run of days, or a question whose choices are `draft` for each run. */
function oneRun(dates: readonly IsoDate[], draft: (days: string) => string) {
  const runs = runsOf(dates);
  if (runs.length > 1) {
    throw new Ask(
      'Send one run of days at a time.',
      runs.length <= 4 ? runs.map((r) => ({ label: formatDates(r), message: draft(formatDates(r)) })) : [],
    );
  }
  const [start = '', end = start] = [dates[0], dates.at(-1)];
  return { start, ...(end !== start ? { end } : {}) };
}

/** The one date named, or a question whose choices are `draft` for each date it could be. */
function oneDate(w: When, question: string, draft: (day: string) => string): IsoDate {
  const [only, ...more] = w.dates;
  if (!w.named || !only) throw new Ask(question);
  if (more.length) {
    const options = w.dates.map(formatDay);
    throw new Ask(
      `Which day: ${listOf(options, 'or')}?`,
      options.length <= 4 ? options.map((o) => ({ label: o, message: draft(o) })) : [],
    );
  }
  return only;
}

/** "Put her on it" or "book him" right after a reply that suggested booking someone: that booking. */
command(
  `^(?:put|book|schedule|assign|add) (?:her|him|them)(?: (?:on|in|for) (?:it|that|this|that shift|the shift|that one))?(?: then)?$`,
  (p) => {
    const next = p.ctx.suggested?.call;
    if (!next || !isOperation(next.operation)) return null;
    return { kind: 'call', name: next.operation, input: next.input };
  },
);

function swap(p: Parts): Interpretation | null {
  const [first, second, w] = [p.name('a'), p.name('b'), when(p, 'when')];
  if (w.shifts.length || w.roles.length) return null;
  const date = oneDate(
    w,
    `Which day should ${first} and ${second} swap?`,
    (d) => `Swap ${first} and ${second} ${d}`,
  );
  return call('swap', { first, second, date });
}
command(
  `^(?:swap|switch|trade)(?: shifts)? (?<a>${N}) (?:and|with|&) (?<b>${N})(?: shifts)?(?: (?<when>${WHEN}))?$`,
  swap,
);
command(`^(?<a>${N}) (?:and|&) (?<b>${N}) (?:swap|switch|trade)(?: shifts)?(?: (?<when>${WHEN}))?$`, swap);

/** "Hire a new CNA", "Add a new CNA named Tom": the roster isn't something chat changes, so say so rather than read a coverage change. */
command(
  `^(?:(?<hire>hire|onboard)|add|bring on|take on)(?: (?:a|an|one))?(?<new> new)? (?:(?<role>${R})|staff member|team member|employee|person|nurse|aide)(?<named> (?:named|called) (?<rest>.+))?$`,
  (p) => {
    p.take('role');
    p.take('rest');
    if (!p.matched('hire') && !p.matched('new') && !p.matched('named')) return null;
    return answer(
      'I can\'t add people to the team; the roster is fixed in this demo. I can change who works when, and anyone\'s usual days, like "Hannah can work weekends now".',
    );
  },
);

const wordsIn = (scope: Scope) => new Set(scope.items.flatMap((i) => (i.kind === 'w' ? [i.word] : [])));

/** The kind of leave the message says, and unavailable when it gives no reason: sick is never assumed. */
function absenceKind(scope: Scope): AbsenceKind {
  const named = namedKind(scope);
  if (named === 'personal' || named === 'sick') return named;
  // "Called off" is a call-out, not time off.
  if (/(?:^| )(?:called|calls|call) (?:out|in|off)(?: |$)/.test(scope.shape)) return 'unavailable';
  return named ?? (['leave', 'off', 'away'].some((w) => wordsIn(scope).has(w)) ? 'pto' : 'unavailable');
}

function callout(p: Parts): Interpretation | null {
  const [staff, w, cover, forWho] = [p.name('who'), when(p, 'when'), p.name('cover'), p.name('for')];
  if (forWho && forWho !== staff) return null;
  const kind = absenceKind(p.scope);
  // Time off the person asked for: the change approves their request.
  const requested = /(?:^| )(?:requested|asked for|asks for|is asking for|wants|would like)(?: |$)/.test(
    p.scope.shape,
  );
  if (w.roles.length) return null;
  // One named shift scopes the leave to it, so the person stays bookable for the rest of the day.
  const [shift, ...moreShifts] = w.shifts;
  if (moreShifts.length) return null;
  const covers = cover ? `, ${cover} covers` : '';
  const say = (days: string) =>
    `${staff} ${ABSENCE_SENTENCE[kind]} ${days}${shift ? ` ${shift}` : ''}${covers}`;
  const fields = { kind, ...given({ shift, cover, requested }) };
  if (!w.named) {
    // The question is only which day: the button keeps everything else that was said.
    throw new Ask(
      `Which day is ${staff} out? Today is ${formatDay(p.ctx.today)}.`,
      [p.ctx.today, addDays(p.ctx.today, 1)].map((d) =>
        keeping(formatDay(d), say(formatDay(d)), call('callout', { staff, start: d, end: d, ...fields })),
      ),
    );
  }
  const dates = calledOutOn(p, w.dates, !requested && (kind === 'sick' || kind === 'unavailable'), (d) =>
    keeping(formatDates(d), say(formatDates(d)), call('callout', { staff, ...oneRun(d, say), ...fields })),
  );
  return call('callout', { staff, ...oneRun(dates, say), ...fields });
}

/**
 * A call-out is about the days coming up, so a bare weekday in one is the next
 * one from today, whatever week is on screen. When the week on screen has a
 * different one still ahead, it asks which. Leave planned ahead and rule edits
 * keep the week on screen.
 */
function calledOutOn(
  p: Parts,
  onScreen: IsoDate[],
  callingOut: boolean,
  choice: (dates: IsoDate[]) => Choice,
): IsoDate[] {
  const items = p.take('when');
  const days = items.flatMap((i) => (i.kind === 'd' ? [i] : []));
  if (!callingOut || !days.length || !days.every((d) => d.how === 'weekday')) return onScreen;
  const thisWeek = datesIn(items, { ...p.ctx, week: p.ctx.from }).dates;
  const ahead = thisWeek.every((d) => d < p.ctx.today) ? thisWeek.map((d) => addDays(d, 7)) : thisWeek;
  if (ahead.join() === onScreen.join() || (onScreen[0] ?? '') < p.ctx.today) return ahead;
  throw new Ask(
    `Which ${ahead.length === 1 ? WEEKDAY_NAMES[weekdayOf(ahead[0] ?? p.ctx.today) - 1] : 'days'}: ${formatDates(ahead)} (the next one) or ${formatDates(onScreen)} (on screen)?`,
    [choice(ahead), choice(onScreen)],
  );
}
command(
  `^(?:mark |log )?(?<who>${N}) (?:${OUT})(?:(?: (?:on|for|from|starting))? (?<when>${WHEN}))?(?:${COVER}|${SEEK})?$`,
  callout,
);
command(
  `^(?<who>${N}) (?:needs|wants|requested|asked for|has|is taking|took|gets|will take) (?<when>${WHEN}) off(?:${COVER}|${SEEK})?$`,
  callout,
);
command(`^give (?<who>${N}) (?<when>${WHEN}) off$`, callout);
command(
  `^(?:mark|log) (?<who>${N}) (?:as )?(?:out|off|sick)(?: sick| on pto| pto| personal)?(?: (?<when>${WHEN}))?(?:${COVER}|${SEEK})?$`,
  callout,
);

function replace(p: Parts): Interpretation | null {
  const [who, whose, to, forWho, w] = [
    p.name('who'),
    p.name('whose'),
    p.name('to'),
    p.name('for'),
    when(p, 'when'),
  ];
  const staff = who ?? whose;
  if ((forWho && forWho !== staff) || w.roles.length || w.shifts.length > 1) return null;
  const [shift] = w.shifts;
  const date = oneDate(
    w,
    `Which day is that for ${staff}?`,
    (d) => `Take ${staff} off ${d}${shift ? ` ${shift}` : ''}${to ? ` and have ${to} cover` : ''}`,
  );
  return call('replace', { staff, date, ...given({ shift, replacement: to }) });
}
const TAKER = ` ${ASKS}(?<to>${N})(?: (?:to|can|will|should))?(?: (?:${DOING}|on it|instead|in))?${FOR_THEM}`;
command(`^give (?<who>${N}) 's (?:shift )?(?<when>${WHEN}) to (?<to>${N})$`, replace);
// "Take Caleb off Friday and find cover": replacing already finds the cover, so asking for it adds nothing.
command(
  `^(?:take|pull|remove|drop|bump) (?<who>${N}) (?:off(?: of)?|from)(?: (?:her|his|their))?(?: shift)? (?<when>${WHEN})(?:${SEEK}|${TAKER})?$`,
  replace,
);
command(
  `^(?:swap|switch|sub|trade|take) (?:out (?<who>${N})|(?<whose>${N}) out)(?: (?:of|from) (?:her|his|their) shift)? (?<when>${WHEN})(?:${SEEK}|${TAKER})?$`,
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

const BACKFILL = ` ${ASKS}(?<backfill>${N})(?: to)? (?:${DOING}|on)(?: (?:his|her|their|old|it|for (?:him|her|them)))*(?: (?:(?<bshift>${S})|shift|spot|post))*`;
command(
  `^(?:put|assign|schedule|book|move|place|add|slot|switch) (?<who>${N}) (?:on|to|for|onto|into|in|at)(?: (?<when>${WHEN}))?(?: as (?:an? )?(?<role>${R})| (?<role2>${R}))?(?:${BACKFILL})?$`,
  (p) => {
    const [staff, w, backfill] = [p.name('who'), when(p, 'when'), p.name('backfill')];
    const [role, ...moreRoles] = p.roles('role', 'role2');
    const [backfillShift] = p.take('bshift').flatMap((t) => (t.kind === 's' ? [t.shift] : []));
    if (moreRoles.length || w.roles.length) return null;
    const put = (day: string, shift?: Shift) =>
      `Put ${staff} on ${day}${shift ? ` ${shift}` : ''}${role ? ` as ${ROLE_LABEL[role]}` : ''}${
        backfill ? ` and have ${backfill} cover${backfillShift ? ` the ${backfillShift}` : ''}` : ''
      }`;
    const date = oneDate(w, `Which day should ${staff} work?`, (d) => put(d, w.shifts[0]));
    const [shift, ...more] = w.shifts;
    if (!shift || more.length) {
      throw new Ask(
        `Which shift should ${staff} work: day, evening or night?`,
        SHIFTS.map((s) => ({ label: s, message: put(formatDay(date), s) })),
      );
    }
    return call('assign', { staff, date, shift, ...given({ role, backfill, backfillShift }) });
  },
);

/** Right after drafting an ask to Nina, "Nina agreed" or "Nina said no" answers that ask's post. */
const draftedTo = (staff: string | null, ctx: Context) =>
  ctx.drafted && ctx.drafted.staff === staff ? postOf(ctx.drafted.post) : {};

/**
 * "Ben agreed" books what Ben was asked about, exactly as asked. "Nina agreed to
 * work Sunday day as RN" names the post: the one she was asked about, or an open
 * one she said yes to.
 */
command(
  `^(?<who>${N}) (?:has )?(?:agreed|agrees|said yes|says yes)(?: to (?:it|that|do it|cover|cover it)|(?: to)?(?: (?:work|pick up|take|cover|do))?(?: the)? (?<when>${WHEN})(?: as (?:an? )?(?<role>${R})| (?<role2>${R}))?(?: shift)?)?(?: after all)?$`,
  (p) => {
    if (!p.matched('when')) {
      const staff = p.name('who');
      return call('agreed', { staff, ...draftedTo(staff, p.ctx) });
    }
    const [staff, w] = [p.name('who'), when(p, 'when')];
    const [role, ...moreRoles] = p.roles('role', 'role2');
    if (moreRoles.length || w.roles.length || w.shifts.length > 1) return null;
    const [shift] = w.shifts;
    const say = (day: string) =>
      `${staff} agreed to work ${day}${shift ? ` ${shift}` : ''}${role ? ` ${ROLE_LABEL[role]}` : ''}`;
    const date = oneDate(w, `Which day did ${staff} agree to work?`, say);
    return call('agreed', { staff, date, ...given({ shift, role }) });
  },
);

/** "Lily changed her mind" turns her last answer around: a no becomes a yes, and a yes a no. */
command(
  `^(?<who>${N}) (?:has )?changed (?:his|her|their) mind(?: (?:about|on|for)(?: the)? (?<when>${WHEN})(?: (?<role>${R}))?(?: shift)?)?(?: after all)?$`,
  (p) => {
    const staff = p.name('who');
    if (!p.matched('when')) return call('changed_mind', { staff });
    const w = when(p, 'when');
    const [role, ...moreRoles] = [...new Set([...p.roles('role'), ...w.roles])];
    if (moreRoles.length || w.shifts.length > 1) return null;
    const [shift] = w.shifts;
    const say = (day: string) => `${staff} changed their mind about ${day}${shift ? ` ${shift}` : ''}`;
    const date = oneDate(w, `Which day did ${staff} change their mind about?`, say);
    return call('changed_mind', { staff, date, ...given({ shift, role }) });
  },
);

/**
 * Dates as an operation takes them: a first and last day, and the weekdays when
 * not every day between. Only a set that reads back exactly passes; "Dec 21 and
 * Dec 30" would come back as every Monday and Wednesday between, so it asks which
 * stretch, one draft per run of days.
 */
function exactDates(dates: readonly IsoDate[], draft: (days: string) => string) {
  const [start = '', end = start] = [dates[0], dates.at(-1)];
  const weekdays = [...new Set(dates.map(weekdayName))];
  const between = daysFrom(start, end);
  const back = between.filter((d) => weekdays.includes(weekdayName(d)));
  if (back.length !== dates.length) {
    const runs = runsOf(dates).map((run) =>
      run.length === 1
        ? formatDay(run[0] ?? '')
        : `${formatDay(run[0] ?? '')} through ${formatDay(run.at(-1) ?? '')}`,
    );
    throw new Ask(
      `I can only do those one stretch at a time: ${listOf(runs, 'or')}?`,
      runs.length <= 4 ? runs.map((r) => ({ label: r, message: draft(r) })) : [],
    );
  }
  return { start, ...(end !== start ? { end } : {}), ...(between.length > dates.length ? { weekdays } : {}) };
}

/** "Fill it", "fill that opening": the posts just referred to, not the whole week. "Fill all that are left" isn't one. */
const FILL_REF = /(?:^| )(?:it|them|those|that(?! (?:are|is|still|left)))(?: |$)/;
const FILL_ALL = /(?:^| )(?:all|any|every|everything|rest|remaining|whole|entire|week's)(?: |$)/;

/** "Fill it" after a change: the post it left open, or which of them when it left several. */
function fillOpened(ctx: Context): Interpretation {
  const shifts = ctx.opened.filter(
    (p, i) =>
      ctx.opened.findIndex((q) => q.date === p.date && q.shift === p.shift && q.role === p.role) === i,
  );
  const fill = (p: Post) => `Fill ${formatShift(p.date, p.shift)} ${ROLE_LABEL[p.role]}s`;
  const [post, ...more] = shifts;
  if (!post)
    throw new Ask('Which shifts? Name them, like "Fill Saturday day CNAs", or say "Fill all open shifts".');
  if (more.length)
    throw new Ask(
      `Which one: ${listOf(
        shifts.map(fill).map((f) => f.replace(/^Fill /, '')),
        'or',
      )}?`,
      shifts.map((p) => ({ label: fill(p), message: fill(p) })),
    );
  return call('fill', { start: post.date, shifts: [post.shift], roles: [post.role] });
}

const FILL_WORD =
  "(?:@d\\d+|@s\\d+|@r\\d+|open|all|any|every|shifts?|posts?|gaps?|holes?|openings?|spots?|slots?|positions?|unfilled|remaining|empty|uncovered|vacancies|vacant|on|for|in|of|at|and|&|with|up|out|schedule|draft|rest|everything|it|them|left|still|that|are|is|only|just|week's|whole|entire|people)";
command(
  `^(?:(?:auto )?fill|autofill|auto-fill|refill|staff|cover|backfill|schedule)(?<tail>(?: ${FILL_WORD})*)$`,
  (p) => {
    const w = when(p, 'tail');
    if (
      !w.named &&
      !w.shifts.length &&
      !w.roles.length &&
      FILL_REF.test(p.scope.shape) &&
      !FILL_ALL.test(p.scope.shape)
    )
      return fillOpened(p.ctx);
    const only = `${w.shifts.length ? ` ${listOf(w.shifts)}` : ''}${w.roles.length ? ` ${listOf(w.roles.map((r) => `${ROLE_LABEL[r]}s`))}` : ''}`;
    return call('fill', {
      ...(w.dates.length ? exactDates(w.dates, (days) => `Fill${only} ${days}`) : { start: p.ctx.week }),
      ...(w.shifts.length ? { shifts: w.shifts } : {}),
      ...(w.roles.length ? { roles: w.roles } : {}),
    });
  },
);

// Coverage rules: "Weekends need 3 CNAs on day shift, 1 with memory care, and 1 RN on nights".

const COVERAGE_WORD =
  /^(?:need|needs|needed|should|have|has|get|gets|require|requires|required|want|wants|we|us|our|to|on|for|at|of|in|set|make|it|staff|staffing|staffed|shift|shifts|and|plus|then|&|,|total|each|per|with|them|who|certified|holding|hold|be|is|are|all|those|only|just|once|this|time|post|posts|people|a|an|let's|lets|can|you|i|in|cover|covered|from|now|always|going|forward|weekly)$/;
const RELATIVE =
  /(?:^| )(?:more|extra|another|additional|fewer|less|add|increase|decrease|reduce|bump|drop|raise|lower|by)(?= |$)/;
const FILL_THEM =
  / (?:(?:and|then|&|,) )*fill(?: (?:them|those|it|in|up|gaps|openings|open|shifts|posts|that))*$/;

interface Target {
  /** The rule's own terms, where a choice inserts what's missing. */
  items: Item[];
  weekdays: Weekday[];
  shifts: Shift[];
  role: Role | null;
  total: number;
  skilled: { skill: Skill; count: number } | null;
  /** The days as the manager said them, for a choice that sends this rule alone. */
  said: string;
}

/** The message with `words` put in right after `at`. */
function inserting(text: string, at: number, words: string): string {
  return `${text.slice(0, at)}${words}${text.slice(at)}`;
}

/**
 * "Starting next week", "from Dec 21": the day a weekly change takes effect, and
 * the message without it. A weekday names its next one from today.
 */
function startOf(scope: Scope, ctx: Context): { from: IsoDate | null; scope: Scope } {
  const said = /(?:^| )(?:starting|beginning|effective|from) (@d\d+)(?= |$)/.exec(scope.shape);
  const [term] = said ? termsIn(scope, said[1]) : [];
  if (!said || term?.kind !== 'd') return { from: null, scope };
  const [first] = datesIn([term], ctx).dates;
  const from = first && term.how === 'weekday' && first < ctx.today ? addDays(first, 7) : first;
  if (!from) return { from: null, scope };
  return {
    from,
    scope: {
      ...scope,
      shape: scope.shape.replace(said[0], '').trim(),
      // Kept in place as a word, so every other term keeps its index.
      items: scope.items.map((i) =>
        i === term ? { kind: 'w', word: 'starting', start: i.start, end: i.end } : i,
      ),
    },
  };
}

function coverage(whole: Scope, ctx: Context): Interpretation | null {
  const { from, scope } = startOf(whole, ctx);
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
    oneClause(
      scope,
      piece.filter((i) => i.kind === 'd' || i.kind === 's'),
    );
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
      if (previous.skilled) {
        throw new Ask(
          `That gives ${previous.role ? `${ROLE_LABEL[previous.role]}s` : 'one total'} two certified counts. A rule holds one: send it with just the one you mean.`,
        );
      }
      previous.skilled = { skill: skill.skill, count: count?.count ?? 0 };
      previous.items.push(...piece);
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
      said: of('d').length
        ? listOf(
            of('d').map((d) => scope.text.slice(d.start, d.end)),
            'and',
          )
        : (previous?.said ?? ''),
      items: [...piece],
      weekdays: weekdays.length ? weekdays : (previous?.weekdays ?? []),
      shifts: shifts.length ? shifts : (previous?.shifts ?? []),
      role: role ?? previous?.role ?? null,
      total: count?.count ?? 0,
      skilled: null,
    });
  }
  // "3 CNAs, 2 med techs and 1 RN on day shift": days or a shift named only after the
  // last count cover the counts before it that named none.
  for (const [i, t] of targets.entries()) {
    const later = targets.slice(i + 1);
    if (!t.shifts.length) t.shifts = later.find((x) => x.shifts.length)?.shifts ?? [];
    if (!t.weekdays.length) {
      const named = later.find((x) => x.weekdays.length);
      if (named) [t.weekdays, t.said] = [named.weekdays, named.said];
    }
  }
  if (OBSERVED.test(shape)) throw observed(targets);
  if (RELATIVE.test(shape)) throw new Ask('Give the total per shift, like "Friday nights need 2 RNs".');
  const days = scope.items.filter((i) => i.kind === 'd');
  const once = ONCE.test(shape);
  if (
    !once &&
    !WEEKLY.test(shape) &&
    days.length &&
    days.every(
      (d) =>
        d.how === 'weekday' &&
        !/weekend|(?:day|night|evening|morning)s$/i.test(scope.text.slice(d.start, nextTo(scope, d))),
    )
  )
    throw thisOrEvery(scope, days, ctx);
  const dated = datesIn(scope.items, ctx);
  const only = dated.specific || once ? oneOff(dated) : null;
  // One date list never stretches over clauses that name their own days.
  if (only && new Set(targets.map((t) => t.weekdays.join())).size > 1) {
    throw new Ask(
      'Those are separate changes for different days. Send them one at a time:',
      targets.map((t) => {
        const message =
          t.role && t.shifts.length
            ? `${t.said} ${t.shifts.join(' and ')} needs ${plural(t.total, ROLE_LABEL[t.role])}${t.skilled ? `, ${t.skilled.count} with ${SKILL_LABEL[t.skilled.skill]}` : ''}`
            : scope.text.slice(
                Math.min(...t.items.map((i) => i.start)),
                Math.max(...t.items.map((i) => i.end)),
              );
        return { label: message, message };
      }),
    );
  }
  for (const t of targets) {
    if (only) t.weekdays = only.map(weekdayOf);
    // A choice goes right after the rule it completes, so sending it never asks again.
    const end = Math.max(...t.items.map((i) => i.end));
    const counted = t.items.find((i) => i.kind === 'c');
    if (!t.role) {
      throw new Ask(
        'Which role is that for: RN, LPN, CNA or Med Tech?',
        ROLES.map((r) => ({
          label: ROLE_LABEL[r],
          message: inserting(scope.text, counted?.end ?? end, ` ${ROLE_LABEL[r]}s`),
        })),
      );
    }
    if (!t.shifts.length) {
      throw new Ask(
        'Which shift is that for: day, evening or night?',
        SHIFTS.map((s) => ({ label: s, message: inserting(scope.text, end, ` on ${s} shift`) })),
      );
    }
    if (!t.weekdays.length) {
      throw new Ask('Which days? Staffing rules repeat every week.', [
        { label: 'Every day', message: inserting(scope.text, end, ' every day') },
        { label: 'Weekends', message: inserting(scope.text, end, ' on weekends') },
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
  if (from && only)
    throw new Ask('A one-off holds on its own dates, so it has no start. Send it without one.');
  return call('set_coverage', { rules, ...(only ? { only } : {}), ...(from ? { from } : {}), fill: fillToo });
}

const WEEKLY = /(?:^| )(?:from now on|always|going forward|weekly)(?: |$)/;
const ONCE = /(?:^| )(?:only|just|once|this time|one time|one-off)(?: |$)/;

/** Where a day ends, taking in a shift right after it: "Sunday nights" repeats as "Sundays" does. */
function nextTo(scope: Scope, d: Item): number {
  const after = scope.items.find((i) => i.start > d.start);
  return after?.kind === 's' && /^ ?$/.test(scope.text.slice(d.end, after.start)) ? after.end : d.end;
}

/** "Saturday needs 3 CNAs" is a one-off for this Saturday as often as a weekly rule, so it asks which. */
function thisOrEvery(scope: Scope, days: Extract<Item, { kind: 'd' }>[], ctx: Context): Ask {
  const said = days.map((d) => scope.text.slice(d.start, d.end));
  const each = (word: string) =>
    days.reduceRight(
      (text, d, i) => `${text.slice(0, d.start)}${word} ${said[i] ?? ''}${text.slice(d.end)}`,
      scope.text,
    );
  const phrase = listOf(said, 'and');
  const dates = days.flatMap((d) => d.weekdays).map((w) => addDays(ctx.week, w - 1));
  return new Ask(`This ${phrase} (${formatDates(dates)}) or every ${phrase}?`, [
    { label: `This ${phrase}`, message: each('this') },
    { label: `Every ${phrase}`, message: each('every') },
  ]);
}

/** "We have 3 CNAs on Saturday day" says what's on the schedule, not what a shift needs. */
const OBSERVED =
  /^(?:we|we 've|we've)(?: (?:only|currently|now|just|still|already))? (?:have|has|had|got|are)(?: |$)/;

/** An observation changes nothing: it asks, with the rule it would be as a draft when every part is named. */
function observed(targets: Target[]): Ask {
  const complete = targets.every((t) => t.role && t.shifts.length && t.weekdays.length);
  const rule = targets
    .map((t) => {
      const skilled = t.skilled ? `, ${t.skilled.count} with ${SKILL_LABEL[t.skilled.skill]}` : '';
      return `${repeating(t.weekdays)} need ${plural(t.total, ROLE_LABEL[t.role ?? 'CNA'])} on ${listOf(t.shifts)} shift${skilled}`;
    })
    .join(' and ');
  return new Ask(
    "That reads as what you have, not what a shift needs, so I haven't changed anything. Ask who's working to see who's booked, or make it a staffing rule.",
    complete ? [{ label: 'Make it the rule', message: rule.charAt(0).toUpperCase() + rule.slice(1) }] : [],
  );
}

/** "Saturdays", "weekends", "every day". */
function repeating(weekdays: Weekday[]): string {
  const key = [...weekdays].sort().join('');
  if (key === '67') return 'weekends';
  if (key === '12345') return 'weekdays';
  if (key === '1234567') return 'every day';
  return listOf(weekdays.map((d) => `${WEEKDAY_NAMES[d - 1]}s`));
}

/** A dated change holds on those dates only, one per weekday; a date has to be named. */
function oneOff(dated: ReturnType<typeof datesIn>): IsoDate[] {
  if (!dated.named) throw new Ask('Which date is that for?');
  const twice = dated.dates.find((d, i) => dated.dates.findIndex((x) => weekdayOf(x) === weekdayOf(d)) < i);
  if (twice) {
    throw new Ask(
      `A one-off holds one date per weekday. Send ${formatDates(dated.dates.filter((d) => weekdayOf(d) === weekdayOf(twice)))} one at a time, or make it a weekly rule.`,
    );
  }
  return dated.dates;
}

// Questions: only read operations.

type Answer = (g: Groups, scope: Scope, ctx: Context) => Interpretation;
const QW =
  '(?:@d\\d+|@s\\d+|@r\\d+|@k\\d+|on|for|in|at|as|an?|with|shift|shifts|post|open|this|that|it|to|be|now|still|then|else)';
const WHOSE = `(?: for (?<absent>${N})| (?<whose>${N}) 's(?: shift)?| (?<object>@n\\d+))?`;
const HOURS = '(?:hours|weekly hours|contracted hours|contract hours|max|limit)';
const QUESTIONS: [RegExp, Answer][] = [
  [
    new RegExp(
      `^who(?: else)? (?:can|could|would|might|should)(?: (?:i|we))? (?:cover|take|work|fill|fill in for|do|get|call|ask|use|find)(?: (?:for|on|in for|to cover|to take|to work|to fill))? (?:${REF})$`,
    ),
    (_g, _scope, ctx) => openedCover(ctx),
  ],
  [
    new RegExp(
      `^(?:(?:did|has|have) (?<who>${N}) (?:say|said|answer|answered|reply|replied|get back|got back|agree|agreed|decline|declined)|(?<who2>${N}) (?:said|says) (?:no|yes)|what did (?<who3>${N}) say)(?: (?:no|yes|to (?:me|us)))?(?: ${QW})*$`,
    ),
    (g, scope) => call('answers', { staff: nameIn(scope, g.who ?? g.who2 ?? g.who3 ?? '') }),
  ],
  [
    new RegExp(
      `^(?:find|get)(?: me)? (?:someone|somebody|anyone|a cover|cover)(?: (?:to|who can|who could|that can) (?:cover|take|fill in for|replace|work))?(?: for)?(?: (?<absent>${N})(?: 's(?: shift)?)?)?(?: ${QW})*$`,
    ),
    (g, scope) => findCover(scope, g),
  ],
  [
    /^who(?: 's| is| has| have| got)?(?: got)? (?:the )?(?:most|highest|top|biggest|heaviest)(?: (?:hours|load|shifts))?(?: @d\d+| this| next| week)*$/,
    (_g, scope) => call('hours', { which: 'most', ...counted(scope) }),
  ],
  [
    new RegExp(
      `^who(?: 's| is| are)? (?:under|below|short on|short of|not at)(?: (?:their|his|her|the))? ${HOURS}(?: @d\\d+| this| next| week)*$`,
    ),
    (_g, scope) => call('hours', { which: 'under', ...counted(scope) }),
  ],
  [
    new RegExp(
      `^who(?: 's| is| are)? (?:over|above|past)(?: (?:their|his|her|the))? ${HOURS}(?: @d\\d+| this| next| week)*$`,
    ),
    (_g, scope) => call('hours', { which: 'over', ...counted(scope) }),
  ],
  [
    /^(?:who(?: 's| is| are)?|is anyone|is anybody|anyone|anybody)(?: (?:working|on|in|into|going into|getting))? overtime(?: @d\d+| this| next| week)*$/,
    (_g, scope) => call('hours', { which: 'overtime', ...counted(scope) }),
  ],
  [
    new RegExp(
      `^how many (?:hours|shifts) (?:is|does|has|will|did) (?<who>${N})(?: (?:be|got|been))? (?:working|work|have|booked|scheduled|on|got|worked)(?: @d\\d+| this| next| week| for)*$`,
    ),
    (g, scope) => call('hours', { which: 'most', staff: nameIn(scope, g.who ?? ''), ...counted(scope) }),
  ],
  [
    new RegExp(
      `^(?:draft|prepare)(?: me)?(?: an?)? (?:outside(?: |-)cover|outside|agency) request(?: ${QW})*$`,
    ),
    (_g, scope) => outsideCover(scope),
  ],
  [
    new RegExp(
      `^(?:(?:are|is)(?: @c\\d+)?(?: @k\\d+)? @r\\d+ (?:required|needed)|how many(?: @k\\d+)?(?: @r\\d+)? (?:are|is|do|does)(?: we| you| it| @d\\d+| @s\\d+| shift| the| on| for)* (?:required|needed|need|require)|what (?:does|do)(?: @d\\d+| @s\\d+| shift| the| on)+ (?:need|require)|what 's (?:required|needed)|(?:do|does) (?:we|you) (?:need|require)(?: @c\\d+)?(?: @k\\d+)? @r\\d+)(?: ${QW})*$`,
    ),
    (_g, scope) => staffingNeed(scope),
  ],
  [
    /^(?:do|did|will|are|have) we (?:have |got )?(?:enough|fully staffed|staffed|covered)(?: |$)/,
    (_g, scope) => listOpen(scope),
  ],
  [
    new RegExp(
      `^(?:(?:is|does) (?<who>${N}) (?:working|work|scheduled|booked|on shift|on the schedule|on|in|have (?:a )?shifts?)|when (?:is|does|will) (?<when>${N}) (?:working|work|scheduled|booked|on|in)|what (?:is|'s|does|do) (?<what>${N}) (?:working|work|scheduled|booked|on|doing)|what (?:does|do|is|'s) (?<own>${N}) 's (?:week|schedule|shifts?)(?: look like)?)(?: ${QW}| week)*$`,
    ),
    (g, scope, ctx) =>
      call('who_is_working', {
        staff: nameIn(scope, g.who ?? g.when ?? g.what ?? g.own ?? ''),
        // "Is Maria working?" is about today; "When is Maria working?" about the week on screen.
        dates: scope.datesNamed || g.when || g.what || g.own ? scope.dates : [ctx.today],
        ...given({ shift: scope.shifts?.length === 1 ? scope.shifts[0] : undefined }),
      }),
  ],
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
    /^(?:who|who 's|who is|who are|whos|who all)(?: all)? (?:working|on|scheduled|in|on shift|on duty|booked|here|coming in|on schedule)(?: @[ds]\d+| on| for| in| at| this| that| shift| shifts| schedule| and|,| right now| now)*$|^who works(?: @[ds]\d+| on| for| in| at| and|,)*$/,
    (_g, scope, ctx) => {
      if (/(?:^| )now$/.test(scope.shape) && !scope.datesNamed && !scope.shifts) {
        return call('who_is_working', onNow(ctx));
      }
      // "Saturday day and night" shows the whole day rather than drop a shift.
      const [shift, ...more] = scope.shifts ?? [];
      return call('who_is_working', {
        dates: scope.datesNamed ? scope.dates : [ctx.today],
        ...(shift && !more.length ? { shift } : {}),
      });
    },
  ],
  [
    /(?:^| )(?:open|gaps?|unfilled|uncovered|holes?|short|shortages?|vacant|vacancies|understaffed|openings?)(?: |$)/,
    (_g, scope) => (scope.people ? answer(READ_HINT) : listOpen(scope)),
  ],
];

/** The week an hours question names, and whether it counts shifts rather than hours. */
function counted(scope: Scope): { week?: IsoDate; count?: 'shifts' } {
  const [week] = scope.datesNamed ? scope.dates : [];
  return {
    ...(week ? { week } : {}),
    ...(/(?:^| )shifts(?: |$)/.test(scope.text) ? { count: 'shifts' } : {}),
  };
}

function findCover(scope: Scope, g: Groups): Interpretation {
  const [date, ...more] = scope.dates;
  if (!scope.datesNamed || !date) throw new Ask('Which day?');
  if (more.length) throw new Ask(`Which day: ${listOf(scope.dates.map(formatDay), 'or')}?`);
  const [shift] = scope.shifts ?? [];
  const [role] = scope.roles ?? [];
  const skill = scope.items.find((i) => i.kind === 'k');
  const absent = g.absent ?? g.whose ?? g.object;
  const nameOf = (piece: string | undefined) => piece && nameIn(scope, piece);
  return call('find_cover', {
    date,
    ...given({ shift, role, absent: nameOf(absent), candidate: nameOf(g.candidate), skill: skill?.skill }),
  });
}

/** "Who can cover it": the post the newest change left open, or which of them when it left several. */
function openedCover(ctx: Context): Interpretation {
  const [post, ...more] = ctx.opened;
  if (!post) return answer('Which shift do you mean? Name it, like "Who can cover Saturday day CNA?"');
  if (more.length) {
    return answer(
      `Which one: ${listOf(ctx.opened.map(describePost), 'or')}?`,
      ctx.opened.map((p) => {
        const what = `${formatShift(p.date, p.shift)} ${ROLE_LABEL[p.role]}${p.skill ? ` with ${SKILL_LABEL[p.skill]}` : ''}`;
        const { date, shift, role, skill } = p;
        return {
          label: describePost(p),
          message: `Who can cover ${what}?`,
          call: { operation: 'find_cover', input: { date, shift, role, skill } },
        };
      }),
    );
  }
  const { date, shift, role, skill } = post;
  return call('find_cover', { date, shift, role, skill });
}

function staffingNeed(scope: Scope): Interpretation {
  const [date, ...more] = scope.dates;
  if (!scope.datesNamed || !date) throw new Ask('Which day?');
  if (more.length) throw new Ask(`Which day: ${listOf(scope.dates.map(formatDay), 'or')}?`);
  const count = scope.items.find((i) => i.kind === 'c')?.count;
  const skill = scope.items.find((i) => i.kind === 'k')?.skill;
  return call('staffing_need', {
    date,
    ...given({ shift: scope.shifts?.[0], role: scope.roles?.[0] }),
    ...(count !== undefined && { count, ...given({ skill }) }),
  });
}

function outsideCover(scope: Scope): Interpretation {
  const [date, ...more] = scope.dates;
  if (!scope.datesNamed || !date) throw new Ask('Which day is the outside cover for?');
  if (more.length) throw new Ask(`Which day: ${listOf(scope.dates.map(formatDay), 'or')}?`);
  const [shift] = scope.shifts ?? [];
  const [role] = scope.roles ?? [];
  const skill = scope.items.find((i) => i.kind === 'k');
  return call('outside_cover', { date, ...given({ shift, role, skill: skill?.skill }) });
}

/** The person a matched piece names, as the roster has them, or as typed when nobody matches. */
function nameIn(scope: Scope, piece: string): string {
  const [term] = termsIn(scope, piece);
  return term?.kind === 'n' ? (term.staff[0]?.name ?? '') : piece.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function listOpen(scope: Scope): Interpretation {
  const skill = scope.items.find((i) => i.kind === 'k');
  const only = given({ shifts: scope.shifts, roles: scope.roles, skill: skill?.skill });
  if (!scope.datesNamed) return call('list_open', only);
  return call('list_open', { ...exactDates(scope.dates, (days) => `What is open ${days}?`), ...only });
}

function attempt(build: () => Interpretation | null): Interpretation | null {
  try {
    return build();
  } catch (error) {
    if (error instanceof Ask) return answer(error.message, error.choices);
    throw error;
  }
}

/**
 * The one command a message reads as, a question back about it, or null when
 * no production reads every term in it.
 */
// Taking leave back reads as a negation ("isn't out", "cancel"), so it is matched before negations are.
const CORRECTIONS: [RegExp, Build][] = [];
function endLeave(p: Parts): Interpretation | null {
  const [staff, w] = [p.name('who'), when(p, 'when')];
  const [shift, ...moreShifts] = w.shifts;
  if (moreShifts.length || w.roles.length) return null;
  if (!w.named) throw new Ask(`Which day isn't ${staff} out after all?`);
  const say = (days: string) => `${staff} isn't out ${days}${shift ? ` ${shift}` : ''} after all`;
  const kind = namedKind(p.scope);
  // Taking back a call-out reads its days as the call-out did, so it lands on the same leave.
  const dates = calledOutOn(p, w.dates, kind === null || kind === 'sick' || kind === 'unavailable', (d) => ({
    label: formatDates(d),
    message: say(formatDates(d)),
  }));
  return call('end_leave', { staff, ...oneRun(dates, say), ...given({ kind, shift }) });
}
const AFTER_ALL = '(?: (?:after all|anymore|any more|then))?';
for (const pattern of [
  `^(?<who>${N}) (?:isn't|is not|wasn't|was not|won't be|will not be|'s not) (?:out|off|sick|away)(?: sick| on (?:pto|vacation|leave))?${AFTER_ALL}(?: (?:on|for))? (?<when>${WHEN})${AFTER_ALL}$`,
  `^(?<who>${N}) (?:is|'s) (?:available|free|back|in) (?:on |for )?(?<when>${WHEN}) after all$`,
  `^(?:cancel|clear|remove|drop|delete|take back|undo) (?<who>${N})(?: 's)? (?:leave|pto|time off|sick day|sick leave|absence|day off|days off|vacation|call ?out|call-out|personal day)(?: (?:on|for|from))? (?<when>${WHEN})$`,
]) {
  CORRECTIONS.push([new RegExp(pattern), endLeave]);
}

/**
 * Asking someone is a message for the manager to send, never a booking: "Ask Ben
 * to cover for Maria Saturday", "Check with Nina about Sunday day RN", "See if
 * Caleb can cover Maria's Saturday". A no from them changes nothing either.
 */
const OUTREACH: [RegExp, Build][] = [];
/** The kind of leave, only when the message says it: "Maria's PTO", "Maria is out sick". */
function namedKind(scope: Scope): AbsenceKind | null {
  const words = wordsIn(scope);
  if (words.has('personal')) return 'personal';
  if (words.has('sick') || words.has('ill')) return 'sick';
  return words.has('pto') || words.has('vacation') ? 'pto' : null;
}
function askStaff(p: Parts): Interpretation | null {
  const [to, w] = [p.name('to'), when(p, 'when')];
  const absent = p.name('who') ?? p.name('whose') ?? p.name('who2') ?? p.name('who3');
  const [role, ...moreRoles] = [...new Set([...p.roles('role', 'role2'), ...w.roles])];
  const [shift, ...moreShifts] = w.shifts;
  if (moreRoles.length || moreShifts.length) return null;
  const what = (d: string) =>
    absent
      ? `cover for ${absent} ${d}`
      : `work ${d}${shift ? ` ${shift}` : ''}${role ? ` ${ROLE_LABEL[role]}` : ''}`;
  const date = oneDate(w, `Which day should I ask ${to} about?`, (d) => `Ask ${to} to ${what(d)}`);
  return call('ask_staff', { staff: to, date, ...given({ shift, role, absent }) });
}
const REACH =
  '(?:ask|check with|text|message|ping|reach out to|see if|see whether|find out if|find out whether|check if|check whether)';
const IF_THEY = '(?: (?:if|whether) (?:she|he|they))?';
const WILLING =
  '(?: (?:can|could|would|will|is able to|is free to|is willing to|wants to|would like to|to|about))?';
OUTREACH.push([
  new RegExp(
    `^${REACH} (?<to>${N})${IF_THEY}${WILLING}(?: ${DOING})?(?: (?:for (?<who>${N})|(?<whose>${N}) 's(?: (?:shift|pto|vacation|sick leave|personal leave|leave))?|(?<who3>@n\\d+)))? (?<when>${WHEN})(?: as (?:an? )?(?<role>${R})| (?<role2>${R}))?(?: shift)?(?: for (?<who2>${N}))?$`,
  ),
  askStaff,
]);
// "I asked Caleb about Saturday day CNA": the ask is out, so it's recorded as waiting.
OUTREACH.push([
  new RegExp(
    `^(?:i|we) (?:asked|texted|messaged|called|pinged|checked with) (?<to>${N})${IF_THEY}${WILLING}(?: ${DOING})? (?<when>${WHEN})(?: as (?:an? )?(?<role>${R})| (?<role2>${R}))?(?: shift)?$`,
  ),
  (p) => {
    const [to, w] = [p.name('to'), when(p, 'when')];
    const [role, ...moreRoles] = [...new Set([...p.roles('role', 'role2'), ...w.roles])];
    const [shift, ...moreShifts] = w.shifts;
    if (moreRoles.length || moreShifts.length) return null;
    const date = oneDate(w, `Which day did you ask ${to} about?`, (d) => `I asked ${to} about ${d}`);
    return call('asked', { staff: to, date, ...given({ shift, role }) });
  },
]);
// "Sam is out Friday, ask Lily to cover": Sam's shift isn't open to ask about until Sam is logged out.
OUTREACH.push([
  new RegExp(
    `^(?<who>${N}) (?:(?:${OUT})(?: (?:on|for|from))?|(?<needs>needs|wants|requested|asked for|is taking|will take)) (?<when>${WHEN})(?<off> off)?(?: (?:and|so|then))* (?:ask|check with|see if) (?<to>${N})(?: (?:to|can|if (?:she|he|they) can))? ${DOING}(?: (?:for (?:her|him|them)|it|her shift|his shift|their shift))?$`,
  ),
  (p) => {
    if (p.matched('needs') !== p.matched('off')) return null;
    const [who, to, w] = [p.name('who'), p.name('to'), when(p, 'when')];
    const [shift, ...moreShifts] = w.shifts;
    if (moreShifts.length || w.roles.length || !w.named) return null;
    const kind = absenceKind(p.scope);
    const days = `${formatDates(w.dates)}${shift ? ` ${shift}` : ''}`;
    const run = oneRun(w.dates, (d) => `${who} ${ABSENCE_SENTENCE[kind]} ${d}${shift ? ` ${shift}` : ''}`);
    throw new Ask(
      `${who}'s shift isn't open to ask ${to} about until it's logged as leave. Log it first? The preview shows who could cover, and you can ask ${to} about anything it leaves open.`,
      [
        keeping(
          `Log ${who} out`,
          `${who} ${ABSENCE_SENTENCE[kind]} ${days}`,
          call('callout', { staff: who, ...run, kind, ...given({ shift }) }),
        ),
      ],
    );
  },
]);
/**
 * "Ben said no" and "Ben can't take it" answer an ask. "Kevin can't work
 * Saturday" is about Kevin's day, not an ask: it records that he can't work,
 * booked or not.
 */
function declined(p: Parts, out: boolean): Interpretation | null {
  if (out && usualDays(p, false)) return availability(p, false, false);
  const [staff, w] = [p.name('who'), when(p, 'when')];
  if (out && w.named && /(?:can't|cannot|can not|won't|will not) work(?: |$)/.test(p.scope.shape))
    return callout(p);
  const [role, ...moreRoles] = [...new Set([...p.roles('role'), ...w.roles])];
  const [shift, ...moreShifts] = w.shifts;
  if (moreRoles.length || moreShifts.length) return null;
  const date = w.named
    ? oneDate(w, `Which day did ${staff} say no to?`, (d) => `${staff} said no to ${d}`)
    : null;
  if (!w.named && !role) return call('declined', { staff, ...draftedTo(staff, p.ctx) });
  return call('declined', { staff, ...given({ date, shift, role }) });
}
const NO_TAIL = `(?: (?:to|on|for|it|that|the|shift))*(?: (?<when>${WHEN}))?(?: (?<role>${R}))?$`;

/**
 * "Mondays", "weekends": usual days rather than one date. A bare weekday counts
 * only when the message says it's from now on ("Monday anymore").
 */
function usualDays(p: Parts, marked: boolean): Weekday[] | null {
  const dates = p.take('when').flatMap((i) => (i.kind === 'd' ? [i] : []));
  const usual = (d: (typeof dates)[number]) => d.how === 'every' || (marked && d.how === 'weekday');
  if (!dates.length || !dates.every(usual)) return null;
  return [...new Set(dates.flatMap((d) => d.weekdays))].sort();
}

/** "Lily can't work Mondays anymore", "Lily can work weekends now": her usual days change from today. */
function availability(p: Parts, available: boolean, marked: boolean): Interpretation | null {
  const staff = p.name('who') ?? '';
  const items = p.take('when');
  if (items.some((i) => i.kind === 'r')) return null;
  const weekdays = usualDays(p, marked);
  const bare = items.find((i) => i.kind === 'd' && i.how === 'weekday' && i.weekdays.length === 1);
  const shifts = [...new Set(items.flatMap((i) => (i.kind === 's' ? [i.shift] : [])))];
  if (!weekdays) {
    // "Hannah isn't available Thursday": that one day, recorded like any other time out.
    if (!available) return callout(p);
    if (!bare || bare.kind !== 'd') return null;
    // Availability is the days someone usually works; a single extra day isn't kept anywhere.
    const day = WEEKDAY_NAMES[(bare.weekdays[0] ?? 1) - 1] ?? '';
    const date = datesIn([bare], p.ctx).dates[0] ?? p.ctx.today;
    const usual = `${day}${shifts.length ? ` ${listOf(shifts, 'and')}` : ''}`;
    const draft = `${staff} can work ${shifts.length ? `${day} ${listOf(shifts.map((x) => `${x}s`))}` : `${day}s`} from now on`;
    throw new Ask(
      `Every ${usual} from now on? I only keep the days someone usually works, not a single day like ${formatDay(date)}. To book ${staff} that day, say "Put ${staff} on ${formatDay(date)}${shifts.length === 1 ? ` ${shifts[0]}` : ''}".`,
      [
        keeping(
          `Every ${usual}`,
          draft,
          call('set_availability', {
            staff,
            weekdays: [WEEKDAYS[(bare.weekdays[0] ?? 1) - 1]],
            ...(shifts.length ? { shifts } : {}),
            available,
          }),
        ),
      ],
    );
  }
  return call('set_availability', {
    staff,
    weekdays: weekdays.map((d) => WEEKDAYS[d - 1]),
    ...(shifts.length ? { shifts } : {}),
    available,
  });
}
const FROM_NOW = '(?: (?:anymore|any more|from now on|going forward|now|again|too|as well))';
const DAYS = `(?: (?:on|for))? (?<when>${WHEN})`;
OUTREACH.push([
  new RegExp(
    `^(?<who>${N}) (?:can't|cannot|can not|won't|will not|isn't able to|is not able to) (?:work|do|come in)${DAYS} (?:anymore|any more|from now on|going forward)$`,
  ),
  (p) => availability(p, false, true),
]);
OUTREACH.push([
  new RegExp(
    `^(?<who>${N}) (?:(?:can no longer|is no longer able to|no longer) (?:work|do|come in)|(?:isn't|is not|is no longer|'s no longer|'s not) (?:available|free)(?: to work)?)${DAYS}${FROM_NOW}*$`,
  ),
  (p) =>
    availability(p, false, /(?:anymore|any more|from now on|going forward|no longer)/.test(p.scope.shape)),
]);
OUTREACH.push([
  new RegExp(
    `^(?<who>${N}) (?:(?:can|could|is able to|is now able to|is available to|is free to)(?: (?:now|also))* (?:work|come in)|(?:is|'s) (?:now )?(?:available|free)(?: to work)?)${DAYS}${FROM_NOW}*$`,
  ),
  (p) => availability(p, true, /(?:^| )(?:now|from now on|going forward|again)(?: |$)/.test(p.scope.shape)),
]);
OUTREACH.push([
  new RegExp(
    `^(?:make|mark|set) (?<who>${N})(?: as)? (?<un>un)?(?:available|free)(?: to work)?${DAYS}${FROM_NOW}*$`,
  ),
  (p) =>
    availability(
      p,
      !p.matched('un'),
      /(?:^| )(?:now|from now on|going forward|again|anymore|any more)(?: |$)/.test(p.scope.shape),
    ),
]);
OUTREACH.push([
  new RegExp(
    `^(?<who>${N}) (?:said no|says no|declined|declines|turned (?:it|that) down|passed|is not interested|isn't interested|(?<out>(?:can't|cannot|can not|won't|will not) (?:do|take|cover|work|pick up))(?: (?:it|that|the shift))?)${NO_TAIL}`,
  ),
  (p) => declined(p, p.matched('out')),
]);

function matchIn(
  list: readonly [RegExp, Build][],
  shape: string,
  scope: Scope,
  ctx: Context,
): Interpretation | null | undefined {
  const flat = shape.replace(/ ?, ?/g, ' ').trim();
  for (const [pattern, build] of list) {
    const m = pattern.exec(flat);
    if (!m) continue;
    const parts = new Parts(scope, m.groups ?? {}, ctx);
    const reading = attempt(() => build(parts));
    return parts.complete() ? reading : null;
  }
  return undefined;
}

function commandIn(shape: string, scope: Scope, ctx: Context): Interpretation | null {
  const matched = matchIn(COMMANDS, shape, scope, ctx);
  if (matched !== undefined) return matched;
  return attempt(() => coverage({ ...scope, shape }, ctx));
}

// Intent: only a complete, affirmative command may write.

const POLITE =
  /^(?:(?:can|could|would|will) (?:you|u)(?: please)?|please|kindly|go ahead and|let's|lets) (.+)$/;
const QUESTION_START =
  /^(?:who|who 's|whos|what|what 's|whats|which|when|where|why|how|is|are|was|were|does|do|did|has|any|anyone|anybody|should|shall|may|might|isn't|aren't|doesn't|am|(?:can|could|would|will)(?! (?:you|u)(?: |$))|have (?:we|you|they|i|she|he)|list|show|tell|check|find|look|explain|give me|draft|prepare)(?: |$)/;
const TELL_ME =
  /^(?:tell me|show me|let me know|do you know|i want to know|i'd like to know|i wonder|check) /;
const HYPOTHETICAL =
  /(?:^| )(?:if|what if|suppose|supposing|hypothetically|in case|whether|would it|what would|what happens)(?: |$)/;
const IDIOMS = new RegExp(
  "(?:can't|cannot|can not|won't|will not) (?:come in|make it|work|be in|be there|be coming in)|(?:isn't|is not|not|won't be|will not be) coming in",
  'g',
);
const NEGATION = /(?:^| )(?:not|never|don't|dont|nevermind|stop|cancel|hold|forget|no need|[a-z]+n't)(?: |$)/;

/** Reads a message once: whether it may write, and what the local grammar makes of it. */
/** Words that hold a change back: "don't fill Thursday", "can you not fill those yet". */
const STOP = /(?:^| )(?:don't|dont|do not|never|stop|hold off|no need to|not (?:[a-z']+ ){0,4}yet)(?: |$)/;

/**
 * What a message lets any reader do with it, the model included: a question
 * or a stop instruction never comes to a change. It's read from the words, so
 * a date the grammar can't settle ("next Saturday") hides neither, and "Friday
 * night, not Thursday" stays the correction it is.
 */
export function allows(message: string, ctx: Context, staff: readonly Staff[]): Intent {
  const text = message.toLowerCase().replace(/[‘’]/g, "'").trim();
  const words = text.replace(/[?.!\s]+$/, '');
  if (STOP.test(words.replace(IDIOMS, ' '))) return 'negated';
  const reading = read(message, ctx, staff);
  if ('intent' in reading) return reading.intent === 'question' ? 'question' : 'command';
  const polite = POLITE.exec(words);
  return !polite && (/\?\s*$/.test(text) || QUESTION_START.test(words)) ? 'question' : 'command';
}

export function read(message: string, ctx: Context, staff: readonly Staff[]): Reading | Reply {
  let scope: Scope;
  try {
    scope = readScope(message, ctx, staff);
  } catch (error) {
    if (error instanceof Ask) return answer(error.message, error.choices);
    throw error;
  }
  // "so who could I get…" reads as the question it is.
  const shape = scope.shape.replace(
    /^(?:(?:so|well|alright|hmm|and|great|ok|okay|perfect|sure|yes|yeah|cool|thanks|nice),? )+/,
    '',
  );
  const polite = POLITE.exec(shape)?.[1];
  const looksLikeQuestion =
    /\?\s*$/.test(message) ||
    QUESTION_START.test(shape) ||
    (polite !== undefined && (QUESTION_START.test(polite) || TELL_ME.test(polite)));

  const asking = (q: string): Reading => {
    const local = question(q, scope, ctx);
    return { intent: 'question', local: local ?? answer(READ_HINT) };
  };
  // "Did Caleb say no?" and "Nina said no?" ask about an answer; they never record one.
  const asksBack = !polite && (/\?\s*$/.test(message) || /^(?:did|has|have|does|do|is|was) /.test(shape));
  const reached = asksBack ? undefined : matchIn(OUTREACH, polite ?? shape, scope, ctx);
  if (reached) return { intent: 'command', local: reached };
  const sought = coverSought(shape, scope, ctx);
  if (sought) return { intent: 'command', local: sought };
  if (HYPOTHETICAL.test(shape)) return asking(shape);
  const correction = looksLikeQuestion ? undefined : matchIn(CORRECTIONS, polite ?? shape, scope, ctx);
  if (correction) return { intent: 'command', local: correction };
  if (NEGATION.test(shape.replace(IDIOMS, ' '))) {
    if (looksLikeQuestion && !polite && !/^(?:do not|don't|dont)(?: |$)/.test(shape)) return asking(shape);
    return { intent: 'negated', local: answer("OK, I won't change anything.") };
  }
  const politeCommand = polite ? commandIn(polite, scope, ctx) : null;
  if (politeCommand) return { intent: 'command', local: politeCommand };
  if (looksLikeQuestion) return asking(polite ?? shape);
  const command = commandIn(shape, scope, ctx);
  return { intent: 'command', local: command ?? leftover(scope, ctx, staff) };
}

/**
 * A call-out that asks for its cover as a question is the call-out, whose preview
 * proposes the cover, as "Rose is out Saturday, find cover" is. A question or a
 * stop before the ask keeps it a question: "Is Lily out Thursday, who can cover?".
 */
function coverSought(shape: string, scope: Scope, ctx: Context): Interpretation | null {
  const tail = SEEKING.exec(shape);
  if (!tail) return null;
  const head = shape.slice(0, tail.index).replace(/[ ,.]+$/, '');
  if (QUESTION_START.test(head) || POLITE.test(head) || NEGATION.test(head.replace(IDIOMS, ' '))) return null;
  const reading = commandIn(`${head} find cover`, scope, ctx);
  return reading?.kind === 'call' && (reading.name === 'callout' || reading.name === 'replace')
    ? reading
    : null;
}

/** A question's answer, a question back about it, or null when the grammar can't read it. */
function question(shape: string, scope: Scope, ctx: Context): Interpretation | null {
  const q = shape.replace(TELL_ME, '');
  for (const [pattern, build] of QUESTIONS) {
    const m = pattern.exec(q);
    if (m) return attempt(() => build(m.groups ?? {}, scope, ctx));
  }
  // "Maria is out sick Saturday?" is a change with a question mark: the same words as a statement make it.
  const statement = QUESTION_START.test(shape)
    ? null
    : (matchIn(OUTREACH, shape, scope, ctx) ?? commandIn(shape, scope, ctx));
  if (statement?.kind === 'call') {
    return answer(
      "That reads like a question, so I haven't changed anything. To make the change, send it as a statement.",
      [{ label: 'Draft it', message: scope.text }],
    );
  }
  return null;
}

/** Nothing read the whole message: say what got in the way, or what the words it did read could mean. */
function leftover(scope: Scope, ctx: Context, staff: readonly Staff[]): Interpretation {
  const words = wordsIn(scope);
  const pronoun = ['her', 'him', 'them', 'she', 'he', 'they'].find((p) => words.has(p));
  if (pronoun) {
    return answer(`Say who you mean by name. Nothing just before this tells me who "${pronoun}" is.`);
  }
  if (/^(@d\d+ ?)+$/.test(scope.shape)) {
    const when = formatDates(scope.dates);
    return answer(
      `I read each message on its own, so say what should happen on ${when}, like "Maria is out ${when}" or "Fill ${when}".`,
    );
  }
  if (scope.roles && RELATIVE.test(scope.shape))
    return answer('Give the total per shift, like "Friday nights need 2 RNs".');
  const pieces = scope.text.split(/\s*[,;]\s*(?:and |then )?|\s+(?:and then|then|and)\s+/i).filter(Boolean);
  if (pieces.length > 1 && pieces.every((p) => namesAChange(p, ctx, staff))) {
    return answer(
      "That's more than one change, so nothing changed. Send them one at a time:",
      pieces.map((p) => ({ label: p, message: p })),
    );
  }
  const offers = guesses(scope, ctx);
  if (offers.length)
    return answer("I didn't follow that. Nothing changed. Did you mean one of these?", offers);
  return answer(HINT);
}

/** Whether a piece of a message reads as a change on its own, even one that needs a question back. */
function namesAChange(piece: string, ctx: Context, staff: readonly Staff[]): boolean {
  try {
    const scope = readScope(piece, ctx, staff);
    return !!(matchIn(OUTREACH, scope.shape, scope, ctx) ?? commandIn(scope.shape, scope, ctx));
  } catch (error) {
    if (error instanceof Ask) return true;
    throw error;
  }
}

/** Messages the reader does follow, built from the people, dates and shifts this one named. */
function guesses(scope: Scope, ctx: Context): Choice[] {
  const person = scope.items.flatMap((i) => (i.kind === 'n' && i.staff.length === 1 ? i.staff : []))[0];
  const dates = scope.datesNamed ? scope.dates : [];
  const shift = scope.shifts?.[0];
  const on = (d: IsoDate) => [formatDay(d), shift].filter(Boolean).join(' ');
  const [first, last] = [dates[0], dates.at(-1)];
  // A day that's past is only read about: nothing on it changes.
  const ahead = first && last && last >= ctx.today;
  const messages = [
    ...(person && ahead
      ? [`${person.name} is out sick ${on(first)}`, `Put ${person.name} on ${on(last)}`]
      : []),
    ...(person && !first ? [`How many hours is ${person.name} working?`] : []),
    ...(first ? [`Who's working ${on(first)}?`] : []),
    ...(!person && ahead ? [`Fill ${on(first)}`] : []),
  ];
  return messages.map((m) => ({ label: m, message: m }));
}

/** The local interpreter on its own: a reading turned into one operation call or a reply. */
export function interpret(message: string, ctx: Context, staff: readonly Staff[]): Interpretation {
  const reading = read(message, ctx, staff);
  return 'intent' in reading ? reading.local : reading;
}
