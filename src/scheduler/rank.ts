import { weekdayOf } from '../domain/dates';
import { SHIFT_HOURS, SKILL_LABEL, WEEKDAY_NAMES, firstName, type Post, type Staff } from '../domain/model';
import { findBlocker, stretches, type Askable, type Blocker, type Bookings } from './constraints';

export interface Candidate {
  staff: Staff;
  /** Hours already booked in the post's week. */
  hours: number;
  prefers: boolean;
  /** Certifications this post doesn't need, which another post might. */
  spare: number;
}

export interface Ranking {
  eligible: Candidate[];
  /** Everyone who holds the role and isn't already on that shift in it, but can't take the post, with the rule that stops them. */
  blocked: { staff: Staff; blocker: Blocker }[];
}

type Key = 'core' | 'share' | 'prefers' | 'spare' | 'name';

/** Ordered keys: core staff before PRN, lowest share of contract hours, shift preference, fewest spare certifications, name. */
const KEYS: [Key, (a: Candidate, b: Candidate) => number][] = [
  ['core', (a, b) => Number(a.staff.employment === 'prn') - Number(b.staff.employment === 'prn')],
  ['share', (a, b) => a.hours * b.staff.maxHours - b.hours * a.staff.maxHours],
  ['prefers', (a, b) => Number(b.prefers) - Number(a.prefers)],
  ['spare', (a, b) => a.spare - b.spare],
  ['name', (a, b) => a.staff.name.localeCompare(b.staff.name)],
];

export function compareCandidates(a: Candidate, b: Candidate): number {
  for (const [, compare] of KEYS) {
    const order = compare(a, b);
    if (order !== 0) return order;
  }
  return 0;
}

function candidate(bookings: Bookings, person: Staff, post: Post): Candidate {
  return {
    staff: person,
    hours: bookings.hoursInWeek(person.id, post.date),
    prefers: person.preferredShift === post.shift,
    spare: person.skills.filter((s) => s !== post.skill).length,
  };
}

export function rank(bookings: Bookings, staff: readonly Staff[], post: Post): Ranking {
  const eligible: Candidate[] = [];
  const blocked: Ranking['blocked'] = [];
  for (const person of staff) {
    const on = bookings.on(person.id, post.date);
    if (on?.shift === post.shift && on.role === post.role) continue;
    const blocker = findBlocker(bookings, person, post);
    if (blocker?.kind === 'role') continue;
    if (blocker) {
      blocked.push({ staff: person, blocker });
      continue;
    }
    eligible.push(candidate(bookings, person, post));
  }
  return { eligible: eligible.sort(compareCandidates), blocked };
}

const percent = (c: Candidate) => `${Math.round((100 * c.hours) / c.staff.maxHours)}%`;

/** "16/40h, prefers nights" */
export function describeCandidate(c: Candidate): string {
  const load = `${c.hours}/${c.staff.maxHours}h`;
  const notes = [
    c.staff.employment === 'prn' ? 'PRN' : null,
    c.prefers ? `prefers ${c.staff.preferredShift}s` : null,
  ];
  return [load, ...notes.filter(Boolean)].join(', ');
}

/** The comparison that put `best` ahead of `next`, in words. */
export function deciding(best: Candidate, next: Candidate): string {
  const other = firstName(next.staff);
  const key = KEYS.find(([, compare]) => compare(best, next) !== 0)?.[0] ?? 'name';
  switch (key) {
    case 'core':
      return `core staff before PRN (${other})`;
    case 'share':
      return `${percent(best)} of weekly hours vs ${other} ${percent(next)}`;
    case 'prefers':
      return `prefers ${best.staff.preferredShift}s, ${other} doesn't`;
    case 'spare': {
      const kept = next.staff.skills.find((s) => !best.staff.skills.includes(s));
      return kept ? `keeps ${other}'s ${SKILL_LABEL[kept]} free` : `fewer spare certifications than ${other}`;
    }
    case 'name':
      return `even with ${other} on every count, so alphabetical`;
  }
}

/** The reason recorded on an assignment, e.g. "Best of 4 eligible: 40% of weekly hours vs James 50%". */
export function pickReason(eligible: readonly Candidate[]): string {
  const [best, next] = eligible;
  if (!best) return '';
  if (!next) return `Only eligible person (${describeCandidate(best)})`;
  return `Best of ${eligible.length} eligible: ${deciding(best, next)}`;
}

/** Someone who could take a post if they agree to what it stretches. */
export interface Ask extends Candidate {
  stretched: Askable[];
}

/** Past 40 hours a week is overtime, whatever the contract. */
export const OVERTIME_HOURS = 40;

const overtime = (a: Ask) => a.hours + SHIFT_HOURS > OVERTIME_HOURS;

/**
 * Who the manager could ask for a post nobody can simply take: people only
 * askable rules stop. PRN staff first, since picking up extra shifts is what
 * they're on the team for, then the lowest share of contracted hours, with
 * overtime later and anyone who already said no to this post last.
 */
export function whoToAsk(bookings: Bookings, staff: readonly Staff[], post: Post): Ask[] {
  const asks: Ask[] = [];
  for (const person of staff) {
    const stretched = stretches(bookings, person, post);
    if (stretched) asks.push({ ...candidate(bookings, person, post), stretched });
  }
  const prn = (a: Ask) => Number(a.staff.employment !== 'prn');
  const no = (a: Ask) => Number(a.stretched.some((b) => b.kind === 'declined'));
  const rest = KEYS.filter(([key]) => key !== 'core').map(([, compare]) => compare);
  return asks.sort((a, b) => {
    const first = no(a) - no(b) || Number(overtime(a)) - Number(overtime(b)) || prn(a) - prn(b);
    return first || rest.reduce((order, compare) => order || compare(a, b), 0);
  });
}

/** What taking `post` stretches: "usually off Sunday days", "past contract, 24 → 32h", "overtime, 40 → 48h". */
export function describeStretch(stretched: readonly Askable[], post: Post): string[] {
  return stretched.map((b) => {
    if (b.kind === 'declined') return 'said no';
    if (b.kind === 'unavailable')
      return `usually off ${WEEKDAY_NAMES[weekdayOf(post.date) - 1]} ${post.shift}s`;
    const after = b.booked + SHIFT_HOURS;
    return `${after > OVERTIME_HOURS ? 'overtime' : 'past contract'}, ${b.booked} → ${after}h`;
  });
}

/** "usually off Sunday days, 8/24h": what it stretches, and their hours when those aren't part of it. */
export function describeAsk(ask: Ask, post: Post): string {
  const parts = describeStretch(ask.stretched, post);
  if (!ask.stretched.some((b) => b.kind === 'hours')) parts.push(`${ask.hours}/${ask.staff.maxHours}h`);
  return parts.join(', ');
}
