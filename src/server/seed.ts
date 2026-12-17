import { addDays, weekDates } from '../domain/dates';
import {
  type AbsenceDraft,
  type AssignmentDraft,
  type CoverageRule,
  type Employment,
  type IsoDate,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type Weekday,
} from '../domain/model';
import { openPosts } from '../scheduler/coverage';
import { fill } from '../scheduler/fill';
import type { Store } from './db';
import * as repo from './repo';

/**
 * Willow House, a fictional assisted living and memory care community, seeded
 * around the current week: last week as it was worked, this week posted with
 * three open shifts, next week an empty draft. Today is that week's Wednesday,
 * whatever day it is seeded on.
 */
export const COMMUNITY = { name: 'Willow House', tagline: 'assisted living and memory care' };

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const SHIFT_CODE: Record<string, Shift> = { D: 'day', E: 'evening', N: 'night' };

/** Every day: who each shift needs, and how many of them must hold a certification. */
const DAILY_NEEDS: { shift: Shift; role: Role; total: number; skill?: Skill }[] = [
  { shift: 'day', role: 'RN', total: 1 },
  { shift: 'day', role: 'MED_TECH', total: 1, skill: 'med_pass' },
  { shift: 'day', role: 'CNA', total: 2, skill: 'memory_care' },
  { shift: 'evening', role: 'LPN', total: 1, skill: 'med_pass' },
  { shift: 'evening', role: 'CNA', total: 2, skill: 'memory_care' },
  { shift: 'night', role: 'RN', total: 1 },
  { shift: 'night', role: 'CNA', total: 1 },
];

function shiftOf(code: string): Shift {
  const shift = SHIFT_CODE[code];
  if (!shift) throw new Error(`Unknown shift "${code}" in the seed`);
  return shift;
}

function dayIndex(name: string): number {
  const index = DAYS.indexOf(name);
  if (index < 0) throw new Error(`Unknown day "${name}" in the seed`);
  return index;
}

/** "Mon-Fri", "Sat-Thu" (wrapping), "Sat Sun" or "all", as ISO weekdays. */
function days(spec: string): Weekday[] {
  if (spec === 'all') return [1, 2, 3, 4, 5, 6, 7];
  const [from, to] = spec.split('-');
  if (!from || !to) return spec.split(' ').map((d) => dayIndex(d) + 1);
  const start = dayIndex(from);
  const length = ((dayIndex(to) - start + 7) % 7) + 1;
  return Array.from({ length }, (_, i) => ((start + i) % 7) + 1);
}

const MAX_HOURS: Record<Employment, number> = { full_time: 40, part_time: 24, prn: 16 };

interface Member {
  name: string;
  roles: [Role, ...Role[]];
  skills?: Skill[];
  employment: Employment;
  maxHours?: number;
  prefers?: Shift;
  /** Which days, then which shifts on them: "Mon-Sat DE". */
  works: string;
  /**
   * This week's posted shifts: "Mon D, Sat D*". A star is the post that needs the
   * role's certification. The role is the person's first one.
   */
  week?: string;
}

