import { z } from 'zod';
import {
  addDays,
  dayNumber,
  formatDates,
  formatDay,
  formatShift,
  formatWeek,
  weekDates,
  weekStartOf,
} from '../domain/dates';
import {
  ABSENCE_PHRASE,
  ROLE_LABEL,
  SHIFT_INFO,
  SHIFTS,
  absenceKindSchema,
  firstName,
  isoDateSchema,
  postLabel,
  roleSchema,
  shiftSchema,
  skillSchema,
  type Assignment,
  type Post,
  type IsoDate,
  type Role,
  type Shift,
  type Staff,
  type World,
} from '../domain/model';
import type { Choice, Details } from '../domain/api';
import { describePost, listOf, plural } from '../domain/text';
import { Bookings, describeBlocker } from '../scheduler/constraints';
import { comparePosts, coverageOn, openPosts } from '../scheduler/coverage';
import { explainGap } from '../scheduler/fill';
import {
  afterEdit,
  handoff,
  openOnly,
  planAgreed,
  planAssign,
  planCallout,
  planEndLeave,
  planCoverage,
  planFill,
  planReplace,
  planSwap,
  type Plan,
} from '../scheduler/plans';
import { waysToClose, whoCanTake, type Takeover } from '../scheduler/cover';
import { describeCandidate, rank } from '../scheduler/rank';
import { fixesFor, noRepair } from '../scheduler/repair';
import { resolveStaff } from './chat/names';
import type { Outcome } from './turn';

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
const weekdayName = (d: IsoDate) => WEEKDAYS[(dayNumber(d) + 3) % 7] ?? 'monday';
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

function editable(ctx: Context, dates: readonly IsoDate[]): void {
  const closed = dates.find((d) => d < ctx.from);
  if (closed)
    throw new Refusal(`${formatWeek(weekStartOf(closed))} is closed; I can change this week and later.`);
}

function datesBetween(start: IsoDate, end: IsoDate | undefined): IsoDate[] {
  const days = dayNumber(end ?? start) - dayNumber(start) + 1;
  if (days < 1) throw new Refusal(`${formatDay(end ?? start)} comes before ${formatDay(start)}.`);
  if (days > 28) throw new Refusal('Pick four weeks or less at a time.');
  return Array.from({ length: days }, (_, i) => addDays(start, i));
}

type Reply = Extract<Outcome, { kind: 'reply' }>;
const reply = (text: string, ok = true): Reply => ({ kind: 'reply', ok, text });

/**
 * A plan becomes a write whose reply is the server's own summary, or a refusal.
 * When it leaves a post nobody can take, the reply lists the ways to close it,
 * fewest people first: who could be asked, and one same-day move.
 */
function fromPlan(world: World, plan: Plan): Outcome {
  if (!plan.ok) return { ...reply(plan.reason, false), details: choices(plan.choices ?? []) };
  const notes = [...plan.notes];
  const [gap] = plan.gaps;
  const after = gap && afterEdit(world, plan.edit);
  const fixes = after ? fixesFor(after, gap.post) : [];
  if (gap && fixes.length) {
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
    },
  };
}

function nameOf(world: World, staffId: string): string {
  return world.staff.find((s) => s.id === staffId)?.name ?? staffId;
}

/**
 * Who could take a post, from the same search the inspector and the no-backup
 * mark use: the top three, or "no direct cover" with the ways to close it a gap
 * reply would give.
 */
function whoCould(t: Takeover, lead = `For ${describePost(t.post)}:`): Reply {
  const top = t.ranking.eligible.slice(0, 3).map((c) => `${c.staff.name} (${describeCandidate(c)})`);
  if (top.length) return reply(`${lead} ${listOf(top)} could.`);
  const { fixes, noFix } = waysToClose(t);
  const why = explainGap(t.world.staff, t.post, t.ranking);
  const text = `${lead} no direct cover (${why}).`;
  if (!fixes.length) return reply(`${text} ${noFix ?? ''}`.trim());
  return {
    kind: 'reply',
    ok: true,
    text: `${text} Ways to close it, fewest people first:`,
    details: { gaps: [{ ...t.post, count: 1, reason: why }], fixes },
  };
}

type Asked = { date: IsoDate; shift?: Shift | undefined; role?: Role | undefined };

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

/**
 * "Ask Ben to cover for Maria Saturday": a message for the manager to send, and
 * the command to draft once they say yes. Asking books nothing. Someone who
 * couldn't take the post even by agreeing gets a no, with who could instead.
 */
