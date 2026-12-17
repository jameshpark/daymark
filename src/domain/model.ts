import { z } from 'zod';

export const ROLES = ['RN', 'LPN', 'CNA', 'MED_TECH'] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;

export const ROLE_LABEL: Record<Role, string> = { RN: 'RN', LPN: 'LPN', CNA: 'CNA', MED_TECH: 'Med Tech' };

export const SKILLS = ['memory_care', 'med_pass'] as const;
export const skillSchema = z.enum(SKILLS);
export type Skill = z.infer<typeof skillSchema>;

export const SKILL_LABEL: Record<Skill, string> = { memory_care: 'memory care', med_pass: 'med pass' };

export const SHIFTS = ['day', 'evening', 'night'] as const;
export const shiftSchema = z.enum(SHIFTS);
export type Shift = z.infer<typeof shiftSchema>;

/** Hours from midnight of the date a shift starts on. Nights end the next morning. */
export const SHIFT_INFO: Record<Shift, { label: string; start: number; hours: string }> = {
  day: { label: 'Day', start: 7, hours: '7am – 3pm' },
  evening: { label: 'Evening', start: 15, hours: '3pm – 11pm' },
  night: { label: 'Night', start: 23, hours: '11pm – 7am' },
};
export const SHIFT_HOURS = 8;

/**
 * Whether a shift is the record of what was worked: it ended by `hour` today.
 * A night ends at 7am the day after it starts, so last night is still underway
 * before then and today's hasn't ended at all.
 */
