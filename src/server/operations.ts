import { z } from 'zod';
import {
  addDays,
  dayNumber,
  daysFrom,
  formatDates,
  formatDay,
  formatShift,
  formatWeek,
  weekStartOf,
  weekDates,
  weekdayOf,
} from '../domain/dates';
import {
  ABSENCE_PHRASE,
  ROLE_LABEL,
  SKILL_LABEL,
  SHIFT_HOURS,
  SHIFT_INFO,
  pastDay,
  settled,
  SHIFTS,
  WEEKDAY_NAMES,
  absenceKindSchema,
  firstName,
  isoDateSchema,
  postLabel,
  roleSchema,
  postOf,
  samePost,
  shiftSchema,
  skillSchema,
  type Absence,
  type Assignment,
  type AssignmentDraft,
  type Edit,
  type Offer,
  type OfferChange,
  type OfferStatus,
  type Post,
  type IsoDate,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type Weekday,
  type World,
} from '../domain/model';
import type { Call, Choice, Details } from '../domain/api';
import { describePost, listOf, plural } from '../domain/text';
import { Bookings, describeBlocker, isAskable, stretches } from '../scheduler/constraints';
import { comparePosts, coverageOn, firstOn, openPosts } from '../scheduler/coverage';
import { awaiting, explainGap, pickable } from '../scheduler/fill';
import {
  afterEdit,
  edit,
  handoff,
  openOnly,
  planAgreed,
  planAvailability,
  planAssign,
  planCallout,
  planEndLeave,
  planCoverage,
  planFill,
  planReplace,
  planSwap,
  type Plan,
  answerCommand,
  askCommand,
} from '../scheduler/plans';
import { waysToClose, whoCanTake, type Takeover } from '../scheduler/cover';
import { describeCandidate, describeStretch, OVERTIME_HOURS, rank } from '../scheduler/rank';
import { outsideCommand, outsideFix, shortageFor, shortageLine } from '../scheduler/capacity';
import { fixesFor, noRepair } from '../scheduler/repair';
import { resolveStaff } from './chat/names';
import { firstSettled, plannedDiff } from './diff';
import { COMMUNITY } from './seed';
import { reply, type Outcome, type Reply } from './turn';

/**
 * Everything a message can ask for, as typed operations. Both interpreters pick
 * one of these; neither writes. Each `run` plans against the schedule as it is
 * at commit time and returns an Outcome for `runTurn`. Names arrive as typed and
 * are resolved here, so both interpreters share the same "who do you mean?".
 */

export interface Context {
  today: IsoDate;
  /** Monday of the week on screen. */
  week: IsoDate;
  /** Monday of the current week. Earlier weeks are closed. */
  from: IsoDate;
  /** Hours since midnight today: a shift that has ended today is as worked as a day that's past. */
  hour: number;
  /** An hour of outside cover, when one is configured: the only source of a cost estimate. */
  rate: number | null;
  /** Posts the newest applied change left open and still open: what "it" or "her shift" means. */
  opened: readonly Post[];
  /** The ask the last reply drafted, not yet sent as far as the record goes: what "Nina agreed" answers then. */
  drafted?: { staff: string; post: Post } | null;
  /** The booking the last reply suggested, and who it books: what "put her on it" means then. */
  suggested?: { staff: string; call: Call } | null;
}

/** The shift on the floor at this hour: before 7am it's still last night's. What "right now" means, typed or read by a model. */
export function onNow(ctx: Context): { dates: IsoDate[]; shift: Shift } {
  const { hour } = ctx;
  if (hour < SHIFT_INFO.day.start) return { dates: [addDays(ctx.today, -1)], shift: 'night' };
  const shift = SHIFTS.findLast((s) => SHIFT_INFO[s].start <= hour) ?? 'day';
  return { dates: [ctx.today], shift };
}

/** A reason to change nothing, raised anywhere inside `run` and turned into a reply. */
class Refusal extends Error {}

export const WEEKDAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export const weekdayName = (d: IsoDate) => WEEKDAYS[weekdayOf(d) - 1] ?? 'monday';
const name = z.string().min(1).describe("A team member's name as the manager wrote it, e.g. 'Maria'");
const date = isoDateSchema.describe('YYYY-MM-DD');

export interface Operation {
  description: string;
  /** Questions may only reach read-only operations. */
  readOnly: boolean;
  input: z.ZodType;
  /** Validates raw input, then plans. Throws Refusal to change nothing. */
  run: (world: World, input: unknown, ctx: Context) => Outcome;
}

function operation<S extends z.ZodType>(op: {
  description: string;
  readOnly: boolean;
  input: S;
  run: (world: World, input: z.output<S>, ctx: Context) => Outcome;
}): Operation {
  return {
    ...op,
    run: (world, raw, ctx) => {
      const parsed = op.input.safeParse(raw);
      if (!parsed.success) {
        throw new Refusal(
          `No change made. I couldn't use that request: ${z.prettifyError(parsed.error).replace(/\s+/g, ' ')}`,
        );
      }
      return op.run(world, parsed.data, ctx);
    },
  };
}

function person(world: World, query: string): Staff {
  const match = resolveStaff(world.staff, query);
  if (!match.ok) throw new Refusal(match.reason);
  return match.staff;
}

/**
 * Shifts that have ended are the record of what was worked: nothing changes
 * them, and nothing on them is open to fill or ask about. A day is past once its
 * night has ended. With a shift, that shift on each date is checked too.
 */
function editable(
  ctx: Context,
  dates: readonly IsoDate[],
  asked: 'change' | 'open' = 'change',
  shift?: Shift,
): void {
  const past = dates.filter((d) => pastDay(ctx, d));
  if (past.length) throw new Refusal(pastLine(past, asked));
  const ended = shift && dates.find((d) => settled(ctx, d, shift));
  if (shift && ended) throw new Refusal(endedLine(ended, shift, asked));
}

/** Why a write that reaches the record changes nothing: the day is past, or the shift has ended. */
function settledLine(
  at: { date: IsoDate; shift: Shift | null },
  asked: 'change' | 'open' = 'change',
): string {
  return at.shift ? endedLine(at.date, at.shift, asked) : pastLine([at.date], asked);
}

/** "Wed Dec 16 day ended at 3pm, so it stays as worked." */
function endedLine(date: IsoDate, shift: Shift, asked: 'change' | 'open'): string {
  const ends = `${formatShift(date, shift)} ended at ${SHIFT_INFO[shift].hours.split(' – ')[1] ?? ''}`;
  return asked === 'open'
    ? `${ends}, so nothing on it is open: it shows what was worked.`
    : `${ends}, so it stays as worked. I can change shifts still to come.`;
}

function pastLine(past: readonly IsoDate[], asked: 'change' | 'open'): string {
  const [verb, it] = past.length === 1 ? ['is', 'it'] : ['are', 'them'];
  return asked === 'open'
    ? `${formatDates(past)} ${verb} past, so nothing on ${it} is open: ${it === 'it' ? 'it shows' : 'they show'} what was worked.`
    : `${formatDates(past)} ${verb} past, so ${it === 'it' ? 'it stays' : 'they stay'} as worked. I can change today and later.`;
}

function datesBetween(start: IsoDate, end: IsoDate | undefined): IsoDate[] {
  const days = dayNumber(end ?? start) - dayNumber(start) + 1;
  if (days < 1) throw new Refusal(`${formatDay(end ?? start)} comes before ${formatDay(start)}.`);
  if (days > 28) throw new Refusal('Pick four weeks or less at a time.');
  return daysFrom(start, end ?? start);
}

/**
 * A plan becomes a write whose reply is the server's own summary, or a refusal.
 * When it leaves a post nobody can take, the reply lists the ways to close it,
 * fewest people first: who could be asked, and one same-day move.
 */
/** The days a staffing change books, frees or takes someone off; none for a change to the rules. */
function staffedDays(e: Edit): IsoDate[] {
  if (e.rules.length || e.overrides.length) return [];
  return [
    ...new Set([
      ...e.add.map((a) => a.date),
      ...e.remove.map((a) => a.date),
      ...[...e.absences, ...e.absencesRemoved].flatMap((a) => daysFrom(a.start, a.end)),
    ]),
  ].sort();
}

/** What's open on the days a change touches once it's made, when it opens or fills any. */
function openAfter(world: World, e: Edit): Details['open'] {
  const days = staffedDays(e);
  const after = openPosts(afterEdit(world, e), days);
  const newly = after.length - openPosts(world, days).length;
  // A change that leaves coverage as it was has nothing to count.
  if (!newly) return undefined;
  const [first] = after;
  const alike = first && after.every((p) => p.role === first.role && p.skill === first.skill);
  const on = [...new Set(after.map((p) => p.date))];
  return {
    newly,
    total: after.length,
    on: formatDates(on.length ? on : days),
    label: alike ? `${first.skill ? `${SKILL_LABEL[first.skill]} ` : ''}${ROLE_LABEL[first.role]}` : 'post',
  };
}