function outreach(world: World, candidate: Staff, q: Asked, absent: Staff | null): Outcome {
  const first = firstName(candidate);
  let post: Post;
  let yes: string;
  if (absent) {
    const held = heldBy(world, absent, q);
    const { post: left, blocker } = handoff(world, held, candidate);
    if (blocker) {
      const others = whoCould(whoCanTake(world, held), 'Instead:');
      return { ...others, text: `No: ${describeBlocker(candidate, left, blocker)}. ${others.text}` };
    }
    post = left;
    yes = `${absent.name} is out ${formatDay(q.date)}, ${candidate.name} covers`;
  } else {
    const fits = (p: Post) => (!q.shift || p.shift === q.shift) && (!q.role || p.role === q.role);
    const open = openPosts(world, [q.date]).filter(fits).sort(comparePosts);
    const when = `${q.shift ? formatShift(q.date, q.shift) : formatDay(q.date)}${q.role ? ` ${ROLE_LABEL[q.role]}` : ''}`;
    if (!open.length) throw new Refusal(`Nothing is open ${when}, so there's nothing to ask ${first} about.`);
    let refused = '';
    const taken = open.find((p) => {
      const plan = planAgreed(world, candidate, { date: p.date, shift: p.shift, role: p.role });
      if (!plan.ok) refused ||= plan.reason;
      return plan.ok;
    });
    if (!taken) {
      const [post] = open;
      const others = post ? whoCould(whoCanTake(world, post), 'Instead:') : reply('');
      return { ...others, text: `No: ${refused} ${others.text}`.trim() };
    }
    post = taken;
    yes = `${candidate.name} agreed to work ${formatShift(post.date, post.shift)} ${ROLE_LABEL[post.role]}`;
  }
  const hours = SHIFT_INFO[post.shift].hours.replace(/ – /, '-');
  return {
    kind: 'reply',
    ok: true,
    text: `Here's a message asking ${candidate.name} about ${describePost(post)}. Nothing is booked: if ${first} says yes, draft it from here and apply it.`,
    details: {
      outreach: {
        to: candidate.name,
        text: `Hi ${first}, could you work ${formatShift(post.date, post.shift)} (${hours}) as ${ROLE_LABEL[post.role]}? Let me know either way.`,
      },
      suggestion: { label: `${first} agreed`, message: yes },
    },
  };
}

/**
 * "Can Lily cover for Maria Saturday?" asks the handoff question the "Give
 * Maria's Saturday to Lily" plan asks, against the post Maria's leaving opens.
 */
function coverFor(
  world: World,
  absent: Staff,
  q: { date: IsoDate; shift?: Shift | undefined; role?: Role | undefined },
  candidate: Staff | null,
): Outcome {
  const held = heldBy(world, absent, q);
  const t = whoCanTake(world, held);
  if (!candidate) return whoCould(t);
  const { post, blocker } = handoff(world, held, candidate);
  if (blocker) {
    const others = whoCould(t, 'Instead:');
    return {
      ...others,
      text: `No: ${describeBlocker(candidate, post, blocker)}. ${others.kind === 'reply' ? others.text : ''}`,
    };
  }
  const command = `Give ${absent.name}'s ${formatDay(q.date)} to ${candidate.name}`;
  return {
    kind: 'reply',
    ok: true,
    text: `Yes, ${candidate.name} could take ${firstName(absent)}'s ${describePost(post)}.`,
    details: { suggestion: { label: 'Draft it', message: command } },
  };
}

/**
 * "Can Hana cover Friday evening LPN?" plans the same move "Put Hana on Friday
 * evening as LPN" would, backfill included, and says yes only when that plan
 * works. With every matching post taken, it asks the handoff question for each
 * holder and only says yes for a post the candidate could actually take.
 */
