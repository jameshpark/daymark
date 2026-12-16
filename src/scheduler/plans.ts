import { formatDay, formatShift } from '../domain/dates';
import {
  ABSENCE_PHRASE,
  firstName,
  postLabel,
  postOf,
  type AbsenceKind,
  type Assignment,
  type Edit,
  type IsoDate,
  type Post,
  type Role,
  type Shift,
  type Staff,
  type World,
} from '../domain/model';
import { Bookings, describeBlocker, findBlocker } from './constraints';
import { comparePosts, openPosts } from './coverage';
import { fill, type Gap } from './fill';
import { pickReason, rank } from './rank';

export type Plan = { ok: true; edit: Edit; summary: string; gaps: Gap[] } | { ok: false; reason: string };

const refuse = (reason: string): Plan => ({ ok: false, reason });
const edit = (parts: Partial<Edit>): Edit => ({ add: [], remove: [], absences: [], rules: [], ...parts });

function bookingOn(world: World, staff: Staff, date: IsoDate): Assignment | undefined {
  return world.assignments.find((a) => a.staffId === staff.id && a.date === date);
}

function without(world: World, removed: readonly Assignment[]): World {
  return { ...world, assignments: world.assignments.filter((a) => !removed.includes(a)) };
}

/** "Sat Dec 19 day CNA · memory care" */
export function describePost(post: Post): string {
  return `${formatShift(post.date, post.shift)} ${postLabel(post)}`;
}

/** Records the absence even when the person has no shift, then backfills only the shifts they held. */
export function planCallout(
  world: World,
  staff: Staff,
  start: IsoDate,
  end: IsoDate,
  kind: AbsenceKind,
): Plan {
  const when = start === end ? formatDay(start) : `${formatDay(start)} – ${formatDay(end)}`;
  const covered = world.absences.find((a) => a.staffId === staff.id && a.start <= start && end <= a.end);
  if (covered) return refuse(`${staff.name} is already logged ${ABSENCE_PHRASE[covered.kind]} ${when}.`);

  const absence = { staffId: staff.id, start, end, kind };
  const held = world.assignments.filter((a) => a.staffId === staff.id && start <= a.date && a.date <= end);
  const after = { ...without(world, held), absences: [...world.absences, { ...absence, id: 0 }] };
  const { added, gaps } = fill(after, held.map(postOf));
  return {
    ok: true,
    edit: edit({ absences: [absence], remove: held, add: added }),
    summary: `${staff.name} ${ABSENCE_PHRASE[kind]} ${when}`,
    gaps,
  };
}

/** Trades two people's shifts on one date. Both destinations are checked with both original shifts released. */
export function planSwap(world: World, a: Staff, b: Staff, date: IsoDate): Plan {
  if (a.id === b.id) return refuse('Pick two different people to swap.');
  const aShift = bookingOn(world, a, date);
  const bShift = bookingOn(world, b, date);
  if (!aShift || !bShift) {
    const [working, idle] = aShift ? [a, b] : [b, a];
    if (!aShift && !bShift)
      return refuse(`Neither ${firstName(a)} nor ${firstName(b)} works ${formatDay(date)}.`);
    return refuse(
      `${firstName(idle)} isn't working ${formatDay(date)}, so there's nothing to trade. To hand ${firstName(working)}'s shift over, say "Give ${firstName(working)}'s ${formatDay(date)} to ${firstName(idle)}".`,
    );
  }
  if (aShift.shift === bShift.shift && aShift.role === bShift.role && aShift.skill === bShift.skill) {
    return refuse(`${firstName(a)} and ${firstName(b)} already work the same post that day.`);
  }

  const bookings = new Bookings(without(world, [aShift, bShift]));
  for (const [person, post] of [
    [a, bShift],
    [b, aShift],
  ] as const) {
    const blocker = findBlocker(bookings, person, post);
    if (blocker) return refuse(`Can't swap: ${describeBlocker(person, post, blocker)}.`);
  }
  return {
    ok: true,
    edit: edit({
      remove: [aShift, bShift],
      add: [
        { ...postOf(bShift), staffId: a.id, reason: `Swapped with ${firstName(b)} by request` },
        { ...postOf(aShift), staffId: b.id, reason: `Swapped with ${firstName(a)} by request` },
      ],
    }),
    summary: `Swapped ${firstName(a)} and ${firstName(b)} on ${formatDay(date)}`,
    gaps: [],
  };
}

