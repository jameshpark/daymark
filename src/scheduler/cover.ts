import type { FixView } from '../domain/api';
import { weekStartOf } from '../domain/dates';
import type { Assignment, Post, Staff, World } from '../domain/model';
import { Bookings } from './constraints';
import { postLeftBy } from './plans';
import { rank, type Candidate, type Ranking } from './rank';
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
  const onIt = new Set(
    open.assignments
      .filter((a) => a.date === post.date && a.shift === post.shift && a.role === post.role)
      .map((a) => a.staffId),
  );
  const ranking = rank(
    new Bookings(open),
    open.staff.filter((s) => !onIt.has(s.id)),
    post,
  );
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
  return { fixes, noFix: fixes.length ? null : noRepair(t.world, t.post) };
}

/**
 * One trade that gives a post with no backup someone who could take it: a shift
 * that keeps a would-be backup busy (same day, too little rest, or their hours)
 * goes to someone who can simply take it. Every post stays covered; the cost is
 * the new person's hours and two people's shifts changing.
 */
export interface Trade {
  thin: Assignment;
  move: Assignment;
  from: Staff;
  to: Candidate;
}

const FREEABLE = new Set(['same_day', 'rest', 'hours']);

export function backupTrade(world: World, thin: Assignment): Trade | null {
  const t = whoCanTake(world, thin);
  if (!noDirectCover(t)) return null;
  const week = weekStartOf(thin.date);
  const inWeek = (a: Assignment) => weekStartOf(a.date) === week;
  const thinCount = (w: World) =>
    w.assignments.filter((a) => inWeek(a) && noDirectCover(whoCanTake(w, a))).length;
  const before = thinCount(world);
  for (const { staff: from, blocker } of t.ranking.blocked) {
    if (!FREEABLE.has(blocker.kind)) continue;
    for (const move of world.assignments.filter((a) => a.staffId === from.id && inWeek(a))) {
      for (const to of whoCanTake(world, move).ranking.eligible.slice(0, 3)) {
        if (to.staff.id === thin.staffId) continue;
        const after: World = {
          ...world,
          assignments: world.assignments.map((a) => (a.id === move.id ? { ...a, staffId: to.staff.id } : a)),
        };
        const still = after.assignments.find((a) => a.id === thin.id);
        if (!still || noDirectCover(whoCanTake(after, still))) continue;
        if (thinCount(after) < before) return { thin, move, from, to };
      }
    }
  }
  return null;
}
