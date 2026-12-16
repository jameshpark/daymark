import { formatDay } from '../domain/dates';
import {
  ROLE_LABEL,
  firstName,
  postOf,
  type Assignment,
  type Post,
  type Staff,
  type World,
} from '../domain/model';
import { plural } from '../domain/text';
import { Bookings, findBlocker } from './constraints';
import { compareCandidates, describeCandidate, rank, type Candidate } from './rank';

/** One same-day move that opens nobody's post: `mover` leaves `move` for the gap and `backfill` takes `move`. */
export interface Repair {
  gap: Post;
  move: Assignment;
  mover: Staff;
  backfill: Candidate;
}

/**
 * For a post nobody can take directly: someone already working that day switches
 * shifts and someone else covers the shift they left. Checks the same rules
 * `planAssign` will, so the suggested command always goes through.
 */
export function findRepair(world: World, gap: Post): Repair | null {
  const options: Repair[] = [];
  for (const move of world.assignments) {
    if (move.date !== gap.date || move.shift === gap.shift) continue;
    const mover = world.staff.find((s) => s.id === move.staffId);
    if (!mover) continue;
    const bookings = new Bookings(world);
    bookings.release(mover.id, gap.date);
    if (findBlocker(bookings, mover, gap)) continue;
    bookings.book({ ...gap, staffId: mover.id, reason: '' });
    const [backfill] = rank(bookings, world.staff, postOf(move)).eligible;
    if (backfill) options.push({ gap, move, mover, backfill });
  }
  return options.sort((a, b) => compareCandidates(a.backfill, b.backfill))[0] ?? null;
}

/** "move Owen from Sun Dec 20 night to day, and Nina covers the night (8/24h)" */
export function describeRepair({ gap, move, mover, backfill }: Repair): string {
  return `move ${firstName(mover)} from ${formatDay(gap.date)} ${move.shift} to ${gap.shift}, and ${firstName(backfill.staff)} covers the ${move.shift} (${describeCandidate(backfill)})`;
}

/** The chat command that applies the repair as one assign with a backfill. */
export function repairCommand({ gap, move, mover, backfill }: Repair): string {
  return `Move ${mover.name} to ${formatDay(gap.date)} ${gap.shift} and have ${backfill.staff.name} cover the ${move.shift}`;
}

/** What the search covered when it found nothing. */
export function noRepair(world: World, gap: Post): string {
  const qualified = world.assignments.filter(
    (a) =>
      a.date === gap.date &&
      a.shift !== gap.shift &&
      world.staff.some((s) => s.id === a.staffId && s.roles.includes(gap.role)),
  ).length;
  const role = ROLE_LABEL[gap.role];
  const day = formatDay(gap.date);
  return qualified === 0
    ? `No single move works: nobody else who works as ${role} is on ${day}.`
    : `No single move works: ${plural(qualified, 'person', 'people')} working as ${role} on ${day} can't switch to ${gap.shift} with their own shift covered.`;
}