/** Hands someone's shift to a named person or the best eligible one. No absence is recorded. */
export function planReplace(world: World, staff: Staff, date: IsoDate, replacement: Staff | null): Plan {
  const current = bookingOn(world, staff, date);
  if (!current) return refuse(`${firstName(staff)} isn't scheduled ${formatDay(date)}.`);
  const post = postOf(current);
  const after = without(world, [current]);
  const bookings = new Bookings(after);

  if (replacement) {
    if (replacement.id === staff.id) return refuse(`${firstName(staff)} already has that shift.`);
    const blocker = findBlocker(bookings, replacement, post);
    if (blocker)
      return refuse(`${describeBlocker(replacement, post, blocker)}, so ${firstName(staff)} stays on.`);
  }
  const eligible = rank(bookings, world.staff, post).eligible.filter((c) => c.staff.id !== staff.id);
  const taker = replacement ?? eligible[0]?.staff;
  if (!taker)
    return refuse(`Nobody else can take ${firstName(staff)}'s ${describePost(post)}, so they stay on.`);
  const reason = replacement ? `Took over from ${firstName(staff)} by request` : pickReason(eligible);
  return {
    ok: true,
    edit: edit({ remove: [current], add: [{ ...post, staffId: taker.id, reason }] }),
    summary: `${firstName(taker)} took ${firstName(staff)}'s ${formatShift(date, post.shift)}`,
    gaps: [],
  };
}

/**
 * Puts someone on an open post. If they already work that day it is a move, and
 * their old post needs a backfill: the named one or the best eligible. Both or neither.
 */
export function planAssign(
  world: World,
  staff: Staff,
  target: { date: IsoDate; shift: Shift; role: Role | null },
  backfill: Staff | null,
): Plan {
  const { date, shift } = target;
  const current = bookingOn(world, staff, date);
  if (current?.shift === shift)
    return refuse(`${firstName(staff)} is already on ${formatShift(date, shift)}.`);
  const after = current ? without(world, [current]) : world;
  const bookings = new Bookings(after);

  const fits = openPosts(world, [date])
    .filter((p) => p.shift === shift && (target.role === null || p.role === target.role))
    .sort(comparePosts);
  const [first] = fits;
  if (!first) return refuse(`${formatShift(date, shift)} has no open post. Raise the total first.`);
  const post = fits.find((p) => !findBlocker(bookings, staff, p));
  if (!post) {
    const blocker = findBlocker(bookings, staff, first);
    return refuse(blocker ? `${describeBlocker(staff, first, blocker)}.` : 'That post is taken.');
  }
  const placed = {
    ...post,
    staffId: staff.id,
    reason: current ? 'Moved here by request' : 'Assigned by request',
  };
  if (!current) {
    return {
      ok: true,
      edit: edit({ add: [placed] }),
      summary: `${firstName(staff)} on ${describePost(post)}`,
      gaps: [],
    };
  }

  bookings.book(placed);
  const freed = postOf(current);
  const eligible = rank(bookings, world.staff, freed).eligible;
  if (backfill) {
    const blocker = findBlocker(bookings, backfill, freed);
    if (blocker)
      return refuse(
        `${describeBlocker(backfill, freed, blocker)}, so I left ${firstName(staff)} where they were.`,
      );
  }
  const taker = backfill ?? eligible[0]?.staff;
  if (!taker) {
    return refuse(`Nobody can cover ${firstName(staff)}'s ${describePost(freed)}, so I left them there.`);
  }
  const reason = backfill ? `Covering for ${firstName(staff)} by request` : pickReason(eligible);
  return {
    ok: true,
    edit: edit({ remove: [current], add: [placed, { ...freed, staffId: taker.id, reason }] }),
    summary: `Moved ${firstName(staff)} to ${formatShift(date, shift)}; ${firstName(taker)} covers ${freed.shift}`,
    gaps: [],
  };
}
