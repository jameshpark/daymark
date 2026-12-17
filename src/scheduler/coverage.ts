import { addDays, weekdayOf } from '../domain/dates';
import {
  ROLES,
  SHIFTS,
  type Assignment,
  type CoverageOverride,
  type CoverageRule,
  type IsoDate,
  type Post,
  type Role,
  type RuleChange,
  type RuleCounts,
  type Shift,
  type Weekday,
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

type RuleKey = Pick<CoverageRule, 'weekday' | 'shift' | 'role'>;
const sameKey = (a: RuleKey, b: RuleKey) =>
  a.weekday === b.weekday && a.shift === b.shift && a.role === b.role;
export const NO_RULE: RuleCounts = { total: 0, skill: null, skilled: 0 };
export const countsOf = (r: RuleCounts): RuleCounts => ({
  total: r.total,
  skill: r.skill,
  skilled: r.skilled,
});
export const sameCounts = (a: RuleCounts, b: RuleCounts) =>
  a.total === b.total && a.skill === b.skill && a.skilled === b.skilled;

/** The latest rule for `key` that starts on or before `date`, whatever weekday `date` is. */
function latest(rules: readonly CoverageRule[], key: RuleKey, date: IsoDate): CoverageRule | null {
  return rules
    .filter((r) => sameKey(r, key) && r.from <= date)
    .reduce<CoverageRule | null>((best, r) => (!best || r.from > best.from ? r : best), null);
}

/** What sets demand: the weekly rules and the dated overrides on top of them. */
export type Demand = Pick<World, 'rules' | 'overrides'>;

/** The weekly rule on `date`: the latest one for its weekday shift and role that starts on or before it. */
export function weeklyRule(
  rules: readonly CoverageRule[],
  date: IsoDate,
  shift: Shift,
  role: Role,
): CoverageRule {
  return ruleAt(rules, { weekday: weekdayOf(date), shift, role }, date);
}

/** The rule for one weekday's shift and role in force as of `date`, which needn't fall on that weekday. */
export function ruleAt(rules: readonly CoverageRule[], key: RuleKey, date: IsoDate): CoverageRule {
  return latest(rules, key, date) ?? { ...key, from: date, ...NO_RULE };
}

export function overrideOn(
  overrides: readonly CoverageOverride[],
  date: IsoDate,
  shift: Shift,
  role: Role,
): CoverageOverride | undefined {
  return overrides.find((o) => o.date === date && o.shift === shift && o.role === role);
}

/**
 * What one role on one dated shift needs: that date's override when there is
 * one, otherwise the weekly rule. Every reader of demand goes through here.
 */
export function ruleFor(demand: Demand, date: IsoDate, shift: Shift, role: Role): CoverageRule {
  const o = overrideOn(demand.overrides, date, shift, role);
  if (!o) return weeklyRule(demand.rules, date, shift, role);
  return { weekday: weekdayOf(date), shift, role, from: date, ...countsOf(o) };
}

/**
 * Required posts on `date` that a change made on or after `since` took away: a
 * weekly rule starting then, or an override below the weekly rule. Shown apart,
 * so a removed requirement never reads as a filled post.
 */
export function removedOn(demand: Demand, date: IsoDate, since: IsoDate): number {
  let removed = 0;
  for (const shift of SHIFTS) {
    for (const role of ROLES) {
      const weekly = weeklyRule(demand.rules, date, shift, role);
      const o = overrideOn(demand.overrides, date, shift, role);
      if (o) removed += Math.max(0, weekly.total - o.total);
      else if (weekly.from >= since && weekly.from <= date) {
        const held = latest(demand.rules, weekly, addDays(weekly.from, -1)) ?? NO_RULE;
        removed += Math.max(0, held.total - weekly.total);
      }
    }
  }
  return removed;
}

/** The first date on or after `from` that falls on `weekday`. */
export function firstOn(from: IsoDate, weekday: Weekday): IsoDate {
  return addDays(from, (weekday - weekdayOf(from) + 7) % 7);
}

/**
 * The rules once `change` holds from its date: its row replaces any starting the
 * same day, and is dropped when it says what already held, so undo leaves no trace.
 * Later rows stay; they were set for their own dates.
 */
export function withRule(rules: readonly CoverageRule[], change: RuleChange): CoverageRule[] {
  const others = rules.filter((r) => !(sameKey(r, change) && r.from === change.from));
  const held = latest(others, change, addDays(change.from, -1)) ?? NO_RULE;
  if (sameCounts(change.after, held)) return others;
  const { weekday, shift, role, from } = change;
  return [...others, { weekday, shift, role, from, ...change.after }];
}

type Schedule = Pick<World, 'staff' | 'rules' | 'overrides' | 'assignments'>;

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
      const rule = ruleFor(world, date, shift, role);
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