function coverOpen(
  world: World,
  q: { date: IsoDate; shift?: Shift | undefined; role?: Role | undefined },
  candidate: Staff | null,
): Outcome {
  const when = q.shift ? formatShift(q.date, q.shift) : formatDay(q.date);
  const fits = (p: { shift: Shift; role: Role }) =>
    (!q.shift || p.shift === q.shift) && (!q.role || p.role === q.role);
  const open = openPosts(world, [q.date]).filter(fits).sort(comparePosts);
  if (!candidate) {
    const [post] = open;
    if (!post) throw new Refusal(`Nothing is open ${when}.`);
    return whoCould(whoCanTake(world, post));
  }
  let refused: string | null = null;
  for (const shift of SHIFTS.filter((s) => open.some((p) => p.shift === s))) {
    const plan = planAssign(world, candidate, { date: q.date, shift, role: q.role ?? null }, null);
    if (!plan.ok) {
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
    return {
      kind: 'reply',
      ok: true,
      text: [answer, ...plan.notes].join(' '),
      details: {
        suggestion: {
          label: left && backfill ? 'Draft the move' : 'Draft it',
          message: `Put ${candidate.name} on ${formatShift(q.date, shift)} as ${ROLE_LABEL[placed.role]}`,
        },
      },
    };
  }
  const [post] = open;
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
    return {
      kind: 'reply',
      ok: true,
      text: `${when} is full, but ${candidate.name} could take over from ${listOf(names, 'or')}.`,
      details: {
        suggestion: {
          label: 'Draft it',
          message: `Give ${from?.name ?? ''}'s ${formatDay(q.date)} to ${candidate.name}`,
        },
      },
    };
  }
  const reasons = [
    ...new Set(tries.map((t) => (t.blocker ? describeBlocker(candidate, t.post, t.blocker) : ''))),
  ];
  return reply(`No: ${when} is full, and ${listOf(reasons, 'and')}.`);
}

