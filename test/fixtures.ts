import {
  SHIFTS,
  type Assignment,
  type Role,
  type Shift,
  type Skill,
  type Staff,
  type World,
} from '../src/domain/model';

export const MON = '2026-12-14';
/** When the fixtures' coverage rules start. */
export const SINCE = '2026-12-07';

export function person(id: string, overrides: Partial<Staff> = {}): Staff {
  return {
    id,
    name: `${id[0]?.toUpperCase()}${id.slice(1)} Test`,
    roles: ['CNA'],
    skills: [],
    employment: 'full_time',
    maxHours: 40,
    preferredShift: null,
    availability: [1, 2, 3, 4, 5, 6, 7].flatMap((weekday) => SHIFTS.map((shift) => ({ weekday, shift }))),
    ...overrides,
  };
}

let nextId = 1;
export function booking(
  staffId: string,
  date: string,
  shift: Shift,
  role: Role = 'CNA',
  skill: Skill | null = null,
): Assignment {
  return { id: nextId++, staffId, date, shift, role, skill, reason: 'Seeded' };
}

export function world(parts: Partial<World>): World {
  return { staff: [], rules: [], overrides: [], absences: [], assignments: [], offers: [], ...parts };
}
