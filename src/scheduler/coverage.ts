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
  openSkilled: number;
  openGeneral: number;
  /** People booked beyond the rule, for example after a total was lowered. */
  over: number;
}

export function ruleFor(
  rules: readonly CoverageRule[],
  date: IsoDate,
  shift: Shift,
  role: Role,
): CoverageRule {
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

export function coverageOn(world: Pick<World, 'rules' | 'assignments'>, date: IsoDate): Coverage[] {
  const weekday = weekdayOf(date);
  const onDate = world.assignments.filter((a) => a.date === date);
  const out: Coverage[] = [];
  for (const shift of SHIFTS) {
    for (const role of ROLES) {
      const rule = ruleFor(world.rules, date, shift, role);
      const assigned = onDate.filter((a) => a.shift === shift && a.role === role);
      if (rule.total === 0 && assigned.length === 0) continue;
      const tagged = rule.skill ? assigned.filter((a) => a.skill === rule.skill).length : 0;
      const general = assigned.length - Math.min(tagged, rule.skilled);
      const generalCap = rule.total - rule.skilled;
      out.push({
        date,
        shift,
        role,
        rule: { ...rule, weekday },
        assigned,
        openSkilled: Math.max(0, rule.skilled - tagged),
        openGeneral: Math.max(0, generalCap - general),
        over: Math.max(0, general - generalCap),
      });
    }
  }
  return out;
}

/** Every unfilled position on `dates`, one entry per missing person. */
export function openPosts(world: Pick<World, 'rules' | 'assignments'>, dates: readonly IsoDate[]): Post[] {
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
