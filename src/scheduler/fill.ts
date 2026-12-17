import {
  firstName,
  ROLE_LABEL,
  samePost,
  type AssignmentDraft,
  type IsoDate,
  type Offer,
  type Post,
  type Staff,
  type World,
} from '../domain/model';
import { formatDay } from '../domain/dates';
import { describePost } from '../domain/text';
import { Bookings, summarizeBlockers } from './constraints';
import { comparePosts } from './coverage';
import { pickReason, rank, type Candidate, type Ranking } from './rank';

export interface Gap {
  post: Post;
  count: number;
  /** A tally of why each person in the role was ruled out. */
  reason: string;
}

export interface FillResult {
  added: AssignmentDraft[];
  gaps: Gap[];
  /** Who it left off because an ask to them that day is still unanswered. */
  notes: string[];
}

export function explainGap(staff: readonly Staff[], post: Post, ranking: Ranking): string {
  if (ranking.eligible.length > 0) return `${ranking.eligible.length} could cover`;
  const holders = staff.filter((s) => s.roles.includes(post.role));
  if (holders.length === 0) return `nobody on the team works as ${ROLE_LABEL[post.role]}`;
  if (ranking.blocked.length === 0) return `${holders.length} already on that shift`;
  return summarizeBlockers(ranking.blocked.map((b) => b.blocker));
}

/**
 * Greedy fill, most constrained post first. Each round re-ranks every open post,
 * takes the one with the fewest eligible people and gives it to the best of them.
 * A post nobody can take stays open with the reason; no hard rule is ever bent.
 * Someone with an unanswered ask that day is left for their answer, never booked
 * around it.
 */
export function fill(world: World, posts: readonly Post[]): FillResult {
  const bookings = new Bookings(world);
  const remaining = [...posts].sort(comparePosts);
  const added: AssignmentDraft[] = [];
  const unfilled: Post[] = [];
  const leftOff = new Set<Offer>();
  const ranked = (post: Post): Ranking => {
    const ranking = rank(bookings, world.staff, post);
    for (const e of ranking.eligible) {
      const offer = awaiting(world, e.staff.id, post.date);
      if (offer) leftOff.add(offer);
    }
    return { ...ranking, eligible: pickable(world, ranking.eligible, post.date) };
  };

  while (remaining.length > 0) {
    let pick: { index: number; ranking: Ranking } | null = null;
    for (const [index, post] of remaining.entries()) {
      const ranking = ranked(post);
      if (!pick || ranking.eligible.length < pick.ranking.eligible.length) pick = { index, ranking };
      if (ranking.eligible.length === 0) break;
    }
    if (!pick) break;
    const [post] = remaining.splice(pick.index, 1);
    if (!post) break;
    const best = pick.ranking.eligible[0];
    if (!best) {
      unfilled.push(post);
      continue;
    }
    const assignment = { ...post, staffId: best.staff.id, reason: pickReason(pick.ranking.eligible) };
    bookings.book(assignment);
    added.push(assignment);
  }

  const gaps: Gap[] = [];
  for (const post of unfilled.sort(comparePosts)) {
    const same = gaps.find((g) => samePost(g.post, post));
    if (same) {
      same.count += 1;
      continue;
    }
    const ranking = rank(bookings, world.staff, post);
    const rest = { ...ranking, eligible: pickable(world, ranking.eligible, post.date) };
    const held = ranking.eligible.length - rest.eligible.length;
    const reason = held
      ? [
          `${held} asked and not answered yet`,
          ...(rest.blocked.length ? [explainGap(world.staff, post, rest)] : []),
        ].join(', ')
      : explainGap(world.staff, post, ranking);
    gaps.push({ post, count: 1, reason });
  }
  return { added, gaps, notes: askNotes(world, added, leftOff) };
}

/**
 * Who a pick the app makes on its own may book for a post on `date`: everyone
 * eligible but those still to answer an ask that day, who are left for their
 * answer. A fill, a backfill, a replacement and a suggested move all pick through this.
 */
export function pickable(world: World, eligible: readonly Candidate[], date: IsoDate): Candidate[] {
  return eligible.filter((e) => !awaiting(world, e.staff.id, date));
}

/** The ask to `staffId` for a post on `date` that's still waiting on their answer. */
export function awaiting(world: World, staffId: string, date: IsoDate): Offer | undefined {
  return (world.offers ?? []).find(
    (o) => o.status === 'asked' && o.staffId === staffId && o.post.date === date,
  );
}

/** Who the fill left for their answer, and anyone asked about a post it gave to someone else. */
function askNotes(world: World, added: readonly AssignmentDraft[], leftOff: ReadonlySet<Offer>): string[] {
  return (world.offers ?? []).flatMap((o) => {
    if (o.status !== 'asked') return [];
    const staff = world.staff.find((x) => x.id === o.staffId);
    const taker = added.find(
      (a) =>
        a.staffId !== o.staffId &&
        a.date === o.post.date &&
        a.shift === o.post.shift &&
        a.role === o.post.role,
    );
    const to = world.staff.find((x) => x.id === taker?.staffId);
    if (!staff) return [];
    const asked = `${staff.name} was asked about ${describePost(o.post)} and hasn't answered`;
    const tell = to ? `gives it to ${to.name}, so let ${firstName(staff)} know` : '';
    if (leftOff.has(o))
      return [
        `${asked}, so the fill leaves them off ${formatDay(o.post.date)}${tell ? ` and ${tell}` : ''}.`,
      ];
    return to ? [`${asked}; this ${tell}.`] : [];
  });
}
