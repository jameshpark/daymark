import type { FixView } from '../domain/api';
import type { Assignment, Post, Staff, World } from '../domain/model';
import { Bookings } from './constraints';
import { postLeftBy } from './plans';
import { rank, type Ranking } from './rank';
import { outsideFix, shortageFor, shortageLine } from './capacity';
import { fixesFor, noRepair } from './repair';

/**
 * Who could take a post: an open one, or the one someone holds as it would be if
 * they left. Keyed by the assignment, so the post is the one that actually opens
 * under the current allocation (Leo leaving a memory-care tile opens a plain CNA
 * post when Priya on the same shift holds memory care too). The inspector, the
 * no-backup mark, the cover answers and the handoff all read this.
 */
export interface Takeover {
  post: Post;
  holder: Assignment | null;
  /** Who holds it, when someone does. Everything below is worked out as if they couldn't make it. */
  left: Staff | null;
  /** False when the holder was over the rule: leaving opens nothing, so nobody has to take it. */
  needed: boolean;
  /** The schedule with the post open: the holder off it and out of the running. */
  world: World;
  /** Everyone who holds the role and isn't already on this shift in it, eligible first. */
  ranking: Ranking;
}

export function whoCanTake(world: World, of: Assignment | Post): Takeover {
  const holder = 'id' in of && 'staffId' in of ? of : null;
  const { post, needed } = holder ? postLeftBy(world, holder) : { post: of, needed: true };
  const open: World = holder
    ? {
        ...world,
        staff: world.staff.filter((s) => s.id !== holder.staffId),
        assignments: world.assignments.filter((a) => a.id !== holder.id),
      }
    : world;
  const ranking = rank(new Bookings(open), open.staff, post);
  const left = holder ? (world.staff.find((s) => s.id === holder.staffId) ?? null) : null;
  return { post, holder, left, needed, world: open, ranking };
}

/** Nobody can simply take it: a call-out here needs someone to agree to something. */
export const noDirectCover = (t: Takeover) => t.needed && t.ranking.eligible.length === 0;

/**
 * The same ways to close it a gap reply gives: who to ask, then the one same-day
 * move. For a post someone holds they're found as if that person couldn't make
 * it, so each one still has to work from the schedule as it is: an ask draft
 * names whose shift it covers, and a move that only works once they're off is
 * shown, not drafted.
 */
export function waysToClose(t: Takeover): { fixes: FixView[]; noFix: string | null } {
  if (!noDirectCover(t)) return { fixes: [], noFix: null };
  const fixes = fixesFor(t.world, t.post, t.holder && t.left ? { held: t.holder, staff: t.left } : null);
  // A post the roster can't cover however the day is arranged needs outside cover too, after whatever asking still closes.
  const short = !t.left && shortageFor(t.world, t.post);
  if (short) return { fixes: [...fixes, outsideFix(t.post)], noFix: shortageLine(short) };
  return { fixes, noFix: fixes.length ? null : noRepair(t.world, t.post) };
}