// prettier-ignore
const TEAM: Member[] = [
  // Nurses
  { name: 'Grace Lee', roles: ['RN'], employment: 'full_time', prefers: 'day', works: 'Mon-Sat DE', week: 'Mon D, Tue D, Thu D, Sat D' },
  { name: 'Owen Brooks', roles: ['RN'], employment: 'full_time', works: 'all DEN', week: 'Fri D, Sun N' },
  { name: 'Elena Cruz', roles: ['RN'], employment: 'full_time', works: 'all DEN', week: 'Wed N, Sat N' },
  { name: 'James Wu', roles: ['RN'], employment: 'full_time', maxHours: 32, prefers: 'night', works: 'all N', week: 'Mon N, Thu N, Fri N' },
  { name: 'Nina Shah', roles: ['RN'], employment: 'part_time', prefers: 'night', works: 'all EN', week: 'Tue N' },
  { name: 'Tessa Martin', roles: ['RN'], employment: 'part_time', prefers: 'day', works: 'Mon-Fri DE', week: 'Wed D' },
  { name: 'Victor Adams', roles: ['LPN'], skills: ['med_pass'], employment: 'full_time', prefers: 'evening', works: 'all EN', week: 'Mon E*, Wed E*, Sat E*' },
  { name: 'Anika Patel', roles: ['LPN'], skills: ['med_pass'], employment: 'full_time', works: 'Mon-Fri DE', week: 'Tue E*' },
  { name: 'David Bell', roles: ['LPN'], skills: ['med_pass'], employment: 'part_time', maxHours: 32, works: 'all DEN', week: 'Thu E*, Sun E*' },
  { name: 'Hana Kim', roles: ['LPN'], employment: 'part_time', works: 'Mon-Fri DE' },
  { name: 'Marcus Hill', roles: ['LPN'], skills: ['med_pass'], employment: 'prn', works: 'Sat Sun DE' },
  // Med techs
  { name: 'Amir Ali', roles: ['MED_TECH'], skills: ['med_pass'], employment: 'full_time', prefers: 'day', works: 'Mon-Fri D', week: 'Mon D*, Tue D*, Thu D*' },
  { name: 'Sofia Ruiz', roles: ['MED_TECH', 'CNA'], skills: ['med_pass'], employment: 'full_time', works: 'all DE', week: 'Wed D*, Sun D*' },
  { name: 'Claire Wood', roles: ['MED_TECH'], skills: ['med_pass'], employment: 'part_time', works: 'Thu-Sun D', week: 'Fri D*, Sat D*' },
  // Nursing assistants
  { name: 'Maria Garcia', roles: ['CNA'], skills: ['memory_care'], employment: 'full_time', prefers: 'day', works: 'Mon-Sat D', week: 'Mon D*, Wed D*, Sat D*' },
  { name: 'Jordan Park', roles: ['CNA'], employment: 'full_time', works: 'all DE', week: 'Tue D' },
  { name: 'Priya Rao', roles: ['CNA'], skills: ['memory_care'], employment: 'full_time', prefers: 'evening', works: 'all DE', week: 'Tue E, Wed E*, Fri E*' },
  { name: 'Lily Chen', roles: ['CNA'], employment: 'full_time', prefers: 'day', works: 'Sat-Thu DE', week: 'Mon D, Wed D' },
  { name: 'Caleb Reed', roles: ['CNA'], skills: ['memory_care'], employment: 'full_time', works: 'all DEN', week: 'Tue D*, Sun D*' },
  { name: 'Noah Davis', roles: ['CNA'], employment: 'full_time', prefers: 'evening', works: 'all EN', week: 'Mon E, Thu E, Sat N' },
  { name: 'Maya King', roles: ['CNA'], skills: ['memory_care'], employment: 'part_time', maxHours: 32, works: 'Sun-Fri DE', week: 'Thu D*, Sun E*' },
  { name: 'Dani Lewis', roles: ['CNA'], employment: 'full_time', prefers: 'evening', works: 'all DEN', week: 'Wed E, Fri E, Sat E, Sun E' },
  { name: 'Leo Scott', roles: ['CNA'], skills: ['memory_care'], employment: 'full_time', prefers: 'evening', works: 'all EN', week: 'Mon E*, Tue E*, Thu E*, Sun N' },
  { name: 'Ava Wilson', roles: ['CNA'], skills: ['memory_care'], employment: 'full_time', works: 'all DEN', week: 'Fri D*, Sat E*' },
  { name: 'Sam Torres', roles: ['CNA'], employment: 'part_time', prefers: 'day', works: 'Mon-Fri D', week: 'Fri D' },
  { name: 'Rose Baker', roles: ['CNA'], employment: 'part_time', maxHours: 32, works: 'all DE', week: 'Sat D' },
  { name: 'Ben Hall', roles: ['CNA'], skills: ['memory_care'], employment: 'prn', works: 'Fri-Sun DEN' },
  { name: 'Hannah Schmidt', roles: ['CNA'], employment: 'part_time', prefers: 'day', works: 'Mon-Fri D' },
  { name: 'Kevin Tran', roles: ['CNA'], employment: 'full_time', prefers: 'night', works: 'all N', week: 'Mon N, Tue N, Wed N, Thu N, Fri N' },
  { name: 'Ethan Walker', roles: ['CNA'], employment: 'part_time', works: 'Wed-Sun DE', week: 'Sun D' },
];

