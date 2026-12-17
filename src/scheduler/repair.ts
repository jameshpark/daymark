import type { FixView } from '../domain/api';
import { formatDay, formatShift } from '../domain/dates';
import {
  ROLE_LABEL,
  firstName,
  samePost,
  type Assignment,
  type Post,
  type Staff,
  type World,
} from '../domain/model';
import { plural } from '../domain/text';
import { Bookings } from './constraints';
import { opened, placement } from './plans';
import { compareCandidates, describeAsk, describeCandidate, rank, whoToAsk, type Candidate } from './rank';

/**
 * One same-day move that opens nobody's post: `mover` leaves `move` for the gap,
 * and `backfill` takes `move`, or nobody when `move` was over its rule.
 */
export interface Repair {
  gap: Post;
  move: Assignment;
  mover: Staff;
  backfill: Candidate | null;
}

/**
 * For a post nobody can take directly: someone already working that day switches
 * shifts and someone else covers the shift they left, if it needs covering. It
 * places the mover with `placement` and picks the backfill exactly as `planAssign`
 * does, so the suggested command makes this change and no other. A move that
 * needs no backfill beats one that does.
 */
export function findRepair(world: World, gap: Post): Repair | null {
  const options: Repair[] = [];
  for (const move of world.assignments) {
    if (move.date !== gap.date || move.shift === gap.shift) continue;
    const mover = world.staff.find((s) => s.id === move.staffId);
    if (!mover) continue;
    const place = placement(world, mover, { date: gap.date, shift: gap.shift, role: gap.role });
    if (!('post' in place) || !samePost(place.post, gap)) continue;
    const [freed] = opened(world, [move]);
    if (!freed) {
      options.push({ gap, move, mover, backfill: null });
      continue;
    }
    const bookings = new Bookings({ ...world, assignments: world.assignments.filter((a) => a !== move) });
    bookings.book({ ...gap, staffId: mover.id, reason: '' });
    const [backfill] = rank(bookings, world.staff, freed).eligible;
    if (backfill) options.push({ gap, move, mover, backfill });
  }
  const order = (r: Repair) => (r.backfill ? 1 : 0);
  return (
    options.sort(
      (a, b) =>
        order(a) - order(b) || (a.backfill && b.backfill ? compareCandidates(a.backfill, b.backfill) : 0),
    )[0] ?? null
  );
}

/** "move Owen from Sun Dec 20 night to day, and Nina covers the night (8/24h)" */
export function describeRepair({ gap, move, mover, backfill }: Repair): string {
  const from = `move ${firstName(mover)} from ${formatDay(gap.date)} ${move.shift} to ${gap.shift}`;
  return backfill
    ? `${from}, and ${firstName(backfill.staff)} covers the ${move.shift} (${describeCandidate(backfill)})`
    : `${from}; the ${move.shift} is over its ${ROLE_LABEL[move.role]} rule, so nobody needs to cover it`;
}

/** The chat command that applies the repair as one assign, with a backfill when it needs one. */
export function repairCommand({ gap, move, mover, backfill }: Repair): string {
  const to = `Move ${mover.name} to ${formatDay(gap.date)} ${gap.shift}`;
  return backfill ? `${to} and have ${backfill.staff.name} cover the ${move.shift}` : to;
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

/** People listed to ask for one gap. */
const ASKS = 3;

/** "Nina Shah agreed to work Sun Dec 20 day RN": the command that books someone who said yes. */
export function agreedCommand(staff: Staff, post: Post): string {
  return `${staff.name} agreed to work ${formatShift(post.date, post.shift)} ${ROLE_LABEL[post.role]}`;
}

/**
 * Every way to close a gap nobody can simply take, fewest people and fewest
 * changed shifts first. Asking one person changes no booked shift, so the asks
 * come first; the one same-day move changes a booked shift and may need a
 * backfill's OK too, so it comes last.
 */
export function fixesFor(
  world: World,
  gap: Post,
  holder: { held: Assignment; staff: Staff } | null = null,
): FixView[] {
  const fixes: FixView[] = whoToAsk(new Bookings(world), world.staff, gap)
    .slice(0, ASKS)
    .map((ask) => ({
      text: `Ask ${ask.staff.name}: ${describeAsk(ask, gap)}`,
      ...(holder
        ? {
            cost: `Needs ${firstName(ask.staff)}'s OK; takes ${firstName(holder.staff)} off it`,
            label: `Ask ${firstName(ask.staff)}`,
            message: `Ask ${ask.staff.name} to cover for ${holder.staff.name} ${formatShift(gap.date, holder.held.shift)}`,
          }
        : {
            cost: `Needs ${firstName(ask.staff)}'s OK; changes no existing shift`,
            label: `${firstName(ask.staff)} agreed`,
            message: agreedCommand(ask.staff, gap),
          }),
      kind: 'ask' as const,
    }));
  const repair = findRepair(world, gap);
  if (repair) {
    const { mover, backfill } = repair;
    const day = formatDay(gap.date).slice(0, 3);
    const text = describeRepair(repair);
    fixes.push({
      text: `${text.charAt(0).toUpperCase()}${text.slice(1)}`,
      cost: `${
        backfill
          ? `Changes ${firstName(mover)}'s ${day} shift and adds ${firstName(backfill.staff)}'s: needs both OKs`
          : `Changes ${firstName(mover)}'s ${day} shift: needs ${firstName(mover)}'s OK`
      }${holder ? `, once ${firstName(holder.staff)} is off it` : ''}`,
      label: 'Draft the move',
      // The gap is only open once the holder is off it, so this move can't be drafted as one command.
      message: holder ? null : repairCommand(repair),
      kind: 'move',
    });
  }
  return fixes;
}
