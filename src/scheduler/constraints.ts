import { dayNumber, formatDay, formatShift, weekdayOf, weekStartOf } from '../domain/dates';
import {
  ABSENCE_PHRASE,
  MIN_REST_HOURS,
  ROLE_LABEL,
  SHIFT_HOURS,
  SHIFT_INFO,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  firstName,
  type Absence,
  type AbsenceKind,
  type AssignmentDraft,
  type IsoDate,
  type Post,
  type Shift,
  type Skill,
  type Staff,
  type World,
} from '../domain/model';

/** The first hard rule a person would break by taking a post. */
export type Blocker =
  | { kind: 'role' }
  | { kind: 'skill'; skill: Skill }
  | { kind: 'absent'; absence: AbsenceKind }
  | { kind: 'unavailable' }
  | { kind: 'same_day'; shift: Shift }
  | { kind: 'rest'; date: IsoDate; shift: Shift; hours: number }
  | { kind: 'hours'; booked: number; max: number };

/** Who works when and who is away, indexed by person. Planning code books and releases on its own copy. */
export class Bookings {
  private readonly shifts = new Map<string, AssignmentDraft[]>();
  private readonly away = new Map<string, Absence[]>();

  constructor(world: Pick<World, 'absences' | 'assignments'>) {
    for (const a of world.absences) this.away.set(a.staffId, [...(this.away.get(a.staffId) ?? []), a]);
    for (const a of world.assignments) this.book(a);
  }

  of(staffId: string): readonly AssignmentDraft[] {
    return this.shifts.get(staffId) ?? [];
  }

  on(staffId: string, date: IsoDate): AssignmentDraft | undefined {
    return this.of(staffId).find((s) => s.date === date);
  }

  absenceOn(staffId: string, date: IsoDate): Absence | undefined {
    return this.away.get(staffId)?.find((a) => a.start <= date && date <= a.end);
  }

  /** Hours booked in the Monday-to-Sunday week that contains `date`. */
  hoursInWeek(staffId: string, date: IsoDate): number {
    const week = weekStartOf(date);
    return this.of(staffId).filter((s) => weekStartOf(s.date) === week).length * SHIFT_HOURS;
  }

  book(a: AssignmentDraft): void {
    this.shifts.set(a.staffId, [...this.of(a.staffId), a]);
  }

  release(staffId: string, date: IsoDate): void {
    this.shifts.set(
      staffId,
      this.of(staffId).filter((s) => s.date !== date),
    );
  }
}

function span(date: IsoDate, shift: Shift): [number, number] {
  const start = dayNumber(date) * 24 + SHIFT_INFO[shift].start;
  return [start, start + SHIFT_HOURS];
}

/** Hours off between two shifts; negative when they overlap. */
export function restBetween(a: Pick<Post, 'date' | 'shift'>, b: Pick<Post, 'date' | 'shift'>): number {
  const [aStart, aEnd] = span(a.date, a.shift);
  const [bStart, bEnd] = span(b.date, b.shift);
  return Math.max(bStart - aEnd, aStart - bEnd);
}

/** Checks every hard rule in a fixed order. Leave, availability and hours follow the date a shift starts. */
export function findBlocker(bookings: Bookings, staff: Staff, post: Post): Blocker | null {
  if (!staff.roles.includes(post.role)) return { kind: 'role' };
  if (post.skill && !staff.skills.includes(post.skill)) return { kind: 'skill', skill: post.skill };

  const absence = bookings.absenceOn(staff.id, post.date);
  if (absence) return { kind: 'absent', absence: absence.kind };

  const weekday = weekdayOf(post.date);
  if (!staff.availability.some((w) => w.weekday === weekday && w.shift === post.shift)) {
    return { kind: 'unavailable' };
  }

  const sameDay = bookings.on(staff.id, post.date);
  if (sameDay) return { kind: 'same_day', shift: sameDay.shift };

  for (const other of bookings.of(staff.id)) {
    const rest = restBetween(other, post);
    if (rest < MIN_REST_HOURS) return { kind: 'rest', date: other.date, shift: other.shift, hours: rest };
  }

  const booked = bookings.hoursInWeek(staff.id, post.date);
  if (booked + SHIFT_HOURS > staff.maxHours) return { kind: 'hours', booked, max: staff.maxHours };
  return null;
}

/** One sentence a scheduler would say out loud: "Lily isn't certified for memory care". */
export function describeBlocker(staff: Staff, post: Post, blocker: Blocker): string {
  const name = firstName(staff);
  switch (blocker.kind) {
    case 'role':
      return `${name} doesn't work as ${ROLE_LABEL[post.role]}`;
    case 'skill':
      return `${name} isn't certified for ${SKILL_LABEL[blocker.skill]}`;
    case 'absent':
      return `${name} is ${ABSENCE_PHRASE[blocker.absence]} ${formatDay(post.date)}`;
    case 'unavailable':
      return `${name} doesn't work ${WEEKDAY_NAMES[weekdayOf(post.date) - 1]} ${post.shift}s`;
    case 'same_day':
      return `${name} is already on the ${blocker.shift} shift that day`;
    case 'rest':
      return `${name} would get ${Math.max(blocker.hours, 0)}h rest around ${formatShift(blocker.date, blocker.shift)} (needs ${MIN_REST_HOURS}h)`;
    case 'hours':
      return `${name} would reach ${blocker.booked + SHIFT_HOURS}h that week (limit ${blocker.max}h)`;
  }
}

function tallyKey(b: Blocker): string | null {
  switch (b.kind) {
    case 'role':
      return null;
    case 'skill':
      return `not certified for ${SKILL_LABEL[b.skill]}`;
    case 'absent':
      return ABSENCE_PHRASE[b.absence];
    case 'unavailable':
      return 'not available then';
    case 'same_day':
      return 'already working that day';
    case 'rest':
      return 'need rest between shifts';
    case 'hours':
      return 'at their weekly hour limit';
  }
}

/** Why everyone who holds the role was ruled out: "2 already working that day, 1 out sick". */
export function summarizeBlockers(blockers: readonly Blocker[]): string {
  const counts = new Map<string, number>();
  for (const b of blockers) {
    const key = tallyKey(b);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${n} ${n === 1 ? key.replace('need rest', 'needs rest') : key}`)
    .join(', ');
}