const slug = (name: string) => name.toLowerCase().replace(/\W+/g, '-');

function toStaff(m: Member): Staff {
  const [dayPart = '', shiftPart = ''] = m.works.split(/ (?=[DEN]+$)/);
  const shifts = [...shiftPart].map(shiftOf);
  return {
    id: slug(m.name),
    name: m.name,
    roles: m.roles,
    skills: m.skills ?? [],
    employment: m.employment,
    maxHours: m.maxHours ?? MAX_HOURS[m.employment],
    preferredShift: m.prefers ?? null,
    availability: days(dayPart).flatMap((weekday) => shifts.map((shift) => ({ weekday, shift }))),
  };
}

const rules = (from: IsoDate): CoverageRule[] =>
  [1, 2, 3, 4, 5, 6, 7].flatMap((weekday) =>
    DAILY_NEEDS.map((n) => ({ weekday, from, ...n, skill: n.skill ?? null, skilled: n.skill ? 1 : 0 })),
  );

function postedWeek(monday: IsoDate): AssignmentDraft[] {
  return TEAM.flatMap((m) =>
    (m.week ?? '')
      .split(', ')
      .filter(Boolean)
      .map((entry) => {
        const [day = '', code = ''] = entry.split(' ');
        const weekday = dayIndex(day) + 1;
        const shift = shiftOf(code.replace('*', ''));
        const role = m.roles[0];
        const rule = DAILY_NEEDS.find((n) => n.shift === shift && n.role === role);
        return {
          date: addDays(monday, weekday - 1),
          shift,
          role,
          skill: code.endsWith('*') ? (rule?.skill ?? null) : null,
          staffId: slug(m.name),
          reason: 'On the posted schedule',
        };
      }),
  );
}

/** The demo's today in the week starting `monday`. */
export const demoToday = (monday: IsoDate): IsoDate => addDays(monday, 2);

/** Seeds an empty database around the week starting `monday`. */
export function seed(store: Store, monday: IsoDate): void {
  const lastWeek = addDays(monday, -7);
  const absences: AbsenceDraft[] = [
    {
      staffId: 'kevin-tran',
      start: addDays(lastWeek, 2),
      end: addDays(lastWeek, 3),
      kind: 'sick',
      shift: null,
    },
    {
      staffId: 'tessa-martin',
      start: addDays(monday, 5),
      end: addDays(monday, 6),
      kind: 'sick',
      shift: null,
    },
    { staffId: 'lily-chen', start: addDays(monday, 7), end: addDays(monday, 9), kind: 'pto', shift: null },
  ];
  store.transaction(() => {
    repo.saveToday(store, demoToday(monday));
    for (const m of TEAM) repo.insertStaff(store, toStaff(m));
    for (const r of rules(lastWeek)) repo.saveRule(store, r);
    for (const a of absences) repo.insertAbsence(store, a);
    for (const a of postedWeek(monday)) repo.insertAssignment(store, a);
    // Last week is filled around this week's posted shifts, so rest across the boundary holds.
    const world = repo.loadWorld(store);
    for (const a of fill(world, openPosts(world, weekDates(lastWeek))).added) repo.insertAssignment(store, a);
  });
}
