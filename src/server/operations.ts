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
  isoDateSchema,
  postLabel,
  postOf,
  roleSchema,
  shiftSchema,
  type IsoDate,
  type Post,
  type Role,
  type Shift,
  type Staff,
  type World,
} from '../domain/model';
import { describePost, listOf, plural } from '../domain/text';
import { Bookings, describeBlocker, findBlocker } from '../scheduler/constraints';
import { comparePosts, coverageOn, openPosts } from '../scheduler/coverage';
import { explainGap } from '../scheduler/fill';
import {
  afterEdit,
  planAssign,
  planCallout,
  planCoverage,
  planFill,
  planReplace,
  planSwap,
  type Plan,
} from '../scheduler/plans';
import { describeCandidate, rank } from '../scheduler/rank';
import { describeRepair, findRepair, noRepair, repairCommand } from '../scheduler/repair';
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
          `I couldn't use that request: ${z.prettifyError(parsed.error).replace(/\s+/g, ' ')}`,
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

const reply = (text: string, ok = true): Outcome => ({ kind: 'reply', ok, text });

/**
 * A plan becomes a write whose reply is the server's own summary, or a refusal.
 * When it leaves a post nobody can take, the reply offers one same-day move that closes it.
 */
function fromPlan(world: World, plan: Plan): Outcome {
  if (!plan.ok) return reply(plan.reason, false);
  const text = [`${plan.summary}.`, ...plan.notes];
  const [gap] = plan.gaps;
  const after = gap && afterEdit(world, plan.edit);
  const repair = after && findRepair(after, gap.post);
  if (repair) {
    text.push(
      `One fix${plan.gaps.length > 1 ? ` for ${describePost(gap.post)}` : ''}: ${describeRepair(repair)}.`,
    );
  } else if (after && plan.gaps.length === 1) {
    text.push(noRepair(after, gap.post));
  }
  return {
    kind: 'write',
    summary: plan.summary,
    edit: plan.edit,
    text: text.join(' '),
    details: {
      gaps: plan.gaps.map((g) => ({ ...g.post, count: g.count, reason: g.reason })),
      ...(repair && { suggestion: { label: 'Use this fix', message: repairCommand(repair) } }),
    },
  };
}

function nameOf(world: World, staffId: string): string {
  return world.staff.find((s) => s.id === staffId)?.name ?? staffId;
}

/**
 * The post a cover question is about: the absent person's shift (with them left
 * out of the answer), or the first open post that matches, or, with a shift and
 * role named, a post of that kind even if none is open.
 */
function postToCover(
  world: World,
  q: { date: IsoDate; shift?: Shift; role?: Role; absent?: string },
): { post: Post; others: World } {
  if (q.absent) {
    const staff = person(world, q.absent);
    const held = world.assignments.find((a) => a.staffId === staff.id && a.date === q.date);
    if (!held) throw new Refusal(`${staff.name} isn't scheduled ${formatDay(q.date)}.`);
    return {
      post: postOf(held),
      others: {
        ...world,
        staff: world.staff.filter((s) => s !== staff),
        assignments: world.assignments.filter((a) => a !== held),
      },
    };
  }
  const fits = (p: Post) => (!q.shift || p.shift === q.shift) && (!q.role || p.role === q.role);
  const open = openPosts(world, [q.date]).filter(fits).sort(comparePosts)[0];
  if (open) return { post: open, others: world };
  if (q.shift && q.role)
    return { post: { date: q.date, shift: q.shift, role: q.role, skill: null }, others: world };
  throw new Refusal(`Nothing is open ${q.shift ? formatShift(q.date, q.shift) : formatDay(q.date)}.`);
}