export function settled(now: { today: string; hour: number }, date: string, shift: Shift): boolean {
  const days = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${now.today}T00:00:00Z`)) / 86_400_000;
  return days * 24 + SHIFT_INFO[shift].start + SHIFT_HOURS <= now.hour;
}

/** Whether every shift that starts on `date` has ended, so nothing about that day is still to come. */
export const pastDay = (now: { today: string; hour: number }, date: string) => settled(now, date, 'night');
export const MIN_REST_HOURS = 10;

/** ISO weekday: 1 is Monday, 7 is Sunday. */
export const weekdaySchema = z.number().int().min(1).max(7);
export type Weekday = number;
export const WEEKDAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export type IsoDate = string;
export const isoDateSchema = z.iso.date();

export const EMPLOYMENT = ['full_time', 'part_time', 'prn'] as const;
export const employmentSchema = z.enum(EMPLOYMENT);
export type Employment = z.infer<typeof employmentSchema>;
export const EMPLOYMENT_LABEL: Record<Employment, string> = {
  full_time: 'Full-time',
  part_time: 'Part-time',
  prn: 'PRN',
};

/** Why someone is out. `unavailable` is out with no reason given: nothing is assumed about why. */
export const ABSENCE_KINDS = ['sick', 'pto', 'personal', 'unavailable'] as const;
export const absenceKindSchema = z.enum(ABSENCE_KINDS);
export type AbsenceKind = z.infer<typeof absenceKindSchema>;
export const ABSENCE_LABEL: Record<AbsenceKind, string> = {
  sick: 'Sick',
  pto: 'PTO',
  personal: 'Personal',
  unavailable: 'Unavailable',
};
/** How a manager says it, so a drafted message reads back as the same absence: "Maria called out sick Sat Dec 19". */
export const ABSENCE_SENTENCE: Record<AbsenceKind, string> = {
  sick: 'called out sick',
  pto: 'is off',
  personal: 'is taking a personal day',
  unavailable: "can't work",
};

/** Reads after a name: "Maria is out sick". */
export const ABSENCE_PHRASE: Record<AbsenceKind, string> = {
  sick: 'out sick',
  pto: 'on PTO',
  personal: 'out on a personal day',
  unavailable: 'unavailable',
};

export interface Staff {
  id: string;
  name: string;
  /** The first role is the person's primary one. */
  roles: readonly Role[];
  skills: readonly Skill[];
  employment: Employment;
  maxHours: number;
  preferredShift: Shift | null;
  availability: readonly UsualShift[];
}

/** A weekday shift someone usually works. */
export interface UsualShift {
  weekday: Weekday;
  shift: Shift;
}

export interface Absence {
  id: number;
  staffId: string;
  start: IsoDate;
  end: IsoDate;
  kind: AbsenceKind;
  /** Out for only this shift on each day; null for whole days. */
  shift: Shift | null;
}
export type AbsenceDraft = Omit<Absence, 'id'>;

/**
 * Staffing for one role on one weekday shift: `total` people, of whom `skilled`
 * must hold `skill`. "3 CNAs, 1 with memory care" is total 3, skilled 1. It holds
 * from its `from` date until a later rule for the same weekday shift and role takes over,
 * so a change never rewrites what earlier days needed.
 */
export interface CoverageRule {
  weekday: Weekday;
  shift: Shift;
  role: Role;
  from: IsoDate;
  total: number;
  skill: Skill | null;
  skilled: number;
}

/** Counts for one role on one date's shift that hold on that date alone, over whatever the weekly rule says. */
export interface CoverageOverride extends RuleCounts {
  date: IsoDate;
  shift: Shift;
  role: Role;
}

/** One position on a dated shift. `skill` is set when the post needs that certification. */
export interface Post {
  date: IsoDate;
  shift: Shift;
  role: Role;
  skill: Skill | null;
}

export interface AssignmentDraft extends Post {
  staffId: string;
  /** Why this person got the post, recorded when they were picked. */
  reason: string;
}
export interface Assignment extends AssignmentDraft {
  id: number;
}

export const OFFER_STATUSES = ['asked', 'agreed', 'declined'] as const;
export const offerStatusSchema = z.enum(OFFER_STATUSES);
export type OfferStatus = z.infer<typeof offerStatusSchema>;

/**
 * The manager asked someone to work one exact post, by date, shift, role and
 * certification, and what they said. A yes books that post and no other; a no
 * puts them last for it. Why anyone is away is an absence, never part of an offer.
 */
export interface Offer {
  id: number;
  staffId: string;
  post: Post;
  status: OfferStatus;
}
/** Every row the scheduler reasons over. Small enough to load whole for each turn. */
export interface World {
  staff: readonly Staff[];
  rules: readonly CoverageRule[];
  overrides: readonly CoverageOverride[];
  absences: readonly Absence[];
  assignments: readonly Assignment[];
  offers: readonly Offer[];
}

export function postLabel(post: Pick<Post, 'role' | 'skill'>): string {
  return post.skill ? `${ROLE_LABEL[post.role]} · ${SKILL_LABEL[post.skill]}` : ROLE_LABEL[post.role];
}

export function firstName(staff: Pick<Staff, 'name'>): string {
  return staff.name.split(' ')[0] ?? staff.name;
}

export function samePost(a: Post, b: Post): boolean {
  return a.date === b.date && a.shift === b.shift && a.role === b.role && a.skill === b.skill;
}

export function postOf(a: Post): Post {
  return { date: a.date, shift: a.shift, role: a.role, skill: a.skill };
}

export type RuleCounts = Pick<CoverageRule, 'total' | 'skill' | 'skilled'>;

/** New counts for one weekday shift and role from `from` on; `before` is what held on that date. */
export interface RuleChange {
  weekday: Weekday;
  shift: Shift;
  role: Role;
  from: IsoDate;
  before: RuleCounts;
  after: RuleCounts;
}

/** One date's counts for a shift and role, before and after; null is no override, so the weekly rule holds. */
export interface OverrideChange {
  date: IsoDate;
  shift: Shift;
  role: Role;
  before: RuleCounts | null;
  after: RuleCounts | null;
}

/** An offer as it changes; a null side is no row. New rows have no id until they're written. */
export interface OfferChange {
  id: number | null;
  staffId: string;
  post: Post;
  before: OfferStatus | null;
  after: OfferStatus | null;
}

/** Someone's usual availability, whole, before and after. */
export interface AvailabilityChange {
  staffId: string;
  before: UsualShift[];
  after: UsualShift[];
}

/** What a plan wants to write. The store applies it in one transaction. */
export interface Edit {
  add: AssignmentDraft[];
  remove: Assignment[];
  absences: AbsenceDraft[];
  /** Leave taken back, whole rows; what remains of a longer stretch comes back in `absences`. */
  absencesRemoved: Absence[];
  rules: RuleChange[];
  overrides: OverrideChange[];
  availability: AvailabilityChange[];
  offers: OfferChange[];
}