/** One day's people by shift, what's still open and who is out. */
function working(world: World, date: IsoDate, only: Shift | undefined, closed: boolean): string {
  const coverage = coverageOn(world, date);
  const text = SHIFTS.filter((shift) => !only || shift === only).flatMap((shift) => {
    const here = coverage.filter((c) => c.shift === shift);
    const people = here.flatMap((c) =>
      c.assigned.map((a) => {
        const skill = closed ? a.skill : c.skilled.includes(a.id) ? c.rule.skill : null;
        return `${nameOf(world, a.staffId)} (${postLabel({ role: a.role, skill })})`;
      }),
    );
    const open = here
      .filter((c) => !closed && c.openSkilled + c.openGeneral > 0)
      .map((c) => `${c.openSkilled + c.openGeneral} ${ROLE_LABEL[c.role]} open`);
    const all = [...people, ...open];
    return all.length ? [`${SHIFT_INFO[shift].label}: ${all.join(', ')}.`] : [];
  });
  const out = world.absences.filter((a) => a.start <= date && date <= a.end);
  if (out.length) {
    text.push(`Out: ${listOf(out.map((a) => `${nameOf(world, a.staffId)} (${ABSENCE_PHRASE[a.kind]})`))}.`);
  }
  const when = only ? formatShift(date, only) : formatDay(date);
  return text.length ? `${when}\n${text.join('\n')}` : `Nobody is scheduled ${when}.`;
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
      fill: z.boolean().default(false),
    }),
    run: (world, input, ctx) => {
      if (ctx.week < ctx.from) {
        throw new Refusal(
          `${formatWeek(ctx.week)} is closed. Rules apply from this week on, so change them from this week.`,
        );
      }
      const from = input.from ?? ctx.today;
      if (from < ctx.today) {
        throw new Refusal(
          `A rule starts today or later; days before ${formatDay(ctx.today)} keep what they needed.`,
        );
      }
      const targets = input.rules.flatMap((r) =>
        r.days.map((d) => ({
          weekday: WEEKDAYS.indexOf(d) + 1,
          shift: r.shift,
          role: r.role,
          total: r.total,
          skilled: r.skilled ?? null,
        })),
      );
      const fillDates = input.fill ? weekDates(ctx.week).filter((d) => d >= ctx.today) : null;
      return fromPlan(world, planCoverage(world, targets, { from, fillDates }));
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
      editable(ctx, dates);
      // A day already past is a record of what was worked; its gaps are never filled.
      const ahead = dates.filter((d) => d >= ctx.today);
      if (!ahead.length) {
        throw new Refusal(
          `${formatDates(dates)} ${dates.length === 1 ? 'has' : 'have'} passed, so ${dates.length === 1 ? 'it stays' : 'they stay'} as worked. To record who worked, name them: "Put Ben on ${formatDay(dates[0] ?? ctx.today)} day".`,
        );
      }
      return fromPlan(
        world,
        planFill(world, ahead, { shifts: input.shifts ?? null, roles: input.roles ?? null }),
      );
    },
  }),

  callout: operation({
    description:
      'Record that someone is out (sick, PTO or personal) and backfill only the shifts they held. Use for call-outs and time off.',
    readOnly: false,
    input: z.strictObject({
      staff: name,
      start: date,
      end: date.optional(),
      kind: absenceKindSchema.default('sick'),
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
      return fromPlan(
        world,
        planCallout(world, staff, input.start, end, input.kind, cover, input.requested ?? false),
      );
    },
  }),

  end_leave: operation({
    description:
      'Take back leave logged by mistake ("Maria isn\'t out Saturday after all"). Keeps whoever covered; the person is bookable again.',
    readOnly: false,
    input: z.strictObject({ staff: name, start: date, end: date.optional() }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end);
      editable(ctx, dates);
      const end = dates.at(-1) ?? input.start;
      return fromPlan(world, planEndLeave(world, person(world, input.staff), input.start, end));
    },
  }),

  swap: operation({
    description: "Trade two people's shifts on one date.",
    readOnly: false,
    input: z.strictObject({ first: name, second: name, date }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      return fromPlan(
        world,
        planSwap(world, person(world, input.first), person(world, input.second), input.date),
      );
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
      editable(ctx, [input.date]);
      const replacement = input.replacement ? person(world, input.replacement) : null;
      const staff = person(world, input.staff);
      return fromPlan(world, planReplace(world, staff, input.date, replacement, input.shift ?? null));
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
      editable(ctx, [input.date]);
      const backfill = input.backfill ? person(world, input.backfill) : null;
      const target = { date: input.date, shift: input.shift, role: input.role ?? null };
      const staff = person(world, input.staff);
      return fromPlan(world, planAssign(world, staff, target, backfill, input.backfillShift ?? null));
    },
  }),

  agreed: operation({
    description:
      'Book someone the manager says agreed to work an open shift, even outside their usual availability or past ' +
      'their contracted hours. Only when the manager says the person agreed or said yes.',
    readOnly: false,
    input: z.strictObject({ staff: name, date, shift: shiftSchema, role: roleSchema.optional() }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const target = { date: input.date, shift: input.shift, role: input.role ?? null };
      return fromPlan(world, planAgreed(world, person(world, input.staff), target));
    },
  }),

  who_is_working: operation({
    description:
      'Answer who is working from start to end (omit end for one day), optionally one shift, and who is out.',
    readOnly: true,
    input: z.strictObject({ start: date, end: date.optional(), shift: shiftSchema.optional() }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end);
      if (dates.length > 7) throw new Refusal('Ask about a week or less at a time.');
      return reply(dates.map((d) => working(world, d, input.shift, d < ctx.from)).join('\n\n'));
    },
  }),

  ask_staff: operation({
    description:
      'Draft a message asking someone whether they could work a shift: an open one by date, shift and role, or ' +
      'someone\'s shift (absent) they\'d cover. For "ask X", "check with X", "see if X can". Books nothing.',
    readOnly: true,
    input: z.strictObject({
      staff: name.describe('Who to ask'),
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      absent: name.optional().describe('Whose shift they would cover, when the manager names someone'),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const absent = input.absent ? person(world, input.absent) : null;
      return outreach(world, person(world, input.staff), input, absent);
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
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const candidate = input.candidate ? person(world, input.candidate) : null;
      if (input.absent) return coverFor(world, person(world, input.absent), input, candidate);
      return coverOpen(world, input, candidate);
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
      })
      .refine((i) => !i.end || i.start, 'An end date needs a start date'),
    run: (world, input, ctx) => {
      const dates = (input.start ? datesBetween(input.start, input.end) : weekDates(ctx.week)).filter(
        (d) => !input.weekdays || input.weekdays.includes(weekdayName(d)),
      );
      const bookings = new Bookings(world);
      // A day already past shows what was worked, as on the grid: nothing in it is open.
      const { posts, what } = openOnly(
        world,
        dates.filter((d) => d >= ctx.today),
        { shifts: input.shifts ?? null, roles: input.roles ?? null },
      );
      if (!posts.length) return reply(`No open ${what}s ${formatDates(dates)}.`);
      const lines = posts.map(
        (p) => `• ${describePost(p)}: ${explainGap(world.staff, p, rank(bookings, world.staff, p))}`,
      );
      return reply(`${plural(posts.length, `open ${what}`)} ${formatDates(dates)}:\n${lines.join('\n')}`);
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
    run: (_world, input) => ({
      kind: 'reply',
      ok: false,
      text: `No change made. ${input.question}`,
      details: choices((input.choices ?? []).map((message) => ({ label: message, message }))),
    }),
  }),
};

export type OperationName = keyof typeof OPERATIONS;

export function isOperation(name: string): name is OperationName {
  return Object.hasOwn(OPERATIONS, name);
}

/** Runs an operation. Anything it refuses becomes a reply that changes nothing. */
export function execute(name: OperationName, input: unknown, world: World, ctx: Context): Outcome {
  try {
    return OPERATIONS[name].run(world, input, ctx);
  } catch (error) {
    if (error instanceof Refusal) return reply(error.message, false);
    throw error;
  }
}