function fromPlan(world: World, plan: Plan): Exclude<Outcome, { kind: 'undo' }> {
  if (!plan.ok) return reply(plan.reason, false, choices(plan.choices ?? []));
  const open = openAfter(world, plan.edit);
  const listed = plan.gaps.reduce((n, g) => n + g.count, 0);
  // Once made, the reply says what's still open there beyond the gaps it lists.
  const remaining =
    open && open.total > listed ? [`${open.on} still has ${plural(open.total, open.label)} open.`] : [];
  const notes = [...plan.notes, ...remaining];
  const [gap] = plan.gaps;
  const after = gap && afterEdit(world, plan.edit);
  // A gap the roster can't cover however the day is arranged needs outside cover too, after whatever asking still closes.
  const short = after && shortageFor(after, gap.post);
  const fixes = !after ? [] : [...fixesFor(after, gap.post), ...(short ? [outsideFix(gap.post)] : [])];
  if (short) {
    notes.push(withInternal(shortageLine(short), fixes));
  } else if (gap && fixes.length) {
    notes.push(
      `Nobody can take ${describePost(gap.post)} as things stand. Ways to close it, fewest people first:`,
    );
  } else if (after && plan.gaps.length === 1) {
    notes.push(`${noRepair(after, gap.post)} Nobody could take it by agreeing to a stretch either.`);
  }
  return {
    kind: 'write',
    summary: plan.summary,
    does: plan.does,
    edit: plan.edit,
    text: [`${plan.summary}.`, ...notes].join(' '),
    notes,
    details: {
      gaps: plan.gaps.map((g) => ({ ...g.post, count: g.count, reason: g.reason })),
      ...(fixes.length && { fixes }),
      ...(open && { open }),
    },
  };
}

type Write = Extract<Outcome, { kind: 'write' }>;

/**
 * Leave follows the day a shift starts, so a night that starts the evening
 * before someone's first day out stays booked though it ends that morning. The
 * reply says so and asks whether it needs cover too.
 */
function withOvernight(world: World, outcome: Write, staff: Staff, start: IsoDate): Write {
  const eve = addDays(start, -1);
  const night = world.assignments.find(
    (a) => a.staffId === staff.id && a.date === eve && a.shift === 'night',
  );
  if (!night) return outcome;
  const first = firstName(staff);
  const note = `${first}'s ${formatShift(eve, 'night')} ends at 7am ${formatDay(start)} and stays booked: leave covers shifts that start on its days. Does that overnight need cover too?`;
  return { ...outcome, text: `${outcome.text} ${note}`, notes: [...outcome.notes, note] };
}

/** The shift someone holds on a date, if any: what a change to their day would touch. */
const heldOn = (world: World, staff: Staff, date: IsoDate) =>
  world.assignments.find((a) => a.staffId === staff.id && a.date === date)?.shift;

function nameOf(world: World, staffId: string): string {
  return world.staff.find((s) => s.id === staffId)?.name ?? staffId;
}

/** A proven shortage's line, and when asking or a move still closes part of it, that those come first. */
function withInternal(line: string, fixes: readonly { kind: string }[]): string {
  return fixes.some((f) => f.kind !== 'outside')
    ? `${line} Asking or a move can still close the rest, fewest people first:`
    : line;
}

/** How many posts exactly like `post` are open on its date. */
const openLike = (world: World, post: Post) =>
  openPosts(world, [post.date]).filter((p) => samePost(p, post)).length;

/**
 * Who could take a post, from the same search the inspector and the no-backup
 * mark use: the top three, or "no direct cover" with the ways to close it a gap
 * reply would give.
 */
function whoCould(t: Takeover, lead?: string, skill: Skill | null = null): Reply {
  // An open post counts every one like it, so two open read as two.
  const count = t.left ? 1 : Math.max(1, openLike(t.world, t.post));
  lead ??= t.left
    ? `If ${firstName(t.left)} can't make it, for ${describePost(t.post)}:`
    : `For ${describePost(t.post)}${count > 1 ? ` (${count} open)` : ''}:`;
  const named = (list: typeof t.ranking.eligible) =>
    list.slice(0, 3).map((c) => `${c.staff.name} (${describeCandidate(c)})`);
  if (skill) {
    const [holding, rest] = [
      t.ranking.eligible.filter((c) => c.staff.skills.includes(skill)),
      t.ranking.eligible.filter((c) => !c.staff.skills.includes(skill)),
    ];
    if (holding.length) return reply(`${lead} ${listOf(named(holding))} could, with ${SKILL_LABEL[skill]}.`);
    if (rest.length) {
      return reply(
        `${lead} nobody free holds ${SKILL_LABEL[skill]}. Without it, ${listOf(named(rest))} could.`,
      );
    }
  }
  if (t.left && !t.needed) {
    return reply(
      `${firstName(t.left)} is over the rule on ${formatShift(t.post.date, t.post.shift)}, so nobody needs to cover if they can't make it.`,
    );
  }
  // Anyone still to answer an ask that day is named apart: the app never picks them on its own.
  const free = pickable(t.world, t.ranking.eligible, t.post.date);
  const asked = t.ranking.eligible.flatMap((c) => {
    const ask = free.includes(c) ? undefined : awaiting(t.world, c.staff.id, t.post.date);
    return ask ? [`${c.staff.name} (asked about ${describePost(ask.post)})`] : [];
  });
  const waiting = asked.length ? ` Waiting on an answer: ${listOf(asked)}.` : '';
  const top = named(free);
  if (top.length) return reply(`${lead} ${listOf(top)} could.${waiting}`);
  if (waiting) return reply(`${lead} nobody else free.${waiting}`);
  const { fixes, noFix } = waysToClose(t);
  const why = explainGap(t.world.staff, t.post, t.ranking);
  const text = `${lead} no direct cover (${why}).`;
  if (fixes.some((f) => f.kind === 'outside')) {
    return reply(withInternal(`${text} ${noFix ?? ''}`.trim(), fixes), true, {
      gaps: [{ ...t.post, count, reason: why }],
      fixes,
    });
  }
  if (!fixes.length) return reply(`${text} ${noFix ?? ''}`.trim());
  // The post is still held: what could be done if it opens is said, not drafted.
  if (t.left) {
    return reply(
      `${text} It would take one of these, fewest people first: ${fixes.map((f) => f.text).join('; ')}.`,
    );
  }
  return reply(`${text} Ways to close it, fewest people first:`, true, {
    gaps: [{ ...t.post, count, reason: why }],
    fixes,
  });
}

type Asked = { date: IsoDate; shift?: Shift; role?: Role };

/** The shift someone holds on a date, checked against the shift and role the manager named. */
function heldBy(world: World, absent: Staff, q: Asked): Assignment {
  const held = world.assignments.find((a) => a.staffId === absent.id && a.date === q.date);
  if (!held) throw new Refusal(`${absent.name} isn't scheduled ${formatDay(q.date)}.`);
  if (q.shift && held.shift !== q.shift) {
    throw new Refusal(`${absent.name} works ${formatShift(q.date, held.shift)}, not ${q.shift}.`);
  }
  if (q.role && held.role !== q.role) {
    throw new Refusal(
      `${absent.name} works ${formatShift(q.date, held.shift)} as ${ROLE_LABEL[held.role]}, not ${ROLE_LABEL[q.role]}.`,
    );
  }
  return held;
}

type Wanted = Asked & { skill?: Skill | null };

const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * The open post someone would be asked about: the one booking them would take,
 * certified first, among those only askable rules keep them from. A post that
 * needs a certification they don't hold is never it. With no shift named and
 * more than one shift they could take, it asks which: an ask is about one post.
 */
function postToAsk(
  world: World,
  staff: Staff,
  q: Wanted,
  which?: (post: Post) => Choice,
): AssignmentDraft | Reply | string {
  const shifts = q.shift
    ? [q.shift]
    : SHIFTS.filter((s) => openPosts(world, [q.date]).some((p) => p.shift === s));
  let refused = '';
  const found: AssignmentDraft[] = [];
  for (const shift of shifts) {
    const plan = planAgreed(world, staff, { date: q.date, shift, role: q.role ?? null, skill: q.skill });
    const booked = plan.ok && plan.edit.add[0];
    if (booked) found.push(booked);
    else if (!plan.ok) refused ||= plan.reason.replace(/,? so nothing changed\.$/, '.');
  }
  const [one, ...more] = found;
  if (one && (!more.length || !which)) return one;
  if (one && which) {
    const posts = found.map(postOf);
    return reply(
      `No change made. Which shift is it, ${listOf(posts.map(describePost), 'or')}?`,
      false,
      choices(posts.map(which)),
    );
  }
  const when = `${q.shift ? formatShift(q.date, q.shift) : formatDay(q.date)}${q.role ? ` ${ROLE_LABEL[q.role]}` : ''}`;
  return refused || `Nothing is open ${when}.`;
}

/** The buttons an ask's draft carries: each names the exact post, so it never lands on another. */
function answers(staff: Staff, post: Post, asked: boolean): Choice[] {
  const first = firstName(staff);
  return [
    ...(asked
      ? []
      : [
          {
            label: 'Mark as asked',
            message: answerCommand(staff, post, 'asked'),
            call: { operation: 'asked', input: { staff: staff.name, ...postOf(post) } },
          },
        ]),
    {
      label: `${first} agreed`,
      message: answerCommand(staff, post, 'agreed'),
      call: { operation: 'agreed', input: { staff: staff.name, ...postOf(post) } },
    },
    {
      label: `${first} said no`,
      message: answerCommand(staff, post, 'declined'),
      call: { operation: 'declined', input: { staff: staff.name, ...postOf(post) } },
    },
  ];
}

