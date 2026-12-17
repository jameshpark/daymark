import type { FixView } from '../domain/api';
import { formatDay, formatShift, weekdayOf } from '../domain/dates';
import {
  ROLE_LABEL,
  ROLES,
  SHIFTS,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  firstName,
  type IsoDate,
  type Post,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type World,
} from '../domain/model';
import { describePost, listOf, plural } from '../domain/text';
import { Bookings } from './constraints';
import { ruleFor, weeklyRule } from './coverage';

/**
 * A date, or one shift on it, whose posts for a role, or for one certification
 * in it, outnumber the people who could possibly work them. Each person works
 * one shift a day, so however the day is arranged, at least `need - can.length`
 * posts stay open. This is a bound from the roster, never a search that came up empty.
 */
export interface Shortage {
  date: IsoDate;
  /** The one shift the bound is for, when leave for that shift alone proves it; null for the whole day. */
  shift: Shift | null;
  /** Read from the standing rules, so it holds on every date with that weekday. */
  weekly: boolean;
  role: Role;
  skill: Skill | null;
  /** The shifts with posts in this group. */
  shifts: Shift[];
  need: number;
  /** Everyone who holds the role, and the certification when there is one. */
  holders: Staff[];
  /** Holders on leave for every one of those shifts. */
  out: Staff[];
  /** Holders who could work at least one of them, if only by agreeing to a stretch. */
  can: Staff[];
}

/**
 * The proven shortages on a date. Weekly reads the standing rules alone, with
 * nobody away, for a rule that repeats; otherwise it's the date's own demand
 * with that day's leave, first for the whole day and then, when leave covers
 * only some shifts, for each shift on its own. Only leave rules someone out:
 * hours, usual days and an earlier no are theirs to waive, and rest depends on
 * shifts that could move.
 */
export function shortages(world: World, date: IsoDate, weekly = false): Shortage[] {
  const bookings = new Bookings(world);
  return ROLES.flatMap((role) => {
    const rules = SHIFTS.map((shift) =>
      weekly ? weeklyRule(world.rules, date, shift, role) : ruleFor(world, date, shift, role),
    );
    const groups: { skill: Skill | null; need: (r: (typeof rules)[number]) => number }[] = [
      { skill: null, need: (r) => r.total },
      ...[...new Set(rules.flatMap((r) => (r.skill ? [r.skill] : [])))].map((skill) => ({
        skill,
        need: (r: (typeof rules)[number]) => (r.skill === skill ? r.skilled : 0),
      })),
    ];
    return groups.flatMap(({ skill, need }): Shortage[] => {
      const shifts = rules.filter((r) => need(r) > 0).map((r) => r.shift);
      const total = rules.reduce((n, r) => n + need(r), 0);
      const holders = world.staff.filter(
        (s) => s.roles.includes(role) && (!skill || s.skills.includes(skill)),
      );
      const out = weekly
        ? []
        : holders.filter((s) => shifts.every((shift) => bookings.absenceOn(s.id, date, shift)));
      const can = holders.filter((s) => !out.includes(s));
      if (total > can.length)
        return [{ date, weekly, role, skill, shift: null, shifts, need: total, holders, out, can }];
      // Leave for one shift only: that shift alone can still be short.
      return rules.flatMap((r) => {
        const off = holders.filter((s) => !weekly && bookings.absenceOn(s.id, date, r.shift));
        const free = holders.filter((s) => !off.includes(s));
        return need(r) > free.length
          ? [
              {
                date,
                weekly,
                role,
                skill,
                shift: r.shift,
                shifts: [r.shift],
                need: need(r),
                holders,
                out: off,
                can: free,
              },
            ]
          : [];
      });
    });
  });
}

/** The shortage, if any, that keeps posts like this one open on its date. */
export function shortageFor(
  world: World,
  post: { date: IsoDate; shift: Shift; role: Role; skill: Skill | null },
): Shortage | undefined {
  const found = shortages(world, post.date).filter((s) => s.shifts.includes(post.shift));
  return (
    found.find((s) => s.role === post.role && post.skill && s.skill === post.skill) ??
    found.find((s) => s.role === post.role && s.skill === null)
  );
}

const names = (people: readonly Staff[]) => listOf(people.map(firstName));

/**
 * The arithmetic, in a line: "Sat Dec 19 is short at least 1: 4 hold memory
 * care; Maria and Ben are out; Caleb and Priya can cover at most 2 of the 3
 * certified posts."
 */
export function describeShortage(s: Shortage): string {
  const hold = s.skill
    ? `${s.holders.length} ${s.holders.length === 1 ? 'holds' : 'hold'} ${SKILL_LABEL[s.skill]}`
    : `${plural(s.holders.length, ROLE_LABEL[s.role])} on the roster`;
  const out = s.out.length ? `; ${names(s.out)} ${s.out.length === 1 ? 'is' : 'are'} out` : '';
  const who = s.can.length <= 4 ? names(s.can) : `the other ${s.can.length}`;
  const post = s.skill ? 'certified post' : `${ROLE_LABEL[s.role]} post`;
  const cover = !s.out.length
    ? `, for ${plural(s.need, post)}`
    : s.can.length
      ? `; ${who} can cover at most ${s.can.length} of the ${s.need} ${post}s`
      : `, so nobody is left for ${plural(s.need, post)}`;
  const day = s.weekly
    ? `Every ${WEEKDAY_NAMES[weekdayOf(s.date) - 1]}`
    : s.shift
      ? formatShift(s.date, s.shift)
      : formatDay(s.date);
  return `${day} is short at least ${s.need - s.can.length}: ${hold}${out}${cover}.`;
}

/** The arithmetic of a proven shortage, and what it leaves. */
export function shortageLine(short: Shortage): string {
  const left = short.need - short.can.length;
  return `${describeShortage(short)} However the day is arranged, ${left === 1 ? 'one stays' : `${left} stay`} open without outside cover.`;
}

export const outsideCommand = (post: Post) =>
  `Draft an outside-cover request for ${formatShift(post.date, post.shift)} ${ROLE_LABEL[post.role]}${post.skill ? ` with ${SKILL_LABEL[post.skill]}` : ''}`;

/** The one way to close a post the roster can't cover: a request for outside cover. */
export function outsideFix(post: Post): FixView {
  return {
    text: `Outside cover for ${describePost(post)}`,
    cost: 'Drafts a dated request for an agency or a sister community; nothing is sent or booked',
    label: 'Draft an outside-cover request',
    message: outsideCommand(post),
    call: {
      operation: 'outside_cover',
      input: { date: post.date, shift: post.shift, role: post.role, skill: post.skill },
    },
    kind: 'outside',
  };
}
