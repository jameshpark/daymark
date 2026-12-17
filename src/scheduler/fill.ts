import {
  ROLE_LABEL,
  samePost,
  type AssignmentDraft,
  type Post,
  type Staff,
  type World,
} from '../domain/model';
import { Bookings, summarizeBlockers } from './constraints';
import { comparePosts } from './coverage';
import { pickReason, rank, type Ranking } from './rank';

export interface Gap {
  post: Post;
  count: number;
  /** A tally of why each person in the role was ruled out. */
  reason: string;
}

export interface FillResult {
  added: AssignmentDraft[];
  gaps: Gap[];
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
 */
export function fill(world: World, posts: readonly Post[]): FillResult {
  const bookings = new Bookings(world);
  const remaining = [...posts].sort(comparePosts);
  const added: AssignmentDraft[] = [];
  const unfilled: Post[] = [];

  while (remaining.length > 0) {
    let pick: { index: number; ranking: Ranking } | null = null;
    for (const [index, post] of remaining.entries()) {
      const ranking = rank(bookings, world.staff, post);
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
    const reason = explainGap(world.staff, post, rank(bookings, world.staff, post));
    gaps.push({ post, count: 1, reason });
  }
  return { added, gaps };
}