/**
 * "Ask Ben to work Saturday day": a message for the manager to send, about one
 * exact open post. Drafting it stores nothing; "Mark as asked" or the answer
 * records it. Someone who couldn't take the post even by agreeing gets a no,
 * with who could instead. A shift someone still holds isn't open: their leave
 * is recorded first, on its own.
 */
function outreach(world: World, candidate: Staff, q: Wanted, absent: Staff | null): Outcome {
  const first = firstName(candidate);
  if (absent) {
    const held = world.assignments.find((a) => a.staffId === absent.id && a.date === q.date);
    if (held) {
      const day = formatDay(q.date);
      return reply(
        `No change made. ${absent.name} is still on ${describePost(held)}, so it isn't open to ask about yet. Record why ${firstName(absent)} is off first; the preview shows who could cover.`,
        false,
        choices([
          { label: `${firstName(absent)} is on PTO`, message: `${absent.name} is on PTO ${day}` },
          { label: `${firstName(absent)} is out sick`, message: `${absent.name} is out sick ${day}` },
          { label: `${firstName(absent)} can't work`, message: `${absent.name} can't work ${day}` },
        ]),
      );
    }
  }
  const booking = postToAsk(world, candidate, q, (post) => ({
    label: describePost(post),
    message: askCommand(candidate, post),
    call: { operation: 'ask_staff', input: { staff: candidate.name, ...postOf(post) } },
  }));
  if (typeof booking !== 'string' && 'kind' in booking) return booking;
  if (typeof booking === 'string') {
    const [open] = openPosts(world, [q.date]).filter(
      (p) => (!q.shift || p.shift === q.shift) && (!q.role || p.role === q.role),
    );
    if (!open) throw new Refusal(`${booking} There's nothing to ask ${first} about.`);
    const others = whoCould(whoCanTake(world, open), 'Instead:');
    return { ...others, text: `No: ${booking} ${others.text}` };
  }
  const post = postOf(booking);
  const prior = askOn(world, candidate, post)?.status;
  const hours = SHIFT_INFO[post.shift].hours.replace(/ – /, '-');
  const stretch = describeStretch(stretches(new Bookings(world), candidate, post) ?? [], post);
  const before = [
    prior === 'declined' ? ` ${first} said no to it before.` : '',
    stretch.length ? ` It's a stretch for ${first}: ${stretch.join('; ')}.` : '',
  ].join('');
  return reply(
    `Here's a message asking ${candidate.name} about ${describePost(post)}.${before} Nothing is booked or recorded: mark it as asked once you've sent it, or tell me ${first}'s answer.`,
    true,
    {
      outreach: {
        to: candidate.name,
        staffId: candidate.id,
        post,
        text: `Hi ${first}, could you work ${formatShift(post.date, post.shift)} (${hours}) as ${postLabel(post)}? Let me know either way.`,
      },
      choices: answers(candidate, post, prior !== undefined),
    },
  );
}

type Answered = Partial<Wanted>;

/** Where someone stands on one post ahead: whether they hold it, and the ask on record for it. */
interface Standing {
  post: Post;
  offer: Offer | null;
  held: Assignment | null;
}

type Answer = 'agreed' | 'declined' | 'changed_mind';

/**
 * The posts an answer could be about that fit what the manager named: every ask
 * on record ahead, and with a day named, the shifts they hold that day. The one
 * place a yes, a no or a change of mind is matched to a post, typed, read by a
 * model or pressed as a button.
 */
function standings(world: World, staff: Staff, q: Answered & { offer?: number }, ctx: Context): Standing[] {
  const held = (p: Post) =>
    world.assignments.find((a) => a.staffId === staff.id && a.date === p.date && a.shift === p.shift) ?? null;
  if (q.offer !== undefined) {
    const offer = world.offers.find((o) => o.id === q.offer && o.staffId === staff.id);
    if (!offer)
      throw new Refusal(`That ask to ${firstName(staff)} isn't on record anymore, so nothing changed.`);
    return [{ post: offer.post, offer, held: held(offer.post) }];
  }
  const fits = (p: Post) =>
    p.date >= ctx.today &&
    (!q.date || p.date === q.date) &&
    (!q.shift || p.shift === q.shift) &&
    (!q.role || p.role === q.role) &&
    (q.skill === undefined || p.skill === q.skill);
  const asks = world.offers
    .filter((o) => o.staffId === staff.id && fits(o.post))
    .map((o) => ({ post: o.post, offer: o, held: held(o.post) }));
  const booked = world.assignments
    .filter((a) => q.date && a.staffId === staff.id && fits(a) && !asks.some((s) => s.held === a))
    .map((a) => ({ post: postOf(a), offer: null, held: a }));
  return [...asks, ...booked].sort((a, b) => comparePosts(a.post, b.post));
}

/** Which of these an answer means: a yes is to an ask they don't hold, a no to one waiting or a shift they hold. */
function answerable(all: readonly Standing[], answer: Answer): Standing[] {
  if (answer === 'agreed') return all.filter((s) => s.offer && !s.held && s.offer.status !== 'agreed');
  if (answer === 'declined') return all.filter((s) => s.held || s.offer?.status === 'asked');
  return all.filter((s) => s.offer && s.offer.status !== 'asked');
}

function whichAsk(staff: Staff, found: readonly Standing[], answer: Answer): Reply {
  const verb = { agreed: 'agree to', declined: 'say no to', changed_mind: 'change their mind about' }[answer];
  const posts = found.map((s) => describePost(s.post));
  const asked = found.every((s) => s.offer) ? 'was asked about' : 'has';
  return reply(
    `No change made. ${firstName(staff)} ${asked} ${listOf(posts)}. Which did they ${verb}?`,
    false,
    choices(
      found.map((s) => ({
        label: describePost(s.post),
        message:
          answer === 'changed_mind'
            ? `${staff.name} changed their mind about ${formatShift(s.post.date, s.post.shift)} ${ROLE_LABEL[s.post.role]}`
            : answerCommand(staff, s.post, answer),
        call: {
          operation: answer,
          input: { staff: staff.name, ...(s.offer ? { offer: s.offer.id } : postOf(s.post)) },
        },
      })),
    ),
  );
}

/**
 * A yes or a no, settled for the one post it's about: a yes books it, a no to a
 * post they hold takes them off it as a call-out would, and a no to one they
 * don't is recorded. Nothing found returns null, for the caller to say so.
 */
function settle(
  world: World,
  staff: Staff,
  q: Answered & { offer?: number },
  ctx: Context,
  answer: Answer,
): Outcome | null {
  const all = standings(world, staff, q, ctx);
  const found = answerable(all, answer);
  if (found.length > 1) return whichAsk(staff, found, answer);
  const [one] = found;
  const yes = answer === 'agreed' || (answer === 'changed_mind' && one?.offer?.status === 'declined');
  if (one) {
    editable(ctx, [one.post.date], 'change', one.post.shift);
    if (yes && one.offer) return agree(world, staff, one.post, one.offer);
    if (one.held) return lateNo(world, staff, one, one.held);
    return decline(world, staff, one.offer, one.post);
  }
  // A change of mind with nothing answered yet: the one ask still waiting, if that's all there is, asks which way.
  const [waiting, ...more] = all.filter((s) => s.offer?.status === 'asked' && !s.held);
  if (answer !== 'changed_mind' || !waiting || more.length) return null;
  const first = firstName(staff);
  return reply(
    `No change made. ${first} hasn't answered about ${describePost(waiting.post)} yet. Did ${first} say yes or no?`,
    false,
    choices(
      (['agreed', 'declined'] as const).map((a) => ({
        label: a === 'agreed' ? `${first} agreed` : `${first} said no`,
        message: answerCommand(staff, waiting.post, a),
        call: { operation: a, input: { staff: staff.name, ...postOf(waiting.post) } },
      })),
    ),
  );
}

/** A write that only records what someone said or that they were asked. */
function record(summary: string, parts: Partial<Edit>, notes: string[] = [], details: Details = {}): Write {
  return {
    kind: 'write',
    summary,
    does: summary,
    edit: edit(parts),
    text: [`${summary}.`, ...notes].join(' '),
    notes,
    details,
  };
}

/** The ask on record to `staff` about exactly `post`, whatever its answer. */
function askOn(world: World, staff: Staff, post: Post): Offer | undefined {
  return world.offers.find((o) => o.staffId === staff.id && samePost(o.post, post));
}

/** An ask on `post` moving to `after`, from the ask already on record for it when there is one. */
function offerChange(
  staff: Staff,
  post: Post,
  prior: Offer | null | undefined,
  after: OfferStatus,
): OfferChange {
  return { id: prior?.id ?? null, staffId: staff.id, post, before: prior?.status ?? null, after };
}

/**
 * An ask or a no recorded again changes nothing: the ask on record stays as it
 * is. A no stays until they say yes, so asking again never clears it.
 */
