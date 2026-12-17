import { weekdayOf } from '../domain/dates';
import {
  ROLES,
  SHIFTS,
  type Assignment,
  type CoverageRule,
  type IsoDate,
  type Post,
  type Role,
  type Shift,
  type World,
} from '../domain/model';

/** How one role on one dated shift stands against its rule. Positions are derived from this, never stored. */
export interface Coverage {
  date: IsoDate;
  shift: Shift;
  role: Role;
  rule: CoverageRule;
  assigned: Assignment[];
  /** Ids of the assigned people who fill the certified posts. */
  skilled: number[];
  openSkilled: number;
  openGeneral: number;
  /** People booked beyond the rule, for example after a total was lowered. */
  over: number;
}

function ruleFor(rules: readonly CoverageRule[], date: IsoDate, shift: Shift, role: Role): CoverageRule {
  const weekday = weekdayOf(date);
  return (
    rules.find((r) => r.weekday === weekday && r.shift === shift && r.role === role) ?? {
      weekday,
      shift,
      role,
      total: 0,
      skill: null,
      skilled: 0,
    }
  );
}

type Schedule = Pick<World, 'staff' | 'rules' | 'assignments'>;

/**
 * The one allocation everything reads: the certified posts go to booked people
 * who hold the certification (those already tagged for it first, so tiles stay
 * put), then everyone else fills the general posts. What a post is tagged with
 * when it was booked never decides coverage; what people hold does.
 */
export function coverageOn(world: Schedule, date: IsoDate): Coverage[] {
  const weekday = weekdayOf(date);
  const onDate = world.assignments.filter((a) => a.date === date);
  const skills = new Map(world.staff.map((s) => [s.id, s.skills]));
  const out: Coverage[] = [];
  for (const shift of SHIFTS) {
    for (const role of ROLES) {
      const rule = ruleFor(world.rules, date, shift, role);
      const assigned = onDate.filter((a) => a.shift === shift && a.role === role);
      if (rule.total === 0 && assigned.length === 0) continue;
      const { skill } = rule;
      const skilled = skill
        ? assigned
            .filter((a) => skills.get(a.staffId)?.includes(skill))
            .sort((a, b) => Number(b.skill === skill) - Number(a.skill === skill) || a.id - b.id)
            .slice(0, rule.skilled)
            .map((a) => a.id)
        : [];
      const general = assigned.length - skilled.length;
      const generalCap = rule.total - rule.skilled;
      out.push({
        date,
        shift,
        role,
        rule: { ...rule, weekday },
        assigned,
        skilled,
        openSkilled: rule.skilled - skilled.length,
        openGeneral: Math.max(0, generalCap - general),
        over: Math.max(0, general - generalCap),
      });
    }
  }
  return out;
}

/** Every unfilled position on `dates`, one entry per missing person. */
export function openPosts(world: Schedule, dates: readonly IsoDate[]): Post[] {
  return dates.flatMap((date) =>
    coverageOn(world, date).flatMap((c) => [
      ...Array.from({ length: c.openSkilled }, () => ({
        date,
        shift: c.shift,
        role: c.role,
        skill: c.rule.skill,
      })),
      ...Array.from({ length: c.openGeneral }, () => ({ date, shift: c.shift, role: c.role, skill: null })),
    ]),
  );
}

export function comparePosts(a: Post, b: Post): number {
  return (
    a.date.localeCompare(b.date) ||
    SHIFTS.indexOf(a.shift) - SHIFTS.indexOf(b.shift) ||
    ROLES.indexOf(a.role) - ROLES.indexOf(b.role) ||
    Number(b.skill !== null) - Number(a.skill !== null)
  );
}