export const OPERATIONS = {
  set_coverage: operation({
    description:
      'Set how many people of a role a shift needs on given weekdays. Totals per shift, never increments. ' +
      'Set fill to true only if the manager also asks to fill the new openings.',
    readOnly: false,
    input: z.object({
      rules: z
        .array(
          z.object({
            days: z.array(z.enum(WEEKDAYS)).min(1),
            shift: shiftSchema,
            role: roleSchema,
            total: z.number().int().min(0).max(99),
          }),
        )
        .min(1),
      fill: z.boolean().default(false),
    }),
    run: (world, input, ctx) => {
      const targets = input.rules.flatMap((r) =>
        r.days.map((d) => ({
          weekday: WEEKDAYS.indexOf(d) + 1,
          shift: r.shift,
          role: r.role,
          total: r.total,
        })),
      );
      const fillDates = input.fill ? weekDates(ctx.week).filter((d) => d >= ctx.from) : null;
      return fromPlan(world, planCoverage(world, targets, { from: ctx.from, fillDates }));
    },
  }),

  fill: operation({
    description:
      'Fill open shifts with the best eligible people. Without dates it fills the week on screen. ' +
      'Optionally only one shift or role.',
    readOnly: false,
    input: z.object({
      start: date.optional(),
      end: date.optional(),
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
    }),
    run: (world, input, ctx) => {
      const dates = input.start ? datesBetween(input.start, input.end) : weekDates(ctx.week);
      editable(ctx, dates);
      return fromPlan(
        world,
        planFill(world, dates, { shift: input.shift ?? null, role: input.role ?? null }),
      );
    },
  }),

  callout: operation({
    description:
      'Record that someone is out (sick, PTO or personal) and backfill only the shifts they held. Use for call-outs and time off.',
    readOnly: false,
    input: z.object({
      staff: name,
      start: date,
      end: date.optional(),
      kind: absenceKindSchema.default('sick'),
    }),
    run: (world, input, ctx) => {
      const dates = datesBetween(input.start, input.end);
      editable(ctx, dates);
      return fromPlan(
        world,
        planCallout(world, person(world, input.staff), input.start, dates.at(-1) ?? input.start, input.kind),
      );
    },
  }),

  swap: operation({
    description: "Trade two people's shifts on one date.",
    readOnly: false,
    input: z.object({ first: name, second: name, date }),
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
    input: z.object({ staff: name, date, replacement: name.optional() }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const replacement = input.replacement ? person(world, input.replacement) : null;
      return fromPlan(world, planReplace(world, person(world, input.staff), input.date, replacement));
    },
  }),

  assign: operation({
    description:
      'Put someone on an open post. If they already work that day it is a move, and backfill names who covers their old shift.',
    readOnly: false,
    input: z.object({
      staff: name,
      date,
      shift: shiftSchema,
      role: roleSchema.optional(),
      backfill: name.optional(),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const backfill = input.backfill ? person(world, input.backfill) : null;
      const target = { date: input.date, shift: input.shift, role: input.role ?? null };
      return fromPlan(world, planAssign(world, person(world, input.staff), target, backfill));
    },
  }),

  undo: operation({
    description: 'Reverse the most recent change that has not been undone.',
    readOnly: false,
    input: z.object({}),
    run: (_world, _input, ctx) => ({ kind: 'undo', from: ctx.from }),
  }),

  who_is_working: operation({
    description: 'Answer who is working on a date, optionally one shift, and who is out.',
    readOnly: true,
    input: z.object({ date, shift: shiftSchema.optional() }),
    run: (world, input, ctx) => {
      const coverage = coverageOn(world, input.date);
      const closed = input.date < ctx.from;
      const text = SHIFTS.filter((shift) => !input.shift || shift === input.shift).flatMap((shift) => {
        const here = coverage.filter((c) => c.shift === shift);
        const people = here.flatMap((c) =>
          c.assigned.map((a) => `${nameOf(world, a.staffId)} (${postLabel(a)})`),
        );
        const open = here
          .filter((c) => !closed && c.openSkilled + c.openGeneral > 0)
          .map((c) => `${c.openSkilled + c.openGeneral} ${ROLE_LABEL[c.role]} open`);
        const all = [...people, ...open];
        return all.length ? [`${SHIFT_INFO[shift].label}: ${all.join(', ')}.`] : [];
      });
      const out = world.absences.filter((a) => a.start <= input.date && input.date <= a.end);
      if (out.length) {
        text.push(
          `Out: ${listOf(out.map((a) => `${nameOf(world, a.staffId)} (${ABSENCE_PHRASE[a.kind]})`))}.`,
        );
      }
      const when = input.shift ? formatShift(input.date, input.shift) : formatDay(input.date);
      return reply(text.length ? `${when}\n${text.join('\n')}` : `Nobody is scheduled ${when}.`);
    },
  }),

  find_cover: operation({
    description:
      "Answer who could cover a shift: someone's shift on a date (absent), or an open shift by date, shift and role. " +
      'With candidate, say whether that person could and why.',
    readOnly: true,
    input: z.object({
      date,
      shift: shiftSchema.optional(),
      role: roleSchema.optional(),
      absent: name.optional(),
      candidate: name.optional(),
    }),
    run: (world, input, ctx) => {
      editable(ctx, [input.date]);
      const { post, others } = postToCover(world, input);
      const bookings = new Bookings(others);
      const ranking = rank(bookings, others.staff, post);
      const top = ranking.eligible.slice(0, 3).map((c) => `${c.staff.name} (${describeCandidate(c)})`);
      const options = top.length
        ? `${listOf(top)} could.`
        : `Nobody can: ${explainGap(others.staff, post, ranking)}.`;
      if (!input.candidate) return reply(`For ${describePost(post)}: ${options}`);
      const candidate = person(world, input.candidate);
      const blocker = findBlocker(bookings, candidate, post);
      if (!blocker) return reply(`Yes, ${candidate.name} could take ${describePost(post)}.`);
      return reply(`No: ${describeBlocker(candidate, post, blocker)}. ${options}`);
    },
  }),

  list_open: operation({
    description: 'List open shifts with why each is open. Without dates it covers the week on screen.',
    readOnly: true,
    input: z.object({ start: date.optional(), end: date.optional() }),
    run: (world, input, ctx) => {
      const dates = input.start ? datesBetween(input.start, input.end) : weekDates(ctx.week);
      const bookings = new Bookings(world);
      // A closed week shows what was worked, as on the grid: nothing in it is open.
      const posts = openPosts(
        world,
        dates.filter((d) => d >= ctx.from),
      );
      if (!posts.length) return reply(`Nothing is open ${formatDates(dates)}.`);
      const lines = posts.map(
        (p) => `• ${describePost(p)}: ${explainGap(world.staff, p, rank(bookings, world.staff, p))}`,
      );
      return reply(`${plural(posts.length, 'open shift')} ${formatDates(dates)}:\n${lines.join('\n')}`);
    },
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