function onRecord(staff: Staff, offer: Offer): Outcome {
  const first = firstName(staff);
  const post = describePost(offer.post);
  if (offer.status === 'asked')
    return reply(`Already on record: ${staff.name} was asked about ${post}.`, false);
  if (offer.status === 'agreed') return reply(`Already on record: ${staff.name} agreed to ${post}.`, false);
  return reply(
    `Already on record: ${staff.name} said no to ${post}. That stands until ${first} says yes.`,
    false,
    choices([
      {
        label: `${first} changed their mind`,
        message: answerCommand(staff, offer.post, 'agreed'),
        call: { operation: 'agreed', input: { staff: staff.name, offer: offer.id } },
      },
    ]),
  );
}

const withOffer = (outcome: Write, change: OfferChange): Write => ({
  ...outcome,
  edit: { ...outcome.edit, offers: [change] },
});

/**
 * "Ben agreed": books the exact post Ben was asked about, and records the yes
 * with it. If that post isn't open anymore or needs something else now, nothing
 * is booked and it says so: a yes never lands on a different post.
 */
function agree(world: World, staff: Staff, post: Post, offer: Offer | null): Outcome {
  const open = openPosts(world, [post.date]).some((p) => samePost(p, post));
  const plan = open ? planAgreed(world, staff, postOf(post)) : null;
  const booked = plan?.ok ? plan.edit.add[0] : undefined;
  if (plan?.ok && booked && samePost(booked, post)) {
    const outcome = fromPlan(world, plan);
    return outcome.kind === 'write' ? withOffer(outcome, offerChange(staff, post, offer, 'agreed')) : outcome;
  }
  // The reply already leads with "Nothing changed".
  const why =
    plan && !plan.ok ? plan.reason.replace(/,? so nothing changed\.$/, '.') : "that post isn't open anymore.";
  return reply(
    `Nothing changed. ${firstName(staff)} was asked about ${describePost(post)}, and it's changed since: ${why} Ask ${firstName(staff)} again about what's open now?`,
    false,
    choices([
      {
        label: `Ask ${firstName(staff)} again`,
        message: `Ask ${staff.name} to work ${formatDay(post.date)}`,
        call: { operation: 'ask_staff', input: { staff: staff.name, date: post.date } },
      },
    ]),
  );
}

/**
 * "Ben said no": the no is recorded against that exact post, so Ben comes last
 * for it, and the reply says who could take it instead. Naming Ben later still
 * books him, and a later yes is taken.
 */
function decline(world: World, staff: Staff, offer: Offer | null, post: Post): Outcome {
  const prior = offer ?? askOn(world, staff, post);
  if (prior?.status === 'declined') return onRecord(staff, prior);
  const change = offerChange(staff, post, prior, 'declined');
  const after = afterEdit(world, edit({ offers: [change] }));
  const open = openPosts(after, [post.date]).find((p) => samePost(p, post));
  const summary = `${staff.name} said no to ${describePost(post)}`;
  if (!open)
    return record(summary, { offers: [change] }, ['That post is covered now, so nobody else needs asking.']);
  const next = whoCould(whoCanTake(after, open), 'Who could instead:');
  return record(summary, { offers: [change] }, [next.text], next.details);
}

/**
 * A no from someone already on the post, whether they agreed to it or were
 * booked by name: it's a call-out from that shift, previewed as one, with the no recorded.
 */
function lateNo(world: World, staff: Staff, s: Standing, held: Assignment): Outcome {
  const no = s.offer?.status === 'declined' ? null : offerChange(staff, s.post, s.offer, 'declined');
  // Planned with the no recorded, so the cover it finds never reads them as still waiting.
  const after = no ? afterEdit(world, edit({ offers: [no] })) : world;
  const outcome = fromPlan(
    after,
    planCallout(after, staff, held.date, held.date, 'unavailable', null, false, held.shift),
  );
  if (outcome.kind !== 'write') return outcome;
  const note = `${staff.name} said no to ${describePost(s.post)} after being booked on it, so this takes them off it.`;
  const noted = { ...outcome, text: `${outcome.text} ${note}`, notes: [note, ...outcome.notes] };
  return no ? withOffer(noted, no) : noted;
}

/** Anyone a named booking puts on a day they have an unanswered ask for, so the manager can square it with them. */
function withAsksOut(world: World, outcome: Outcome): Outcome {
  if (outcome.kind !== 'write') return outcome;
  const notes = outcome.edit.add.flatMap((a) =>
    world.offers
      .filter((o) => o.status === 'asked' && o.staffId === a.staffId && o.post.date === a.date)
      .map(
        (o) =>
          `${nameOf(world, a.staffId)} was asked about ${describePost(o.post)} and hasn't answered; this books them on ${formatShift(a.date, a.shift)}.`,
      ),
  );
  return notes.length ? { ...outcome, notes: [...outcome.notes, ...new Set(notes)] } : outcome;
}

/**
 * "Can Lily cover for Maria Saturday?" asks the handoff question the "Give
 * Maria's Saturday to Lily" plan asks, against the post Maria's leaving opens.
 */
function coverFor(
  world: World,
  absent: Staff,
  q: Asked,
  candidate: Staff | null,
  skill: Skill | null = null,
): Outcome {
  const held = heldBy(world, absent, q);
  const t = whoCanTake(world, held);
  if (!candidate) return whoCould(t, undefined, skill);
  const { post, blocker } = handoff(world, held, candidate);
  if (blocker) {
    // Hours, usual days and a no are theirs to stretch: that's a yes if they agree, not a no.
    const askable = stretches(new Bookings(t.world), candidate, post);
    const others = whoCould(t, askable ? 'Otherwise:' : 'Instead:');
    const answer = askable ? `Only if ${firstName(candidate)} agrees` : 'No';
    return {
      ...others,
      text: `${answer}: ${describeBlocker(candidate, post, blocker)}. ${others.kind === 'reply' ? others.text : ''}`,
    };
  }
  const command = `Give ${absent.name}'s ${formatDay(q.date)} to ${candidate.name}`;
  return reply(`Yes, ${candidate.name} could take ${firstName(absent)}'s ${describePost(post)}.`, true, {
    suggestion: {
      label: 'Draft it',
      message: command,
      call: {
        operation: 'replace',
        input: { staff: absent.name, date: q.date, replacement: candidate.name },
      },
    },
  });
}

/**
 * "Can Hana cover Friday evening LPN?" plans the same move "Put Hana on Friday
 * evening as LPN" would, backfill included, and says yes only when that plan
 * works. With every matching post taken, it asks the handoff question for each
 * holder and only says yes for a post the candidate could actually take.
 */
function coverOpen(
  world: World,
  q: Asked,
  candidate: Staff | null,
  skill: Skill | null = null,
  general = false,
): Outcome {
  const when = q.shift ? formatShift(q.date, q.shift) : formatDay(q.date);
  const fits = (p: Post) =>
    (!q.shift || p.shift === q.shift) && (!q.role || p.role === q.role) && (!general || p.skill === null);
  // A named certification puts the post that needs it first.
  const open = openPosts(world, [q.date])
    .filter(fits)
    .sort(
      (a, b) =>
        Number(!!skill && b.skill === skill) - Number(!!skill && a.skill === skill) || comparePosts(a, b),
    );
  if (!candidate) {
    const [post] = open;
    if (!post) throw new Refusal(`Nothing is open ${when}.`);
    return whoCould(whoCanTake(world, post), undefined, skill);
  }
  let refused: string | null = null;
  let consent: { reason: string; choices: Choice[] } | null = null;
  for (const shift of SHIFTS.filter((s) => open.some((p) => p.shift === s))) {
    const plan = planAssign(world, candidate, { date: q.date, shift, role: q.role ?? null }, null);
    if (!plan.ok) {
      // Only their yes stands in the way: that's a maybe, with the same two buttons naming them gives.
      if (plan.choices?.length)
        consent ??= { reason: plan.reason.replace(/^No change made\. /, ''), choices: plan.choices };
      refused ??= plan.reason;
      continue;
    }
    const [placed, backfill] = plan.edit.add;
    if (!placed) continue;
    const [left] = plan.edit.remove;
    // Taking it means leaving a shift already booked: a move two people have to agree to, as the fixes say.
    const answer =
      left && backfill
        ? `Not directly: ${candidate.name} works ${describePost(left)}. Moving ${firstName(candidate)} to the open ${describePost(placed)} works if ${nameOf(world, backfill.staffId)} covers the ${left.shift}. That changes ${firstName(candidate)}'s shift and adds ${firstName(world.staff.find((x) => x.id === backfill.staffId) ?? candidate)}'s, so ask both first.`
        : `Yes, ${candidate.name} could take the open ${describePost(placed)}.`;
    return reply([answer, ...plan.notes].join(' '), true, {
      suggestion: {
        label: left && backfill ? 'Draft the move' : 'Draft it',
        message: `Put ${candidate.name} on ${formatShift(q.date, shift)} as ${ROLE_LABEL[placed.role]}`,
        call: {
          operation: 'assign',
          input: { staff: candidate.name, date: q.date, shift, role: placed.role },
        },
      },
    });
  }
  const [post] = open;
  if (post && consent) {
    const others = whoCould(whoCanTake(world, post), 'Otherwise:');
    return {
      ...others,
      text: `Only if ${firstName(candidate)} agrees: ${consent.reason} ${others.kind === 'reply' ? others.text : ''}`,
      details: { ...others.details, choices: consent.choices },
    };
  }
  if (post) {
    const others = whoCould(whoCanTake(world, post), 'Instead:');
    return { ...others, text: `No: ${refused ?? 'that post is taken.'} ${others.text}` };
  }
  const held = world.assignments.filter((a) => a.date === q.date && fits(a) && a.staffId !== candidate.id);
  if (!held.length)
    throw new Refusal(`Nothing is scheduled ${when}${q.role ? ` for ${ROLE_LABEL[q.role]}` : ''}.`);
  const tries = held.map((a) => ({ from: a, ...handoff(world, a, candidate) }));
  const viable = tries.filter((t) => !t.blocker);
  const holder = (a: Assignment) => world.staff.find((s) => s.id === a.staffId);
  const [best] = viable;
  if (best) {
    const names = viable.map((t) => holder(t.from)?.name ?? '');
    const from = holder(best.from);
    return reply(
      `${when} is full, but ${candidate.name} could take over from ${listOf(names, 'or')}.`,
      true,
      {
        suggestion: {
          label: 'Draft it',
          message: `Give ${from?.name ?? ''}'s ${formatDay(q.date)} to ${candidate.name}`,
          call: {
            operation: 'replace',
            input: { staff: from?.name ?? '', date: q.date, replacement: candidate.name },
          },
        },
      },
    );
  }
  // Posts in a role they don't hold say nothing about them once there are posts in one they do.
  const theirs = tries.filter((t) => candidate.roles.includes(t.from.role));
  // A hard rule is said before anything they could agree to stretch.
  const reasons = [
    ...new Set(
      (theirs.length ? theirs : tries)
        .toSorted(
          (a, b) => Number(!!a.blocker && isAskable(a.blocker)) - Number(!!b.blocker && isAskable(b.blocker)),
        )
        .map((t) => (t.blocker ? describeBlocker(candidate, t.post, t.blocker) : '')),
    ),
  ];
  return reply(`No: ${when} is full, and ${listOf(sameDayOnce(reasons), 'and')}.`);
}

/** "Ben doesn't usually work Saturday days" and "… Saturday nights" read as one reason. */
function sameDayOnce(reasons: readonly string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const reason of reasons) {
    const [, head = reason, shift] = /^(.* doesn't usually work \w+) (\w+)$/.exec(reason) ?? [];
    groups.set(head, [...(groups.get(head) ?? []), ...(shift ? [shift] : [])]);
  }
  return [...groups].map(([head, shifts]) => (shifts.length ? `${head} ${listOf(shifts, 'or')}` : head));
}

/** One day's people by shift, what's still open and who is out. A shift that has ended shows what was worked. */
function working(world: World, date: IsoDate, only: Shift | undefined, ctx: Context): string {
  const coverage = coverageOn(world, date);
  const text = SHIFTS.filter((shift) => !only || shift === only).flatMap((shift) => {
    const here = coverage.filter((c) => c.shift === shift);
    const closed = settled(ctx, date, shift);
    const people = here.flatMap((c) =>
      c.assigned.map((a) => {
        const skill = closed ? a.skill : c.skilled.includes(a.id) ? c.rule.skill : null;
        return `${nameOf(world, a.staffId)} (${postLabel({ role: a.role, skill })})`;
      }),
    );
    const open = closed
      ? []
      : here.flatMap((c) => [
          ...(c.openSkilled
            ? [`${c.openSkilled} ${postLabel({ role: c.role, skill: c.rule.skill })} open`]
            : []),
          ...(c.openGeneral ? [`${c.openGeneral} ${ROLE_LABEL[c.role]} open`] : []),
        ]);
    const all = [...people, ...open];
    return all.length ? [`${SHIFT_INFO[shift].label}: ${all.join(', ')}.`] : [];
  });
  const out = world.absences.filter(
    (a) => a.start <= date && date <= a.end && (!only || a.shift === null || a.shift === only),
  );
  if (out.length) {
    const why = (a: Absence) => `${ABSENCE_PHRASE[a.kind]}${a.shift ? `, ${a.shift} shift` : ''}`;
    text.push(`Out: ${listOf(out.map((a) => `${nameOf(world, a.staffId)} (${why(a)})`))}.`);
  }
  const when = only ? formatShift(date, only) : formatDay(date);
  return text.length ? `${when}\n${text.join('\n')}` : `Nobody is scheduled ${when}.`;
}

/** One person's shifts on the dates asked about, and any leave there: a yes or no when it's one date. */
function shiftsOf(world: World, staff: Staff, dates: IsoDate[], only: Shift | undefined): string {
  const held = world.assignments
    .filter((a) => a.staffId === staff.id && dates.includes(a.date) && (!only || a.shift === only))
    .toSorted((a, b) => a.date.localeCompare(b.date) || SHIFTS.indexOf(a.shift) - SHIFTS.indexOf(b.shift));
  const away = world.absences.filter(
    (a) =>
      a.staffId === staff.id &&
      dates.some((d) => a.start <= d && d <= a.end) &&
      (!only || a.shift === null || a.shift === only),
  );
  const span =
    dates.length === 1
      ? only
        ? formatShift(dates[0] ?? '', only)
        : formatDay(dates[0] ?? '')
      : formatDates(dates);
  const out = away.map((a) => {
    const days = dates.filter((d) => a.start <= d && d <= a.end);
    return `${ABSENCE_PHRASE[a.kind]} ${formatDates(days)}${a.shift ? ` ${a.shift}` : ''}`;
  });
  const leave = out.length ? ` ${staff.name} is ${listOf(out)}.` : '';
  const each = held.map((a) => `${formatShift(a.date, a.shift)} (${postLabel(a)})`);
  if (dates.length === 1) {
    return each.length
      ? `Yes: ${staff.name} works ${listOf(each)}.${leave}`
      : `No: ${staff.name} isn't scheduled ${span}.${leave}`;
  }
  return each.length
    ? `${staff.name}, ${span}: ${listOf(each)}.${leave}`
    : `${staff.name} isn't scheduled ${span}.${leave}`;
}

/** Messages the manager could send next. One is also the suggestion today's web app drafts. */
export function choices(list: readonly Choice[]): Details {
  if (!list.length) return {};
  const [only] = list;
  return list.length === 1 && only ? { choices: [...list], suggestion: only } : { choices: [...list] };
}

export const OPERATIONS = {
  set_coverage: operation({
    description:
      'Set how many people of a role a shift needs on given weekdays. Totals per shift, never increments. ' +
      'For a one-off on particular dates, pass them as only: those dates alone change, and the weekly rule is untouched. ' +
      'Set fill to true only if the manager also asks to fill the new openings.',
    readOnly: false,
    input: z.strictObject({
      rules: z
        .array(
          z.strictObject({
            days: z.array(z.enum(WEEKDAYS)).min(1),
            shift: shiftSchema,
            role: roleSchema,
            total: z.number().int().min(0).max(99),
            skilled: z
              .strictObject({ skill: skillSchema, count: z.number().int().min(0).max(99) })
              .optional()
              .describe('Only when the manager says how many of them need a certification'),
          }),
        )
        .min(1),
      from: date
        .optional()
        .describe('Only when the manager names the day it starts; otherwise it starts today'),
      only: z
        .array(date)
        .min(1)
        .max(7)
        .optional()
        .describe('Only for a one-off: the dates it holds on, one per weekday; days is then ignored'),
      fill: z.boolean().default(false),
      confirmed: z
        .boolean()
        .optional()
        .describe('Only when the manager confirmed a total above everyone who works the role'),
    }),
    run: (world, input, ctx) => {
      const only = input.only?.toSorted();
      const start = only?.[0] ?? input.from ?? ctx.today;
      editable(ctx, [start]);
      if (only && new Set(only.map(weekdayOf)).size < only.length) {
        throw new Refusal('A one-off takes one date per weekday. Send each week on its own.');
      }
      // One date list never stretches over rules that name their own days.
      if (only && new Set(input.rules.map((r) => r.days.toSorted().join())).size > 1) {
        throw new Refusal('Those are separate changes for different days. Send them one at a time.');
      }
      const weekdays = (days: readonly Weekday[]) => (only ? only.map(weekdayOf) : days);
      const targets = input.rules.flatMap((r) =>
        weekdays(r.days.map((d) => WEEKDAYS.indexOf(d) + 1)).map((weekday) => ({
          weekday,
          shift: r.shift,
          role: r.role,
          total: r.total,
          skilled: r.skilled ?? null,
        })),
      );
      // Demand is demand, but a total above everyone who could ever work it is checked once.
      const beyond = input.confirmed
        ? undefined
        : targets.find((t) => t.total > world.staff.filter((s) => s.roles.includes(t.role)).length);
      if (beyond) {
        const role = ROLE_LABEL[beyond.role];
        const holders = world.staff.filter((s) => s.roles.includes(beyond.role)).length;
        return reply(
          `No change made. ${plural(beyond.total, role)} is more than the ${plural(holders, 'person', 'people')} on the team who work as ${role}, so at least ${beyond.total - holders} would stay open ${only ? (only.length > 1 ? 'on those days' : 'that day') : 'every time'}. Set it anyway?`,
          false,
          choices([
            {
              label: 'Set it anyway',
              message: 'Set it anyway',
              call: { operation: 'set_coverage', input: { ...input, confirmed: true } },
            },
          ]),
        );
      }
      // A weekly change whose first shift has already ended starts with the next day it names.
      const from =
        !only && targets.some((t) => settled(ctx, firstOn(start, t.weekday), t.shift))
          ? (targets.map((t) => firstOn(addDays(start, 1), t.weekday)).sort()[0] ?? start)
          : start;
      // A weekly change fills from the day it starts through the end of that week, or of the week on screen if later.
      const through = [weekStartOf(from), ctx.week].sort().at(-1) ?? ctx.week;
      const fillDates = input.fill
        ? (only ?? datesBetween(from, addDays(through, 6))).filter((d) => !pastDay(ctx, d))
        : null;
      return fromPlan(
        world,
        planCoverage(world, targets, {
          from,
          fillDates,
          ahead: (p) => !settled(ctx, p.date, p.shift),
          ...(only ? { only } : {}),
        }),
      );
    },
  }),

  fill: operation({
    description:
      'Fill open shifts with the best eligible people, from start to end (omit end for one day). ' +
      'For the whole week on screen pass its Monday and Sunday. Optionally only some weekdays, shifts or roles.',
    readOnly: false,
    input: z.strictObject({
      start: date,
      end: date.optional(),
      weekdays: z.array(z.enum(WEEKDAYS)).min(1).optional(),
      shifts: z.array(shiftSchema).min(1).optional(),
      roles: z.array(roleSchema).min(1).optional(),
    }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end).filter(
        (d) => !input.weekdays || input.weekdays.includes(weekdayName(d)),
      );
      // A range that runs into the past fills only the days still ahead.
      const ahead = dates.filter((d) => !pastDay(ctx, d));
      editable(ctx, ahead.length ? ahead : dates);
      const outcome = fromPlan(
        world,
        planFill(world, ahead, {
          shifts: input.shifts ?? null,
          roles: input.roles ?? null,
          ahead: (p) => !settled(ctx, p.date, p.shift),
        }),
      );
      return outcome;
    },
  }),

  callout: operation({
    description:
      "Record that someone is out or can't work, and backfill only the shifts they held. Use for call-outs, time " +
      "off and \"can't work\", whether or not they're booked. Kind: sick when they're ill, pto for time off " +
      'whatever the reason, personal for a personal or family matter, unavailable when no reason is given. With ' +
      'shift, only that shift on each day.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      start: date,
      end: date.optional(),
      shift: shiftSchema.optional(),
      kind: absenceKindSchema.default('unavailable'),
      cover: name.optional().describe('Only when the manager names who covers'),
      requested: z
        .boolean()
        .optional()
        .describe(
          'The person asked for this time off ("requested", "asked for", "wants"): the change approves it',
        ),
    }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end);
      editable(ctx, dates);
      const cover = input.cover ? person(world, input.cover) : null;
      const staff = person(world, input.staff);
      const end = dates.at(-1) ?? input.start;
      // Out after their shift there ended: that shift was worked and stays.
      const worked = world.assignments.find(
        (a) =>
          a.staffId === staff.id &&
          dates.includes(a.date) &&
          (!input.shift || a.shift === input.shift) &&
          settled(ctx, a.date, a.shift),
      );
      if (worked) {
        const next = addDays(worked.date, 1);
        return reply(
          `${staff.name}'s ${endedLine(worked.date, worked.shift, 'change')}`,
          false,
          choices(
            end > worked.date
              ? [
                  {
                    label: `Log ${firstName(staff)} out from ${formatDay(next)}`,
                    message: `${staff.name} is ${ABSENCE_PHRASE[input.kind]} ${end > next ? `${formatDay(next)} to ${formatDay(end)}` : formatDay(next)}`,
                    call: { operation: 'callout', input: { ...input, start: next, end } },
                  },
                ]
              : [],
          ),
        );
      }
      const outcome = fromPlan(
        world,
        planCallout(
          world,
          staff,
          input.start,
          end,
          input.kind,
          cover,
          input.requested ?? false,
          input.shift ?? null,
        ),
      );
      return outcome.kind === 'write' && !input.shift
        ? withOvernight(world, outcome, staff, input.start)
        : outcome;
    },
  }),

  end_leave: operation({
    description:
      'Take back leave logged by mistake ("Maria isn\'t out Saturday after all"). Keeps whoever covered; the person is bookable again.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      start: date,
      end: date.optional(),
      kind: absenceKindSchema
        .optional()
        .describe('Only when the manager names the kind they take back, like "cancel her PTO"'),
      shift: shiftSchema.optional().describe('Only when the manager names the one shift they are back for'),
    }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end);
      editable(ctx, dates);
      const end = dates.at(-1) ?? input.start;
      const staff = person(world, input.staff);
      return fromPlan(
        world,
        planEndLeave(world, staff, input.start, end, input.kind ?? null, input.shift ?? null),
      );
    },
  }),

  swap: operation({
    description: "Trade two people's shifts on one date.",
    readOnly: false,
    input: z.strictObject({ first: name, second: name, date }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const [first, second] = [person(world, input.first), person(world, input.second)];
      for (const staff of [first, second])
        editable(ctx, [input.date], 'change', heldOn(world, staff, input.date));
      return fromPlan(world, planSwap(world, first, second, input.date));
    },
  }),

  replace: operation({
    description:
      'Take someone off their shift on a date and give it to a named replacement or the best eligible person. Records no absence.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date,
      shift: shiftSchema.optional().describe('Only when the manager names the shift they work'),
      replacement: name.optional(),
    }),
    run: (world, input, ctx) => {
      const replacement = input.replacement ? person(world, input.replacement) : null;
      const staff = person(world, input.staff);
      editable(ctx, [input.date], 'change', input.shift ?? heldOn(world, staff, input.date));
      return withAsksOut(
        world,
        fromPlan(world, planReplace(world, staff, input.date, replacement, input.shift ?? null)),
      );
    },
  }),

  assign: operation({
    description:
      'Put someone on an open post. If they already work that day it is a move, backfill names who covers their old shift, and backfillShift is that shift when the manager names it.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date,
      shift: shiftSchema,
      role: roleSchema.optional(),
      backfill: name.optional(),
      backfillShift: shiftSchema.optional(),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date], 'change', input.shift);
      const backfill = input.backfill ? person(world, input.backfill) : null;
      const target = { date: input.date, shift: input.shift, role: input.role ?? null };
      const staff = person(world, input.staff);
      return withAsksOut(
        world,
        fromPlan(world, planAssign(world, staff, target, backfill, input.backfillShift ?? null)),
      );
    },
  }),

  asked: operation({
    description:
      'Record that the manager asked someone about an open shift, so the ask shows as waiting. For "I asked X", ' +
      '"I texted X about ...". Books nothing.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date], 'change', input.shift);
      const staff = person(world, input.staff);
      const booking = postToAsk(world, staff, input, (post) => ({
        label: describePost(post),
        message: answerCommand(staff, post, 'asked'),
        call: { operation: 'asked', input: { staff: staff.name, ...postOf(post) } },
      }));
      if (typeof booking === 'string') throw new Refusal(booking);
      if ('kind' in booking) return booking;
      const post = postOf(booking);
      const prior = askOn(world, staff, post);
      if (prior) return onRecord(staff, prior);
      const change = offerChange(staff, post, null, 'asked');
      const summary = `Asked ${staff.name} about ${describePost(post)}`;
      return record(summary, { offers: [change] }, [], choices(answers(staff, post, true)));
    },
  }),

  agreed: operation({
    description:
      'Book someone who said yes. With no date it books what they were asked about, exactly as asked. With a ' +
      'date and shift it books that open shift, even outside their usual availability or past their contracted hours. ' +
      'Only when the manager says the person agreed or said yes.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date: date.optional(),
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
      offer: z.int().optional().describe('The id of the open ask they answered, when one is listed'),
    }),
    run: (world, input, ctx) => {
      const staff = person(world, input.staff);
      const settled = settle(world, staff, input, ctx, 'agreed');
      if (settled) return settled;
      if (!input.date) {
        throw new Refusal(
          `${staff.name} has no ask waiting. Say what they agreed to, like "${firstName(staff)} agreed to work Saturday day".`,
        );
      }
      editable(ctx, [input.date], 'change', input.shift);
      if (!input.shift) {
        const day = formatDay(input.date);
        const role = input.role ? ` ${ROLE_LABEL[input.role]}` : '';
        return reply(
          `No change made. Which shift did ${firstName(staff)} agree to ${day}: day, evening or night?`,
          false,
          choices(
            SHIFTS.map((s) => ({ label: s, message: `${staff.name} agreed to work ${day} ${s}${role}` })),
          ),
        );
      }
      const target = { date: input.date, shift: input.shift, role: input.role ?? null, skill: input.skill };
      const plan = planAgreed(world, staff, target);
      const outcome = fromPlan(world, plan);
      const booked = plan.ok ? plan.edit.add[0] : undefined;
      if (outcome.kind !== 'write' || !booked) return outcome;
      const post = postOf(booked);
      return withOffer(outcome, offerChange(staff, post, askOn(world, staff, post), 'agreed'));
    },
  }),

  declined: operation({
    description:
      'Someone said no to a shift they were asked about: record it so they come last for it, and say who could ' +
      "instead. Not for someone who can't work a day: that is a callout.",
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date: date.optional(),
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
      offer: z.int().optional().describe('The id of the open ask they answered, when one is listed'),
    }),
    run: (world, input, ctx) => {
      const staff = person(world, input.staff);
      const settled = settle(world, staff, input, ctx, 'declined');
      if (settled) return settled;
      if (input.date && input.shift && input.role && input.skill !== undefined) {
        editable(ctx, [input.date]);
        const post = { date: input.date, shift: input.shift, role: input.role, skill: input.skill };
        return decline(world, staff, null, post);
      }
      // A shift named without its role reads as the post they'd have been asked about, as an ask does.
      if (input.date && input.shift) {
        editable(ctx, [input.date]);
        const booking = postToAsk(world, staff, { ...input, date: input.date, shift: input.shift });
        if (typeof booking !== 'string' && !('kind' in booking))
          return decline(world, staff, null, postOf(booking));
      }
      const when = input.date
        ? ` for ${input.shift ? formatShift(input.date, input.shift) : formatDay(input.date)}`
        : '';
      return reply(
        `${staff.name} has no ask waiting${when}, so nothing is booked and the schedule is unchanged.`,
      );
    },
  }),

  changed_mind: operation({
    description:
      'Someone changed their mind about a shift they answered: a yes becomes a no (taking them off it, with cover, ' +
      "when they're booked) and a no becomes a yes. With no answer on record it asks which way.",
    readOnly: false,
    input: z.strictObject({
      staff: name,
      date: date.optional(),
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
      offer: z.int().optional().describe('The id of the answered ask, when one is listed'),
    }),
    run: (world, input, ctx) => {
      const staff = person(world, input.staff);
      const settled = settle(world, staff, input, ctx, 'changed_mind');
      if (settled) return settled;
      throw new Refusal(`${staff.name} has no answer on record to change, so nothing changed.`);
    },
  }),

  who_is_working: operation({
    description:
      'Answer who is working on each date asked about (every day of a range, or only the days named), optionally one shift, and who is out. ' +
      'With staff, answer when that one person works on those dates: "Is Maria working Friday?", "When is Maria working this week?".',
    readOnly: true,
    input: z.strictObject({
      dates: z.array(date).min(1).max(7),
      shift: shiftSchema.optional(),
      staff: name.optional(),
    }),
    run: (world, input, ctx) => {
      const dates = [...new Set(input.dates)].sort();
      if (input.staff) return reply(shiftsOf(world, person(world, input.staff), dates, input.shift));
      return reply(dates.map((d) => working(world, d, input.shift, ctx)).join('\n\n'));
    },
  }),

  staffing_need: operation({
    description:
      'Answer what a date needs, by shift and role: the total, how many with a certification, whether that comes ' +
      'from the weekly rule or a one-off for that date, and who is booked against it. For "Are 3 CNAs required ' +
      'Saturday day?" pass the count asked about, and the skill too when the count is of certified staff, as in ' +
      '"Are 2 memory care CNAs required?".',
    readOnly: true,
    input: z.strictObject({
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      count: z.number().int().min(0).optional(),
      skill: skillSchema.optional(),
    }),
    run: (world, input) => {
      const cells = coverageOn(world, input.date).filter(
        (c) =>
          (!input.shift || c.shift === input.shift) &&
          (!input.role || c.role === input.role) &&
          (c.rule.total > 0 || c.assigned.length > 0 || !!input.role),
      );
      const when = input.shift ? formatShift(input.date, input.shift) : formatDay(input.date);
      if (!cells.length) return reply(`${when} needs nobody.`);
      const line = (c: (typeof cells)[number]) => {
        const certified =
          c.rule.skill && c.rule.skilled ? `, ${c.rule.skilled} with ${SKILL_LABEL[c.rule.skill]}` : '';
        const oneOff = world.overrides.some(
          (o) => o.date === input.date && o.shift === c.shift && o.role === c.role,
        );
        const from = oneOff
          ? `a one-off for ${formatDay(input.date)}`
          : `every ${WEEKDAY_NAMES[weekdayOf(input.date) - 1]}'s rule`;
        const booked = listOf(c.assigned.map((a) => nameOf(world, a.staffId)));
        return `${plural(c.rule.total, ROLE_LABEL[c.role])}${certified} (${from}). Booked: ${booked || 'nobody'}.`;
      };
      const [only, ...more] = cells;
      if (only && !more.length) {
        // A count of certified staff is checked against the certified posts, not the total.
        const needed = !input.skill
          ? only.rule.total
          : only.rule.skill === input.skill
            ? only.rule.skilled
            : 0;
        const asked = input.skill ? `${input.count} with ${SKILL_LABEL[input.skill]}` : `${input.count}`;
        const verdict =
          input.count === undefined ? '' : needed === input.count ? 'Yes: ' : `No, not ${asked}: `;
        return reply(`${verdict}${when} needs ${line(only)}`);
      }
      const label = (c: (typeof cells)[number]) => (input.shift ? '' : `${SHIFT_INFO[c.shift].label}: `);
      return reply(`${when} needs:\n${cells.map((c) => `• ${label(c)}${line(c)}`).join('\n')}`);
    },
  }),

  set_availability: operation({
    description:
      "Change someone's usual availability from today on: weekdays they can now work, or can no longer work. " +
      'Omit shifts for every shift when they can no longer work, or the shifts they already work when they can now. ' +
      'Not for one date: that is leave, or a no to an ask.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      weekdays: z.array(z.enum(WEEKDAYS)).min(1),
      shifts: z.array(shiftSchema).min(1).optional(),
      available: z.boolean(),
    }),
    run: (world, input, ctx) => {
      const staff = person(world, input.staff);
      const usual = [...new Set(staff.availability.map((w) => w.shift))];
      const shifts =
        input.shifts ?? (input.available ? SHIFTS.filter((s) => usual.includes(s)) : [...SHIFTS]);
      if (!shifts.length)
        throw new Refusal(`Which shifts can ${firstName(staff)} work: day, evening or night?`);
      const weekdays = input.weekdays.map((d) => WEEKDAYS.indexOf(d) + 1);
      return fromPlan(
        world,
        planAvailability(world, staff, { weekdays, shifts, available: input.available }, ctx.today),
      );
    },
  }),

  hours: operation({
    description:
      "Answer each person's booked hours in a week against their weekly hours: the most booked, " +
      'core staff under their hours, anyone over by agreement, or anyone past 40 hours (overtime).',
    readOnly: true,
    input: z.strictObject({
      which: z.enum(['most', 'under', 'over', 'overtime']).default('most'),
      staff: name.optional().describe('One person, for "how many hours is Kevin working"'),
      week: date.optional().describe('Any date in the week asked about; omit for the week on screen'),
      count: z
        .enum(['hours', 'shifts'])
        .default('hours')
        .describe('shifts when the manager asks how many shifts'),
    }),
    run: (world, input, ctx) => {
      const monday = weekStartOf(input.week ?? ctx.week);
      const bookings = new Bookings(world);
      const shifts = (id: string) =>
        world.assignments.filter((a) => a.staffId === id && weekStartOf(a.date) === monday).length;
      const rows = world.staff.map((staff) => ({
        staff,
        booked: bookings.hoursInWeek(staff.id, monday),
        shifts: shifts(staff.id),
      }));
      const load = (r: (typeof rows)[number]) =>
        input.count === 'shifts'
          ? `${r.staff.name} ${plural(r.shifts, 'shift')}`
          : `${r.staff.name} ${r.booked}/${r.staff.maxHours}h`;
      const week = formatWeek(monday);
      if (input.staff) {
        const staff = person(world, input.staff);
        const booked = bookings.hoursInWeek(staff.id, monday);
        return reply(
          input.count === 'shifts'
            ? `${staff.name} is booked ${plural(shifts(staff.id), 'shift')} ${week} (${booked} of ${staff.maxHours} hours).`
            : `${staff.name} is booked ${booked} of ${staff.maxHours} hours ${week}.`,
        );
      }
      if (input.which === 'most') {
        if (rows.every((r) => !r.shifts)) return reply(`Nobody is booked ${week} yet.`);
        const by = (r: (typeof rows)[number]) => (input.count === 'shifts' ? r.shifts : r.booked);
        const top = rows.toSorted((a, b) => by(b) - by(a) || a.staff.name.localeCompare(b.staff.name));
        return reply(`Most ${input.count}, ${week}: ${listOf(top.slice(0, 5).map(load))}.`);
      }
      if (input.which === 'overtime') {
        const past = rows.filter((r) => r.booked > OVERTIME_HOURS);
        return reply(
          past.length
            ? `Past ${OVERTIME_HOURS} hours, ${week}: ${listOf(past.map(load))}.`
            : `Nobody is past ${OVERTIME_HOURS} hours ${week}, so nobody is on overtime.`,
        );
      }
      if (input.which === 'over') {
        const over = rows.filter((r) => r.booked > r.staff.maxHours);
        return reply(
          over.length
            ? `Over their weekly hours by agreement, ${week}: ${listOf(over.map(load))}.`
            : `Nobody is over their weekly hours ${week}.`,
        );
      }
      // PRN staff have no hours to make up, so only core staff can be under.
      const under = rows
        .filter((r) => r.staff.employment !== 'prn' && r.booked < r.staff.maxHours)
        .toSorted((a, b) => b.staff.maxHours - b.booked - (a.staff.maxHours - a.booked));
      if (!under.length) return reply(`Every core staff member has their weekly hours ${week}.`);
      const shown = under.slice(0, 6).map(load);
      const more = under.length - shown.length;
      return reply(
        `${plural(under.length, 'core staff member')} under their weekly hours ${week}, furthest under first: ${listOf(more ? [...shown, `${more} more`] : shown)}.`,
      );
    },
  }),

  answers: operation({
    description:
      'Answer what someone said to the asks they have coming up: "Did Caleb say no?", "Has Nina answered?".',
    readOnly: true,
    input: z.strictObject({ staff: name }),
    run: (world, input, ctx) => {
      const staff = person(world, input.staff);
      const asks = world.offers.filter((o) => o.staffId === staff.id && o.post.date >= ctx.today);
      if (!asks.length) return reply(`${staff.name} hasn't been asked about anything coming up.`);
      const said = { asked: 'was asked about', agreed: 'said yes to', declined: 'said no to' } as const;
      const open = (o: Offer) => openPosts(world, [o.post.date]).some((p) => samePost(p, o.post));
      const waiting = (o: Offer) => (open(o) ? ', no answer yet' : ", which isn't open anymore");
      const lines = asks.map(
        (o) => `${said[o.status]} ${describePost(o.post)}${o.status === 'asked' ? waiting(o) : ''}`,
      );
      return reply(`${staff.name} ${listOf(lines)}.`);
    },
  }),

  ask_staff: operation({
    description:
      'Draft a message asking someone whether they could work an open shift, by date, shift and role. For "ask X", ' +
      '"check with X", "see if X can". Drafting stores nothing. With absent, the shift is someone else\'s that is ' +
      'not open yet.',
    readOnly: true,
    input: z.strictObject({
      staff: name.describe('Who to ask'),
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
      absent: name.optional().describe('Whose shift they would cover, when the manager names someone'),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date], 'change', input.shift);
      const absent = input.absent ? person(world, input.absent) : null;
      return outreach(world, person(world, input.staff), input, absent);
    },
  }),

  outside_cover: operation({
    description:
      'Draft a request for outside cover (an agency or a sister community) for an open shift, by date, and shift, ' +
      'role and certification when named. For "draft an outside-cover request", "call an agency". Drafting sends ' +
      'and books nothing.',
    readOnly: true,
    input: z.strictObject({
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      skill: skillSchema.nullable().optional(),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date], 'open', input.shift);
      const posts = openPosts(world, [input.date])
        .filter(
          (p) =>
            (!input.shift || p.shift === input.shift) &&
            (!input.role || p.role === input.role) &&
            (input.skill === undefined || p.skill === input.skill),
        )
        .filter((p, i, all) => all.findIndex((q) => samePost(q, p)) === i);
      const [post, ...others] = posts;
      if (!post) {
        throw new Refusal(
          `Nothing like that is open ${formatDay(input.date)}, so there's no outside cover to ask for.`,
        );
      }
      if (others.length) {
        return reply(
          `Which opening is the request for: ${listOf(posts.map(describePost), 'or')}?`,
          true,
          choices(
            posts.map((p) => ({
              label: describePost(p),
              message: outsideCommand(p),
              call: { operation: 'outside_cover', input: postOf(p) },
            })),
          ),
        );
      }
      const hours = SHIFT_INFO[post.shift].hours.replace(/ – /, '-');
      const cert = post.skill ? ` with ${SKILL_LABEL[post.skill]} certification` : '';
      const cost = ctx.rate
        ? ` At ${money(ctx.rate)} an hour, ${SHIFT_HOURS} hours comes to about ${money(ctx.rate * SHIFT_HOURS)}, an estimate at that rate.`
        : '';
      return reply(
        `Here's a request for outside cover for ${describePost(post)}, to send to an agency or a sister community. Nothing is sent or booked.${cost}`,
        true,
        {
          request: {
            post,
            text: `Hi, ${COMMUNITY.name} needs one ${ROLE_LABEL[post.role]}${cert} on ${formatDay(post.date)}, ${post.shift} shift ${hours} (${SHIFT_HOURS} hours). Can you cover it? Please confirm who's coming.`,
          },
        },
      );
    },
  }),

  find_cover: operation({
    description:
      "Answer who could cover a shift: someone's shift on a date (absent), or an open shift by date, shift and role. " +
      'With candidate, say whether that person could and why.',
    readOnly: true,
    input: z.strictObject({
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      absent: name.optional(),
      candidate: name.optional(),
      skill: skillSchema
        .nullable()
        .optional()
        .describe(
          'Only when the manager names a certification the cover must hold, or null for the post that needs none',
        ),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date], 'open', input.shift);
      const candidate = input.candidate ? person(world, input.candidate) : null;
      const skill = input.skill ?? null;
      if (candidate && skill && !candidate.skills.includes(skill)) {
        const others = input.absent
          ? coverFor(world, person(world, input.absent), input, null, skill)
          : coverOpen(world, input, null, skill);
        const text = others.kind === 'reply' ? ` ${others.text.replace(/^[^:]*: /, 'Instead: ')}` : '';
        return reply(`No: ${candidate.name} doesn't hold ${SKILL_LABEL[skill]}.${text}`);
      }
      if (input.absent) return coverFor(world, person(world, input.absent), input, candidate, skill);
      return coverOpen(world, input, candidate, skill, input.skill === null);
    },
  }),

  list_open: operation({
    description:
      'List open shifts with why each is open. Without dates it covers the week on screen. Optionally only some weekdays, shifts or roles.',
    readOnly: true,
    input: z
      .strictObject({
        start: date.optional(),
        end: date.optional(),
        weekdays: z.array(z.enum(WEEKDAYS)).min(1).optional(),
        shifts: z.array(shiftSchema).min(1).optional(),
        roles: z.array(roleSchema).min(1).optional(),
        skill: skillSchema.optional().describe('Only posts that need this certification'),
      })
      .refine((i) => !i.end || i.start, 'An end date needs a start date'),
    run: (world, input, ctx) => {
      const dates = (input.start ? datesBetween(input.start, input.end) : weekDates(ctx.week)).filter(
        (d) => !input.weekdays || input.weekdays.includes(weekdayName(d)),
      );
      const ahead = dates.filter((d) => !pastDay(ctx, d));
      if (!ahead.length) return reply(pastLine(dates, 'open'));
      const bookings = new Bookings(world);
      const { posts, what } = openOnly(world, ahead, {
        shifts: input.shifts ?? null,
        roles: input.roles ?? null,
        ahead: (p) => !settled(ctx, p.date, p.shift),
      });
      const needing = input.skill ? posts.filter((p) => p.skill === input.skill) : posts;
      const needs = input.skill ? ` needing ${SKILL_LABEL[input.skill]}` : '';
      if (!needing.length) return reply(`No open ${what}s${needs} ${formatDates(dates)}.`);
      const lines = needing.map(
        (p) => `• ${describePost(p)}: ${explainGap(world.staff, p, rank(bookings, world.staff, p))}`,
      );
      return reply(
        `${plural(needing.length, `open ${what}`)}${needs} ${formatDates(dates)}:\n${lines.join('\n')}`,
      );
    },
  }),

  ask: operation({
    description:
      'Ask the manager one short question instead of guessing, when the message could mean two things, ' +
      'is missing a day or person, or asks for more than one change. Choices are complete messages they could send.',
    readOnly: true,
    input: z.strictObject({
      question: z.string().min(1).max(300),
      choices: z.array(z.string().min(1).max(200)).max(3).optional(),
    }),
    run: (_world, input) =>
      reply(
        `No change made. ${input.question}`,
        false,
        choices((input.choices ?? []).map((message) => ({ label: message, message, model: true as const }))),
      ),
  }),
};

export type OperationName = keyof typeof OPERATIONS;

export function isOperation(name: string): name is OperationName {
  return Object.hasOwn(OPERATIONS, name);
}

/** Runs an operation. Anything it refuses becomes a reply that changes nothing. */
export function execute(name: OperationName, input: unknown, world: World, ctx: Context): Outcome {
  let outcome: Outcome;
  try {
    outcome = OPERATIONS[name].run(world, input, ctx);
  } catch (error) {
    if (error instanceof Refusal) return reply(error.message, false);
    throw error;
  }
  if (OPERATIONS[name].readOnly && outcome.kind !== 'reply') {
    throw new Error(`${name} is read-only but returned a ${outcome.kind}`);
  }
  // Every write, however it found its shifts, leaves the ones already worked as they were.
  const done = outcome.kind === 'write' && firstSettled(ctx, plannedDiff(outcome.edit));
  if (done) return reply(settledLine(done), false);
  return outcome;
}
